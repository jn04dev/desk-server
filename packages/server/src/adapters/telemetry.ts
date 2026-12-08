import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  FleetTelemetry,
  GcpBurstTelemetry,
  LicenceRouteTelemetry,
  MacAudioRoute,
  MachineAgentCounts,
  MachineHealth,
  MachineMode,
  MachineTelemetry,
  QuotaAccountTelemetry,
  Space,
  TokenDayTelemetry,
} from "@desk-v2/schema";
import { readMacAudioRoute } from "../voice/nativeCliEngine.js";
import {
  logicalDayIso,
  readLicenceRoutes,
  readQuotaAccountFile,
  readWeeklyTokenLedger,
  scanLiveAgyTodayAsync,
} from "./telemetryQuotaLedger.js";

export { readLicenceRoutes, readQuotaAccountFile, readWeeklyTokenLedger };

const GB = 1024 ** 3;
const MAX_ANSWER_BYTES = 1024 * 1024;
const RA_WATCH_STALE_S = 900;
const SSH_TIMEOUT_MS = 10_000;
const VM_STAT_TIMEOUT_MS = 5_000;
const GCP_BURST_TIMEOUT_MS = 15_000;

export const MACHINE_LABEL_RE = /^[A-Za-z0-9_-]{1,8}$/;
export const MACHINE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
export const MACHINE_HERDR_RE = /^\/(?:[A-Za-z0-9._-]+\/)*herdr$/;
const AGENT_STATUS_RE = /^[a-z_-]{1,24}$/;

// Fixed SSH options matching Desk v1 runner.py: blocks prompts, forwarding, control masters, and unknown hosts.
export const SSH_OPTIONS: ReadonlyArray<string> = [
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=5",
  "-o", "ClearAllForwardings=yes",
  "-o", "ControlMaster=no",
  "-o", "PermitLocalCommand=no",
  "-o", "RemoteCommand=none",
  "-o", "RequestTTY=no",
  "-o", "ForwardAgent=no",
  "-o", "ForwardX11=no",
  "-o", "StrictHostKeyChecking=yes",
  "-o", "UpdateHostKeys=no",
  "-o", "ForkAfterAuthentication=no",
  "-o", "CheckHostIP=no",
  "--",
];

// Fixed 10-line read-only probe matching Desk v1 runner.py STATUS_READ.
export const STATUS_READ_CMD = [
  `/bin/date '+clock=%s %u %H'`,
  `/usr/bin/vm_stat | /usr/bin/awk '/page size of/ {for (i = 1; i < NF; i++) if ($i == "of") s = $(i + 1)} /^Pages (free|inactive|speculative):/ {gsub(/[^0-9]/, "", $NF); p = p " " $NF} END {print "page_size=" s; print "pages=" substr(p, 2)}'`,
  `/bin/df -k "$HOME" | /usr/bin/awk 'END {print "disk_kb=" $4}'`,
  `/bin/ps -axww -o command= | /usr/bin/awk -v h="$HOME" '{m = 0; if ($1 ~ /(^|\\/)[Pp]ython(3[.0-9]*)?$/) {i = 2; while (i < NF && $i ~ /^-[A-Za-z]+$/ && $i != "-m") i++; if ($i == "-m" && ($(i + 1) == "unittest" || $(i + 1) == "pytest")) {s++; m = 1}; if (index($i, h "/jobs/") == 1 && substr($i, length(h) + 1) ~ /^\\/jobs\\/[a-z0-9][a-z0-9_-]*\\/[.]mini-run\\/supervisor[.]py$/) {j[$i] = 1; m = 1}; if (!m && $i ~ /(^|\\/)(pytest|docling|odoo-bin|ocr_pilot|run_ocr)([.]py)?$/) {s++; m = 1}}; if (!m && ($1 ~ /(^|\\/)(pytest|docling|odoo-bin)$/ || ($1 ~ /(^|\\/)node$/ && $0 ~ /[[:space:]]--test([[:space:]]|$)/))) s++} END {n = 0; for (k in j) n++; if (NR) {print "jobs=" n; print "suites=" s + 0} else {print "jobs="; print "suites="}}'`,
  `echo "watch=$(/usr/bin/plutil -extract at raw -o - "$HOME/.local/state/ra/watch.json" 2>/dev/null) $(/usr/bin/plutil -extract low raw -o - "$HOME/.local/state/ra/watch.json" 2>/dev/null) $(/usr/bin/plutil -extract floor_gb raw -o - "$HOME/.local/state/ra/watch.json" 2>/dev/null)"`,
  `/usr/sbin/sysctl -n vm.loadavg 2>/dev/null | /usr/bin/awk 'NR == 1 {gsub(/[{}]/, ""); v = $1} END {print "load=" v}'`,
  `echo "cpus=$(/usr/sbin/sysctl -n hw.ncpu 2>/dev/null)"`,
  `if [ -x /opt/homebrew/bin/docker ] && [ -S "$HOME/.colima/default/docker.sock" ]; then c=$(/usr/bin/perl -e 'alarm 2; exec @ARGV' /usr/bin/env DOCKER_HOST="unix://$HOME/.colima/default/docker.sock" /opt/homebrew/bin/docker ps -q 2>/dev/null) && echo "containers=$(printf '%s\\n' "$c" | /usr/bin/awk 'NF{n++} END{print n+0}')" || echo "containers="; else echo "containers="; fi`,
].join("\n");

const STATUS_KEYS = [
  "clock",
  "page_size",
  "pages",
  "disk_kb",
  "jobs",
  "suites",
  "watch",
  "load",
  "cpus",
  "containers",
] as const;

const STATUS_ANSWER_RE = new RegExp(
  "^" + STATUS_KEYS.map((k) => `${k}=([0-9a-z. ]{0,64})\\n`).join("") + "$"
);
const CLOCK_RE = /^([0-9]{1,12}) ([1-7]) ([0-9]{2})$/;
const PAGE_SIZE_RE = /^[1-9][0-9]{0,6}$/;
const PAGES_RE = /^([0-9]{1,12}) ([0-9]{1,12}) ([0-9]{1,12})$/;
const DISK_KB_RE = /^[0-9]{1,15}$/;
const COUNT_RE = /^[0-9]{1,5}$/;
const WATCH_RE = /^([0-9]{1,12}(?:\.[0-9]{1,9})?) (true|false) ([0-9]{1,3}(?:\.[0-9]{1,6})?)$/;
const LOAD_RE = /^[0-9]{1,4}(?:\.[0-9]{1,2})?$/;
const CPUS_RE = /^[1-9][0-9]{0,2}$/;

const VM_PAGE_SIZE_RE = /page size of ([1-9][0-9]{0,6}) bytes/g;
const VM_FREE_RE = /^Pages free:[ \t]+([0-9]{1,12})\.$/gm;
const VM_INACTIVE_RE = /^Pages inactive:[ \t]+([0-9]{1,12})\.$/gm;
const VM_SPECULATIVE_RE = /^Pages speculative:[ \t]+([0-9]{1,12})\.$/gm;

export interface ConfiguredMachine {
  readonly label: string;
  readonly kind: "mac" | "mini";
  readonly host: string | null;
  readonly herdr: string | null;
}

export interface ParsedMiniStatus {
  readonly mode: MachineMode | null;
  readonly memFreeGb: number | null;
  readonly diskFreeGb: number | null;
  readonly floorGb: number | null;
  readonly load1m: number | null;
  readonly cpus: number | null;
  readonly jobs: number | null;
  readonly suites: number | null;
  readonly containers: number | null;
}

export interface ParsedGcpBurst {
  readonly running: number;
  readonly stopped: number;
  readonly hourlyUsd: number;
  readonly mtdUsd: number;
  readonly capUsd: number;
}

export function loadConfiguredMachines(deskV1StateDir: string): ReadonlyArray<ConfiguredMachine> {
  const fallback: ConfiguredMachine = { label: "Mac", kind: "mac", host: null, herdr: null };
  const cfgPath = path.join(deskV1StateDir, "config.json");
  if (!fs.existsSync(cfgPath)) return [fallback];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  } catch {
    return [fallback];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [fallback];
  const rawList = (parsed as Record<string, unknown>).machines;
  if (!Array.isArray(rawList)) return [fallback];

  const seenLabels = new Set<string>();
  const out: ConfiguredMachine[] = [];
  let hasMac = false;

  for (const entry of rawList) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (!MACHINE_LABEL_RE.test(label) || seenLabels.has(label.toLowerCase())) continue;

    const host = rec.host === undefined || rec.host === null ? null : rec.host;
    if (host === null) {
      if (hasMac) continue;
      hasMac = true;
      seenLabels.add(label.toLowerCase());
      out.push({ label, kind: "mac", host: null, herdr: null });
      continue;
    }

    if (typeof host !== "string" || !MACHINE_HOST_RE.test(host)) continue;
    const herdr = rec.herdr === undefined || rec.herdr === null ? "herdr" : rec.herdr;
    if (typeof herdr !== "string" || !(herdr === "herdr" || MACHINE_HERDR_RE.test(herdr))) continue;

    seenLabels.add(label.toLowerCase());
    out.push({ label, kind: "mini", host, herdr });
  }

  if (!hasMac) {
    return [fallback, ...out.filter((m) => m.label.toLowerCase() !== "mac")];
  }
  return out.length > 0 ? out : [fallback];
}

export function parseMiniAgentsOutput(out: string): MachineAgentCounts | null {
  if (typeof out !== "string" || Buffer.byteLength(out, "utf8") > MAX_ANSWER_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  const agents = (parsed as { result?: { agents?: unknown } })?.result?.agents;
  if (!Array.isArray(agents)) return null;

  let working = 0;
  let waiting = 0;
  let blocked = 0;
  let idle = 0;
  const byKind = { agy: 0, claude: 0, codex: 0, other: 0 };

  for (const raw of agents) {
    if (!raw || typeof raw !== "object") return null;
    const rec = raw as Record<string, unknown>;
    const kind = rec.agent;
    if (kind === "agy") byKind.agy++;
    else if (kind === "claude") byKind.claude++;
    else if (kind === "codex") byKind.codex++;
    else byKind.other++;

    const status = typeof rec.agent_status === "string" && AGENT_STATUS_RE.test(rec.agent_status)
      ? rec.agent_status
      : "other";
    if (status === "working" || status === "running" || status === "busy" || status === "thinking") {
      working++;
    } else if (status === "blocked" || status === "error") {
      blocked++;
    } else if (status === "waiting" || status === "needs_input" || status === "approval") {
      waiting++;
    } else {
      idle++;
    }
  }

  return {
    total: agents.length,
    working,
    waiting,
    blocked,
    idle,
    byKind,
  };
}

export function parseMiniStatusOutput(out: string): ParsedMiniStatus | null {
  if (typeof out !== "string" || Buffer.byteLength(out, "utf8") > MAX_ANSWER_BYTES) return null;
  const match = STATUS_ANSWER_RE.exec(out);
  if (!match) return null;

  const vals: Record<string, string> = {};
  for (let i = 0; i < STATUS_KEYS.length; i++) {
    vals[STATUS_KEYS[i]!] = match[i + 1] ?? "";
  }

  let clock: [number, number, number] | null = null;
  const cm = CLOCK_RE.exec(vals.clock ?? "");
  if (cm) {
    const hour = Number(cm[3]);
    if (hour <= 23) clock = [Number(cm[1]), Number(cm[2]), hour];
  }

  let watch: [number, boolean, number] | null = null;
  const wm = WATCH_RE.exec(vals.watch ?? "");
  if (wm) {
    watch = [Number(wm[1]), wm[2] === "true", Number(wm[3])];
  }

  let mode: MachineMode | null = null;
  if (clock) {
    const [sec, weekday, hour] = clock;
    if (watch && watch[1] && sec - watch[0] > -1 && sec - watch[0] <= RA_WATCH_STALE_S) {
      mode = "no_work";
    } else {
      mode = weekday <= 5 && hour >= 9 && hour < 19 ? "day" : "night";
    }
  }

  let memFreeGb: number | null = null;
  const pm = PAGES_RE.exec(vals.pages ?? "");
  if (PAGE_SIZE_RE.test(vals.page_size ?? "") && pm) {
    const bytes = Number(vals.page_size) * (Number(pm[1]) + Number(pm[2]) + Number(pm[3]));
    memFreeGb = Math.round((bytes / GB) * 10) / 10;
  }

  const diskFreeGb = DISK_KB_RE.test(vals.disk_kb ?? "")
    ? Math.round((Number(vals.disk_kb) * 1024) / GB)
    : null;
  const jobs = COUNT_RE.test(vals.jobs ?? "") ? Number(vals.jobs) : null;
  const suites = COUNT_RE.test(vals.suites ?? "") ? Number(vals.suites) : null;
  const containers = COUNT_RE.test(vals.containers ?? "") ? Number(vals.containers) : null;
  const load1m = LOAD_RE.test(vals.load ?? "") ? Math.round(Number(vals.load) * 100) / 100 : null;
  const cpus = CPUS_RE.test(vals.cpus ?? "") ? Number(vals.cpus) : null;
  const floorGb = watch ? watch[2] : null;

  return { mode, memFreeGb, diskFreeGb, floorGb, load1m, cpus, jobs, suites, containers };
}

export function parseVmStatFreeBytes(out: string): number | null {
  if (typeof out !== "string") return null;
  const single = (rx: RegExp): number | null => {
    const hits = Array.from(out.matchAll(rx));
    if (hits.length !== 1) return null;
    const n = Number(hits[0]?.[1]);
    return Number.isFinite(n) ? n : null;
  };
  const pageSize = single(VM_PAGE_SIZE_RE);
  const free = single(VM_FREE_RE);
  const inactive = single(VM_INACTIVE_RE);
  const speculative = single(VM_SPECULATIVE_RE);
  if (pageSize === null || free === null || inactive === null || speculative === null) return null;
  return pageSize * (free + inactive + speculative);
}

export function parseGcpBurstOutput(out: string): ParsedGcpBurst | null {
  if (typeof out !== "string" || Buffer.byteLength(out, "utf8") > MAX_ANSWER_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const doc = parsed as Record<string, unknown>;
  if (doc.ok !== true) return null;
  const costs = doc.costs;
  if (!costs || typeof costs !== "object" || Array.isArray(costs)) return null;
  const c = costs as Record<string, unknown>;

  const whole = (v: unknown) =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 10_000 ? v : null;
  const money = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1_000_000
      ? Math.round(v * 10000) / 10000
      : null;

  const running = whole(c.running_count);
  const stopped = whole(c.stopped_count);
  const hourlyUsd = money(c.combined_current_usd_hr);
  const mtdUsd = money(doc.ledger_month_to_date_usd);
  const capUsd = money(doc.monthly_spend_cap_usd);
  if (running === null || stopped === null || hourlyUsd === null || mtdUsd === null || capUsd === null) {
    return null;
  }
  return { running, stopped, hourlyUsd, mtdUsd, capUsd };
}

function computeLocalAgentsFromSpaces(spaces: ReadonlyArray<Space>): MachineAgentCounts {
  let working = 0;
  let waiting = 0;
  let blocked = 0;
  let idle = 0;
  const byKind = { agy: 0, claude: 0, codex: 0, other: 0 };
  let total = 0;

  for (const s of spaces) {
    for (const p of s.panes) {
      total++;
      if (p.agent === "agy") byKind.agy++;
      else if (p.agent === "claude") byKind.claude++;
      else if (p.agent === "codex") byKind.codex++;
      else byKind.other++;

      if (p.status === "working") working++;
      else if (p.status === "blocked") blocked++;
      else if (p.status === "waiting") waiting++;
      else idle++;
    }
  }
  return { total, working, waiting, blocked, idle, byKind };
}

function buildRunningWorkSummary(
  isLocal: boolean,
  agents: MachineAgentCounts | null,
  status: ParsedMiniStatus | null
): ReadonlyArray<string> {
  const out: string[] = [];
  if (agents) {
    if (agents.working > 0) out.push(`${agents.working} working`);
    if (agents.blocked > 0) out.push(`${agents.blocked} blocked`);
    if (agents.waiting > 0) out.push(`${agents.waiting} waiting`);
  }
  if (!isLocal && status) {
    if (status.jobs && status.jobs > 0) out.push(`${status.jobs} ${status.jobs === 1 ? "job" : "jobs"}`);
    if (status.suites && status.suites > 0) out.push(`${status.suites} ${status.suites === 1 ? "suite" : "suites"}`);
    if (status.containers && status.containers > 0) {
      out.push(`${status.containers} ${status.containers === 1 ? "container" : "containers"}`);
    }
  }
  return out;
}

function computeMachineHealth(
  reachable: boolean,
  error: string | null,
  agents: MachineAgentCounts | null,
  status: ParsedMiniStatus | null
): MachineHealth {
  if (!reachable) return error === "reading..." ? "idle" : "warn";
  if (status?.mode === "no_work") return "warn";
  if (status?.floorGb !== null && status?.floorGb !== undefined && status?.memFreeGb !== null && status?.memFreeGb !== undefined && status.memFreeGb <= status.floorGb + 1) {
    return "warn";
  }
  if (status?.diskFreeGb !== null && status?.diskFreeGb !== undefined && status.diskFreeGb < 15) return "warn";
  if (status?.load1m !== null && status?.load1m !== undefined && status?.cpus && status.load1m / status.cpus >= 0.85) {
    return "warn";
  }
  const busy =
    (agents && (agents.working > 0 || agents.blocked > 0)) ||
    (status && ((status.jobs ?? 0) > 0 || (status.suites ?? 0) > 0 || (status.containers ?? 0) > 0)) ||
    (status?.load1m !== null && status?.load1m !== undefined && status?.cpus && status.load1m / status.cpus >= 0.35);
  return busy ? "busy" : "ok";
}

export interface FleetTelemetryAdapterApi {
  readonly start: () => void;
  readonly stop: () => void;
  readonly getTelemetry: (localSpaces: ReadonlyArray<Space>) => FleetTelemetry;
}

export function makeFleetTelemetryAdapter(opts: {
  readonly deskV1StateDir: string;
  readonly homeDir?: string;
  readonly brainDir?: string | null;
  readonly switchAudioBin?: string;
  readonly fixture?: FleetTelemetry;
}): FleetTelemetryAdapterApi {
  const homeDir = opts.homeDir ?? os.homedir();
  const brainDir =
    opts.brainDir === undefined
      ? path.join(homeDir, ".gemini", "antigravity-cli", "brain")
      : opts.brainDir;

  if (opts.fixture) {
    return {
      start() {},
      stop() {},
      getTelemetry() {
        return opts.fixture!;
      },
    };
  }

  let stopped = false;
  const children = new Set<ChildProcess>();
  const timers: Array<ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>> = [];

  interface MiniCache {
    agents: MachineAgentCounts | null;
    agentsError: string | null;
    agentsGoodAt: number | null;
    status: ParsedMiniStatus | null;
    statusError: string | null;
    statusGoodAt: number | null;
    inFlight: boolean;
    lastStatusAt: number;
  }

  const miniState = new Map<string, MiniCache>();
  let localStatus: ParsedMiniStatus = {
    mode: null,
    memFreeGb: null,
    diskFreeGb: null,
    floorGb: null,
    load1m: null,
    cpus: os.cpus().length || null,
    jobs: null,
    suites: null,
    containers: null,
  };
  let localStatusAt = 0;

  let gcpState: GcpBurstTelemetry = {
    configured: false,
    running: 0,
    stopped: 0,
    hourlyUsd: 0,
    mtdUsd: 0,
    capUsd: 0,
    error: null,
    ageS: null,
  };
  let gcpGoodAt: number | null = null;
  let gcpInFlight = false;

  let lastFastRefresh = 0;
  let cachedQuotas: ReadonlyArray<QuotaAccountTelemetry> = [];
  let cachedLicences: ReadonlyArray<LicenceRouteTelemetry> = [];
  let liveAgySnapshot: { readonly day: string; readonly total: number } | null = null;
  let liveAgyInFlight = false;
  let cachedLedger: {
    readonly tokenDays: ReadonlyArray<TokenDayTelemetry>;
    readonly weeklyTotalTokens: number;
    readonly ledgerReason: string | null;
  } = { tokenDays: [], weeklyTotalTokens: 0, ledgerReason: null };
  let cachedMachinesConfig: ReadonlyArray<ConfiguredMachine> = loadConfiguredMachines(opts.deskV1StateDir);

  const refreshLiveAgyAsync = async () => {
    if (stopped || !brainDir || liveAgyInFlight) return;
    liveAgyInFlight = true;
    try {
      const today = logicalDayIso(Date.now());
      const res = await scanLiveAgyTodayAsync(brainDir, today);
      if (res && !stopped) {
        liveAgySnapshot = { day: today, total: res.total };
        cachedLedger = readWeeklyTokenLedger(homeDir, liveAgySnapshot, Date.now());
      }
    } finally {
      liveAgyInFlight = false;
    }
  };

  const runFixedCommand = (
    bin: string,
    argv: ReadonlyArray<string>,
    timeoutMs: number
  ): Promise<{ ok: boolean; code: number | null; stdout: string; timedOut: boolean }> =>
    new Promise((resolve) => {
      if (stopped) {
        resolve({ ok: false, code: null, stdout: "", timedOut: false });
        return;
      }
      let settled = false;
      const child = execFile(
        bin,
        [...argv],
        { timeout: timeoutMs, maxBuffer: MAX_ANSWER_BYTES, killSignal: "SIGKILL" },
        (err, stdout) => {
          children.delete(child);
          if (settled) return;
          settled = true;
          if (!err) {
            resolve({ ok: true, code: 0, stdout: String(stdout ?? ""), timedOut: false });
            return;
          }
          const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
          const timedOut = Boolean(e.killed);
          const code = typeof e.code === "number" ? e.code : null;
          resolve({ ok: false, code, stdout: String(stdout ?? ""), timedOut });
        }
      );
      children.add(child);
    });

  const refreshLocalMacStatus = async () => {
    let memFreeGb: number | null = null;
    if (process.platform === "darwin") {
      const vm = await runFixedCommand("/usr/bin/vm_stat", [], VM_STAT_TIMEOUT_MS);
      if (vm.ok) {
        const bytes = parseVmStatFreeBytes(vm.stdout);
        if (bytes !== null) memFreeGb = Math.round((bytes / GB) * 10) / 10;
      }
    } else {
      memFreeGb = Math.round((os.freemem() / GB) * 10) / 10;
    }

    let diskFreeGb: number | null = null;
    try {
      const st = fs.statfsSync(homeDir);
      diskFreeGb = Math.round((st.bavail * st.bsize) / GB);
    } catch {
      // ignore
    }

    const load1m = Math.round((os.loadavg()[0] ?? 0) * 100) / 100;
    const cpus = os.cpus().length || null;
    localStatus = {
      mode: null,
      memFreeGb,
      diskFreeGb,
      floorGb: null,
      load1m,
      cpus,
      jobs: null,
      suites: null,
      containers: null,
    };
    localStatusAt = Date.now();
  };

  const pollMini = async (m: ConfiguredMachine, forceStatus: boolean) => {
    if (stopped || m.kind !== "mini" || !m.host || !m.herdr) return;
    let state = miniState.get(m.host);
    if (!state) {
      state = {
        agents: null,
        agentsError: "reading...",
        agentsGoodAt: null,
        status: null,
        statusError: "reading...",
        statusGoodAt: null,
        inFlight: false,
        lastStatusAt: 0,
      };
      miniState.set(m.host, state);
    }
    if (state.inFlight) return;
    state.inFlight = true;
    try {
      const agRes = await runFixedCommand(
        "/usr/bin/ssh",
        [...SSH_OPTIONS, m.host, m.herdr, "agent", "list"],
        SSH_TIMEOUT_MS
      );
      if (agRes.ok) {
        const parsed = parseMiniAgentsOutput(agRes.stdout);
        if (parsed) {
          state.agents = parsed;
          state.agentsError = null;
          state.agentsGoodAt = Date.now();
        } else {
          state.agents = null;
          state.agentsError = "unexpected agent list";
        }
      } else {
        state.agents = null;
        state.agentsError = agRes.timedOut
          ? "timed out"
          : agRes.code === 255
          ? "unreachable over ssh"
          : `herdr exited ${agRes.code ?? "?"}`;
      }

      if (forceStatus || Date.now() - state.lastStatusAt >= 55_000) {
        state.lastStatusAt = Date.now();
        const stRes = await runFixedCommand(
          "/usr/bin/ssh",
          [...SSH_OPTIONS, m.host, STATUS_READ_CMD],
          SSH_TIMEOUT_MS
        );
        if (stRes.ok) {
          const parsedSt = parseMiniStatusOutput(stRes.stdout);
          if (parsedSt) {
            state.status = parsedSt;
            state.statusError = null;
            state.statusGoodAt = Date.now();
          } else {
            state.status = null;
            state.statusError = "unexpected status format";
          }
        } else {
          state.status = null;
          state.statusError = stRes.timedOut ? "status timed out" : "status unreachable";
        }
      }
    } finally {
      state.inFlight = false;
    }
  };

  const pollGcpBurst = async () => {
    if (stopped || gcpInFlight) return;
    const bin = path.join(homeDir, ".local", "bin", "ff-gcp-burst");
    try {
      fs.accessSync(bin, fs.constants.X_OK);
    } catch {
      gcpState = {
        configured: false,
        running: 0,
        stopped: 0,
        hourlyUsd: 0,
        mtdUsd: 0,
        capUsd: 0,
        error: null,
        ageS: null,
      };
      return;
    }
    gcpInFlight = true;
    try {
      const res = await runFixedCommand(bin, ["status", "--json"], GCP_BURST_TIMEOUT_MS);
      if (res.ok) {
        const parsed = parseGcpBurstOutput(res.stdout);
        if (parsed) {
          gcpGoodAt = Date.now();
          gcpState = {
            configured: true,
            running: parsed.running,
            stopped: parsed.stopped,
            hourlyUsd: parsed.hourlyUsd,
            mtdUsd: parsed.mtdUsd,
            capUsd: parsed.capUsd,
            error: null,
            ageS: 0,
          };
          return;
        }
      }
      gcpState = {
        ...gcpState,
        configured: true,
        error: res.timedOut ? "timed out" : "status unavailable",
      };
    } finally {
      gcpInFlight = false;
    }
  };

  const refreshFastFiles = (nowMs: number) => {
    if (nowMs - lastFastRefresh < 5_000 && cachedQuotas.length > 0) return;
    lastFastRefresh = nowMs;
    cachedMachinesConfig = loadConfiguredMachines(opts.deskV1StateDir);
    cachedQuotas = [
      readQuotaAccountFile(homeDir, "g", nowMs),
      readQuotaAccountFile(homeDir, "c", nowMs),
      readQuotaAccountFile(homeDir, "cx", nowMs),
    ];
    cachedLicences = readLicenceRoutes(homeDir, cachedQuotas);
    cachedLedger = readWeeklyTokenLedger(homeDir, liveAgySnapshot, nowMs);
  };

  const pollAllMinis = (forceStatus: boolean) => {
    cachedMachinesConfig = loadConfiguredMachines(opts.deskV1StateDir);
    for (const m of cachedMachinesConfig) {
      if (m.kind === "mini") {
        void pollMini(m, forceStatus);
      }
    }
  };

  let cachedAudioRoute: MacAudioRoute | null = null;
  const refreshAudioRoute = async () => {
    if (stopped) return;
    try {
      cachedAudioRoute = await readMacAudioRoute(opts.switchAudioBin);
    } catch {
      // keep previous audio route
    }
  };

  return {
    start() {
      stopped = false;
      refreshFastFiles(Date.now());
      timers.push(
        setTimeout(() => {
          void refreshLocalMacStatus();
          void refreshLiveAgyAsync();
          void refreshAudioRoute();
          pollAllMinis(true);
          void pollGcpBurst();
        }, 60)
      );
      timers.push(
        setInterval(() => {
          pollAllMinis(false);
          void refreshAudioRoute();
        }, 20_000)
      );
      timers.push(
        setInterval(() => {
          void refreshLocalMacStatus();
          void refreshLiveAgyAsync();
          void pollGcpBurst();
        }, 60_000)
      );
    },

    stop() {
      stopped = true;
      for (const t of timers) {
        clearInterval(t as ReturnType<typeof setInterval>);
        clearTimeout(t as ReturnType<typeof setTimeout>);
      }
      timers.length = 0;
      for (const child of children) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      children.clear();
    },

    getTelemetry(localSpaces) {
      const nowMs = Date.now();
      refreshFastFiles(nowMs);
      const localAgents = computeLocalAgentsFromSpaces(localSpaces);

      const machines: MachineTelemetry[] = cachedMachinesConfig.map((m) => {
        if (m.kind === "mac") {
          const load1m = Math.round((os.loadavg()[0] ?? localStatus.load1m ?? 0) * 100) / 100;
          const st: ParsedMiniStatus = { ...localStatus, load1m };
          return {
            label: m.label,
            isLocal: true,
            reachable: true,
            health: computeMachineHealth(true, null, localAgents, st),
            mode: null,
            memFreeGb: st.memFreeGb,
            diskFreeGb: st.diskFreeGb,
            floorGb: null,
            load1m: st.load1m,
            cpus: st.cpus,
            jobs: null,
            suites: null,
            containers: null,
            agents: localAgents,
            runningWork: buildRunningWorkSummary(true, localAgents, st),
            error: null,
            ageS: localStatusAt > 0 ? Math.max(0, Math.round((nowMs - localStatusAt) / 1000)) : null,
          };
        }

        const cached = m.host ? miniState.get(m.host) : undefined;
        const reachable = Boolean(cached && (cached.agents !== null || cached.status !== null));
        const st = cached?.status ?? null;
        const agents = cached?.agents ?? null;
        const error = cached?.agentsError ?? cached?.statusError ?? "reading...";
        const goodAt = Math.max(cached?.agentsGoodAt ?? 0, cached?.statusGoodAt ?? 0);

        return {
          label: m.label,
          isLocal: false,
          reachable,
          health: computeMachineHealth(reachable, error, agents, st),
          mode: st?.mode ?? null,
          memFreeGb: st?.memFreeGb ?? null,
          diskFreeGb: st?.diskFreeGb ?? null,
          floorGb: st?.floorGb ?? null,
          load1m: st?.load1m ?? null,
          cpus: st?.cpus ?? null,
          jobs: st?.jobs ?? null,
          suites: st?.suites ?? null,
          containers: st?.containers ?? null,
          agents,
          runningWork: buildRunningWorkSummary(false, agents, st),
          error: reachable ? null : error,
          ageS: goodAt > 0 ? Math.max(0, Math.round((nowMs - goodAt) / 1000)) : null,
        };
      });

      const gcpBurst: GcpBurstTelemetry = {
        ...gcpState,
        ageS: gcpGoodAt !== null ? Math.max(0, Math.round((nowMs - gcpGoodAt) / 1000)) : null,
      };

      return {
        updatedAt: nowMs,
        machines,
        gcpBurst,
        quotas: cachedQuotas,
        licences: cachedLicences,
        tokenDays: cachedLedger.tokenDays,
        weeklyTotalTokens: cachedLedger.weeklyTotalTokens,
        ledgerReason: cachedLedger.ledgerReason,
        audioRoute: cachedAudioRoute,
      };
    },
  };
}
