import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Context, Effect, Layer } from "effect";
import type { ChecklistItem, ChecklistSource, QueuedPromptItem } from "@desk-v2/schema";
import { hashDeviceKey, timingSafeEqualHex, type DeviceLookup, type PairedDevice } from "../security/guard.js";

export interface SpaceStateRecord {
  readonly spaceKey: string;
  readonly lastFinishedAt: string | null;
  readonly blockedSince: string | null;
  readonly updatedAt: number;
}

export type QueuedPromptDrainStatus = "pending" | "uncertain" | "failed";

export interface QueuedPromptRecord {
  readonly item: QueuedPromptItem;
  readonly drainStatus: QueuedPromptDrainStatus;
  readonly retryAfter: number;
  readonly remoteOrigin: boolean;
}

export interface AuditActor {
  readonly deviceId?: string | null;
  readonly portKind?: "local" | "remote" | null;
  readonly isPrivate?: boolean | null;
}

export interface StoredEvent {
  readonly id: number;
  readonly kind: string;
  readonly spaceKey: string | null;
  readonly summary: string;
  readonly payloadJson: string;
  readonly deviceId: string | null;
  readonly portKind: "local" | "remote" | null;
  readonly isPrivate: boolean | null;
  readonly createdAt: number;
}

export interface StoredDeviceSession {
  readonly tokenHash: string;
  readonly deviceId: string;
  readonly deviceKeyHash: string;
  readonly expiresAt: number;
}

export interface CachedChecklist {
  readonly spaceKey: string;
  readonly feedHash: string;
  readonly items: ReadonlyArray<ChecklistItem>;
  readonly source: ChecklistSource;
  readonly updatedAt: number;
}

export interface TranscriptOffset {
  readonly sessionKey: string;
  readonly inode: string;
  readonly byteOffset: number;
  readonly updatedAt: number;
}

export interface PairingTokenRecord {
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface EventStoreApi extends DeviceLookup {
  readonly logEvent: (
    kind: string,
    spaceKey: string | null,
    summary: string,
    payload?: unknown,
    actor?: AuditActor
  ) => void;
  readonly recentEvents: (limit?: number) => ReadonlyArray<StoredEvent>;
  readonly getNote: (spaceKey: string) => string;
  readonly setNote: (spaceKey: string, text: string) => void;
  readonly getChecklistCache: (spaceKey: string, feedHash: string) => CachedChecklist | null;
  readonly setChecklistCache: (
    spaceKey: string,
    feedHash: string,
    items: ReadonlyArray<ChecklistItem>,
    source: ChecklistSource
  ) => void;
  readonly getTranscriptOffset: (sessionKey: string) => TranscriptOffset | null;
  readonly setTranscriptOffset: (sessionKey: string, inode: string, byteOffset: number) => void;
  readonly clearTranscriptOffsets: () => void;
  readonly getDedupe: <T>(scope: string, requestId: string) => T | null;
  readonly setDedupe: (scope: string, requestId: string, result: unknown) => void;
  readonly upsertDevice: (
    id: string,
    label: string,
    rawKey: string,
    expiresAt: number,
    rawLocalUnlockSecret?: string | null,
    hardwareKeys?: {
      readonly devicePublicKey?: string | null;
      readonly biometricPublicKey?: string | null;
      readonly keyAlgorithm?: string | null;
    }
  ) => PairedDevice;
  readonly getDeviceById: (id: string) => PairedDevice | null;
  readonly verifyLocalUnlockSecret: (deviceId: string, rawSecret: string) => boolean;
  readonly listDevices: () => ReadonlyArray<PairedDevice>;
  readonly forgetDevice: (id: string) => boolean;
  readonly touchDevice: (id: string) => void;
  readonly upsertDeviceSession: (
    tokenHash: string,
    deviceId: string,
    deviceKeyHash: string,
    expiresAt: number,
    maxPerDevice?: number
  ) => void;
  readonly getDeviceSessionByHash: (tokenHash: string) => StoredDeviceSession | null;
  readonly deleteDeviceSessionsForDevice: (deviceId: string) => void;
  readonly pruneDeviceSessions: (nowMs: number, expiredGraceMs?: number) => void;
  readonly createPairingToken: (rawCode: string, label: string, expiresAt: number) => PairingTokenRecord;
  readonly consumePairingToken: (rawCode: string) => PairingTokenRecord | null;
  readonly getSpaceState: (spaceKey: string) => SpaceStateRecord | null;
  readonly listSpaceStates: () => ReadonlyArray<SpaceStateRecord>;
  readonly upsertSpaceState: (
    spaceKey: string,
    state: { readonly lastFinishedAt: string | null; readonly blockedSince: string | null }
  ) => SpaceStateRecord;
  readonly listQueuedPrompts: (spaceKey?: string) => ReadonlyArray<QueuedPromptItem>;
  readonly listQueuedPromptRecords: (spaceKey?: string) => ReadonlyArray<QueuedPromptRecord>;
  readonly getQueuedPrompt: (spaceKey: string, id: string) => QueuedPromptItem | null;
  readonly enqueuePrompt: (
    item: QueuedPromptItem,
    meta?: { readonly remoteOrigin?: boolean }
  ) => QueuedPromptItem;
  readonly setQueuedPromptDrainState: (
    spaceKey: string,
    id: string,
    drainStatus: QueuedPromptDrainStatus,
    retryAfter: number
  ) => boolean;
  readonly updateQueuedPrompt: (
    spaceKey: string,
    id: string,
    text: string,
    updatedAt: string
  ) => QueuedPromptItem | null;
  readonly deleteQueuedPrompt: (spaceKey: string, id: string) => boolean;
  /** Shared `desk-v2.db` handle so Agenda v2 (`agendaStore.ts`) lives in the same WAL file. */
  readonly db?: DatabaseSync;
  readonly close: () => void;
}

export class EventStore extends Context.Tag("@desk-v2/EventStore")<EventStore, EventStoreApi>() {}

function shouldTightenDir(dir: string, createdByUs: boolean): boolean {
  if (createdByUs) return true;
  const resolved = path.resolve(dir);
  const home = path.resolve(os.homedir());
  const tmp = path.resolve(os.tmpdir());
  if (resolved === home || resolved === tmp || resolved === path.parse(resolved).root) {
    return false;
  }
  return path.basename(resolved) === ".desk-v2";
}

function tightenSqlitePermissions(dbPath: string, tightenDir: boolean): void {
  if (dbPath === ":memory:") return;
  if (tightenDir) {
    try {
      fs.chmodSync(path.dirname(dbPath), 0o700);
    } catch {
      // ignore if filesystem does not support chmod
    }
  }
  for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (fs.existsSync(target)) {
        fs.chmodSync(target, 0o600);
      }
    } catch {
      // ignore if filesystem does not support chmod
    }
  }
}

export function createSqliteEventStore(dbPath: string): EventStoreApi {
  let canTightenDir = false;
  if (dbPath !== ":memory:") {
    const dir = path.dirname(dbPath);
    const existed = fs.existsSync(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    canTightenDir = shouldTightenDir(dir, !existed);
    tightenSqlitePermissions(dbPath, canTightenDir);
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    tightenSqlitePermissions(dbPath, canTightenDir);
  }
  db.exec(`
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      space_key TEXT,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      device_id TEXT,
      port_kind TEXT,
      is_private INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);

    CREATE TABLE IF NOT EXISTS pinned_notes (
      space_key TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS checklist_cache (
      space_key TEXT PRIMARY KEY,
      feed_hash TEXT NOT NULL,
      items_json TEXT NOT NULL,
      source TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transcript_offsets (
      session_key TEXT PRIMARY KEY,
      inode TEXT NOT NULL,
      byte_offset INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS request_dedupe (
      scope TEXT NOT NULL,
      request_id TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (scope, request_id)
    );

    CREATE TABLE IF NOT EXISTS paired_devices (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      local_unlock_hash TEXT,
      device_public_key TEXT,
      biometric_public_key TEXT,
      key_algorithm TEXT,
      paired_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS device_sessions (
      token_hash TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      device_key_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_device_sessions_device ON device_sessions(device_id, expires_at DESC);

    CREATE TABLE IF NOT EXISTS pairing_tokens (
      code_hash TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS space_state (
      space_key TEXT PRIMARY KEY,
      last_finished_at TEXT,
      blocked_since TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prompt_queue (
      id TEXT PRIMARY KEY,
      space_key TEXT NOT NULL,
      pane_id TEXT,
      text TEXT NOT NULL,
      mode TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      local INTEGER NOT NULL DEFAULT 1,
      drain_status TEXT NOT NULL DEFAULT 'pending',
      retry_after INTEGER NOT NULL DEFAULT 0,
      remote_origin INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_queue_space ON prompt_queue(space_key, created_at ASC);
  `);
  // Migrate pre-existing tables safely
  for (const ddl of [
    "ALTER TABLE events ADD COLUMN device_id TEXT;",
    "ALTER TABLE events ADD COLUMN port_kind TEXT;",
    "ALTER TABLE events ADD COLUMN is_private INTEGER;",
    "ALTER TABLE paired_devices ADD COLUMN local_unlock_hash TEXT;",
    "ALTER TABLE paired_devices ADD COLUMN device_public_key TEXT;",
    "ALTER TABLE paired_devices ADD COLUMN biometric_public_key TEXT;",
    "ALTER TABLE paired_devices ADD COLUMN key_algorithm TEXT;",
    "ALTER TABLE prompt_queue ADD COLUMN drain_status TEXT NOT NULL DEFAULT 'pending';",
    "ALTER TABLE prompt_queue ADD COLUMN retry_after INTEGER NOT NULL DEFAULT 0;",
    "ALTER TABLE prompt_queue ADD COLUMN remote_origin INTEGER NOT NULL DEFAULT 0;",
  ]) {
    try {
      db.exec(ddl);
    } catch {
      // column already exists
    }
  }
  tightenSqlitePermissions(dbPath, canTightenDir);

  const insEvent = db.prepare(
    "INSERT INTO events (kind, space_key, summary, payload_json, device_id, port_kind, is_private, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const selEvents = db.prepare(
    "SELECT id, kind, space_key, summary, payload_json, device_id, port_kind, is_private, created_at FROM events ORDER BY id DESC LIMIT ?"
  );
  const selNote = db.prepare("SELECT text FROM pinned_notes WHERE space_key = ?");
  const upsNote = db.prepare(
    "INSERT INTO pinned_notes (space_key, text, updated_at) VALUES (?, ?, ?) ON CONFLICT(space_key) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at"
  );
  const selChecklist = db.prepare(
    "SELECT space_key, feed_hash, items_json, source, updated_at FROM checklist_cache WHERE space_key = ? AND feed_hash = ?"
  );
  const upsChecklist = db.prepare(
    "INSERT INTO checklist_cache (space_key, feed_hash, items_json, source, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(space_key) DO UPDATE SET feed_hash = excluded.feed_hash, items_json = excluded.items_json, source = excluded.source, updated_at = excluded.updated_at"
  );
  const selOffset = db.prepare(
    "SELECT session_key, inode, byte_offset, updated_at FROM transcript_offsets WHERE session_key = ?"
  );
  const upsOffset = db.prepare(
    "INSERT INTO transcript_offsets (session_key, inode, byte_offset, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_key) DO UPDATE SET inode = excluded.inode, byte_offset = excluded.byte_offset, updated_at = excluded.updated_at"
  );
  const delAllOffsets = db.prepare("DELETE FROM transcript_offsets");
  const selDedupe = db.prepare("SELECT result_json FROM request_dedupe WHERE scope = ? AND request_id = ?");
  const insDedupe = db.prepare(
    "INSERT OR REPLACE INTO request_dedupe (scope, request_id, result_json, created_at) VALUES (?, ?, ?, ?)"
  );
  const pruneOldDedupe = db.prepare("DELETE FROM request_dedupe WHERE created_at < ?");
  const trimDedupe = db.prepare(
    "DELETE FROM request_dedupe WHERE rowid NOT IN (SELECT rowid FROM request_dedupe ORDER BY created_at DESC, rowid DESC LIMIT ?)"
  );
  const upsDevice = db.prepare(
    "INSERT OR REPLACE INTO paired_devices (id, label, key_hash, local_unlock_hash, device_public_key, biometric_public_key, key_algorithm, paired_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const selDevices = db.prepare(
    "SELECT id, label, key_hash, local_unlock_hash, device_public_key, biometric_public_key, key_algorithm, paired_at, last_used_at, expires_at FROM paired_devices ORDER BY paired_at DESC"
  );
  const selDeviceById = db.prepare(
    "SELECT id, label, key_hash, local_unlock_hash, device_public_key, biometric_public_key, key_algorithm, paired_at, last_used_at, expires_at FROM paired_devices WHERE id = ?"
  );
  const delDevice = db.prepare("DELETE FROM paired_devices WHERE id = ?");
  const updTouch = db.prepare("UPDATE paired_devices SET last_used_at = ? WHERE id = ?");
  const insSession = db.prepare(
    "INSERT OR REPLACE INTO device_sessions (token_hash, device_id, device_key_hash, expires_at) VALUES (?, ?, ?, ?)"
  );
  const selSessionByHash = db.prepare(
    "SELECT token_hash, device_id, device_key_hash, expires_at FROM device_sessions WHERE token_hash = ?"
  );
  const delSessionsByDevice = db.prepare("DELETE FROM device_sessions WHERE device_id = ?");
  const trimSessionsByDevice = db.prepare(
    "DELETE FROM device_sessions WHERE device_id = ? AND token_hash NOT IN (SELECT token_hash FROM device_sessions WHERE device_id = ? ORDER BY expires_at DESC LIMIT ?)"
  );
  const pruneOldSessions = db.prepare("DELETE FROM device_sessions WHERE expires_at <= ?");
  const prunePairTokens = db.prepare("DELETE FROM pairing_tokens WHERE expires_at <= ? OR used_at IS NOT NULL");
  const insPairToken = db.prepare(
    "INSERT OR REPLACE INTO pairing_tokens (code_hash, label, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)"
  );
  const trimPairTokens = db.prepare(
    "DELETE FROM pairing_tokens WHERE code_hash NOT IN (SELECT code_hash FROM pairing_tokens ORDER BY created_at DESC LIMIT 10)"
  );
  const selPairToken = db.prepare(
    "SELECT code_hash, label, created_at, expires_at FROM pairing_tokens WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?"
  );
  const markPairTokenUsed = db.prepare(
    "UPDATE pairing_tokens SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?"
  );
  const selSpaceState = db.prepare(
    "SELECT space_key, last_finished_at, blocked_since, updated_at FROM space_state WHERE space_key = ?"
  );
  const selAllSpaceStates = db.prepare(
    "SELECT space_key, last_finished_at, blocked_since, updated_at FROM space_state"
  );
  const upsSpaceState = db.prepare(
    "INSERT INTO space_state (space_key, last_finished_at, blocked_since, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(space_key) DO UPDATE SET last_finished_at = excluded.last_finished_at, blocked_since = excluded.blocked_since, updated_at = excluded.updated_at"
  );
  const selQueueAll = db.prepare(
    "SELECT id, space_key, pane_id, text, mode, created_at, updated_at, local, drain_status, retry_after, remote_origin FROM prompt_queue ORDER BY created_at ASC, rowid ASC"
  );
  const selQueueBySpace = db.prepare(
    "SELECT id, space_key, pane_id, text, mode, created_at, updated_at, local, drain_status, retry_after, remote_origin FROM prompt_queue WHERE space_key = ? ORDER BY created_at ASC, rowid ASC"
  );
  const selQueueOne = db.prepare(
    "SELECT id, space_key, pane_id, text, mode, created_at, updated_at, local, drain_status, retry_after, remote_origin FROM prompt_queue WHERE space_key = ? AND id = ?"
  );
  const insQueueItem = db.prepare(
    "INSERT INTO prompt_queue (id, space_key, pane_id, text, mode, created_at, updated_at, local, drain_status, retry_after, remote_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)"
  );
  const updQueueDrainState = db.prepare(
    "UPDATE prompt_queue SET drain_status = ?, retry_after = ? WHERE space_key = ? AND id = ?"
  );
  const updQueueItem = db.prepare(
    "UPDATE prompt_queue SET text = ?, updated_at = ?, drain_status = 'pending', retry_after = 0 WHERE space_key = ? AND id = ?"
  );
  const delQueueItem = db.prepare(
    "DELETE FROM prompt_queue WHERE space_key = ? AND id = ?"
  );

  const mapSpaceState = (row: Record<string, unknown>): SpaceStateRecord => ({
    spaceKey: String(row.space_key),
    lastFinishedAt: row.last_finished_at === null || row.last_finished_at === undefined ? null : String(row.last_finished_at),
    blockedSince: row.blocked_since === null || row.blocked_since === undefined ? null : String(row.blocked_since),
    updatedAt: Number(row.updated_at),
  });

  const mapQueueItem = (row: Record<string, unknown>): QueuedPromptItem => ({
    id: String(row.id),
    spaceKey: String(row.space_key),
    paneId: row.pane_id === null || row.pane_id === undefined ? null : String(row.pane_id),
    text: String(row.text),
    mode: row.mode === "steer" ? "steer" : "queue",
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    local: Number(row.local) !== 0,
  });

  const mapQueueRecord = (row: Record<string, unknown>): QueuedPromptRecord => ({
    item: mapQueueItem(row),
    drainStatus:
      row.drain_status === "uncertain"
        ? "uncertain"
        : row.drain_status === "failed"
        ? "failed"
        : "pending",
    retryAfter: Number(row.retry_after ?? 0) || 0,
    remoteOrigin: Number(row.remote_origin ?? 0) !== 0,
  });

  const mapDevice = (row: Record<string, unknown>): PairedDevice => ({
    id: String(row.id),
    label: String(row.label),
    keyHash: String(row.key_hash),
    localUnlockHash: row.local_unlock_hash === null || row.local_unlock_hash === undefined ? null : String(row.local_unlock_hash),
    devicePublicKey: row.device_public_key === null || row.device_public_key === undefined ? null : String(row.device_public_key),
    biometricPublicKey: row.biometric_public_key === null || row.biometric_public_key === undefined ? null : String(row.biometric_public_key),
    keyAlgorithm: row.key_algorithm === null || row.key_algorithm === undefined ? null : String(row.key_algorithm),
    pairedAt: Number(row.paired_at),
    lastUsedAt: Number(row.last_used_at),
    expiresAt: Number(row.expires_at),
  });

  let walTightened = dbPath === ":memory:";
  let lastDedupePruneAt = 0;
  const TABLE_PRUNE_INTERVAL_MS = 10 * 60_000;
  const MAX_STORED_DEDUPE = 2_000;
  const DEDUPE_TTL_MS = 24 * 60 * 60_000;

  const ensureSidecarsTightened = () => {
    if (walTightened) return;
    tightenSqlitePermissions(dbPath, canTightenDir);
    if (fs.existsSync(`${dbPath}-wal`)) {
      walTightened = true;
    }
  };

  return {
    logEvent(kind, spaceKey, summary, payload = {}, actor) {
      const payloadRec =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : null;
      const deviceId =
        actor?.deviceId !== undefined
          ? actor.deviceId
          : typeof payloadRec?.deviceId === "string"
          ? payloadRec.deviceId
          : null;
      const rawPort =
        actor?.portKind !== undefined
          ? actor.portKind
          : payloadRec?.portKind === "local" || payloadRec?.portKind === "remote"
          ? payloadRec.portKind
          : null;
      const portKind = rawPort === "local" || rawPort === "remote" ? rawPort : null;
      const isPrivateVal =
        actor?.isPrivate === true ? 1 : actor?.isPrivate === false ? 0 : null;
      const nowMs = Date.now();
      insEvent.run(kind, spaceKey, summary, JSON.stringify(payload), deviceId, portKind, isPrivateVal, nowMs);
      ensureSidecarsTightened();
    },

    recentEvents(limit = 50) {
      const rows = selEvents.all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        id: Number(r.id),
        kind: String(r.kind),
        spaceKey: r.space_key === null ? null : String(r.space_key),
        summary: String(r.summary),
        payloadJson: String(r.payload_json),
        deviceId: r.device_id === null || r.device_id === undefined ? null : String(r.device_id),
        portKind: r.port_kind === "local" || r.port_kind === "remote" ? r.port_kind : null,
        isPrivate:
          r.is_private === null || r.is_private === undefined
            ? null
            : Number(r.is_private) !== 0,
        createdAt: Number(r.created_at),
      }));
    },

    getNote(spaceKey) {
      const row = selNote.get(spaceKey) as Record<string, unknown> | undefined;
      return row ? String(row.text) : "";
    },

    setNote(spaceKey, text) {
      upsNote.run(spaceKey, text, Date.now());
    },

    getChecklistCache(spaceKey, feedHash) {
      const row = selChecklist.get(spaceKey, feedHash) as Record<string, unknown> | undefined;
      if (!row) return null;
      try {
        const parsed = JSON.parse(String(row.items_json)) as ReadonlyArray<ChecklistItem>;
        if (!Array.isArray(parsed)) return null;
        return {
          spaceKey: String(row.space_key),
          feedHash: String(row.feed_hash),
          items: parsed,
          source: row.source === "hydrogen" ? "hydrogen" : "live",
          updatedAt: Number(row.updated_at),
        };
      } catch {
        return null;
      }
    },

    setChecklistCache(spaceKey, feedHash, items, source) {
      upsChecklist.run(spaceKey, feedHash, JSON.stringify(items), source, Date.now());
    },

    getTranscriptOffset(sessionKey) {
      const row = selOffset.get(sessionKey) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        sessionKey: String(row.session_key),
        inode: String(row.inode),
        byteOffset: Number(row.byte_offset),
        updatedAt: Number(row.updated_at),
      };
    },

    setTranscriptOffset(sessionKey, inode, byteOffset) {
      upsOffset.run(sessionKey, inode, Math.max(0, Math.floor(byteOffset)), Date.now());
      ensureSidecarsTightened();
    },

    clearTranscriptOffsets() {
      delAllOffsets.run();
      ensureSidecarsTightened();
    },

    getDedupe<T>(scope: string, requestId: string): T | null {
      const row = selDedupe.get(scope, requestId) as Record<string, unknown> | undefined;
      if (!row) return null;
      try {
        return JSON.parse(String(row.result_json)) as T;
      } catch {
        return null;
      }
    },

    setDedupe(scope, requestId, result) {
      const nowMs = Date.now();
      insDedupe.run(scope, requestId, JSON.stringify(result), nowMs);
      if (nowMs - lastDedupePruneAt >= TABLE_PRUNE_INTERVAL_MS) {
        lastDedupePruneAt = nowMs;
        pruneOldDedupe.run(nowMs - DEDUPE_TTL_MS);
        trimDedupe.run(MAX_STORED_DEDUPE);
      }
      ensureSidecarsTightened();
    },

    upsertDevice(id, label, rawKey, expiresAt, rawLocalUnlockSecret = null, hardwareKeys) {
      const now = Date.now();
      const keyHash = hashDeviceKey(rawKey);
      const localUnlockHash =
        typeof rawLocalUnlockSecret === "string" && rawLocalUnlockSecret.length > 0
          ? hashDeviceKey(rawLocalUnlockSecret)
          : null;
      const devicePublicKey = hardwareKeys?.devicePublicKey ?? null;
      const biometricPublicKey = hardwareKeys?.biometricPublicKey ?? null;
      const keyAlgorithm = hardwareKeys?.keyAlgorithm ?? (devicePublicKey || biometricPublicKey ? "ES256" : null);
      upsDevice.run(
        id,
        label,
        keyHash,
        localUnlockHash,
        devicePublicKey,
        biometricPublicKey,
        keyAlgorithm,
        now,
        now,
        expiresAt
      );
      return {
        id,
        label,
        keyHash,
        localUnlockHash,
        devicePublicKey,
        biometricPublicKey,
        keyAlgorithm,
        pairedAt: now,
        lastUsedAt: now,
        expiresAt,
      };
    },

    getDeviceById(id) {
      if (!id) return null;
      const row = selDeviceById.get(id) as Record<string, unknown> | undefined;
      return row ? mapDevice(row) : null;
    },

    verifyLocalUnlockSecret(deviceId, rawSecret) {
      if (!deviceId || !rawSecret) return false;
      const row = selDeviceById.get(deviceId) as Record<string, unknown> | undefined;
      if (!row) return false;
      const dev = mapDevice(row);
      if (!dev.localUnlockHash || dev.expiresAt <= Date.now()) return false;
      const wantHash = hashDeviceKey(rawSecret);
      return timingSafeEqualHex(dev.localUnlockHash, wantHash);
    },

    lookupByRawKey(rawKey) {
      const wantHash = hashDeviceKey(rawKey);
      const rows = selDevices.all() as Array<Record<string, unknown>>;
      let found: PairedDevice | null = null;
      for (const row of rows) {
        const d = mapDevice(row);
        if (timingSafeEqualHex(d.keyHash, wantHash)) {
          found = d;
        }
      }
      return found;
    },

    isDeviceActive(id, source, expectedTokenHash) {
      if (!id || source === "legacy_v1") return false;
      const row = selDeviceById.get(id) as Record<string, unknown> | undefined;
      if (!row) return false;
      const dev = mapDevice(row);
      if (dev.expiresAt <= Date.now()) return false;
      if (expectedTokenHash && !timingSafeEqualHex(dev.keyHash, expectedTokenHash)) return false;
      return true;
    },

    listDevices() {
      const rows = selDevices.all() as Array<Record<string, unknown>>;
      return rows.map(mapDevice);
    },

    forgetDevice(id) {
      delSessionsByDevice.run(id);
      const info = delDevice.run(id);
      return Number(info.changes ?? 0) > 0;
    },

    touchDevice(id) {
      updTouch.run(Date.now(), id);
    },

    upsertDeviceSession(tokenHash, deviceId, deviceKeyHash, expiresAt, maxPerDevice = 8) {
      insSession.run(tokenHash, deviceId, deviceKeyHash, expiresAt);
      trimSessionsByDevice.run(deviceId, deviceId, Math.max(1, Math.floor(maxPerDevice)));
      ensureSidecarsTightened();
    },

    getDeviceSessionByHash(tokenHash) {
      if (!tokenHash) return null;
      const row = selSessionByHash.get(tokenHash) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        tokenHash: String(row.token_hash),
        deviceId: String(row.device_id),
        deviceKeyHash: String(row.device_key_hash),
        expiresAt: Number(row.expires_at),
      };
    },

    deleteDeviceSessionsForDevice(deviceId) {
      delSessionsByDevice.run(deviceId);
    },

    pruneDeviceSessions(nowMs, expiredGraceMs = 3_600_000) {
      pruneOldSessions.run(nowMs - Math.max(0, expiredGraceMs));
    },

    createPairingToken(rawCode, label, expiresAt) {
      const now = Date.now();
      prunePairTokens.run(now);
      const codeHash = hashDeviceKey(rawCode);
      insPairToken.run(codeHash, label, now, expiresAt);
      trimPairTokens.run();
      ensureSidecarsTightened();
      return { label, createdAt: now, expiresAt };
    },

    consumePairingToken(rawCode) {
      const now = Date.now();
      prunePairTokens.run(now);
      const codeHash = hashDeviceKey(rawCode);
      const row = selPairToken.get(codeHash, now) as Record<string, unknown> | undefined;
      if (!row) return null;
      const info = markPairTokenUsed.run(now, codeHash, now);
      if (Number(info.changes ?? 0) !== 1) return null;
      ensureSidecarsTightened();
      return {
        label: String(row.label),
        createdAt: Number(row.created_at),
        expiresAt: Number(row.expires_at),
      };
    },

    getSpaceState(spaceKey) {
      const row = selSpaceState.get(spaceKey) as Record<string, unknown> | undefined;
      return row ? mapSpaceState(row) : null;
    },

    listSpaceStates() {
      const rows = selAllSpaceStates.all() as Array<Record<string, unknown>>;
      return rows.map(mapSpaceState);
    },

    upsertSpaceState(spaceKey, state) {
      const now = Date.now();
      upsSpaceState.run(spaceKey, state.lastFinishedAt, state.blockedSince, now);
      ensureSidecarsTightened();
      return {
        spaceKey,
        lastFinishedAt: state.lastFinishedAt,
        blockedSince: state.blockedSince,
        updatedAt: now,
      };
    },

    listQueuedPrompts(spaceKey) {
      const rows = (
        spaceKey ? selQueueBySpace.all(spaceKey) : selQueueAll.all()
      ) as Array<Record<string, unknown>>;
      return rows.map(mapQueueItem);
    },

    listQueuedPromptRecords(spaceKey) {
      const rows = (
        spaceKey ? selQueueBySpace.all(spaceKey) : selQueueAll.all()
      ) as Array<Record<string, unknown>>;
      return rows.map(mapQueueRecord);
    },

    getQueuedPrompt(spaceKey, id) {
      const row = selQueueOne.get(spaceKey, id) as Record<string, unknown> | undefined;
      return row ? mapQueueItem(row) : null;
    },

    enqueuePrompt(item, meta = {}) {
      insQueueItem.run(
        item.id,
        item.spaceKey,
        item.paneId,
        item.text,
        item.mode,
        item.createdAt,
        item.updatedAt,
        item.local ? 1 : 0,
        meta.remoteOrigin ? 1 : 0
      );
      ensureSidecarsTightened();
      return item;
    },

    setQueuedPromptDrainState(spaceKey, id, drainStatus, retryAfter) {
      const info = updQueueDrainState.run(drainStatus, Math.max(0, Math.floor(retryAfter)), spaceKey, id);
      if (Number(info.changes ?? 0) > 0) {
        ensureSidecarsTightened();
        return true;
      }
      return false;
    },

    updateQueuedPrompt(spaceKey, id, text, updatedAt) {
      const info = updQueueItem.run(text, updatedAt, spaceKey, id);
      if (Number(info.changes ?? 0) !== 1) return null;
      ensureSidecarsTightened();
      const row = selQueueOne.get(spaceKey, id) as Record<string, unknown> | undefined;
      return row ? mapQueueItem(row) : null;
    },

    deleteQueuedPrompt(spaceKey, id) {
      const info = delQueueItem.run(spaceKey, id);
      if (Number(info.changes ?? 0) > 0) {
        ensureSidecarsTightened();
        return true;
      }
      return false;
    },

    db,

    close() {
      db.close();
    },
  };
}

export const EventStoreLive = (dbPath: string) =>
  Layer.scoped(
    EventStore,
    Effect.acquireRelease(
      Effect.sync(() => createSqliteEventStore(dbPath)),
      (store) => Effect.sync(() => store.close())
    )
  );
