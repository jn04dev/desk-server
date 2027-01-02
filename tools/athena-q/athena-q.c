/*
 * athena-q - Native arm64 loopback CLI shim for ATHENA Fast Index v1.
 * Connects strictly to 127.0.0.1:<port>/api/athena/ routes. When Desk Server cannot be reached it reads the
 * index file directly, read-only (athena_direct.c), through the SQLite that ships with the system.
 * Compile: clang -O2 -Wall -Wextra -Werror -o athena-q tools/athena-q/athena-q.c tools/athena-q/athena_direct.c -lsqlite3
 */
#include "athena_direct.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#define DEFAULT_PORT 8765
#define MAX_PATH_BUF 8192
#define MAX_REQ_BUF 10240
#define MAX_RESP_BYTES (2 * 1024 * 1024)

static void print_usage(FILE *out) {
    fprintf(out,
            "Usage:\n"
            "  athena-q [options] <query...>\n"
            "  athena-q --brief [--json]\n"
            "  athena-q --status [--json]\n"
            "  athena-q --open <handle> [--lines N] [--json]\n"
            "\n"
            "Options:\n"
            "  --brief           Fetch live fused brief (falls back to ~/.athena/start-card.json)\n"
            "  --status          Fetch index health, counts, and OneDrive no-hydration counters\n"
            "  --open <handle>   Open verbatim lines for <rel_path>:L<start>-L<end>\n"
            "  --lines <N>       Max lines for --open (1..60, default 60)\n"
            "  --entity <name>   Scope recall to an entity or card key\n"
            "  --full            Return full recall detail\n"
            "  --lane <names>    Lanes to search: notes (default), logs, oracles, history or all; comma-separated\n"
            "  --history         Also search the history lane (superseded and archived notes)\n"
            "  --json            Emit raw compact JSON (default)\n"
            "  --direct          Read the index file without asking Desk Server\n"
            "  --port <N>        Override loopback port (default 8765 or ATHENA_PORT)\n");
}

static int parse_port(const char *s) {
    if (!s || !*s) return -1;
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if (!end || *end != '\0' || v < 1 || v > 65535) return -1;
    return (int)v;
}

static bool url_encode_append(char *dst, size_t cap, size_t *len, const char *src) {
    static const char hex[] = "0123456789ABCDEF";
    for (const unsigned char *p = (const unsigned char *)src; *p; p++) {
        unsigned char c = *p;
        if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
            if (*len + 1 >= cap) return false;
            dst[(*len)++] = (char)c;
        } else {
            if (*len + 3 >= cap) return false;
            dst[(*len)++] = '%';
            dst[(*len)++] = hex[(c >> 4) & 0x0F];
            dst[(*len)++] = hex[c & 0x0F];
        }
    }
    dst[*len] = '\0';
    return true;
}

static bool str_append(char *dst, size_t cap, size_t *len, const char *src) {
    size_t n = strlen(src);
    if (*len + n >= cap) return false;
    memcpy(dst + *len, src, n);
    *len += n;
    dst[*len] = '\0';
    return true;
}

static bool parse_http_status_line(const char *hdr, size_t hdr_len, int *out_code) {
    /* Expected: HTTP/1.1 200 ... within the first line of hdr[0..hdr_len) */
    size_t line_len = 0;
    while (line_len < hdr_len && hdr[line_len] != '\r' && hdr[line_len] != '\n') {
        line_len++;
    }
    if (line_len < 12) return false;
    if (memcmp(hdr, "HTTP/", 5) != 0) return false;
    size_t p = 5;
    size_t major_digits = 0;
    while (p < line_len && isdigit((unsigned char)hdr[p])) {
        p++;
        major_digits++;
    }
    if (major_digits == 0 || p >= line_len || hdr[p] != '.') return false;
    p++;
    size_t minor_digits = 0;
    while (p < line_len && isdigit((unsigned char)hdr[p])) {
        p++;
        minor_digits++;
    }
    if (minor_digits == 0 || p >= line_len || hdr[p] != ' ') return false;
    while (p < line_len && hdr[p] == ' ') p++;
    if (p + 3 > line_len) return false;
    if (!isdigit((unsigned char)hdr[p]) ||
        !isdigit((unsigned char)hdr[p + 1]) ||
        !isdigit((unsigned char)hdr[p + 2])) {
        return false;
    }
    if (p + 3 < line_len && hdr[p + 3] != ' ') return false;
    *out_code = (hdr[p] - '0') * 100 + (hdr[p + 1] - '0') * 10 + (hdr[p + 2] - '0');
    return true;
}

static bool has_header_token_ci(const char *headers, size_t hlen, const char *needle) {
    size_t nlen = strlen(needle);
    if (nlen == 0 || hlen < nlen) return false;
    for (size_t i = 0; i + nlen <= hlen; i++) {
        size_t j = 0;
        while (j < nlen && tolower((unsigned char)headers[i + j]) == tolower((unsigned char)needle[j])) {
            j++;
        }
        if (j == nlen) return true;
    }
    return false;
}

static bool write_decoded_chunked(const char *body, size_t body_len) {
    size_t pos = 0;
    while (pos < body_len) {
        const char *eol = memchr(body + pos, '\n', body_len - pos);
        if (!eol) return false;
        size_t line_len = (size_t)(eol - (body + pos));
        char hexbuf[32];
        size_t hcopy = 0;
        for (size_t i = 0; i < line_len && hcopy + 1 < sizeof(hexbuf); i++) {
            char c = body[pos + i];
            if (c == ';' || c == '\r' || c == ' ' || c == '\t') break;
            hexbuf[hcopy++] = c;
        }
        hexbuf[hcopy] = '\0';
        if (hcopy == 0) return false;
        char *end = NULL;
        unsigned long chunk_sz = strtoul(hexbuf, &end, 16);
        if (!end || *end != '\0') return false;
        pos = (size_t)(eol - body) + 1;
        if (chunk_sz == 0) return true;
        if (chunk_sz > body_len - pos) return false;
        if (fwrite(body + pos, 1, (size_t)chunk_sz, stdout) != (size_t)chunk_sz) return false;
        pos += (size_t)chunk_sz;
        if (pos < body_len && body[pos] == '\r') pos++;
        if (pos < body_len && body[pos] == '\n') pos++;
    }
    return true;
}

static bool fallback_read_start_card(void) {
    const char *custom = getenv("ATHENA_START_CARD");
    char path_buf[1024];
    if (custom && *custom) {
        snprintf(path_buf, sizeof(path_buf), "%s", custom);
    } else {
        const char *home = getenv("HOME");
        if (!home || !*home) return false;
        snprintf(path_buf, sizeof(path_buf), "%s/.athena/start-card.json", home);
    }
    FILE *fp = fopen(path_buf, "rb");
    if (!fp) return false;
    char buf[4096];
    size_t n;
    bool wrote = false;
    while ((n = fread(buf, 1, sizeof(buf), fp)) > 0) {
        if (fwrite(buf, 1, n, stdout) != n) {
            fclose(fp);
            return false;
        }
        wrote = true;
    }
    fclose(fp);
    return wrote;
}

/* Set when the failure came before any reply, so the caller may answer from the index file instead. */
static bool desk_unreachable = false;

static int http_get_loopback(int port, const char *req_path, bool allow_brief_fallback) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        if (allow_brief_fallback && fallback_read_start_card()) return 0;
        desk_unreachable = true;
        return 3;
    }

    struct timeval tv;
    tv.tv_sec = 3;
    tv.tv_usec = 0;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        if (allow_brief_fallback && fallback_read_start_card()) return 0;
        desk_unreachable = true;
        return 3;
    }

    char req[MAX_REQ_BUF];
    int req_len = snprintf(
        req,
        sizeof(req),
        "GET %s HTTP/1.1\r\n"
        "Host: 127.0.0.1:%d\r\n"
        "Accept: application/json\r\n"
        "Connection: close\r\n"
        "\r\n",
        req_path,
        port
    );
    if (req_len <= 0 || (size_t)req_len >= sizeof(req)) {
        close(fd);
        fprintf(stderr, "athena-q: request too long\n");
        return 2;
    }

    size_t sent = 0;
    while (sent < (size_t)req_len) {
        ssize_t n = send(fd, req + sent, (size_t)req_len - sent, 0);
        if (n <= 0) {
            close(fd);
            if (allow_brief_fallback && fallback_read_start_card()) return 0;
            desk_unreachable = true;
            return 3;
        }
        sent += (size_t)n;
    }

    size_t cap = 16384;
    size_t used = 0;
    char *resp = malloc(cap + 1);
    if (!resp) {
        close(fd);
        return 3;
    }
    resp[0] = '\0';

    for (;;) {
        if (used == cap) {
            if (cap >= MAX_RESP_BYTES) {
                free(resp);
                close(fd);
                fprintf(stderr, "athena-q: response exceeded size limit\n");
                return 3;
            }
            size_t next_cap = cap * 2;
            if (next_cap > MAX_RESP_BYTES) next_cap = MAX_RESP_BYTES;
            char *grown = realloc(resp, next_cap + 1);
            if (!grown) {
                free(resp);
                close(fd);
                return 3;
            }
            resp = grown;
            cap = next_cap;
        }
        ssize_t n = recv(fd, resp + used, cap - used, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            free(resp);
            close(fd);
            if (allow_brief_fallback && fallback_read_start_card()) return 0;
            desk_unreachable = true;
            return 3;
        }
        if (n == 0) break;
        used += (size_t)n;
        resp[used] = '\0';
    }
    close(fd);

    char *hdr_end = NULL;
    for (size_t i = 0; i + 3 < used; i++) {
        if (resp[i] == '\r' && resp[i + 1] == '\n' && resp[i + 2] == '\r' && resp[i + 3] == '\n') {
            hdr_end = resp + i;
            break;
        }
    }
    if (!hdr_end) {
        free(resp);
        fprintf(stderr, "athena-q: malformed HTTP response\n");
        return 3;
    }

    size_t hdr_len = (size_t)(hdr_end - resp);
    int status_code = 0;
    if (!parse_http_status_line(resp, hdr_len, &status_code)) {
        free(resp);
        fprintf(stderr, "athena-q: invalid HTTP status line\n");
        return 3;
    }

    const char *body = hdr_end + 4;
    size_t body_len = used - (hdr_len + 4);
    bool is_chunked = has_header_token_ci(resp, hdr_len, "transfer-encoding: chunked");

    if (is_chunked) {
        if (!write_decoded_chunked(body, body_len)) {
            free(resp);
            fprintf(stderr, "athena-q: failed decoding chunked response\n");
            return 3;
        }
    } else if (body_len > 0) {
        fwrite(body, 1, body_len, stdout);
    }
    if (body_len == 0 || body[body_len - 1] != '\n') {
        fputc('\n', stdout);
    }

    free(resp);
    return (status_code >= 200 && status_code < 300) ? 0 : 1;
}

int main(int argc, char **argv) {
    bool mode_brief = false;
    bool mode_status = false;
    const char *open_handle = NULL;
    const char *entity = NULL;
    const char *lanes = NULL;
    bool direct = false;
    bool full_detail = false;
    bool include_history = false;
    int open_lines = 0;

    int port = DEFAULT_PORT;
    const char *env_port = getenv("ATHENA_PORT");
    if (!env_port || !*env_port) env_port = getenv("DESK_V2_PORT");
    if (env_port && *env_port) {
        int p = parse_port(env_port);
        if (p > 0) port = p;
    }

    char query_buf[4096];
    size_t query_len = 0;
    query_buf[0] = '\0';

    for (int i = 1; i < argc; i++) {
        const char *arg = argv[i];
        if (strcmp(arg, "-h") == 0 || strcmp(arg, "--help") == 0) {
            print_usage(stdout);
            return 0;
        } else if (strcmp(arg, "--brief") == 0) {
            mode_brief = true;
        } else if (strcmp(arg, "--status") == 0) {
            mode_status = true;
        } else if (strcmp(arg, "--full") == 0) {
            full_detail = true;
        } else if (strcmp(arg, "--history") == 0) {
            include_history = true;
        } else if (strcmp(arg, "--direct") == 0) {
            direct = true;
        } else if (strcmp(arg, "--lane") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "athena-q: --lane requires a value\n");
                return 2;
            }
            lanes = argv[++i];
        } else if (strcmp(arg, "--json") == 0) {
            /* Compact JSON is already the default wire format */
        } else if (strcmp(arg, "--open") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "athena-q: --open requires a handle\n");
                return 2;
            }
            open_handle = argv[++i];
        } else if (strcmp(arg, "--lines") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "athena-q: --lines requires an integer\n");
                return 2;
            }
            open_lines = atoi(argv[++i]);
            if (open_lines < 1 || open_lines > 60) {
                fprintf(stderr, "athena-q: --lines must be between 1 and 60\n");
                return 2;
            }
        } else if (strcmp(arg, "--entity") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "athena-q: --entity requires a value\n");
                return 2;
            }
            entity = argv[++i];
        } else if (strcmp(arg, "--port") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "athena-q: --port requires a port number\n");
                return 2;
            }
            int p = parse_port(argv[++i]);
            if (p < 0) {
                fprintf(stderr, "athena-q: invalid --port\n");
                return 2;
            }
            port = p;
        } else if (arg[0] == '-' && arg[1] == '-') {
            fprintf(stderr, "athena-q: unknown flag %s\n", arg);
            return 2;
        } else {
            if (query_len > 0 && !str_append(query_buf, sizeof(query_buf), &query_len, " ")) {
                fprintf(stderr, "athena-q: query too long\n");
                return 2;
            }
            if (!str_append(query_buf, sizeof(query_buf), &query_len, arg)) {
                fprintf(stderr, "athena-q: query too long\n");
                return 2;
            }
        }
    }

    char path_buf[MAX_PATH_BUF];
    size_t path_len = 0;
    path_buf[0] = '\0';

    if (mode_status) {
        str_append(path_buf, sizeof(path_buf), &path_len, "/api/athena/status");
        int rc = direct ? 0 : http_get_loopback(port, path_buf, false);
        return direct || desk_unreachable ? athena_direct_status() : rc;
    }

    if (mode_brief) {
        str_append(path_buf, sizeof(path_buf), &path_len, "/api/athena/brief");
        return http_get_loopback(port, path_buf, true);
    }

    if (open_handle) {
        if (!str_append(path_buf, sizeof(path_buf), &path_len, "/api/athena/open?handle=") ||
            !url_encode_append(path_buf, sizeof(path_buf), &path_len, open_handle)) {
            fprintf(stderr, "athena-q: handle too long\n");
            return 2;
        }
        if (open_lines > 0) {
            char lbuf[32];
            snprintf(lbuf, sizeof(lbuf), "&lines=%d", open_lines);
            if (!str_append(path_buf, sizeof(path_buf), &path_len, lbuf)) {
                fprintf(stderr, "athena-q: handle too long\n");
                return 2;
            }
        }
        int rc = direct ? 0 : http_get_loopback(port, path_buf, false);
        return direct || desk_unreachable ? athena_direct_open(open_handle, open_lines) : rc;
    }

    if (query_len == 0 && !entity) {
        print_usage(stderr);
        return 2;
    }

    bool first_param = true;
    str_append(path_buf, sizeof(path_buf), &path_len, "/api/athena/recall");
    if (query_len > 0) {
        if (!str_append(path_buf, sizeof(path_buf), &path_len, first_param ? "?q=" : "&q=") ||
            !url_encode_append(path_buf, sizeof(path_buf), &path_len, query_buf)) {
            fprintf(stderr, "athena-q: query too long\n");
            return 2;
        }
        first_param = false;
    }
    if (entity) {
        if (!str_append(path_buf, sizeof(path_buf), &path_len, first_param ? "?entity=" : "&entity=") ||
            !url_encode_append(path_buf, sizeof(path_buf), &path_len, entity)) {
            fprintf(stderr, "athena-q: entity too long\n");
            return 2;
        }
        first_param = false;
    }
    if (full_detail) {
        if (!str_append(path_buf, sizeof(path_buf), &path_len, first_param ? "?detail=full" : "&detail=full")) {
            fprintf(stderr, "athena-q: query too long\n");
            return 2;
        }
        first_param = false;
    }
    if (include_history) {
        if (!str_append(path_buf, sizeof(path_buf), &path_len, first_param ? "?include_history=1" : "&include_history=1")) {
            fprintf(stderr, "athena-q: query too long\n");
            return 2;
        }
        first_param = false;
    }
    if (lanes) {
        if (!str_append(path_buf, sizeof(path_buf), &path_len, first_param ? "?lane=" : "&lane=") ||
            !url_encode_append(path_buf, sizeof(path_buf), &path_len, lanes)) {
            fprintf(stderr, "athena-q: query too long\n");
            return 2;
        }
    }

    int rc = direct ? 0 : http_get_loopback(port, path_buf, false);
    if (!direct && !desk_unreachable) return rc;
    return athena_direct_recall(query_buf, entity, lanes, include_history, full_detail);
}
