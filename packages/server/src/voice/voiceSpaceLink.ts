import type { DeskSnapshot, VoiceServerEvent } from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import type { CompletionWatcherApi } from "../events/completionWatcher.js";
import { formatForSpeech } from "../privacy.js";
import type { PortKind } from "../security/guard.js";
import { buildVoiceContext } from "./voiceContext.js";
import { appendVoiceFeedRow, VoiceTranscriptLog } from "./voiceFeedLog.js";
import { createVoiceWorkTools, type VoiceWorkTools } from "./voiceWorkTools.js";

/** What the server lends to every call. Each part is optional, and without it that feature is off. */
export interface VoiceSpaceDeps {
  /** Where `feeds/<spaceKey>.jsonl` lives. Unset in demo mode, so that a demo writes nothing. */
  readonly feedStateDir?: string;
  readonly completions?: Pick<CompletionWatcherApi, "subscribe">;
  readonly isSealedPath?: (path: string) => boolean;
  readonly deskWorkspaceLabel?: string;
}

export interface VoiceSpaceLink {
  readonly work: VoiceWorkTools;
  readonly context: (spaceKey: string | null) => string | undefined;
  readonly transcript: VoiceTranscriptLog;
  readonly close: () => void;
}

/**
 * Joins one Gemini Live call to the Spaces: it saves what is said to the feed, gives the model its background
 * and its work tools, and reports agents that finish. Every part leaves private Spaces out by itself.
 */
export function createVoiceSpaceLink(opts: {
  readonly deps: VoiceSpaceDeps;
  /** Files a dispatched task as a card waiting for this call's owner. */
  readonly stage: Parameters<typeof createVoiceWorkTools>[0]["stage"];
  readonly portKind: PortKind;
  readonly getSnapshot: () => DeskSnapshot;
  readonly herdr: HerdrAdapterApi;
  readonly clock: () => number;
  readonly emit: (ev: VoiceServerEvent) => void;
  /** The client knows the `agent_completion` event. */
  readonly wantsCompletions: boolean;
  /** Says it on the client's side. Never puts it into the model's conversation. */
  readonly announce: (text: string, spaceKey: string, label: string) => void;
}): VoiceSpaceLink {
  const { deps, getSnapshot, clock } = opts;
  const findSpace = (key: string | null) => (key ? getSnapshot().spaces.find((s) => s.spaceKey === key) : undefined);
  const work = createVoiceWorkTools({
    stage: opts.stage,
    portKind: opts.portKind,
    getSnapshot,
    herdr: opts.herdr,
    clock,
    emit: opts.emit,
    feedStateDir: deps.feedStateDir,
    protectedLabel: deps.deskWorkspaceLabel,
  });
  const transcript = new VoiceTranscriptLog(
    (spaceKey, row) => void appendVoiceFeedRow(deps.feedStateDir, findSpace(spaceKey), row),
    clock
  );
  const unsubscribe = deps.completions?.subscribe((ev) => {
    if (opts.wantsCompletions) opts.emit(ev);
    if (work.takeDispatched(ev.paneId)) {
      opts.announce(formatForSpeech(`${ev.label} has finished. ${ev.snippet ?? ""}`), ev.spaceKey, ev.label);
    }
  });
  return {
    work,
    transcript,
    context: (spaceKey) => buildVoiceContext(findSpace(spaceKey), deps.isSealedPath),
    close() {
      unsubscribe?.();
      transcript.flush();
    },
  };
}
