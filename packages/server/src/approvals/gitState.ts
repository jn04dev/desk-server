import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GitState =
  | { readonly kind: "repo"; readonly sha: string | null; readonly branch: string | null }
  /** No repository. `folder` tells this folder from another one that took its place. */
  | { readonly kind: "none"; readonly folder: string }
  | { readonly kind: "error" };

async function git(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const { PATH, HOME } = process.env;
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: 5000,
    maxBuffer: 256 * 1024,
    // A clean environment: GIT_DIR and friends would point at another repository.
    env: { PATH, HOME, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

/** Whether this folder or one above it holds a `.git`. */
function hasGitEntry(cwd: string): boolean {
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, ".git"))) return true;
    if (path.dirname(folder) === folder) return false;
  }
}

export async function readGitState(cwd: string): Promise<GitState> {
  try {
    await git(cwd, ["rev-parse", "--git-dir"]);
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "");
    // Git says the same about a folder without a repository and one whose repository is damaged.
    if (!/not a git repository/i.test(stderr) || hasGitEntry(cwd)) return { kind: "error" };
    try {
      const { ino, birthtimeMs } = fs.statSync(cwd);
      return { kind: "none", folder: `${ino}-${Math.floor(birthtimeMs)}` };
    } catch {
      return { kind: "error" };
    }
  }
  try {
    const readBranch = () => git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => null);
    const branch = await readBranch();
    const sha = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch((err: { code?: unknown }) => {
      // A new repository has a branch but no commit yet. Without a branch as well, HEAD is damaged.
      if (err.code === 1 && branch) return null;
      throw err;
    });
    // Somebody switched the branch between the two reads.
    if ((await readBranch()) !== branch) return { kind: "error" };
    return { kind: "repo", sha, branch };
  } catch {
    return { kind: "error" };
  }
}

/** One string per state, so "has anything moved?" is one comparison. A branch name cannot hold a space. */
export function gitPrint(state: GitState): string {
  if (state.kind === "none") return `none:${state.folder}`;
  return state.kind === "repo" ? `repo:${state.sha ?? "unborn"}:${state.branch ?? "no branch"}` : state.kind;
}
