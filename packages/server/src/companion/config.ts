/**
 * Settings for the optional always-on companion host. They live in their own file,
 * `<stateDir>/companion.json`, so an install without it behaves exactly as before:
 * the server never reads it and nothing polls.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CompanionConfig {
  /** SSH destination of the companion on the LAN, for example `me@pi.local`. */
  readonly host: string | null;
  /** Tried only when `host` cannot be reached, for example the Tailscale name. */
  readonly fallbackHost: string | null;
  /** Command on the companion that runs this CLI. The remote shell expands `~`. */
  readonly remoteCommand: string;
  /** Labels of Spaces that never sync. */
  readonly excludeSpaces: ReadonlyArray<string>;
}

export const DEFAULT_REMOTE_COMMAND = "~/.local/bin/desk-companion-sync";

export function companionStateDir(env: Readonly<Record<string, string | undefined>>): string {
  return env.DESK_V2_STATE_DIR?.trim() || path.join(os.homedir(), ".desk-v2");
}

export function parsePort(raw: string | undefined, fallback = 8765): number {
  if (raw === undefined || !raw.trim()) return fallback;
  const n = Number(raw.trim());
  if (!/^\d{1,5}$/.test(raw.trim()) || n < 1 || n > 65535) throw new Error(`invalid port '${raw}'`);
  return n;
}

/** An SSH destination that cannot be read as an ssh option or carry shell text. */
export function checkSshHost(raw: string): string {
  const host = raw.trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.@:%-]{0,252}$/.test(host)) {
    throw new Error(`invalid SSH host '${host.slice(0, 64)}'`);
  }
  return host;
}

function optionalString(value: unknown, name: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new Error(`companion.json: '${name}' must be a string`);
  return value.trim() || null;
}

/** A broken file is an error, never "no settings": a silently dropped `excludeSpaces` would leak a Space. */
export function loadCompanionConfig(stateDir: string): CompanionConfig {
  const file = path.join(stateDir, "companion.json");
  let raw: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new Error(`${file} is not valid JSON`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${file} must hold a JSON object`);
    }
    raw = parsed as Record<string, unknown>;
  }
  const exclude = raw.excludeSpaces ?? [];
  if (!Array.isArray(exclude) || exclude.some((x) => typeof x !== "string")) {
    throw new Error("companion.json: 'excludeSpaces' must be a list of Space labels");
  }
  const host = optionalString(raw.host, "host");
  const fallbackHost = optionalString(raw.fallbackHost, "fallbackHost");
  const remoteCommand = optionalString(raw.remoteCommand, "remoteCommand") ?? DEFAULT_REMOTE_COMMAND;
  if (/[\r\n\0]/.test(remoteCommand)) throw new Error("companion.json: 'remoteCommand' must be one line");
  return {
    host: host === null ? null : checkSshHost(host),
    fallbackHost: fallbackHost === null ? null : checkSshHost(fallbackHost),
    remoteCommand,
    excludeSpaces: exclude as string[],
  };
}
