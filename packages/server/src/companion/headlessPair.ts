#!/usr/bin/env node
/**
 * desk-server-pair: create a one-time pairing code from a terminal, for hosts with no browser.
 * It calls the same loopback `POST /api/devices/pair` as the local admin page.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderUnicodeCompact } from "uqr";
import { getPairingQrPayload } from "../http/qr.js";
import { parsePort } from "./config.js";
import { loopbackJson } from "./localDesk.js";

export interface PairIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE = `Usage: desk-server-pair [--headless] [--port N] [--label "Jane's iPhone"] [--json] [--dry-run]

Creates a one-time pairing code (valid 5 minutes) on the Desk Server running on this machine.
  --headless  add the Tailscale and verification steps for a host with no screen
  --dry-run   show the request that would be sent, and send nothing`;

export async function runHeadlessPair(argv: ReadonlyArray<string>, io: PairIo): Promise<number> {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (["--headless", "--json", "--dry-run", "--help"].includes(arg)) flags.add(arg);
    else if ((arg === "--port" || arg === "--label") && argv[i + 1] !== undefined) values.set(arg, argv[++i]!);
    else {
      io.err(`desk-server-pair: unknown or incomplete argument '${arg}'.`);
      io.err(USAGE);
      return 2;
    }
  }
  if (flags.has("--help")) {
    io.out(USAGE);
    return 0;
  }

  let port: number;
  try {
    port = parsePort(values.get("--port") ?? io.env.DESK_PORT ?? io.env.DESK_V2_PORT);
  } catch (err) {
    io.err(`desk-server-pair: ${(err as Error).message}`);
    return 2;
  }
  const label = values.get("--label")?.trim() || "Remote device";
  const origin = `http://127.0.0.1:${port}`;
  if (flags.has("--dry-run")) {
    const plan = { dryRun: true, method: "POST", url: `${origin}/api/devices/pair`, origin, host: `127.0.0.1:${port}`, label };
    io.out(flags.has("--json") ? JSON.stringify(plan) : `Would send POST ${plan.url} (Origin ${origin}) for '${label}'. Nothing sent.`);
    return 0;
  }

  try {
    const res = await loopbackJson(port, "POST", "/api/devices/pair", { label });
    const body = res.json;
    if (res.status !== 200 || body?.ok !== true || typeof body.code !== "string") {
      io.err(`desk-server-pair: the server refused (HTTP ${res.status}): ${body?.error ?? "no reason given"}`);
      return 1;
    }
    const pairUrl: string | null = typeof body.pairUrl === "string" ? body.pairUrl : null;
    if (flags.has("--json")) {
      io.out(JSON.stringify({ ok: true, code: body.code, label: body.label, expiresAt: body.expiresAt, pairUrl }));
      return 0;
    }
    const minutes = Math.max(0, Math.round((body.expiresAt - Date.now()) / 60_000));
    io.out(`Pairing code for ${body.label} (one use, expires in ${minutes} min at ${new Date(body.expiresAt).toLocaleTimeString()}):`);
    io.out("");
    io.out(`  ${body.code}`);
    io.out("");
    io.out(renderUnicodeCompact(getPairingQrPayload({ pairUrl, code: body.code }), { ecc: "M", border: 2 }));
    io.out("");
    if (pairUrl) {
      io.out(`Claim URL (Tailnet only): ${pairUrl}`);
      io.out("On the iPhone: join the same Tailnet, then scan the QR code in Desk, or paste the claim URL.");
    } else {
      io.out("No Tailnet address is configured, so the QR code holds the code only and a phone cannot reach this host yet.");
      io.out('Set "tailnet": { "enabled": true, "host": "<name>.ts.net", "https": true, "logins": ["you@example.com"] }');
      io.out("in config.json in the Desk state folder, restart desk-server, then run this again.");
    }
    if (flags.has("--headless")) {
      io.out("");
      io.out("Headless checks on this host:");
      io.out("  tailscale serve --bg --https=443 http://127.0.0.1:8766   (serve, never funnel: Funnel is refused)");
      io.out(`  curl -s ${origin}/api/health`);
      io.out("  journalctl --user -u desk-server -n 50");
    }
    return 0;
  } catch (err) {
    io.err(`desk-server-pair: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fileURLToPath(import.meta.url)) {
  void runHeadlessPair(process.argv.slice(2), {
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }).then((code) => {
    process.exitCode = code;
  });
}
