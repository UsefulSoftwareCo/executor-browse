// Copyright 2026 The Executor Browser Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_EXECUTOR_VIEWER_WINDOW_H_
#define CHROME_BROWSER_UI_VIEWS_EXECUTOR_VIEWER_WINDOW_H_

#include <optional>
#include <string>

#include "base/types/expected.h"

namespace tabs {
class TabInterface;
}  // namespace tabs

namespace executor {

// Viewer windows (`Executor.presentTab`, the "viewer" feature). macOS only.
//
// A viewer process is a browser started with --executor-viewer-windows and
// without --headless. It shows a person one page of one context
// (chrome/browser/executor/context_partition.h) and nothing else of the
// browser:
//
// - Every top-level window starts off screen, as in headless mode but with
//   the real screen: NativeWidgetNSWindowBridge::InitWindow() marks its
//   NSWindow headless, so showing or activating it changes only what the
//   browser believes. That covers the startup window, windows and tabs the
//   person opens with a shortcut, popups, DevTools and the profile picker.
//   Nothing has to list them. A child window (a dialog, a bubble) is where
//   its parent is: on screen only as part of a viewer window.
// - The app stays an accessory: no Dock icon and no menu bar
//   (ChromeBrowserMainPartsMac::PreCreateThreads()).
// - File panels are cancelled, as in headless mode
//   (ExecutorBrowserMainExtraParts::PreProfileInit()): AppKit draws them, so
//   the first point does not cover them.
//
// PresentTabInViewerWindow() is the only way a window gets on screen.
//
// The three points above need only the switch, so a browser that has it can
// only show less. Showing a window also needs ViewerWindowsEnabled().

// Whether --executor-viewer-windows is on the command line.
bool ViewerWindowsRequested();

// Whether this is a viewer process that may show viewer windows: the switch
// is given, without --headless (its screen is not the real one) and with a
// --user-data-dir of its own, so the person's own browser profile is never
// what a viewer window shows.
bool ViewerWindowsEnabled();

// Why presentTab fails when ViewerWindowsEnabled() is false.
extern const char kViewerWindowsDisabledMessage[];

struct ViewerWindowRequest {
  // The context the tab must be pinned to (a validated lowercase UUID v4).
  std::string context_id;
  // The window's title, which the page cannot change. Empty: the product
  // name.
  std::string title;
  // The window's size in DIP; a default when absent. Limited to the work
  // area of the screen.
  std::optional<int> width;
  std::optional<int> height;
};

// Whether `tab` may be presented for `context_id` to the CDP client `owner`:
// the client opened it with createTab (an agent tab it owns, not one it
// borrowed from the person), it is pinned to `context_id`, and it is in a
// window of a regular profile. Returns what is wrong otherwise.
base::expected<void, std::string> CheckViewerTab(tabs::TabInterface* tab,
                                                 const std::string& context_id,
                                                 const void* owner);

// Moves `tab` into a viewer window of its own, shows and activates it, and
// returns the window's id (its SessionID, as Executor.getWindows reports
// it). The window has a title bar and the page: no tab strip, toolbar or
// address bar, and no fullscreen. If `tab` already is in its viewer window,
// that window is activated and returned. The caller has checked
// ViewerWindowsEnabled() and CheckViewerTab().
//
// The window holds this tab only. If another tab gets into it, or the tab's
// contents are replaced by contents of another context, the window is hidden
// at once and then closed.
base::expected<int, std::string> PresentTabInViewerWindow(
    tabs::TabInterface* tab,
    ViewerWindowRequest request);

}  // namespace executor

#endif  // CHROME_BROWSER_UI_VIEWS_EXECUTOR_VIEWER_WINDOW_H_
