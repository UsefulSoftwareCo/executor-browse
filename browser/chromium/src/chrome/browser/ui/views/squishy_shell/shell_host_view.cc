// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shell_host_view.h"

#include <algorithm>
#include <cstdint>
#include <set>
#include <utility>

#include "base/numerics/safe_conversions.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/contents_web_view.h"
#include "chrome/browser/ui/views/squishy_shell/overlay_hit_test.h"
#include "chrome/browser/ui/views/squishy_shell/shell_appearance.h"
#include "chrome/browser/ui/views/squishy_shell/shell_web_contents.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/hit_test.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/background.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/view_targeter.h"
#include "ui/views/view_targeter_delegate.h"

namespace squishy_shell {

namespace {

// What is left of `length` between insets `start` and `end`, never negative.
// In 64 bits: each inset may be as large as an int, so `length - start - end`
// would overflow one.
int InnerLength(int length, int start, int end) {
  return base::saturated_cast<int>(
      std::max<int64_t>(0, int64_t{length} - int64_t{start} - int64_t{end}));
}

// Layer 1's container fills the window but is not itself a target: input
// reaches it only on its panes, and passes to Layer 0 everywhere else.
class PanesView : public views::View, public views::ViewTargeterDelegate {
  METADATA_HEADER(PanesView, views::View)

 public:
  PanesView() { SetEventTargeter(std::make_unique<views::ViewTargeter>(this)); }

  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target,
                         const gfx::Rect& rect) const override {
    for (const views::View* child : children()) {
      if (!child->GetVisible()) {
        continue;
      }
      gfx::RectF in_child(rect);
      views::View::ConvertRectToTarget(this, child, &in_child);
      if (child->HitTestRect(gfx::ToEnclosingRect(in_child))) {
        return true;
      }
    }
    return false;
  }
};

BEGIN_METADATA(PanesView)
END_METADATA

}  // namespace

ShellHostView::ShellHostView(SquishyShellHost& host) : host_(host) {
  SetPaintToLayer();
  SetOpaqueBackground(true);

  base_view_ = AddChildView(std::make_unique<views::WebView>(host_->profile()));
  panes_view_ = AddChildView(std::make_unique<PanesView>());
  panes_view_->SetPaintToLayer();
  panes_view_->layer()->SetFillsBoundsOpaquely(false);
  overlay_view_ =
      AddChildView(std::make_unique<views::WebView>(host_->profile()));
  overlay_hit_test_ = std::make_unique<OverlayHitTest>(overlay_view_);
  bubble_anchor_ = AddChildView(std::make_unique<views::View>());
  bubble_anchor_->SetCanProcessEventsWithinSubtree(false);
  // No overlay rects yet.
  UpdatePresentation();
}

ShellHostView::~ShellHostView() {
  RemoveAllPanes();
  overlay_hit_test_.reset();
  overlay_painting_.RunAndReset();
  base_view_->SetWebContents(nullptr);
  overlay_view_->SetWebContents(nullptr);
}

void ShellHostView::SetOpaqueBackground(bool opaque) {
  if (opaque) {
    SetBackground(views::CreateSolidBackground(ShellBackdropColor()));
    layer()->SetFillsBoundsOpaquely(true);
  } else {
    SetBackground(nullptr);
    layer()->SetFillsBoundsOpaquely(false);
  }
  SchedulePaint();
}

void ShellHostView::SetShellContents(ShellWebContents* base,
                                     ShellWebContents* overlay) {
  base_contents_ = base;
  base_view_->SetWebContents(base ? base->web_contents() : nullptr);
  overlay_painting_.RunAndReset();
  content::WebContents* overlay_contents =
      overlay ? overlay->web_contents() : nullptr;
  overlay_view_->SetWebContents(overlay_contents);
  if (overlay_contents) {
    // Hiding Layer 2's view hides its NSView, which makes its WebContents
    // HIDDEN: the renderer would stop requestAnimationFrame, and with it the
    // layout flush that sends the overlay rects that show it again (Cmd+K
    // would never appear). A hidden capturer keeps it painting
    // (kHiddenButPainting: the page scheduler counts it visible), while the
    // hidden NSView keeps its layer out of the window's compositing.
    overlay_painting_ = overlay_contents->IncrementCapturerCount(
        gfx::Size(), /*stay_hidden=*/true, /*stay_awake=*/true,
        /*is_activity=*/false);
  }
}

base::expected<void, std::string> ShellHostView::ApplyLayout(
    std::vector<PaneLayout> requested,
    std::optional<ActivePaneSlot> active_pane) {
  TabStripModel* model = host_->browser()->GetTabStripModel();
  std::set<int32_t> listed_tabs;
  std::set<std::string> listed;
  std::vector<std::pair<std::string, PaneLayout>> panes;
  for (PaneLayout& pane : requested) {
    const std::string key =
        pane.window_id ? "w" + *pane.window_id
                       : "t" + base::NumberToString(pane.tab.raw_value());
    tabs::TabInterface* tab = pane.tab.Get();
    if (!tab || model->GetIndexOfTab(tab) == TabStripModel::kNoTab) {
      // The shell laid out a tab that closed or left the window since its
      // last TabsChanged; its next layout drops it. The rest still applies,
      // and a windowId pane keeps its titlebar page.
      VLOG(1) << "shell.setLayout: tab " << pane.tab.raw_value()
              << " is not in this window; its pane is skipped";
      if (pane.window_id) {
        listed.insert(key);
      }
      continue;
    }
    if (!listed_tabs.insert(pane.tab.raw_value()).second) {
      return base::unexpected(
          base::StrCat({"tab ", base::NumberToString(pane.tab.raw_value()),
                        " is listed twice"}));
    }
    if (!listed.insert(key).second) {
      return base::unexpected(
          base::StrCat({"windowId ", *pane.window_id, " is listed twice"}));
    }
    panes.emplace_back(key, std::move(pane));
  }

  // The active pane lets go of a tab a pane of this layout shows (a split
  // with the active tab, say), or goes with its tab when activePane does:
  // a WebContents shows in one view at a time.
  if (active_pane_) {
    if (!active_pane) {
      RemoveActivePane();
    } else if (active_pane_->tab() &&
               listed_tabs.contains(
                   active_pane_->tab()->GetHandle().raw_value())) {
      active_pane_->DetachTab();
    }
  }
  active_pane_slot_ = std::move(active_pane);
  if (active_pane_slot_ && !active_pane_) {
    // Under every other pane; it holds a tab once SyncActivePane() runs.
    active_pane_ = panes_view_->AddChildViewAt(
        std::make_unique<PaneContainer>(*host_, nullptr), 0);
  }
  const size_t first_index = active_pane_ ? 1 : 0;

  // Panes not listed go; their tabs live on unattached.
  for (auto it = panes_by_key_.begin(); it != panes_by_key_.end();) {
    if (listed.contains(it->first)) {
      ++it;
      continue;
    }
    PaneContainer* pane = it->second;
    shell_layouts_.erase(it->first);
    it = panes_by_key_.erase(it);
    panes_view_->RemoveChildViewT(pane);
  }
  // A windowId pane that changes tabs lets go of its old one first: that
  // tab may move into another pane in this same layout.
  for (const auto& [key, layout] : panes) {
    auto existing = panes_by_key_.find(key);
    if (existing != panes_by_key_.end() &&
        existing->second->tab() != layout.tab.Get()) {
      existing->second->DetachTab();
    }
  }

  // Stable by zIndex: equal zIndex keeps the shell's order.
  std::stable_sort(panes.begin(), panes.end(),
                   [](const auto& a, const auto& b) {
                     return a.second.z_index < b.second.z_index;
                   });
  for (size_t i = 0; i < panes.size(); ++i) {
    const auto& [key, layout] = panes[i];
    PaneContainer* pane = nullptr;
    auto existing = panes_by_key_.find(key);
    if (existing != panes_by_key_.end()) {
      pane = existing->second;
      pane->SetTab(layout.tab.Get());
    } else {
      pane = panes_view_->AddChildView(
          std::make_unique<PaneContainer>(*host_, layout.tab.Get()));
      panes_by_key_[key] = pane;
    }
    shell_layouts_[key] = layout;
    pane->Apply(Presented(layout));
    if (panes_view_->GetIndexOf(pane) != first_index + i) {
      panes_view_->ReorderChildView(pane, first_index + i);
    }
  }
  // The active tab may have left the panes (the active pane takes it) or
  // joined them.
  SyncActivePane();
  if (fullscreen_tab_) {
    UpdatePresentation();
  }
  UpdateBubbleAnchor();
  return base::ok();
}

void ShellHostView::SetOverlay(std::vector<gfx::Rect> rects,
                               bool full_window) {
  overlay_hit_test_->Set(std::move(rects), full_window);
  UpdatePresentation();
}

void ShellHostView::SyncActivePane() {
  if (!active_pane_slot_ || !active_pane_) {
    return;
  }
  const ActivePaneSlot& slot = *active_pane_slot_;
  tabs::TabInterface* active =
      host_->browser()->GetTabStripModel()->GetActiveTab();
  // A tab one of the shell's panes shows stays there.
  tabs::TabInterface* tab = active && !FindExplicitPane(active) ? active
                                                                : nullptr;
  const bool tab_changed = active_pane_->tab() != tab;
  // SetTab() also catches a tab whose WebContents was replaced (discarded).
  active_pane_->SetTab(tab);

  PaneLayout layout;
  layout.tab = tab ? tab->GetHandle() : tabs::TabHandle();
  const gfx::Size size = GetLocalBounds().size();
  layout.bounds = gfx::Rect(slot.left, slot.top,
                            InnerLength(size.width(), slot.left, slot.right),
                            InnerLength(size.height(), slot.top, slot.bottom));
  layout.corner_radius = slot.corner_radius;
  layout.shadow = slot.shadow;
  layout.visible = slot.visible && tab &&
                   !(slot.hide_on_blank && SquishyShellHost::IsBlankTab(tab));
  const bool was_visible = active_pane_->GetVisible();
  active_pane_layout_ = layout;
  if (fullscreen_tab_) {
    // Tab fullscreen may start or end with this tab (its pane changed).
    UpdatePresentation();
  } else {
    active_pane_->Apply(layout);
  }
  UpdateBubbleAnchor();
  if (tab_changed || active_pane_->GetVisible() != was_visible) {
    // The active tab's page showed (or went): a declared tab target takes
    // the focus now if it can.
    host_->OnActivePaneSynced();
  }
}

void ShellHostView::RemoveActivePane() {
  if (!active_pane_) {
    return;
  }
  PaneContainer* pane = active_pane_;
  active_pane_ = nullptr;
  active_pane_slot_.reset();
  pane->Release();
  panes_view_->RemoveChildViewT(pane);
}

PaneContainer* ShellHostView::FindExplicitPane(
    const tabs::TabInterface* tab) {
  if (!tab) {
    return nullptr;
  }
  for (auto& [key, pane] : panes_by_key_) {
    if (pane->tab() == tab) {
      return pane;
    }
  }
  return nullptr;
}

void ShellHostView::SetTabFullscreen(const tabs::TabInterface* tab) {
  // A tab without a pane has nothing to fill the window with.
  std::optional<tabs::TabHandle> fullscreen_tab;
  if (tab && FindPane(tab)) {
    fullscreen_tab = const_cast<tabs::TabInterface*>(tab)->GetHandle();
  }
  if (fullscreen_tab == fullscreen_tab_) {
    return;
  }
  fullscreen_tab_ = fullscreen_tab;
  UpdatePresentation();
}

bool ShellHostView::IsTabFullscreen() const {
  return fullscreen_tab_.has_value();
}

PaneLayout ShellHostView::Presented(const PaneLayout& layout) const {
  if (!fullscreen_tab_) {
    return layout;
  }
  PaneLayout presented = layout;
  if (layout.tab != *fullscreen_tab_) {
    presented.visible = false;
    return presented;
  }
  presented.bounds = GetLocalBounds();
  presented.corner_radius = 0;
  presented.shadow = false;
  presented.visible = true;
  presented.chrome_url.reset();
  presented.content_insets.reset();
  return presented;
}

void ShellHostView::UpdatePresentation() {
  // The fullscreen tab's pane went (the tab closed or the shell dropped it):
  // the shell's layout shows again.
  if (fullscreen_tab_ && !FindPane(fullscreen_tab_->Get())) {
    fullscreen_tab_.reset();
  }
  // Hidden panes need no restacking: their zIndex order stays the shell's.
  for (auto& [key, pane] : panes_by_key_) {
    auto layout = shell_layouts_.find(key);
    if (layout != shell_layouts_.end()) {
      pane->Apply(Presented(layout->second));
    }
  }
  if (active_pane_) {
    active_pane_->Apply(Presented(active_pane_layout_));
  }
  base_view_->SetVisible(!fullscreen_tab_);
  UpdateBubbleAnchor();
  const bool overlay_visible =
      !fullscreen_tab_ && (overlay_hit_test_->full_window() ||
                           !overlay_hit_test_->rects().empty());
  if (overlay_view_->GetVisible() == overlay_visible) {
    return;
  }
  // Layer 2 losing its last rect while it has the focus (Cmd+K closed): the
  // focus goes to the shell's focus target, not to whatever view comes next.
  views::FocusManager* focus_manager = GetFocusManager();
  if (!overlay_visible && focus_manager &&
      overlay_view_->Contains(focus_manager->GetFocusedView())) {
    focus_manager->ClearFocus();
  }
  overlay_view_->SetVisible(overlay_visible);
  host_->OnOverlayVisibilityChanged(overlay_visible);
}

PaneContainer* ShellHostView::FindPane(const tabs::TabInterface* tab) {
  if (!tab) {
    return nullptr;
  }
  if (PaneContainer* pane = FindExplicitPane(tab)) {
    return pane;
  }
  return active_pane_ && active_pane_->tab() == tab ? active_pane_.get()
                                                    : nullptr;
}

PaneContainer* ShellHostView::FindPaneForContents(
    const content::WebContents* contents) {
  if (!contents) {
    return nullptr;
  }
  for (PaneContainer* pane : panes()) {
    if (pane->contents_view()->web_contents() == contents) {
      return pane;
    }
  }
  return nullptr;
}

std::vector<PaneContainer*> ShellHostView::panes() {
  std::vector<PaneContainer*> result;
  if (active_pane_) {
    result.push_back(active_pane_);
  }
  for (auto& [key, pane] : panes_by_key_) {
    result.push_back(pane);
  }
  return result;
}

void ShellHostView::RemovePane(const tabs::TabInterface* tab) {
  if (active_pane_ && tab && active_pane_->tab() == tab) {
    // The active pane stays; SyncActivePane() gives it the next active tab
    // (in this same tab strip change, when the active tab closed).
    active_pane_->DetachTab();
    active_pane_layout_.tab = tabs::TabHandle();
    active_pane_layout_.visible = false;
    active_pane_->Apply(Presented(active_pane_layout_));
    if (fullscreen_tab_) {
      UpdatePresentation();
    }
    UpdateBubbleAnchor();
    host_->ScheduleEnsureFocus();
    return;
  }
  for (auto it = panes_by_key_.begin(); it != panes_by_key_.end(); ++it) {
    PaneContainer* pane = it->second;
    if (pane->tab() != tab) {
      continue;
    }
    if (pane->layout().window_id) {
      // The Desktop window lives on, empty, until the shell lays it out
      // with another tab or drops it.
      pane->SetTab(nullptr);
    } else {
      shell_layouts_.erase(it->first);
      panes_by_key_.erase(it);
      panes_view_->RemoveChildViewT(pane);
    }
    if (fullscreen_tab_) {
      UpdatePresentation();
    }
    UpdateBubbleAnchor();
    // The pane may have held the focus.
    host_->ScheduleEnsureFocus();
    return;
  }
}

void ShellHostView::RemoveAllPanes() {
  // The next shell (or the shell after stock chrome) declares its own.
  RemoveActivePane();
  for (auto& [key, pane] : panes_by_key_) {
    pane->Release();
  }
  std::map<std::string, raw_ptr<PaneContainer>> panes;
  panes.swap(panes_by_key_);
  shell_layouts_.clear();
  fullscreen_tab_.reset();
  for (auto& [key, pane] : panes) {
    panes_view_->RemoveChildViewT(pane.get());
  }
  UpdateBubbleAnchor();
}

void ShellHostView::UpdateBubbleAnchor() {
  if (!bubble_anchor_) {
    return;
  }
  gfx::Point origin = kBubbleAnchorFallback;
  tabs::TabInterface* active =
      host_->browser()->GetTabStripModel()->GetActiveTab();
  if (PaneContainer* pane = FindPane(active); pane && pane->GetVisible()) {
    // Panes are laid out in this view's coordinates (Layer 1 fills it).
    const gfx::Rect page = pane->GetPageBounds();
    origin = gfx::Point(page.x() + kBubbleAnchorInset, page.y());
  }
  bubble_anchor_->SetBoundsRect(gfx::Rect(origin, gfx::Size(1, 1)));
}

int ShellHostView::NonClientHitTest(const gfx::Point& point) {
  if (!GetLocalBounds().Contains(point)) {
    return HTNOWHERE;
  }
  views::View* target = GetEventHandlerForPoint(point);
  if (base_contents_ && target &&
      (target == base_view_ || base_view_->Contains(target))) {
    gfx::Point in_base = point;
    views::View::ConvertPointToTarget(this, base_view_, &in_base);
    if (base_contents_->draggable_region().contains(in_base.x(), in_base.y())) {
      return HTCAPTION;
    }
  }
  return HTCLIENT;
}

void ShellHostView::Layout(PassKey) {
  const gfx::Rect bounds = GetLocalBounds();
  base_view_->SetBoundsRect(bounds);
  panes_view_->SetBoundsRect(bounds);
  overlay_view_->SetBoundsRect(bounds);
  // The active pane follows the window's size in this same frame (no
  // shell.setLayout round trip while the window is resized).
  SyncActivePane();
  if (fullscreen_tab_) {
    // The fullscreen pane follows the window's size.
    UpdatePresentation();
  }
  UpdateBubbleAnchor();
}

BEGIN_METADATA(ShellHostView)
END_METADATA

}  // namespace squishy_shell
