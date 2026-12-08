import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BRAIN_MARKER = "/.gemini/antigravity-cli/brain/";
const SENDER_RE = /\bsender=([A-Za-z0-9][A-Za-z0-9._-]{0,127})\b/;
const MAX_VERDICT_CACHE = 512;
const MAX_PANE_MEMORY = 256;
const MAX_SUBAGENT_SCAN = 32;
const FIRST_LINE_BYTES = 4096;

export interface AgyPaneSessionRecord {
  readonly sessionId: string;
  readonly transcriptPath: string | null;
  readonly cwd: string | null;
}

export interface ResolvedAgySession extends AgyPaneSessionRecord {
  readonly blockedSubagentId: string | null;
}

interface FirstLineInspection {
  readonly hasLine: boolean;
  readonly isSubagent: boolean;
  readonly senderId: string | null;
}

export function resolveAgyBrainRoot(homeDir: string, transcriptPath?: string | null): string {
  if (transcriptPath) {
    const normalized = transcriptPath.replace(/\\/g, "/");
    const idx = normalized.indexOf(BRAIN_MARKER);
    if (idx !== -1) {
      return normalized.slice(0, idx + BRAIN_MARKER.length - 1);
    }
  }
  return path.join(homeDir, ".gemini", "antigravity-cli", "brain");
}

export function isSubagentChildOf(brainRoot: string, parentSid: string, childSid: string): boolean {
  if (!SESSION_ID_RE.test(parentSid) || !SESSION_ID_RE.test(childSid) || parentSid === childSid) {
    return false;
  }
  const subDir = path.join(brainRoot, parentSid, ".system_generated", "subagents");
  if (fs.existsSync(path.join(subDir, `${childSid}.json`))) {
    return true;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(subDir).slice(0, MAX_SUBAGENT_SCAN);
  } catch {
    return false;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const mid = name.slice(0, -5);
    if (
      SESSION_ID_RE.test(mid) &&
      mid !== childSid &&
      fs.existsSync(path.join(brainRoot, mid, ".system_generated", "subagents", `${childSid}.json`))
    ) {
      return true;
    }
  }
  return false;
}

function readFirstLineSafe(filePath: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    const toRead = Math.min(FIRST_LINE_BYTES, st.size);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
    if (bytesRead <= 0) return null;
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    const nl = chunk.indexOf("\n");
    return (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function inspectAgyFirstLine(
  brainRoot: string,
  sessionId: string,
  transcriptPath?: string | null
): FirstLineInspection {
  const candidates: string[] = [];
  if (transcriptPath && path.isAbsolute(transcriptPath)) {
    candidates.push(transcriptPath);
  }
  const logsDir = path.join(brainRoot, sessionId, ".system_generated", "logs");
  for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
    const p = path.join(logsDir, name);
    if (!candidates.includes(p)) candidates.push(p);
  }

  for (const candidate of candidates) {
    const first = readFirstLineSafe(candidate);
    if (!first) continue;
    try {
      const rec = JSON.parse(first) as Record<string, unknown>;
      if (rec && typeof rec === "object" && !Array.isArray(rec)) {
        const content = typeof rec.content === "string" ? rec.content : "";
        const isSubagent =
          rec.type === "SYSTEM_MESSAGE" &&
          rec.source === "SYSTEM" &&
          content.includes("[Message] ") &&
          content.includes("sender=");
        const senderMatch = isSubagent ? SENDER_RE.exec(content) : null;
        return {
          hasLine: true,
          isSubagent,
          senderId: senderMatch?.[1] ?? null,
        };
      }
      return { hasLine: true, isSubagent: false, senderId: null };
    } catch {
      // Truncated oversized first line fallback
      const isSubagent =
        first.includes('"type":"SYSTEM_MESSAGE"') &&
        first.includes('"source":"SYSTEM"') &&
        first.includes("[Message] ") &&
        first.includes("sender=");
      const senderMatch = isSubagent ? SENDER_RE.exec(first) : null;
      return {
        hasLine: true,
        isSubagent,
        senderId: senderMatch?.[1] ?? null,
      };
    }
  }

  return { hasLine: false, isSubagent: false, senderId: null };
}

function findRootTranscriptPath(brainRoot: string, sessionId: string): string | null {
  const logsDir = path.join(brainRoot, sessionId, ".system_generated", "logs");
  for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const candidate = path.join(logsDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface AgySubagentGuardApi {
  readonly resolveEffectiveSession: (opts: {
    readonly paneId: string;
    readonly candidateSessionId: string | null;
    readonly transcriptPath: string | null;
    readonly cwd: string | null;
    readonly knownRootSessionIds?: ReadonlySet<string>;
  }) => ResolvedAgySession | null;
  readonly getKnownRootSessionIds: () => ReadonlySet<string>;
}

/**
 * Defense-in-depth Antigravity subagent guard for Desk v2.
 * Prevents background subagents (which inherit HERDR_PANE_ID) from hijacking a pane's
 * tailed root conversation, and recovers the parent root session if Desk starts while
 * ~/.desk/agy-sessions/<pane>.json already points at a subagent.
 */
interface RememberedRootRecord extends AgyPaneSessionRecord {
  readonly verified: boolean;
}

export function createAgySubagentGuard(opts: { readonly homeDir?: string } = {}): AgySubagentGuardApi {
  const homeDir = opts.homeDir ?? os.homedir();
  const lastRootByPane = new Map<string, RememberedRootRecord>();
  const verdictCache = new Map<string, { isSubagent: boolean; senderId: string | null }>();

  const cacheVerdict = (sid: string, verdict: { isSubagent: boolean; senderId: string | null }) => {
    if (verdictCache.size >= MAX_VERDICT_CACHE && !verdictCache.has(sid)) {
      const oldest = verdictCache.keys().next().value;
      if (oldest !== undefined) verdictCache.delete(oldest);
    }
    verdictCache.set(sid, verdict);
  };

  const rememberRoot = (paneId: string, record: RememberedRootRecord) => {
    if (lastRootByPane.size >= MAX_PANE_MEMORY && !lastRootByPane.has(paneId)) {
      const oldest = lastRootByPane.keys().next().value;
      if (oldest !== undefined) lastRootByPane.delete(oldest);
    }
    lastRootByPane.set(paneId, record);
  };

  const classifySubagent = (
    brainRoot: string,
    candidateSid: string,
    transcriptPath: string | null,
    parentRootsToCheck: ReadonlySet<string>
  ): { readonly isSubagent: boolean; readonly senderId: string | null; readonly verified: boolean } => {
    const cached = verdictCache.get(candidateSid);
    if (cached?.isSubagent) {
      return { ...cached, verified: true };
    }

    for (const rootSid of parentRootsToCheck) {
      if (rootSid !== candidateSid && isSubagentChildOf(brainRoot, rootSid, candidateSid)) {
        const lineInfo = inspectAgyFirstLine(brainRoot, candidateSid, transcriptPath);
        const verdict = { isSubagent: true, senderId: lineInfo.senderId ?? rootSid };
        cacheVerdict(candidateSid, verdict);
        return { ...verdict, verified: true };
      }
    }

    if (cached) {
      return { ...cached, verified: true };
    }

    const lineInfo = inspectAgyFirstLine(brainRoot, candidateSid, transcriptPath);
    if (lineInfo.hasLine) {
      const verdict = { isSubagent: lineInfo.isSubagent, senderId: lineInfo.senderId };
      cacheVerdict(candidateSid, verdict);
      return { ...verdict, verified: true };
    }

    return { isSubagent: false, senderId: null, verified: false };
  };

  const recoverRootAncestor = (
    brainRoot: string,
    subagentSid: string,
    initialSenderId: string | null,
    cwd: string | null
  ): AgyPaneSessionRecord | null => {
    let childSid = subagentSid;
    let parentSid = initialSenderId;
    const visited = new Set<string>([subagentSid]);

    for (let depth = 0; depth < 3 && parentSid; depth++) {
      if (!SESSION_ID_RE.test(parentSid) || visited.has(parentSid)) break;
      visited.add(parentSid);
      if (!isSubagentChildOf(brainRoot, parentSid, childSid)) break;
      const parentLine = inspectAgyFirstLine(brainRoot, parentSid, null);
      if (parentLine.isSubagent) {
        childSid = parentSid;
        parentSid = parentLine.senderId;
        continue;
      }
      const parentTranscript = findRootTranscriptPath(brainRoot, parentSid);
      if (parentTranscript) {
        return {
          sessionId: parentSid,
          transcriptPath: parentTranscript,
          cwd,
        };
      }
      break;
    }
    return null;
  };

  return {
    getKnownRootSessionIds() {
      const roots = new Set<string>();
      for (const rec of lastRootByPane.values()) {
        roots.add(rec.sessionId);
      }
      return roots;
    },

    resolveEffectiveSession({ paneId, candidateSessionId, transcriptPath, cwd, knownRootSessionIds }) {
      const prevRoot = lastRootByPane.get(paneId) ?? null;
      if (!candidateSessionId || !SESSION_ID_RE.test(candidateSessionId)) {
        return prevRoot ? { sessionId: prevRoot.sessionId, transcriptPath: prevRoot.transcriptPath, cwd: prevRoot.cwd, blockedSubagentId: null } : null;
      }

      // Only short-circuit when the remembered root session was definitively verified
      if (prevRoot && prevRoot.verified && prevRoot.sessionId === candidateSessionId) {
        const updated: RememberedRootRecord = {
          sessionId: candidateSessionId,
          transcriptPath: transcriptPath ?? prevRoot.transcriptPath,
          cwd: cwd ?? prevRoot.cwd,
          verified: true,
        };
        rememberRoot(paneId, updated);
        return {
          sessionId: updated.sessionId,
          transcriptPath: updated.transcriptPath,
          cwd: updated.cwd,
          blockedSubagentId: null,
        };
      }

      const brainRoot = resolveAgyBrainRoot(homeDir, transcriptPath ?? prevRoot?.transcriptPath);
      const parentsToCheck = new Set<string>();
      if (prevRoot && prevRoot.verified) parentsToCheck.add(prevRoot.sessionId);
      for (const rec of lastRootByPane.values()) {
        if (rec.verified) parentsToCheck.add(rec.sessionId);
      }
      if (knownRootSessionIds) {
        for (const sid of knownRootSessionIds) {
          if (SESSION_ID_RE.test(sid)) parentsToCheck.add(sid);
        }
      }

      const check = classifySubagent(brainRoot, candidateSessionId, transcriptPath, parentsToCheck);
      if (check.isSubagent) {
        if (prevRoot && prevRoot.verified && prevRoot.sessionId !== candidateSessionId) {
          return {
            sessionId: prevRoot.sessionId,
            transcriptPath: prevRoot.transcriptPath,
            cwd: prevRoot.cwd,
            blockedSubagentId: candidateSessionId,
          };
        }
        // Clear any unverified provisional record that turned out to be a subagent
        if (prevRoot && !prevRoot.verified && prevRoot.sessionId === candidateSessionId) {
          lastRootByPane.delete(paneId);
        }
        const recovered = recoverRootAncestor(brainRoot, candidateSessionId, check.senderId, cwd);
        if (recovered) {
          rememberRoot(paneId, { ...recovered, verified: true });
          return { ...recovered, blockedSubagentId: candidateSessionId };
        }
        return null;
      }

      // If candidate has no transcript line yet and we already hold a verified root, keep tailing
      // the verified root until the new candidate writes its first line and can be classified.
      if (!check.verified && prevRoot && prevRoot.verified && prevRoot.sessionId !== candidateSessionId) {
        return {
          sessionId: prevRoot.sessionId,
          transcriptPath: prevRoot.transcriptPath,
          cwd: prevRoot.cwd,
          blockedSubagentId: null,
        };
      }

      const rootRecord: RememberedRootRecord = {
        sessionId: candidateSessionId,
        transcriptPath,
        cwd,
        verified: check.verified,
      };
      rememberRoot(paneId, rootRecord);
      return {
        sessionId: rootRecord.sessionId,
        transcriptPath: rootRecord.transcriptPath,
        cwd: rootRecord.cwd,
        blockedSubagentId: null,
      };
    },
  };
}
