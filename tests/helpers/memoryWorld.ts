/** A temp home with Claude, Codex and Antigravity transcripts, a fake volume and a fixed clock. */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createMemoryService, type MemoryServiceOptions } from "@desk-v2/server";

export const DAY_MS = 86_400_000;
export const NOW = Date.UTC(2026, 11, 27, 12, 0, 0);

export interface Turn {
  readonly user: string;
  readonly reply: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function claudeLines(cwd: string, turns: ReadonlyArray<Turn>, atMs: number): string {
  return turns
    .flatMap((turn, i) => [
      { type: "user", uuid: `u${i}-${atMs}`, timestamp: iso(atMs), cwd, message: { role: "user", content: turn.user } },
      {
        type: "assistant",
        uuid: `a${i}-${atMs}`,
        timestamp: iso(atMs),
        cwd,
        message: { role: "assistant", content: [{ type: "text", text: turn.reply }] },
      },
    ])
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
}

export function codexLines(cwd: string, turns: ReadonlyArray<Turn>, atMs: number): string {
  const item = (role: "user" | "assistant", text: string) => ({
    type: "response_item",
    timestamp: iso(atMs),
    payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
  });
  return [{ type: "session_meta", payload: { cwd } }, ...turns.flatMap((t) => [item("user", t.user), item("assistant", t.reply)])]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
}

export function agyLines(turns: ReadonlyArray<Turn>, atMs: number): string {
  return turns
    .flatMap((t, i) => [
      { type: "USER_INPUT", step_index: i * 2, created_at: iso(atMs), content: `<USER_REQUEST>${t.user}</USER_REQUEST>` },
      { type: "PLANNER_RESPONSE", step_index: i * 2 + 1, created_at: iso(atMs), content: t.reply },
    ])
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
}

/** Text that Zstd cannot shrink much, so cap tests can fill a megabyte with a few sessions. */
export function noise(bytes: number): string {
  return crypto.randomBytes(Math.ceil((bytes * 3) / 4)).toString("base64").slice(0, bytes);
}

export function makeMemoryWorld() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-memory-")));
  const home = path.join(tmp, "home");
  const stateDir = path.join(tmp, "state");
  const volumesDir = path.join(tmp, "Volumes");
  const volume = path.join(volumesDir, "Ext");
  for (const dir of [home, stateDir, volume]) fs.mkdirSync(dir, { recursive: true });
  const state = { mounted: true, now: NOW };
  const services: Array<ReturnType<typeof createMemoryService>> = [];

  const write = (file: string, body: string | Buffer, ageDays: number): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const at = new Date(state.now - ageDays * DAY_MS);
    fs.utimesSync(file, at, at);
    return file;
  };
  const uuid = () => crypto.randomUUID();
  const claude = (turns: ReadonlyArray<Turn>, ageDays: number, opts: { sid?: string; cwd?: string } = {}) => {
    const sid = opts.sid ?? uuid();
    const cwd = opts.cwd ?? path.join(home, "Code", "app");
    const body = claudeLines(cwd, turns, state.now - ageDays * DAY_MS);
    return { sid, body, path: write(path.join(home, ".claude", "projects", "-app", `${sid}.jsonl`), body, ageDays) };
  };
  const codex = (turns: ReadonlyArray<Turn>, ageDays: number, opts: { zstd?: boolean } = {}) => {
    const sid = uuid();
    const body = codexLines(path.join(home, "Code", "cx"), turns, state.now - ageDays * DAY_MS);
    const name = `rollout-2026-12-01T10-00-00-${sid}.jsonl${opts.zstd ? ".zst" : ""}`;
    const file = path.join(home, ".codex", "sessions", "2026", "12", "01", name);
    return { sid, body, path: write(file, opts.zstd ? zlib.zstdCompressSync(body) : body, ageDays) };
  };
  const agy = (turns: ReadonlyArray<Turn>, ageDays: number) => {
    const sid = uuid();
    const body = agyLines(turns, state.now - ageDays * DAY_MS);
    const file = path.join(home, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs", "transcript_full.jsonl");
    return { sid, body, path: write(file, body, ageDays) };
  };

  const service = (extra: Partial<MemoryServiceOptions> = {}) => {
    const made = createMemoryService({
      stateDir,
      homeDir: home,
      volumesDir,
      isMounted: () => state.mounted,
      clock: () => state.now,
      ...extra,
    });
    services.push(made);
    return made;
  };

  /** Archive files under `root`, as paths relative to it. */
  const archives = (root: string): string[] =>
    fs.existsSync(root)
      ? (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl.zst")).sort()
      : [];

  return {
    tmp,
    home,
    stateDir,
    volume,
    coldRoot: path.join(volume, "desk-memory-archive"),
    state,
    write,
    claude,
    codex,
    agy,
    service,
    archives,
    unzip: (file: string) => zlib.zstdDecompressSync(fs.readFileSync(file)).toString("utf8"),
    cleanup: async () => {
      for (const s of services) await s.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}
