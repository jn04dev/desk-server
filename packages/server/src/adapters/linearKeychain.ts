import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { scrubLinearError } from "./linearRoadmapParser.js";

const execFileAsync = promisify(execFile);

const KEYCHAIN_SECURITY_BIN = "/usr/bin/security";
const KEYCHAIN_SERVICE = "linear-api-key";
const KEYCHAIN_TIMEOUT_MS = 8_000;

export function getDefaultKeychainAccount(): string {
  try {
    return os.userInfo().username.toLowerCase() || "user";
  } catch {
    return "user";
  }
}

/**
 * Turns a failed `security find-generic-password` call into a plain-English message. Node's own
 * message starts with the full command line (account name included), so only the tool's stderr is
 * matched or shown.
 */
function describeKeychainFailure(err: unknown): string {
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  // execFile reports its own timeout only through `killed`; the message never says "timed out".
  if (rec.killed === true || rec.code === "ETIMEDOUT") {
    return "Timed out reading Linear API key from macOS Keychain.";
  }
  const stderr = typeof rec.stderr === "string" ? rec.stderr.trim() : "";
  if (/could not be found|SecKeychainSearchCopyNext/i.test(stderr)) {
    return "Linear API key (linear-api-key) was not found in macOS Keychain.";
  }
  if (/User interaction is not allowed|locked|authorization/i.test(stderr)) {
    return "macOS Keychain is locked; unlock Keychain to load Linear roadmap.";
  }
  if (/user cancell?ed|denied/i.test(stderr)) {
    return "macOS Keychain access was denied; allow access to the Linear API key.";
  }
  return stderr
    ? scrubLinearError(`Could not read Linear API key from macOS Keychain: ${stderr}`)
    : "Could not read Linear API key from macOS Keychain.";
}

/** Reads the Linear API key for both the roadmap (read) and staging (write) adapters. */
export async function readLinearApiKeyFromKeychain(account = getDefaultKeychainAccount()): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      KEYCHAIN_SECURITY_BIN,
      ["find-generic-password", "-a", account, "-s", KEYCHAIN_SERVICE, "-w"],
      {
        timeout: KEYCHAIN_TIMEOUT_MS,
        maxBuffer: 8 * 1024,
        encoding: "utf8",
      }
    ));
  } catch (err) {
    throw new Error(describeKeychainFailure(err));
  }
  const key = stdout.trim();
  if (!key) {
    throw new Error("Linear API key in macOS Keychain is empty.");
  }
  return key;
}
