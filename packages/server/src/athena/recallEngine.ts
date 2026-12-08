import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { appendRecallMetric, isoUtc, safeParseJson } from "./briefStore.js";
import {
  ATHENA_PRIVACY_VERSION,
  buildFtsAndQuery,
  buildFtsOrFallbackQuery,
  extractQueryIdentifiers,
  extractQueryKeywords,
  foldAccents,
  formatSnippet,
  isAthenaPathDenied,
  stripQueryIdentifiers,
} from "./queryPlanner.js";

const COMPACT_HIT_LIMIT = 5;
const FULL_HIT_LIMIT = 10;

export interface RecallEngineParams {
  readonly q?: string;
  readonly entity?: string;
  readonly detail?: "compact" | "full";
  readonly includeHistory?: boolean;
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

function hasContextHeaderFtsColumn(conn: DatabaseSync): boolean {
  try {
    const cols = conn.prepare("PRAGMA table_info(chunks_fts)").all() as Array<{ name?: string }>;
    return cols.some((c) => c.name === "context_header");
  } catch {
    return false;
  }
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

export function runRecallQuery(
  conn: DatabaseSync,
  params: RecallEngineParams,
  opts: { readonly metricsPath: string; readonly clock: () => number }
): Record<string, unknown> {
  const t0 = performance.now();
  const q = (params.q ?? "").trim().slice(0, 500);
  const entity = params.entity?.trim().slice(0, 80) || undefined;
  const detail: "compact" | "full" = params.detail === "full" ? "full" : "compact";
  const includeHistory = params.includeHistory === true;
  const hitLimit = detail === "full" ? FULL_HIT_LIMIT : COMPACT_HIT_LIMIT;
  const snippetMax = detail === "full" ? 420 : 140;

  const ids = extractQueryIdentifiers(q);
  const keywords = extractQueryKeywords(q);
  const nonIdKeywords = ids.length > 0 ? extractQueryKeywords(stripQueryIdentifiers(q)) : keywords;
  const hits: Array<Record<string, unknown>> = [];
  const seenHandles = new Set<string>();
  const docHitCounts = new Map<string, number>();
  const maxHitsPerDoc = detail === "full" ? 2 : 1;
  const stagesUsed: string[] = [];

  const statusClause = includeHistory ? "" : "AND d.status NOT IN ('superseded', 'archived')";
  const entityFilterNorm = entity ? foldAccents(entity).toLowerCase() : null;

  const pushHit = (hit: {
    handle: string;
    rel_path: string;
    title: string;
    doc_type: string;
    date: string | null;
    status: string;
    superseded_by: string | null;
    match_kind: string;
    snippet: string;
  }) => {
    if (isAthenaPathDenied(hit.rel_path) || seenHandles.has(hit.handle)) return;
    const perDoc = docHitCounts.get(hit.rel_path) ?? 0;
    if (perDoc >= maxHitsPerDoc) return;
    seenHandles.add(hit.handle);
    docHitCounts.set(hit.rel_path, perDoc + 1);
    hits.push({
      handle: hit.handle,
      title: hit.title,
      doc_type: hit.doc_type,
      date: hit.date,
      status: hit.status,
      ...(hit.superseded_by ? { superseded_by: hit.superseded_by } : {}),
      match: hit.match_kind,
      snippet: formatSnippet(hit.snippet, snippetMax),
    });
  };

  let cards: Array<Record<string, unknown>> = [];
  let facts: Array<Record<string, unknown>> = [];
  let privacyCurrent = false;

  // Single read transaction ensures privacy_version parity across all recall queries atomically
  conn.exec("BEGIN");
  try {
    privacyCurrent = isPrivacyVersionCurrent(conn);
    if (privacyCurrent) {
      // Stage 1: Exact ID / money / area lookup
      if (ids.length > 0) {
        stagesUsed.push("exact_id");
        const ph = ids.map(() => "?").join(",");
        const entitySql = entityFilterNorm ? "AND lower(d.entity) = ?" : "";
        const sqlParams: Array<string | number> = [...ids];
        if (entityFilterNorm) sqlParams.push(entityFilterNorm);
        sqlParams.push(hitLimit * 2);

        const rows = conn
          .prepare(
            `SELECT i.norm_key, i.id_kind, i.line_num, i.snippet,
                    d.rel_path, d.title, d.doc_type, d.doc_date, d.status, d.superseded_by, d.authority_rank,
                    c.start_line, c.end_line
             FROM identifiers i
             JOIN documents d ON d.doc_id = i.doc_id
             LEFT JOIN chunks c ON c.chunk_id = i.chunk_id
             WHERE i.norm_key IN (${ph}) ${statusClause} ${entitySql}
             ORDER BY d.authority_rank DESC, COALESCE(d.doc_date, '') DESC, d.rel_path ASC, i.line_num ASC
             LIMIT ?`
          )
          .all(...sqlParams) as Array<{
          norm_key: string;
          id_kind: string;
          line_num: number;
          snippet: string;
          rel_path: string;
          title: string;
          doc_type: string;
          doc_date: string | null;
          status: string;
          superseded_by: string | null;
          start_line: number | null;
          end_line: number | null;
        }>;

        for (const r of rows) {
          if (hits.length >= hitLimit) break;
          pushHit({
            handle: `${r.rel_path}:L${r.start_line ?? r.line_num}-L${r.end_line ?? r.line_num}`,
            rel_path: r.rel_path,
            title: r.title,
            doc_type: r.doc_type,
            date: r.doc_date,
            status: r.status,
            superseded_by: r.superseded_by,
            match_kind: `id:${r.norm_key}`,
            snippet: r.snippet,
          });
        }
      }

      // Stage 2: Entity / alias card + bi-temporal facts (zero-overhead skip if facts table is empty)
      cards = findMatchingCards(conn, q, entity);
      if (cards.length > 0) stagesUsed.push("card");

      const factSubjects = Array.from(
        new Set<string>([...(entityFilterNorm ? [entityFilterNorm] : []), ...cards.map((c) => String(c.key))])
      );
      facts = queryMatchingFacts(conn, factSubjects, keywords, includeHistory, Boolean(entityFilterNorm));

      const bm25Expr = hasContextHeaderFtsColumn(conn)
        ? "bm25(chunks_fts, 4.0, 2.0, 1.5, 1.0)"
        : "bm25(chunks_fts, 4.0, 2.0, 1.0)";

      const runFtsStage = (stageName: string, ftsExpr: string) => {
        if (hits.length >= hitLimit) return;
        stagesUsed.push(stageName);
        const entitySql = entityFilterNorm ? "AND lower(d.entity) = ?" : "";
        const sqlParams: Array<string | number> = [ftsExpr];
        if (entityFilterNorm) sqlParams.push(entityFilterNorm);
        sqlParams.push(hitLimit * 3);

        try {
          const rows = conn
            .prepare(
              `SELECT c.start_line, c.end_line, c.heading_path, c.body,
                      d.rel_path, d.title, d.doc_type, d.doc_date, d.status, d.superseded_by, d.authority_rank,
                      ${bm25Expr} AS bm25_score
               FROM chunks_fts
               JOIN chunks c ON c.chunk_id = chunks_fts.rowid
               JOIN documents d ON d.doc_id = c.doc_id
               WHERE chunks_fts MATCH ? ${statusClause} ${entitySql}
               ORDER BY (bm25_score * (CASE WHEN d.authority_rank >= 100 THEN 1.5 WHEN d.authority_rank >= 75 THEN 1.2 ELSE 0.9 END)) ASC,
                        d.authority_rank DESC, COALESCE(d.doc_date, '') DESC, d.rel_path ASC, c.start_line ASC
               LIMIT ?`
            )
            .all(...sqlParams) as Array<{
            start_line: number;
            end_line: number;
            heading_path: string;
            body: string;
            rel_path: string;
            title: string;
            doc_type: string;
            doc_date: string | null;
            status: string;
            superseded_by: string | null;
          }>;

          for (const r of rows) {
            if (hits.length >= hitLimit) break;
            pushHit({
              handle: `${r.rel_path}:L${r.start_line}-L${r.end_line}`,
              rel_path: r.rel_path,
              title: r.title,
              doc_type: r.doc_type,
              date: r.doc_date,
              status: r.status,
              superseded_by: r.superseded_by,
              match_kind: stageName,
              snippet: r.body,
            });
          }
        } catch {
          // Malformed FTS syntax never crashes the route
        }
      };

      // Stage 3: Stripped EN/ES stop-words AND query (stop early when exact_id covers query)
      const ftsKeywords = hits.length > 0 && ids.length > 0 ? nonIdKeywords : keywords;
      if (hits.length < hitLimit && ftsKeywords.length > 0) {
        const andExpr = buildFtsAndQuery(ftsKeywords);
        if (andExpr) runFtsStage("fts_and", andExpr);
      }

      // Stage 4: Rarest 3 to 4 stripped keywords OR fallback ONLY when AND returned too few
      if (hits.length < Math.min(3, hitLimit) && ftsKeywords.length >= 2) {
        const orExpr = buildFtsOrFallbackQuery(ftsKeywords, 4);
        if (orExpr) runFtsStage("fts_or_fallback", orExpr);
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

  const durationMs = Number((performance.now() - t0).toFixed(3));
  appendRecallMetric(opts.metricsPath, {
    ts: isoUtc(opts.clock()),
    route: "recall",
    duration_ms: durationMs,
    stages: stagesUsed,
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
    stages: stagesUsed,
    cards,
    facts,
    hits,
    as_of: isoUtc(opts.clock()),
  };
}
