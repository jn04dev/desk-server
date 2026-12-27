import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCompanionSync, type CompanionIo } from "../packages/server/src/companion/cli.js";
import { checkSshHost, loadCompanionConfig } from "../packages/server/src/companion/config.js";
import { runHeadlessPair } from "../packages/server/src/companion/headlessPair.js";
import { loopbackJson } from "../packages/server/src/companion/localDesk.js";
import { sshPeer } from "../packages/server/src/companion/peer.js";
import { spaceKey } from "../packages/server/src/privacy.js";
import { startCompanionHost } from "./helpers/companionHost.js";

const root = path.resolve(import.meta.dirname, "..");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capture(env: Record<string, string | undefined>) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, env, io: { env, out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

const companionIo = (c: ReturnType<typeof capture>): CompanionIo => ({
  ...c.io,
  readStdin: async () => "not json",
  makePeer: sshPeer,
});

describe("desk-companion-sync CLI", () => {
  it("does nothing and says why when no companion is configured", async () => {
    const c = capture({ DESK_V2_STATE_DIR: tempDir("desk-unconfigured-") });
    expect(await runCompanionSync([], companionIo(c))).toBe(2);
    expect(c.err.join("\n")).toContain("no companion host");
    expect(fs.readdirSync(c.env.DESK_V2_STATE_DIR!)).toEqual([]);
  });

  it("stops on a broken settings file instead of dropping the excluded Spaces", async () => {
    const dir = tempDir("desk-broken-");
    fs.writeFileSync(path.join(dir, "companion.json"), "{ nope");
    const c = capture({ DESK_V2_STATE_DIR: dir });
    expect(await runCompanionSync([], companionIo(c))).toBe(1);
    expect(c.err.join("\n")).toContain("not valid JSON");
    fs.writeFileSync(path.join(dir, "companion.json"), JSON.stringify({ excludeSpaces: "Secret" }));
    expect(() => loadCompanionConfig(dir)).toThrow(/excludeSpaces/);
  });

  it("refuses an SSH destination that ssh could read as an option or a shell could split", () => {
    for (const bad of ["-oProxyCommand=sh", "host;rm", "a b", "$(x)", ""]) {
      expect(() => checkSshHost(bad)).toThrow(/invalid SSH host/);
    }
    expect(checkSshHost("me@pi.local")).toBe("me@pi.local");
  });

  it("answers a garbled peer request with a clear failure", async () => {
    const c = capture({ DESK_V2_STATE_DIR: tempDir("desk-peer-") });
    expect(await runCompanionSync(["peer"], companionIo(c))).toBe(1);
    expect(JSON.parse(c.out[0]!)).toMatchObject({ ok: false, v: 1 });
  });

  it("syncs over ssh end to end, falling back to the second host when the first is unreachable", async () => {
    const mac = await startCompanionHost();
    const pi = await startCompanionHost();
    cleanups.push(mac.close, pi.close);
    const key = spaceKey("DESK V2");
    fs.mkdirSync(path.join(mac.stateDir, "feeds"), { recursive: true });
    const line = { id: "a-1", role: "assistant", text: "over the wire", at: new Date().toISOString(), local: false };
    fs.writeFileSync(path.join(mac.stateDir, "feeds", `${key}.jsonl`), `${JSON.stringify(line)}\n`);

    // A stand-in ssh: unreachable for one host, otherwise runs the remote command here.
    const bin = tempDir("desk-fake-ssh-");
    const calls = path.join(bin, "calls.log");
    fs.writeFileSync(
      path.join(bin, "ssh"),
      `#!/bin/sh\nfor a in "$@"; do last="$a"; done\necho "$@" >> '${calls}'\ncase " $* " in *" away.local "*) exit 255;; esac\nexec sh -c "$last"\n`,
      { mode: 0o755 }
    );
    const tsx = path.join(root, "node_modules", ".bin", "tsx");
    const cli = path.join(root, "packages", "server", "src", "companion", "cli.ts");
    fs.writeFileSync(
      path.join(mac.stateDir, "companion.json"),
      JSON.stringify({
        host: "away.local",
        fallbackHost: "pi.tail.example",
        remoteCommand: `env DESK_V2_STATE_DIR='${pi.stateDir}' DESK_PORT=${pi.port} '${tsx}' '${cli}'`,
      })
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath}`;
    cleanups.push(() => {
      process.env.PATH = previousPath;
    });

    const c = capture({ DESK_V2_STATE_DIR: mac.stateDir, DESK_PORT: String(mac.port) });
    expect(await runCompanionSync(["--json"], companionIo(c)), c.err.join("\n")).toBe(0);
    expect(JSON.parse(c.out[0]!)).toMatchObject({ host: "pi.tail.example", feeds: { pushed: 1, pulled: 0 } });
    expect(fs.readFileSync(path.join(pi.stateDir, "feeds", `${key}.jsonl`), "utf8")).toContain("over the wire");
    expect(fs.readFileSync(calls, "utf8")).toContain("-- away.local");
  }, 60_000);
});

describe("desk-server-pair", () => {
  async function host() {
    const h = await startCompanionHost();
    cleanups.push(h.close);
    return h;
  }

  it("creates a claimable code through the unchanged loopback guard", async () => {
    const h = await host();
    const c = capture({});
    expect(await runHeadlessPair(["--headless", "--port", String(h.port), "--label", "Pi phone"], c.io)).toBe(0);
    const text = c.out.join("\n");
    const code = c.out.find((l) => /^ {2}\S{32}$/.test(l))!.trim();
    expect(text).toContain(`https://pi.example.ts.net/#pair=${code}`);
    expect(text).toContain("tailscale serve");
    expect(text).toMatch(/[▀▄█]/); // the QR code
    expect(h.store.consumePairingToken(code)?.label).toBe("Pi phone");
  });

  it("prints machine-readable output", async () => {
    const h = await host();
    const c = capture({ DESK_PORT: String(h.port) });
    expect(await runHeadlessPair(["--json"], c.io)).toBe(0);
    const body = JSON.parse(c.out.join("")) as { code: string; expiresAt: number; pairUrl: string };
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    expect(h.store.consumePairingToken(body.code)).not.toBeNull();
  });

  it("leaves the guard as strict as before", async () => {
    const h = await host();
    const post = (headers: string[]) =>
      promisify(execFile)("curl", [
        "-s", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST",
        ...headers.flatMap((x) => ["-H", x]),
        `http://127.0.0.1:${h.port}/api/devices/pair`,
      ]).then((r) => r.stdout);
    expect(await post([])).toBe("403");
    expect(await post(["Origin: http://evil.example"])).toBe("403");
    expect(await post([`Origin: http://127.0.0.1:${h.port}`, "Host: evil.example"])).toBe("403");
    expect((await loopbackJson(h.port, "POST", "/api/devices/pair", {})).status).toBe(200);
  });

  it("sends nothing on a dry run and fails clearly when no server is listening", async () => {
    const dry = capture({});
    expect(await runHeadlessPair(["--dry-run", "--port", "1", "--json"], dry.io)).toBe(0);
    expect(JSON.parse(dry.out[0]!)).toMatchObject({ dryRun: true, origin: "http://127.0.0.1:1", host: "127.0.0.1:1" });
    const down = capture({});
    expect(await runHeadlessPair(["--port", "1"], down.io)).toBe(1);
    expect(down.err.join("\n")).toContain("cannot reach Desk Server");
    expect(await runHeadlessPair(["--port", "99999"], capture({}).io)).toBe(2);
    expect(await runHeadlessPair(["--nope"], capture({}).io)).toBe(2);
  });
});

describe("install-headless-systemd.sh", () => {
  const script = path.join(root, "scripts", "install-headless-systemd.sh");
  const run = (args: string[], env: Record<string, string> = {}) =>
    execFileSync("bash", [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  const base = ["--herdr", "/usr/bin/herdr", "--repo", "/srv/desk-server"];

  it("renders the units on a dry run and writes nothing", () => {
    const units = tempDir("desk-units-");
    const state = tempDir("desk-state-");
    const out = run([...base, "--dry-run", "--keyring", "absent", "--unit-dir", units], { DESK_V2_STATE_DIR: state });
    expect(out).toContain('ExecStart="/usr/bin/herdr" server');
    expect(out).toContain('ExecStart="/srv/desk-server/bin/desk-server" --port 8765');
    expect(out).toContain('Environment="SSH_CONNECTION=127.0.0.1 22 127.0.0.1 22"');
    expect(out).toContain("desk-companion-sync.timer");
    expect(out).toContain("enable --now herdr-server.service desk-server.service\n");
    expect(fs.readdirSync(units)).toEqual([]);
  });

  it("keeps the desktop keyring when there is one, and enables the timer only on a configured host", () => {
    const state = tempDir("desk-state-");
    fs.writeFileSync(path.join(state, "companion.json"), "{}");
    const out = run([...base, "--dry-run", "--keyring", "present"], { DESK_V2_STATE_DIR: state });
    expect(out).not.toContain("SSH_CONNECTION");
    expect(out).toContain("enable --now herdr-server.service desk-server.service desk-companion-sync.timer");
  });

  it("refuses bad input", () => {
    expect(() => run([...base, "--dry-run", "--port", "70000"])).toThrow();
    expect(() => run(["--dry-run", "--repo", '/tmp/a"b', "--herdr", "/usr/bin/herdr"])).toThrow();
    expect(() => run(["--dry-run", "--keyring", "maybe"])).toThrow();
  });

  it.runIf(process.platform === "linux")("writes the units and keeps a copy of one it replaces", () => {
    const units = tempDir("desk-units-");
    const state = tempDir("desk-state-");
    const args = [...base, "--no-enable", "--keyring", "absent", "--unit-dir", units];
    run(args, { DESK_V2_STATE_DIR: state });
    expect(fs.readdirSync(units).sort()).toEqual([
      "desk-companion-sync.service",
      "desk-companion-sync.timer",
      "desk-server.service",
      "herdr-server.service",
    ]);
    fs.writeFileSync(path.join(units, "desk-server.service"), "hand written\n");
    run(args, { DESK_V2_STATE_DIR: state });
    const backup = fs.readdirSync(units).find((n) => n.startsWith("desk-server.service.bak-"))!;
    expect(fs.readFileSync(path.join(units, backup), "utf8")).toBe("hand written\n");
  });

  it.runIf(process.platform !== "linux")("refuses to install on a system without systemd", () => {
    expect(() => run([...base, "--no-enable", "--unit-dir", tempDir("desk-units-")])).toThrow();
  });
});
