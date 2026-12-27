import { spawn } from "node:child_process";

/**
 * Asks the same PreToolUse guard that agents run under whether a command is denied. Only a clear answer
 * counts: a missing script, a crash, a timeout or unreadable output is "unavailable", and the caller then
 * does nothing with the command.
 */

export type GuardVerdict =
  | { readonly kind: "ok" }
  | { readonly kind: "denied"; readonly reason: string }
  | { readonly kind: "unavailable" };

export type CommandGuard = (command: string, cwd: string) => Promise<GuardVerdict>;

const MAX_OUTPUT_CHARS = 64 * 1024;

export function createGuardScript(scriptPath: string | null, timeoutMs = 8000): CommandGuard {
  if (!scriptPath) return async () => ({ kind: "ok" });
  return (command, cwd) =>
    new Promise((resolve) => {
      let out = "";
      let settled = false;
      const settle = (verdict: GuardVerdict) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(verdict);
      };
      const { PATH, HOME, USER } = process.env;
      // No HERDR_PANE_ID here: with it, the guard would publish a prompt for a pane that has none.
      const child = spawn("/usr/bin/python3", ["-IB", scriptPath, "--app", "claude", "pre-tool-use"], {
        env: { PATH, HOME, USER, LC_ALL: "en_US.UTF-8" },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        settle({ kind: "unavailable" });
      }, timeoutMs);
      child.on("error", () => settle({ kind: "unavailable" }));
      child.stdin.on("error", () => settle({ kind: "unavailable" }));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (out.length < MAX_OUTPUT_CHARS) out += chunk;
      });
      child.on("close", (code) => settle(code === 0 ? readVerdict(out) : { kind: "unavailable" }));
      child.stdin.end(
        JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd })
      );
    });
}

/** The fields of a hook answer that say nothing about permission. */
const QUIET_FIELDS = new Set(["continue", "suppressOutput", "systemMessage", "hookSpecificOutput"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readVerdict(out: string): GuardVerdict {
  if (!out.trim()) return { kind: "ok" };
  let answer: unknown;
  try {
    answer = JSON.parse(out);
  } catch {
    return { kind: "unavailable" };
  }
  if (!isRecord(answer)) return { kind: "unavailable" };
  // `"continue": "false"` can only be a mistake, so it is no answer.
  const { continue: goesOn = true, hookSpecificOutput = {} } = answer;
  if (typeof goesOn !== "boolean" || !isRecord(hookSpecificOutput)) return { kind: "unavailable" };
  const denied = (reason: unknown): GuardVerdict => ({
    kind: "denied",
    reason: (typeof reason === "string" && reason ? reason : "The safety guard forbids it.").slice(0, 400),
  });
  if (!goesOn || answer.decision === "block" || answer.decision === "deny") {
    return denied(answer.reason ?? answer.stopReason);
  }
  const decision = hookSpecificOutput.permissionDecision;
  if (decision === "ask" || decision === "allow") return { kind: "ok" };
  if (decision !== undefined) return denied(hookSpecificOutput.permissionDecisionReason);
  return Object.keys(answer).every((key) => QUIET_FIELDS.has(key)) ? { kind: "ok" } : { kind: "unavailable" };
}
