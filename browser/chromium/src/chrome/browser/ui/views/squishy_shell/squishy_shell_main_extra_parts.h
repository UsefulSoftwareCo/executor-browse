// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_MAIN_EXTRA_PARTS_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_MAIN_EXTRA_PARTS_H_

#include <memory>

#include "base/callback_list.h"
#include "build/build_config.h"
#include "chrome/browser/chrome_browser_main_extra_parts.h"

namespace squishy_shell {
class SquishyHostController;

// Selects shell resources before creating windows. The `sq` sidecar
// (SquishyHostController) starts before the initial profile, including in
// headless mode.
class SquishyShellMainExtraParts : public ChromeBrowserMainExtraParts {
 public:
  SquishyShellMainExtraParts();
  SquishyShellMainExtraParts(const SquishyShellMainExtraParts&) = delete;
  SquishyShellMainExtraParts& operator=(const SquishyShellMainExtraParts&) =
      delete;
  ~SquishyShellMainExtraParts() override;

  // ChromeBrowserMainExtraParts:
  void PreEarlyInitialization() override;
  void PreProfileInit() override;
  void PostBrowserStart() override;
  void PostProfileInit(Profile* profile, bool is_initial_profile) override;
  void PostMainMessageLoopRun() override;

 private:
  std::unique_ptr<SquishyHostController> controller_;
  base::CallbackListSubscription metadata_;
};

#if BUILDFLAG(IS_MAC)
// The Squishy Browser menu (squishy_shell_menu_mac.mm).
void InstallSquishyShellMenu();
#endif

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_MAIN_EXTRA_PARTS_H_
