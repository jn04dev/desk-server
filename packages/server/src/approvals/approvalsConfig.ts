import path from "node:path";
import { Effect } from "effect";
import { ConfigError } from "../config.js";

/** `approvals` in `~/.desk-v2/config.json`. */
export interface ApprovalsConfig {
  /** How long a command prompt may wait for an answer before it is cancelled and queued. */
  readonly timeoutMs: number;
  /** The PreToolUse guard to ask before a command is queued and before it runs. Null: built-in rules only. */
  readonly guardScript: string | null;
  /** How long an approved command may run. */
  readonly commandTimeoutMs: number;
}

export const DEFAULT_APPROVALS_CONFIG: ApprovalsConfig = {
  timeoutMs: 300_000,
  guardScript: null,
  commandTimeoutMs: 600_000,
};

export function resolveApprovalsConfig(
  rawJson: Record<string, unknown>,
  home: string,
  override?: ApprovalsConfig
): Effect.Effect<ApprovalsConfig, ConfigError> {
  if (override) return Effect.succeed(override);
  const fail = (key: string, message: string) =>
    Effect.fail(new ConfigError({ key: `approvals.${key}`, message: `approvals.${key} ${message}` }));
  const raw = rawJson.approvals ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return Effect.fail(new ConfigError({ key: "approvals", message: "approvals must be an object" }));
  }
  const { timeoutMs, guardScript, commandTimeoutMs } = {
    ...DEFAULT_APPROVALS_CONFIG,
    ...(raw as Record<string, unknown>),
  };
  const between = (value: unknown, min: number, max: number): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
  if (!between(timeoutMs, 10_000, 86_400_000)) return fail("timeoutMs", "must be a whole number from 10000 to 86400000");
  if (!between(commandTimeoutMs, 1_000, 3_600_000)) {
    return fail("commandTimeoutMs", "must be a whole number from 1000 to 3600000");
  }
  if (guardScript !== null && (typeof guardScript !== "string" || !/^(?:~\/|\/)/.test(guardScript))) {
    return fail("guardScript", "must be the full path of the guard script, or null");
  }
  return Effect.succeed({
    timeoutMs,
    commandTimeoutMs,
    guardScript: typeof guardScript === "string" ? path.resolve(guardScript.replace(/^~(?=\/)/, home)) : null,
  });
}
