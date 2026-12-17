// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#import <AppKit/AppKit.h>

#include <cmath>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "chrome/browser/ui/views/squishy_shell/shell_mac.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "chrome/browser/ui/views/squishy_shell/window_input_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/window_input_platform.h"
#include "ui/gfx/geometry/point.h"
#include "ui/views/widget/widget.h"

namespace squishy_shell {

namespace {

// The macOS side: vibrancy, traffic lights, OS Mode over the menu bar and the
// notch, and the trackpad gesture monitor.
class MacWindowInput : public WindowInputPlatform {
 public:
  MacWindowInput(base::WeakPtr<WindowInputBridge> input_bridge,
                 views::Widget* window_widget,
                 base::RepeatingClosure on_state_changed)
      : widget(window_widget),
        traffic_lights(window_widget),
        os_mode(window_widget, std::move(on_state_changed)),
        window(window_widget->GetNativeWindow().GetNativeNSWindow()),
        bridge(std::move(input_bridge)) {
    // `this` outlives the monitor: ~MacWindowInput() removes it, on the main
    // thread.
    MacWindowInput* mac = this;
    monitor = [NSEvent
        addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel |
                                             NSEventMaskSwipe |
                                             NSEventMaskLeftMouseUp
                                     handler:^NSEvent*(NSEvent* event) {
                                       return mac->OnEvent(event);
                                     }];
  }
  ~MacWindowInput() override {
    if (monitor) {
      [NSEvent removeMonitor:monitor];
    }
  }

  // WindowInputPlatform:
  void AddState(base::DictValue& window_state) override {
    const mac::ScreenInsets insets = mac::GetScreenInsets(widget);
    window_state.Set("safeAreaTop", insets.safe_area_top);
    if (insets.notch_left) {
      window_state.Set("notchLeft", RectToDict(*insets.notch_left));
    }
    if (insets.notch_right) {
      window_state.Set("notchRight", RectToDict(*insets.notch_right));
    }
    if (std::optional<mac::TrafficLightsInfo> lights =
            mac::GetTrafficLightsInfo(widget)) {
      window_state.Set("trafficLights",
                       base::DictValue()
                           .Set("visible", lights->visible)
                           .Set("bounds", RectToDict(lights->bounds)));
    }
  }

  bool ApplyVibrancy(const std::string& material) override {
    return mac::SetVibrancy(widget, material);
  }

  void SetTrafficLights(const gfx::Point& origin,
                        bool visible,
                        bool apply) override {
    traffic_lights_state = std::make_pair(origin, visible);
    if (apply) {
      traffic_lights.Set(origin, visible);
    }
  }

  void OnShellUiActiveChanged(bool active) override {
    if (!active) {
      traffic_lights.Reset();
    } else if (traffic_lights_state) {
      traffic_lights.Set(traffic_lights_state->first,
                         traffic_lights_state->second);
    }
  }

  void SetOsMode(bool enabled) override {
    os_mode.SetEnabled(enabled);
    traffic_lights.SetForceHidden(enabled);
  }

  bool IsOsMode() const override { return os_mode.enabled(); }

  void Zoom() override { mac::ZoomWindow(widget); }

  // Every event passes on unchanged (except a titlebar double click): pages
  // still scroll, and Chromium's own history swipe stays the one owner of
  // back / forward navigation. SwipeGesture only tells the shell.
  NSEvent* OnEvent(NSEvent* event) {
    if (event.window != window || !bridge) {
      return event;
    }
    if (event.type == NSEventTypeLeftMouseUp) {
      return OnMouseUp(event);
    }
    if (event.type == NSEventTypeSwipe) {
      // Three-finger swipes: horizontal ones only.
      if (event.deltaX != 0) {
        const char* swipe = event.deltaX > 0 ? "left" : "right";
        bridge->OnSwipe(swipe, "begin", 0);
        bridge->OnSwipe(swipe, "end", 1);
      }
      return event;
    }
    OnScroll(event);
    return event;
  }

  MacWindowInput(const MacWindowInput&) = delete;
  MacWindowInput& operator=(const MacWindowInput&) = delete;

 private:
  NSEvent* OnMouseUp(NSEvent* event) {
    NSView* content_view = window.contentView;
    if (event.clickCount != 2 || !content_view) {
      return event;
    }
    NSPoint p = [content_view convertPoint:event.locationInWindow fromView:nil];
    gfx::Point flipped(
        static_cast<int>(std::round(p.x)),
        static_cast<int>(std::round(NSHeight(content_view.bounds) - p.y)));
    // In OS Mode the window stays over the whole display.
    if (!bridge->IsDraggableCaptionPoint(flipped) || bridge->IsOsMode()) {
      return event;
    }
    mac::HandleTitlebarDoubleClick(widget);
    return nil;
  }

  // A two-finger trackpad scroll is a swipe when its fingers move mostly
  // sideways. Mouse wheels (no precise deltas), momentum after the fingers
  // lift, and vertical scrolling are never swipes.
  void OnScroll(NSEvent* event) {
    if (!event.hasPreciseScrollingDeltas ||
        event.momentumPhase != NSEventPhaseNone) {
      return;
    }
    const NSEventPhase phase = event.phase;
    if (phase == NSEventPhaseBegan) {
      dx = dy = 0;
      state = State::kUndecided;
      direction = nullptr;
      return;
    }
    if (phase == NSEventPhaseChanged) {
      if (state == State::kVertical) {
        return;
      }
      dx += event.scrollingDeltaX;
      dy += event.scrollingDeltaY;
      if (state == State::kUndecided) {
        if (std::hypot(dx, dy) <= 12) {
          return;
        }
        // Clearly sideways, or it is a scroll for the page.
        if (std::abs(dx) < 2 * std::abs(dy)) {
          state = State::kVertical;
          return;
        }
        state = State::kHorizontal;
        direction = dx > 0 ? "right" : "left";
        bridge->OnSwipe(direction, "begin", 0);
      }
      const base::TimeTicks now = base::TimeTicks::Now();
      if (now - last_update >= base::Milliseconds(16)) {
        last_update = now;
        bridge->OnSwipe(direction, "update", dx);
      }
      return;
    }
    if (phase == NSEventPhaseEnded || phase == NSEventPhaseCancelled) {
      if (state == State::kHorizontal) {
        bridge->OnSwipe(direction, "end", dx);
      }
      state = State::kUndecided;
      direction = nullptr;
    }
  }

  enum class State { kUndecided, kHorizontal, kVertical };

  const raw_ptr<views::Widget> widget;
  mac::TrafficLights traffic_lights;
  mac::OsMode os_mode;
  std::optional<std::pair<gfx::Point, bool>> traffic_lights_state;
  NSWindow* __weak window;
  base::WeakPtr<WindowInputBridge> bridge;
  id monitor = nil;
  double dx = 0;
  double dy = 0;
  State state = State::kUndecided;
  const char* direction = nullptr;
  base::TimeTicks last_update;
};

}  // namespace

// static
std::unique_ptr<WindowInputPlatform> WindowInputPlatform::Create(
    base::WeakPtr<WindowInputBridge> bridge,
    views::Widget* widget,
    base::RepeatingClosure on_state_changed) {
  // Before anything shows: a solid backing that matches the appearance.
  mac::InitializeWindowAppearance(widget);
  return std::make_unique<MacWindowInput>(std::move(bridge), widget,
                                          std::move(on_state_changed));
}

}  // namespace squishy_shell
