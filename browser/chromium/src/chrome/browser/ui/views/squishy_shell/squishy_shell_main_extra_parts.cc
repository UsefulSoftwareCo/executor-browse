// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/squishy_shell_main_extra_parts.h"

#include "base/command_line.h"
#include "base/strings/string_util.h"
#include "build/build_config.h"
#include "chrome/browser/executor/bundled_ublock/bundled_ublock.h"
#include "chrome/browser/executor/malleable_config/malleable_config.h"
#include "chrome/browser/ui/views/squishy_shell/shell_assets.h"
#include "chrome/browser/ui/views/squishy_shell/shell_storage_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_host_controller.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_hooks.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_switches.h"
#include "content/public/browser/child_process_security_policy.h"
#if BUILDFLAG(IS_MAC)
#include "chrome/browser/ui/views/squishy_shell/host_updates_mac.h"
#endif

namespace squishy_shell {

SquishyShellMainExtraParts::SquishyShellMainExtraParts() = default;
SquishyShellMainExtraParts::~SquishyShellMainExtraParts() = default;

void SquishyShellMainExtraParts::PreEarlyInitialization() {
  // The config file gives the switches the command line lacks, as the
  // launcher's toChromiumArgs() would. A headless browser shows no shell.
  const malleable_config::Config* config = malleable_config::Get();
  base::CommandLine& command_line = *base::CommandLine::ForCurrentProcess();
  controller_ = std::make_unique<SquishyHostController>();
  auto& assets = ShellAssets::Get();
  assets.Initialize();
  if (!config || command_line.HasSwitch("headless")) {
    return;
  }
  if (!assets.reset_dev &&
      (config->shell_url || (config->shell_port && assets.bundled.empty()))) {
    malleable_config::AppendSwitchIfAbsent(command_line,
                                           switches::kSquishyShell,
                                           config->EffectiveShellUrl().spec());
  }
  if (config->fallback_url) {
    malleable_config::AppendSwitchIfAbsent(command_line,
                                           switches::kSquishyShellFallback,
                                           config->fallback_url->spec());
  }
  if (config->capabilities && !config->capabilities->empty()) {
    malleable_config::AppendSwitchIfAbsent(
        command_line, switches::kSquishyShellCapabilities,
        base::JoinString(*config->capabilities, ","));
  }
  if (config->os_mode.value_or(false) &&
      !command_line.HasSwitch(switches::kMalleableOsMode)) {
    command_line.AppendSwitch(switches::kMalleableOsMode);
  }
}

void SquishyShellMainExtraParts::PostProfileInit(Profile* profile,
                                                   bool is_initial_profile) {
  if (profile && (is_initial_profile || controller_->ShouldReattach(profile))) {
    controller_->Init(profile);
  }
  if (profile) {
    bundled_ublock::Start(profile);
  }
}
void SquishyShellMainExtraParts::PostMainMessageLoopRun() {
  controller_.reset();
}
void SquishyShellMainExtraParts::PreProfileInit() {
  auto* policy = content::ChildProcessSecurityPolicy::GetInstance();
  policy->RegisterWebSafeIsolatedScheme("squishy-shell");
  metadata_ = ShellStorageBridge::ObserveSync();
  // Before the initial profile: its sync client connects to the sidecar.
  controller_->StartSidecar();
  if (!SquishyShellHost::GetShellUrlFromCommandLine().is_empty()) {
    SetWindowShellFactory(&SquishyShellHost::CreateForBrowserView);
  }
}

void SquishyShellMainExtraParts::PostBrowserStart() {
#if BUILDFLAG(IS_MAC)
  if (!SquishyShellHost::GetShellUrlFromCommandLine().is_empty()) {
    InstallSquishyShellMenu();
  }
  if (!base::CommandLine::ForCurrentProcess()->HasSwitch("headless")) {
    StartBrowserUpdates();
  }
#endif
}

}  // namespace squishy_shell
