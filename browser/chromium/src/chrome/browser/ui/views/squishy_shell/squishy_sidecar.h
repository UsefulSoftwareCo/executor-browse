// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SIDECAR_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SIDECAR_H_

#include <optional>
#include <string>
#include <string_view>

#include "base/command_line.h"
#include "base/files/file_path.h"
#include "base/types/expected.h"
#include "base/values.h"
#include "url/gurl.h"

namespace base {
class Environment;
}

// The bundled Rust `sq` daemon that Squishy Browser runs as its sidecar
// (docs/unification-contract.md in squishy): where it is, how it is started,
// and how the shell's settings RPCs map onto its authenticated loopback API.
// No browser dependencies, so all of it is unit tested.
namespace squishy_shell::sidecar {

// Switches and environment.
inline constexpr char kSidecarPathSwitch[] = "squishy-sidecar-path";
inline constexpr char kSidecarPortSwitch[] = "squishy-sidecar-port";
inline constexpr char kSidecarDataDirSwitch[] = "squishy-data-dir";
inline constexpr char kNoSidecarSwitch[] = "squishy-no-sidecar";
inline constexpr char kSidecarPathEnv[] = "SQ_BIN";
inline constexpr char kSidecarPortEnv[] = "SQ_PORT";
inline constexpr char kSidecarDataDirEnv[] = "SQ_DATA_DIR";
inline constexpr int kDefaultPort = 7520;
inline constexpr char kControlTokenFile[] = "control.token";
// The installation key that seals offline sync edits independently of the
// control token.
inline constexpr char kRecoveryKeyFile[] = "sync-recovery.key";

// The `sq` shipped next to the browser (`exe_dir`): Contents/MacOS/sq or
// Contents/Resources/sq in a macOS bundle, `sq[.exe]` or resources/sq[.exe]
// elsewhere. `exists` is the file test (a seam for tests). Its presence is
// what makes a build a packaged Squishy Browser.
std::optional<base::FilePath> FindBundledBinary(
    const base::FilePath& exe_dir,
    bool (*exists)(const base::FilePath&));

// The `sq` binary: --squishy-sidecar-path, else $SQ_BIN (absolute paths
// only), else FindBundledBinary(). nullopt: no sidecar, the browser runs
// without one.
std::optional<base::FilePath> FindBinary(const base::CommandLine& command,
                                         base::Environment& env,
                                         const base::FilePath& exe_dir,
                                         bool (*exists)(const base::FilePath&));

// The loopback port: --squishy-sidecar-port, else $SQ_PORT, else 7520.
// nullopt: an invalid value (never a fallback the user did not choose).
std::optional<int> Port(const base::CommandLine& command,
                        base::Environment& env);

// The daemon's data directory: --squishy-data-dir, else $SQ_DATA_DIR, else
// <user data dir>/squishy. Always absolute, or empty when invalid.
base::FilePath DataDir(const base::CommandLine& command,
                       base::Environment& env,
                       const base::FilePath& user_data_dir);

// `sq serve --sidecar --data-dir <dir> --port <port>
//  --control-token-file <file> --no-browser`.
base::CommandLine ServeCommand(const base::FilePath& binary,
                               const base::FilePath& data_dir,
                               int port,
                               const base::FilePath& token_file);

// 32 random bytes, base64url without padding.
std::string NewSecret();

// Writes `secret` to `path` with mode 0600 (owner only), replacing it
// atomically. Creates the private parent directory. Blocks.
bool WritePrivateFile(const base::FilePath& path, std::string_view secret);

// Manual extension links derive their storage key from this data directory's
// control token. Reuse it across browser launches. Blocks.
std::optional<std::string> LoadOrCreateControlToken(
    const base::FilePath& data_dir);

// The installation's recovery key, created on first use. Blocks.
std::optional<std::string> LoadOrCreateRecoveryKey(
    const base::FilePath& data_dir);

GURL BaseUrl(int port);
// What --malleable-sync-url gets: ws://127.0.0.1:<port>/v1/client/ws.
GURL SyncUrl(int port);

// One request to the daemon's /v1 API.
struct HttpCall {
  std::string method;  // GET, POST, PATCH or DELETE.
  std::string path;    // Relative to /v1/, with its query.
  std::optional<base::DictValue> body;

  friend bool operator==(const HttpCall&, const HttpCall&) = default;
};

// The shell RPCs proxied to the daemon.
inline constexpr const char* kProxiedMethods[] = {
    "hosting.getStatus",
    "hosting.setEnabled",
    "hosting.stop",
    "hosting.pair",
    "hosting.connect",
    "hosting.disconnect",
    "hosting.revoke",
    "hosting.restore",
    "agentAccess.listClients",
    "agentAccess.approveRequest",
    "agentAccess.denyRequest",
    "agentAccess.createHeadlessToken",
    "agentAccess.revokeClient",
    "vaults.list",
    "vaults.create",
    "vaults.bindContext",
    "conflicts.list",
    "conflicts.restore",
    "conflicts.dismiss",
};

// Validates `params` and maps `method` onto its /v1 call. An error is the
// message the shell shows; nothing invalid reaches the daemon.
base::expected<HttpCall, std::string> Translate(std::string_view method,
                                                const base::DictValue& params);

// Only the fields of the shell's protocol (browser/shell-protocol/src/protocol.ts)
// cross into the shell: a future daemon field, a credential in a list, never
// leaks into a page. The one-time token is returned only by its creation.
base::DictValue PublicReply(std::string_view method,
                            const base::DictValue& response);

// The daemon's error message for a 4xx reply ({error} or {message}), if it is
// one the shell may show; empty otherwise.
std::string PublicError(std::string_view body);

}  // namespace squishy_shell::sidecar

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SIDECAR_H_
