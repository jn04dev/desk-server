#!/usr/bin/env node
/**
 * desk-companion-sync: one-shot two-way sync of Space feeds and the Agenda with an always-on companion
 * host over SSH. No daemon. Without `<stateDir>/companion.json` (or `--host`) it does nothing.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSshHost, companionStateDir, loadCompanionConfig, parsePort } from "./config.js";
import {
  handlePeerRequest,
  MAX_PEER_BYTES,
  PEER_PROTOCOL,
  PeerUnreachable,
  sshPeer,
  type Peer,
  type PeerRequest,
} from "./peer.js";
import { runSync } from "./sync.js";

export interface CompanionIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly readStdin: () => Promise<string>;
  readonly makePeer: (host: string, remoteCommand: string) => Peer;
}

const USAGE = `Usage: desk-companion-sync [--dry-run] [--json] [--host USER@HOST] [--feeds-only | --agenda-only]

Syncs Space feeds and the Agenda with the companion host named in <state dir>/companion.json.
Private (local) records and Spaces are never sent. Nothing is deleted or overwritten in a feed.

Environment: DESK_V2_STATE_DIR (default ~/.desk-v2), DESK_PORT (default 8765).`;

async function firstReachable(hosts: ReadonlyArray<string>, make: (h: string) => Peer) {
  const failures: string[] = [];
  for (const host of hosts) {
    const peer = make(host);
    try {
      await peer({ op: "ping" });
      return { host, peer };
    } catch (err) {
      if (!(err instanceof PeerUnreachable)) throw err;
      failures.push(err.message);
    }
  }
  throw new Error(failures.join("; "));
}

export async function runCompanionSync(argv: ReadonlyArray<string>, io: CompanionIo): Promise<number> {
  const flags = new Set<string>();
  let hostFlag: string | null = null;
  let peerMode = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "peer" && i === 0) peerMode = true;
    else if (["--dry-run", "--json", "--feeds-only", "--agenda-only", "--help"].includes(arg)) flags.add(arg);
    else if (arg === "--host" && argv[i + 1] !== undefined) hostFlag = argv[++i]!;
    else {
      io.err(`desk-companion-sync: unknown or incomplete argument '${arg}'.`);
      io.err(USAGE);
      return 2;
    }
  }
  if (flags.has("--help")) {
    io.out(USAGE);
    return 0;
  }

  try {
    const stateDir = companionStateDir(io.env);
    const config = loadCompanionConfig(stateDir);
    const ctx = { stateDir, port: parsePort(io.env.DESK_PORT ?? io.env.DESK_V2_PORT), excludeSpaces: config.excludeSpaces };

    if (peerMode) {
      try {
        const request = JSON.parse(await io.readStdin()) as PeerRequest;
        io.out(JSON.stringify(await handlePeerRequest(request, ctx)));
        return 0;
      } catch (err) {
        io.out(JSON.stringify({ ok: false, v: PEER_PROTOCOL, error: err instanceof Error ? err.message : String(err) }));
        return 1;
      }
    }

    if (flags.has("--feeds-only") && flags.has("--agenda-only")) {
      io.err("desk-companion-sync: use --feeds-only or --agenda-only, not both.");
      return 2;
    }
    const hosts = hostFlag !== null
      ? [checkSshHost(hostFlag)]
      : [config.host, config.fallbackHost].filter((h): h is string => h !== null);
    if (hosts.length === 0) {
      io.err(`desk-companion-sync: no companion host. Add "host" to ${path.join(stateDir, "companion.json")} or pass --host.`);
      return 2;
    }
    const { host, peer } = await firstReachable(hosts, (h) => io.makePeer(h, config.remoteCommand));
    const report = await runSync({
      ...ctx,
      peer,
      dryRun: flags.has("--dry-run"),
      feeds: !flags.has("--agenda-only"),
      agenda: !flags.has("--feeds-only"),
    });
    if (flags.has("--json")) {
      io.out(JSON.stringify({ host, ...report }));
      return 0;
    }
    const verb = report.dryRun ? "would pull" : "pulled";
    const sendVerb = report.dryRun ? "would push" : "pushed";
    io.out(`companion ${host}${report.dryRun ? " (dry run, nothing written)" : ""}`);
    if (report.feeds) io.out(`feeds: ${verb} ${report.feeds.pulled}, ${sendVerb} ${report.feeds.pushed}`);
    if (report.agenda) {
      io.out(`agenda: ${verb} ${report.agenda.pulled}, ${sendVerb} ${report.agenda.pushed}, skipped ${report.agenda.skipped}`);
    }
    return 0;
  } catch (err) {
    io.err(`desk-companion-sync: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > MAX_PEER_BYTES) throw new Error("request is too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fileURLToPath(import.meta.url)) {
  void runCompanionSync(process.argv.slice(2), {
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    readStdin: readAllStdin,
    makePeer: sshPeer,
  }).then((code) => {
    process.exitCode = code;
  });
}
