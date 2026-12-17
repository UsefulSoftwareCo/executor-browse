// Copyright 2026 The Malleable Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_MALLEABLE_CONFIG_MALLEABLE_CONFIG_H_
#define CHROME_BROWSER_EXECUTOR_MALLEABLE_CONFIG_MALLEABLE_CONFIG_H_

#include <array>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/files/file_path.h"
#include "url/gurl.h"

namespace base {
class CommandLine;
}  // namespace base

namespace malleable_config {

// The capability names --malleable-shell-capabilities and the config's
// `capabilities` accept (SHELL_CAPABILITIES in packages/config/index.ts).
inline constexpr std::string_view kShellCapabilities[] = {
    "cdp",          "extensions.manage", "permissions", "dialogs",
    "context-menu", "capture",           "inspector",   "global-shortcuts"};

inline constexpr int kDefaultMcpPort = 7520;

// One config.json, validated as packages/config validates it. Fields the file
// leaves out are unset except for the default local MCP port.
struct Config {
  Config();
  Config(const Config&);
  Config& operator=(const Config&);
  ~Config();

  // The file the config was read from.
  base::FilePath path;

  std::optional<std::vector<std::string>> capabilities;
  std::optional<GURL> shell_url;
  std::optional<int> shell_port;
  // The shell a window switches to when the shell_url one cannot run
  // (--malleable-shell-fallback).
  std::optional<GURL> fallback_url;
  std::optional<GURL> sync_url;
  // Resolved against the config file's directory.
  std::optional<base::FilePath> sync_token_file;
  std::optional<std::string> device_id;
  std::optional<std::string> device_role;
  std::optional<bool> os_mode;
  std::optional<bool> host_enabled;
  int mcp_port = kDefaultMcpPort;
  std::optional<std::string> host_tailscale_host;
  std::optional<base::FilePath> ui_override_dir;
  // `~` and `~/...` are resolved against the home directory, any other
  // relative path against the config file's directory.
  std::optional<base::FilePath> user_data_dir;

  // The shell URL a launcher passes as --malleable-shell: `shellUrl`, else
  // http://127.0.0.1:<shellPort, default 7535> (toChromiumArgs()).
  GURL EffectiveShellUrl() const;
};

// $MALLEABLE_CONFIG; else $XDG_CONFIG_HOME/malleable/config.json (with
// XDG_CONFIG_HOME defaulting to ~/.config), unless only the legacy
// ~/.malleable/config.json exists (resolveConfigPath()).
base::FilePath ResolveConfigPath();

// Parses and validates `json`, read from `path`. Unknown fields and invalid
// values make the whole config invalid: returns nullopt and sets `error`.
std::optional<Config> ParseConfig(const std::string& json,
                                  const base::FilePath& path,
                                  std::string* error);

// The process's config, read once from ResolveConfigPath(); null if there is
// no file or it is invalid (logged). Blocks on the first call: call it first
// before the browser's threads start (ChromeBrowserMainExtraParts::
// PreEarlyInitialization()).
const Config* Get();

// Appends --`name`=`value` to `command_line` unless it has the switch: the
// command line wins over the config.
void AppendSwitchIfAbsent(base::CommandLine& command_line,
                          std::string_view name,
                          std::string_view value);

// Gives the browser process the config's `userDataDir` as --user-data-dir.
// The command line wins, and so does $CHROME_USER_DATA_DIR on Linux; a
// headless browser makes its own directory. ChromeMainDelegate::
// PreSandboxStartup() calls this before InitializeUserDataDir(), so the
// ProcessSingleton, Local State and every profile live in that directory, and
// a second launch finds the running browser there.
void ApplyUserDataDir(base::CommandLine& command_line);

struct LauncherTransport {
  std::string url;
  std::string secret;
  std::string control;
  std::string host_tailscale_host;
  int mcp_port = kDefaultMcpPort;
};
LauncherTransport TakeLauncherTransport();
const std::string& SyncEnvironmentToken();
// The local broker can change pairings while a profile is open. On the UI
// thread, nullopt means explicitly disconnected, "" means a local hub.
using PairingIdProvider = std::optional<std::string> (*)();
void SetLocalSyncCredentials(std::string token,
                             std::string_view account_key,
                             PairingIdProvider pairing_id);
std::optional<std::string> CurrentPairingId();

// Local recovery must outlive the bundled host's per-launch transport token.
using RecoveryKey = std::array<uint8_t, 32>;
std::optional<RecoveryKey> SyncRecoveryKey(std::string_view sync_token);

// The bearer token in `path`: a regular file, not a symlink, with mode 0600
// on POSIX, holding one line of printable ASCII. Blocks.
std::optional<std::string> ReadTokenFile(const base::FilePath& path,
                                         std::string* error);

}  // namespace malleable_config

#endif  // CHROME_BROWSER_EXECUTOR_MALLEABLE_CONFIG_MALLEABLE_CONFIG_H_
