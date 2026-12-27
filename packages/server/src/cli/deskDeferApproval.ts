#!/usr/bin/env node
/**
 * desk-defer-approval: queue one gated command for approval, without stopping at a prompt (JND-167).
 * Talks only to the local Desk Server at http://127.0.0.1:${DESK_PORT:-8765}. It can queue, never approve.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ApprovalMutationResponse } from "@desk-v2/schema";

interface Post {
  readonly method: "POST";
  readonly headers: Record<string, string>;
  readonly body: string;
}

const ANSWER_TIMEOUT_MS = 120_000;

/**
 * Sends the command straight to this Mac. `fetch` would follow a redirect, and with NODE_USE_ENV_PROXY it would
 * hand the command to whatever HTTP_PROXY names.
 */
export function postDirect(url: string, { method, headers, body }: Post): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers, agent: false }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk));
      answer.on("error", reject);
      answer.on("end", () => {
        const text = Buffer.concat(chunks);
        const status = answer.statusCode ?? 500;
        resolve(new Response([204, 205, 304].includes(status) ? null : text, { status }));
      });
    });
    request.setTimeout(ANSWER_TIMEOUT_MS, () => request.destroy(new Error("Desk Server did not answer")));
    request.on("error", reject);
    request.end(body);
  });
}

export interface DeskDeferApprovalIo {
  readonly fetch: (url: string, post: Post) => Promise<Response>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: () => string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly readStdin: () => Promise<string>;
}

const MAX_STDIN_BYTES = 64 * 1024;

const USAGE = `Usage: desk-defer-approval [--reason "why it is needed"] [--cwd DIR] [--json] '<command>'

Puts one command in the Desk approvals queue and returns at once. Nothing runs until a person approves it.
Give the whole command as one quoted argument, or '-' to read it from stdin.

Exit codes: 0 queued (or already waiting), 1 refused or Desk not reachable, 2 wrong usage.
Environment: DESK_PORT (default 8765); HERDR_PANE_ID (set by Herdr) tells Desk which Space asks.`;

export async function runDeskDeferApproval(argv: ReadonlyArray<string>, io: DeskDeferApprovalIo): Promise<number> {
  const usage = (message: string): number => {
    io.err(`desk-defer-approval: ${message}`);
    io.err(USAGE);
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        reason: { type: "string" },
        cwd: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean" },
      },
    });
  } catch (err) {
    return usage(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  if (positionals.length !== 1) return usage("give the whole command as one quoted argument.");
  const port = io.env.DESK_PORT?.trim() || "8765";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) return usage("DESK_PORT must be a port number.");

  const base = `http://127.0.0.1:${Number(port)}`;
  try {
    const command = positionals[0] === "-" ? await io.readStdin() : positionals[0]!;
    if (!command.trim()) return usage("the command is empty.");
    const res = await io
      .fetch(`${base}/api/approvals/defer`, {
        method: "POST",
        headers: { Origin: base, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          command,
          cwd: path.resolve(io.cwd(), values.cwd ?? "."),
          ...(values.reason ? { reason: values.reason } : {}),
          paneId: io.env.HERDR_PANE_ID?.trim() || null,
        }),
      })
      .catch(() => {
        throw new Error(`cannot reach Desk Server at ${base} (is desk-server running?)`);
      });
    const body = (await res.json().catch(() => null)) as ApprovalMutationResponse | null;
    if (values.json && body) io.out(JSON.stringify(body));
    if (!res.ok || !body?.item) {
      io.err(`desk-defer-approval: ${body?.error ?? `Desk Server answered ${res.status}`}`);
      return 1;
    }
    if (!values.json) {
      const { id, title, bulkEligible } = body.item;
      io.out(`${res.status === 201 ? "Queued" : "Already waiting"} as ${id}: ${title}`);
      if (!bulkEligible) io.out("It needs its own approval; Bulk Approve leaves it out.");
      io.out("It has not run. Do not run it yourself. Continue with work that does not depend on it.");
    }
    return 0;
  } catch (err) {
    io.err(`desk-defer-approval: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_STDIN_BYTES) throw new Error("the command on stdin is too long.");
    chunks.push(buf);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    // Replacing the broken bytes would queue another command than the one that was sent.
    throw new Error("the command on stdin is not valid UTF-8 text.");
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fileURLToPath(import.meta.url)) {
  void runDeskDeferApproval(process.argv.slice(2), {
    fetch: postDirect,
    env: process.env,
    cwd: () => process.cwd(),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    readStdin: readAllStdin,
  }).then((code) => {
    process.exitCode = code;
  });
}
