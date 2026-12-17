// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/squishy_shell_hooks.h"

#include "base/check.h"
#include "base/containers/flat_map.h"
#include "base/no_destructor.h"
#include "components/tabs/public/tab_interface.h"

namespace squishy_shell {

namespace {

WindowShellFactory g_factory = nullptr;

base::flat_map<const BrowserWindowInterface*, WindowShell*>& Shells() {
  static base::NoDestructor<
      base::flat_map<const BrowserWindowInterface*, WindowShell*>>
      shells;
  return *shells;
}

}  // namespace

void SetWindowShellFactory(WindowShellFactory factory) {
  g_factory = factory;
}

std::unique_ptr<WindowShell> CreateWindowShell(BrowserView* browser_view) {
  return g_factory ? g_factory(browser_view) : nullptr;
}

void RegisterWindowShell(BrowserWindowInterface* browser, WindowShell* shell) {
  CHECK(browser);
  CHECK(shell);
  Shells()[browser] = shell;
}

void UnregisterWindowShell(BrowserWindowInterface* browser) {
  Shells().erase(browser);
}

WindowShell* GetWindowShell(const BrowserWindowInterface* browser) {
  if (!browser) {
    return nullptr;
  }
  auto it = Shells().find(browser);
  return it == Shells().end() ? nullptr : it->second;
}

WindowShell* GetActiveWindowShell(const BrowserWindowInterface* browser) {
  WindowShell* shell = GetWindowShell(browser);
  return shell && shell->IsShellUiActive() ? shell : nullptr;
}

WindowShell* GetActiveWindowShellForTab(content::WebContents* contents) {
  if (!contents) {
    return nullptr;
  }
  tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(contents);
  return tab ? GetActiveWindowShell(tab->GetBrowserWindowInterface()) : nullptr;
}

views::View* GetBubbleAnchorView(const BrowserWindowInterface* browser) {
  WindowShell* shell = GetActiveWindowShell(browser);
  return shell ? shell->GetBubbleAnchorView() : nullptr;
}

bool HandleBrowserCommand(const BrowserWindowInterface* browser,
                          int command_id) {
  WindowShell* shell = GetActiveWindowShell(browser);
  return shell && shell->HandleBrowserCommand(command_id);
}

}  // namespace squishy_shell
