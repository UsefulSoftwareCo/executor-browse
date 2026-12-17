// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SWITCHES_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SWITCHES_H_

namespace squishy_sync::switches {

// The sync hub: http(s)://host:port or ws(s)://host:port/v1/sync. http maps
// to ws and https to wss; an empty or "/" path becomes /v1/sync. Absent, the
// sync client does not run.
inline constexpr char kSquishySyncUrl[] = "malleable-sync-url";

// The bearer token for the WebSocket upgrade (Authorization: Bearer <token>).
// Falls back to the MALLEABLE_SYNC_TOKEN environment variable.
inline constexpr char kSquishySyncToken[] = "malleable-sync-token";
inline constexpr char kSquishySyncTokenEnv[] = "MALLEABLE_SYNC_TOKEN";

// This device's id ([A-Za-z0-9._:@-]+, at most 128). Defaults to the
// sanitized host name.
inline constexpr char kMalleableDeviceId[] = "malleable-device-id";

// interactive | headless. Defaults to headless under --headless.
inline constexpr char kMalleableDeviceRole[] = "malleable-device-role";

}  // namespace squishy_sync::switches

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SWITCHES_H_
