import type { EmbeddedHerdrState, EmbeddedHerdrStatus } from "@desk-v2/schema";
import type { BackendRecord } from "./embeddedFiles.js";

export const RESTART_MIN_MS = 1_000;
export const RESTART_MAX_MS = 30_000;
/** Starts without a stable run in between. After these Desk gives up until it is woken. */
export const MAX_STARTS = 6;
/** A Herdr that ran this long was fine, so its next crash starts the count over. */
export const STABLE_RUN_MS = 60_000;
/** How long a new process may take to answer. */
export const START_GRACE_MS = 15_000;
const START_POLL_MS = 200;
const WATCH_MS = 5_000;
/** Wakes closer together than this do not start the count over, so they cannot turn a crash loop into a fast one. */
export const WAKE_RESET_GAP_MS = 30_000;

export interface EmbeddedHerdrDeps {
  readonly session: string;
  /** Asks Herdr itself. "unknown" when the command failed, which says nothing about the server. */
  readonly probe: () => Promise<{ readonly socket: string; readonly version: string | null } | "down" | "unknown">;
  readonly socketAnswers: (socket: string) => Promise<boolean>;
  readonly bundledVersion: () => Promise<string | null>;
  /** Starts a detached server and returns its pid. */
  readonly start: () => Promise<number>;
  /** Null when no such process exists. */
  readonly startTimeOf: (pid: number) => Promise<string | null>;
  readonly readRecord: () => BackendRecord | null;
  readonly writeRecord: (record: BackendRecord) => void;
  /** Herdr runs the bundled version, so the bundled command fits it. */
  readonly onCurrentVersion?: (version: string) => void;
}

export interface EmbeddedHerdr {
  /** Finds or starts Herdr. Resolves when it answers, or when that did not work; it never rejects. */
  readonly ready: () => Promise<void>;
  readonly status: () => EmbeddedHerdrStatus;
  /** Looks now, without waiting for a restart delay. Calls at the same time share one look. */
  readonly wake: () => Promise<void>;
  /** Stops watching. Herdr and the agents in it keep running. */
  readonly close: () => void;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Keeps one Herdr running for embedded mode. It only ever starts processes. It never ends one: a Herdr that is alive
 * but silent is reported and left alone, because the agents in it may still be working.
 */
export function createEmbeddedHerdr(deps: EmbeddedHerdrDeps): EmbeddedHerdr {
  let state: EmbeddedHerdrState = "starting";
  let version: string | null = null;
  let bundledVersion: string | null = null;
  let error: string | null = null;
  let startedHere = false;
  let starts = 0;
  let startedAt = -Infinity;
  let runningSince: number | null = null;
  let mayStartNow = true;
  let retryAt: number | null = null;
  let ranBefore = false;
  let restarts = 0;
  let lastWakeReset = -Infinity;
  let closed = false;
  let checking: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;

  const next = (delayMs: number, run: () => void) => {
    clearTimeout(timer);
    if (!closed) timer = setTimeout(run, delayMs).unref();
  };
  const checkIn = (delayMs: number) => next(delayMs, () => void check());

  /** The process in the record, if it is still that one. */
  const knownProcess = async (record: BackendRecord | null): Promise<boolean> =>
    record !== null &&
    record.pid !== null &&
    record.startTime !== null &&
    (await deps.startTimeOf(record.pid)) === record.startTime;

  const remember = (record: BackendRecord) => {
    if (JSON.stringify(deps.readRecord()) !== JSON.stringify(record)) deps.writeRecord(record);
  };

  const watch = () =>
    next(WATCH_MS, () => {
      const socket = deps.readRecord()?.socket ?? "";
      void deps.socketAnswers(socket).then((answers) => {
        if (closed) return;
        if (answers) watch();
        else void check();
      });
    });

  const startNow = async (record: BackendRecord | null) => {
    if (starts > 0 || ranBefore) restarts += 1;
    starts += 1;
    mayStartNow = false;
    retryAt = null;
    state = "starting";
    startedAt = Date.now();
    try {
      const pid = await deps.start();
      startedHere = true;
      // Written before Herdr answers: if Desk Server ends now, the next one still knows this process.
      remember({
        mode: "embedded",
        pid,
        startTime: await deps.startTimeOf(pid),
        socket: record?.socket ?? "",
        session: deps.session,
        version: null,
      });
    } catch (err) {
      startedAt = -Infinity;
      error = errorText(err);
    }
    checkIn(START_POLL_MS);
  };

  const look = async (): Promise<void> => {
    const [probed, bundled] = await Promise.all([
      deps.probe().catch(() => "unknown" as const),
      deps.bundledVersion().catch(() => null),
    ]);
    if (closed) return;
    // One failed look must not hide that a restart is needed, nor switch to a command the old Herdr refuses.
    bundledVersion = bundled ?? bundledVersion;
    const record = deps.readRecord();
    const alive = await knownProcess(record);
    if (closed) return;

    if (typeof probed === "object") {
      state = "running";
      error = null;
      version = probed.version;
      runningSince ??= Date.now();
      ranBefore = true;
      mayStartNow = false;
      retryAt = null;
      remember({
        mode: "embedded",
        pid: alive ? record!.pid : null,
        startTime: alive ? record!.startTime : null,
        socket: probed.socket,
        session: deps.session,
        version,
      });
      if (version !== null && version === bundled) {
        try {
          deps.onCurrentVersion?.(version);
        } catch (err) {
          console.warn(`[desk-server] could not keep a copy of the herdr command: ${errorText(err)}`);
        }
      }
      return watch();
    }

    if (alive || (probed === "unknown" && record?.socket && (await deps.socketAnswers(record.socket)))) {
      if (Date.now() - startedAt < START_GRACE_MS) {
        state = "starting";
        return checkIn(START_POLL_MS);
      }
      state = "unresponsive";
      error = "Herdr is running but does not answer";
      return checkIn(WATCH_MS);
    }
    if (closed) return;

    if (runningSince !== null) {
      if (Date.now() - runningSince >= STABLE_RUN_MS) starts = 0;
      runningSince = null;
      error = "Herdr ended";
    } else if (starts > 0) {
      error ??= "Herdr ended right after its start";
    }
    version = null;
    if (mayStartNow) return startNow(record);
    if (starts >= MAX_STARTS) {
      state = "failed";
      clearTimeout(timer);
      return;
    }
    state = "backing_off";
    // Kept over looks in between, so a look never puts the start off.
    retryAt ??= Date.now() + Math.min(RESTART_MIN_MS * 2 ** Math.max(0, starts - 1), RESTART_MAX_MS);
    next(Math.max(0, retryAt - Date.now()), () => {
      mayStartNow = true;
      void check();
    });
  };

  const check = (): Promise<void> => {
    if (closed) return Promise.resolve();
    checking ??= look()
      .catch((err) => {
        error = errorText(err);
        checkIn(WATCH_MS);
      })
      .finally(() => {
        checking = null;
      });
    return checking;
  };

  return {
    async ready() {
      const deadline = Date.now() + START_GRACE_MS;
      await check();
      while (!closed && state === "starting" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
        await check();
      }
    },
    status: () => ({
      state,
      version,
      bundledVersion,
      restartNeeded: state === "running" && version !== null && bundledVersion !== null && version !== bundledVersion,
      restarts,
      adopted: ranBefore && !startedHere,
      error,
    }),
    async wake() {
      if ((state === "backing_off" || state === "failed") && Date.now() - lastWakeReset >= WAKE_RESET_GAP_MS) {
        lastWakeReset = Date.now();
        starts = 0;
        mayStartNow = true;
      }
      await check();
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
