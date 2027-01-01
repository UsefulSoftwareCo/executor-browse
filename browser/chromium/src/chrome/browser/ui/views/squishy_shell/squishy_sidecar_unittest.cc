// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/squishy_sidecar.h"

#include "build/build_config.h"
#if BUILDFLAG(IS_POSIX)
#include <sys/stat.h>
#include <unistd.h>
#endif

#include <map>
#include <set>
#include <string>
#include <vector>

#include "base/base64url.h"
#include "base/environment.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/json/json_reader.h"
#include "base/no_destructor.h"
#include "testing/gtest/include/gtest/gtest.h"

#if BUILDFLAG(IS_MAC)
#include "base/base_paths.h"
#include "base/scoped_environment_variable_override.h"
#include "base/test/scoped_path_override.h"
#include "chrome/browser/ui/views/squishy_shell/host_startup.h"
#endif

namespace squishy_shell::sidecar {
namespace {

// A fake environment, so tests never read or change the real one.
class FakeEnvironment : public base::Environment {
 public:
  std::optional<std::string> GetVar(base::cstring_view name) override {
    auto it = vars_.find(std::string(name));
    return it == vars_.end() ? std::nullopt : std::optional(it->second);
  }
  bool SetVar(base::cstring_view name, const std::string& value) override {
    vars_[std::string(name)] = value;
    return true;
  }
  bool UnSetVar(base::cstring_view name) override {
    return vars_.erase(std::string(name)) > 0;
  }

 private:
  std::map<std::string, std::string> vars_;
};

std::set<base::FilePath>& Files() {
  static base::NoDestructor<std::set<base::FilePath>> files;
  return *files;
}
bool FakeExists(const base::FilePath& path) {
  return Files().contains(path);
}

base::FilePath Abs(const char* path) {
#if BUILDFLAG(IS_WIN)
  return base::FilePath::FromUTF8Unsafe(std::string("C:") + path);
#else
  return base::FilePath::FromUTF8Unsafe(path);
#endif
}

base::DictValue Json(std::string_view text) {
  return base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC).value();
}

HttpCall Ok(std::string_view method, std::string_view params = "{}") {
  auto call = Translate(method, Json(params));
  EXPECT_TRUE(call.has_value())
      << method << ": " << (call.has_value() ? "" : call.error());
  return call.has_value() ? std::move(*call) : HttpCall{};
}

std::string Err(std::string_view method, std::string_view params) {
  auto call = Translate(method, Json(params));
  EXPECT_FALSE(call.has_value()) << method << " accepted " << params;
  return call.has_value() ? std::string() : call.error();
}

TEST(SquishySidecar, FindsTheBundledBinary) {
  Files().clear();
  FakeEnvironment env;
  base::CommandLine command(base::CommandLine::NO_PROGRAM);
#if BUILDFLAG(IS_MAC)
  const base::FilePath exe = Abs("/A.app/Contents/MacOS");
  const base::FilePath resources = Abs("/A.app/Contents/Resources/sq");
  const base::FilePath beside = exe.AppendASCII("sq");
#elif BUILDFLAG(IS_WIN)
  const base::FilePath exe = Abs("/Executor Browse");
  const base::FilePath resources = exe.AppendASCII("resources\\sq.exe");
  const base::FilePath beside = exe.AppendASCII("sq.exe");
#else
  const base::FilePath exe = Abs("/opt/squishy");
  const base::FilePath resources = exe.AppendASCII("resources/sq");
  const base::FilePath beside = exe.AppendASCII("sq");
#endif
  EXPECT_FALSE(FindBinary(command, env, exe, &FakeExists));
  Files().insert(resources);
  EXPECT_EQ(resources, FindBinary(command, env, exe, &FakeExists));
  EXPECT_EQ(resources, FindBundledBinary(exe, &FakeExists));
  Files().insert(beside);
  EXPECT_EQ(beside, FindBinary(command, env, exe, &FakeExists));

  // $SQ_BIN, then the switch, win; relative paths never do.
  const base::FilePath dev = Abs("/dev/sq");
  Files().insert(dev);
  env.SetVar(kSidecarPathEnv, dev.AsUTF8Unsafe());
  EXPECT_EQ(dev, FindBinary(command, env, exe, &FakeExists));
  env.SetVar(kSidecarPathEnv, "relative/sq");
  EXPECT_FALSE(FindBinary(command, env, exe, &FakeExists));
  const base::FilePath flag = Abs("/flag/sq");
  Files().insert(flag);
  command.AppendSwitchPath(kSidecarPathSwitch, flag);
  EXPECT_EQ(flag, FindBinary(command, env, exe, &FakeExists));
  // A packaged build is one that ships sq, whatever a switch says.
  EXPECT_EQ(beside, FindBundledBinary(exe, &FakeExists));
}

#if BUILDFLAG(IS_MAC)
TEST(SquishySidecar, MacDesktopKeepsChromiumProfileSelection) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const auto contents = temp.GetPath().AppendASCII("A.app/Contents");
  const auto exe = contents.AppendASCII("MacOS");
  ASSERT_TRUE(base::CreateDirectory(exe));
  ASSERT_TRUE(base::CreateDirectory(contents.AppendASCII("Helpers")));
  ASSERT_TRUE(base::WriteFile(contents.AppendASCII("Helpers/sq"), "sq"));
  base::ScopedPathOverride executable_dir(base::DIR_EXE, exe);
  const auto service = temp.GetPath().AppendASCII("service");
  base::ScopedEnvironmentVariableOverride profile("SQUISHY_PROFILE",
                                                   service.value());

  base::CommandLine desktop(base::CommandLine::NO_PROGRAM);
  EXPECT_FALSE(PrepareHostStartup(desktop));
  EXPECT_FALSE(desktop.HasSwitch("user-data-dir"));

  const auto custom = temp.GetPath().AppendASCII("custom");
  desktop.AppendSwitchPath("user-data-dir", custom);
  EXPECT_FALSE(PrepareHostStartup(desktop));
  EXPECT_EQ(custom, desktop.GetSwitchValuePath("user-data-dir"));

  base::CommandLine headless(base::CommandLine::NO_PROGRAM);
  headless.AppendSwitch("headless");
  EXPECT_FALSE(PrepareHostStartup(headless));
  EXPECT_EQ(service, headless.GetSwitchValuePath("user-data-dir"));

  desktop.AppendSwitch("malleable-sync-url");
  EXPECT_EQ(1, PrepareHostStartup(desktop));
}

TEST(SquishySidecar, FindsInstalledMacHelperWithoutOverrides) {
  const auto contents = Abs("/Applications/Executor Browse.app/Contents");
  const auto exe = contents.AppendASCII("MacOS");
  const auto helper = contents.AppendASCII("Helpers/sq");
  FakeEnvironment env;
  base::CommandLine command(base::CommandLine::NO_PROGRAM);
  Files() = {helper};
  EXPECT_EQ(helper, FindBundledBinary(exe, &FakeExists));
  EXPECT_EQ(helper, FindBinary(command, env, exe, &FakeExists));

  Files().insert(exe.AppendASCII("sq"));
  Files().insert(contents.AppendASCII("Resources/sq"));
  EXPECT_EQ(helper, FindBundledBinary(exe, &FakeExists));
}
#endif

TEST(SquishySidecar, PortAndDataDir) {
  FakeEnvironment env;
  base::CommandLine command(base::CommandLine::NO_PROGRAM);
  EXPECT_EQ(7520, Port(command, env));
  env.SetVar(kSidecarPortEnv, "8000");
  EXPECT_EQ(8000, Port(command, env));
  env.SetVar(kSidecarPortEnv, "70000");
  EXPECT_FALSE(Port(command, env));
  command.AppendSwitchASCII(kSidecarPortSwitch, "7600");
  EXPECT_EQ(7600, Port(command, env));

  const base::FilePath user_data = Abs("/home/u/.config/squishy");
  base::CommandLine plain(base::CommandLine::NO_PROGRAM);
  EXPECT_EQ(user_data.AppendASCII("squishy"), DataDir(plain, env, user_data));
  env.SetVar(kSidecarDataDirEnv, "relative");
  EXPECT_TRUE(DataDir(plain, env, user_data).empty());
  plain.AppendSwitchPath(kSidecarDataDirSwitch, Abs("/data/sq"));
  EXPECT_EQ(Abs("/data/sq"), DataDir(plain, env, user_data));
}

TEST(SquishySidecar, ServeCommandLine) {
  const base::FilePath binary = Abs("/App/sq");
  const base::FilePath data = Abs("/Users/me/Library/Squishy Data");
  const base::FilePath token = data.AppendASCII("control.token");
  base::CommandLine command = ServeCommand(binary, data, 7543, token);
  EXPECT_EQ(binary, command.GetProgram());
  const auto argv = command.argv();
  ASSERT_EQ(10u, argv.size());
  EXPECT_EQ(FILE_PATH_LITERAL("serve"), argv[1]);
  EXPECT_EQ(FILE_PATH_LITERAL("--sidecar"), argv[2]);
  EXPECT_EQ(FILE_PATH_LITERAL("--data-dir"), argv[3]);
  EXPECT_EQ(data.value(), argv[4]);
  EXPECT_EQ(FILE_PATH_LITERAL("--port"), argv[5]);
  EXPECT_EQ(FILE_PATH_LITERAL("7543"), argv[6]);
  EXPECT_EQ(FILE_PATH_LITERAL("--control-token-file"), argv[7]);
  EXPECT_EQ(token.value(), argv[8]);
  EXPECT_EQ(FILE_PATH_LITERAL("--no-browser"), argv[9]);
  // The token itself is never on the command line.
  EXPECT_EQ("ws://127.0.0.1:7543/v1/client/ws", SyncUrl(7543).spec());
  EXPECT_EQ("http://127.0.0.1:7543/v1/hosting/status",
            BaseUrl(7543).Resolve("v1/hosting/status").spec());
}

TEST(SquishySidecar, ControlTokenSurvivesBrowserAndSidecarRestarts) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath dir = temp.GetPath().AppendASCII("squishy");
  const base::FilePath file = dir.AppendASCII(kControlTokenFile);
  const auto token = LoadOrCreateControlToken(dir);
  ASSERT_TRUE(token);
  EXPECT_EQ(43u, token->size());
  const auto decoded = base::Base64UrlDecode(
      *token, base::Base64UrlDecodePolicy::DISALLOW_PADDING);
  ASSERT_TRUE(decoded);
  EXPECT_EQ(32u, decoded->size());
  EXPECT_NE(*token, NewSecret());
  std::string read;
  ASSERT_TRUE(base::ReadFileToString(file, &read));
  EXPECT_EQ(*token, read);
#if BUILDFLAG(IS_POSIX)
  int mode = 0;
  ASSERT_TRUE(base::GetPosixFilePermissions(file, &mode));
  EXPECT_EQ(0600, mode);
  ASSERT_TRUE(base::GetPosixFilePermissions(dir, &mode));
  EXPECT_EQ(0700, mode);
#endif
  EXPECT_EQ(token, LoadOrCreateControlToken(dir));

  // SidecarProcess::Launch restores the browser's token even if the file
  // disappeared between the crash and the restart.
  ASSERT_TRUE(base::DeleteFile(file));
  ASSERT_TRUE(WritePrivateFile(file, *token));
  EXPECT_EQ(token, LoadOrCreateControlToken(dir));

  ASSERT_TRUE(base::DeleteFile(file));
  const auto fresh = LoadOrCreateControlToken(dir);
  ASSERT_TRUE(fresh);
  EXPECT_NE(token, fresh);
}

TEST(SquishySidecar, ReplacesInvalidControlToken) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath dir = temp.GetPath().AppendASCII("squishy");
  const base::FilePath file = dir.AppendASCII(kControlTokenFile);
  const std::string token = NewSecret();
  for (const std::string& bad :
       std::vector<std::string>{"", "  \t\n", token.substr(1), token + "=",
                                std::string(43, '!'), std::string(43, 'B'),
                                token + "\n", std::string(4096, 'A')}) {
    ASSERT_TRUE(WritePrivateFile(file, bad));
    const auto fresh = LoadOrCreateControlToken(dir);
    ASSERT_TRUE(fresh);
    EXPECT_NE(*fresh, bad);
    EXPECT_NE(*fresh, token);
    EXPECT_EQ(fresh, LoadOrCreateControlToken(dir));
  }
}

#if BUILDFLAG(IS_POSIX)
TEST(SquishySidecar, RepairsControlTokenPermissions) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const auto dir = temp.GetPath();
  const auto file = dir.AppendASCII(kControlTokenFile);
  const auto token = LoadOrCreateControlToken(dir);
  ASSERT_TRUE(token);
  ASSERT_TRUE(base::SetPosixFilePermissions(file, 0644));
  EXPECT_EQ(token, LoadOrCreateControlToken(dir));
  int mode = 0;
  ASSERT_TRUE(base::GetPosixFilePermissions(file, &mode));
  EXPECT_EQ(0600, mode);
  ASSERT_TRUE(base::SetPosixFilePermissions(file, 0000));
  const auto fresh = LoadOrCreateControlToken(dir);
  ASSERT_TRUE(fresh);
  EXPECT_NE(token, fresh);
}

TEST(SquishySidecar, RefusesLinkedDataDirectory) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const auto target = temp.GetPath().AppendASCII("other");
  const auto dir = temp.GetPath().AppendASCII("squishy");
  ASSERT_TRUE(base::CreateDirectory(target));
  ASSERT_TRUE(base::CreateSymbolicLink(target, dir));
  EXPECT_FALSE(LoadOrCreateControlToken(dir));
  EXPECT_TRUE(base::IsDirectoryEmpty(target));
}

TEST(SquishySidecar, NeverFollowsControlTokenLinks) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const auto dir = temp.GetPath();
  const auto file = dir.AppendASCII(kControlTokenFile);
  const auto target = dir.AppendASCII("other");
  const std::string other = NewSecret();
  ASSERT_TRUE(base::WriteFile(target, other));
  ASSERT_TRUE(base::SetPosixFilePermissions(target, 0644));
  ASSERT_TRUE(base::CreateSymbolicLink(target, file));
  const auto fresh = LoadOrCreateControlToken(dir);
  ASSERT_TRUE(fresh);
  EXPECT_NE(other, *fresh);
  EXPECT_FALSE(base::IsLink(file));
  EXPECT_EQ(fresh, LoadOrCreateControlToken(dir));

  ASSERT_TRUE(base::DeleteFile(file));
  ASSERT_EQ(0, link(target.value().c_str(), file.value().c_str()));
  const auto unlinked = LoadOrCreateControlToken(dir);
  ASSERT_TRUE(unlinked);
  EXPECT_NE(other, *unlinked);
  int mode = 0;
  ASSERT_TRUE(base::GetPosixFilePermissions(target, &mode));
  EXPECT_EQ(0644, mode);
  std::string read;
  ASSERT_TRUE(base::ReadFileToString(target, &read));
  EXPECT_EQ(other, read);

  ASSERT_TRUE(base::DeleteFile(file));
  ASSERT_EQ(0, mkfifo(file.value().c_str(), 0600));
  EXPECT_TRUE(LoadOrCreateControlToken(dir));
}
#endif

TEST(SquishySidecar, PrivateRecoveryKey) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath dir = temp.GetPath().AppendASCII("squishy");
  // The recovery key is created once and then kept.
  auto key = LoadOrCreateRecoveryKey(dir);
  ASSERT_TRUE(key);
  EXPECT_EQ(key, LoadOrCreateRecoveryKey(dir));
#if BUILDFLAG(IS_POSIX)
  // A key others can read is refused rather than used.
  ASSERT_TRUE(
      base::SetPosixFilePermissions(dir.AppendASCII(kRecoveryKeyFile), 0644));
  EXPECT_FALSE(LoadOrCreateRecoveryKey(dir));
#endif
}

TEST(SquishySidecar, TranslatesEveryProxiedMethod) {
  EXPECT_EQ(20u, std::size(kProxiedMethods));
  EXPECT_EQ((HttpCall{"GET", "hosting/status", std::nullopt}),
            Ok("hosting.getStatus"));
  EXPECT_EQ((HttpCall{"POST", "hosting/enabled", Json(R"({"enabled": true})")}),
            Ok("hosting.setEnabled", R"({"enabled": true})"));
  EXPECT_EQ((HttpCall{"POST", "hosting/stop", base::DictValue()}),
            Ok("hosting.stop"));
  EXPECT_EQ((HttpCall{"POST", "hosting/local-sites",
                      Json(R"({"google": false, "sites": ["bank.test"]})")}),
            Ok("hosting.setLocalSites",
               R"({"google": false, "sites": ["bank.test"], "x": 1})"));
  EXPECT_EQ((HttpCall{"POST", "hosting/local-sites", base::DictValue()}),
            Ok("hosting.setLocalSites"));
  EXPECT_EQ((HttpCall{"POST", "hosting/pair", base::DictValue()}),
            Ok("hosting.pair"));
  EXPECT_EQ(
      (HttpCall{"POST", "hosting/pair", Json(R"({"vaultIds": ["work"]})")}),
      Ok("hosting.pair", R"({"vaultIds": ["work"]})"));
  EXPECT_EQ(
      (HttpCall{"POST", "hosting/connect", Json(R"({"code": "sq-pair:abc"})")}),
      Ok("hosting.connect", R"({"code": "sq-pair:abc"})"));
  EXPECT_EQ((HttpCall{"POST", "hosting/disconnect",
                      Json(R"({"pairingRevision": "r1"})")}),
            Ok("hosting.disconnect", R"({"pairingRevision": "r1"})"));
  EXPECT_EQ((HttpCall{"POST", "hosting/restore",
                      Json(R"({"pairingRevision": "r1"})")}),
            Ok("hosting.restore", R"({"pairingRevision": "r1"})"));
  EXPECT_EQ(
      (HttpCall{"POST", "hosting/revoke",
                Json(R"({"pairingRevision": "r1", "deviceId": "d"})")}),
      Ok("hosting.revoke", R"({"pairingRevision": "r1", "deviceId": "d"})"));
  EXPECT_EQ((HttpCall{"GET", "agent-access/clients", std::nullopt}),
            Ok("agentAccess.listClients"));
  EXPECT_EQ(
      (HttpCall{"GET", "agent-access/clients?offset=50&activeOnly=true",
                std::nullopt}),
      Ok("agentAccess.listClients", R"({"offset": 50, "activeOnly": true})"));
  EXPECT_EQ((HttpCall{"POST", "agent-access/requests/req_1/approve",
                      base::DictValue()}),
            Ok("agentAccess.approveRequest", R"({"requestId": "req_1"})"));
  EXPECT_EQ(
      (HttpCall{"POST", "agent-access/requests/req_1/deny", base::DictValue()}),
      Ok("agentAccess.denyRequest", R"({"requestId": "req_1"})"));
  EXPECT_EQ((HttpCall{"POST", "agent-access/tokens",
                      Json(R"({"name": "CI agent", "vaultIds": ["*"]})")}),
            Ok("agentAccess.createHeadlessToken",
               R"({"name": "CI agent", "vaultIds": ["*"]})"));
  EXPECT_EQ(
      (HttpCall{"POST", "agent-access/clients/c-1/revoke", base::DictValue()}),
      Ok("agentAccess.revokeClient", R"({"clientId": "c-1"})"));
  EXPECT_EQ((HttpCall{"GET", "vaults", std::nullopt}), Ok("vaults.list"));
  EXPECT_EQ((HttpCall{"POST", "vaults",
                      Json(R"({"name": "Work", "color": "#4f46e5"})")}),
            Ok("vaults.create", R"({"name": "Work", "color": "#4f46e5"})"));
  EXPECT_EQ((HttpCall{"PATCH", "vaults",
                      Json(R"({"contextId": "space-1", "vaultId": "work"})")}),
            Ok("vaults.bindContext",
               R"({"contextId": "space-1", "vaultId": "work"})"));
  const char selected[] =
      R"({"contextId":"space-1","vaultId":"work","instanceId":"chosen"})";
  EXPECT_EQ((HttpCall{"PATCH", "vaults", Json(selected)}),
            Ok("vaults.bindContext", selected));
  EXPECT_EQ((HttpCall{"GET", "conflicts", std::nullopt}), Ok("conflicts.list"));
  EXPECT_EQ((HttpCall{"GET", "conflicts?vaultId=work", std::nullopt}),
            Ok("conflicts.list", R"({"vaultId": "work"})"));
  EXPECT_EQ((HttpCall{"POST", "conflicts/k1/restore", base::DictValue()}),
            Ok("conflicts.restore", R"({"conflictId": "k1"})"));
  EXPECT_EQ((HttpCall{"POST", "conflicts/k1/dismiss", base::DictValue()}),
            Ok("conflicts.dismiss", R"({"conflictId": "k1"})"));
  for (const char* method : kProxiedMethods) {
    // Every proxied method is translated (most need parameters).
    auto call = Translate(method, base::DictValue());
    EXPECT_TRUE(call.has_value() || !call.error().empty()) << method;
    EXPECT_NE("Unknown method", call.has_value() ? "" : call.error()) << method;
  }
}

TEST(SquishySidecar, RejectsInvalidParameters) {
  EXPECT_EQ("enabled must be boolean", Err("hosting.setEnabled", "{}"));
  Err("hosting.setLocalSites", R"({"google": "no"})");
  Err("hosting.setLocalSites", R"({"sites": ["bank.test", 7]})");
  Err("hosting.connect", R"({"code": "has space"})");
  Err("hosting.connect", "{}");
  EXPECT_EQ("Review the current pairing first",
            Err("hosting.disconnect", "{}"));
  EXPECT_EQ("Invalid device ID",
            Err("hosting.revoke", R"({"pairingRevision": "r"})"));
  Err("hosting.pair", R"({"vaultIds": ["../etc"]})");
  Err("agentAccess.listClients", R"({"offset": -1})");
  Err("agentAccess.listClients", R"({"activeOnly": "yes"})");
  // Path traversal and query injection never reach the daemon.
  Err("agentAccess.approveRequest", R"({"requestId": "../hosting/stop"})");
  Err("agentAccess.revokeClient", R"({"clientId": "a?b=c"})");
  Err("conflicts.restore", R"({"conflictId": "a/b"})");
  Err("conflicts.list", R"({"vaultId": "w&x=1"})");
  Err("agentAccess.createHeadlessToken", R"({"name": "line\nbreak"})");
  Err("vaults.create", R"({"name": ""})");
  Err("vaults.bindContext", R"({"contextId": "a"})");
  Err("vaults.bindContext",
      R"({"contextId":"a","vaultId":"work","instanceId":""})");
  EXPECT_EQ("Unknown method", Err("hosting.unknown", "{}"));
}

TEST(SquishySidecar, PublicRepliesOnlyCarryProtocolFields) {
  base::DictValue status = PublicReply("hosting.getStatus", Json(R"({
    "enabled": true, "running": true, "deviceId": "mac", "nodeId": "n",
    "irohOnline": true, "pairingActive": false, "secretKey": "leak",
    "localAddresses": ["10.0.0.2"], "hostUrl": "https://10.0.0.2:7520",
    "localSites": {"google": true, "sites": ["bank.test", 7], "key": "leak"},
    "boundSites": ["vault.test"],
    "pairedDevices": [{"deviceId": "d", "address": "iroh", "key": "leak"}],
    "connectedDevices": [
      {"deviceId": "d", "role": "headless", "online": true, "token": "x"},
      {"deviceId": "e", "role": "admin", "online": true}]})"))
                               .value();
  EXPECT_FALSE(status.contains("secretKey"));
  // iroh pairing has no LAN host: its addresses never reach the shell.
  EXPECT_FALSE(status.contains("localAddresses"));
  EXPECT_FALSE(status.contains("hostUrl"));
  EXPECT_EQ(Json(R"({"google": true, "sites": ["bank.test"]})"),
            *status.FindDict("localSites"));
  EXPECT_EQ(1u, status.FindList("boundSites")->size());
  EXPECT_EQ("n", *status.FindString("nodeId"));
  EXPECT_EQ(true, status.FindBool("irohOnline"));
  EXPECT_FALSE(
      (*status.FindList("pairedDevices"))[0].GetDict().contains("key"));
  ASSERT_EQ(1u, status.FindList("connectedDevices")->size());
  EXPECT_FALSE(
      (*status.FindList("connectedDevices"))[0].GetDict().contains("token"));

  base::DictValue clients = PublicReply("agentAccess.listClients", Json(R"({
    "clients": [{"id": "c", "name": "n", "kind": "headless", "scope": "full",
                 "createdAt": 1, "token": "leak", "vaultIds": ["*"]}],
    "pending": [{"requestId": "r", "clientName": "x", "requestedAt": 2,
                 "codeVerifier": "leak"}],
    "total": 1, "hasMore": false})"))
                                .value();
  const auto& client = (*clients.FindList("clients"))[0].GetDict();
  EXPECT_FALSE(client.contains("token"));
  EXPECT_EQ("c", *client.FindString("id"));
  EXPECT_FALSE(
      (*clients.FindList("pending"))[0].GetDict().contains("codeVerifier"));
  EXPECT_EQ(1, clients.FindInt("total"));

  // Only its creation returns the one-time token.
  base::DictValue token =
      PublicReply(
          "agentAccess.createHeadlessToken",
          Json(R"({"clientId": "c", "name": "n", "token": "t", "createdAt": 3,
               "vaultIds": ["work"], "hash": "leak"})"))
          .value();
  EXPECT_EQ("t", *token.FindString("token"));
  EXPECT_FALSE(token.contains("hash"));
  EXPECT_EQ(Json(R"({"ok": true})"), PublicReply("agentAccess.revokeClient",
                                                 Json(R"({"token": "leak"})")));
  EXPECT_EQ(Json(R"({"ok": true, "clientId": "c"})"),
            PublicReply("agentAccess.approveRequest",
                        Json(R"({"ok": true, "clientId": "c", "x": 1})")));

  base::DictValue vaults = PublicReply("vaults.list", Json(R"({
    "vaults": [{"vaultId": "work", "instanceId": "chosen", "name": "Work", "dek": "leak"}],
    "bindings": [{"contextId": "default", "vaultId": "work"}]})"))
                               .value();
  EXPECT_FALSE((*vaults.FindList("vaults"))[0].GetDict().contains("dek"));
  EXPECT_EQ("chosen", *(*vaults.FindList("vaults"))[0].GetDict().FindString(
                           "instanceId"));
  EXPECT_EQ(Json(R"({"ok":true,"instanceId":"chosen"})"),
            PublicReply("vaults.bindContext",
                        Json(R"({"vault":{"instanceId":"chosen","dek":"leak"}})")));
  EXPECT_EQ(1u, vaults.FindList("bindings")->size());
  base::DictValue conflicts = PublicReply("conflicts.list", Json(R"({
    "conflicts": [{"conflictId": "k", "siteKey": "github.com",
                   "winnerEpoch": 3, "loserEpoch": 2, "cookies": []}]})"))
                                  .value();
  const auto& conflict = (*conflicts.FindList("conflicts"))[0].GetDict();
  EXPECT_FALSE(conflict.contains("cookies"));
  EXPECT_EQ(3, conflict.FindInt("winnerEpoch"));
}

TEST(SquishySidecar, PendingScopesArePublicOnlyAsCompleteLists) {
  const auto result = PublicReply("agentAccess.listClients", Json(R"({
    "pending": [
      {"requestId":"one", "clientName":"Editor", "requestedAt":1, "expiresAt":2,
       "redirectUri":"http://localhost/cb", "vaultIds":["work","home-2"],
       "pollSecret":"private", "token":"private", "scope":"full"},
      {"requestId":"all", "vaultIds":["*"]},
      {"requestId":"old"},
      {"requestId":"bad", "vaultIds":["work", {"key":"private"}]},
      {"requestId":"invalid", "vaultIds":["work", "bad id"]},
      {"requestId":"empty", "vaultIds":[]},
      {"requestId":"wrong", "vaultIds":"work"}
    ]})"));
  ASSERT_TRUE(result.has_value());
  EXPECT_EQ(Json(R"({"clients":[], "pending":[
      {"requestId":"one", "clientName":"Editor", "requestedAt":1, "expiresAt":2,
       "redirectUri":"http://localhost/cb", "vaultIds":["work","home-2"]},
      {"requestId":"all", "vaultIds":["*"]},
      {"requestId":"old"}, {"requestId":"bad"}, {"requestId":"invalid"},
      {"requestId":"empty"}, {"requestId":"wrong"}
    ]})"),
            *result);
}

TEST(SquishySidecar, CreateReturnsOnlyPublicFieldsOfNestedVault) {
  EXPECT_EQ(Json(R"({
    "vaultId":"work","instanceId":"chosen","name":"Work","color":"#4f46e5",
    "createdAt":1797527502738,"isDefault":false})"),
            PublicReply("vaults.create", Json(R"({
    "ok":true,"vaultId":"wrong","token":"leak",
    "vault":{"vaultId":"work","instanceId":"chosen","name":"Work",
             "color":"#4f46e5","createdAt":1797527502738,"isDefault":false,
             "updatedAt":1797527502738,"contextIds":[],"keyId":"private",
             "dek":"leak","token":"leak"}})")));
}

TEST(SquishySidecar, RejectsMalformedCreateReplies) {
  const auto vault =
      Json(R"({"vaultId":"work","name":"Work","color":"#4f46e5"})");
  auto reply = Json(R"({"ok":true})");
  reply.Set("vault", vault.Clone());
  EXPECT_EQ(vault, PublicReply("vaults.create", reply));

  auto rejects = [](const base::DictValue& response) {
    auto result = PublicReply("vaults.create", response);
    ASSERT_FALSE(result.has_value());
    EXPECT_EQ(
        "Could not verify the new Identity. Check the list before retrying.",
        result.error());
  };
  rejects(vault);
  rejects(Json(R"({"ok":true})"));
  rejects(Json(R"({"ok":true,"vault":[]})"));
  for (const char* key : {"vaultId", "name", "color"}) {
    SCOPED_TRACE(key);
    auto invalid = reply.Clone();
    invalid.FindDict("vault")->Remove(key);
    rejects(invalid);
    invalid.FindDict("vault")->Set(key, "");
    rejects(invalid);
  }
  for (const char* key :
       {"vaultId", "name", "color", "instanceId", "createdAt", "isDefault"}) {
    SCOPED_TRACE(key);
    auto invalid = reply.Clone();
    invalid.FindDict("vault")->Set(key, base::DictValue().Set("token", "leak"));
    rejects(invalid);
  }
  auto invalid_instance = reply.Clone();
  invalid_instance.FindDict("vault")->Set("instanceId", "");
  rejects(invalid_instance);
  reply.Remove("ok");
  rejects(reply);
  reply.Set("ok", false);
  rejects(reply);
  reply.Set("ok", "true");
  rejects(reply);
}

TEST(SquishySidecar, PublicErrors) {
  EXPECT_EQ("Pairing code expired",
            PublicError(R"({"error": "Pairing code expired"})"));
  EXPECT_EQ("Bad vault", PublicError("Bad vault\n"));
  EXPECT_EQ("", PublicError("<html>500</html>"));
  EXPECT_EQ("", PublicError("line one\nline two"));
  EXPECT_EQ("", PublicError(std::string(300, 'x')));
}

}  // namespace
}  // namespace squishy_shell::sidecar
