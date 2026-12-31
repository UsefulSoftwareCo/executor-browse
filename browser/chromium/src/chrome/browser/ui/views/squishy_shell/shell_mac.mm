// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shell_mac.h"

#import <AppKit/AppKit.h>
#import <objc/message.h>

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/apple/foundation_util.h"
#include "base/auto_reset.h"
#include "base/functional/callback_helpers.h"
#include "base/strings/stringprintf.h"
#include "base/task/bind_post_task.h"
#import "components/remote_cocoa/app_shim/browser_native_widget_window_mac.h"
#import "components/remote_cocoa/app_shim/native_widget_mac_nswindow.h"
#import "components/remote_cocoa/app_shim/native_widget_ns_window_bridge.h"
#include "ui/compositor/compositor.h"
#include "ui/views/cocoa/native_widget_mac_ns_window_host.h"
#include "ui/views/widget/widget.h"

namespace squishy_shell::mac {

namespace {

NSString* const kVibrancyViewIdentifier = @"SquishyShellVibrancy";

NSWindow* WindowOf(views::Widget* widget) {
  return widget ? widget->GetNativeWindow().GetNativeNSWindow() : nil;
}

remote_cocoa::NativeWidgetNSWindowBridge* WindowBridge(views::Widget* widget) {
  if (!widget) {
    return nullptr;
  }
  auto* host = views::NativeWidgetMacNSWindowHost::GetFromNativeWindow(
      widget->GetNativeWindow());
  return host ? host->GetInProcessNSWindowBridge() : nullptr;
}

NSVisualEffectView* FindVibrancyView(NSView* content_view) {
  for (NSView* view in content_view.subviews) {
    if ([view.identifier isEqualToString:kVibrancyViewIdentifier]) {
      return base::apple::ObjCCast<NSVisualEffectView>(view);
    }
  }
  return nil;
}

NSColor* SolidShellBackgroundColor() {
  if (IsDarkAppearance()) {
    return [NSColor colorWithSRGBRed:0x12 / 255.0
                               green:0x16 / 255.0
                                blue:0x1f / 255.0
                               alpha:1.0];
  }
  return [NSColor colorWithSRGBRed:0xec / 255.0
                             green:0xee / 255.0
                              blue:0xf2 / 255.0
                             alpha:1.0];
}

}  // namespace

void PresentTabBeforeFullscreen(views::Widget* widget) {
  auto* compositor = widget ? widget->GetCompositor() : nullptr;
  if (!compositor || !compositor->IsVisible()) {
    return;
  }
  auto* bridge = WindowBridge(widget);
  if (!bridge) {
    return;
  }
  auto resume = bridge->fullscreen_controller().DeferPendingEnterFullscreen(
      base::Milliseconds(100));
  if (resume) {
    // AppKit can run a nested loop. Leave the compositor callback first.
    compositor->RequestSuccessfulPresentationTimeForNextFrame(
        base::IgnoreArgs<const viz::FrameTimingDetails&>(
            base::BindPostTaskToCurrentDefault(std::move(resume))));
    compositor->ScheduleDraw();
  }
}

bool ShouldDeferTabRestore(views::Widget* widget, bool will_cause_resize) {
  auto* bridge = WindowBridge(widget);
  return bridge &&
         bridge->fullscreen_controller().ShouldDeferTabRestore(will_cause_resize);
}

void InitializeWindowAppearance(views::Widget* widget) {
  NSWindow* window = WindowOf(widget);
  if (window) {
    window.backgroundColor = SolidShellBackgroundColor();
    window.titleVisibility = NSWindowTitleHidden;
    if (@available(macOS 11.0, *)) {
      window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    }
  }
}

bool SetVibrancy(views::Widget* widget, const std::string& material) {
  NSVisualEffectMaterial effect = NSVisualEffectMaterialSidebar;
  const bool none = material == "none";
  if (material == "sidebar") {
    effect = NSVisualEffectMaterialSidebar;
  } else if (material == "hud") {
    effect = NSVisualEffectMaterialHUDWindow;
  } else if (material == "under-window") {
    effect = NSVisualEffectMaterialUnderWindowBackground;
  } else if (!none) {
    return false;
  }
  NSWindow* window = WindowOf(widget);
  auto* host = views::NativeWidgetMacNSWindowHost::GetFromNativeWindow(
      widget->GetNativeWindow());
  if (!window || !host) {
    return true;
  }
  NSView* content_view = window.contentView;
  NSVisualEffectView* view = FindVibrancyView(content_view);
  if (none) {
    [view removeFromSuperview];
    host->SetLayerAndCompositorOpaque(true);
    window.opaque = YES;
    window.backgroundColor = SolidShellBackgroundColor();
    return true;
  }
  // A clear window and compositor, so the shell's transparent pixels show
  // the effect. An almost-clear window color avoids AppKit re-invalidating
  // a fully clear window every frame (as Helium's native frame does).
  host->SetLayerAndCompositorOpaque(false);
  window.opaque = NO;
  window.backgroundColor =
      [NSColor.windowBackgroundColor colorWithAlphaComponent:0.001];
  if (!view) {
    view = [[NSVisualEffectView alloc] initWithFrame:content_view.bounds];
    view.identifier = kVibrancyViewIdentifier;
    view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    view.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    view.state = NSVisualEffectStateFollowsWindowActiveState;
    [content_view addSubview:view positioned:NSWindowBelow relativeTo:nil];
  }
  view.material = effect;
  return true;
}

namespace {

// Runs `apply` on `state` now and once more after AppKit finishes the layout
// pass it may have queued, unless `state` is gone by then.
template <typename State>
void ApplyNowAndAfterLayout(const std::shared_ptr<State>& state) {
  state->Apply();
  std::weak_ptr<State> weak = state;
  dispatch_async(dispatch_get_main_queue(), ^{
    if (std::shared_ptr<State> strong = weak.lock()) {
      strong->Apply();
    }
  });
}

// Observes `names` on `object` (every object when nil) for as long as
// `state` lives, applying it on each.
template <typename State>
void ObserveAndApply(const std::shared_ptr<State>& state,
                     NSArray<NSNotificationName>* names,
                     id object) {
  std::weak_ptr<State> weak = state;
  for (NSNotificationName name in names) {
    id obs = [NSNotificationCenter.defaultCenter
        addObserverForName:name
                    object:object
                     queue:nil
                usingBlock:^(NSNotification*) {
                  if (std::shared_ptr<State> strong = weak.lock()) {
                    ApplyNowAndAfterLayout(strong);
                  }
                }];
    [state->observers addObject:obs];
  }
}

void RemoveObservers(NSMutableArray<id>* observers) {
  for (id obs in observers) {
    [NSNotificationCenter.defaultCenter removeObserver:obs];
  }
  [observers removeAllObjects];
}

NSArray<NSButton*>* StandardButtons(NSWindow* window) {
  NSMutableArray* buttons = [NSMutableArray array];
  for (NSWindowButton kind :
       {NSWindowCloseButton, NSWindowMiniaturizeButton, NSWindowZoomButton}) {
    if (NSButton* button = [window standardWindowButton:kind]) {
      [buttons addObject:button];
    }
  }
  return buttons;
}

bool IsFullscreen(NSWindow* window) {
  return (window.styleMask & NSWindowStyleMaskFullScreen) != 0;
}

// Undoes what else may have made a button invisible without hiding it: the
// frame view fading the buttons with the toolbar (alpha), and macOS 27's
// per-button reveal amount.
void MakeOpaque(NSButton* button) {
  button.alphaValue = 1.0;
  SEL reveal = NSSelectorFromString(@"setRevealAmount:");
  if ([button respondsToSelector:reveal]) {
    reinterpret_cast<void (*)(id, SEL, double)>(objc_msgSend)(button, reveal,
                                                              1.0);
  }
}

// In AppKit's fullscreen the titlebar lives in AppKit's own fullscreen window
// and slides in with the menu bar at the screen's top edge. Its buttons are
// the way out (the green one), so they show there whatever the shell or OS
// Mode asked for; AppKit owns their layout.
void ShowForFullscreen(NSWindow* window) {
  for (NSButton* button in StandardButtons(window)) {
    button.hidden = NO;
    MakeOpaque(button);
  }
}

// AppKit draws the window's light top edge in a view beside the titlebar view.
// Both should fill the container, but full screen resizes it to AppKit's own
// height and back to the shell's taller one, which leaves that view short. The
// edge then shows as a line across the toolbar. Nil if AppKit has no such view.
NSView* TitlebarEdgeView(NSView* container) {
  Class edge = NSClassFromString(@"_NSTitlebarDecorationView");
  for (NSView* view in container.subviews) {
    if (edge && [view isKindOfClass:edge]) {
      return view;
    }
  }
  return nil;
}

}  // namespace

struct TrafficLights::State : std::enable_shared_from_this<State> {
  NSWindow* __weak window = nil;
  std::optional<gfx::Point> origin;
  bool visible = true;
  bool force_hidden = false;
  bool applying = false;
  // Distance between the buttons' left edges, measured from AppKit's own
  // layout once it is a sane one.
  std::optional<CGFloat> spacing;
  NSMutableArray<id>* observers = [NSMutableArray array];
  // The titlebar views (AppKit can recreate them) whose frame changes apply
  // the state again.
  NSHashTable<NSView*>* watched = [NSHashTable weakObjectsHashTable];

  // AppKit lays the titlebar out again in its own layout pass (after a
  // resize, a frame change, a style or key change), later than any window
  // notification or deferred block, and posts these views' frame changes
  // part way through it: apply on each, and again once the pass is over.
  void Watch(NSArray<NSView*>* views) {
    std::weak_ptr<State> weak = weak_from_this();
    for (NSView* view in views) {
      if ([watched containsObject:view]) {
        continue;
      }
      [watched addObject:view];
      view.postsFrameChangedNotifications = YES;
      [observers
          addObject:[NSNotificationCenter.defaultCenter
                        addObserverForName:NSViewFrameDidChangeNotification
                                    object:view
                                     queue:nil
                                usingBlock:^(NSNotification*) {
                                  if (std::shared_ptr<State> strong =
                                          weak.lock()) {
                                    ApplyNowAndAfterLayout(strong);
                                  }
                                }]];
    }
  }

  void Apply() {
    NSWindow* strong = window;
    // Setting frames below re-enters through Watch(): ignore that.
    if (!strong || applying) {
      return;
    }
    // AppKit's fullscreen: its buttons, its layout. Exiting applies again.
    if (IsFullscreen(strong)) {
      ShowForFullscreen(strong);
      return;
    }
    base::AutoReset<bool> reentry(&applying, true);
    strong.titleVisibility = NSWindowTitleHidden;
    if (@available(macOS 11.0, *)) {
      strong.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    }
    NSArray<NSButton*>* buttons = StandardButtons(strong);
    if (buttons.count == 0) {
      return;
    }
    const bool show = visible && !force_hidden;
    NSButton* close = buttons[0];
    NSView* titlebar_view = close.superview;
    NSView* container = titlebar_view.superview;
    if (origin && titlebar_view && container) {
      Watch([@[ container, titlebar_view ] arrayByAddingObjectsFromArray:buttons]);
      if (NSView* edge = TitlebarEdgeView(container)) {
        Watch(@[ edge ]);
      }
    }
    if (!spacing && buttons.count > 1) {
      const CGFloat measured = NSMinX(buttons[1].frame) - NSMinX(close.frame);
      if (measured >= NSWidth(close.frame)) {
        spacing = measured;
      }
    }
    for (NSButton* button in buttons) {
      button.hidden = !show;
      if (show) {
        MakeOpaque(button);
      }
    }
    if (show && titlebar_view && container) {
      titlebar_view.hidden = NO;
      container.hidden = NO;
      titlebar_view.alphaValue = 1.0;
      container.alphaValue = 1.0;
      // The titlebar stays above the content view, which the shell fills.
      NSView* theme_frame = container.superview;
      NSView* content_view = strong.contentView;
      if (theme_frame && content_view.superview == theme_frame) {
        NSArray<NSView*>* order = theme_frame.subviews;
        if ([order indexOfObject:container] < [order indexOfObject:content_view]) {
          [theme_frame addSubview:container
                       positioned:NSWindowAbove
                       relativeTo:content_view];
        }
      }
    }
    if (!origin || !titlebar_view || !container) {
      return;
    }
    const CGFloat button_height = NSHeight(close.frame);
    // Size both NSTitlebarContainerView and NSTitlebarView so the buttons
    // never clip at the top edge, and convert top-down DIP origin->y() into
    // titlebar_view's AppKit coordinate system (typically unflipped, y=0 at
    // the bottom).
    const CGFloat titlebar_height =
        std::max<CGFloat>(28.0, 2.0 * origin->y() + button_height);
    // AppKit writes the zoom button last during a title change, after the
    // frame notifications above. Give its layout pass the same geometry so
    // the button never paints at the stock position for a frame.
    auto* browser = base::apple::ObjCCast<BrowserNativeWidgetWindow>(strong);
    browser.shellTitlebarLeadingInset = origin->x();
    browser.shellTitlebarHeight = titlebar_height;
    NSRect container_frame = container.frame;
    container_frame.origin.x = 0;
    container_frame.size.width = NSWidth(strong.frame);
    container_frame.size.height = titlebar_height;
    container_frame.origin.y = NSHeight(strong.frame) - titlebar_height;
    if (!NSEqualRects(container.frame, container_frame)) {
      container.frame = container_frame;
    }
    if (!NSEqualRects(titlebar_view.frame, container.bounds)) {
      titlebar_view.frame = container.bounds;
    }
    NSView* edge = TitlebarEdgeView(container);
    if (edge && !NSEqualRects(edge.frame, container.bounds)) {
      edge.frame = container.bounds;
    }

    const CGFloat step = spacing.value_or(NSWidth(close.frame) + 6);
    const CGFloat button_y =
        titlebar_view.isFlipped
            ? origin->y()
            : NSHeight(titlebar_view.bounds) - origin->y() - button_height;
    for (NSUInteger i = 0; i < buttons.count; ++i) {
      const NSPoint position = NSMakePoint(origin->x() + i * step, button_y);
      if (!NSEqualPoints(buttons[i].frame.origin, position)) {
        [buttons[i] setFrameOrigin:position];
      }
    }
  }
};

TrafficLights::TrafficLights(views::Widget* widget)
    : state_(std::make_shared<State>()) {
  state_->window = WindowOf(widget);
  ObserveAndApply(state_,
                  @[
                    NSWindowDidResizeNotification,
                    NSWindowDidEndLiveResizeNotification,
                    NSWindowDidEnterFullScreenNotification,
                    NSWindowDidExitFullScreenNotification,
                    NSWindowDidBecomeKeyNotification,
                    NSWindowDidResignKeyNotification,
                    NSWindowDidChangeScreenNotification,
                    NSWindowDidChangeBackingPropertiesNotification,
                  ],
                  state_->window);
  // Before the transition, while the window's style may not say fullscreen
  // yet: the buttons must be there when the titlebar first slides in.
  NSWindow* __weak weak_window = state_->window;
  [state_->observers
      addObject:[NSNotificationCenter.defaultCenter
                    addObserverForName:NSWindowWillEnterFullScreenNotification
                                object:state_->window
                                 queue:nil
                            usingBlock:^(NSNotification*) {
                              if (NSWindow* window = weak_window) {
                                ShowForFullscreen(window);
                              }
                            }]];
}

TrafficLights::~TrafficLights() {
  RemoveObservers(state_->observers);
}

void TrafficLights::Set(const gfx::Point& origin, bool visible) {
  state_->origin = origin;
  state_->visible = visible;
  ApplyNowAndAfterLayout(state_);
}

void TrafficLights::SetForceHidden(bool hidden) {
  if (state_->force_hidden == hidden) {
    return;
  }
  state_->force_hidden = hidden;
  ApplyNowAndAfterLayout(state_);
}

void TrafficLights::Reset() {
  // With no origin, Apply() leaves AppKit's own layout alone.
  state_->origin.reset();
  state_->visible = true;
  state_->force_hidden = false;
  NSWindow* window = state_->window;
  auto* browser = base::apple::ObjCCast<BrowserNativeWidgetWindow>(window);
  browser.shellTitlebarHeight = 0;
  browser.shellTitlebarLeadingInset = 0;
  window.titleVisibility = NSWindowTitleVisible;
  if (@available(macOS 11.0, *)) {
    window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleAutomatic;
  }
  for (NSButton* button in StandardButtons(window)) {
    button.hidden = NO;
    MakeOpaque(button);
  }
  // AppKit puts the titlebar back on its next layout.
  [window.contentView.superview setNeedsLayout:YES];
}

std::optional<TrafficLightsInfo> GetTrafficLightsInfo(views::Widget* widget) {
  NSWindow* window = WindowOf(widget);
  NSArray<NSButton*>* buttons = window ? StandardButtons(window) : @[];
  if (buttons.count == 0) {
    return std::nullopt;
  }
  TrafficLightsInfo info;
  info.visible = true;
  NSRect bounds = NSZeroRect;
  for (NSButton* button in buttons) {
    NSWindow* owner = button.window;
    if (!owner) {
      info.visible = false;
      continue;
    }
    NSRect rect = [button convertRect:button.bounds toView:nil];
    // AppKit moves the fullscreen titlebar to a separate sliding window.
    if (owner != window) {
      rect = [window convertRectFromScreen:[owner convertRectToScreen:rect]];
    }
    bool shown =
        owner.visible && owner.alphaValue > 0.01 &&
        !button.hiddenOrHasHiddenAncestor && button.alphaValue > 0.01 &&
        !NSIsEmptyRect(button.visibleRect) &&
        NSContainsRect(
            NSMakeRect(0, 0, NSWidth(window.frame), NSHeight(window.frame)),
            rect);
    for (NSView* view = button.superview; shown && view;
         view = view.superview) {
      shown = view.alphaValue > 0.01;
    }
    info.visible = info.visible && shown;
    bounds = NSUnionRect(bounds, rect);
  }
  // Window coordinates have their origin at the bottom left.
  info.bounds = gfx::Rect(
      static_cast<int>(std::round(NSMinX(bounds))),
      static_cast<int>(std::round(NSHeight(window.frame) - NSMaxY(bounds))),
      static_cast<int>(std::round(NSWidth(bounds))),
      static_cast<int>(std::round(NSHeight(bounds))));
  return info;
}

namespace {

NSScreen* ScreenOf(NSWindow* window) {
  return window.screen ?: NSScreen.screens.firstObject;
}

// `area` (an auxiliary top area of `screen`) in `window`'s coordinates (DIP,
// top-left), or nothing when the screen has no such area.
std::optional<gfx::Rect> AreaInWindow(NSRect area,
                                      NSScreen* screen,
                                      NSWindow* window) {
  if (NSWidth(area) <= 0 || NSHeight(area) <= 0) {
    return std::nullopt;
  }
  // AppKit gives the areas relative to the screen; on the primary screen
  // that is the same as global coordinates.
  if (!NSContainsRect(screen.frame, area)) {
    area = NSOffsetRect(area, NSMinX(screen.frame), NSMinY(screen.frame));
  }
  const NSRect frame = window.frame;
  return gfx::Rect(static_cast<int>(std::round(NSMinX(area) - NSMinX(frame))),
                   static_cast<int>(std::round(NSMaxY(frame) - NSMaxY(area))),
                   static_cast<int>(std::round(NSWidth(area))),
                   static_cast<int>(std::round(NSHeight(area))));
}

// Lets AppKit put `window` over the menu bar strip and the camera housing, or
// keeps it below them again. Without this AppKit constrains a titled window's
// frame to below the menu bar (on a notched display, the housing's height)
// even while the menu bar is hidden.
void SetAllowsFrameOverMenuBar(NSWindow* window, bool allows) {
  if (auto* ns_window =
          base::apple::ObjCCast<NativeWidgetMacNSWindow>(window)) {
    ns_window.allowsFrameOverMenuBar = allows;
  }
}

constexpr NSApplicationPresentationOptions kOsModeOptions =
    NSApplicationPresentationHideDock | NSApplicationPresentationHideMenuBar;

// Every window in OS Mode. The presentation options are the app's, so they
// follow whichever window is key.
NSHashTable<NSWindow*>* OsModeWindows() {
  static NSHashTable<NSWindow*>* windows = [NSHashTable weakObjectsHashTable];
  return windows;
}

// Whether OS Mode set the app's presentation options (and so may reset them).
bool g_os_mode_presentation = false;

void UpdatePresentationOptions() {
  NSWindow* key = NSApp.keyWindow;
  // A bubble, menu or sheet of an OS Mode window keeps it.
  while (key.parentWindow) {
    key = key.parentWindow;
  }
  if (key.sheetParent) {
    key = key.sheetParent;
  }
  const bool want =
      key && [OsModeWindows() containsObject:key] && !IsFullscreen(key);
  if (want) {
    if (NSApp.presentationOptions != kOsModeOptions) {
      NSApp.presentationOptions = kOsModeOptions;
    }
    g_os_mode_presentation = true;
  } else if (g_os_mode_presentation) {
    g_os_mode_presentation = false;
    if (NSApp.presentationOptions == kOsModeOptions) {
      NSApp.presentationOptions = NSApplicationPresentationDefault;
    }
  }
}

}  // namespace

ScreenInsets GetScreenInsets(views::Widget* widget) {
  ScreenInsets insets;
  NSWindow* window = WindowOf(widget);
  NSScreen* screen = window ? ScreenOf(window) : nil;
  if (!screen) {
    return insets;
  }
  insets.safe_area_top =
      static_cast<int>(std::round(screen.safeAreaInsets.top));
  if (insets.safe_area_top > 0) {
    insets.notch_left =
        AreaInWindow(screen.auxiliaryTopLeftArea, screen, window);
    insets.notch_right =
        AreaInWindow(screen.auxiliaryTopRightArea, screen, window);
  }
  return insets;
}

struct OsMode::State {
  NSWindow* __weak window = nil;
  bool enabled = false;
  std::optional<NSRect> saved_frame;
  bool saved_movable = true;
  base::RepeatingClosure on_screen_changed;
  NSMutableArray<id>* observers = [NSMutableArray array];

  // Re-asserts OS Mode: the app's presentation options for the key window,
  // and this window over its screen's whole frame.
  void Apply() {
    UpdatePresentationOptions();
    NSWindow* strong = window;
    if (!enabled || !strong || IsFullscreen(strong) || strong.miniaturized) {
      return;
    }
    NSScreen* screen = ScreenOf(strong);
    if (screen && !NSEqualRects(strong.frame, screen.frame)) {
      [strong setFrame:screen.frame display:YES animate:NO];
    }
  }
};

OsMode::OsMode(views::Widget* widget, base::RepeatingClosure on_screen_changed)
    : state_(std::make_shared<State>()) {
  state_->window = WindowOf(widget);
  state_->on_screen_changed = std::move(on_screen_changed);
  // Any window becoming key moves the presentation options to it.
  ObserveAndApply(state_,
                  @[
                    NSWindowDidBecomeKeyNotification,
                    NSWindowDidExitFullScreenNotification,
                    NSWindowDidDeminiaturizeNotification,
                  ],
                  nil);
  std::weak_ptr<State> weak = state_;
  auto screen_changed = ^(NSNotification*) {
    if (std::shared_ptr<State> strong = weak.lock()) {
      ApplyNowAndAfterLayout(strong);
      strong->on_screen_changed.Run();
    }
  };
  NSNotificationCenter* center = NSNotificationCenter.defaultCenter;
  [state_->observers
      addObject:[center
                    addObserverForName:
                        NSApplicationDidChangeScreenParametersNotification
                                object:nil
                                 queue:nil
                            usingBlock:screen_changed]];
  [state_->observers
      addObject:[center addObserverForName:NSWindowDidChangeScreenNotification
                                    object:state_->window
                                     queue:nil
                                usingBlock:screen_changed]];
  // AppKit's own fullscreen sets its presentation options: hand them over.
  [state_->observers
      addObject:[center
                    addObserverForName:NSWindowWillEnterFullScreenNotification
                                object:state_->window
                                 queue:nil
                            usingBlock:^(NSNotification*) {
                              if (g_os_mode_presentation &&
                                  NSApp.presentationOptions == kOsModeOptions) {
                                g_os_mode_presentation = false;
                                NSApp.presentationOptions =
                                    NSApplicationPresentationDefault;
                              }
                            }]];
}

OsMode::~OsMode() {
  RemoveObservers(state_->observers);
  if (NSWindow* window = state_->window) {
    [OsModeWindows() removeObject:window];
    if (state_->enabled) {
      SetAllowsFrameOverMenuBar(window, false);
    }
  }
  // A closing OS Mode window must not leave the menu bar and Dock hidden.
  UpdatePresentationOptions();
}

bool OsMode::enabled() const {
  return state_->enabled;
}

void OsMode::SetEnabled(bool enabled) {
  NSWindow* window = state_->window;
  if (state_->enabled == enabled || !window) {
    return;
  }
  state_->enabled = enabled;
  if (enabled) {
    // In AppKit's fullscreen, AppKit restores the frame from before it.
    state_->saved_frame = IsFullscreen(window)
                              ? std::nullopt
                              : std::optional<NSRect>(window.frame);
    state_->saved_movable = window.movable;
    window.movable = NO;
    SetAllowsFrameOverMenuBar(window, true);
    [OsModeWindows() addObject:window];
    ApplyNowAndAfterLayout(state_);
    return;
  }
  [OsModeWindows() removeObject:window];
  UpdatePresentationOptions();
  SetAllowsFrameOverMenuBar(window, false);
  window.movable = state_->saved_movable;
  if (std::optional<NSRect> frame = std::exchange(state_->saved_frame, {});
      frame && !IsFullscreen(window)) {
    [window setFrame:*frame display:YES animate:NO];
  }
}

bool IsDarkAppearance() {
  NSAppearanceName name =
      [NSApp.effectiveAppearance bestMatchFromAppearancesWithNames:@[
        NSAppearanceNameAqua, NSAppearanceNameDarkAqua
      ]];
  return [name isEqualToString:NSAppearanceNameDarkAqua];
}

std::string AccentColor() {
  NSColor* color = [NSColor.controlAccentColor
      colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
  if (!color) {
    return "#007aff";
  }
  return base::StringPrintf("#%02x%02x%02x",
                            static_cast<int>(color.redComponent * 255 + 0.5),
                            static_cast<int>(color.greenComponent * 255 + 0.5),
                            static_cast<int>(color.blueComponent * 255 + 0.5));
}

void ZoomWindow(views::Widget* widget) {
  [WindowOf(widget) zoom:nil];
}

void HandleTitlebarDoubleClick(views::Widget* widget) {
  NSWindow* window = WindowOf(widget);
  if (!window) {
    return;
  }
  NSString* action = [[NSUserDefaults standardUserDefaults]
      stringForKey:@"AppleActionOnDoubleClick"];
  if ([action isEqualToString:@"None"]) {
    return;
  }
  if ([action isEqualToString:@"Minimize"]) {
    [window performMiniaturize:nil];
    return;
  }
  if ([action isEqualToString:@"Fill"] &&
      [window respondsToSelector:@selector(_zoomFill:)]) {
    [window performSelector:@selector(_zoomFill:) withObject:nil];
    return;
  }
  [window performZoom:nil];
}

}  // namespace squishy_shell::mac
