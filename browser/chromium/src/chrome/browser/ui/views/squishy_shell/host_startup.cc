// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/host_startup.h"

#include <stdio.h>

#include "base/base_paths.h"
#include "base/environment.h"
#include "base/files/file_util.h"
#include "base/path_service.h"
#include "build/build_config.h"
#include "chrome/browser/executor/malleable_config/malleable_config.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_sidecar.h"

#if BUILDFLAG(IS_WIN)
#include "chrome/browser/executor/malleable_config/win_files.h"
#include "chrome/browser/policy/policy_path_parser.h"
#endif

namespace squishy_shell {
namespace {

bool IsHeadless(const base::CommandLine& command) {
  return command.HasSwitch("headless") || command.HasSwitch("server");
}

bool FileExists(const base::FilePath& path) {
  return base::PathExists(path) && !base::DirectoryExists(path);
}

}  // namespace

base::FilePath HostInstallation(const base::CommandLine& command) {
  base::FilePath base_dir = base::GetHomeDir();
#if BUILDFLAG(IS_WIN)
  base_dir = base::PathService::CheckedGet(base::DIR_LOCAL_APP_DATA);
#elif BUILDFLAG(IS_MAC)
  base_dir = base_dir.AppendASCII("Library/Application Support");
#else
  const auto xdg = base::Environment::Create()->GetVar("XDG_DATA_HOME");
  base_dir = xdg && base::FilePath(*xdg).IsAbsolute()
                 ? base::FilePath(*xdg)
                 : base_dir.AppendASCII(".local/share");
#endif
  base_dir = base_dir.AppendASCII("squishy-browser");
  const auto server = base_dir.AppendASCII("server");
  const auto desktop = base_dir.AppendASCII("desktop");
  return base::PathExists(server.AppendASCII("state.json")) &&
                 (IsHeadless(command) ||
                  !base::PathExists(desktop.AppendASCII("state.json")))
             ? server
             : desktop;
}

base::FilePath HostProfile(const base::CommandLine& command,
                           const base::FilePath& installation) {
  base::FilePath profile;
  auto env = base::Environment::Create();
  const std::string override_dir = env->GetVar("SQUISHY_PROFILE").value_or("");
  if (command.HasSwitch("user-data-dir")) {
    profile = command.GetSwitchValuePath("user-data-dir");
  } else if (!override_dir.empty()) {
    profile = base::FilePath::FromUTF8Unsafe(override_dir);
  } else if (const auto* config = malleable_config::Get();
             !IsHeadless(command) && config && config->user_data_dir &&
             !base::PathExists(installation.AppendASCII("state.json"))) {
    // A new desktop installation opens the configured browser profile
    // directly. Unattended services never inherit the interactive profile.
    profile = *config->user_data_dir;
  } else {
    profile = installation.AppendASCII("profile");
  }
#if BUILDFLAG(IS_WIN)
  base::FilePath policy_dir;
  policy::path_parser::CheckUserDataDirPolicy(&policy_dir);
  if (!policy_dir.empty()) {
    const bool selected = command.HasSwitch("user-data-dir") ||
                          !override_dir.empty() ||
                          profile != installation.AppendASCII("profile");
    if (!policy_dir.IsAbsolute() || (selected && profile != policy_dir)) {
      fprintf(stderr,
              "Executor Browse: select the profile configured by Chromium UserDataDir "
              "policy.\n");
      return {};
    }
    return policy_dir;
  }
#endif
  return profile;
}

std::optional<int> PrepareHostStartup(base::CommandLine& command) {
  // Only a packaged browser, one that ships its `sq` sidecar, manages its
  // profile. Development builds keep Chromium's own behavior.
  const base::FilePath exe = base::PathService::CheckedGet(base::DIR_EXE);
  if (!sidecar::FindBundledBinary(exe, &FileExists)) {
    return std::nullopt;
  }
  if (command.HasSwitch("version") || command.HasSwitch("product-version") ||
      command.HasSwitch("dump-dom")) {
    return std::nullopt;
  }
  // Services installed by earlier releases run `squishy-browser run
  // [--server]`.
  if (command.HasSwitch("server") && !command.HasSwitch("headless")) {
    command.AppendSwitch("headless");
  }
  const auto args = command.GetArgs();
  if (!args.empty() && args.front() == FILE_PATH_LITERAL("run")) {
    auto argv = command.argv();
    argv.erase(argv.end() - args.size());
    command.InitFromArgv(argv);
  }
  // The sidecar's control token is only ever sent to the sidecar: no switch
  // may point the sync client, and with it that token, elsewhere.
  for (const auto& [name, value] : command.GetSwitches()) {
    if (name.starts_with("malleable-sync-")) {
      fprintf(stderr, "Executor Browse: --%s is managed by the browser.\n",
              name.c_str());
      return 1;
    }
  }
#if BUILDFLAG(IS_MAC)
  // The 0.2.0 desktop app used Chromium's profile selection because it
  // missed Contents/Helpers/sq. Keep that selection, including config.json
  // and --user-data-dir, independent of whether the helper is present.
  if (!IsHeadless(command)) {
    return std::nullopt;
  }
#endif
  const base::FilePath installation = HostInstallation(command);
  const base::FilePath profile = HostProfile(command, installation);
  if (!profile.IsAbsolute()) {
    fprintf(stderr, "Executor Browse: profile must be an absolute path.\n");
    return 1;
  }
#if BUILDFLAG(IS_WIN)
  // Check explicit profiles too, before Chromium creates its process
  // singleton.
  if (!malleable_win::EnsurePrivateDirectory(installation) ||
      !malleable_win::EnsurePrivateDirectory(profile)) {
    fprintf(stderr,
            "Executor Browse: use a private installation and profile as a standard "
            "user.\n");
    return 1;
  }
#endif
  if (!command.HasSwitch("user-data-dir")) {
    command.AppendSwitchPath("user-data-dir", profile);
  }
  if (command.HasSwitch("headless")) {
    base::Environment::Create()->UnSetVar("DBUS_SESSION_BUS_ADDRESS");
    command.AppendSwitch("no-first-run");
  }
  return std::nullopt;
}

}  // namespace squishy_shell
