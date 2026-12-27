/**
 * The companion side of a sync, and the SSH transport that reaches it. SSH already gives host
 * authentication and encryption, so the Desk Server gets no new route, port or token: `peer` reads one
 * JSON request on stdin, answers on stdout and exits.
 */
import { spawn } from "node:child_process";
import {
  applyAgenda,
  readAgenda,
  shareableAgendaItems,
  type SharedAgendaItem,
} from "./agendaSync.js";
import {
  appendFeedRecords,
  indexFeeds,
  pickRecords,
  privateSpaceKeys,
  scanAllFeeds,
  type FeedIndex,
  type LiveSpaces,
  type WireRecord,
} from "./feedSync.js";
import { loopbackJson } from "./localDesk.js";

export const PEER_PROTOCOL = 1;
export const MAX_PEER_BYTES = 32 * 1024 * 1024;
const PEER_TIMEOUT_MS = 120_000;

export interface HostContext {
  readonly stateDir: string;
  readonly port: number;
  readonly excludeSpaces: ReadonlyArray<string>;
}

export type PeerRequest =
  | { readonly op: "ping" }
  | { readonly op: "index"; readonly privateKeys: ReadonlyArray<string> }
  | {
      readonly op: "export";
      readonly want: Readonly<Record<string, ReadonlyArray<string>>>;
      readonly privateKeys: ReadonlyArray<string>;
    }
  | {
      readonly op: "import";
      readonly records: Readonly<Record<string, ReadonlyArray<WireRecord>>>;
      readonly privateKeys: ReadonlyArray<string>;
    }
  | { readonly op: "agenda-export"; readonly privateKeys: ReadonlyArray<string> }
  | {
      readonly op: "agenda-apply";
      readonly items: ReadonlyArray<SharedAgendaItem>;
      readonly privateKeys: ReadonlyArray<string>;
    };

export interface PeerResponse {
  readonly ok: boolean;
  readonly v: number;
  readonly error?: string;
  readonly privateKeys?: ReadonlyArray<string>;
  readonly index?: FeedIndex;
  readonly records?: Readonly<Record<string, ReadonlyArray<WireRecord>>>;
  readonly appended?: number;
  readonly items?: ReadonlyArray<SharedAgendaItem>;
  readonly written?: Readonly<Record<string, string>>;
  readonly skipped?: number;
}

export type Peer = (request: PeerRequest) => Promise<PeerResponse>;

export class PeerUnreachable extends Error {}

export async function readLiveSpaces(port: number): Promise<LiveSpaces> {
  const res = await loopbackJson(port, "GET", "/api/snapshot");
  if (res.status !== 200 || !Array.isArray(res.json?.spaces)) {
    throw new Error(`could not read the Desk snapshot (HTTP ${res.status})`);
  }
  return { herdrOnline: res.json.herdrOnline === true, spaces: res.json.spaces };
}

/** Everything this host knows about feeds, with its own private Spaces added to the caller's. */
export async function readFeedState(ctx: HostContext, callerPrivate: ReadonlyArray<string> = []) {
  const live = await readLiveSpaces(ctx.port);
  const scans = scanAllFeeds(ctx.stateDir);
  const privateKeys = privateSpaceKeys(live, scans, ctx.excludeSpaces);
  for (const key of callerPrivate) privateKeys.add(key);
  return { scans, privateKeys };
}

/**
 * Spaces whose Agenda items must not move: sealed live or excluded here or by the caller. Throws when
 * Herdr is offline, like the feed side.
 */
export async function readAgendaGate(ctx: HostContext, callerPrivate: ReadonlyArray<string> = []) {
  const live = await readLiveSpaces(ctx.port);
  // The feed files too: they are how a closed Space is known to have been private.
  const withheld = privateSpaceKeys(live, scanAllFeeds(ctx.stateDir), ctx.excludeSpaces);
  for (const key of callerPrivate) withheld.add(key);
  return { live, withheld };
}

/** A side that does not say which Spaces are private gets nothing: an absent list is not an empty one. */
export function requirePrivateKeys(keys: unknown): ReadonlyArray<string> {
  if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string")) {
    throw new Error("the other host did not say which Spaces are private; update both hosts to the same build");
  }
  return keys;
}

export async function handlePeerRequest(req: PeerRequest, ctx: HostContext): Promise<PeerResponse> {
  const ok = { ok: true, v: PEER_PROTOCOL } as const;
  if (req.op === "ping") return ok;
  requirePrivateKeys(req.privateKeys);
  switch (req.op) {
    case "index": {
      const { scans, privateKeys } = await readFeedState(ctx, req.privateKeys);
      return { ...ok, privateKeys: [...privateKeys], index: indexFeeds(scans, privateKeys) };
    }
    case "export": {
      const { scans, privateKeys } = await readFeedState(ctx, req.privateKeys);
      return { ...ok, records: pickRecords(scans, req.want, privateKeys) };
    }
    case "import": {
      const { privateKeys } = await readFeedState(ctx, req.privateKeys);
      let appended = 0;
      for (const [key, records] of Object.entries(req.records)) {
        appended += appendFeedRecords(ctx.stateDir, key, records, privateKeys);
      }
      return { ...ok, appended };
    }
    case "agenda-export": {
      const { withheld } = await readAgendaGate(ctx, req.privateKeys);
      const items = shareableAgendaItems(await readAgenda(ctx.port), withheld);
      return { ...ok, privateKeys: [...withheld], items };
    }
    case "agenda-apply": {
      const { live, withheld } = await readAgendaGate(ctx, req.privateKeys);
      return { ...ok, ...(await applyAgenda(ctx.port, req.items, live.spaces, withheld)) };
    }
    default:
      return { ok: false, v: PEER_PROTOCOL, error: "unknown request" };
  }
}

export function sshPeer(host: string, remoteCommand: string): Peer {
  return (request) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", host, `${remoteCommand} peer`],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      const out: Buffer[] = [];
      let outBytes = 0;
      let errText = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), PEER_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > MAX_PEER_BYTES) child.kill("SIGKILL");
        else out.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        errText = (errText + chunk.toString("utf8")).slice(-2000);
      });
      child.stdin.on("error", () => {}); // ssh may exit before reading; the exit code reports why
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new PeerUnreachable(`could not run ssh: ${err.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        // 255 is ssh's own failure (no route, refused, bad key): the only case worth another host.
        if (code === 255) return reject(new PeerUnreachable(`cannot reach ${host}: ${errText.trim()}`));
        let response: PeerResponse | null = null;
        try {
          response = JSON.parse(Buffer.concat(out).toString("utf8")) as PeerResponse;
        } catch {
          response = null;
        }
        if (!response || response.v !== PEER_PROTOCOL) {
          return reject(new Error(`companion ${host} gave no usable answer (exit ${code}): ${errText.trim()}`));
        }
        if (!response.ok) return reject(new Error(`companion ${host}: ${response.error ?? "request failed"}`));
        resolve(response);
      });
      child.stdin.end(JSON.stringify(request));
    });
}
