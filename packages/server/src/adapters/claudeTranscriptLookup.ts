import fs from "node:fs";
import path from "node:path";

const MAX_CLAUDE_PROJECT_DIRS = 500;
const MAX_CODEX_DAY_DIRS = 400;

async function isRegularNonSymlinkFileAsync(target: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(target);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Encode a working directory into Claude Code's `~/.claude/projects/<dir>` slug
 * (e.g. "/Users/alice/Code/desk-v2" -> "-Users-alice-Code-desk-v2").
 */
export function encodeClaudeProjectDirName(cwd: string): string | null {
  const trimmed = cwd.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const slug = trimmed.replace(/[^A-Za-z0-9-]/g, "-");
  return slug && slug !== "." && slug !== ".." ? slug : null;
}

/**
 * Locate a Claude session transcript directly via encoded cwd first (O(1)),
 * then fall back to checking direct `<sid>.jsonl` stat across project directories
 * sorted by newest directory mtime without ever enumerating thousands of old session files.
 */
export async function findClaudeTranscriptPathAsync(
  homeDir: string,
  sessionId: string,
  cwd: string | null | undefined
): Promise<string | null> {
  const projectsRoot = path.join(homeDir, ".claude", "projects");
  const fileName = `${sessionId}.jsonl`;

  if (cwd) {
    const encoded = encodeClaudeProjectDirName(cwd);
    if (encoded) {
      const direct = path.join(projectsRoot, encoded, fileName);
      if (await isRegularNonSymlinkFileAsync(direct)) return direct;
    }
  }

  let dirEntries: fs.Dirent[];
  try {
    dirEntries = await fs.promises.readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const dirsWithMtime: Array<{ readonly full: string; readonly mtimeMs: number }> = [];
  for (const entry of dirEntries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const full = path.join(projectsRoot, entry.name);
    try {
      const st = await fs.promises.lstat(full);
      if (st.isDirectory()) {
        dirsWithMtime.push({ full, mtimeMs: st.mtimeMs });
      }
    } catch {
      // ignore unreadable entry
    }
  }
  dirsWithMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const dir of dirsWithMtime.slice(0, MAX_CLAUDE_PROJECT_DIRS)) {
    const candidate = path.join(dir.full, fileName);
    if (await isRegularNonSymlinkFileAsync(candidate)) return candidate;
  }
  return null;
}

/**
 * Locate a Codex rollout transcript by walking `~/.codex/sessions/YYYY/MM/DD` in
 * reverse chronological order (newest date folders first) and stopping at the first match.
 */
export async function findCodexTranscriptPathAsync(
  homeDir: string,
  sessionId: string
): Promise<string | null> {
  const sessionsRoot = path.join(homeDir, ".codex", "sessions");
  const suffix = `-${sessionId}.jsonl`;

  const listSubdirsDesc = async (dir: string): Promise<string[]> => {
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      return entries
        .filter((e) => !e.isSymbolicLink() && e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a));
    } catch {
      return [];
    }
  };

  let daysScanned = 0;
  for (const year of await listSubdirsDesc(sessionsRoot)) {
    const yearDir = path.join(sessionsRoot, year);
    for (const month of await listSubdirsDesc(yearDir)) {
      const monthDir = path.join(yearDir, month);
      for (const day of await listSubdirsDesc(monthDir)) {
        if (daysScanned >= MAX_CODEX_DAY_DIRS) return null;
        daysScanned++;
        const dayDir = path.join(monthDir, day);
        let files: fs.Dirent[];
        try {
          files = await fs.promises.readdir(dayDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (f.isSymbolicLink() || !f.isFile()) continue;
          if (!f.name.startsWith("rollout-") || !f.name.endsWith(suffix)) continue;
          const candidate = path.join(dayDir, f.name);
          if (await isRegularNonSymlinkFileAsync(candidate)) return candidate;
        }
      }
    }
  }
  return null;
}
