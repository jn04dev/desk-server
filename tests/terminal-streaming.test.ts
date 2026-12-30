import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { TerminalControlStateMessage } from "@desk-v2/schema";
import {
  createHerdrBackend,
  createLivePanes,
  openTerminalStream,
  parseServerStatus,
  type AttachHandlers,
  type AttachOptions,
} from "@desk-v2/server";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";
import { writeCommand } from "./support/fakeBackend.js";
import { removeTempDir, waitFor } from "./support/sync.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-stream-"));
  cleanup.push(() => removeTempDir(dir));
  return dir;
};

describe("Herdr's stream command", () => {
  /** Runs the script as `herdr`; `$DIR` is its folder. */
  const start = (script: string, opts: Partial<AttachOptions> = {}, baseArgs: string[] = []) => {
    const dir = tempDir();
    const bin = writeCommand(dir, "herdr", `DIR="${dir}"\necho "$*" > "$DIR/args"\n${script}`);
    const seen = { frames: 0, ends: [] as string[] };
    const stream = openTerminalStream(bin, baseArgs, "w1:p1", { role: "control", cols: 90, rows: 30, ...opts }, {
      onFrame: () => (seen.frames += 1),
      onEnd: (reason) => seen.ends.push(reason),
    });
    cleanup.push(() => stream.close());
    const read = (name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : "");
    return { stream, seen, read };
  };
  const FRAME = `echo '{"type":"terminal.frame","data":"x"}'`;
  const OBEY = `while read -r line; do echo "$line" >> "$DIR/stdin"; case "$line" in *release*) echo gone > "$DIR/gone"; exit 0;; esac; done`;

  it("gets the session, the size and the takeover, and reports whole frames only", async () => {
    const { seen, read } = start(
      `printf 'not json\\n{"type":"terminal.fr'; sleep 0.1; printf 'ame"}\\n{"type":"other"}\\n'; ${FRAME}; ${OBEY}`,
      { takeover: true },
      ["--session", "desk-embedded"]
    );
    await waitFor(() => seen.frames === 2, "two frames");
    expect(read("args").trim()).toBe("--session desk-embedded terminal session control w1:p1 --cols 90 --rows 30 --takeover");
    expect(seen.ends).toEqual([]);
  });

  it("gets every new size, and has ended when close resolves", async () => {
    const { stream, seen, read } = start(`${FRAME}; ${OBEY}`);
    await waitFor(() => seen.frames === 1, "the first frame");
    stream.resize({ cols: 70, rows: 20 });
    await stream.close();
    expect(read("gone")).toBe("gone\n");
    expect(read("stdin").trim().split("\n").map((l) => JSON.parse(l) as object)).toEqual([
      { type: "terminal.resize", cols: 70, rows: 20 },
      { type: "terminal.release" },
    ]);
    expect(seen.ends, "a close is not a loss").toEqual([]);
  });

  it("is stopped when it ignores a release", async () => {
    const { stream, seen } = start(`${FRAME}; exec sleep 60`);
    await waitFor(() => seen.frames === 1, "the first frame");
    const startedAt = performance.now();
    await stream.close();
    expect(performance.now() - startedAt).toBeLessThan(6_000);
  });

  it("tells once why it ended", async () => {
    const closed = start(`echo '{"type":"terminal.closed","reason":"terminal attach taken over"}'; echo noise >&2; exit 1`);
    const refused = start(`echo "protocol mismatch" >&2; exit 1`);
    await waitFor(() => closed.seen.ends.length > 0 && refused.seen.ends.length > 0, "both ends");
    await Promise.all([closed.stream.close(), refused.stream.close()]);
    expect(closed.seen.ends).toEqual(["terminal attach taken over"]);
    expect(refused.seen.ends).toEqual(["protocol mismatch"]);
  });

  it("does not throw when there is no such command", async () => {
    const ends: string[] = [];
    const stream = openTerminalStream("/nonexistent/herdr", [], "w1:p1", { role: "observe", cols: 90, rows: 30 }, {
      onFrame: () => {},
      onEnd: (reason) => ends.push(reason),
    });
    await stream.close();
    await pause(50);
    expect(ends.length).toBeLessThanOrEqual(1);
  });
});

describe("whether a Herdr can stream", () => {
  const support = (status: object | string) =>
    createHerdrBackend({
      session: "desk-embedded",
      exec: async () => ({ stdout: typeof status === "string" ? status : JSON.stringify(status), stderr: "" }),
    }).streamSupport();
  const running = { running: true, socket: "/tmp/h.sock", session: "desk-embedded", version: "0.9.1", compatible: true };

  it("needs the same protocol, and the right session", async () => {
    expect(await support(running)).toEqual({ ok: true, socketPath: "/tmp/h.sock" });
    const refused = [
      { ...running, compatible: false },
      // An older Herdr that does not say.
      { running: true, socket: "/tmp/h.sock", session: "desk-embedded" },
      { ...running, running: false },
      { ...running, session: "default" },
      "herdr: unknown command",
    ];
    for (const status of refused) expect(await support(status), JSON.stringify(status)).toMatchObject({ ok: false });
  });

  it("puts the session before every command", async () => {
    const calls: string[] = [];
    const backend = createHerdrBackend({
      herdrBin: () => `herdr-${calls.length}`,
      session: "desk-embedded",
      exec: async (file, args) => {
        calls.push([file, ...args].join(" "));
        return { stdout: "", stderr: "" };
      },
    });
    await backend.sendText("w1:p1", "hi");
    await backend.closePane("w1:p1");
    expect(calls).toEqual(["herdr-0 --session desk-embedded pane send-text w1:p1 hi", "herdr-1 --session desk-embedded pane close w1:p1"]);
    expect(parseServerStatus(JSON.stringify(running)).socket).toBe("/tmp/h.sock");
  });
});

/** Desk with both listeners, a stream the test drives, and a socket that answers `pane.read`. */
async function startStreamingDesk() {
  const desk = await startDesk(cleanup);
  const dir = tempDir();
  const socketPath = path.join(dir, "h.sock");
  const world = { screen: "screen one\n", socketReads: 0, up: true };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      world.socketReads += 1;
      socket.end(`${JSON.stringify({ result: { read: { text: world.screen } } })}\n`);
    });
  });
  await new Promise<void>((r) => server.listen(socketPath, r));
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });

  const streams: Array<AttachOptions & { handlers: AttachHandlers; open: boolean }> = [];
  const livePanes = createLivePanes({
    streamSupport: async () => (world.up ? { ok: true, socketPath } : { ok: false, reason: "other protocol" }),
    attach(_paneId, options, handlers) {
      const stream = { ...options, handlers, open: true };
      streams.push(stream);
      setImmediate(() => stream.open && handlers.onFrame());
      return {
        resize: (size) => void Object.assign(stream, size),
        close: async () => void (stream.open = false),
      };
    },
  });
  Object.assign(desk.herdr, { livePanes });
  const open = () => streams.filter((s) => s.open);

  const connect = async (port: "local" | "remote", pane = "w1A:p1") => {
    const ws = new WebSocket(desk.wsUrl(port, `/api/terminal/${encodeURIComponent(pane)}/ws?format=text`), { headers: desk.headers(port) });
    cleanup.push(() => ws.terminate());
    const client = {
      ws,
      text: "",
      control: [] as TerminalControlStateMessage[],
      closeCode: 0,
      all: "",
      send: (message: object) => ws.send(JSON.stringify(message)),
    };
    ws.on("message", (raw) => {
      client.all += raw.toString();
      const message = JSON.parse(raw.toString()) as { type: string; lines?: string };
      if (message.type === "terminal") client.text = message.lines ?? "";
      if (message.type === "control_state") client.control.push(Schema.decodeUnknownSync(TerminalControlStateMessage)(message));
    });
    ws.on("close", (code) => (client.closeCode = code));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return client;
  };
  return {
    desk,
    world,
    livePanes,
    open,
    connect,
    show(text: string) {
      world.screen = text;
      open()[0]?.handlers.onFrame();
    },
    commandReads: () => desk.calls().split("\n").filter((l) => l.startsWith("pane read")).length,
  };
}

describe("a terminal over WebSocket", () => {
  it("shows changes as the stream reports them, and starts no command while it runs", async () => {
    const { connect, show, commandReads, world, livePanes, open } = await startStreamingDesk();
    const client = await connect("local");
    await waitFor(() => client.text.includes("screen one") && world.socketReads > 0, "the first screen over the socket");
    const commands = commandReads();
    const reads = world.socketReads;
    await pause(700);
    expect(world.socketReads - reads, "a quiet screen is only read once a second").toBeLessThanOrEqual(1);
    show("screen two\n");
    await waitFor(() => client.text.includes("screen two"), "the change");
    expect(commandReads()).toBe(commands);
    client.ws.close();
    await waitFor(() => livePanes.openPanes().length === 0, "the stream to be closed");
    expect(open()).toHaveLength(0);
  });

  it("polls when Herdr cannot stream, and when a stream is lost", async () => {
    const { desk, connect, world, open } = await startStreamingDesk();
    const streaming = await connect("local");
    await waitFor(() => world.socketReads > 0, "a stream");
    world.up = false;
    const lost = open()[0]!;
    lost.open = false;
    lost.handlers.onEnd("connection reset");
    desk.setScreen("read by command\n");
    await waitFor(() => streaming.text.includes("read by command"), "a polled screen after the loss");
    const polling = await connect("local");
    await waitFor(() => polling.text.includes("read by command"), "a polled screen");
    polling.send({ type: "control", cols: 90, rows: 30 });
    await waitFor(() => polling.control.length > 0, "the control state");
    expect(polling.control[0]).toMatchObject({ role: "controller", streaming: false });
  });

  it("has one controller across the Mac and a paired phone, and apps that never ask hear nothing of it", async () => {
    const { connect, open } = await startStreamingDesk();
    const old = await connect("local");
    const mac = await connect("local");
    const phone = await connect("remote");
    mac.send({ type: "control", cols: 200, rows: 60 });
    await waitFor(() => mac.control.at(-1)?.role === "controller" && mac.control.at(-1)!.streaming, "the Mac in control");
    phone.send({ type: "control", cols: 45, rows: 40 });
    await waitFor(() => phone.control.length > 0, "an answer to the phone");
    expect(phone.control.at(-1)).toMatchObject({ role: "waiting", cols: 200 });
    phone.send({ type: "control", cols: 45, rows: 40, takeover: true });
    await waitFor(() => mac.control.at(-1)?.role === "waiting", "the Mac to hear of it");
    expect(open()).toMatchObject([{ role: "control", cols: 45, rows: 40 }]);
    phone.ws.terminate();
    await waitFor(() => mac.control.at(-1)?.role === "controller", "the Mac back in control");
    expect(open()).toMatchObject([{ role: "control", cols: 200, rows: 60 }]);
    const generations = mac.control.map((c) => c.generation);
    expect(generations).toEqual([...generations].sort((a, b) => a - b));
    expect(old.control).toEqual([]);
  });

  it("refuses a size it cannot use, and one from a viewer without control", async () => {
    const { connect, open } = await startStreamingDesk();
    const client = await connect("local");
    client.send({ type: "resize", cols: 90, rows: 30 });
    await waitFor(() => client.control.length === 1, "an answer");
    for (const bad of [{ cols: 0, rows: 30 }, { cols: 90, rows: 100_000 }, { cols: 90.5, rows: 30 }, { cols: "90", rows: 30 }]) {
      client.send({ type: "control", ...bad });
    }
    await waitFor(() => client.control.length === 5, "all answers");
    expect(client.control.map((c) => c.reason)).toEqual(["not_controller", "invalid", "invalid", "invalid", "invalid"]);
    expect(open().every((s) => s.role === "observe")).toBe(true);
  });

  it("does not let a phone set the size of a pane it may not type into", async () => {
    const { desk, connect, open } = await startStreamingDesk();
    desk.writeFleet({ others: [{ label: "BUILD", shell: true }] });
    await desk.refresh();
    await desk.request("local", "PATCH", "/api/settings/security", { requireBiometricForRemoteShell: true });
    const phone = await connect("remote", "w2A:p1");
    phone.send({ type: "control", cols: 45, rows: 40, takeover: true });
    await waitFor(() => phone.control.length > 0, "an answer");
    expect(phone.control[0]).toMatchObject({ role: "observer", reason: "not_allowed" });
    expect(open().every((s) => s.role === "observe")).toBe(true);
  });

  it("lets a phone set the size of a plain shell", async () => {
    const { desk, connect, open } = await startStreamingDesk();
    desk.writeFleet({ others: [{ label: "BUILD", shell: true }] });
    await desk.refresh();
    const phone = await connect("remote", "w2A:p1");
    phone.send({ type: "control", cols: 45, rows: 40 });
    await waitFor(() => phone.control.at(-1)?.role === "controller", "the phone in control");
    await waitFor(() => open().some((s) => s.role === "control"), "a controlling stream");
  });

  it("takes the size away from a phone while Herdr does not say whose pane it is", async () => {
    const { desk, connect, open } = await startStreamingDesk();
    const phone = await connect("remote");
    phone.send({ type: "control", cols: 45, rows: 40 });
    await waitFor(() => phone.control.at(-1)?.role === "controller", "the phone in control");
    // The last fleet is too old to trust; the terminal pauses instead of closing.
    desk.setDown(true);
    desk.remote.pushExternalSnapshot({ ...desk.local.getSnapshot(), generatedAt: Date.now() - 600_000, herdrOnline: false, spaces: [] });
    for (const message of [{ type: "resize", cols: 50, rows: 41 }, { type: "control", cols: 51, rows: 42, takeover: true }]) {
      const answers = phone.control.length;
      phone.send(message);
      await waitFor(() => phone.control.slice(answers).some((c) => c.reason === "not_allowed"), `an answer to ${message.type}`);
      expect(phone.control.at(-1)).toMatchObject({ role: "observer", cols: null });
    }
    await waitFor(() => open().length === 1 && open()[0]!.role === "observe", "the terminal to be let go");
    expect(phone.closeCode, "the view itself only pauses").toBe(0);
  });

  it("removes credentials from what the stream shows, on both listeners", async () => {
    const { connect, show } = await startStreamingDesk();
    const clients = [await connect("local"), await connect("remote")];
    await waitFor(() => clients.every((c) => c.text !== ""), "the first screens");
    show("key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 end\nafter\n");
    await waitFor(() => clients.every((c) => c.text.includes("after")), "the screen with the key");
    for (const client of clients) expect(client.all).not.toContain("AbCdEfGhIjKl");
  });

  it.each([
    ["while the screen is quiet", false],
    ["when the screen changes", true],
  ])("closes a phone's view of a Space that became private, %s", async (_when, changes) => {
    const { desk, connect, show, open, world } = await startStreamingDesk();
    const phone = await connect("remote");
    await waitFor(() => phone.text !== "" && world.socketReads > 0, "the first screen over the socket");
    desk.writeFleet({ cwd: desk.sealed });
    await desk.refresh();
    if (changes) show("private words\n");
    else world.screen = "private words\n";
    await waitFor(() => phone.closeCode === 4403, "the phone to be locked out");
    expect(phone.all).not.toContain("private words");
    await waitFor(() => open().length === 0, "the stream to be closed");
  });
});
