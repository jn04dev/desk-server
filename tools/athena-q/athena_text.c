/* Path and query rules shared with packages/server/src/athena/queryPlanner.ts. tests/athena-vault-overhaul.test.ts
 * runs the same paths and words through both. */
#include "athena_text.h"

#include <ctype.h>
#include <regex.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#define MAX_WORDS 16
#define MAX_PATH_BYTES 2048
#define OTHER '?' /* a character with no plain form: never a letter, a digit or a space */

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

/* U+00C0 to U+017F without their accents */
static const char UNACCENTED[] =
    "aaaaaa?ceeeeiiii?nooooo??uuuuy??aaaaaa?ceeeeiiii?nooooo??uuuuy?yaaaaaaccccccccdd??eeeeeeeeeegggggggghh??iiiiiiiii"
    "???jjkk?llllll????nnnnnn???oooooo??rrrrrrsssssssstttt??uuuuuuuuuuuuwwyyyzzzzzz?";

static const char *const DENIED_SEGMENTS[] = {
    "..", "health", "tax", "taxes", "payroll", "personal-finance", "credentials", "tokens", ".ssh", ".aws", ".git",
    ".obsidian", ".smart-env", ".m365-tokens", "node_modules", ".env"};
static const char *const DENIED_SUBSTRINGS[] = {"commissions", "compensation"};
static const char *const DENIED_PREFIXES[] = {".env.", "id_rsa", "id_ed25519"};
static const char *const DENIED_SUFFIXES[] = {".key", ".pem", ".p12", ".pfx", ".keychain"};
#define COUNT(list) (sizeof(list) / sizeof((list)[0]))

static const char *const SECRET_RE =
    "-----BEGIN [A-Z0-9 ]*PRIVATE KEY|(^|[^A-Za-z0-9_])(sk-[A-Za-z0-9_-]{20}|[sr]k_(live|test)_[A-Za-z0-9]{16}"
    "|github_pat_[A-Za-z0-9_]{20}|glpat-[A-Za-z0-9_-]{20}|lpt_[A-Za-z0-9._~+/-]{16}|gh[pousr]_[A-Za-z0-9]{20}"
    "|AIza[0-9A-Za-z_-]{30}|xox[baprs]-[A-Za-z0-9-]{16}|AKIA[0-9A-Z]{16}|Bearer[[:space:]]+[A-Za-z0-9._~+/=-]{24})";

/* Reads one UTF-8 character. A broken byte comes back as U+FFFD, one byte at a time. */
static unsigned next_char(const unsigned char **p) {
    unsigned c = *(*p)++;
    if (c < 0x80) return c;
    int more = c >= 0xF0 ? 3 : c >= 0xE0 ? 2 : c >= 0xC2 ? 1 : 0;
    if (!more || c > 0xF4) return 0xFFFD;
    unsigned value = c & (0x3Fu >> more);
    for (int i = 0; i < more; i++) {
        if (((*p)[i] & 0xC0) != 0x80) return 0xFFFD;
        value = value << 6 | ((*p)[i] & 0x3Fu);
    }
    *p += more;
    return value;
}

static bool in(unsigned c, unsigned low, unsigned high) { return c >= low && c <= high; }

static bool is_space(unsigned c) {
    return in(c, 9, 13) || c == ' ' || c == 0xA0 || c == 0x1680 || in(c, 0x2000, 0x200A) || c == 0x2028 ||
           c == 0x2029 || c == 0x202F || c == 0x205F || c == 0x3000;
}

static bool is_invisible(unsigned c) {
    return c == 0xAD || in(c, 0x600, 0x605) || c == 0x61C || c == 0x6DD || c == 0x70F || c == 0x180E ||
           in(c, 0x200B, 0x200F) || in(c, 0x202A, 0x202E) || in(c, 0x2060, 0x206F) || c == 0xFEFF ||
           in(c, 0xFFF9, 0xFFFB) || in(c, 0xE0000, 0xE007F);
}

/* The plain lower-case form of a letter or digit written in another style: fullwidth, mathematical, raised, circled. */
static char plain_form(unsigned c) {
    if (in(c, 0xFF01, 0xFF5E)) return (char)tolower((int)(c - 0xFEE0));
    if (c == 0x2070 || in(c, 0x2074, 0x2079)) return (char)('0' + (c - 0x2070));
    if (in(c, 0x2080, 0x2089)) return (char)('0' + (c - 0x2080));
    if (in(c, 0x2460, 0x2468)) return (char)('1' + (c - 0x2460));
    if (in(c, 0x24B6, 0x24E9)) return (char)('a' + (c - 0x24B6) % 26);
    if (in(c, 0x1D400, 0x1D6A3)) return (char)('a' + (c - 0x1D400) % 26);
    if (in(c, 0x1D7CE, 0x1D7FF)) return (char)('0' + (c - 0x1D7CE) % 10);
    return OTHER;
}

/* "08 personal" in any case, with any run of spaces or _ . + - between, but not the end of a YYYY-MM-08 date. */
static bool is_personal_path(const char *path) {
    char plain[MAX_PATH_BYTES], flat[MAX_PATH_BYTES];
    size_t n = 0, len = 0;
    for (const unsigned char *p = (const unsigned char *)path; *p;) {
        unsigned c = next_char(&p);
        if (is_invisible(c)) continue;
        if (len + 1 >= sizeof(plain)) return true;
        plain[len++] = is_space(c) ? ' ' : c < 0x80 ? (char)tolower((int)c) : plain_form(c);
    }
    plain[len] = '\0';
    for (const char *p = plain; *p; p++) {
        bool encoded = strncmp(p, "%20", 3) == 0;
        if (encoded) p += 2;
        if (!encoded && !strchr(" _.+-", *p)) flat[n++] = *p;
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
        bool date = q - flat >= 8 && q[-1] == ' ' && q[-4] == ' ';
        for (int i = 2; date && i <= 8; i++) {
            if (i != 4 && !isdigit((unsigned char)q[-i])) date = false;
        }
        if (!date) return true;
    }
    return false;
}

static bool has_secret(const char *path) {
    static regex_t re; /* compiled once; the tool runs one query and exits */
    static bool ready = false;
    if (!ready && regcomp(&re, SECRET_RE, REG_EXTENDED | REG_ICASE | REG_NOSUB) != 0) return true;
    ready = true;
    return regexec(&re, path, 0, NULL, 0) == 0;
}

bool athena_path_denied(const char *path) {
    char low[MAX_PATH_BYTES];
    size_t len = strlen(path);
    if (len >= sizeof(low) || is_personal_path(path) || has_secret(path)) return true;
    for (size_t i = 0; i <= len; i++) low[i] = path[i] == '\\' ? '/' : (char)tolower((unsigned char)path[i]);

    const char *base = NULL;
    char *save = NULL;
    for (char *seg = strtok_r(low, "/", &save); seg; seg = strtok_r(NULL, "/", &save)) {
        base = seg;
        for (size_t i = 0; i < COUNT(DENIED_SEGMENTS); i++) {
            if (strcmp(seg, DENIED_SEGMENTS[i]) == 0) return true;
        }
        for (size_t i = 0; i < COUNT(DENIED_SUBSTRINGS); i++) {
            if (strstr(seg, DENIED_SUBSTRINGS[i])) return true;
        }
    }
    if (!base) return true;
    for (size_t i = 0; i < COUNT(DENIED_PREFIXES); i++) {
        if (strncmp(base, DENIED_PREFIXES[i], strlen(DENIED_PREFIXES[i])) == 0) return true;
    }
    for (size_t i = 0, n = strlen(base); i < COUNT(DENIED_SUFFIXES); i++) {
        size_t m = strlen(DENIED_SUFFIXES[i]);
        if (n >= m && strcmp(base + n - m, DENIED_SUFFIXES[i]) == 0) return true;
    }
    return false;
}

int athena_any_word(const char *query, char out[ANY_WORD_CAP]) {
    char text[MAX_QUERY_CHARS + 1], spaced[MAX_QUERY_CHARS + 3], seen[MAX_QUERY_CHARS + MAX_WORDS + 3] = " ";
    size_t len = 0, used = 0, seen_len = 1;
    int count = 0;
    /* Lower-case ASCII without accents; every other character separates words, as in the server */
    for (const unsigned char *p = (const unsigned char *)query; *p && len < MAX_QUERY_CHARS;) {
        unsigned c = next_char(&p);
        if (in(c, 0x300, 0x36F)) continue;
        char plain = c < 0x80 ? (char)tolower((int)c) : in(c, 0xC0, 0x17F) ? UNACCENTED[c - 0xC0] : ' ';
        text[len++] = plain;
    }
    text[len] = '\0';
    out[0] = '\0';
    for (const char *p = text; *p && count < MAX_WORDS;) {
        while (*p && !isalnum((unsigned char)*p)) p++;
        const char *start = p;
        while (isalnum((unsigned char)*p) || ((*p == '-' || *p == '_') && isalnum((unsigned char)p[1]))) p++;
        int n = (int)(p - start);
        if (n < 2) continue;
        snprintf(spaced, sizeof(spaced), " %.*s ", n, start);
        if (strstr(STOP_WORDS, spaced) || strstr(seen, spaced)) continue;
        seen_len += (size_t)snprintf(seen + seen_len, sizeof(seen) - seen_len, "%s", spaced + 1);
        used += (size_t)snprintf(out + used, ANY_WORD_CAP - used, "%s\"%.*s\"", count ? " OR " : "", n, start);
        count++;
    }
    return count;
}
