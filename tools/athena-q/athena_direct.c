/*
 * Direct, read-only search of the ATHENA index file. Same lanes, stop-words and plain any-word BM25 ranking as
 * packages/server/src/athena/recallEngine.ts; no cards, facts or exact-ID stage. It refuses an index built under
 * other privacy rules, and checks the personal-folder block again on every row it prints.
 */
#include "athena_direct.h"

#include <ctype.h>
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

#define PRIVACY_VERSION "athena-privacy-v1.8"
#define MAX_WORDS 16
#define MAX_WORD_LEN 96
#define MAX_SEEN 64
#define RANKED_PASSAGES 300
#define EXIT_UNAVAILABLE 3

/* Keep equal to EN_ES_STOP_WORDS in queryPlanner.ts; tests/athena-vault-overhaul.test.ts compares the two. */
static const char *const STOP_WORDS =
    " a an and are as at be been being but by can could did do does doing done for from get got had has have he her"
    " here hers him his how i if in into is it its just me more most my no nor not now of off on once only or our out"
    " over own please said say she should so some tell than that the their them then there these they this those"
    " through to too under up us very was we were what when where which who why will with would you your about any all"
    " al algo algunas algunos ante antes asi aun bajo como con contra cual cuales cuando de del desde donde el ella"
    " ellas ellos en entre era eran eres es esa esas ese eso esos esta estaba estado estan estar estas este esto"
    " estos fue fueron ha habia han hasta hay la las le les lo los mas mi mis mucho muy ni nos nosotros o otra otras"
    " otro otros para pero por porque que quien quienes se sea ser si sin sobre somos son soy su sus tambien te"
    " tenemos tener tengo ti tiene tienen todo todos tu tus un una unas uno unos usted ustedes va vamos van y ya yo ";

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

/* "08 personal" in any case, with any run of spaces or _ . + - between, but not the end of a YYYY-MM-08 date. */
static bool is_personal_path(const char *path) {
    char flat[2048];
    size_t n = 0;
    for (const unsigned char *p = (const unsigned char *)path; *p; p++) {
        if (n + 1 >= sizeof(flat)) return true;
        bool sep = isspace(*p) || strchr("_.+-", *p) != NULL;
        if (!sep) flat[n++] = (char)tolower(*p);
        else if (n == 0 || flat[n - 1] != ' ') flat[n++] = ' ';
    }
    flat[n] = '\0';
    for (const char *hit = strstr(flat, "personal"); hit; hit = strstr(hit + 1, "personal")) {
        const char *q = hit;
        if (isalpha((unsigned char)hit[8])) continue;
        if (q > flat && q[-1] == ' ') q--;
        if (q == flat || q[-1] != '8') continue;
        q--;
        if (q > flat && q[-1] == '0') q--;
        if (q > flat && isdigit((unsigned char)q[-1])) continue;
        size_t before = (size_t)(q - flat);
        bool date = before >= 8 && q[-1] == ' ' && q[-4] == ' ';
        for (int i = 2; date && i <= 8; i++) {
            if (i != 4 && !isdigit((unsigned char)q[-i])) date = false;
        }
        if (!date) return true;
    }
    return false;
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
                bool current = rc == SQLITE_ROW &&
                               strcmp((const char *)sqlite3_column_text(st, 0), PRIVACY_VERSION) == 0;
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

/* Builds "word" OR "word" from the query. FTS5 folds case and accents itself. */
static int build_any_word(const char *query, char *out, size_t cap) {
    char words[MAX_WORDS][MAX_WORD_LEN];
    int count = 0;
    size_t used = 0;
    const unsigned char *p = (const unsigned char *)query;
    out[0] = '\0';
    while (*p && count < MAX_WORDS) {
        char w[MAX_WORD_LEN], spaced[MAX_WORD_LEN + 2];
        size_t n = 0;
        while (*p && !(isalnum(*p) || *p >= 0x80)) p++;
        while (*p && (isalnum(*p) || *p >= 0x80 || ((*p == '-' || *p == '_') && (isalnum(p[1]) || p[1] >= 0x80)))) {
            if (n + 1 < sizeof(w)) w[n++] = (char)tolower(*p);
            p++;
        }
        w[n] = '\0';
        if (n < 2) continue;
        snprintf(spaced, sizeof(spaced), " %s ", w);
        if (strstr(STOP_WORDS, spaced)) continue;
        bool seen = false;
        for (int i = 0; i < count; i++) seen = seen || strcmp(words[i], w) == 0;
        if (seen) continue;
        int len = snprintf(out + used, cap - used, "%s\"%s\"", count ? " OR " : "", w);
        if (len < 0 || (size_t)len >= cap - used) break;
        used += (size_t)len;
        memcpy(words[count++], w, n + 1);
    }
    return count;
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
    return include_history ? mask | 8 : mask;
}

int athena_direct_recall(const char *query, const char *entity, const char *lanes, bool include_history, bool full) {
    const char *why = NULL;
    char match[MAX_WORDS * (MAX_WORD_LEN + 8)];
    unsigned mask = parse_lanes(lanes, include_history);
    if (!mask) return fail("unknown lane: use notes, logs, oracles, history or all");
    if (!build_any_word(query, match, sizeof(match))) return fail("the query has no searchable words");
    sqlite3 *db = open_index(&why);
    if (!db) return fail(why);

    const int limit = full ? 10 : 5;
    char seen[MAX_SEEN][512];
    int hits = 0, hidden[4] = {0, 0, 0, 0}, nseen = 0;
    printf("{\"ok\":true,\"source\":\"index-file\",\"note\":\"Desk Server was not reachable, so this read the index"
           " file: no cards, facts or exact-ID stage\",\"stages\":[\"any_word\"],\"hits\":[");
    /* Pass 0 ranks every lane and counts what the chosen lanes hide; pass 1 fills up from the chosen lanes alone. */
    for (int pass = 0; pass < 2 && hits < limit; pass++) {
        char sql[1024];
        sqlite3_stmt *st = NULL;
        snprintf(sql, sizeof(sql),
                 "SELECT d.rel_path, c.start_line, c.end_line, d.title, d.lane, d.doc_type, d.doc_date, d.status,"
                 " d.superseded_by, c.body FROM chunks_fts JOIN chunks c ON c.chunk_id = chunks_fts.rowid"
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
            if (!path || !lane || is_personal_path(path)) continue;
            for (int i = 0; i < nseen; i++) dup = dup || strncmp(seen[i], path, sizeof(seen[i]) - 1) == 0;
            if (dup) continue;
            if (nseen < MAX_SEEN) snprintf(seen[nseen++], sizeof(seen[0]), "%s", path);
            while (li < 3 && strcmp(lane, LANES[li]) != 0) li++;
            if (!(mask & (1u << li))) {
                hidden[li]++;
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

int athena_direct_open(const char *handle, int max_lines) {
    const char *why = NULL;
    char path[1024];
    int start = 1, end = 0;
    snprintf(path, sizeof(path), "%s", handle);
    char *range = strstr(path, ":L");
    for (char *next = range; next; next = strstr(next + 1, ":L")) range = next;
    if (range && sscanf(range, ":L%d-L%d", &start, &end) >= 1) *range = '\0';
    if (max_lines < 1) max_lines = 60;
    if (start < 1) start = 1;
    if (end < start || end > start + max_lines - 1) end = start + max_lines - 1;
    if (is_personal_path(path)) return fail("Invalid or denied handle");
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
            if (!found) {
                fputs("{\"ok\":true,\"source\":\"index-file\",\"rel_path\":", stdout);
                json_str(path, 0, false);
                static const char *const KEYS[] = {"title", "status", "lane"};
                for (int k = 0; k < 3; k++) {
                    printf(",\"%s\":", KEYS[k]);
                    json_str((const char *)sqlite3_column_text(st, 2 + k), 0, false);
                }
                fputs(",\"lines\":[", stdout);
            }
            int line = sqlite3_column_int(st, 0);
            const char *body = (const char *)sqlite3_column_text(st, 1);
            while (body && *body && line <= end) {
                size_t len = strcspn(body, "\n");
                if (line > printed) {
                    char *text = sqlite3_mprintf("%d: %.*s", line, (int)len, body);
                    if (found) putchar(',');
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
