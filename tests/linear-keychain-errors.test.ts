import { promisify } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeLinearRoadmapAdapter, makeLinearWriteAdapter } from "@desk-v2/server";

const keychain = vi.hoisted(() => ({
  read: (): { stdout: string; stderr: string } => {
    throw new Error("keychain.read not set");
  },
}));

// Both adapters are built without `readApiKey`, so these tests cover their real default key reader.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFile = Object.assign(
    () => {
      throw new Error("unexpected callback-style execFile call");
    },
    {
      [promisify.custom]: async (file: string) => {
        if (file !== "/usr/bin/security") throw new Error(`unexpected command: ${file}`);
        return keychain.read();
      },
    }
  );
  return { ...actual, default: { ...actual, execFile }, execFile };
});

const ACCOUNT = "blocked-alice";
const COMMAND_LINE = `Command failed: /usr/bin/security find-generic-password -a ${ACCOUNT} -s linear-api-key -w`;

/** Same shape as Node's promisified `execFile` rejection. */
function execFailure(stderr: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`${COMMAND_LINE}\n${stderr}`), {
    code: 1,
    killed: false,
    signal: null,
    stdout: "",
    stderr,
    ...extra,
  });
}

const fetcher = async (): Promise<never> => {
  throw new Error("Linear must not be called without an API key");
};

async function writeError(): Promise<string> {
  const res = await makeLinearWriteAdapter({ keychainAccount: ACCOUNT, fetcher }).stageIssue("iss-1", "staged_next");
  expect(res).toMatchObject({ ok: false, status: 502 });
  return res.ok ? "" : res.error;
}

async function roadmapError(): Promise<string | null | undefined> {
  const adapter = makeLinearRoadmapAdapter({ keychainAccount: ACCOUNT, fetcher, minRefreshGapMs: 0 });
  return (await adapter.refreshNow()).error;
}

describe("Linear Keychain failures", () => {
  beforeEach(() => {
    keychain.read = () => {
      throw new Error("keychain.read not set");
    };
  });

  const cases: ReadonlyArray<readonly [string, () => { stdout: string; stderr: string }, string]> = [
    [
      "missing item",
      () => {
        throw execFailure(
          "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
          { code: 44 }
        );
      },
      "Linear API key (linear-api-key) was not found in macOS Keychain.",
    ],
    [
      "locked keychain",
      () => {
        throw execFailure("security: SecKeychainItemCopyContent: User interaction is not allowed.", { code: 36 });
      },
      "macOS Keychain is locked; unlock Keychain to load Linear roadmap.",
    ],
    [
      "denied access",
      () => {
        throw execFailure("security: SecKeychainItemCopyContent: User canceled the operation.", { code: 128 });
      },
      "macOS Keychain access was denied; allow access to the Linear API key.",
    ],
    [
      "timeout",
      () => {
        throw execFailure("", { code: null, killed: true, signal: "SIGTERM" });
      },
      "Timed out reading Linear API key from macOS Keychain.",
    ],
    ["empty key", () => ({ stdout: "\n", stderr: "" }), "Linear API key in macOS Keychain is empty."],
    [
      "unknown failure without stderr",
      () => {
        throw execFailure("");
      },
      "Could not read Linear API key from macOS Keychain.",
    ],
  ];

  it.each(cases)("reports the same plain message from staging and roadmap: %s", async (_name, read, expected) => {
    keychain.read = read;
    expect(await writeError()).toBe(expected);
    expect(await roadmapError()).toBe(expected);
  });

  it("shows an unrecognized failure without the command line, account name or secrets", async () => {
    keychain.read = () => {
      throw execFailure("security: something odd happened near lin_api_LEAKED_TOKEN_9999");
    };
    const error = await writeError();
    expect(error).toContain("Could not read Linear API key from macOS Keychain: security: something odd happened");
    expect(error).not.toContain("LEAKED_TOKEN");
    expect(error).not.toContain("find-generic-password");
    expect(error).not.toContain(ACCOUNT);
    expect(await roadmapError()).toBe(error);
  });
});
