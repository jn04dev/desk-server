import fs from "node:fs";
import path from "node:path";

const MAX_GIT_POINTER_BYTES = 4_096;

/** Reads a small regular file; NONBLOCK so a FIFO planted at the path cannot hang the read. */
async function readPointerFile(file: string, extraFlags = 0): Promise<string> {
  const handle = await fs.promises.open(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | extraFlags
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_GIT_POINTER_BYTES) throw new Error("not a git pointer file");
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(MAX_GIT_POINTER_BYTES));
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function statOrNull(target: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * What `git rev-parse --abbrev-ref HEAD` prints for `cwd`, read from the repository's HEAD file:
 * the branch, "HEAD" when detached, or null outside a repository. Returns undefined when the layout
 * is not one of the plain ones, so the caller can ask git itself.
 */
export async function readGitHeadBranch(cwd: string): Promise<string | null | undefined> {
  try {
    // Git walks up from the physical directory, so a symlinked cwd must be resolved first.
    let dir = await fs.promises.realpath(cwd);
    for (;;) {
      const dotGit = path.join(dir, ".git");
      const stat = await statOrNull(dotGit);
      if (stat) {
        let gitDir = dotGit;
        if (!stat.isDirectory()) {
          // Linked worktrees and submodules keep a "gitdir: <path>" file here.
          const pointer = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(await readPointerFile(dotGit));
          if (!pointer) return undefined;
          gitDir = path.resolve(dir, pointer[1]!);
        }
        // NOFOLLOW: HEAD can be an old-style symlink to the ref, whose content looks detached.
        const head = await readPointerFile(path.join(gitDir, "HEAD"), fs.constants.O_NOFOLLOW);
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})\s*$/.test(head)) return "HEAD";
        // A leading dot is never a branch: reftable repositories keep "refs/heads/.invalid" here.
        return /^ref:\s*refs\/heads\/([^\s.]\S*)\s*$/.exec(head)?.[1];
      }
      // A HEAD beside no .git is probably a bare repository.
      if (await statOrNull(path.join(dir, "HEAD"))) return undefined;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return undefined;
  }
}
