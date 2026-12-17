// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_HOST_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_HOST_VIEW_H_

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/types/expected.h"
#include "chrome/browser/ui/views/squishy_shell/pane_container.h"
#include "ui/gfx/geometry/point.h"
#include "ui/views/view.h"

namespace content {
class WebContents;
}  // namespace content

namespace views {
class WebView;
}  // namespace views

namespace squishy_shell {

class SquishyShellHost;
class OverlayHitTest;
class ShellWebContents;

// The shell's root view. It covers the whole BrowserView, over the hidden
// stock views, and stacks three layers:
//
//   Layer 2  overlay_     <shellUrl>?layer=overlay, transparent, takes input
//                         only inside overlayRects
//   Layer 1  panes_       PaneContainers sorted by zIndex
//   Layer 0  base_        <shellUrl>: wallpaper, sidebar, tab strip, omnibox
//
// shell.setLayout updates panes and overlay rects in one pass, so a frame
// never shows half a layout.
//
// Layer 2 is hidden while it has no overlay rects (and is not full-window),
// so the window composites without a full-window transparent layer over the
// panes; it keeps painting while hidden, so its page wakes and lays out at
// once. overlayFullWindow shows it over the whole window, taking all input,
// with no overlay rect measured.
//
// The active pane (shell.setLayout's activePane) is one more Layer 1 pane,
// under the explicit ones, that always shows the window's active tab within
// insets from the window's edges. The browser keeps it current by itself: a
// tab activation, a navigation between a blank page and a real one, and
// every resize frame update it in the same task, with no round trip to the
// shell.
//
// Tab fullscreen (an HTML5 video or element) shows only that tab's pane,
// edge to edge; the shell's layout comes back when it ends.
// shell.setLayout's activePane, parsed.
struct ActivePaneSlot {
  bool operator==(const ActivePaneSlot& other) const = default;

  // From the window's edges, in DIPs (rounded).
  int top = 0;
  int left = 0;
  int right = 0;
  int bottom = 0;
  // Hidden while the active tab shows a blank or New Tab page (the shell
  // draws its own New Tab UI in Layer 0 there).
  bool hide_on_blank = true;
  int corner_radius = 0;
  bool shadow = false;
  bool visible = true;
};

class ShellHostView : public views::View {
  METADATA_HEADER(ShellHostView, views::View)

 public:
  explicit ShellHostView(SquishyShellHost& host);
  ShellHostView(const ShellHostView&) = delete;
  ShellHostView& operator=(const ShellHostView&) = delete;
  ~ShellHostView() override;

  void SetShellContents(ShellWebContents* base, ShellWebContents* overlay);
  void SetOpaqueBackground(bool opaque);

  views::WebView* base_view() { return base_view_; }
  views::WebView* overlay_view() { return overlay_view_; }

  // What the window's native bubbles anchor to (WindowShell::
  // GetBubbleAnchorView()): a 1x1 view that takes no input, kBubbleAnchorInset
  // right of the top-left of the active tab's page while its pane shows, else
  // at kBubbleAnchorFallback. Bubbles anchored to it follow it.
  views::View* bubble_anchor() { return bubble_anchor_; }
  // Moves the bubble anchor to the active tab's page as laid out now.
  void UpdateBubbleAnchor();

  // shell.setLayout's panes (Layer 0's). A pane is keyed by its windowId
  // when it has one (a new tabId swaps the page in place, the titlebar page
  // stays loaded), else by its tab. A pane whose tab is not in this window
  // (it just closed, or moved) is skipped (a windowId pane keeps its
  // titlebar); a tab or windowId listed twice is an error. Panes not listed
  // are removed (their tabs live on, unattached). Nothing changes if the
  // layout is invalid; panes whose layout did not change are left alone.
  //
  // `active_pane` set: the active pane shows the active tab (unless one of
  // `panes` shows it); unset: there is none, and `panes` are all there is.
  base::expected<void, std::string> ApplyLayout(
      std::vector<PaneLayout> panes,
      std::optional<ActivePaneSlot> active_pane);

  // Where Layer 2 takes input: the union of Layer 0's and Layer 2's
  // overlayRects, or the whole view when `full_window`. Layer 2 shows only
  // while there are some, or while it is full-window.
  void SetOverlay(std::vector<gfx::Rect> rects, bool full_window);

  // Puts the active tab in the active pane, sizes it to the view and shows
  // or hides it (hideOnBlank), now. Called on tab activation, removal and
  // replacement, on the active tab's navigations, and on every Layout().
  // Does nothing without an active pane.
  void SyncActivePane();
  bool HasActivePane() const { return active_pane_slot_.has_value(); }
  PaneContainer* active_pane() { return active_pane_; }

  // The tab in tab fullscreen, or null when none is. Its pane fills the view
  // (no corner radius, shadow, titlebar or insets); Layer 0, Layer 2 and the
  // other panes hide. Leaving puts the shell's last layout back.
  void SetTabFullscreen(const tabs::TabInterface* tab);
  bool IsTabFullscreen() const;

  // Every pane, the active pane included.
  PaneContainer* FindPane(const tabs::TabInterface* tab);
  PaneContainer* FindPaneForContents(const content::WebContents* contents);
  // The active pane first (it is under the others), then the panes of
  // shell.setLayout.
  std::vector<PaneContainer*> panes();

  // A tab left the window or closed: drop its pane, or, for a windowId pane,
  // only let go of the tab (the window's titlebar stays loaded).
  void RemovePane(const tabs::TabInterface* tab);
  // Stock chrome takes over: every pane lets go of its tab.
  void RemoveAllPanes();

  // HTCAPTION for Layer 0's drag areas that nothing above covers, else
  // HTCLIENT.
  int NonClientHitTest(const gfx::Point& point);

  // views::View:
  void Layout(PassKey) override;

 private:
  // `layout` as shown now: the shell's, or the tab fullscreen one.
  PaneLayout Presented(const PaneLayout& layout) const;
  // Re-applies every pane's presented layout and the layers' visibility.
  void UpdatePresentation();
  // A pane of shell.setLayout's `panes` showing `tab`.
  PaneContainer* FindExplicitPane(const tabs::TabInterface* tab);
  // Removes the active pane (its tab lives on).
  void RemoveActivePane();

  // The bubble anchor's offset from the page's top-left, and its place
  // without a shown pane (clear of the macOS traffic lights and a sidebar).
  static constexpr int kBubbleAnchorInset = 12;
  static constexpr gfx::Point kBubbleAnchorFallback{220, 40};

  const raw_ref<SquishyShellHost> host_;
  raw_ptr<views::WebView> base_view_ = nullptr;
  raw_ptr<views::View> panes_view_ = nullptr;
  raw_ptr<views::WebView> overlay_view_ = nullptr;
  raw_ptr<views::View> bubble_anchor_ = nullptr;
  std::unique_ptr<OverlayHitTest> overlay_hit_test_;
  raw_ptr<ShellWebContents> base_contents_ = nullptr;
  // "t<tabId>" or "w<windowId>" -> pane.
  std::map<std::string, raw_ptr<PaneContainer>> panes_by_key_;
  // The shell's layout of each pane, by the same keys.
  std::map<std::string, PaneLayout> shell_layouts_;
  // shell.setLayout's activePane, and its pane (bottom of Layer 1) and
  // layout, while there is one.
  std::optional<ActivePaneSlot> active_pane_slot_;
  raw_ptr<PaneContainer> active_pane_ = nullptr;
  PaneLayout active_pane_layout_;
  // The tab in tab fullscreen, while one is and it has a pane.
  std::optional<tabs::TabHandle> fullscreen_tab_;
  // Layer 2 keeps painting (requestAnimationFrame, timers) while hidden.
  base::ScopedClosureRunner overlay_painting_;
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_HOST_VIEW_H_
