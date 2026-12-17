// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_HOOKS_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_HOOKS_H_

#include <memory>

#include "components/permissions/permission_prompt.h"
#include "content/public/browser/keyboard_event_processing_result.h"
#include "ui/base/window_open_disposition.h"

class BrowserView;
class BrowserWindowInterface;
class GURL;

namespace content {
class JavaScriptDialogManager;
class RenderFrameHost;
class WebContents;
struct ContextMenuParams;
}  // namespace content

namespace gfx {
class Point;
}  // namespace gfx

namespace input {
struct NativeWebKeyboardEvent;
}  // namespace input

namespace views {
class View;
}  // namespace views

// The seam between stock Chromium code and the Squishy shell
// (--malleable-shell=<url>, chrome/browser/ui/views/squishy_shell/). It
// depends on nothing of the browser, so BrowserView, the tab
// WebContentsDelegate, the permission prompt factory and DevTools can call into
// the shell, which itself depends on all of them. The shell registers its
// factory at start-up (SquishyShellMainExtraParts); without the switch no
// window has a shell and every hook below is a no-op.
namespace squishy_shell {

// One browser window's shell. Owned by its BrowserView.
class WindowShell {
 public:
  virtual ~WindowShell() = default;

  // Whether the shell UI replaces the stock tab strip, toolbar, bookmarks bar,
  // side panel and contents views right now. False after
  // window.toggleStockChrome (the recovery rail) turned stock chrome back on.
  virtual bool IsShellUiActive() const = 0;

  // Browser::TabStripEmpty(): whether the window stays open with no tabs.
  // Only an OS Mode window (window.setOsMode, the desktop) does; a normal
  // window closes with its last tab, as a stock browser window does.
  virtual bool KeepAliveWhenTabStripEmpty() const = 0;

  // BrowserView::Layout(), after the stock layout: places the shell views.
  virtual void Layout() = 0;

  // BrowserView::NonClientHitTest(): HTCAPTION over a -webkit-app-region: drag
  // area of the shell that no pane or overlay covers, HTCLIENT elsewhere, or
  // HTNOWHERE to let stock chrome decide (shell UI inactive).
  virtual int NonClientHitTest(const gfx::Point& point_in_browser_view) = 0;

  // Keyboard events for the window's tabs, before the page sees them. Handles
  // the recovery accelerator (Cmd+Alt+Shift+R) and the shell's registered
  // shortcuts.
  virtual content::KeyboardEventProcessingResult PreHandleKeyboardEvent(
      const input::NativeWebKeyboardEvent& event) = 0;

  // A tab's context menu. True if the shell shows it (ContextMenuRequested).
  virtual bool HandleContextMenu(content::RenderFrameHost& render_frame_host,
                                 const content::ContextMenuParams& params) = 0;

  // A browser command (IDC_*) of the window, from a key equivalent, the main
  // menu or an accelerator, before stock chrome runs it. True if the shell
  // took it: reserved keys such as Cmd+T, Cmd+W and Ctrl+Tab, and menu items
  // such as File > New Tab, never reach the page, so the shell sees them here.
  virtual bool HandleBrowserCommand(int command_id) = 0;

  // The dialog manager for a tab's JavaScript dialogs, or null for the stock
  // tab-modal one.
  virtual content::JavaScriptDialogManager* GetJavaScriptDialogManager(
      content::WebContents* source) = 0;

  // A page of the window opened `new_contents` (window.open, target=_blank,
  // middle click). The shell manages every window as a pane, so popups and new
  // windows become tabs of this window; `disposition` may be rewritten.
  virtual void OnAddNewContents(content::WebContents* source,
                                content::WebContents* new_contents,
                                const GURL& target_url,
                                WindowOpenDisposition* disposition) = 0;

  // A tab's page hovers a link (`url`) or stopped hovering one (an empty
  // `url`). True if the shell shows it (TabTargetUrlChanged) instead of the
  // stock status bubble.
  virtual bool OnTargetUrlChanged(content::WebContents* source,
                                  const GURL& url) = 0;

  // A permission prompt for a tab, shown by the shell (PermissionRequested),
  // or null for the stock bubble.
  virtual std::unique_ptr<permissions::PermissionPrompt> CreatePermissionPrompt(
      content::WebContents* web_contents,
      permissions::PermissionPrompt::Delegate* delegate) = 0;

  // DevTools docked to `inspected` were opened, closed or resized. Returns
  // true if the shell shows `inspected` (the stock contents views do not).
  virtual bool UpdateDevTools(content::WebContents* inspected) = 0;

  // What the window's native bubbles (permission, page info, chooser,
  // password and autofill bubbles) anchor to while the shell hides the
  // location bar and toolbar they anchor to in stock chrome: a drawn view at
  // the top-left of the active tab's page. Null leaves stock anchoring.
  virtual views::View* GetBubbleAnchorView() = 0;
};

using WindowShellFactory = std::unique_ptr<WindowShell> (*)(BrowserView*);

// Set once, at start-up, when --malleable-shell is present.
void SetWindowShellFactory(WindowShellFactory factory);

// The shell for a new BrowserView, or null (no switch, or not a normal tabbed
// window).
std::unique_ptr<WindowShell> CreateWindowShell(BrowserView* browser_view);

// Every live WindowShell registers itself under its browser.
void RegisterWindowShell(BrowserWindowInterface* browser, WindowShell* shell);
void UnregisterWindowShell(BrowserWindowInterface* browser);

// The shell of `browser`'s window (may be null), whatever its UI state.
WindowShell* GetWindowShell(const BrowserWindowInterface* browser);

// The shell of `browser`'s window if its UI is active, else null.
WindowShell* GetActiveWindowShell(const BrowserWindowInterface* browser);

// The shell of the window holding `contents` as a tab, if its UI is active.
WindowShell* GetActiveWindowShellForTab(content::WebContents* contents);

// The bubble anchor of `browser`'s active shell (WindowShell::
// GetBubbleAnchorView()), or null for stock anchoring.
views::View* GetBubbleAnchorView(const BrowserWindowInterface* browser);

// BrowserCommandController: true if `browser`'s active shell took the command.
bool HandleBrowserCommand(const BrowserWindowInterface* browser,
                          int command_id);

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_HOOKS_H_
