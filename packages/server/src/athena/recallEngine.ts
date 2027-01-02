import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { appendRecallMetric, isoUtc, safeParseJson } from "./briefStore.js";
import {
  ATHENA_PRIVACY_VERSION,
  buildAnyWordQuery,
  extractQueryIdentifiers,
  extractQueryKeywords,
  foldAccents,
  formatSnippet,
  isAthenaPathDenied,
  stripQueryIdentifiers,
} from "./queryPlanner.js";

const COMPACT_HIT_LIMIT = 5;
const FULL_HIT_LIMIT = 10;

/** Passages ranked per search. Deep enough to fill the hit list after one-hit-per-note and lane filtering. */
const RANKED_PASSAGES = 300;

/** Every note sits in one lane. Only "notes" is searched by default; each hit names its lane. */
export const ATHENA_LANES = ["notes", "logs", "oracles", "history"] as const;
export type AthenaLane = (typeof ATHENA_LANES)[number];

export interface RecallEngineParams {
  readonly q?: string;
  readonly entity?: string;
  readonly detail?: "compact" | "full";
  /** Adds the history lane (superseded and archived notes) to whichever lanes are searched. */
  readonly includeHistory?: boolean;
  readonly lanes?: ReadonlyArray<AthenaLane>;
}

/** Parse a lane list such as "logs,oracles", "transcripts" or "all". Returns null when a name is unknown. */
export function parseLanes(raw: string | undefined): ReadonlyArray<AthenaLane> | null {
  const names = (raw ?? "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) return ["notes"];
  const out = new Set<AthenaLane>();
  for (const name of names) {
    if (name === "all") {
      for (const lane of ATHENA_LANES) out.add(lane);
      continue;
    }
    const lane = name === "transcripts" ? "logs" : name;
    if (!(ATHENA_LANES as ReadonlyArray<string>).includes(lane)) return null;
    out.add(lane as AthenaLane);
  }
  return [...out];
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

export function isPrivacyVersionCurrent(conn: DatabaseSync): boolean {
  const pvRow = conn.prepare("SELECT value FROM meta WHERE key = 'privacy_version'").get() as
    | { value: string }
    | undefined;
  return pvRow?.value === ATHENA_PRIVACY_VERSION;
}

export function queryMatchingFacts(
  conn: DatabaseSync,
  subjects: ReadonlyArray<string>,
  keywords: ReadonlyArray<string>,
  includeHistory: boolean,
  strictEntityScope: boolean
): Array<Record<string, unknown>> {
  // Zero-overhead fast-path when facts table is empty (BURNDOWN discipline: skip JOIN/LIKE/supersedes)
  if (!conn.prepare("SELECT 1 FROM facts LIMIT 1").get()) {
    return [];
  }

  const statusClause = includeHistory
    ? ""
    : "AND f.status IN ('current', 'conflict') AND d.status NOT IN ('superseded', 'archived')";
  const candidates: Array<{
    fact_id: number;
    subject: string;
    attribute: string;
    value: string;
    unit: string;
    valid_from: string;
    valid_until: string | null;
    superseded_by: number | null;
    authority_rank: number;
    source_path: string;
    source_line: number;
    status: string;
  }> = [];

  const seenIds = new Set<number>();
  const addRows = (rows: typeof candidates) => {
    for (const r of rows) {
      if (seenIds.has(r.fact_id) || isAthenaPathDenied(r.source_path)) continue;
      seenIds.add(r.fact_id);
      candidates.push(r);
    }
  };

  if (subjects.length > 0) {
    const ph = subjects.map(() => "?").join(",");
    const rows = conn
      .prepare(
        `SELECT f.fact_id, f.subject, f.attribute, f.value, f.unit, f.valid_from,
                f.valid_until, f.superseded_by, f.authority_rank, f.source_path, f.source_line, f.status
         FROM facts f
         JOIN documents d ON d.doc_id = f.source_doc_id
         WHERE lower(f.subject) IN (${ph}) ${statusClause}
         ORDER BY f.authority_rank DESC, f.valid_from DESC, f.fact_id ASC
         LIMIT 10`
      )
      .all(...subjects) as typeof candidates;
    addRows(rows);
  }

  if (candidates.length < 6 && keywords.length > 0 && (!strictEntityScope || subjects.length > 0)) {
    const kwLikes = keywords.slice(0, 4);
    const conds = kwLikes
      .map(() => "(lower(f.subject) LIKE ? ESCAPE '\\' OR lower(f.attribute) LIKE ? ESCAPE '\\')")
      .join(" OR ");
    const params: string[] = [];
    for (const k of kwLikes) {
      const esc = escapeLikePattern(k);
      params.push(`%${esc}%`, `%${esc}%`);
    }
    let scopeClause = "";
    if (strictEntityScope && subjects.length > 0) {
      scopeClause = `AND lower(f.subject) IN (${subjects.map(() => "?").join(",")})`;
      params.push(...subjects);
    }
    const rows = conn
      .prepare(
        `SELECT f.fact_id, f.subject, f.attribute, f.value, f.unit, f.valid_from,
                f.valid_until, f.superseded_by, f.authority_rank, f.source_path, f.source_line, f.status
         FROM facts f
         JOIN documents d ON d.doc_id = f.source_doc_id
         WHERE (${conds}) ${scopeClause} ${statusClause}
         ORDER BY f.authority_rank DESC, f.valid_from DESC, f.fact_id ASC
         LIMIT 10`
      )
      .all(...params) as typeof candidates;
    addRows(rows);
  }

  const prevStmt = conn.prepare(
    `SELECT value, unit, valid_from, source_path, source_line
     FROM facts
     WHERE superseded_by = ?
     ORDER BY valid_from DESC, fact_id DESC
     LIMIT 1`
  );

  return candidates.slice(0, 6).map((f) => {
    const prev = prevStmt.get(f.fact_id) as
      | { value: string; unit: string; valid_from: string; source_path: string; source_line: number }
      | undefined;
    const valText = f.unit ? `${f.value} ${f.unit}` : f.value;
    let supersedes: string | null = null;
    if (prev && !isAthenaPathDenied(prev.source_path)) {
      const prevVal = prev.unit ? `${prev.value} ${prev.unit}` : prev.value;
      supersedes = `Replaced ${prevVal}${prev.valid_from ? ` (${prev.valid_from})` : ""}`;
    }
    return {
      subject: f.subject,
      attribute: f.attribute,
      value: valText,
      valid_from: f.valid_from || null,
      status: f.status,
      conflict: f.status === "conflict",
      supersedes,
      handle: `${f.source_path}:L${f.source_line}`,
    };
  });
}

export function findMatchingCards(
  conn: DatabaseSync,
  q: string,
  entityParam: string | undefined
): Array<Record<string, unknown>> {
  if (!isPrivacyVersionCurrent(conn)) {
    return [];
  }
  const allCards = conn
    .prepare(
      `SELECT card_key, display_name, kind, aliases_json, entity, summary, facts_json, top_docs_json
       FROM cards
       ORDER BY card_key ASC`
    )
    .all() as Array<{
    card_key: string;
    display_name: string;
    kind: string;
    aliases_json: string;
    entity: string;
    summary: string;
    facts_json: string;
    top_docs_json: string;
  }>;

  const normEntity = entityParam ? foldAccents(entityParam).trim().toLowerCase() : "";
  const normQ = foldAccents(q).trim().toLowerCase();
  const qTokens = new Set(extractQueryKeywords(q));

  const matched: Array<{ score: number; card: (typeof allCards)[number] }> = [];
  for (const c of allCards) {
    const aliases = safeParseJson<string[]>(c.aliases_json, []).map((a) => foldAccents(a).toLowerCase());
    const matchesEntity =
      Boolean(normEntity) &&
      (c.card_key === normEntity || (c.kind !== "person" && c.entity === normEntity) || aliases.includes(normEntity));
    // When explicit --entity scope is set, never match cards belonging to a different entity
    if (normEntity && !matchesEntity) continue;
    let score = matchesEntity ? 100 : 0;
    if (normQ) {
      if (c.card_key === normQ || aliases.includes(normQ)) {
        score += 90;
      } else {
        for (const a of aliases) {
          if (a.includes(" ") && normQ.includes(a)) {
            score += 70;
            break;
          }
          if (!a.includes(" ") && qTokens.has(a)) {
            score += 50;
            break;
          }
        }
      }
    }
    if (score > 0) matched.push({ score, card: c });
  }

  const handlePath = (h: unknown): string =>
    typeof h === "string" ? h.replace(/:L\d+(?:-L?\d+)?$/i, "") : "";

  matched.sort((a, b) => b.score - a.score || a.card.card_key.localeCompare(b.card.card_key));
  return matched.slice(0, 2).map(({ card }) => ({
    key: card.card_key,
    name: card.display_name,
    kind: card.kind,
    summary: card.summary,
    facts: safeParseJson<Array<Record<string, unknown>>>(card.facts_json, [])
      .filter((f) => !isAthenaPathDenied(handlePath(f.handle)))
      .slice(0, 5),
    top_docs: safeParseJson<Array<Record<string, unknown>>>(card.top_docs_json, [])
      .filter((d) => !isAthenaPathDenied(handlePath(d.handle)))
      .slice(0, 3),
  }));
}

interface RankedRow {
  readonly start_line: number;
  readonly end_line: number;
  readonly body: string;
  readonly rel_path: string;
  readonly title: string;
  readonly doc_type: string;
  readonly doc_date: string | null;
  readonly status: string;
  readonly lane: string;
  readonly superseded_by: string | null;
}

const HIT_COLUMNS = "d.rel_path, d.title, d.doc_type, d.doc_date, d.status, d.lane, d.superseded_by";

/** Collects hits from the searched lanes and counts the notes it passed over in the other lanes. */
function makeHitCollector(lanes: ReadonlySet<string>, hitLimit: number, maxPerDoc: number, snippetMax: number) {
  const hits: Array<Record<string, unknown>> = [];
  const seenHandles = new Set<string>();
  const perDoc = new Map<string, number>();
  const hiddenDocs = new Map<string, string>();

  return {
    hits,
    /** Returns false once the limit given is reached. */
    add(row: RankedRow, match: string, limit = hitLimit): boolean {
      if (hits.length >= Math.min(limit, hitLimit)) return false;
      if (isAthenaPathDenied(row.rel_path)) return true;
      if (!lanes.has(row.lane)) {
        hiddenDocs.set(row.rel_path, row.lane);
        return true;
      }
      const handle = `${row.rel_path}:L${row.start_line}-L${row.end_line}`;
      const count = perDoc.get(row.rel_path) ?? 0;
      if (seenHandles.has(handle) || count >= maxPerDoc) return true;
      seenHandles.add(handle);
      perDoc.set(row.rel_path, count + 1);
      hits.push({
        handle,
        title: row.title,
        lane: row.lane,
        doc_type: row.doc_type,
        date: row.doc_date,
        status: row.status,
        ...(row.superseded_by ? { superseded_by: row.superseded_by } : {}),
        match,
        snippet: formatSnippet(row.body, snippetMax),
      });
      return true;
    },
    hidden(): Record<string, unknown> | null {
      if (hiddenDocs.size === 0) return null;
      const byLane: Record<string, number> = {};
      for (const lane of hiddenDocs.values()) byLane[lane] = (byLane[lane] ?? 0) + 1;
      return { count: hiddenDocs.size, by_lane: byLane, show_with: `--lane ${Object.keys(byLane).sort().join(",")}` };
    },
  };
}

export function runRecallQuery(
  conn: DatabaseSync,
  params: RecallEngineParams,
  opts: { readonly metricsPath: string; readonly clock: () => number }
): Record<string, unknown> {
  const t0 = performance.now();
  const q = (params.q ?? "").trim().slice(0, 500);
  const entity = params.entity?.trim().slice(0, 80) || undefined;
  const detail: "compact" | "full" = params.detail === "full" ? "full" : "compact";
  const lanes = new Set<string>(params.lanes && params.lanes.length > 0 ? params.lanes : ["notes"]);
  if (params.includeHistory === true) lanes.add("history");
  const includeHistory = lanes.has("history");
  const hitLimit = detail === "full" ? FULL_HIT_LIMIT : COMPACT_HIT_LIMIT;

  const ids = extractQueryIdentifiers(q);
  const keywords = extractQueryKeywords(q);
  const nonIdKeywords = ids.length > 0 ? extractQueryKeywords(stripQueryIdentifiers(q)) : keywords;
  const collector = makeHitCollector(lanes, hitLimit, detail === "full" ? 2 : 1, detail === "full" ? 420 : 140);
  const { hits } = collector;
  const stagesUsed: string[] = [];
  const entityFilterNorm = entity ? foldAccents(entity).toLowerCase() : null;
  const entitySql = entityFilterNorm ? "AND lower(d.entity) = ?" : "";
  const entityParams = entityFilterNorm ? [entityFilterNorm] : [];

  let cards: Array<Record<string, unknown>> = [];
  let facts: Array<Record<string, unknown>> = [];
  let privacyCurrent = false;

  // Single read transaction ensures privacy_version parity across all recall queries atomically
  conn.exec("BEGIN");
  try {
    privacyCurrent = isPrivacyVersionCurrent(conn);
    if (privacyCurrent) {
      // Stage 1: exact ID / money / area lookup. With other words in the query, leave room for ranked matches.
      if (ids.length > 0) {
        stagesUsed.push("exact_id");
        const idLimit = nonIdKeywords.length > 0 ? Math.ceil(hitLimit / 2) : hitLimit;
        const rows = conn
          .prepare(
            `SELECT i.norm_key, COALESCE(c.start_line, i.line_num) AS start_line,
                    COALESCE(c.end_line, i.line_num) AS end_line, i.snippet AS body, ${HIT_COLUMNS}
             FROM identifiers i
             JOIN documents d ON d.doc_id = i.doc_id
             LEFT JOIN chunks c ON c.chunk_id = i.chunk_id
             WHERE i.norm_key IN (${ids.map(() => "?").join(",")}) ${entitySql}
             ORDER BY d.authority_rank DESC, COALESCE(d.doc_date, '') DESC, d.rel_path ASC, i.line_num ASC
             LIMIT ?`
          )
          .all(...ids, ...entityParams, RANKED_PASSAGES) as unknown as Array<RankedRow & { norm_key: string }>;
        for (const r of rows) {
          if (!collector.add(r, `id:${r.norm_key}`, idLimit)) break;
        }
      }

      // Stage 2: Entity / alias card + bi-temporal facts (zero-overhead skip if facts table is empty)
      cards = findMatchingCards(conn, q, entity);
      if (cards.length > 0) stagesUsed.push("card");

      const factSubjects = Array.from(
        new Set<string>([...(entityFilterNorm ? [entityFilterNorm] : []), ...cards.map((c) => String(c.key))])
      );
      facts = queryMatchingFacts(conn, factSubjects, keywords, includeHistory, Boolean(entityFilterNorm));

      // Stage 3: plain any-word keyword ranking over every lane, so the collector can count what it hides
      const anyWord = buildAnyWordQuery(hits.length > 0 && ids.length > 0 ? nonIdKeywords : keywords);
      if (anyWord && hits.length < hitLimit) {
        stagesUsed.push("any_word");
        const ranked = (laneSql: string, laneParams: ReadonlyArray<string>): ReadonlyArray<RankedRow> =>
          conn
            .prepare(
              `SELECT c.start_line, c.end_line, c.body, ${HIT_COLUMNS}
               FROM chunks_fts
               JOIN chunks c ON c.chunk_id = chunks_fts.rowid
               JOIN documents d ON d.doc_id = c.doc_id
               WHERE chunks_fts MATCH ? ${entitySql} ${laneSql}
               ORDER BY bm25(chunks_fts, 4.0, 2.0, 1.5, 1.0) ASC, d.rel_path ASC, c.start_line ASC
               LIMIT ${RANKED_PASSAGES}`
            )
            .all(anyWord, ...entityParams, ...laneParams) as unknown as ReadonlyArray<RankedRow>;

        for (const r of ranked("", [])) {
          if (!collector.add(r, "any_word")) break;
        }
        // Another lane can fill the whole ranked window; then rank the searched lanes on their own
        if (hits.length < hitLimit) {
          for (const r of ranked(`AND d.lane IN (${[...lanes].map(() => "?").join(",")})`, [...lanes])) {
            if (!collector.add(r, "any_word")) break;
          }
        }
      }
    } else {
      stagesUsed.push("privacy_upgrade_pending");
    }
    conn.exec("COMMIT");
  } catch (err) {
    try {
      conn.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  const hidden = collector.hidden();
  const durationMs = Number((performance.now() - t0).toFixed(3));
  appendRecallMetric(opts.metricsPath, {
    ts: isoUtc(opts.clock()),
    route: "recall",
    duration_ms: durationMs,
    stages: stagesUsed,
    lanes: [...lanes],
    hit_count: hits.length,
    card_count: cards.length,
    fact_count: facts.length,
    zero_hit: hits.length + cards.length + facts.length === 0,
    query_len: q.length,
    keyword_count: keywords.length,
    has_entity: Boolean(entity),
    detail,
  });

  return {
    ok: true,
    ...(privacyCurrent ? {} : { rebuild_required: true }),
    detail,
    lanes: [...lanes],
    stages: stagesUsed,
    cards,
    facts,
    hits,
    ...(hidden ? { hidden } : {}),
    as_of: isoUtc(opts.clock()),
  };
}
