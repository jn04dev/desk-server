import { Effect } from "effect";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import type { DeskConfig } from "../config.js";
import { isPrivatePath } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { EventStoreApi } from "../store/sqlite.js";
import { readDecisionFacts } from "./decisionFacts.js";
import { createDecisionThreads, type DecisionThreads } from "./decisionThreads.js";

/** Builds the decision threads from the server's config. Both listeners share the one it returns. */
export function startDecisionThreads(opts: {
  readonly cfg: Pick<DeskConfig, "privacy">;
  readonly herdr: Pick<HerdrAdapterApi, "sendPrompt">;
  readonly store: Pick<EventStoreApi, "db">;
  /** Demo mode has no real folders to read facts from. */
  readonly demo: boolean;
  readonly onChanged: () => void;
}): DecisionThreads {
  const { cfg, herdr, store, demo, onChanged } = opts;
  return createDecisionThreads({
    db: store.db ?? null,
    send: (paneId, text, { decision, requestId, deviceId, portKind }, space) =>
      Effect.runPromise(
        herdr.sendPrompt(paneId, text, `steer-${decision.id}-${requestId}`, {
          deviceId,
          portKind,
          spaceKey: space.spaceKey,
          isPrivate: isSpacePrivateForRemote(space),
        })
      ),
    readFacts: demo ? undefined : (cwd) => readDecisionFacts(cwd),
    isPrivatePath: (cwd) => isPrivatePath(cwd, cfg.privacy),
    onChanged,
  });
}
