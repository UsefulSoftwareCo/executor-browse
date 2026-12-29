// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/squishy_sidecar.h"

#include "build/build_config.h"
#if BUILDFLAG(IS_WIN)
#include "chrome/browser/executor/malleable_config/win_files.h"
#else
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include "base/files/scoped_file.h"
#include "base/posix/eintr_wrapper.h"
#endif

#include <algorithm>
#include <initializer_list>
#include <utility>
#include <vector>

#include "base/base64url.h"
#include "base/environment.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/json/json_reader.h"
#include "base/rand_util.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"

namespace squishy_shell::sidecar {

namespace {

#if BUILDFLAG(IS_WIN)
constexpr char kBinaryName[] = "sq.exe";
#else
constexpr char kBinaryName[] = "sq";
#endif

constexpr size_t kSecretBytes = 32;
constexpr size_t kTokenLength = (kSecretBytes * 8 + 5) / 6;

bool EnsurePrivateDirectory(const base::FilePath& dir) {
#if BUILDFLAG(IS_WIN)
  return malleable_win::EnsurePrivateDirectory(dir);
#else
  if (!base::CreateDirectory(dir)) {
    return false;
  }
  base::ScopedFD fd(HANDLE_EINTR(open(
      dir.value().c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)));
  struct stat st;
  return fd.is_valid() && fstat(fd.get(), &st) == 0 &&
         st.st_uid == geteuid() && fchmod(fd.get(), 0700) == 0;
#endif
}

#if BUILDFLAG(IS_POSIX)
base::ScopedFD OpenPrivateFile(const base::FilePath& path) {
  // Don't block on a FIFO or change permissions through a link.
  base::ScopedFD fd(HANDLE_EINTR(open(
      path.value().c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)));
  struct stat st;
  if (!fd.is_valid() || fstat(fd.get(), &st) != 0 || !S_ISREG(st.st_mode) ||
      st.st_uid != geteuid() || st.st_nlink != 1 || !(st.st_mode & S_IRUSR) ||
      ((st.st_mode & 07777) != 0600 && fchmod(fd.get(), 0600) != 0)) {
    return {};
  }
  return fd;
}
#endif

std::optional<std::string> ReadControlToken(const base::FilePath& path) {
#if BUILDFLAG(IS_WIN)
  auto bytes = malleable_win::ReadPrivate(path, kTokenLength);
  if (!bytes || bytes->size() != kTokenLength) {
    return std::nullopt;
  }
  const std::string& token = *bytes;
#else
  base::File file(OpenPrivateFile(path));
  std::string token(kTokenLength, '\0');
  if (!file.IsValid() || file.GetLength() != kTokenLength ||
      !file.ReadAndCheck(0, base::as_writable_byte_span(token))) {
    return std::nullopt;
  }
#endif
  // Require NewSecret's exact spelling, including zero unused bits.
  auto decoded = base::Base64UrlDecode(
      token, base::Base64UrlDecodePolicy::DISALLOW_PADDING);
  if (!decoded || decoded->size() != kSecretBytes) {
    return std::nullopt;
  }
  std::string canonical;
  base::Base64UrlEncode(*decoded, base::Base64UrlEncodePolicy::OMIT_PADDING,
                        &canonical);
  return canonical == token ? std::optional(token) : std::nullopt;
}

// Path segments and query values: never '/', '?', '%', '&' or whitespace.
bool IsIdentifier(std::string_view id, size_t max = 256) {
  return !id.empty() && id.size() <= max && std::ranges::all_of(id, [](char c) {
    return base::IsAsciiAlphaNumeric(c) ||
           std::string_view("_.:@-").contains(c);
  });
}

// One visible line of text: no control characters.
bool IsLine(std::string_view text, size_t max) {
  return !text.empty() && text.size() <= max && base::IsStringUTF8(text) &&
         std::ranges::none_of(
             text, [](unsigned char c) { return c < 0x20 || c == 0x7f; });
}

// A token-like value: printable ASCII without spaces.
bool IsCode(std::string_view code, size_t max) {
  return !code.empty() && code.size() <= max &&
         std::ranges::all_of(code, [](char c) { return c > 0x20 && c < 0x7f; });
}

base::expected<HttpCall, std::string> Fail(std::string message) {
  return base::unexpected(std::move(message));
}

HttpCall Call(std::string method,
              std::string path,
              std::optional<base::DictValue> body = base::DictValue()) {
  return HttpCall{std::move(method), std::move(path), std::move(body)};
}

// An optional `vaultIds` list of vault ids. False when present and invalid.
bool CopyVaultIds(const base::DictValue& params, base::DictValue& body) {
  const base::Value* value = params.Find("vaultIds");
  if (!value) {
    return true;
  }
  if (!value->is_list() || value->GetList().size() > 64) {
    return false;
  }
  base::ListValue ids;
  for (const base::Value& id : value->GetList()) {
    if (!id.is_string() ||
        (id.GetString() != "*" && !IsIdentifier(id.GetString(), 128))) {
      return false;
    }
    ids.Append(id.GetString());
  }
  body.Set("vaultIds", std::move(ids));
  return true;
}

base::expected<HttpCall, std::string> PairingAction(
    std::string_view action,
    const base::DictValue& params) {
  const std::string* revision = params.FindString("pairingRevision");
  if (!revision || !IsIdentifier(*revision, 64)) {
    return Fail("Review the current pairing first");
  }
  base::DictValue body;
  body.Set("pairingRevision", *revision);
  if (action == "revoke") {
    const std::string* device = params.FindString("deviceId");
    if (!device || !IsIdentifier(*device, 128)) {
      return Fail("Invalid device ID");
    }
    body.Set("deviceId", *device);
  }
  return Call("POST", base::StrCat({"hosting/", action}), std::move(body));
}

// Copies `fields` of `from` that have one of the JSON types the shell
// protocol allows for them.
void CopyFields(const base::DictValue& from,
                base::DictValue& to,
                std::initializer_list<const char*> strings,
                std::initializer_list<const char*> numbers = {},
                std::initializer_list<const char*> booleans = {}) {
  for (const char* key : strings) {
    if (const std::string* value = from.FindString(key)) {
      to.Set(key, *value);
    }
  }
  for (const char* key : numbers) {
    const base::Value* value = from.Find(key);
    if (value && (value->is_int() || value->is_double())) {
      to.Set(key, value->Clone());
    }
  }
  for (const char* key : booleans) {
    if (std::optional<bool> value = from.FindBool(key)) {
      to.Set(key, *value);
    }
  }
}

base::ListValue CopyList(const base::DictValue& from,
                         const char* key,
                         std::initializer_list<const char*> strings,
                         std::initializer_list<const char*> numbers = {},
                         std::initializer_list<const char*> booleans = {}) {
  base::ListValue list;
  if (const base::ListValue* entries = from.FindList(key)) {
    for (const base::Value& entry : *entries) {
      if (!entry.is_dict()) {
        continue;
      }
      base::DictValue item;
      CopyFields(entry.GetDict(), item, strings, numbers, booleans);
      list.Append(std::move(item));
    }
  }
  return list;
}

base::ListValue CopyPendingRequests(const base::DictValue& response) {
  base::ListValue pending;
  const auto* requests = response.FindList("pending");
  if (!requests) {
    return pending;
  }
  for (const auto& request : *requests) {
    const auto* entry = request.GetIfDict();
    if (!entry) {
      continue;
    }
    base::DictValue item;
    CopyFields(*entry, item, {"requestId", "clientName", "redirectUri"},
               {"requestedAt", "expiresAt"});
    // Filtering individual IDs could make the grant appear narrower.
    const auto* ids = entry->FindList("vaultIds");
    if (ids && !ids->empty() && std::ranges::all_of(*ids, [](const auto& id) {
          return id.is_string() &&
                 (id.GetString() == "*" || IsIdentifier(id.GetString(), 64));
        })) {
      item.Set("vaultIds", ids->Clone());
    }
    pending.Append(std::move(item));
  }
  return pending;
}

base::ListValue CopyStrings(const base::DictValue& from, const char* key) {
  base::ListValue list;
  if (const base::ListValue* entries = from.FindList(key)) {
    for (const base::Value& entry : *entries) {
      if (entry.is_string()) {
        list.Append(entry.GetString());
      }
    }
  }
  return list;
}

}  // namespace

std::optional<base::FilePath> FindBinary(
    const base::CommandLine& command,
    base::Environment& env,
    const base::FilePath& exe_dir,
    bool (*exists)(const base::FilePath&)) {
  if (command.HasSwitch(kSidecarPathSwitch)) {
    base::FilePath path = command.GetSwitchValuePath(kSidecarPathSwitch);
    return path.IsAbsolute() && exists(path) ? std::optional(path)
                                             : std::nullopt;
  }
  if (std::optional<std::string> path = env.GetVar(kSidecarPathEnv);
      path && !path->empty()) {
    base::FilePath file = base::FilePath::FromUTF8Unsafe(*path);
    return file.IsAbsolute() && exists(file) ? std::optional(file)
                                             : std::nullopt;
  }
  return FindBundledBinary(exe_dir, exists);
}

std::optional<base::FilePath> FindBundledBinary(
    const base::FilePath& exe_dir,
    bool (*exists)(const base::FilePath&)) {
  std::vector<base::FilePath> candidates;
#if BUILDFLAG(IS_MAC)
  // macos-package-notarize.sh signs sq in the outer app's Contents/Helpers.
  candidates.push_back(
      exe_dir.DirName().AppendASCII("Helpers").AppendASCII(kBinaryName));
  candidates.push_back(exe_dir.AppendASCII(kBinaryName));
  candidates.push_back(
      exe_dir.DirName().AppendASCII("Resources").AppendASCII(kBinaryName));
#else
  candidates.push_back(exe_dir.AppendASCII(kBinaryName));
  candidates.push_back(
      exe_dir.AppendASCII("resources").AppendASCII(kBinaryName));
#endif
  for (const base::FilePath& candidate : candidates) {
    if (exists(candidate)) {
      return candidate;
    }
  }
  return std::nullopt;
}

std::optional<int> Port(const base::CommandLine& command,
                        base::Environment& env) {
  std::string raw;
  if (command.HasSwitch(kSidecarPortSwitch)) {
    raw = command.GetSwitchValueASCII(kSidecarPortSwitch);
  } else if (std::optional<std::string> value = env.GetVar(kSidecarPortEnv);
             value && !value->empty()) {
    raw = *value;
  } else {
    return kDefaultPort;
  }
  int port;
  if (!base::StringToInt(raw, &port) || port < 1 || port > 65535) {
    return std::nullopt;
  }
  return port;
}

base::FilePath DataDir(const base::CommandLine& command,
                       base::Environment& env,
                       const base::FilePath& user_data_dir) {
  base::FilePath dir;
  if (command.HasSwitch(kSidecarDataDirSwitch)) {
    dir = command.GetSwitchValuePath(kSidecarDataDirSwitch);
  } else if (std::optional<std::string> value = env.GetVar(kSidecarDataDirEnv);
             value && !value->empty()) {
    dir = base::FilePath::FromUTF8Unsafe(*value);
  } else if (!user_data_dir.empty()) {
    dir = user_data_dir.AppendASCII("squishy");
  }
  return dir.IsAbsolute() && !dir.ReferencesParent() ? dir : base::FilePath();
}

base::CommandLine ServeCommand(const base::FilePath& binary,
                               const base::FilePath& data_dir,
                               int port,
                               const base::FilePath& token_file) {
  // The subcommand, then its options as separate `--name value` arguments,
  // exactly as documented (a path with spaces stays one argument).
  base::CommandLine command(binary);
  command.AppendArg("serve");
  command.AppendArg("--sidecar");
  command.AppendArg("--data-dir");
  command.AppendArgPath(data_dir);
  command.AppendArg("--port");
  command.AppendArg(base::NumberToString(port));
  command.AppendArg("--control-token-file");
  command.AppendArgPath(token_file);
  command.AppendArg("--no-browser");
  return command;
}

std::string NewSecret() {
  std::string secret;
  base::Base64UrlEncode(base::RandBytesAsVector(kSecretBytes),
                        base::Base64UrlEncodePolicy::OMIT_PADDING, &secret);
  return secret;
}

bool WritePrivateFile(const base::FilePath& path, std::string_view secret) {
  if (!EnsurePrivateDirectory(path.DirName())) {
    return false;
  }
#if BUILDFLAG(IS_WIN)
  // ReplaceFile can inherit the destination ACL. Never use an untrusted
  // entry as the destination. DeleteFileW removes a link itself.
  if (malleable_win::Inspect(path) == malleable_win::Entry::kUntrusted &&
      !DeleteFileW(path.value().c_str())) {
    return false;
  }
#endif
  // ImportantFileWriter writes a 0600 temporary file and renames it.
  if (!base::ImportantFileWriter::WriteFileAtomically(path, secret)) {
    return false;
  }
#if BUILDFLAG(IS_POSIX)
  return OpenPrivateFile(path).is_valid();
#else
  return malleable_win::Inspect(path) == malleable_win::Entry::kPrivate;
#endif
}

std::optional<std::string> LoadOrCreateControlToken(
    const base::FilePath& data_dir) {
  if (!EnsurePrivateDirectory(data_dir)) {
    return std::nullopt;
  }
  const auto path = data_dir.AppendASCII(kControlTokenFile);
  if (auto token = ReadControlToken(path)) {
    return token;
  }
  auto token = NewSecret();
  if (!WritePrivateFile(path, token)) {
    return std::nullopt;
  }
  return token;
}

std::optional<std::string> LoadOrCreateRecoveryKey(
    const base::FilePath& data_dir) {
  const base::FilePath path = data_dir.AppendASCII(kRecoveryKeyFile);
  std::string key;
  if (base::ReadFileToStringWithMaxSize(path, &key, 1024)) {
    key = std::string(base::TrimWhitespaceASCII(key, base::TRIM_ALL));
#if BUILDFLAG(IS_POSIX)
    int mode = 0;
    if (!base::GetPosixFilePermissions(path, &mode) || (mode & 0077)) {
      return std::nullopt;
    }
#endif
    if (key.size() >= 32) {
      return key;
    }
  }
  key = NewSecret();
  if (!WritePrivateFile(path, key)) {
    return std::nullopt;
  }
  return key;
}

GURL BaseUrl(int port) {
  return GURL(
      base::StrCat({"http://127.0.0.1:", base::NumberToString(port), "/"}));
}

GURL SyncUrl(int port) {
  return GURL(base::StrCat(
      {"ws://127.0.0.1:", base::NumberToString(port), "/v1/client/ws"}));
}

base::expected<HttpCall, std::string> Translate(std::string_view method,
                                                const base::DictValue& params) {
  if (method == "hosting.getStatus") {
    return Call("GET", "hosting/status", std::nullopt);
  }
  if (method == "hosting.setEnabled") {
    std::optional<bool> enabled = params.FindBool("enabled");
    if (!enabled) {
      return Fail("enabled must be boolean");
    }
    return Call("POST", "hosting/enabled",
                base::DictValue().Set("enabled", *enabled));
  }
  if (method == "hosting.stop") {
    return Call("POST", "hosting/stop");
  }
  if (method == "hosting.setLocalSites") {
    base::DictValue body;
    if (const base::Value* google = params.Find("google")) {
      if (!google->is_bool()) {
        return Fail("google must be boolean");
      }
      body.Set("google", google->GetBool());
    }
    if (const base::Value* sites = params.Find("sites")) {
      if (!sites->is_list() ||
          !std::ranges::all_of(sites->GetList(), &base::Value::is_string)) {
        return Fail("sites must be a list of names");
      }
      body.Set("sites", sites->Clone());
    }
    return Call("POST", "hosting/local-sites", std::move(body));
  }
  if (method == "hosting.pair") {
    base::DictValue body;
    if (!CopyVaultIds(params, body)) {
      return Fail("Invalid vaults");
    }
    return Call("POST", "hosting/pair", std::move(body));
  }
  if (method == "hosting.connect") {
    const std::string* code = params.FindString("code");
    if (!code || !IsCode(*code, 4096)) {
      return Fail("Invalid pairing code");
    }
    return Call("POST", "hosting/connect",
                base::DictValue().Set("code", *code));
  }
  if (method == "hosting.disconnect") {
    return PairingAction("disconnect", params);
  }
  if (method == "hosting.restore") {
    return PairingAction("restore", params);
  }
  if (method == "hosting.revoke") {
    return PairingAction("revoke", params);
  }
  if (method == "agentAccess.listClients") {
    const std::optional<int> offset = params.FindInt("offset");
    const std::optional<bool> active = params.FindBool("activeOnly");
    if ((params.contains("offset") && (!offset || *offset < 0)) ||
        (params.contains("activeOnly") && !active)) {
      return Fail("Invalid client list parameters");
    }
    std::string path = "agent-access/clients";
    if (offset || active.value_or(false)) {
      path += "?offset=" + base::NumberToString(offset.value_or(0));
      if (active.value_or(false)) {
        path += "&activeOnly=true";
      }
    }
    return Call("GET", std::move(path), std::nullopt);
  }
  if (method == "agentAccess.approveRequest" ||
      method == "agentAccess.denyRequest") {
    const std::string* id = params.FindString("requestId");
    if (!id || !IsIdentifier(*id)) {
      return Fail("Invalid identifier");
    }
    return Call("POST", base::StrCat({"agent-access/requests/", *id,
                                      method == "agentAccess.approveRequest"
                                          ? "/approve"
                                          : "/deny"}));
  }
  if (method == "agentAccess.createHeadlessToken") {
    const std::string* name = params.FindString("name");
    if (!name || !IsLine(*name, 256)) {
      return Fail("Invalid client name");
    }
    base::DictValue body;
    body.Set("name", *name);
    if (!CopyVaultIds(params, body)) {
      return Fail("Invalid vaults");
    }
    return Call("POST", "agent-access/tokens", std::move(body));
  }
  if (method == "agentAccess.revokeClient") {
    const std::string* id = params.FindString("clientId");
    if (!id || !IsIdentifier(*id)) {
      return Fail("Invalid identifier");
    }
    return Call("POST",
                base::StrCat({"agent-access/clients/", *id, "/revoke"}));
  }
  if (method == "vaults.list") {
    return Call("GET", "vaults", std::nullopt);
  }
  if (method == "vaults.create") {
    const std::string* name = params.FindString("name");
    if (!name || !IsLine(*name, 128)) {
      return Fail("Invalid vault name");
    }
    base::DictValue body;
    body.Set("name", *name);
    if (params.contains("color")) {
      const std::string* color = params.FindString("color");
      if (!color || !IsCode(*color, 32)) {
        return Fail("Invalid vault color");
      }
      body.Set("color", *color);
    }
    if (params.contains("vaultId")) {
      const std::string* id = params.FindString("vaultId");
      if (!id || !IsIdentifier(*id, 128)) {
        return Fail("Invalid vault ID");
      }
      body.Set("vaultId", *id);
    }
    return Call("POST", "vaults", std::move(body));
  }
  if (method == "vaults.bindContext") {
    const std::string* context = params.FindString("contextId");
    const std::string* vault = params.FindString("vaultId");
    if (!context || !IsIdentifier(*context, 128) || !vault ||
        !IsIdentifier(*vault, 128)) {
      return Fail("Invalid context or vault");
    }
    base::DictValue body;
    body.Set("contextId", *context);
    body.Set("vaultId", *vault);
    if (params.contains("instanceId")) {
      const auto* instance = params.FindString("instanceId");
      if (!instance || !IsIdentifier(*instance, 128)) {
        return Fail("Invalid identity instance");
      }
      body.Set("instanceId", *instance);
    }
    return Call("PATCH", "vaults", std::move(body));
  }
  if (method == "conflicts.list") {
    std::string path = "conflicts";
    if (params.contains("vaultId")) {
      const std::string* vault = params.FindString("vaultId");
      if (!vault || !IsIdentifier(*vault, 128)) {
        return Fail("Invalid vault ID");
      }
      path += "?vaultId=" + *vault;
    }
    return Call("GET", std::move(path), std::nullopt);
  }
  if (method == "conflicts.restore" || method == "conflicts.dismiss") {
    const std::string* id = params.FindString("conflictId");
    if (!id || !IsIdentifier(*id)) {
      return Fail("Invalid conflict ID");
    }
    return Call("POST",
                base::StrCat(
                    {"conflicts/", *id,
                     method == "conflicts.restore" ? "/restore" : "/dismiss"}));
  }
  return Fail("Unknown method");
}

base::expected<base::DictValue, std::string> PublicReply(
    std::string_view method,
    const base::DictValue& response) {
  base::DictValue result;
  if (method == "hosting.getStatus") {
    CopyFields(
        response, result,
        {"deviceId", "pairingCodeId", "pairingRevision", "nodeId"},
        {"mcpPort", "crashes", "lastStartedAt"},
        {"enabled", "running", "localBackendRunning", "transportReady",
         "cookieEncryptionAvailable", "repairRequired", "remoteOnline",
         "remoteRejected", "restoreRequired", "pairingActive", "irohOnline"});
    if (const base::DictValue* local = response.FindDict("localSites")) {
      result.Set("localSites",
                 base::DictValue()
                     .Set("google", local->FindBool("google").value_or(false))
                     .Set("sites", CopyStrings(*local, "sites")));
    }
    if (response.contains("boundSites")) {
      result.Set("boundSites", CopyStrings(response, "boundSites"));
    }
    if (response.contains("pairedDevices")) {
      result.Set("pairedDevices",
                 CopyList(response, "pairedDevices", {"deviceId", "address"}));
    }
    base::ListValue devices;
    for (base::Value& device :
         CopyList(response, "connectedDevices", {"deviceId", "role"},
                  {"lastSeenAt"}, {"online"})) {
      const std::string* role = device.GetDict().FindString("role");
      if (device.GetDict().FindString("deviceId") && role &&
          (*role == "interactive" || *role == "headless")) {
        device.GetDict().Set(
            "online", device.GetDict().FindBool("online").value_or(false));
        devices.Append(std::move(device));
      }
    }
    result.Set("connectedDevices", std::move(devices));
    return result;
  }
  if (method == "hosting.pair") {
    CopyFields(response, result, {"host", "code", "pairingCodeId"});
    return result;
  }
  if (method == "agentAccess.listClients") {
    CopyFields(response, result, {}, {"offset", "total"}, {"hasMore"});
    result.Set("clients",
               CopyList(response, "clients", {"id", "name", "kind", "scope"},
                        {"createdAt", "lastUsedAt", "revokedAt", "expiresAt"}));
    result.Set("pending", CopyPendingRequests(response));
    return result;
  }
  if (method == "agentAccess.createHeadlessToken") {
    CopyFields(response, result, {"clientId", "name", "token"}, {"createdAt"});
    if (response.contains("vaultIds")) {
      result.Set("vaultIds", CopyStrings(response, "vaultIds"));
    }
    return result;
  }
  if (method == "vaults.list") {
    result.Set("vaults",
               CopyList(response, "vaults", {"vaultId", "instanceId", "name", "color"},
                        {"createdAt"}, {"isDefault"}));
    result.Set("bindings",
               CopyList(response, "bindings", {"contextId", "vaultId"}));
    return result;
  }
  if (method == "vaults.create") {
    constexpr char kInvalidReply[] =
        "Could not verify the new Identity. Check the list before retrying.";
    const auto* vault = response.FindDict("vault");
    if (!vault || response.FindBool("ok") != true) {
      return base::unexpected(kInvalidReply);
    }
    CopyFields(*vault, result, {"vaultId", "instanceId", "name", "color"},
               {"createdAt"}, {"isDefault"});
    const auto* id = result.FindString("vaultId");
    const auto* name = result.FindString("name");
    const auto* color = result.FindString("color");
    const auto* instance = result.FindString("instanceId");
    if (!id || !IsIdentifier(*id, 128) || !name || !IsLine(*name, 128) ||
        !color || !IsCode(*color, 32) ||
        (vault->contains("instanceId") &&
         (!instance || !IsIdentifier(*instance, 128))) ||
        (vault->contains("createdAt") && !result.contains("createdAt")) ||
        (vault->contains("isDefault") && !result.contains("isDefault"))) {
      return base::unexpected(kInvalidReply);
    }
    return result;
  }
  if (method == "conflicts.list") {
    result.Set("conflicts",
               CopyList(response, "conflicts",
                        {"conflictId", "vaultId", "siteKey", "winnerNodeId",
                         "loserNodeId", "deviceName"},
                        {"winnerEpoch", "loserEpoch", "detectedAt"}));
    return result;
  }
  // Mutations answer {ok} (approve also its clientId).
  result.Set("ok", response.FindBool("ok").value_or(true));
  if (method == "vaults.bindContext") {
    if (const auto* vault = response.FindDict("vault")) {
      CopyFields(*vault, result, {"instanceId"});
    }
  }
  if (method == "agentAccess.approveRequest") {
    CopyFields(response, result, {"clientId"});
  }
  return result;
}

std::string PublicError(std::string_view body) {
  std::optional<base::DictValue> json =
      base::JSONReader::ReadDict(body, base::JSON_PARSE_RFC);
  const std::string* message = nullptr;
  if (json) {
    message = json->FindString("error");
    if (!message) {
      message = json->FindString("message");
    }
  }
  std::string_view text = message
                              ? std::string_view(*message)
                              : base::TrimWhitespaceASCII(body, base::TRIM_ALL);
  // One short line of plain text, so the user sees exactly why a request
  // failed; a raw page, binary data or a stack trace never reaches the page.
  return IsLine(text, 256) && text.find('<') == std::string_view::npos
             ? std::string(text)
             : std::string();
}

}  // namespace squishy_shell::sidecar
