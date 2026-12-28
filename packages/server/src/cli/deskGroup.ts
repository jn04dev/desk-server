#!/usr/bin/env node
/**
 * desk-group: lets an agent sort Spaces into the groups of the left rail (JND-182). Talks only to the local Desk
 * Server at http://127.0.0.1:${DESK_PORT:-8765} and keeps no state. It always speaks as an agent, so it can never
 * change what a person chose.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DeskSnapshot, SpaceGroupsResponse } from "@desk-v2/schema";

export interface DeskGroupIo {
  readonly fetch: typeof fetch;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE = `Usage: desk-group <command>

Commands:
  list                                   the groups and the Spaces in them
  assign "GROUP" [--space KEY|ID|LABEL]  put a Space into a group, which is made when it is missing

Without --space it is the Space this agent runs in (HERDR_WORKSPACE_ID).
Exit code 3: a person chose otherwise, and that choice stays. Do not try again.
Environment: DESK_PORT (default 8765).`;

class UsageError extends Error {}

/** The words of a command, and the value of --space. */
function parseArgs(argv: ReadonlyArray<string>): { readonly words: string[]; readonly space: string | undefined } {
  const words: string[] = [];
  let space: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--space") {
      space = argv[++i];
      if (!space?.trim()) throw new UsageError("--space needs a value.");
    } else if (arg.startsWith("--")) {
      throw new UsageError(`unknown option '${arg}'.`);
    } else {
      words.push(arg);
    }
  }
  return { words, space };
}

function formatGroups({ spaces, spaceGroups }: DeskSnapshot): string[] {
  const placeOf = new Map(spaceGroups?.assignments.map((a) => [a.workspaceId, a]));
  const groupIds = new Set(spaceGroups?.groups.map((g) => g.id));
  const rows = (groupId: string | null) =>
    spaces.flatMap((s) => {
      const place = placeOf.get(s.workspaceId);
      const at = place?.groupId && groupIds.has(place.groupId) ? place.groupId : null;
      if (at !== groupId) return [];
      return [`  ${s.label}${place ? ` (${place.assignedBy === "user" ? "person" : "agent"})` : ""}`];
    });
  const ungrouped = rows(null);
  return [
    ...(spaceGroups?.groups ?? []).flatMap((g) => [g.name, ...rows(g.id)]),
    ...(ungrouped.length > 0 ? ["Ungrouped", ...ungrouped] : []),
  ];
}

export async function runDeskGroup(argv: ReadonlyArray<string>, io: DeskGroupIo): Promise<number> {
  const base = `http://127.0.0.1:${io.env.DESK_PORT?.trim() || "8765"}`;
  const call = async <T>(method: string, route: string, body?: object): Promise<{ status: number; json: T }> => {
    try {
      const res = await io.fetch(`${base}${route}`, {
        method,
        headers: { Origin: base, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as T };
    } catch {
      throw new Error(`cannot reach Desk Server at ${base} (is desk-server running?)`);
    }
  };

  const getSnapshot = async (): Promise<DeskSnapshot> => {
    const { status, json } = await call<Partial<DeskSnapshot> & { readonly error?: string }>("GET", "/api/snapshot");
    if (status !== 200 || !json.spaces) throw new Error(json.error ?? `the request failed (HTTP ${status})`);
    return json as DeskSnapshot;
  };

  try {
    if (argv.includes("--help") || argv[0] === "help") {
      io.out(USAGE);
      return 0;
    }
    const { words, space: wanted } = parseArgs(argv);
    const [command, name, ...extra] = words;
    if (extra.length > 0) throw new UsageError(`unexpected argument '${extra[0]}'. Put a name with spaces in quotes.`);
    if (command === "list" && name === undefined && wanted === undefined) {
      for (const line of formatGroups(await getSnapshot())) io.out(line);
      return 0;
    }
    if (command !== "assign") throw new UsageError(command ? `cannot do '${argv.join(" ")}'.` : "a command is needed.");
    if (!name?.trim()) throw new UsageError("assign needs the name of a group.");
    const target = (wanted ?? io.env.HERDR_WORKSPACE_ID ?? "").trim();
    if (!target) throw new UsageError("this is not a Herdr Space, so --space is needed.");

    const { spaces } = await getSnapshot();
    const space =
      spaces.find((s) => s.workspaceId === target || s.spaceKey === target) ??
      spaces.find((s) => s.label.toLowerCase() === target.toLowerCase());
    if (!space) throw new Error(`there is no Space '${target}'.`);
    const { status, json } = await call<SpaceGroupsResponse>("POST", `/api/spaces/${encodeURIComponent(space.spaceKey)}/group`, {
      groupName: name,
      source: "agent",
    });
    if (!json.ok) {
      io.err(`desk-group: ${json.error ?? `the request failed (HTTP ${status})`}`);
      return status === 409 ? 3 : 1;
    }
    io.out(`${space.label} is in ${json.group?.name ?? name}`);
    return 0;
  } catch (err) {
    io.err(`desk-group: ${err instanceof Error ? err.message : String(err)}`);
    if (!(err instanceof UsageError)) return 1;
    io.err(USAGE);
    return 2;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && fs.existsSync(invokedPath) && fs.realpathSync(invokedPath) === fileURLToPath(import.meta.url)) {
  void runDeskGroup(process.argv.slice(2), {
    fetch: globalThis.fetch,
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }).then((code) => {
    process.exitCode = code;
  });
}
