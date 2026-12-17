#ifndef SQ_IOS_H
#define SQ_IOS_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SqIos SqIos;

// Call off the main thread. Pass an absolute app-private directory. On success,
// the handle owns the runtime and out_token is a newly allocated UTF-8 string.
// On failure, returns NULL and writes out_err. Free both strings with sq_ios_free_string.
SqIos *sq_ios_start(const char *data_dir, const char *device_name, uint16_t *out_port,
                   char **out_token, char **out_err);
// Consumes the handle. Close client sockets first. Waits at most timeout_ms
// for graceful server and P2P shutdown before forcing the runtime down.
void sq_ios_stop_with_timeout(SqIos *handle, uint64_t timeout_ms);
// Consumes the handle. Equivalent to sq_ios_stop_with_timeout(handle, 7000).
void sq_ios_stop(SqIos *handle);
// Returns the canonical registrable site key (eTLD+1) for a host or URL, or NULL.
// Free non-NULL results with sq_ios_free_string.
char *sq_ios_site_key(const char *host);
void sq_ios_free_string(char *value);

#ifdef __cplusplus
}
#endif
#endif
