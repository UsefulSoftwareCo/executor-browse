// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_MAC_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_MAC_H_

#include <memory>
#include <optional>
#include <string>

#include "base/functional/callback.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"

namespace views {
class Widget;
}  // namespace views

// macOS window chrome for the shell: vibrancy (an NSVisualEffectView behind a
// transparent compositor), the traffic lights' position and visibility, and
// OS Mode (the window takes the whole display, menu bar strip included).
namespace squishy_shell::mac {

// "none", "sidebar", "hud" or "under-window". False for an unknown material.
bool SetVibrancy(views::Widget* widget, const std::string& material);

// Moves the close / minimize / zoom buttons so the first one's top-left is at
// `origin` (window coordinates, DIP), or hides them; AppKit lays the titlebar
// out again on resize and fullscreen, so the position is re-applied then.
class TrafficLights {
 public:
  explicit TrafficLights(views::Widget* widget);
  TrafficLights(const TrafficLights&) = delete;
  TrafficLights& operator=(const TrafficLights&) = delete;
  ~TrafficLights();

  void Set(const gfx::Point& origin, bool visible);
  // Hides the buttons whatever Set() asked for (OS Mode); false goes back to
  // Set()'s state.
  void SetForceHidden(bool hidden);
  // Back to AppKit's own layout (stock chrome).
  void Reset();

  struct State;

 private:
  // Shared with the AppKit observers and deferred re-applies, which hold it
  // weakly, so none of them can outlive it.
  std::shared_ptr<State> state_;
};

// The traffic lights as AppKit has them now: shown (not hidden, opaque, in a
// shown titlebar) and their bounds in window coordinates (DIP, top-left).
struct TrafficLightsInfo {
  bool visible = false;
  gfx::Rect bounds;
};
std::optional<TrafficLightsInfo> GetTrafficLightsInfo(views::Widget* widget);

// The window's screen: the safe area's top inset (the camera housing's
// height; 0 without one) and the menu bar strip's areas either side of the
// housing, in window coordinates (DIP, top-left), when the screen has one.
struct ScreenInsets {
  int safe_area_top = 0;
  std::optional<gfx::Rect> notch_left;
  std::optional<gfx::Rect> notch_right;
};
ScreenInsets GetScreenInsets(views::Widget* widget);

// OS Mode: the window fills its screen's whole frame (the menu bar strip and
// camera housing included), and while it is the key window the app hides the
// menu bar and the Dock (AppKit shows them again for other apps). Leaving
// restores the frame from before. The traffic lights are the caller's
// (TrafficLights::SetForceHidden).
class OsMode {
 public:
  // `on_screen_changed` runs when the window's screen or the screens'
  // parameters change (whether or not OS Mode is on).
  OsMode(views::Widget* widget, base::RepeatingClosure on_screen_changed);
  OsMode(const OsMode&) = delete;
  OsMode& operator=(const OsMode&) = delete;
  ~OsMode();

  void SetEnabled(bool enabled);
  bool enabled() const;

  struct State;

 private:
  std::shared_ptr<State> state_;
};

// The system appearance and accent color ("#rrggbb").
bool IsDarkAppearance();
std::string AccentColor();

// Let AppKit capture the expanded tab instead of the previous sidebar frame.
void PresentTabBeforeFullscreen(views::Widget* widget);
bool ShouldDeferTabRestore(views::Widget* widget, bool will_cause_resize);

// Sets the initial solid window backing color matching dark/light mode so
// booting never exposes an uninitialized compositor color.
void InitializeWindowAppearance(views::Widget* widget);

// The green button's zoom (fill the screen's visible area, or restore).
void ZoomWindow(views::Widget* widget);

// Honors macOS AppleActionOnDoubleClick (Fill / Maximize / Minimize / None)
// when the user double-clicks a custom -webkit-app-region: drag area.
void HandleTitlebarDoubleClick(views::Widget* widget);

}  // namespace squishy_shell::mac

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_MAC_H_
