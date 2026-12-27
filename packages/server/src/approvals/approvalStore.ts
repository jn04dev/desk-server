import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Schema } from "effect";
import { APPROVALS_MAX_COMMAND_CHARS, DeferredApproval } from "@desk-v2/schema";
import { redactShellCommandSecrets } from "../adapters/hookApprovals.js";

/** What the queue file holds per item: the public item plus what only the server needs. */
export const StoredApproval = Schema.Struct({
  ...DeferredApproval.fields,
  /** `gitPrint` of the folder when the command was queued. */
  gitPrint: Schema.String,
  /** `gitPrint` a person sees while reviewing a stale item. Force approve works only for this state. */
  stalePrint: Schema.NullOr(Schema.String),
  /** The prompt is being cancelled right now. Hidden from people until that is certain. */
  arming: Schema.Boolean,
  /** One line still to be posted to the pane that asked. */
  notice: Schema.NullOr(Schema.String),
  noticeSince: Schema.Number,
});
export type StoredApproval = typeof StoredApproval.Type;

export const APPROVALS_FILE = "deferred-approvals.json";
export const MAX_OPEN_APPROVALS = 100;
const MAX_FINISHED = 40;
const FINISHED_KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const ID_RE = /^DA-(\d{3,9})$/;

export const QUEUE_FULL = "The approvals queue is full. Approve or dismiss some items first.";

export const isFinished =(a: Pick<StoredApproval, "status">): boolean =>
  a.status === "succeeded" || a.status === "failed" || a.status === "dismissed";

export interface ApprovalStore {
  readonly list: () => ReadonlyArray<StoredApproval>;
  readonly get: (id: string) => StoredApproval | undefined;
  /** The same command, already waiting in the same folder: asking twice must not run it twice. */
  readonly findPending: (command: string, cwd: string) => StoredApproval | undefined;
  /** Ask right before `insert`, with no wait in between: several requests can be under way at once. */
  readonly isFull: () => boolean;
  /** Saves a new item under the next free id. Throws when it cannot be written, and then keeps nothing. */
  readonly insert: (item: Omit<StoredApproval, "id">) => StoredApproval;
  /** Saves a change to one item. Throws when it cannot be written, and then changes nothing. */
  readonly update: (id: string, patch: Partial<Omit<StoredApproval, "id">>) => StoredApproval;
  readonly remove: (id: string) => void;
}

/** Last safety net before anything reaches the disk or a screen. */
function withoutSecrets<T extends Omit<StoredApproval, "id">>(item: T): T {
  const command = redactShellCommandSecrets(item.command).slice(0, APPROVALS_MAX_COMMAND_CHARS);
  const whole = command === item.command;
  return {
    ...item,
    command,
    replayable: item.replayable && whole,
    bulkEligible: item.bulkEligible && whole,
    title: redactShellCommandSecrets(item.title),
    plainSummary: redactShellCommandSecrets(item.plainSummary),
    reason: redactShellCommandSecrets(item.reason),
    note: item.note === null ? null : redactShellCommandSecrets(item.note),
    outputExcerpt: item.outputExcerpt === null ? null : redactShellCommandSecrets(item.outputExcerpt),
  };
}

/** A restart must never run anything again, so nothing comes back as running or about to run. */
function afterRestart(item: StoredApproval, now: number): StoredApproval {
  if (item.status === "running") {
    return {
      ...item,
      status: "failed",
      finishedAt: now,
      updatedAt: now,
      note: "Desk stopped while this was running, so its result is unknown. Check before you run it again.",
    };
  }
  if (item.arming) {
    return {
      ...item,
      arming: false,
      status: "stale",
      bulkEligible: false,
      stalePrint: item.gitPrint,
      updatedAt: now,
      note: "Desk stopped while it was cancelling the prompt. Check that the command did not run already.",
    };
  }
  return item.queuedForRun ? { ...item, queuedForRun: false } : item;
}

export function createApprovalStore(opts: { readonly stateDir?: string; readonly clock?: () => number }): ApprovalStore {
  const clock = opts.clock ?? Date.now;
  const file = opts.stateDir ? path.join(opts.stateDir, APPROVALS_FILE) : null;
  let nextNumber = 1;
  let items: ReadonlyArray<StoredApproval> = [];

  const write = (next: ReadonlyArray<StoredApproval>, next_: number): void => {
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        const fd = fs.openSync(tmp, "wx", 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({ version: 1, nextNumber: next_, items: next }, null, 1));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
    }
    items = next;
    nextNumber = next_;
  };

  const prune = (all: ReadonlyArray<StoredApproval>): ReadonlyArray<StoredApproval> => {
    const now = clock();
    const finished = all
      .filter((a) => isFinished(a) && now - (a.finishedAt ?? a.updatedAt) <= FINISHED_KEEP_MS)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_FINISHED);
    const keep = new Set(finished.map((a) => a.id));
    return all.filter((a) => !isFinished(a) || keep.has(a.id));
  };

  /** The files that could not be read and were moved aside. */
  const countAside = (): number => {
    const folder = path.dirname(file!);
    return fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.startsWith(`${APPROVALS_FILE}.unreadable-`)).length : 0;
  };
  /**
   * A number far above every one that was counted up, for when nobody knows the last one. It grows every second
   * and with every damaged file.
   */
  const unusedNumber = (): number => Math.max(1, Math.floor(clock() / 1000) - 1_700_000_000) + countAside() * 1000;
  const save = (): void => {
    try {
      write(items, nextNumber);
    } catch (err) {
      // The queue in memory is fine. It is corrected again at the next start.
      console.warn(`[desk-server] The approvals queue could not be saved at startup: ${String(err)}`);
    }
  };

  const load = (): void => {
    if (!file) return;
    if (!fs.existsSync(file)) {
      // Moved aside earlier, and nothing could be saved since.
      if (countAside() > 0) nextNumber = unusedNumber();
      return;
    }
    let text = "";
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) throw new Error("not a readable queue file");
      text = fs.readFileSync(file, "utf8");
      const raw = JSON.parse(text) as { nextNumber?: unknown; items?: unknown };
      if (!Array.isArray(raw.items)) throw new Error("no items");
      const loaded = raw.items.map((item) => Schema.decodeUnknownSync(StoredApproval)(item));
      items = prune(loaded.map((a) => afterRestart(a, clock())));
      const highest = Math.max(0, ...loaded.map((a) => Number(ID_RE.exec(a.id)?.[1] ?? 0)));
      const saved = Number.isSafeInteger(raw.nextNumber) ? Number(raw.nextNumber) : unusedNumber();
      nextNumber = Math.max(saved, highest + 1);
    } catch (err) {
      // Keep the unreadable file for a person, and never hand out an id it may already have used.
      const aside = `${file}.unreadable-${clock()}`;
      fs.renameSync(file, aside);
      const used = [...text.matchAll(/DA-(\d{3,9})/g)].map((m) => Number(m[1]));
      const counter = /"nextNumber"\s*:\s*(\d{1,9})\s*,/.exec(text);
      const saved = counter ? Number(counter[1]) : unusedNumber();
      nextNumber = used.reduce((highest, n) => Math.max(highest, n + 1), Math.max(saved, 1));
      console.warn(`[desk-server] The approvals queue could not be read and was moved to ${aside}: ${String(err)}`);
    }
    save();
  };
  load();

  return {
    list: () => items,
    get: (id) => items.find((a) => a.id === id),
    findPending: (command, cwd) =>
      items.find((a) => a.status === "pending" && !a.arming && a.replayable && a.command === command && a.cwd === cwd),
    isFull: () => items.filter((a) => !isFinished(a)).length >= MAX_OPEN_APPROVALS,
    insert(item) {
      const saved: StoredApproval = { ...withoutSecrets(item), id: `DA-${String(nextNumber).padStart(3, "0")}` };
      write(prune([...items, saved]), nextNumber + 1);
      return saved;
    },
    update(id, patch) {
      const current = items.find((a) => a.id === id);
      if (!current) throw new Error(`${id} is not in the queue`);
      const saved: StoredApproval = { ...withoutSecrets({ ...current, ...patch }), id };
      write(prune(items.map((a) => (a.id === id ? saved : a))), nextNumber);
      return saved;
    },
    remove(id) {
      write(items.filter((a) => a.id !== id), nextNumber);
    },
  };
}
