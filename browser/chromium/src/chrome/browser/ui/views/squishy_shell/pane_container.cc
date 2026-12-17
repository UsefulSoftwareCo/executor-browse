// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/pane_container.h"

#include <algorithm>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/devtools/devtools_window.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/frame/contents_web_view.h"
#include "chrome/browser/ui/views/squishy_shell/shell_web_contents.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "net/base/url_util.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/shadow_value.h"
#include "ui/gfx/skia_paint_util.h"
#include "ui/views/controls/native/native_view_host.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/view_targeter.h"

#if defined(USE_AURA)
#include "ui/aura/window.h"
#include "ui/events/event.h"
#include "ui/events/event_handler.h"
#endif

namespace squishy_shell {

PaneLayout::PaneLayout() = default;
PaneLayout::PaneLayout(const PaneLayout&) = default;
PaneLayout& PaneLayout::operator=(const PaneLayout&) = default;
PaneLayout::~PaneLayout() = default;

bool PaneLayout::operator==(const PaneLayout& other) const {
  return tab.raw_value() == other.tab.raw_value() && bounds == other.bounds &&
         z_index == other.z_index && corner_radius == other.corner_radius &&
         shadow == other.shadow && visible == other.visible &&
         chrome_url == other.chrome_url &&
         chrome_height == other.chrome_height &&
         content_insets == other.content_insets && window_id == other.window_id;
}

gfx::Insets PaneLayout::EffectiveContentInsets() const {
  return content_insets.value_or(gfx::Insets::TLBR(chrome_height, 0, 0, 0));
}

bool PaneLayout::IsFullFrameChrome() const {
  return chrome_url && content_insets &&
         (content_insets->left() || content_insets->right() ||
          content_insets->bottom());
}

namespace {

// Titlebar URLs that differ only in query order or fragment are one page:
// the titlebar stays loaded instead of navigating again.
bool SameShellPage(const GURL& a, const GURL& b) {
  if (a == b) {
    return true;
  }
  if (a.GetWithoutRef().GetWithEmptyPath() !=
          b.GetWithoutRef().GetWithEmptyPath() ||
      a.path() != b.path()) {
    return false;
  }
  auto query = [](const GURL& url) {
    std::vector<std::pair<std::string, std::string>> pairs;
    for (net::QueryIterator it(url); !it.IsAtEnd(); it.Advance()) {
      pairs.emplace_back(it.GetKey(), it.GetUnescapedValue());
    }
    std::sort(pairs.begin(), pairs.end());
    return pairs;
  };
  return query(a) == query(b);
}

// `url` without its `key` query parameter.
GURL WithoutQueryParameter(const GURL& url, std::string_view key) {
  if (!url.has_query()) {
    return url;
  }
  std::vector<std::string> kept;
  for (net::QueryIterator it(url); !it.IsAtEnd(); it.Advance()) {
    if (it.GetKey() != key) {
      kept.push_back(base::StrCat({it.GetKey(), "=", it.GetValue()}));
    }
  }
  GURL::Replacements replacements;
  const std::string query = base::JoinString(kept, "&");
  if (query.empty()) {
    replacements.ClearQuery();
  } else {
    replacements.SetQueryStr(query);
  }
  return url.ReplaceComponents(replacements);
}

}  // namespace

// Covers the titlebar and claims exactly its -webkit-app-region: drag areas,
// so a press there reaches views (not the titlebar page) and drags the pane.
class PaneContainer::DragHandle : public views::View,
                                  public views::ViewTargeterDelegate {
  METADATA_HEADER(DragHandle, views::View)

 public:
  explicit DragHandle(PaneContainer* pane) : pane_(pane) {
    SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
  }

  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target,
                         const gfx::Rect& rect) const override {
    ShellWebContents* chrome = pane_->chrome_contents();
    if (!chrome || !GetVisible()) {
      return false;
    }
    return chrome->draggable_region().contains(rect.CenterPoint().x(),
                                               rect.CenterPoint().y());
  }

  // views::View:
  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (!event.IsOnlyLeftMouseButton()) {
      return false;
    }
    start_ = event.root_location();
    Report("start", gfx::Vector2d());
    return true;
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (start_) {
      Report("move", event.root_location() - *start_);
    }
    return true;
  }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    if (start_) {
      Report("end", event.root_location() - *start_);
      start_.reset();
    }
  }
  void OnMouseCaptureLost() override {
    if (start_) {
      Report("end", gfx::Vector2d());
      start_.reset();
    }
  }

 private:
  void Report(const char* phase, gfx::Vector2d delta) {
    pane_->host_->EmitPaneDragDelta(*pane_, delta, phase);
  }

  const raw_ptr<PaneContainer> pane_;
  std::optional<gfx::Point> start_;
};

BEGIN_METADATA(PaneContainer, DragHandle)
END_METADATA

// The person's pointer presses in the tab's page (any frame of it: content
// reports user interaction for every widget of the primary frame tree), on
// macOS and Aura alike. CDP input (Input.dispatchMouseEvent and
// Input.dispatchTouchEvent carry blink::WebInputEvent::kFromDebugger) is an
// agent's, not the person's, and never counts.
class PaneContainer::PointerObserver : public content::WebContentsObserver {
 public:
  PointerObserver(PaneContainer* pane, content::WebContents* contents)
      : content::WebContentsObserver(contents), pane_(pane) {}

  // content::WebContentsObserver:
  void DidGetUserInteraction(const blink::WebInputEvent& event) override {
    const blink::WebInputEvent::Type type = event.GetType();
    if (type != blink::WebInputEvent::Type::kMouseDown &&
        type != blink::WebInputEvent::Type::kTouchStart) {
      return;
    }
    if (event.GetModifiers() & blink::WebInputEvent::kFromDebugger) {
      return;
    }
    pane_->OnPointerPressed();
  }

 private:
  const raw_ptr<PaneContainer> pane_;
};

#if defined(USE_AURA)
// On Aura the titlebar page's native window is above every views::View of
// the window, so a press over it never reaches the DragHandle. This handler,
// before the page's window (and its renderer's) sees an event, claims the
// presses in the page's drag areas and drags the pane as the DragHandle does.
class PaneContainer::TitlebarDragFilter : public ui::EventHandler {
 public:
  TitlebarDragFilter(PaneContainer* pane, aura::Window* window)
      : pane_(pane), window_(window) {
    window_->AddPreTargetHandler(this);
  }
  TitlebarDragFilter(const TitlebarDragFilter&) = delete;
  TitlebarDragFilter& operator=(const TitlebarDragFilter&) = delete;
  ~TitlebarDragFilter() override { window_->RemovePreTargetHandler(this); }

  // ui::EventHandler:
  void OnMouseEvent(ui::MouseEvent* event) override {
    switch (event->type()) {
      case ui::EventType::kMousePressed:
        if (!event->IsOnlyLeftMouseButton() || !InDragArea(*event)) {
          return;
        }
        start_ = event->root_location();
        Report("start", gfx::Vector2d());
        event->StopPropagation();
        return;
      case ui::EventType::kMouseDragged:
        if (start_) {
          Report("move", event->root_location() - *start_);
          event->StopPropagation();
        }
        return;
      case ui::EventType::kMouseReleased:
        if (start_) {
          Report("end", event->root_location() - *start_);
          start_.reset();
          event->StopPropagation();
        }
        return;
      case ui::EventType::kMouseCaptureChanged:
        if (start_) {
          Report("end", gfx::Vector2d());
          start_.reset();
        }
        return;
      default:
        return;
    }
  }

 private:
  bool InDragArea(const ui::MouseEvent& event) const {
    ShellWebContents* chrome = pane_->chrome_contents();
    if (!chrome || !pane_->chrome_view_->GetVisible()) {
      return false;
    }
    gfx::Point point = event.location();
    aura::Window::ConvertPointToTarget(
        static_cast<aura::Window*>(event.target()), window_, &point);
    return chrome->draggable_region().contains(point.x(), point.y());
  }

  void Report(const char* phase, gfx::Vector2d delta) {
    pane_->host_->EmitPaneDragDelta(*pane_, delta, phase);
  }

  const raw_ptr<PaneContainer> pane_;
  const raw_ptr<aura::Window> window_;
  std::optional<gfx::Point> start_;
};
#endif  // defined(USE_AURA)

PaneContainer::PaneContainer(SquishyShellHost& host, tabs::TabInterface* tab)
    : host_(host), tab_(tab) {
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  SetEventTargeter(std::make_unique<views::ViewTargeter>(this));

  clip_ = AddChildView(std::make_unique<views::View>());
  clip_->SetPaintToLayer();
  clip_->layer()->SetFillsBoundsOpaquely(false);
  clip_->layer()->SetMasksToBounds(true);

  contents_view_ =
      clip_->AddChildView(std::make_unique<ContentsWebView>(host_->profile()));
  devtools_view_ =
      clip_->AddChildView(std::make_unique<views::WebView>(host_->profile()));
  devtools_view_->SetVisible(false);
  chrome_view_ =
      clip_->AddChildView(std::make_unique<views::WebView>(host_->profile()));
  chrome_view_->SetVisible(false);
  drag_handle_ = clip_->AddChildView(std::make_unique<DragHandle>(this));
  drag_handle_->SetVisible(false);

  AttachContents();
  UpdateDevTools();
}

PaneContainer::~PaneContainer() {
  Release();
}

void PaneContainer::AttachContents() {
  content::WebContents* contents = tab_ ? tab_->GetContents() : nullptr;
  pointer_observer_ =
      contents ? std::make_unique<PointerObserver>(this, contents) : nullptr;
  // ContentsWebView paints the page background color (#343434 dark) while it
  // holds no WebContents: hidden then, nothing shows through the pane until
  // the shell's next layout.
  views::FocusManager* focus_manager = GetFocusManager();
  const bool drop_focus =
      !contents && focus_manager &&
      contents_view_->Contains(focus_manager->GetFocusedView());
  if (drop_focus) {
    // Hiding a focused view advances the focus to whatever view comes next;
    // the shell's focus target takes it instead.
    focus_manager->ClearFocus();
  }
  contents_view_->SetWebContents(contents);
  contents_view_->SetVisible(contents != nullptr);
  if (drop_focus) {
    host_->ScheduleEnsureFocus();
  }
}

void PaneContainer::OnPointerPressed() {
  if (tab_) {
    host_->OnPanePointerPressed(tab_);
  }
}

void PaneContainer::Release() {
#if defined(USE_AURA)
  titlebar_drag_filter_.reset();
#endif
  pointer_observer_.reset();
  if (contents_view_) {
    contents_view_->SetWebContents(nullptr);
  }
  if (devtools_view_) {
    devtools_view_->SetWebContents(nullptr);
  }
  if (chrome_view_) {
    chrome_view_->SetWebContents(nullptr);
  }
  chrome_contents_.reset();
}

int PaneContainer::ShadowMargin() const {
  return layout_.shadow ? kShadowMargin : 0;
}

gfx::Rect PaneContainer::GetPaneBounds() const {
  return layout_.bounds;
}

gfx::Rect PaneContainer::GetPageBounds() const {
  gfx::Rect page = layout_.bounds;
  if (layout_.chrome_url) {
    page.Inset(layout_.EffectiveContentInsets());
  }
  return page;
}

void PaneContainer::Apply(const PaneLayout& layout) {
  if (applied_ && layout == layout_) {
    return;
  }
  const bool first = !applied_;
  applied_ = true;
  const bool chrome_changed = first ||
                              layout.chrome_url != layout_.chrome_url ||
                              layout.chrome_height != layout_.chrome_height ||
                              layout.content_insets != layout_.content_insets ||
                              layout.window_id != layout_.window_id;
  // The shadow is painted into this view's layer: repaint only when its
  // look or size changes, not when the pane just moves.
  const bool repaint = first || layout.shadow != layout_.shadow ||
                       layout.corner_radius != layout_.corner_radius ||
                       (layout.shadow &&
                        layout.bounds.size() != layout_.bounds.size());
  const bool reclip =
      chrome_changed || layout.corner_radius != layout_.corner_radius;
  layout_ = layout;
  gfx::Rect outer = layout_.bounds;
  outer.Outset(ShadowMargin());
  SetBoundsRect(outer);
  if (chrome_changed) {
    UpdateChrome();
  }
  if (reclip) {
    UpdateClip();
  }
  SetVisible(layout_.visible);
  if (chrome_changed) {
    InvalidateLayout();
  }
  if (repaint) {
    SchedulePaint();
  }
}

GURL PaneContainer::ChromeUrlForTab() const {
  // The titlebar page learns which tab it decorates from ?tabId=, and a
  // Desktop window's from ?windowId=.
  GURL url = *layout_.chrome_url;
  if (tab_) {
    url = net::AppendOrReplaceQueryParameter(
        url, "tabId", base::NumberToString(tab_->GetHandle().raw_value()));
  }
  if (layout_.window_id) {
    url =
        net::AppendOrReplaceQueryParameter(url, "windowId", *layout_.window_id);
  }
  return url;
}

void PaneContainer::UpdateChrome() {
  if (!layout_.chrome_url) {
    // Keep chrome_contents_ warm across layout switches so switching back to
    // floating Desktop windows shows titlebars immediately with zero reload.
    chrome_view_->SetVisible(false);
    drag_handle_->SetVisible(false);
    return;
  }
  const GURL url = ChromeUrlForTab();
  if (!chrome_contents_) {
    chrome_contents_ = host_->TakePaneChromeContents();
    chrome_contents_->SetDraggableRegionChangedCallback(base::BindRepeating(
        &views::View::SchedulePaint, base::Unretained(drag_handle_.get())));
    chrome_view_->SetWebContents(chrome_contents_->web_contents());
#if defined(USE_AURA)
    titlebar_drag_filter_ = std::make_unique<TitlebarDragFilter>(
        this, chrome_contents_->web_contents()->GetNativeView());
#endif
    chrome_contents_->Navigate(url);
  } else if (layout_.window_id
                 ? !SameShellPage(
                       WithoutQueryParameter(chrome_contents_->url(), "tabId"),
                       WithoutQueryParameter(url, "tabId"))
                 : !SameShellPage(chrome_contents_->url(), url)) {
    // A windowId pane's titlebar follows its tab through PaneTabChanged,
    // not a reload.
    chrome_contents_->Navigate(url);
  }
  chrome_view_->SetVisible(true);
  drag_handle_->SetVisible(true);
  // A full-frame titlebar page is behind the tab's page (which covers its
  // inset hole); a top titlebar does not overlap it and stays on top.
  if (layout_.IsFullFrameChrome()) {
    clip_->ReorderChildView(chrome_view_, 0);
    clip_->ReorderChildView(drag_handle_, 1);
  } else {
    clip_->ReorderChildView(chrome_view_, clip_->children().size());
    clip_->ReorderChildView(drag_handle_, clip_->children().size());
  }
}

void PaneContainer::SetTab(tabs::TabInterface* tab) {
  // The same tab with another WebContents (discarded and reloaded, or
  // prerendered into place) attaches again.
  if (tab == tab_ &&
      (!tab_ || contents_view_->web_contents() == tab_->GetContents())) {
    return;
  }
  DetachTab();
  tab_ = tab;
  if (tab_) {
    AttachContents();
    UpdateDevTools();
  }
  NotifyChromeOfTab();
}

void PaneContainer::DetachTab() {
  if (!tab_) {
    return;
  }
  tab_ = nullptr;
  AttachContents();
  devtools_view_->SetWebContents(nullptr);
  UpdateDevTools();
}

void PaneContainer::NotifyChromeOfTab() {
  if (!chrome_contents_) {
    return;
  }
  base::DictValue event;
  event.Set("_tag", "PaneTabChanged");
  if (tab_) {
    event.Set("tabId", base::NumberToString(tab_->GetHandle().raw_value()));
  }
  if (layout_.window_id) {
    event.Set("windowId", *layout_.window_id);
  }
  chrome_contents_->bridge().SendEvent(event);
}

void PaneContainer::UpdateClip() {
  const float radius = layout_.corner_radius;
  clip_->layer()->SetRoundedCornerRadius(gfx::RoundedCornersF(radius));
  clip_->layer()->SetIsFastRoundedCorner(true);
  // The page's own layer is clipped too (the clip above covers it on macOS,
  // this keeps hit testing and native views consistent).
  const bool has_chrome = chrome_view_->GetVisible();
  if (has_chrome && layout_.content_insets) {
    // The page rounds only the pane corners it touches; a full-frame
    // titlebar page rounds all four.
    const gfx::Insets insets = *layout_.content_insets;
    auto corner = [radius](int a, int b) {
      return a == 0 && b == 0 ? radius : 0.0f;
    };
    contents_view_->holder()->SetNativeViewCornerRadii(
        gfx::RoundedCornersF(corner(insets.top(), insets.left()),
                             corner(insets.top(), insets.right()),
                             corner(insets.bottom(), insets.right()),
                             corner(insets.bottom(), insets.left())));
    chrome_view_->holder()->SetNativeViewCornerRadii(
        layout_.IsFullFrameChrome()
            ? gfx::RoundedCornersF(radius)
            : gfx::RoundedCornersF(radius, radius, 0, 0));
    return;
  }
  contents_view_->holder()->SetNativeViewCornerRadii(
      has_chrome ? gfx::RoundedCornersF(0, 0, radius, radius)
                 : gfx::RoundedCornersF(radius));
  if (has_chrome) {
    chrome_view_->holder()->SetNativeViewCornerRadii(
        gfx::RoundedCornersF(radius, radius, 0, 0));
  }
}

void PaneContainer::UpdateDevTools() {
  content::WebContents* contents = tab_ ? tab_->GetContents() : nullptr;
  DevToolsContentsResizingStrategy strategy;
  content::WebContents* devtools =
      contents ? DevToolsWindow::GetInTabWebContents(contents, &strategy)
               : nullptr;
  if (devtools_view_->web_contents() != devtools) {
    devtools_view_->SetWebContents(devtools);
  }
  devtools_view_->SetVisible(devtools != nullptr);
  if (devtools) {
    devtools_strategy_.CopyFrom(strategy);
  } else {
    devtools_strategy_.CopyFrom(DevToolsContentsResizingStrategy());
  }
  // Docked DevTools that hide the page go over it, otherwise under it.
  if (devtools) {
    const size_t contents_index = clip_->GetIndexOf(contents_view_).value();
    const size_t devtools_index = clip_->GetIndexOf(devtools_view_).value();
    if (strategy.hide_inspected_contents() !=
        (devtools_index > contents_index)) {
      clip_->ReorderChildView(devtools_view_, contents_index);
    }
  }
  InvalidateLayout();
}

void PaneContainer::Layout(PassKey) {
  const int margin = ShadowMargin();
  gfx::Rect inner = GetLocalBounds();
  inner.Inset(margin);
  clip_->SetBoundsRect(inner);

  gfx::Rect content_area(inner.size());
  if (chrome_view_->GetVisible()) {
    const gfx::Insets insets = layout_.EffectiveContentInsets();
    if (layout_.IsFullFrameChrome()) {
      // The titlebar page fills the pane; the page sits in its inset hole.
      chrome_view_->SetBounds(0, 0, inner.width(), inner.height());
      drag_handle_->SetBounds(0, 0, inner.width(), inner.height());
      const int left = std::clamp(insets.left(), 0, inner.width());
      const int right = std::clamp(insets.right(), 0, inner.width() - left);
      const int top = std::clamp(insets.top(), 0, inner.height());
      const int bottom = std::clamp(insets.bottom(), 0, inner.height() - top);
      content_area = gfx::Rect(left, top, inner.width() - left - right,
                               inner.height() - top - bottom);
    } else {
      const int chrome_height = std::clamp(insets.top(), 0, inner.height());
      chrome_view_->SetBounds(0, 0, inner.width(), chrome_height);
      drag_handle_->SetBounds(0, 0, inner.width(), chrome_height);
      content_area = gfx::Rect(0, chrome_height, inner.width(),
                               inner.height() - chrome_height);
    }
  }
  if (devtools_view_->GetVisible()) {
    gfx::Rect devtools_bounds;
    gfx::Rect contents_bounds;
    ApplyDevToolsContentsResizingStrategy(devtools_strategy_, content_area,
                                          &devtools_bounds, &contents_bounds);
    devtools_view_->SetBoundsRect(devtools_bounds);
    contents_view_->SetBoundsRect(contents_bounds);
  } else {
    contents_view_->SetBoundsRect(content_area);
  }
}

void PaneContainer::OnPaint(gfx::Canvas* canvas) {
  if (!layout_.shadow) {
    return;
  }
  // A key shadow and an ambient one, like a floating macOS window.
  const gfx::ShadowValues shadows = {
      gfx::ShadowValue(gfx::Vector2d(0, 12), 36,
                       SkColorSetA(SK_ColorBLACK, 0x59)),
      gfx::ShadowValue(gfx::Vector2d(0, 0), 2,
                       SkColorSetA(SK_ColorBLACK, 0x33)),
  };
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(SK_ColorTRANSPARENT);
  flags.setLooper(gfx::CreateShadowDrawLooper(shadows));
  gfx::Rect inner = GetLocalBounds();
  inner.Inset(ShadowMargin());
  canvas->DrawRoundRect(gfx::RectF(inner), layout_.corner_radius, flags);
}

bool PaneContainer::DoesIntersectRect(const views::View* target,
                                      const gfx::Rect& rect) const {
  // The shadow margin is not part of the pane.
  gfx::Rect inner = GetLocalBounds();
  inner.Inset(ShadowMargin());
  return inner.Intersects(rect);
}

BEGIN_METADATA(PaneContainer)
END_METADATA

}  // namespace squishy_shell
