import { Effect } from "effect";
import {
  EMPTY_FLEET_TELEMETRY,
  type DecisionCard,
  type DeskSnapshot,
} from "@desk-v2/schema";
import { extractDeterministicChecklist } from "./adapters/checklist.js";
import type { HerdrSnapshotResult } from "./adapters/herdr.js";
import type { PromptQueueServiceApi } from "./adapters/promptQueue.js";
import type { ReviewQueueServiceApi } from "./adapters/reviewQueue.js";
import type { SpaceStateTrackerApi } from "./adapters/spaceStateTracker.js";
import { computeTechStats } from "./adapters/techStats.js";
import type { DeskServerDeps } from "./app.js";
import { holdLastGoodSpaces, withoutHeldSpaces } from "./heldSpaces.js";

/** Everything one refresh reads before any of it takes effect. */
export interface FleetRead {
  readonly startedAtMs: number;
  readonly decisions: ReadonlyArray<DecisionCard>;
  readonly voice: DeskSnapshot["voice"];
  readonly herdr: HerdrSnapshotResult;
}

export interface SnapshotBuilder {
  /** Reads Herdr, the decisions and the voice engine. Changes nothing. */
  readonly read: () => Promise<FleetRead>;
  /**
   * Turns a read into the next snapshot. Moves the state tracker and the prompt queue on to it, unless
   * Herdr failed: then the Spaces of `last` stay on screen for a while and nothing else moves.
   */
  readonly build: (read: FleetRead, last: DeskSnapshot) => DeskSnapshot;
  /**
   * The parts of a snapshot that mix stored items with the live Spaces. An item whose Space is not
   * live counts as private, so held Spaces are left out here even while they are on screen.
   */
  readonly projectQueues: (snap: DeskSnapshot) => Pick<
    DeskSnapshot,
    "reviewQueue" | "agenda" | "approvals" | "attendance" | "inbox" | "spaceGroups" | "decisionThreads"
  >;
}

export function createSnapshotBuilder(
  deps: DeskServerDeps,
  ctx: {
    readonly spaceState: SpaceStateTrackerApi;
    readonly promptQueue: PromptQueueServiceApi;
    readonly reviewQueue: ReviewQueueServiceApi;
    readonly serverStartedAtMs: number;
    readonly wsClientCounts: () => { readonly local: number; readonly remote: number };
    readonly securityState: () => DeskSnapshot["security"];
  }
): SnapshotBuilder {
  const read = async (): Promise<FleetRead> => {
    const startedAtMs = Date.now();
    const [decisions, voice] = await Promise.all([
      Effect.runPromise(deps.askJake.readDecisions()),
      deps.voice.engineStatus(),
    ]);
    const openCounts = new Map<string, number>();
    for (const d of decisions) {
      if (d.status === "open") openCounts.set(d.spaceKey, (openCounts.get(d.spaceKey) ?? 0) + 1);
    }
    const herdr = await Effect.runPromise(deps.herdr.readSnapshot(openCounts));
    return { startedAtMs, decisions, voice, herdr };
  };

  const projectQueues: SnapshotBuilder["projectQueues"] = (snap) => {
    const { spaces, decisions, permissions } = withoutHeldSpaces(snap);
    return {
      reviewQueue: ctx.reviewQueue.getQueue({
        spaces,
        decisions,
        permissions,
        staleAgyInodes: deps.staleAgyGuard?.getStaleInodeMap(),
        linearSnapshot: deps.linearRoadmap?.getSnapshot() ?? null,
      }),
      ...(deps.agenda ? { agenda: deps.agenda.getSummary({ spaces }, { compact: true }) } : {}),
      ...(deps.approvals ? { approvals: deps.approvals.getSummary() } : {}),
      ...(deps.attendance ? { attendance: deps.attendance.getSummary() } : {}),
      ...(deps.inbox ? { inbox: deps.inbox.getSummary() } : {}),
      ...(deps.spaceGroups ? { spaceGroups: deps.spaceGroups.getSummary() } : {}),
      ...(deps.decisionThreads ? { decisionThreads: deps.decisionThreads.getThreads(decisions) } : {}),
    };
  };

  const countPairedDevices = (nowMs: number): number => {
    try {
      return deps.store.listDevices().filter((d) => d.expiresAt > nowMs).length;
    } catch {
      return 0;
    }
  };

  const build = ({ startedAtMs, decisions, voice, herdr }: FleetRead, last: DeskSnapshot): DeskSnapshot => {
    if (!herdr.online) deps.approvals?.interrupted();
    if (herdr.keepLastGood && last.spaces.length > 0) {
      const held = holdLastGoodSpaces(last, {
        herdrError: herdr.error,
        decisions,
        voice,
        security: ctx.securityState(),
      });
      return { ...held, ...projectQueues(held) };
    }
    const trackedSpaces = ctx.spaceState.applyToSpaces(herdr.spaces);
    const enrichedSpaces = deps.checklist
      ? deps.checklist.enrichSpaces(trackedSpaces, decisions)
      : trackedSpaces.map((s) => ({
          ...s,
          checklist:
            s.checklist.length > 0
              ? s.checklist
              : extractDeterministicChecklist(
                  s,
                  decisions.filter((d) => d.spaceKey === s.spaceKey && d.status === "open")
                ),
        }));
    if (herdr.online) {
      ctx.promptQueue.observeAndDrain(enrichedSpaces);
      deps.approvals?.observe(enrichedSpaces);
      deps.autoDeferral?.observe(herdr.hookPrompts ?? []);
    }
    const spaces = deps.staleAgyGuard ? deps.staleAgyGuard.applyToSpaces(enrichedSpaces) : enrichedSpaces;
    const rolloverCandidates = deps.rollover.computeCandidates(spaces);
    const baseTelemetry = deps.telemetry ? deps.telemetry.getTelemetry(spaces) : EMPTY_FLEET_TELEMETRY;
    const quotaBurn = deps.quotaBurn
      ? deps.quotaBurn.getQuotaBurn(spaces, baseTelemetry.quotas, herdr.paneSessionIds)
      : baseTelemetry.quotaBurn;
    const licensePool = deps.licensePool ? deps.licensePool.getLicensePool() : baseTelemetry.licensePool;
    const tokenSummary30d = deps.tokenLedger30d
      ? deps.tokenLedger30d.getSummary()
      : baseTelemetry.tokenSummary30d;
    const nowMs = Date.now();
    const wsClients = ctx.wsClientCounts();
    const techStats = computeTechStats({
      startedAtMs: ctx.serverStartedAtMs,
      nowMs,
      serverGitSha: deps.serverGitSha ?? null,
      localWsClients: wsClients.local,
      remoteWsClients: wsClients.remote,
      pairedDeviceCount: countPairedDevices(nowMs),
      snapshotRefreshMs: nowMs - startedAtMs,
      spaces,
      herdrOnline: herdr.online,
      voiceEngine: voice.engine,
      activeVoiceSessions: deps.voice.getActiveSessionCount?.() ?? 0,
    });
    const next: DeskSnapshot = {
      schemaVersion: "desk-v2-1",
      generatedAt: nowMs,
      port: deps.cfg.port,
      herdrOnline: herdr.online,
      herdrError: herdr.error,
      spaces,
      // Without Spaces nobody can tell which decisions are private, so all of them count as private.
      decisions: herdr.online ? decisions : decisions.map((d) => ({ ...d, local: true })),
      permissions: herdr.permissions,
      rolloverCandidates,
      voice,
      telemetry: {
        ...baseTelemetry,
        ...(quotaBurn !== undefined ? { quotaBurn } : {}),
        ...(licensePool !== undefined ? { licensePool } : {}),
        ...(tokenSummary30d !== undefined ? { tokenSummary30d } : {}),
        techStats,
      },
      security: ctx.securityState(),
    };
    if (herdr.online) {
      deps.inbox?.observe(next);
      deps.spaceGroups?.observe(next.spaces);
      deps.decisionThreads?.observe(next);
    }
    return { ...next, ...projectQueues(next) };
  };

  return { read, build, projectQueues };
}
