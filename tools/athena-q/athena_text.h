#ifndef ATHENA_TEXT_H
#define ATHENA_TEXT_H

#include <stdbool.h>
#include <stddef.h>

/* The path and query rules of packages/server/src/athena/queryPlanner.ts, for the direct reader. */
#define MAX_QUERY_CHARS 500
#define ANY_WORD_CAP 1024 /* holds MAX_QUERY_CHARS of words plus the quotes and ORs of the most words used */

/* True for a path that must never be shown. The indexer already leaves such files out; this is the second lock. */
bool athena_path_denied(const char *path);

/* Writes "word" OR "word" for the query's words, without stop-words, and returns how many there are. */
int athena_any_word(const char *query, char out[ANY_WORD_CAP]);

#endif
