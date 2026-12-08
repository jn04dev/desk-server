import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { debugCatch } from "../privacy.js";

export interface VaultBackupTimerOptions {
  enabled: boolean;
  hookPath?: string;
  intervalMs?: number;
  initialDelayMs?: number;
  spawnFn?: typeof spawn;
  existsFn?: (target: string) => boolean;
}

export interface VaultBackupTimerHandle {
  triggerNow: () => boolean;
  stop: () => void;
}

const DEFAULT_INTERVAL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_INITIAL_DELAY_MS = 60 * 1000;

/**
 * Triggers ~/dev/scripts/vault-backup-hook.sh from Desk v2's Ghostty/Herdr
 * process so vault backups inherit CloudStorage TCC grants independently of
 * which coding CLI (Antigravity, Claude, or Codex) is active.
 */
export function startVaultBackupTimer(options: VaultBackupTimerOptions): VaultBackupTimerHandle {
  const hookPath = options.hookPath ?? path.join(os.homedir(), "dev", "scripts", "vault-backup-hook.sh");
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const spawnFn = options.spawnFn ?? spawn;
  const existsFn = options.existsFn ?? fs.existsSync;

  let stopped = false;
  let initialTimer: NodeJS.Timeout | null = null;
  let recurringTimer: NodeJS.Timeout | null = null;

  const triggerNow = (): boolean => {
    if (stopped || !options.enabled) return false;
    if (!existsFn(hookPath)) return false;
    try {
      const child = spawnFn("/bin/bash", [hookPath], {
        stdio: "ignore",
        detached: true,
      });
      child.on("error", (err) => {
        debugCatch("vaultBackup.spawnError", err);
      });
      child.unref();
      return true;
    } catch (err) {
      debugCatch("vaultBackup.triggerNow", err);
      return false;
    }
  };

  if (options.enabled && intervalMs > 0) {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      triggerNow();
      if (!stopped) {
        recurringTimer = setInterval(() => {
          triggerNow();
        }, intervalMs);
        recurringTimer.unref();
      }
    }, Math.max(0, initialDelayMs));
    initialTimer.unref();
  }

  return {
    triggerNow,
    stop: () => {
      stopped = true;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (recurringTimer) {
        clearInterval(recurringTimer);
        recurringTimer = null;
      }
    },
  };
}
