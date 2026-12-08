import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { refuseControlChars } from "../privacy.js";

export const PANE_ID_RE = /^w[A-Za-z0-9_-]{1,24}:p[A-Za-z0-9_-]{1,24}$/;

export interface AudioRestoreState {
  readonly active: boolean;
  readonly pid: number;
  readonly sessionId?: string | null;
  readonly nonce?: string | null;
  readonly paneId: string | null;
  readonly previousOutput: string;
  readonly previousInput?: string | null;
  readonly previousStickyMode?: "session" | "pinned" | null;
  readonly previousStickyDevice?: string | null;
  readonly startedAt: number;
}

export interface AudioRestoreOwnershipMatch {
  readonly sessionId?: string | null;
  readonly nonce?: string | null;
  readonly legacyMatch?: {
    readonly pid: number;
    readonly startedAt?: number;
    readonly savedAt?: number;
  };
}

export function isBlackHoleDevice(name: string | null | undefined): boolean {
  return Boolean(name && /^blackhole\b/i.test(name.trim()));
}

export function isSafeAudioDeviceName(raw: string | null | undefined): raw is string {
  const clean = (raw ?? "").trim();
  return Boolean(clean && clean.length <= 128 && !clean.startsWith("-") && !refuseControlChars(clean));
}

export function normalizeRestoreOutput(raw: string | null | undefined, fallbackOutput: string): string {
  const clean = (raw ?? "").trim();
  if (!isSafeAudioDeviceName(clean) || isBlackHoleDevice(clean)) {
    return fallbackOutput;
  }
  return clean;
}

export function normalizeRestoreInput(raw: string | null | undefined): string | null {
  const clean = (raw ?? "").trim();
  if (!isSafeAudioDeviceName(clean) || isBlackHoleDevice(clean)) {
    return null;
  }
  return clean;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function restoreFilePath(stateDir: string): string {
  return path.join(stateDir, "audio-restore.json");
}

const inProcessAudioLocks = new Map<string, Promise<void>>();

const FLOCK_HELPER_PY = [
  "import fcntl, os, sys",
  "p = sys.argv[1]",
  'fd = os.open(p, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)',
  "fcntl.flock(fd, fcntl.LOCK_EX)",
  'sys.stdout.write("LOCKED\\n")',
  "sys.stdout.flush()",
  "sys.stdin.read()",
].join("\n");

const DEFAULT_FLOCK_TIMEOUT_MS = 10_000;

async function acquireSingleOsFlock(
  lockPath: string,
  timeoutMs: number,
  pythonBin: string
): Promise<{ readonly ok: true; readonly release: () => Promise<void> } | { readonly ok: false; readonly enoent: true }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(pythonBin, ["-I", "-u", "-c", FLOCK_HELPER_PY, lockPath], {
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        resolve({ ok: false, enoent: true });
        return;
      }
      reject(err);
      return;
    }

    const cleanupChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupChild();
      reject(new Error(`Timed out acquiring kernel flock on ${path.basename(lockPath)}`));
    }, timeoutMs);
    timer.unref?.();

    const release = async (): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((doneRelease) => {
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          clearTimeout(killTimer);
          doneRelease();
        };
        child.once("exit", done);
        const killTimer = setTimeout(() => {
          cleanupChild();
          done();
        }, 500);
        killTimer.unref?.();
        try {
          child.stdin.end();
        } catch {
          cleanupChild();
          done();
        }
      });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBuf += chunk.toString("utf8");
      if (stdoutBuf.includes("LOCKED\n")) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: true, release });
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 512) {
        stderrBuf += chunk.toString("utf8");
      }
    });

    child.once("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err?.code === "ENOENT") {
        resolve({ ok: false, enoent: true });
        return;
      }
      reject(err);
    });

    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `flock helper exited before acquiring ${path.basename(lockPath)} (code=${String(code)}, signal=${String(signal)}): ${stderrBuf.trim()}`
        )
      );
    });
  });
}

async function acquireOsFlock(
  lockPath: string,
  timeoutMs: number,
  explicitPythonBin?: string
): Promise<() => Promise<void>> {
  const candidates = explicitPythonBin ? [explicitPythonBin] : ["/usr/bin/python3", "python3"];
  for (const bin of candidates) {
    const attempt = await acquireSingleOsFlock(lockPath, timeoutMs, bin);
    if (attempt.ok) return attempt.release;
  }
  throw new Error(
    `Unable to acquire cross-process kernel flock on ${path.basename(lockPath)}: python3 binary not found (${candidates.join(", ")})`
  );
}

/**
 * Kernel-managed cross-process exclusive lock (`fcntl.flock(LOCK_EX)`) on a stable,
 * never-unlinked `audio-route.lock` file, layered with an in-process per-directory async mutex.
 * Automatically released by the OS kernel if this process crashes or receives SIGKILL.
 * Fails closed (rejects) if kernel flock cannot be acquired.
 */
export async function withAudioRouteFileLock<T>(
  stateDir: string,
  fn: () => Promise<T>,
  opts: { readonly timeoutMs?: number; readonly pythonBin?: string } = {}
): Promise<T> {
  const key = path.resolve(stateDir);
  const prev = inProcessAudioLocks.get(key) ?? Promise.resolve();
  let releaseLocal!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLocal = resolve;
  });
  const tail = prev.then(() => gate);
  inProcessAudioLocks.set(key, tail);
  await prev;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(stateDir, "audio-route.lock");
    const releaseOs = await acquireOsFlock(
      lockPath,
      opts.timeoutMs ?? DEFAULT_FLOCK_TIMEOUT_MS,
      opts.pythonBin
    );
    try {
      return await fn();
    } finally {
      await releaseOs();
    }
  } finally {
    releaseLocal();
    if (inProcessAudioLocks.get(key) === tail) {
      inProcessAudioLocks.delete(key);
    }
  }
}

export function writeAudioRestoreState(stateDir: string, state: AudioRestoreState): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const target = restoreFilePath(stateDir);
  const tmp = path.join(stateDir, `.audio-restore-${crypto.randomBytes(6).toString("hex")}.tmp`);
  const payload = JSON.stringify(state, null, 2) + "\n";
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
    0o600
  );
  try {
    fs.writeSync(fd, payload, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

export function readAudioRestoreState(stateDir: string): AudioRestoreState | null {
  const target = restoreFilePath(stateDir);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(target, flags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0 || st.size > 16 * 1024) {
      return null;
    }
    const buf = Buffer.alloc(st.size);
    const n = fs.readSync(fd, buf, 0, st.size, 0);
    const parsed = JSON.parse(buf.subarray(0, n).toString("utf8")) as Partial<AudioRestoreState>;
    if (!parsed || typeof parsed !== "object" || parsed.active !== true) return null;
    const rawStickyMode =
      parsed.previousStickyMode === "session" || parsed.previousStickyMode === "pinned"
        ? parsed.previousStickyMode
        : null;
    const rawStickyDevice =
      typeof parsed.previousStickyDevice === "string"
        ? normalizeRestoreInput(parsed.previousStickyDevice)
        : null;
    const rawSessionId =
      typeof parsed.sessionId === "string" && parsed.sessionId.trim() ? parsed.sessionId.trim() : null;
    const rawNonce =
      typeof parsed.nonce === "string" && parsed.nonce.trim() ? parsed.nonce.trim() : null;
    return {
      active: true,
      pid: typeof parsed.pid === "number" ? parsed.pid : 0,
      ...(rawSessionId ? { sessionId: rawSessionId } : {}),
      ...(rawNonce ? { nonce: rawNonce } : {}),
      paneId: typeof parsed.paneId === "string" && PANE_ID_RE.test(parsed.paneId) ? parsed.paneId : null,
      previousOutput: typeof parsed.previousOutput === "string" ? parsed.previousOutput : "",
      previousInput:
        typeof parsed.previousInput === "string" ? normalizeRestoreInput(parsed.previousInput) : null,
      previousStickyMode: rawStickyDevice ? rawStickyMode : null,
      previousStickyDevice: rawStickyMode ? rawStickyDevice : null,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
    };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function clearAudioRestoreState(
  stateDir: string,
  expected?: AudioRestoreOwnershipMatch
): boolean {
  const target = restoreFilePath(stateDir);
  if (!fs.existsSync(target)) return false;
  if (expected && (expected.sessionId || expected.nonce || expected.legacyMatch)) {
    const current = readAudioRestoreState(stateDir);
    if (!current) return false;
    if (expected.sessionId || expected.nonce) {
      if (expected.sessionId && current.sessionId !== expected.sessionId) return false;
      if (expected.nonce && current.nonce !== expected.nonce) return false;
    } else if (expected.legacyMatch) {
      // Astra R3 HIGH #5: A recovered legacy record may only unlink if the on-disk file is STILL
      // that exact legacy record (no sessionId/nonce, matching pid + startedAt/savedAt).
      if (current.sessionId || current.nonce) return false;
      if (current.pid !== expected.legacyMatch.pid) return false;
      const wantTs = expected.legacyMatch.startedAt ?? expected.legacyMatch.savedAt;
      if (wantTs !== undefined && current.startedAt !== wantTs) return false;
    }
  }
  try {
    fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}
