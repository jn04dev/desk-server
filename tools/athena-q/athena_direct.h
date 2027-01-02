#ifndef ATHENA_DIRECT_H
#define ATHENA_DIRECT_H

#include <stdbool.h>

/*
 * Read-only access to ~/.athena/index.db (or $ATHENA_DB), for when Desk Server cannot be reached: it is stopped,
 * or the caller runs in a sandbox with no network. Each function prints one JSON object and returns an exit code.
 */
int athena_direct_recall(const char *query, const char *entity, const char *lanes, bool include_history, bool full);
int athena_direct_open(const char *handle, int max_lines);
int athena_direct_status(void);

#endif
