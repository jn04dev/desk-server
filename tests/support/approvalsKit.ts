import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeferredApproval, Space } from "@desk-v2/schema";
import {
  createApprovalService,
  createApprovalStore,
  createCommandRunner,
  createPaneNotices,
  type CommandGuard,
  type CommandRunner,
} from "@desk-v2/server";
import type { Cleanup } from "./deskOverHerdr.js";

export const anyone = { mayAct: () => true };

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", ...args], {
    encoding: "utf8",
    // Inside a git hook, GIT_DIR and friends would point these commands at the real repository.
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  }).trim();
}

/** The queue over real files, real git and real commands. Only time, messages and the guard are stand-ins. */
export function makeQueue(cleanup: Cleanup, opts: { guard?: CommandGuard; timeoutMs?: number; runner?: CommandRunner } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-approvals-")));
  const repo = path.join(dir, "garage");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "feature");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  git(repo, "remote", "add", "origin", "git@github.com:jn04dev/garage.git");

  let now = 1_800_000_000_000;
  const sent: Array<{ paneId: string; text: string; spaceKey: string; local: boolean }> = [];
  const services: Array<{ close: () => Promise<void> }> = [];
  const audits: string[] = [];
  let audit = (line: string): void => void audits.push(line);
  let changes = 0;
  const guardCalls: string[] = [];
  let guard: CommandGuard = opts.guard ?? (async () => ({ kind: "ok" }));

  const start = () => {
    const store = createApprovalStore({ stateDir, clock: () => now });
    const notices = createPaneNotices({
      clock: () => now,
      send: async ({ paneId, text, spaceKey, local }) => {
        sent.push({ paneId, text, spaceKey, local });
        return true;
      },
    });
    const service = createApprovalService({
      store,
      notices,
      runner: opts.runner ?? createCommandRunner({ timeoutMs: opts.timeoutMs ?? 10_000 }),
      guard: (command, cwd) => {
        guardCalls.push(command);
        return guard(command, cwd);
      },
      privacy: { shareableRoots: [dir], privatePathPatterns: [] },
      productionOwners: ["flora-farms"],
      homeDir: path.join(dir, "home"),
      clock: () => now,
      onChanged: () => changes++,
      audit: (summary, _item, actor) => audit(actor ? `${summary} by ${actor.portKind} ${actor.deviceId}` : summary),
    });
    services.push(service);
    return { store, notices, service };
  };
  const first = start();
  cleanup.push(async () => {
    await Promise.all(services.map((s) => s.close()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const spaces = [
    {
      spaceKey: "garage",
      workspaceId: "w1A",
      label: "GARAGE",
      local: false,
      panes: [{ paneId: "w1A:p1", workspaceId: "w1A", status: "idle", local: false }],
    },
  ] as unknown as ReadonlyArray<Space>;

  return {
    ...first,
    dir,
    repo,
    stateDir,
    file: path.join(stateDir, "deferred-approvals.json"),
    spaces,
    sent,
    audits,
    guardCalls,
    changes: () => changes,
    setGuard: (next: CommandGuard) => (guard = next),
    setAudit: (next: (line: string) => void) => (audit = next),
    tick: (ms: number) => (now += ms),
    restart: start,
    async queue(command: string, cwd = repo): Promise<DeferredApproval> {
      const res = await first.service.defer({ command, cwd, paneId: "w1A:p1" }, spaces);
      if (!res.ok || !res.item) throw new Error(`not queued: ${JSON.stringify(res)}`);
      return res.item;
    },
  };
}
