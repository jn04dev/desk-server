/*
 * Direct, read-only search of the ATHENA index file. Same lanes, stop-words and plain any-word BM25 ranking as
 * packages/server/src/athena/recallEngine.ts; no cards, facts or exact-ID stage. It refuses an index built under
 * other privacy rules, and checks the privacy denylist again on every row it prints.
 */
#include "athena_direct.h"
#include "athena_text.h"

#include <ctype.h>
#include <limits.h>
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

#define PRIVACY_VERSION "athena-privacy-v1.8"
#define RANKED_PASSAGES 300
#define MAX_HANDLE_BYTES 2048
#define MAX_OPEN_LINES 60
#define EXIT_UNAVAILABLE 3

static void json_str(const char *s, size_t max_chars, bool flatten) {
    size_t chars = 0;
    bool space = false;
    putchar('"');
    for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p; p++) {
        if (flatten && isspace(*p)) {
            space = true;
            continue;
        }
        if ((*p & 0xC0) != 0x80) { /* not a UTF-8 continuation byte: a new character starts here */
            if (max_chars && chars >= max_chars) {
                fputs("...", stdout);
                break;
            }
            if (space && chars > 0) putchar(' ');
            space = false;
            chars++;
        }
        if (*p == '"' || *p == '\\') printf("\\%c", *p);
        else if (*p == '\n') fputs("\\n", stdout);
        else if (*p < 0x20) printf("\\u%04x", *p);
        else putchar(*p);
    }
    putchar('"');
}

static int fail(const char *why) {
    fputs("{\"ok\":false,\"source\":\"index-file\",\"error\":", stdout);
    json_str(why, 0, false);
    fputs("}\n", stdout);
    return EXIT_UNAVAILABLE;
}

static sqlite3 *open_index(const char **why) {
    const char *custom = getenv("ATHENA_DB");
    const char *home = getenv("HOME");
    char path[1024], uri[3200], wal[1040];
    if (custom && *custom) snprintf(path, sizeof(path), "%s", custom);
    else snprintf(path, sizeof(path), "%s/.athena/index.db", home ? home : "");
    snprintf(wal, sizeof(wal), "%s-wal", path);

    size_t n = (size_t)snprintf(uri, sizeof(uri), "file:");
    for (const char *p = path; *p && n + 4 < sizeof(uri) - 32; p++) {
        if (strchr("%?# ", *p)) n += (size_t)snprintf(uri + n, 4, "%%%02X", (unsigned char)*p);
        else uri[n++] = *p;
    }
    /* A sandbox may forbid the shared-memory file a live log needs. With no log, the file alone is complete. */
    for (int attempt = 0; attempt < 2; attempt++) {
        if (attempt == 1 && access(wal, F_OK) == 0) break;
        snprintf(uri + n, sizeof(uri) - n, "%s", attempt == 0 ? "?mode=ro" : "?mode=ro&immutable=1");
        sqlite3 *db = NULL;
        sqlite3_stmt *st = NULL;
        if (sqlite3_open_v2(uri, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL) == SQLITE_OK) {
            sqlite3_busy_timeout(db, 2000);
            if (sqlite3_prepare_v2(db, "SELECT value FROM meta WHERE key = 'privacy_version'", -1, &st, NULL) ==
                SQLITE_OK) {
                int rc = sqlite3_step(st);
                const char *version = rc == SQLITE_ROW ? (const char *)sqlite3_column_text(st, 0) : NULL;
                bool current = version && strcmp(version, PRIVACY_VERSION) == 0;
                sqlite3_finalize(st);
                if (current) return db;
                if (rc == SQLITE_ROW || rc == SQLITE_DONE) {
                    sqlite3_close(db);
                    *why = "the index was built under other privacy rules and needs a rebuild";
                    return NULL;
                }
            }
        }
        sqlite3_close(db);
    }
    *why = "the index file cannot be read; search the vault with: nohydrate grep -ril <word> <folder>";
    return NULL;
}

static void print_meta(sqlite3 *db, const char *key, const char *label) {
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db, "SELECT value FROM meta WHERE key = ?", -1, &st, NULL) == SQLITE_OK) {
        sqlite3_bind_text(st, 1, key, -1, SQLITE_STATIC);
        if (sqlite3_step(st) == SQLITE_ROW) {
            printf(",\"%s\":", label);
            json_str((const char *)sqlite3_column_text(st, 0), 0, false);
        }
    }
    sqlite3_finalize(st);
}

/* lanes is a comma list; empty means notes. Returns a bit per lane, or 0 for an unknown name. */
static const char *const LANES[] = {"notes", "logs", "oracles", "history"};
static unsigned parse_lanes(const char *lanes, bool include_history) {
    unsigned mask = 0;
    char buf[128];
    snprintf(buf, sizeof(buf), "%s", lanes && *lanes ? lanes : "notes");
    char *save = NULL;
    for (char *t = strtok_r(buf, ", ", &save); t; t = strtok_r(NULL, ", ", &save)) {
        unsigned bit = 0;
        if (strcasecmp(t, "all") == 0) bit = 15;
        if (strcasecmp(t, "transcripts") == 0) bit = 2;
        for (int i = 0; i < 4; i++) {
            if (strcasecmp(t, LANES[i]) == 0) bit = 1u << i;
        }
        if (!bit) return 0;
        mask |= bit;
    }
    if (!mask) mask = 1; /* only spaces or commas */
    return include_history ? mask | 8 : mask;
}

int athena_direct_recall(const char *query, const char *entity, const char *lanes, bool include_history, bool full) {
    const char *why = NULL;
    char match[ANY_WORD_CAP];
    unsigned mask = parse_lanes(lanes, include_history);
    if (!mask) return fail("unknown lane: use notes, logs, oracles, history or all");
    if (!athena_any_word(query, match)) return fail("the query has no searchable words");
    sqlite3 *db = open_index(&why);
    if (!db) return fail(why);

    const int limit = full ? 10 : 5;
    const int per_note = full ? 2 : 1;
    struct { sqlite3_int64 doc, chunk; } seen[2 * RANKED_PASSAGES]; /* every passage either pass can return */
    int hits = 0, hidden[4] = {0, 0, 0, 0}, nseen = 0;
    printf("{\"ok\":true,\"source\":\"index-file\",\"note\":\"Desk Server was not reachable, so this read the index"
           " file: no cards, facts or exact-ID stage\",\"stages\":[\"any_word\"],\"hits\":[");
    /* Pass 0 ranks every lane and counts what the chosen lanes hide; pass 1 fills up from the chosen lanes alone. */
    for (int pass = 0; pass < 2 && hits < limit; pass++) {
        char sql[1024];
        sqlite3_stmt *st = NULL;
        snprintf(sql, sizeof(sql),
                 "SELECT d.rel_path, c.start_line, c.end_line, d.title, d.lane, d.doc_type, d.doc_date, d.status,"
                 " d.superseded_by, c.body, d.doc_id, c.chunk_id FROM chunks_fts JOIN chunks c ON c.chunk_id = chunks_fts.rowid"
                 " JOIN documents d ON d.doc_id = c.doc_id WHERE chunks_fts MATCH ?1"
                 " AND (?2 IS NULL OR lower(d.entity) = lower(?2))%s%s%s%s%s"
                 " ORDER BY bm25(chunks_fts, 4.0, 2.0, 1.5, 1.0), d.rel_path, c.start_line LIMIT %d",
                 pass ? " AND d.lane IN (''" : "", pass && (mask & 1) ? ",'notes'" : "",
                 pass && (mask & 2) ? ",'logs'" : "", pass && (mask & 4) ? ",'oracles'" : "",
                 pass ? ((mask & 8) ? ",'history')" : ")") : "", RANKED_PASSAGES);
        if (sqlite3_prepare_v2(db, sql, -1, &st, NULL) != SQLITE_OK) break;
        sqlite3_bind_text(st, 1, match, -1, SQLITE_STATIC);
        if (entity && *entity) sqlite3_bind_text(st, 2, entity, -1, SQLITE_STATIC);
        while (hits < limit && sqlite3_step(st) == SQLITE_ROW) {
            const char *path = (const char *)sqlite3_column_text(st, 0);
            const char *lane = (const char *)sqlite3_column_text(st, 4);
            int li = 0;
            bool dup = false;
            sqlite3_int64 doc = sqlite3_column_int64(st, 10), chunk = sqlite3_column_int64(st, 11);
            int of_note = 0;
            if (!path || !lane || athena_path_denied(path)) continue;
            for (int i = 0; i < nseen; i++) {
                of_note += seen[i].doc == doc;
                dup = dup || seen[i].chunk == chunk;
            }
            if (dup || of_note >= per_note) continue;
            seen[nseen].doc = doc;
            seen[nseen++].chunk = chunk;
            while (li < 3 && strcmp(lane, LANES[li]) != 0) li++;
            if (!(mask & (1u << li))) {
                hidden[li] += of_note == 0;
                continue;
            }
            char where[64];
            snprintf(where, sizeof(where), ":L%d-L%d", sqlite3_column_int(st, 1), sqlite3_column_int(st, 2));
            char *handle = sqlite3_mprintf("%s%s", path, where);
            printf("%s{\"handle\":", hits++ ? "," : "");
            json_str(handle, 0, false);
            sqlite3_free(handle);
            static const char *const KEYS[] = {"title", "lane", "doc_type", "date", "status", "superseded_by"};
            for (int k = 0; k < 6; k++) {
                if (sqlite3_column_type(st, 3 + k) == SQLITE_NULL) continue;
                printf(",\"%s\":", KEYS[k]);
                json_str((const char *)sqlite3_column_text(st, 3 + k), 0, false);
            }
            fputs(",\"snippet\":", stdout);
            json_str((const char *)sqlite3_column_text(st, 9), full ? 420 : 140, true);
            putchar('}');
        }
        sqlite3_finalize(st);
    }
    putchar(']');
    if (hidden[0] + hidden[1] + hidden[2] + hidden[3] > 0) {
        printf(",\"hidden\":{\"count\":%d,\"by_lane\":{", hidden[0] + hidden[1] + hidden[2] + hidden[3]);
        for (int i = 0, n = 0; i < 4; i++) {
            if (hidden[i]) printf("%s\"%s\":%d", n++ ? "," : "", LANES[i], hidden[i]);
        }
        fputs("}}", stdout);
    }
    print_meta(db, "indexed_at", "indexed_at");
    fputs("}\n", stdout);
    sqlite3_close(db);
    return 0;
}

/* Reads a line number, held well inside int. Returns 0 when there is none. */
static int line_number(const char **p) {
    char *end = NULL;
    if (!isdigit((unsigned char)**p)) return 0;
    long n = strtol(*p, &end, 10);
    *p = end;
    return n > INT_MAX / 2 ? INT_MAX / 2 : (int)n;
}

/* Splits a trailing :L<start>, :L<start>-L<end> or :L<start>-<end> off path. False for a range that runs backwards. */
static bool split_range(char *path, int *start, int *end) {
    char *range = NULL;
    for (char *next = strstr(path, ":L"); next; next = strstr(next + 1, ":L")) range = next;
    if (!range) return true;
    const char *p = range + 2;
    int first = line_number(&p), last = 0;
    if (*p == '-') {
        p += p[1] == 'L' ? 2 : 1;
        last = line_number(&p);
        if (!last) return true; /* not a range: part of the name */
    }
    if (*p) return true;
    if (first < 1 || (last && last < first)) return false;
    *range = '\0';
    *start = first;
    *end = last;
    return true;
}

/* The head of the answer, printed with the first line found, so an answer with no lines is only an error. */
static void open_document(sqlite3_stmt *st, const char *path) {
    static const char *const KEYS[] = {"title", "status", "lane"};
    fputs("{\"ok\":true,\"source\":\"index-file\",\"rel_path\":", stdout);
    json_str(path, 0, false);
    for (int k = 0; k < 3; k++) {
        printf(",\"%s\":", KEYS[k]);
        json_str((const char *)sqlite3_column_text(st, 2 + k), 0, false);
    }
    fputs(",\"lines\":[", stdout);
}

int athena_direct_open(const char *handle, int max_lines) {
    const char *why = NULL;
    char path[MAX_HANDLE_BYTES];
    int start = 1, end = 0;
    if (strlen(handle) >= sizeof(path)) return fail("Invalid or denied handle");
    snprintf(path, sizeof(path), "%s", handle);
    if (!split_range(path, &start, &end) || athena_path_denied(path)) return fail("Invalid or denied handle");
    if (max_lines < 1 || max_lines > MAX_OPEN_LINES) max_lines = MAX_OPEN_LINES;
    if (!end || end - start >= max_lines) end = start + max_lines - 1;
    sqlite3 *db = open_index(&why);
    if (!db) return fail(why);

    sqlite3_stmt *st = NULL;
    int printed = start - 1;
    bool found = false;
    if (sqlite3_prepare_v2(db,
                           "SELECT c.start_line, c.body, d.title, d.status, d.lane FROM documents d JOIN chunks c ON"
                           " c.doc_id = d.doc_id WHERE d.rel_path = ?1 AND c.end_line >= ?2 AND c.start_line <= ?3"
                           " ORDER BY c.start_line",
                           -1, &st, NULL) == SQLITE_OK) {
        sqlite3_bind_text(st, 1, path, -1, SQLITE_STATIC);
        sqlite3_bind_int(st, 2, start);
        sqlite3_bind_int(st, 3, end);
        while (sqlite3_step(st) == SQLITE_ROW) {
            int line = sqlite3_column_int(st, 0);
            const char *body = (const char *)sqlite3_column_text(st, 1);
            while (body && *body && line <= end) {
                size_t len = strcspn(body, "\n");
                if (line > printed) {
                    char *text = sqlite3_mprintf("%d: %.*s", line, (int)len, body);
                    if (found) putchar(',');
                    else open_document(st, path);
                    json_str(text, 0, false);
                    sqlite3_free(text);
                    printed = line;
                    found = true;
                }
                body += len + (body[len] == '\n');
                line++;
            }
        }
    }
    sqlite3_finalize(st);
    if (found) {
        putchar(']');
        print_meta(db, "indexed_at", "indexed_at");
        fputs("}\n", stdout);
    }
    sqlite3_close(db);
    return found ? 0 : fail("Document or lines not found in the index");
}

int athena_direct_status(void) {
    const char *why = NULL;
    sqlite3 *db = open_index(&why);
    if (!db) return fail(why);
    sqlite3_stmt *st = NULL;
    fputs("{\"ok\":true,\"source\":\"index-file\"", stdout);
    print_meta(db, "indexed_at", "indexed_at");
    print_meta(db, "privacy_version", "privacy_version");
    if (sqlite3_prepare_v2(db, "SELECT lane, COUNT(*) FROM documents GROUP BY lane", -1, &st, NULL) == SQLITE_OK) {
        fputs(",\"documents_by_lane\":{", stdout);
        for (int n = 0; sqlite3_step(st) == SQLITE_ROW; n++) {
            if (n) putchar(',');
            json_str((const char *)sqlite3_column_text(st, 0), 0, false);
            printf(":%d", sqlite3_column_int(st, 1));
        }
        putchar('}');
    }
    sqlite3_finalize(st);
    fputs("}\n", stdout);
    sqlite3_close(db);
    return 0;
}
