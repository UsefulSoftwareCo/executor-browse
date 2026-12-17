// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_WINDOW_INPUT_PLATFORM_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_WINDOW_INPUT_PLATFORM_H_

#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/values.h"

namespace gfx {
class Point;
}  // namespace gfx

namespace views {
class Widget;
}  // namespace views

namespace squishy_shell {

class WindowInputBridge;

// The window chrome WindowInputBridge leaves to the platform: macOS
// (window_input_mac.mm) has vibrancy, traffic lights, OS Mode over the menu
// bar and notch, and trackpad gestures; Linux and Windows
// (window_input_aura.cc) have OS Mode as a fullscreen window and no traffic
// lights. Lives while the window's widget does.
class WindowInputPlatform {
 public:
  // `on_state_changed` runs when the platform changes what GetState() reports
  // on its own (a screen change, say).
  static std::unique_ptr<WindowInputPlatform> Create(
      base::WeakPtr<WindowInputBridge> bridge,
      views::Widget* widget,
      base::RepeatingClosure on_state_changed);

  virtual ~WindowInputPlatform() = default;

  // Adds the platform's WindowState fields: safeAreaTop (0 unless the screen
  // has a camera housing) and, where there are any, notchLeft / notchRight
  // and trafficLights.
  virtual void AddState(base::DictValue& state) = 0;

  // Applies a vibrancy material ("none", "sidebar", "hud", "under-window");
  // false for an unknown one.
  virtual bool ApplyVibrancy(const std::string& material) = 0;

  // window.setTrafficLights: remembered, and applied now if `apply`.
  virtual void SetTrafficLights(const gfx::Point& origin,
                                bool visible,
                                bool apply) = 0;

  // The shell UI came on (its window chrome again) or went off (the stock
  // window chrome back).
  virtual void OnShellUiActiveChanged(bool active) = 0;

  // OS Mode on or off (the bridge decides whether it is in effect).
  virtual void SetOsMode(bool enabled) = 0;
  virtual bool IsOsMode() const = 0;

  // window.zoom: the platform's maximize / restore.
  virtual void Zoom() = 0;
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_WINDOW_INPUT_PLATFORM_H_
