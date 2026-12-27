/** One sync run, driven from this host against a companion `Peer`. */
import fs from "node:fs";
import path from "node:path";
import {
  applyAgenda,
  planAgendaSync,
  readAgenda,
  shareableAgendaItems,
  type AgendaHashes,
} from "./agendaSync.js";
import { appendFeedRecords, indexFeeds, pickRecords, planFeedSync } from "./feedSync.js";
import { readAgendaGate, readFeedState, requirePrivateKeys, type HostContext, type Peer } from "./peer.js";

export interface SyncOptions extends HostContext {
  readonly peer: Peer;
  readonly dryRun: boolean;
  readonly feeds: boolean;
  readonly agenda: boolean;
}

export interface SyncReport {
  readonly dryRun: boolean;
  /** Records appended (or, on a dry run, that would be sent). */
  readonly feeds: { readonly pulled: number; readonly pushed: number } | null;
  readonly agenda: { readonly pulled: number; readonly pushed: number; readonly skipped: number } | null;
}

const count = (plan: Readonly<Record<string, ReadonlyArray<string>>>) =>
  Object.values(plan).reduce((n, ids) => n + ids.length, 0);

async function syncFeeds(opts: SyncOptions): Promise<NonNullable<SyncReport["feeds"]>> {
  const local = await readFeedState(opts);
  const remote = await opts.peer({ op: "index", privateKeys: [...local.privateKeys] });
  const privateKeys = new Set([...local.privateKeys, ...requirePrivateKeys(remote.privateKeys)]);
  const plan = planFeedSync(indexFeeds(local.scans, privateKeys), remote.index ?? {}, privateKeys);
  if (opts.dryRun) return { pulled: count(plan.pull), pushed: count(plan.push) };

  let pulled = 0;
  let pushed = 0;
  if (count(plan.pull) > 0) {
    const res = await opts.peer({ op: "export", want: plan.pull, privateKeys: [...privateKeys] });
    for (const [key, records] of Object.entries(res.records ?? {})) {
      pulled += appendFeedRecords(opts.stateDir, key, records, privateKeys);
    }
  }
  if (count(plan.push) > 0) {
    const records = pickRecords(local.scans, plan.push, privateKeys);
    const res = await opts.peer({ op: "import", records, privateKeys: [...privateKeys] });
    pushed = res.appended ?? 0;
  }
  return { pulled, pushed };
}

function readHashes(file: string): AgendaHashes {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { refs?: AgendaHashes };
    return parsed.refs ?? {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    // Without the history, items deleted on one side would be brought back.
    throw new Error(`${file} is unreadable; move it aside to resync from scratch`);
  }
}

async function syncAgenda(opts: SyncOptions): Promise<NonNullable<SyncReport["agenda"]>> {
  const stateFile = path.join(opts.stateDir, "companion-agenda.json");
  const last = readHashes(stateFile);
  const gate = await readAgendaGate(opts);
  const remote = await opts.peer({ op: "agenda-export", privateKeys: [...gate.withheld] });
  const withheld = new Set([...gate.withheld, ...requirePrivateKeys(remote.privateKeys)]);
  const mine = shareableAgendaItems(await readAgenda(opts.port), withheld);
  const plan = planAgendaSync(mine, remote.items ?? [], last);
  if (opts.dryRun) return { pulled: plan.toMine.length, pushed: plan.toTheirs.length, skipped: 0 };

  const here = await applyAgenda(opts.port, plan.toMine, gate.live.spaces, withheld);
  const there =
    plan.toTheirs.length > 0
      ? await opts.peer({ op: "agenda-apply", items: plan.toTheirs, privateKeys: [...withheld] })
      : { written: {}, skipped: 0 };
  const refs = { ...last, ...plan.same, ...here.written, ...there.written };
  fs.mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify({ refs }), { mode: 0o600 });
  fs.renameSync(`${stateFile}.tmp`, stateFile);
  return {
    pulled: Object.keys(here.written).length,
    pushed: Object.keys(there.written ?? {}).length,
    skipped: here.skipped + (there.skipped ?? 0),
  };
}

export async function runSync(opts: SyncOptions): Promise<SyncReport> {
  const feeds = opts.feeds ? await syncFeeds(opts) : null;
  const agenda = opts.agenda ? await syncAgenda(opts) : null;
  return { dryRun: opts.dryRun, feeds, agenda };
}
