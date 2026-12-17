// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_WINDOW_INPUT_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_WINDOW_INPUT_BRIDGE_H_

#include <map>
#include <memory>
#include <string>

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "content/public/browser/keyboard_event_processing_result.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/accelerators/global_accelerator_listener/global_accelerator_listener.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"

namespace input {
struct NativeWebKeyboardEvent;
}  // namespace input

namespace squishy_shell {

class SquishyShellHost;
class WindowInputPlatform;

// window.* (frame, vibrancy, traffic lights, OS Mode, bounds, fullscreen,
// always on top, minimize, zoom, create, list, runCommand), shortcuts.register
// / unregister with Accelerator events (window-local through the keyboard hook,
// or global through the system hotkey listener), trackpad SwipeGesture events
// and WindowStateChanged. The window chrome that differs is a
// WindowInputPlatform (window_input_mac.mm, window_input_aura.cc).
class WindowInputBridge : public BridgeModule,
                          public views::WidgetObserver,
                          public ui::GlobalAcceleratorListener::Observer {
 public:
  explicit WindowInputBridge(SquishyShellHost& host);
  WindowInputBridge(const WindowInputBridge&) = delete;
  WindowInputBridge& operator=(const WindowInputBridge&) = delete;
  ~WindowInputBridge() override;

  // The protocol's WindowState.
  base::DictValue GetState();
  // WindowStateChanged, once, after the current task.
  void ScheduleStateChanged();

  // Registered window shortcuts, before the page and the browser.
  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(
      const input::NativeWebKeyboardEvent& event);

  // A browser command the shell owns (Cmd+T, Cmd+W, Ctrl+Tab, Cmd+L, ...,
  // from the keyboard or the main menu): if a registered shortcut has one of
  // the command's standard accelerators, emits its Accelerator event
  // (source "command") and returns true, so stock chrome does not run it.
  bool HandleBrowserCommand(int command_id);

  // Stock chrome on: AppKit's own titlebar and an opaque window, and out of
  // OS Mode; shell on: the shell's again (OS Mode too, if it asked for it).
  void OnShellUiActiveChanged(bool active);

  // OS Mode as the shell (window.setOsMode), --malleable-os-mode or the menu
  // asked for it; it is in effect only while the shell UI is on.
  void SetOsMode(bool enabled);
  bool IsOsMode() const;

  // A trackpad gesture in this window (from the event monitor).
  void OnSwipe(const std::string& direction,
               const std::string& phase,
               double delta);

  // True when `point_in_browser_view` hits a draggable -webkit-app-region area.
  bool IsDraggableCaptionPoint(const gfx::Point& point_in_browser_view);

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

  // views::WidgetObserver:
  void OnWidgetBoundsChanged(views::Widget* widget,
                             const gfx::Rect& new_bounds) override;
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override;
  void OnWidgetShowStateChanged(views::Widget* widget) override;
  void OnWidgetDestroying(views::Widget* widget) override;

  // ui::GlobalAcceleratorListener::Observer:
  void OnKeyPressed(const ui::Accelerator& accelerator) override;
  void ExecuteCommand(const std::string& accelerator_group_id,
                      const std::string& command_id) override;

 private:
  struct Shortcut {
    std::string accelerator;
    ui::Accelerator parsed;
    bool global = false;
  };
  void EmitStateChanged();

  void ApplyOsMode();

  void SetTrafficLights(const base::DictValue& params, RpcCallback callback);
  void SetOsModeMethod(const base::DictValue& params, RpcCallback callback);
  void SetVibrancy(const base::DictValue& params, RpcCallback callback);
  void SetBounds(const base::DictValue& params, RpcCallback callback);
  void GetStateMethod(const base::DictValue& params, RpcCallback callback);
  void SetFullscreen(const base::DictValue& params, RpcCallback callback);
  void SetAlwaysOnTop(const base::DictValue& params, RpcCallback callback);
  void Minimize(const base::DictValue& params, RpcCallback callback);
  void Zoom(const base::DictValue& params, RpcCallback callback);
  void Create(const base::DictValue& params, RpcCallback callback);
  void List(const base::DictValue& params, RpcCallback callback);
  void RunCommand(const base::DictValue& params, RpcCallback callback);
  void RegisterShortcut(const base::DictValue& params, RpcCallback callback);
  void UnregisterShortcut(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  std::unique_ptr<WindowInputPlatform> platform_;
  std::map<std::string, Shortcut> shortcuts_;
  std::string vibrancy_ = "none";
  bool os_mode_requested_ = false;
  bool state_scheduled_ = false;
  // window.runCommand is running a browser command: it is the shell's own,
  // not one to hand back to it as an Accelerator.
  bool running_command_ = false;
  base::ScopedObservation<views::Widget, views::WidgetObserver>
      widget_observation_{this};
  base::WeakPtrFactory<WindowInputBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_WINDOW_INPUT_BRIDGE_H_
