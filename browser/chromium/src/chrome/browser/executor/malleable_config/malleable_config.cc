// Copyright 2026 The Malleable Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/malleable_config/malleable_config.h"

#include <fcntl.h>
#include <sys/stat.h>

#include <algorithm>
#include <set>
#include <string_view>
#include <utility>

#include "base/command_line.h"
#include "base/containers/span.h"
#include "base/environment.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/files/scoped_file.h"
#include "base/json/json_reader.h"
#include "base/logging.h"
#include "base/no_destructor.h"
#include "build/build_config.h"
#if BUILDFLAG(IS_POSIX)
#include "base/posix/eintr_wrapper.h"
#endif
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/values.h"
#include "crypto/kdf.h"
#include "url/url_constants.h"

#if BUILDFLAG(IS_WIN)
#include "chrome/browser/executor/malleable_config/win_files.h"
#endif

namespace malleable_config {

namespace {

constexpr char kConfigEnv[] = "MALLEABLE_CONFIG";
constexpr char kXdgConfigHomeEnv[] = "XDG_CONFIG_HOME";
#if BUILDFLAG(IS_LINUX)
// InitializeUserDataDir() reads it when there is no --user-data-dir.
constexpr char kChromeUserDataDirEnv[] = "CHROME_USER_DATA_DIR";
#endif
constexpr char kUserDataDirSwitch[] = "user-data-dir";
constexpr int kDefaultShellPort = 7535;
// A token file holds one line; anything larger is not one.
constexpr size_t kMaxTokenFileSize = 64 * 1024;

bool IsWordChar(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9') || c == '_';
}

bool IsPrintableAscii(char c) {
  return c >= '!' && c <= '~';
}

// isUrl(): `scheme://` then printable ASCII only, a valid URL of an allowed
// scheme, and no credentials in it.
std::optional<GURL> ParseUrl(const base::Value& value, bool sync) {
  const std::string* text = value.GetIfString();
  if (!text) {
    return std::nullopt;
  }
  const size_t separator = text->find("://");
  if (separator == std::string::npos || separator == 0 ||
      separator + 3 == text->size() ||
      !std::all_of(text->begin(), text->begin() + separator, IsWordChar) ||
      !std::all_of(text->begin() + separator + 3, text->end(),
                   IsPrintableAscii)) {
    return std::nullopt;
  }
  GURL url(*text);
  if (!url.is_valid() || url.has_username() || url.has_password()) {
    return std::nullopt;
  }
  const bool http = url.SchemeIsHTTPOrHTTPS();
  const bool socket = url.SchemeIsWSOrWSS();
  if (!http && !(sync && socket)) {
    return std::nullopt;
  }
  return url;
}

std::optional<std::vector<std::string>> ParseCapabilities(
    const base::Value& value) {
  const base::ListValue* list = value.GetIfList();
  if (!list) {
    return std::nullopt;
  }
  std::vector<std::string> capabilities;
  std::set<std::string_view> seen;
  for (const base::Value& entry : *list) {
    const std::string* name = entry.GetIfString();
    if (!name || !std::ranges::contains(kShellCapabilities, *name) ||
        !seen.insert(*name).second) {
      return std::nullopt;
    }
    capabilities.push_back(*name);
  }
  return capabilities;
}

std::optional<int> ParsePort(const base::Value& value) {
  if (!value.is_int() && !value.is_double()) {
    return std::nullopt;
  }
  const double port = value.GetDouble();
  if (port < 1 || port > 65535 || port != static_cast<int>(port)) {
    return std::nullopt;
  }
  return static_cast<int>(port);
}

// A path field: not empty, not only whitespace, no NUL.
const std::string* GetPathString(const base::Value& value) {
  const std::string* text = value.GetIfString();
  if (!text ||
      std::none_of(text->begin(), text->end(),
                   [](char c) { return !base::IsAsciiWhitespace(c); }) ||
      std::ranges::contains(*text, '\0')) {
    return nullptr;
  }
  return text;
}

// `~` or `~/...` is under the home directory (`~user` is not supported); any
// other relative path is relative to the config file's directory.
std::optional<base::FilePath> ParseUserDataDir(const base::Value& value,
                                               const base::FilePath& path) {
  const std::string* text = GetPathString(value);
  if (!text) {
    return std::nullopt;
  }
  std::string_view rest = *text;
  if (rest.starts_with('~')) {
    rest.remove_prefix(1);
    if (!rest.empty() && rest.front() != '/') {
      return std::nullopt;
    }
    while (rest.starts_with('/')) {
      rest.remove_prefix(1);
    }
    const base::FilePath home = base::GetHomeDir();
    return rest.empty() ? home
                        : home.Append(base::FilePath::FromUTF8Unsafe(rest));
  }
  const auto dir = base::FilePath::FromUTF8Unsafe(*text);
  return dir.IsAbsolute() ? dir : path.DirName().Append(dir);
}

bool IsTailscaleHost(std::string_view host) {
  if (host.empty() || host.size() > 253) {
    return false;
  }
  if (host.contains(':')) {
    return std::ranges::all_of(
               host, [](char c) { return base::IsHexDigit(c) || c == ':'; }) &&
           GURL(base::StrCat({"http://[", host, "]/"})).HostIsIPAddress();
  }
  if (!std::ranges::any_of(host,
                           [](char c) { return base::IsAsciiAlpha(c); })) {
    return std::ranges::count(host, '.') == 3 &&
           std::ranges::all_of(
               host,
               [](char c) { return base::IsAsciiDigit(c) || c == '.'; }) &&
           !host.ends_with('.') &&
           GURL(base::StrCat({"http://", host, "/"})).HostIsIPAddress();
  }
  if (host.ends_with('.')) {
    host.remove_suffix(1);
  }
  for (auto label : base::SplitStringPiece(host, ".", base::KEEP_WHITESPACE,
                                           base::SPLIT_WANT_ALL)) {
    if (label.empty() || label.size() > 63 || label.front() == '-' ||
        label.back() == '-' || !std::ranges::all_of(label, [](char c) {
          return base::IsAsciiAlphaNumeric(c) || c == '-';
        })) {
      return false;
    }
  }
  return true;
}

bool IsDeviceId(const std::string& id) {
  return !id.empty() && id.size() <= 128 &&
         std::all_of(id.begin(), id.end(), [](char c) {
           return IsWordChar(c) || c == '.' || c == ':' || c == '@' ||
                  c == '-';
         });
}

}  // namespace

Config::Config() = default;
Config::Config(const Config&) = default;
Config& Config::operator=(const Config&) = default;
Config::~Config() = default;

GURL Config::EffectiveShellUrl() const {
  if (shell_url) {
    return *shell_url;
  }
  return GURL(base::StrCat(
      {"http://127.0.0.1:",
       base::NumberToString(shell_port.value_or(kDefaultShellPort))}));
}

base::FilePath ResolveConfigPath() {
  std::unique_ptr<base::Environment> env = base::Environment::Create();
  const std::string explicit_path = env->GetVar(kConfigEnv).value_or("");
  if (!explicit_path.empty()) {
#if BUILDFLAG(IS_WIN)
    return base::MakeAbsoluteFilePath(
        base::FilePath::FromUTF8Unsafe(explicit_path));
#else
    return base::MakeAbsoluteFilePathNoResolveSymbolicLinks(
               base::FilePath::FromUTF8Unsafe(explicit_path))
        .value_or(base::FilePath::FromUTF8Unsafe(explicit_path));
#endif
  }
  const base::FilePath home = base::GetHomeDir();
  const std::string xdg = env->GetVar(kXdgConfigHomeEnv).value_or("");
  const base::FilePath preferred =
      (xdg.empty() ? home.AppendASCII(".config")
                   : base::FilePath::FromUTF8Unsafe(xdg))
          .AppendASCII("malleable")
          .AppendASCII("config.json");
  const base::FilePath legacy =
      home.AppendASCII(".malleable").AppendASCII("config.json");
  return !base::PathExists(preferred) && base::PathExists(legacy) ? legacy
                                                                  : preferred;
}

std::optional<Config> ParseConfig(const std::string& json,
                                  const base::FilePath& path,
                                  std::string* error) {
  base::JSONReader::Result parsed =
      base::JSONReader::ReadAndReturnValueWithError(json, base::JSON_PARSE_RFC);
  if (!parsed.has_value()) {
    *error = "invalid JSON: " + parsed.error().ToString();
    return std::nullopt;
  }
  const base::DictValue* dict = parsed->GetIfDict();
  if (!dict) {
    *error = "expected a config object";
    return std::nullopt;
  }
  Config config;
  config.path = path;
  for (const auto [key, value] : *dict) {
    bool valid = false;
    if (key == "capabilities") {
      config.capabilities = ParseCapabilities(value);
      valid = config.capabilities.has_value();
    } else if (key == "shellUrl") {
      config.shell_url = ParseUrl(value, /*sync=*/false);
      valid = config.shell_url.has_value();
    } else if (key == "fallbackUrl") {
      config.fallback_url = ParseUrl(value, /*sync=*/false);
      valid = config.fallback_url.has_value();
    } else if (key == "syncUrl") {
      config.sync_url = ParseUrl(value, /*sync=*/true);
      valid = config.sync_url.has_value();
    } else if (key == "shellPort") {
      config.shell_port = ParsePort(value);
      valid = config.shell_port.has_value();
    } else if (key == "syncTokenFile") {
      const std::string* file = GetPathString(value);
      valid = file != nullptr;
      if (valid) {
        const auto token_path = base::FilePath::FromUTF8Unsafe(*file);
        config.sync_token_file = token_path.IsAbsolute()
                                     ? token_path
                                     : path.DirName().Append(token_path);
      }
    } else if (key == "deviceId") {
      const std::string* id = value.GetIfString();
      valid = id && IsDeviceId(*id);
      if (valid) {
        config.device_id = *id;
      }
    } else if (key == "deviceRole") {
      const std::string* role = value.GetIfString();
      valid = role && (*role == "interactive" || *role == "headless");
      if (valid) {
        config.device_role = *role;
      }
    } else if (key == "userDataDir") {
      config.user_data_dir = ParseUserDataDir(value, path);
      valid = config.user_data_dir.has_value();
    } else if (key == "hostEnabled") {
      config.host_enabled = value.GetIfBool();
      valid = config.host_enabled.has_value();
    } else if (key == "mcpPort") {
      if (auto port = ParsePort(value)) {
        config.mcp_port = *port;
        valid = true;
      }
    } else if (key == "hostTailscaleHost") {
      if (value.is_string() && IsTailscaleHost(value.GetString())) {
        config.host_tailscale_host = value.GetString();
        valid = true;
      }
    } else if (key == "uiOverrideDir") {
      config.ui_override_dir = ParseUserDataDir(value, path);
      valid = config.ui_override_dir.has_value();
    } else if (key == "osMode") {
      valid = value.is_bool();
      if (valid) {
        config.os_mode = value.GetBool();
      }
    } else {
      *error = "unknown config field: " + key;
      return std::nullopt;
    }
    if (!valid) {
      *error = "invalid config field: " + key;
      return std::nullopt;
    }
  }
  return config;
}

const Config* Get() {
  static const base::NoDestructor<std::optional<Config>> config([] {
    const base::FilePath path = ResolveConfigPath();
    if (!base::PathExists(path)) {
      // No file: every switch keeps its built-in default.
      return std::optional<Config>();
    }
    std::string json;
    if (!base::ReadFileToString(path, &json)) {
      LOG(ERROR) << "Executor Browse config " << path << " cannot be read";
      return std::optional<Config>();
    }
    std::string error;
    std::optional<Config> parsed = ParseConfig(json, path, &error);
    if (!parsed) {
      LOG(ERROR) << "Executor Browse config " << path << " ignored: " << error;
    }
    return parsed;
  }());
  return config->has_value() ? &config->value() : nullptr;
}

void AppendSwitchIfAbsent(base::CommandLine& command_line,
                          std::string_view name,
                          std::string_view value) {
  if (!command_line.HasSwitch(name)) {
    command_line.AppendSwitchASCII(name, value);
  }
}

namespace {
PairingIdProvider pairing_provider = nullptr;
std::string& EnvironmentToken() {
  static base::NoDestructor<std::string> token;
  return *token;
}
std::optional<RecoveryKey>& LocalRecoveryKey() {
  static std::optional<RecoveryKey> key;
  return key;
}
RecoveryKey DeriveKey(std::string_view secret) {
  // This label must stay stable to recover data written by earlier versions.
  constexpr std::string_view purpose = "Squishy Browser sync recovery v1";
  return crypto::kdf::Hkdf<32>(crypto::hash::kSha256,
                               base::as_byte_span(secret), {},
                               base::as_byte_span(purpose));
}
LauncherTransport& Transport() {
  static base::NoDestructor<LauncherTransport> transport;
  return *transport;
}
}  // namespace
const std::string& SyncEnvironmentToken() {
  return EnvironmentToken();
}
void SetLocalSyncCredentials(std::string token,
                             std::string_view account_key,
                             PairingIdProvider pairing_id) {
  EnvironmentToken() = std::move(token);
  LocalRecoveryKey() = DeriveKey(account_key);
  pairing_provider = pairing_id;
}
std::optional<std::string> CurrentPairingId() {
  return pairing_provider ? pairing_provider() : std::string();
}
std::optional<RecoveryKey> SyncRecoveryKey(std::string_view sync_token) {
  if (LocalRecoveryKey() || sync_token.empty()) {
    return LocalRecoveryKey();
  }
  // A standalone sync client authenticates directly with its configured hub.
  return DeriveKey(sync_token);
}
LauncherTransport TakeLauncherTransport() {
  return std::exchange(Transport(), LauncherTransport());
}
void ApplyUserDataDir(base::CommandLine& command_line) {
  // Before zygote or any other child is launched, even with --user-data-dir.
  auto env = base::Environment::Create();
  auto take = [&](base::cstring_view name) {
    auto value = env->GetVar(name).value_or("");
    env->UnSetVar(name);
    return value;
  };
  EnvironmentToken() = take("MALLEABLE_SYNC_TOKEN");
  Transport() = {take("SQUISHY_HOST_URL"), take("SQUISHY_HOST_SECRET"),
                 take("SQUISHY_CONTROL_TOKEN"),
                 take("SQUISHY_HOST_TAILSCALE_HOST")};
  const Config* config = Get();
  auto& host = Transport().host_tailscale_host;
  if (host.empty()) {
    if (config && config->host_tailscale_host) {
      host = *config->host_tailscale_host;
    }
  } else if (!IsTailscaleHost(host)) {
    LOG(ERROR) << "Ignoring invalid SQUISHY_HOST_TAILSCALE_HOST";
    host.clear();
  }
  // The launcher chooses where its control token may be sent. A config
  // change after launch must never redirect the token to another listener.
  const std::string port = take("SQUISHY_MCP_PORT");
  if (!port.empty()) {
    int parsed;
    if (base::StringToInt(port, &parsed) && parsed >= 1 && parsed <= 65535) {
      Transport().mcp_port = parsed;
    } else {
      LOG(ERROR) << "Invalid SQUISHY_MCP_PORT, launcher control disabled";
      Transport().control.clear();
    }
  } else if (config && Transport().control.empty()) {
    Transport().mcp_port = config->mcp_port;
  }
  if (command_line.HasSwitch(kUserDataDirSwitch) ||
      command_line.HasSwitch("headless")) {
    return;
  }
#if BUILDFLAG(IS_LINUX)
  if (!base::Environment::Create()
           ->GetVar(kChromeUserDataDirEnv)
           .value_or("")
           .empty()) {
    return;
  }
#endif
  if (config && config->user_data_dir) {
    command_line.AppendSwitchPath(kUserDataDirSwitch, *config->user_data_dir);
  }
}

std::optional<std::string> ReadTokenFile(const base::FilePath& path,
                                         std::string* error) {
#if BUILDFLAG(IS_WIN)
  auto bytes = malleable_win::ReadPrivate(path, kMaxTokenFileSize);
  if (!bytes) {
    *error = "expected a private token file: " + path.AsUTF8Unsafe();
    return std::nullopt;
  }
  auto token = std::move(*bytes);
#else
  base::ScopedFD fd(HANDLE_EINTR(
      open(path.value().c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)));
  if (!fd.is_valid()) {
    *error = "cannot open " + path.value();
    return std::nullopt;
  }
  struct stat info;
  if (fstat(fd.get(), &info) != 0 || !S_ISREG(info.st_mode) ||
      (info.st_mode & 0777) != 0600) {
    *error = path.value() + " must be a regular file with mode 0600";
    return std::nullopt;
  }
  if (info.st_size < 0 ||
      static_cast<size_t>(info.st_size) > kMaxTokenFileSize) {
    *error = path.value() + " is too large for a token";
    return std::nullopt;
  }
  base::File file(std::move(fd));
  std::string token(static_cast<size_t>(info.st_size), '\0');
  std::optional<size_t> read =
      file.ReadAtCurrentPos(base::as_writable_byte_span(token));
  if (!read || *read != token.size()) {
    *error = "cannot read " + path.value();
    return std::nullopt;
  }
#endif
  // One line: a trailing \n or \r\n is not part of the token.
  if (token.ends_with("\r\n")) {
    token.resize(token.size() - 2);
  } else if (token.ends_with('\n')) {
    token.pop_back();
  }
  if (token.empty() ||
      !std::all_of(token.begin(), token.end(), IsPrintableAscii)) {
    *error = path.AsUTF8Unsafe() + " holds no valid token";
    return std::nullopt;
  }
  return token;
}

}  // namespace malleable_config
