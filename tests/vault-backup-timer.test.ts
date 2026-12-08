import { describe, expect, it, vi } from "vitest";
import { startVaultBackupTimer } from "../packages/server/src/adapters/vaultBackup.js";

describe("startVaultBackupTimer", () => {
  it("does nothing when disabled", () => {
    const spawnFn = vi.fn();
    const timer = startVaultBackupTimer({
      enabled: false,
      hookPath: "/tmp/fake-vault-backup-hook.sh",
      existsFn: () => true,
      spawnFn: spawnFn as never,
    });
    expect(timer.triggerNow()).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
    timer.stop();
  });

  it("skips when the hook script is missing", () => {
    const spawnFn = vi.fn();
    const timer = startVaultBackupTimer({
      enabled: true,
      hookPath: "/tmp/does-not-exist.sh",
      initialDelayMs: 60_000,
      intervalMs: 60_000,
      existsFn: () => false,
      spawnFn: spawnFn as never,
    });
    expect(timer.triggerNow()).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
    timer.stop();
  });

  it("spawns /bin/bash detached and unrefs when enabled and present", () => {
    const unref = vi.fn();
    const on = vi.fn();
    const spawnFn = vi.fn(() => ({ unref, on }));
    const timer = startVaultBackupTimer({
      enabled: true,
      hookPath: "/Users/alice/dev/scripts/vault-backup-hook.sh",
      initialDelayMs: 60_000,
      intervalMs: 60_000,
      existsFn: () => true,
      spawnFn: spawnFn as never,
    });
    expect(timer.triggerNow()).toBe(true);
    expect(spawnFn).toHaveBeenCalledWith(
      "/bin/bash",
      ["/Users/alice/dev/scripts/vault-backup-hook.sh"],
      { stdio: "ignore", detached: true }
    );
    expect(unref).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledWith("error", expect.any(Function));
    timer.stop();
    expect(timer.triggerNow()).toBe(false);
  });
});
