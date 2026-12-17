// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PANE_CONTAINER_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PANE_CONTAINER_H_

#include <memory>
#include <optional>
#include <string>

#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "chrome/browser/devtools/devtools_contents_resizing_strategy.h"
#include "components/tabs/public/tab_interface.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/view.h"
#include "ui/views/view_targeter_delegate.h"
#include "url/gurl.h"

class ContentsWebView;

namespace views {
class WebView;
}  // namespace views

namespace squishy_shell {

class SquishyShellHost;
class ShellWebContents;

// shell.setLayout's PaneLayout, parsed.
struct PaneLayout {
  PaneLayout();
  PaneLayout(const PaneLayout&);
  PaneLayout& operator=(const PaneLayout&);
  ~PaneLayout();

  bool operator==(const PaneLayout& other) const;

  tabs::TabHandle tab;
  gfx::Rect bounds;
  int z_index = 0;
  int corner_radius = 0;
  bool shadow = false;
  bool visible = true;
  std::optional<GURL> chrome_url;
  int chrome_height = 32;
  // Where the tab's page sits inside the pane, when it has a titlebar.
  // Unset: below a chrome_height titlebar. Any left, right or bottom inset
  // makes the titlebar page full-frame: it fills the pane, behind the page
  // (a toolbar plus a sidebar around the page, say).
  std::optional<gfx::Insets> content_insets;
  // A Desktop window id: the pane is that window's, not its tab's, so a new
  // tabId swaps the page in place and the titlebar page stays loaded.
  std::optional<std::string> window_id;

  // The page's insets while a titlebar shows.
  gfx::Insets EffectiveContentInsets() const;
  // A titlebar page that fills the whole pane behind the page.
  bool IsFullFrameChrome() const;
};

// One Layer 1 pane: a tab's real WebContents in a ContentsWebView, on its own
// compositor layer with a rounded-corner clip and an optional drop shadow, an
// optional titlebar (a shell WebContents at `chromeUrl`) composited inside the
// same layer, and the tab's docked DevTools. Overlapping panes stack by
// zIndex, titlebars included, because each pane is one layer.
//
// A titlebar's -webkit-app-region: drag areas do not move the window: they
// drag the pane, reported as PaneDragDelta {dx, dy} from where the drag
// started, so the shell moves the pane with native input.
class PaneContainer : public views::View, public views::ViewTargeterDelegate {
  METADATA_HEADER(PaneContainer, views::View)

 public:
  // Room for the drop shadow around the pane.
  static constexpr int kShadowMargin = 40;

  PaneContainer(SquishyShellHost& host, tabs::TabInterface* tab);
  PaneContainer(const PaneContainer&) = delete;
  PaneContainer& operator=(const PaneContainer&) = delete;
  ~PaneContainer() override;

  // The tab shown, or null when a windowId pane's tab closed or left.
  tabs::TabInterface* tab() const { return tab_; }
  ContentsWebView* contents_view() { return contents_view_; }
  const PaneLayout& layout() const { return layout_; }
  ShellWebContents* chrome_contents() { return chrome_contents_.get(); }

  // Applies a PaneLayout: bounds (in the parent's coordinates), radius,
  // shadow, titlebar and visibility. An unchanged layout does nothing, so
  // the shell's repeated layouts never re-raster the shadow.
  void Apply(const PaneLayout& layout);

  // The tab's docked DevTools opened, closed or were resized.
  void UpdateDevTools();

  // A windowId pane shows another tab: the page view takes `tab`'s
  // WebContents (and its DevTools); the titlebar page stays loaded and gets
  // PaneTabChanged. Null lets go of the current tab only. The same tab
  // attaches again if its WebContents changed.
  void SetTab(tabs::TabInterface* tab);

  // Lets go of the tab's WebContents and DevTools only (SetTab() without
  // telling the titlebar page). The page view hides until a tab comes back,
  // so its empty background never shows between layouts.
  void DetachTab();

  // Sends the titlebar page PaneTabChanged {tabId?, windowId?}.
  void NotifyChromeOfTab();

  // Lets go of the tab's WebContents (stock chrome takes it back, or the tab
  // left the window).
  void Release();

  // The pane's content rect in the parent's coordinates (without the shadow
  // margin).
  gfx::Rect GetPaneBounds() const;
  // Where the tab's page sits, in the parent's coordinates: the pane, inset
  // by its content insets while a titlebar shows.
  gfx::Rect GetPageBounds() const;

  // views::View:
  void Layout(PassKey) override;
  void OnPaint(gfx::Canvas* canvas) override;

  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target,
                         const gfx::Rect& rect) const override;

 private:
  class DragHandle;
  // Watches the tab's page for the person's pointer presses.
  class PointerObserver;
#if defined(USE_AURA)
  class TitlebarDragFilter;
#endif

  int ShadowMargin() const;
  void UpdateChrome();
  void UpdateClip();
  // Shows `tab_`'s WebContents in the page view (or nothing), and watches it.
  void AttachContents();
  // The person pressed a pointer in the tab's page.
  void OnPointerPressed();
  // The titlebar URL: chromeUrl with ?tabId= (and ?windowId=).
  GURL ChromeUrlForTab() const;

  const raw_ref<SquishyShellHost> host_;
  raw_ptr<tabs::TabInterface> tab_;
  PaneLayout layout_;
  bool applied_ = false;

  // Child of this: the rounded, layer-backed clip holding everything else.
  raw_ptr<views::View> clip_ = nullptr;
  raw_ptr<views::WebView> chrome_view_ = nullptr;
  raw_ptr<DragHandle> drag_handle_ = nullptr;
  raw_ptr<ContentsWebView> contents_view_ = nullptr;
  raw_ptr<views::WebView> devtools_view_ = nullptr;
  std::unique_ptr<ShellWebContents> chrome_contents_;
  // On tab_'s WebContents, while there is one.
  std::unique_ptr<PointerObserver> pointer_observer_;
#if defined(USE_AURA)
  // On chrome_contents_'s window, while there is one.
  std::unique_ptr<TitlebarDragFilter> titlebar_drag_filter_;
#endif
  DevToolsContentsResizingStrategy devtools_strategy_;
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PANE_CONTAINER_H_
