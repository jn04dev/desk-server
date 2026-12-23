import type { Duplex } from "node:stream";
import type WebSocket from "ws";
import type { DeskSnapshot } from "@desk-v2/schema";
import {
  computeSnapshotDelta,
  SNAPSHOT_DELTA_FALLBACK_RATIO,
  type DeskClientCapabilities,
} from "../snapshotDelta.js";
import type { PortKind } from "../security/guard.js";
import type { SnapshotBroadcastScope } from "./snapshotBroadcastDiff.js";

const DELTA_FULL_COMPARE_THRESHOLD_BYTES = 32_768;

export interface PushClientMeta {
  readonly socket: Duplex;
  readonly deviceId: string | null;
  readonly authMethod: string | undefined;
  readonly liveCheck: () => boolean;
  readonly explicitUnlockCheck: (() => boolean) | null;
  readonly caps: DeskClientCapabilities;
  activeSpaceKey: string | null;
  seq: number;
  lastSentSnapshot: DeskSnapshot | null;
  lastSentFullBytes: number | null;
  lastUnlocked: boolean;
  forceFullNext: boolean;
  alive: boolean;
  backpressureDrops: number;
  lastSentScope: SnapshotBroadcastScope | null;
  lastSentHash: string | null;
  pendingExplicitRefresh: boolean;
}

export type ClientSnapshotGetter = (
  snap: DeskSnapshot,
  localUnlocked?: boolean,
  opts?: { readonly lazyFeeds?: boolean; readonly activeSpaceKey?: string | null }
) => DeskSnapshot;

export function sendFullSnapshotToPushClient(args: {
  readonly ws: WebSocket;
  readonly meta: PushClientMeta;
  readonly rawSnap: DeskSnapshot;
  readonly unlocked: boolean;
  readonly clientSnapshot: ClientSnapshotGetter;
  readonly getClientSnap?: (meta: PushClientMeta, unlocked: boolean) => DeskSnapshot;
}): DeskSnapshot {
  const { ws, meta, rawSnap, unlocked, clientSnapshot } = args;
  const clientSnap =
    args.getClientSnap?.(meta, unlocked) ??
    clientSnapshot(rawSnap, unlocked, {
      lazyFeeds: meta.caps.lazyFeeds,
      activeSpaceKey: meta.activeSpaceKey,
    });
  if (meta.caps.snapshotDelta) {
    meta.seq += 1;
    meta.forceFullNext = false;
    meta.lastUnlocked = unlocked;
    meta.lastSentSnapshot = clientSnap;
    const buf = Buffer.from(
      JSON.stringify({ type: "snapshot", seq: meta.seq, snapshot: clientSnap }),
      "utf8"
    );
    meta.lastSentFullBytes = buf.byteLength;
    ws.send(buf, { binary: false });
    return clientSnap;
  }
  meta.lastUnlocked = unlocked;
  const buf = Buffer.from(JSON.stringify({ type: "snapshot", snapshot: clientSnap }), "utf8");
  meta.lastSentFullBytes = buf.byteLength;
  ws.send(buf, { binary: false });
  return clientSnap;
}

export function sendUpdateToCapablePushClient(args: {
  readonly ws: WebSocket;
  readonly meta: PushClientMeta;
  readonly rawSnap: DeskSnapshot;
  readonly unlocked: boolean;
  readonly portKind: PortKind;
  readonly clientSnapshot: ClientSnapshotGetter;
  readonly getClientSnap?: (meta: PushClientMeta, unlocked: boolean) => DeskSnapshot;
}): void {
  const { ws, meta, rawSnap, unlocked, portKind, clientSnapshot, getClientSnap } = args;
  if (!meta.caps.snapshotDelta) {
    sendFullSnapshotToPushClient({ ws, meta, rawSnap, unlocked, clientSnapshot, getClientSnap });
    return;
  }
  const lockFlipped = meta.lastUnlocked !== unlocked;
  if (meta.forceFullNext || lockFlipped || !meta.lastSentSnapshot) {
    sendFullSnapshotToPushClient({ ws, meta, rawSnap, unlocked, clientSnapshot, getClientSnap });
    return;
  }
  const nextClientSnap =
    getClientSnap?.(meta, unlocked) ??
    clientSnapshot(rawSnap, unlocked, {
      lazyFeeds: meta.caps.lazyFeeds,
      activeSpaceKey: meta.activeSpaceKey,
    });
  const nextSeq = meta.seq + 1;
  const diff = computeSnapshotDelta(meta.lastSentSnapshot, nextClientSnap, {
    baseSeq: meta.seq,
    seq: nextSeq,
    suppressLocalSpaceUpdates: portKind === "remote" && !unlocked,
    feedPatchTail: meta.caps.feedPatchTail,
    feedSplice: meta.caps.feedSplice,
  });
  if (!diff.hasChanges) {
    return;
  }
  if (!diff.delta) {
    const fullJson = JSON.stringify({
      type: "snapshot",
      seq: nextSeq,
      snapshot: diff.effectiveNext,
    });
    const fullBuf = Buffer.from(fullJson, "utf8");
    meta.seq = nextSeq;
    meta.lastSentSnapshot = diff.effectiveNext;
    meta.lastSentFullBytes = fullBuf.byteLength;
    meta.lastUnlocked = unlocked;
    ws.send(fullBuf, { binary: false });
    return;
  }
  const deltaJson = JSON.stringify(diff.delta);
  const deltaBytes = Buffer.byteLength(deltaJson, "utf8");
  const hasHeavyFeedOrSpaceReplace = Boolean(
    diff.delta.updatedSpaces?.some((sp) => sp.feedReplace !== undefined || sp.space !== undefined)
  );
  const cachedFullBytes = meta.lastSentFullBytes;
  const needsFullCompare =
    hasHeavyFeedOrSpaceReplace ||
    deltaBytes > DELTA_FULL_COMPARE_THRESHOLD_BYTES ||
    cachedFullBytes === null ||
    deltaBytes >= cachedFullBytes * SNAPSHOT_DELTA_FALLBACK_RATIO;

  meta.seq = nextSeq;
  meta.lastSentSnapshot = diff.effectiveNext;
  meta.lastUnlocked = unlocked;

  if (needsFullCompare) {
    const fullJson = JSON.stringify({
      type: "snapshot",
      seq: nextSeq,
      snapshot: diff.effectiveNext,
    });
    const fullBytes = Buffer.byteLength(fullJson, "utf8");
    meta.lastSentFullBytes = fullBytes;
    if (deltaBytes >= fullBytes * SNAPSHOT_DELTA_FALLBACK_RATIO) {
      ws.send(Buffer.from(fullJson, "utf8"), { binary: false });
      return;
    }
  }
  ws.send(Buffer.from(deltaJson, "utf8"), { binary: false });
}
