#!/usr/bin/env node
/**
 * desk-agenda: stateless Chief-of-Staff CLI for Desk Agenda v2 (JND-125).
 * Talks only to the local Desk Server at http://127.0.0.1:${DESK_PORT:-8765}/api/agenda; no daemons, no state.
 * Mutations default to `actor: "agent"`; `--as-user` marks a human edit (stamps `userEditedAt`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface DeskAgendaIo {
  readonly fetch: typeof fetch;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly readFile: (filePath: string) => string;
  readonly readStdin: () => Promise<string>;
}

const MAX_DETAILS_FILE_BYTES = 16 * 1024;
const MAX_RECONCILE_FILE_BYTES = 4 * 1024 * 1024;

const USAGE = `Usage: desk-agenda <command> [options]

Commands:
  list [--json] [--all]
  upsert --title "..." [--source-ref REF] [--parent ID|REF] [--subtitle "..."]
         [--details "..." | --details-file PATH|-] [--horizon today|this_week|later]
         [--priority high|normal] [--rank N] [--status STATUS] [--space KEY|ID|LABEL]
         [--curator NAME] [--link kind:label:target]... [--local] [--as-user] [--force] [--json]
  update ID|REF [--title ...] [--status open|in_progress|waiting|done|snoozed] [--details ...]
         [--details-file PATH|-] [--subtitle ...] [--horizon ...] [--priority ...] [--rank N]
         [--parent ID|REF|none] [--space ...|none] [--link ...]... [--as-user] [--force] [--json]
  done ID|REF [--as-user] [--force]
  remove ID|REF [--as-user] [--hard] [--force]
  reconcile --file PATH|-

Environment: DESK_PORT (default 8765), DESK_AGENDA_CURATOR (default curator for upsert).`;

const BOOLEAN_FLAGS = new Set(["json", "all", "as-user", "force", "hard", "local", "help"]);
const REPEATABLE = new Set(["link"]);
const EDIT_FLAGS = [
  "title", "subtitle", "details", "details-file", "horizon", "priority", "rank", "status",
  "space", "curator", "link", "local", "parent", "as-user", "force", "json",
];
/** Flags each command accepts; anything else is a usage error (catches typos such as --detials). */
const COMMAND_FLAGS: Record<string, ReadonlySet<string>> = {
  list: new Set(["json", "all"]),
  upsert: new Set([...EDIT_FLAGS, "source-ref"]),
  update: new Set(EDIT_FLAGS),
  done: new Set(["as-user", "force", "json"]),
  remove: new Set(["as-user", "hard", "force", "json"]),
  reconcile: new Set(["file", "json"]),
};

interface ParsedArgs {
  readonly positional: string[];
  readonly flags: Map<string, string[]>;
}

class UsageError extends Error {}

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    let value: string;
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq > 0) throw new UsageError(`--${name} takes no value.`);
      value = "1";
    } else if (eq > 0) {
      value = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`--${name} needs a value.`);
      value = next;
      i++;
    }
    const list = flags.get(name) ?? [];
    if (list.length > 0 && !REPEATABLE.has(name)) throw new UsageError(`--${name} given more than once.`);
    list.push(value);
    flags.set(name, list);
  }
  return { positional, flags };
}

const one = (a: ParsedArgs, name: string): string | undefined => a.flags.get(name)?.[0];
const has = (a: ParsedArgs, name: string): boolean => a.flags.has(name);

function parseLink(raw: string): { kind: string; label: string; target: string } {
  const first = raw.indexOf(":");
  const second = first >= 0 ? raw.indexOf(":", first + 1) : -1;
  if (first <= 0 || second < 0) throw new UsageError(`--link must be kind:label:target (got '${raw}').`);
  const kind = raw.slice(0, first);
  if (!["file", "url", "linear", "space"].includes(kind)) {
    throw new UsageError(`--link kind must be file, url, linear or space (got '${kind}').`);
  }
  const label = raw.slice(first + 1, second);
  return { kind, label, target: raw.slice(second + 1) };
}

function parseRank(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^-?\d{1,7}$/.test(raw)) throw new UsageError("--rank must be an integer.");
  return Number(raw);
}

async function readDetails(a: ParsedArgs, io: DeskAgendaIo): Promise<string | null | undefined> {
  const file = one(a, "details-file");
  const inline = one(a, "details");
  if (file !== undefined && inline !== undefined) throw new UsageError("Use --details or --details-file, not both.");
  if (inline !== undefined) return inline;
  if (file === undefined) return undefined;
  const text = file === "-" ? await io.readStdin() : io.readFile(file);
  if (Buffer.byteLength(text, "utf8") > MAX_DETAILS_FILE_BYTES) {
    throw new UsageError(`Details file is larger than ${MAX_DETAILS_FILE_BYTES} bytes.`);
  }
  return text;
}

async function editableFields(a: ParsedArgs, io: DeskAgendaIo): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  const set = (key: string, value: unknown) => {
    if (value !== undefined) body[key] = value;
  };
  set("title", one(a, "title"));
  set("subtitle", one(a, "subtitle"));
  set("detailsMarkdown", await readDetails(a, io));
  set("status", one(a, "status"));
  set("horizon", one(a, "horizon"));
  set("priority", one(a, "priority"));
  set("rank", parseRank(one(a, "rank")));
  set("curator", one(a, "curator"));
  const space = one(a, "space");
  if (space !== undefined) body.space = space === "none" ? null : space;
  const parent = one(a, "parent");
  if (parent !== undefined) body.parent = parent === "none" ? null : parent;
  const links = a.flags.get("link");
  if (links) body.links = links.map(parseLink);
  if (has(a, "local")) body.local = true;
  body.actor = has(a, "as-user") ? "user" : "agent";
  if (has(a, "force")) body.force = true;
  return body;
}

function statusMark(status: string): string {
  switch (status) {
    case "done":
      return "[x]";
    case "in_progress":
      return "[~]";
    case "waiting":
      return "[w]";
    case "snoozed":
      return "[z]";
    default:
      return "[ ]";
  }
}

interface ListedItem {
  readonly id: string;
  readonly parentId: string | null;
  readonly title: string;
  readonly status: string;
  readonly horizon: string;
  readonly priority: string;
  readonly sourceRef: string | null;
  readonly spaceLabel: string | null;
  readonly spaceId: string | null;
  readonly userEditedAt: string | null;
  readonly dismissedAt: string | null;
}

export function formatAgendaTree(summary: {
  readonly openObjectiveCount: number;
  readonly openSubtaskCount: number;
  readonly items: ReadonlyArray<ListedItem>;
}): string[] {
  const lines = [`Agenda: ${summary.openObjectiveCount} open objectives, ${summary.openSubtaskCount} open sub-tasks`];
  for (const it of summary.items) {
    const tags = [
      it.parentId ? null : it.horizon,
      it.priority === "high" ? "high" : null,
      it.spaceLabel ?? it.spaceId ? `@${it.spaceLabel ?? it.spaceId}` : null,
      it.sourceRef ? `ref:${it.sourceRef}` : null,
      it.userEditedAt ? "user-edited" : null,
      it.dismissedAt ? "dismissed" : null,
    ].filter(Boolean);
    const indent = it.parentId ? "    " : "";
    lines.push(`${indent}${statusMark(it.status)} ${it.title}  #${it.id}${tags.length ? `  (${tags.join(", ")})` : ""}`);
  }
  if (summary.items.length === 0) lines.push("(empty)");
  return lines;
}

export async function runDeskAgenda(argv: ReadonlyArray<string>, io: DeskAgendaIo): Promise<number> {
  const port = (io.env.DESK_PORT ?? "8765").trim() || "8765";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    io.err("desk-agenda: DESK_PORT must be a port number.");
    return 2;
  }
  const base = `http://127.0.0.1:${port}`;

  const call = async (method: string, apiPath: string, body?: unknown): Promise<{ status: number; json: any }> => {
    let res: Response;
    try {
      res = await io.fetch(`${base}${apiPath}`, {
        method,
        headers: {
          Origin: base,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error(`cannot reach Desk Server at ${base} (is desk-server running?)`);
    }
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };

  const report = (r: { status: number; json: any }, asJson: boolean): number => {
    if (asJson) io.out(JSON.stringify(r.json, null, 2));
    const j = r.json ?? {};
    if (r.status >= 400 || j.ok === false) {
      if (!asJson) io.err(`desk-agenda: ${j.error ?? `request failed (HTTP ${r.status})`}`);
      if (j.skippedByUserOverride) io.err("desk-agenda: skipped, the user edited this item (use --force to override).");
      if (j.skippedTombstoned) io.err("desk-agenda: skipped, the user dismissed this item.");
      return r.status === 409 && (j.skippedByUserOverride || j.skippedTombstoned) ? 3 : 1;
    }
    if (!asJson) {
      if (j.item) io.out(`${j.created ? "created" : j.changed ? "updated" : "unchanged"} ${j.item.id}  ${j.item.title}`);
      else if (Array.isArray(j.removedIds)) io.out(`removed ${j.removedIds.join(", ")}`);
      if (j.skippedByUserOverride) {
        io.err(`desk-agenda: user-edited, kept the user's ${(j.protectedFields ?? []).join(", ")} (use --force to override).`);
      }
      if (j.skippedTombstoned) io.err("desk-agenda: skipped, the user dismissed this item; it will not be resurrected.");
    }
    return 0;
  };

  try {
    const a = parseArgs(argv);
    const [command, ref, ...extra] = a.positional;
    const asJson = has(a, "json");
    if (has(a, "help")) {
      io.out(USAGE);
      return 0;
    }
    if (extra.length > 0) throw new UsageError(`unexpected argument '${extra[0]}'.`);
    if ((command === "list" || command === "reconcile") && ref !== undefined) {
      throw new UsageError(`unexpected argument '${ref}'.`);
    }
    const allowed = command ? COMMAND_FLAGS[command] : undefined;
    if (allowed) {
      for (const name of a.flags.keys()) {
        if (!allowed.has(name)) throw new UsageError(`${command} does not take --${name}.`);
      }
    }
    const refPath = () => {
      if (!ref || !ref.trim()) throw new UsageError(`${command} needs an item id or source-ref.`);
      return `/api/agenda/items/${encodeURIComponent(ref.trim())}`;
    };
    switch (command) {
      case "list": {
        const query = has(a, "all") ? "?includeDone=1&includeDismissed=1" : "";
        const r = await call("GET", `/api/agenda${query}`);
        if (r.status >= 400 || !r.json) return report(r, asJson);
        if (asJson) io.out(JSON.stringify(r.json, null, 2));
        else for (const line of formatAgendaTree(r.json)) io.out(line);
        return 0;
      }
      case "upsert": {
        if (ref !== undefined) throw new UsageError("upsert takes no positional argument; use --source-ref.");
        const body = await editableFields(a, io);
        const sourceRef = one(a, "source-ref");
        if (sourceRef !== undefined) body.sourceRef = sourceRef;
        if (body.curator === undefined && io.env.DESK_AGENDA_CURATOR) body.curator = io.env.DESK_AGENDA_CURATOR;
        if (body.title === undefined) throw new UsageError("upsert needs --title.");
        return report(await call("POST", "/api/agenda/items", body), asJson);
      }
      case "update": {
        const body = await editableFields(a, io);
        return report(await call("PATCH", refPath(), body), asJson);
      }
      case "done": {
        const body = { status: "done", actor: has(a, "as-user") ? "user" : "agent", ...(has(a, "force") ? { force: true } : {}) };
        return report(await call("PATCH", refPath(), body), asJson);
      }
      case "remove": {
        const params = new URLSearchParams({ actor: has(a, "as-user") ? "user" : "agent" });
        if (has(a, "hard")) params.set("hard", "1");
        if (has(a, "force")) params.set("force", "1");
        return report(await call("DELETE", `${refPath()}?${params.toString()}`), asJson);
      }
      case "reconcile": {
        const file = one(a, "file");
        if (!file) throw new UsageError("reconcile needs --file PATH or --file -.");
        const text = file === "-" ? await io.readStdin() : io.readFile(file);
        if (Buffer.byteLength(text, "utf8") > MAX_RECONCILE_FILE_BYTES) {
          throw new UsageError("Reconcile file is larger than 4 MB.");
        }
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new UsageError("Reconcile file is not valid JSON.");
        }
        const r = await call("POST", "/api/agenda/reconcile", payload);
        if (r.status >= 400 || !r.json?.ok) return report(r, asJson);
        if (asJson) io.out(JSON.stringify(r.json, null, 2));
        else {
          const j = r.json;
          io.out(
            `reconciled: ${j.created} created, ${j.updated} updated, ${j.unchanged} unchanged, ` +
              `${j.skippedUserEdited} kept user edits, ${j.skippedTombstoned} dismissed by user, ` +
              `${j.skippedConflicts ?? 0} hierarchy conflicts, ${j.pruned} pruned`
          );
        }
        return 0;
      }
      case undefined:
      case "help":
      case "-h":
        io.out(USAGE);
        return command === undefined ? 2 : 0;
      default:
        throw new UsageError(`unknown command '${command}'.`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`desk-agenda: ${err.message}`);
      io.err(USAGE);
      return 2;
    }
    io.err(`desk-agenda: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > MAX_RECONCILE_FILE_BYTES) throw new UsageError("stdin input is larger than 4 MB.");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function readBoundedFile(filePath: string): string {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new UsageError(`${filePath} is not a file.`);
  if (st.size > MAX_RECONCILE_FILE_BYTES) throw new UsageError(`${filePath} is larger than 4 MB.`);
  return fs.readFileSync(filePath, "utf8");
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fileURLToPath(import.meta.url)) {
  void runDeskAgenda(process.argv.slice(2), {
    fetch: globalThis.fetch,
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    readFile: readBoundedFile,
    readStdin: readAllStdin,
  }).then((code) => {
    process.exitCode = code;
  });
}
