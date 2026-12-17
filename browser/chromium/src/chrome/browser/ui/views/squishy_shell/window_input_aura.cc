// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include <algorithm>
#include <memory>
#include <string>
#include <string_view>
#include <utility>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/ui/views/squishy_shell/window_input_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/window_input_platform.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/widget/widget.h"

namespace squishy_shell {

namespace {

constexpr std::string_view kVibrancyMaterials[] = {"none", "sidebar", "hud",
                                                   "under-window"};

// Views on Aura (Windows, X11, Wayland, headless). Windows have no
// traffic lights and no notch, and the compositor draws no vibrancy behind a
// window, so those calls succeed and change nothing. OS Mode makes the window
// fullscreen: under Wayland only the compositor places windows, and a
// fullscreen surface is the one way over the desktop's panels everywhere.
// Window dragging needs nothing here: the shell's -webkit-app-region: drag
// areas answer HTCAPTION to BrowserView::NonClientHitTest, which the desktop
// window tree host turns into a window-manager move.
class AuraWindowInput : public WindowInputPlatform {
 public:
  explicit AuraWindowInput(views::Widget* widget) : widget_(widget) {}
  AuraWindowInput(const AuraWindowInput&) = delete;
  AuraWindowInput& operator=(const AuraWindowInput&) = delete;
  ~AuraWindowInput() override = default;

  // WindowInputPlatform:
  void AddState(base::DictValue& state) override {
    // No platform safe-area inset.
    state.Set("safeAreaTop", 0);
#if BUILDFLAG(IS_LINUX)
    // OpaqueBrowserFrameView hides its buttons while the shell is active.
    // A system title bar still owns them when using native decorations.
    state.Set("drawWindowControls", !widget_->ShouldUseNativeFrame());
#endif
  }

  bool ApplyVibrancy(const std::string& material) override {
    return std::ranges::contains(kVibrancyMaterials, material);
  }

  void SetTrafficLights(const gfx::Point& origin,
                        bool visible,
                        bool apply) override {}

  void OnShellUiActiveChanged(bool active) override {}

  void SetOsMode(bool enabled) override {
    if (enabled == os_mode_) {
      return;
    }
    os_mode_ = enabled;
    if (enabled) {
      was_maximized_ = widget_->IsMaximized();
      restore_bounds_ = widget_->GetRestoredBounds();
      widget_->SetFullscreen(true);
      return;
    }
    widget_->SetFullscreen(false);
    // Back to the window from before.
    if (was_maximized_) {
      widget_->Maximize();
    } else if (!restore_bounds_.IsEmpty()) {
      widget_->SetBounds(restore_bounds_);
    }
  }

  bool IsOsMode() const override { return os_mode_; }

  void Zoom() override {
    if (widget_->IsMaximized()) {
      widget_->Restore();
    } else {
      widget_->Maximize();
    }
  }

 private:
  const raw_ptr<views::Widget> widget_;
  bool os_mode_ = false;
  bool was_maximized_ = false;
  gfx::Rect restore_bounds_;
};

}  // namespace

// static
std::unique_ptr<WindowInputPlatform> WindowInputPlatform::Create(
    base::WeakPtr<WindowInputBridge> bridge,
    views::Widget* widget,
    base::RepeatingClosure on_state_changed) {
  // Bounds, show state and activation changes already reach the bridge as a
  // views::WidgetObserver; nothing else changes the state on its own.
  return std::make_unique<AuraWindowInput>(widget);
}

}  // namespace squishy_shell
