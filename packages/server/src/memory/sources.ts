import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MemoryProvider } from "@desk-v2/schema";

/**
 * Finds the transcripts Claude Code, Codex and Antigravity keep on this host. Read-only: nothing here or
 * anywhere in the memory engine writes to, moves or deletes a provider's file. Symlinks are not followed.
 */

export interface TranscriptSource {
  /** Stable across the rename Codex makes when it compresses an old rollout. */
  readonly id: string;
  readonly provider: MemoryProvider;
  readonly sessionId: string;
  /** A Claude subagent transcript: archived with its session, not indexed. */
  readonly subagent: boolean;
  readonly path: string;
  readonly zstd: boolean;
  readonly inode: string;
  readonly size: number;
  readonly mtimeMs: number;
}

const UUID_TAIL_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const MAX_SUBAGENT_DEPTH = 4;

export function sourceId(provider: MemoryProvider, key: string): string {
  return crypto.createHash("sha256").update(`${provider}:${key}`).digest("hex").slice(0, 32);
}

async function entries(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function source(
  provider: MemoryProvider,
  key: string,
  sessionId: string,
  file: string,
  subagent = false
): Promise<TranscriptSource | null> {
  try {
    const st = await fs.promises.lstat(file);
    if (!st.isFile() || st.size === 0) return null;
    return {
      id: sourceId(provider, key),
      provider,
      sessionId,
      subagent,
      path: file,
      zstd: file.endsWith(".zst"),
      inode: String(st.ino),
      size: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
    };
  } catch {
    return null;
  }
}

async function claudeSources(homeDir: string): Promise<TranscriptSource[]> {
  const root = path.join(homeDir, ".claude", "projects");
  const found: Array<TranscriptSource | null> = [];
  const subagents = async (project: string, sessionId: string, dir: string, depth: number): Promise<void> => {
    for (const entry of await entries(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < MAX_SUBAGENT_DEPTH) await subagents(project, sessionId, full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const rel = path.relative(path.join(root, project), full);
        found.push(await source("claude", `${project}/${rel}`, sessionId, full, true));
      }
    }
  };
  for (const project of await entries(root)) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(root, project.name);
    for (const entry of await entries(projectDir)) {
      const full = path.join(projectDir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const sessionId = entry.name.slice(0, -".jsonl".length);
        found.push(await source("claude", `${project.name}/${sessionId}`, sessionId, full));
      } else if (entry.isDirectory()) {
        await subagents(project.name, entry.name, path.join(full, "subagents"), 1);
      }
    }
  }
  return found.filter((s): s is TranscriptSource => s !== null);
}

async function codexSources(homeDir: string): Promise<TranscriptSource[]> {
  const found = new Map<string, TranscriptSource>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const entry of await entries(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) await walk(full, depth + 1);
      else if (entry.isFile() && entry.name.startsWith("rollout-")) {
        const name = entry.name.replace(/\.zst$/, "");
        if (!name.endsWith(".jsonl")) continue;
        const stem = name.slice(0, -".jsonl".length);
        const item = await source("codex", stem, UUID_TAIL_RE.exec(stem)?.[1] ?? stem, full);
        // While Codex compresses a rollout both copies exist: the plain file is the complete one.
        if (item && (!found.has(item.id) || !item.zstd)) found.set(item.id, item);
      }
    }
  };
  await walk(path.join(homeDir, ".codex", "sessions"), 0);
  return [...found.values()];
}

async function agySources(homeDir: string): Promise<TranscriptSource[]> {
  const root = path.join(homeDir, ".gemini", "antigravity-cli", "brain");
  const found: TranscriptSource[] = [];
  for (const brain of await entries(root)) {
    if (!brain.isDirectory()) continue;
    const logs = path.join(root, brain.name, ".system_generated", "logs");
    const item =
      (await source("agy", brain.name, brain.name, path.join(logs, "transcript_full.jsonl"))) ??
      (await source("agy", brain.name, brain.name, path.join(logs, "transcript.jsonl")));
    if (item) found.push(item);
  }
  return found;
}

/** Every transcript on the host, newest first. */
export async function discoverTranscripts(homeDir: string): Promise<TranscriptSource[]> {
  const all = [
    ...(await claudeSources(homeDir)),
    ...(await codexSources(homeDir)),
    ...(await agySources(homeDir)),
  ];
  return all.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
}
