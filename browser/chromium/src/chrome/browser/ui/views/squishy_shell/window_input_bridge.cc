// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/window_input_bridge.h"

#include <algorithm>
#include <array>
#include <optional>
#include <string_view>
#include <utility>

#include "base/auto_reset.h"
#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/task/sequenced_task_runner.h"
#include "build/build_config.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_commands.h"
// Only //chrome/browser/ui:ui has it, which depends on //chrome/browser and so
// on this target; the chrome binary links both.
#include "chrome/browser/ui/browser_tabstrip.h"  // nogncheck
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/browser_window/public/create_browser_window.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/executor/key_parser.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/squishy_shell/shell_appearance.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_switches.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/window_input_platform.h"
#include "components/input/native_web_keyboard_event.h"
#include "components/tabs/public/tab_interface.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "ui/base/hit_test.h"
#include "ui/base/ui_base_types.h"
#include "ui/display/display.h"
#include "ui/display/screen.h"
#include "ui/events/event_constants.h"

namespace squishy_shell {

namespace {

// Shell accelerators may say CmdOrCtrl / CommandOrControl (Electron style).
std::string NormalizeAccelerator(std::string accelerator) {
  base::ReplaceSubstringsAfterOffset(&accelerator, 0, "CommandOrControl",
                                     "ControlOrMeta");
  base::ReplaceSubstringsAfterOffset(&accelerator, 0, "CmdOrCtrl",
                                     "ControlOrMeta");
  base::ReplaceSubstringsAfterOffset(&accelerator, 0, "Option", "Alt");
  return accelerator;
}

int FlagsOf(const input::NativeWebKeyboardEvent& event) {
  const int modifiers = event.GetModifiers();
  int flags = ui::EF_NONE;
  if (modifiers & blink::WebInputEvent::kShiftKey) {
    flags |= ui::EF_SHIFT_DOWN;
  }
  if (modifiers & blink::WebInputEvent::kControlKey) {
    flags |= ui::EF_CONTROL_DOWN;
  }
  if (modifiers & blink::WebInputEvent::kAltKey) {
    flags |= ui::EF_ALT_DOWN;
  }
  if (modifiers & blink::WebInputEvent::kMetaKey) {
    flags |= ui::EF_COMMAND_DOWN;
  }
  return flags;
}

constexpr int kModifierMask = ui::EF_SHIFT_DOWN | ui::EF_CONTROL_DOWN |
                              ui::EF_ALT_DOWN | ui::EF_COMMAND_DOWN;

// Stock commands the shell takes over while its UI is on, with the standard
// accelerators that trigger them in Chromium on macOS. Reserved ones (Cmd+T,
// Cmd+W, Cmd+Shift+T, Ctrl+Tab, Cmd+Alt+I) run before the page sees the key,
// and every one of them is also a main menu item.
struct ShellCommand {
  int id;
  std::array<const char*, 3> accelerators;
};
constexpr ShellCommand kShellCommands[] = {
    {IDC_NEW_TAB, {"CmdOrCtrl+T"}},
    {IDC_CLOSE_TAB, {"CmdOrCtrl+W"}},
    {IDC_RESTORE_TAB, {"CmdOrCtrl+Shift+T"}},
    {IDC_CYCLE_TO_NEXT_TAB, {"Ctrl+Tab"}},
    {IDC_CYCLE_TO_PREV_TAB, {"Ctrl+Shift+Tab"}},
    {IDC_SELECT_NEXT_TAB,
     {"Ctrl+Tab", "CmdOrCtrl+Alt+ArrowRight", "CmdOrCtrl+Shift+]"}},
    {IDC_SELECT_PREVIOUS_TAB,
     {"Ctrl+Shift+Tab", "CmdOrCtrl+Alt+ArrowLeft", "CmdOrCtrl+Shift+["}},
    {IDC_SELECT_TAB_0, {"CmdOrCtrl+1"}},
    {IDC_SELECT_TAB_1, {"CmdOrCtrl+2"}},
    {IDC_SELECT_TAB_2, {"CmdOrCtrl+3"}},
    {IDC_SELECT_TAB_3, {"CmdOrCtrl+4"}},
    {IDC_SELECT_TAB_4, {"CmdOrCtrl+5"}},
    {IDC_SELECT_TAB_5, {"CmdOrCtrl+6"}},
    {IDC_SELECT_TAB_6, {"CmdOrCtrl+7"}},
    {IDC_SELECT_TAB_7, {"CmdOrCtrl+8"}},
    {IDC_SELECT_LAST_TAB, {"CmdOrCtrl+9"}},
    {IDC_FOCUS_LOCATION, {"CmdOrCtrl+L"}},
    {IDC_FIND, {"CmdOrCtrl+F"}},
    {IDC_DEV_TOOLS, {"CmdOrCtrl+Alt+I"}},
    {IDC_DEV_TOOLS_TOGGLE, {"CmdOrCtrl+Alt+I"}},
    {IDC_RELOAD, {"CmdOrCtrl+R"}},
    {IDC_RELOAD_BYPASSING_CACHE, {"CmdOrCtrl+Shift+R"}},
    {IDC_BOOKMARK_THIS_TAB, {"CmdOrCtrl+D"}},
    {IDC_ZOOM_PLUS, {"CmdOrCtrl+=", "CmdOrCtrl+Shift+="}},
    {IDC_ZOOM_MINUS, {"CmdOrCtrl+-"}},
    {IDC_ZOOM_NORMAL, {"CmdOrCtrl+0"}},
    {IDC_TAB_SEARCH, {"CmdOrCtrl+Shift+A"}},
    {IDC_COPY_URL, {"CmdOrCtrl+Shift+C"}},
};

// window.runCommand's allowlist: the standard browser commands of the
// shell's app menu, run as stock chrome runs them (its own window, tab and
// dialogs).
struct NamedCommand {
  std::string_view name;
  int id;
};
constexpr NamedCommand kNamedCommands[] = {
    {"newWindow", IDC_NEW_WINDOW},
    {"closeWindow", IDC_CLOSE_WINDOW},
    {"newIncognitoWindow", IDC_NEW_INCOGNITO_WINDOW},
    {"print", IDC_PRINT},
    {"savePage", IDC_SAVE_PAGE},
    {"viewSource", IDC_VIEW_SOURCE},
    {"hardReload", IDC_RELOAD_BYPASSING_CACHE},
    {"stop", IDC_STOP},
    {"taskManager", IDC_TASK_MANAGER_APP_MENU},
    // The active tab's URL to the clipboard, as the browser writes it: a
    // shell page that is not focused cannot write the clipboard itself.
    {"copyUrl", IDC_COPY_URL},
};

std::optional<ui::Accelerator> ParseAccelerator(const std::string& text) {
  base::expected<executor::KeyChord, std::string> chord =
      executor::ParseKeyChord(NormalizeAccelerator(text));
  if (!chord.has_value()) {
    return std::nullopt;
  }
  return ui::Accelerator(chord->key_code, chord->flags & kModifierMask);
}

base::DictValue DisplayToDict(const display::Display& display,
                              int64_t primary_id) {
  return base::DictValue()
      .Set("id", base::NumberToString(display.id()))
      .Set("bounds", RectToDict(display.bounds()))
      .Set("workArea", RectToDict(display.work_area()))
      .Set("scaleFactor", display.device_scale_factor())
      .Set("primary", display.id() == primary_id);
}

}  // namespace

WindowInputBridge::WindowInputBridge(SquishyShellHost& host) : host_(host) {
  views::Widget* widget = host_->browser_view()->GetWidget();
  if (widget) {
    widget_observation_.Observe(widget);
    platform_ = WindowInputPlatform::Create(
        weak_factory_.GetWeakPtr(), widget,
        base::BindRepeating(&WindowInputBridge::ScheduleStateChanged,
                            weak_factory_.GetWeakPtr()));
  }
  if (base::CommandLine::ForCurrentProcess()->HasSwitch(
          switches::kMalleableOsMode)) {
    // Once the window has its bounds and screen.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&WindowInputBridge::SetOsMode,
                                  weak_factory_.GetWeakPtr(), true));
  }
}

WindowInputBridge::~WindowInputBridge() {
  if (auto* listener = ui::GlobalAcceleratorListener::GetInstance()) {
    listener->UnregisterAccelerators(this);
  }
  platform_.reset();
}

void WindowInputBridge::RegisterMethods(MethodTable& methods) {
  auto add = [&](const char* name, auto handler) {
    methods.Add(name, base::BindRepeating(handler, weak_factory_.GetWeakPtr()));
  };
  add("window.setTrafficLights", &WindowInputBridge::SetTrafficLights);
  add("window.setOsMode", &WindowInputBridge::SetOsModeMethod);
  add("window.setVibrancy", &WindowInputBridge::SetVibrancy);
  add("window.setBounds", &WindowInputBridge::SetBounds);
  add("window.getState", &WindowInputBridge::GetStateMethod);
  add("window.setFullscreen", &WindowInputBridge::SetFullscreen);
  add("window.setAlwaysOnTop", &WindowInputBridge::SetAlwaysOnTop);
  add("window.minimize", &WindowInputBridge::Minimize);
  add("window.zoom", &WindowInputBridge::Zoom);
  add("window.create", &WindowInputBridge::Create);
  add("window.list", &WindowInputBridge::List);
  add("window.runCommand", &WindowInputBridge::RunCommand);
  add("shortcuts.register", &WindowInputBridge::RegisterShortcut);
  add("shortcuts.unregister", &WindowInputBridge::UnregisterShortcut);
}

base::DictValue WindowInputBridge::GetState() {
  views::Widget* widget = host_->browser_view()->GetWidget();
  base::DictValue state;
  state.Set("windowId", host_->window_id_string());
  state.Set("bounds", RectToDict(widget ? widget->GetWindowBoundsInScreen()
                                        : gfx::Rect()));
  state.Set("fullscreen", widget && widget->IsFullscreen());
  state.Set("tabFullscreen", host_->IsTabFullscreen());
  state.Set("focused", widget && widget->IsActive());
  state.Set("maximized", widget && widget->IsMaximized());
  state.Set("minimized", widget && widget->IsMinimized());
  state.Set("incognito", host_->profile()->IsOffTheRecord());
  base::ListValue displays;
  if (display::Screen* screen = display::Screen::Get()) {
    const int64_t primary = screen->GetPrimaryDisplay().id();
    for (const display::Display& display : screen->GetAllDisplays()) {
      displays.Append(DisplayToDict(display, primary));
    }
  }
  state.Set("displays", std::move(displays));
  state.Set("theme", IsDarkAppearance() ? "dark" : "light");
  state.Set("accentColor", AccentColor());
  state.Set("vibrancy", vibrancy_);
  state.Set("shellUiActive", host_->IsShellUiActive());
  state.Set("osMode", IsOsMode());
  state.Set("safeAreaTop", 0);
  if (platform_) {
    // safeAreaTop, notchLeft / notchRight and trafficLights, where the
    // platform has them.
    platform_->AddState(state);
  }
  host_->AddShellState(state);
  return state;
}

void WindowInputBridge::ScheduleStateChanged() {
  if (state_scheduled_) {
    return;
  }
  state_scheduled_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&WindowInputBridge::EmitStateChanged,
                                weak_factory_.GetWeakPtr()));
}

void WindowInputBridge::EmitStateChanged() {
  state_scheduled_ = false;
  host_->Emit("WindowStateChanged", base::DictValue().Set("state", GetState()));
}

void WindowInputBridge::OnWidgetBoundsChanged(views::Widget* widget,
                                              const gfx::Rect& new_bounds) {
  ScheduleStateChanged();
}

void WindowInputBridge::OnWidgetActivationChanged(views::Widget* widget,
                                                  bool active) {
  ScheduleStateChanged();
}

void WindowInputBridge::OnWidgetShowStateChanged(views::Widget* widget) {
  ScheduleStateChanged();
}

void WindowInputBridge::OnWidgetDestroying(views::Widget* widget) {
  widget_observation_.Reset();
  platform_.reset();
}

void WindowInputBridge::OnShellUiActiveChanged(bool active) {
  if (!platform_) {
    return;
  }
  if (active) {
    platform_->ApplyVibrancy(vibrancy_);
    host_->SetVibrancyOpaque(vibrancy_ == "none");
    platform_->OnShellUiActiveChanged(true);
    ApplyOsMode();
  } else {
    // Stock chrome gets a normal window back first: frame, menu bar, Dock.
    ApplyOsMode();
    platform_->ApplyVibrancy("none");
    host_->SetVibrancyOpaque(true);
    platform_->OnShellUiActiveChanged(false);
    // Detaching the panes invalidates the shell's last layout. A quick
    // toggle back must not coalesce this transition away.
    host_->Emit("WindowStateChanged", base::DictValue().Set("state", GetState()));
    return;
  }
  ScheduleStateChanged();
}

void WindowInputBridge::SetOsMode(bool enabled) {
  os_mode_requested_ = enabled;
  ApplyOsMode();
  ScheduleStateChanged();
}

bool WindowInputBridge::IsOsMode() const {
  return platform_ && platform_->IsOsMode();
}

void WindowInputBridge::ApplyOsMode() {
  if (!platform_) {
    return;
  }
  platform_->SetOsMode(os_mode_requested_ && host_->IsShellUiActive());
}

void WindowInputBridge::OnSwipe(const std::string& direction,
                                const std::string& phase,
                                double delta) {
  if (!host_->IsShellUiActive()) {
    return;
  }
  host_->Emit("SwipeGesture", base::DictValue()
                                  .Set("direction", direction)
                                  .Set("phase", phase)
                                  .Set("delta", delta));
}

bool WindowInputBridge::IsDraggableCaptionPoint(
    const gfx::Point& point_in_browser_view) {
  return host_->IsShellUiActive() &&
         host_->NonClientHitTest(point_in_browser_view) == HTCAPTION;
}

content::KeyboardEventProcessingResult
WindowInputBridge::PreHandleKeyboardEvent(
    const input::NativeWebKeyboardEvent& event) {
  if (shortcuts_.empty() ||
      event.GetType() != blink::WebInputEvent::Type::kRawKeyDown) {
    return content::KeyboardEventProcessingResult::NOT_HANDLED;
  }
  const int flags = FlagsOf(event);
  for (const auto& [shortcut_id, shortcut] : shortcuts_) {
    if (shortcut.parsed.key_code() == event.windows_key_code &&
        (shortcut.parsed.modifiers() & kModifierMask) == flags) {
      host_->Emit("Accelerator", base::DictValue()
                                     .Set("id", shortcut_id)
                                     .Set("accelerator", shortcut.accelerator));
      return content::KeyboardEventProcessingResult::HANDLED;
    }
  }
  return content::KeyboardEventProcessingResult::NOT_HANDLED;
}

bool WindowInputBridge::HandleBrowserCommand(int command_id) {
  const auto* command =
      std::ranges::find(kShellCommands, command_id, &ShellCommand::id);
  if (command == std::ranges::end(kShellCommands) || shortcuts_.empty() ||
      running_command_) {
    return false;
  }
  for (const char* text : command->accelerators) {
    if (!text) {
      break;
    }
    const std::optional<ui::Accelerator> standard = ParseAccelerator(text);
    if (!standard) {
      continue;
    }
    for (const auto& [shortcut_id, shortcut] : shortcuts_) {
      if (shortcut.parsed.key_code() == standard->key_code() &&
          (shortcut.parsed.modifiers() & kModifierMask) ==
              (standard->modifiers() & kModifierMask)) {
        host_->Emit("Accelerator", base::DictValue()
                                       .Set("id", shortcut_id)
                                       .Set("accelerator", shortcut.accelerator)
                                       .Set("source", "command"));
        return true;
      }
    }
  }
  return false;
}

void WindowInputBridge::OnKeyPressed(const ui::Accelerator& accelerator) {
  for (const auto& [shortcut_id, shortcut] : shortcuts_) {
    if (shortcut.global && shortcut.parsed == accelerator) {
      host_->Emit("Accelerator", base::DictValue()
                                     .Set("id", shortcut_id)
                                     .Set("accelerator", shortcut.accelerator)
                                     .Set("global", true));
    }
  }
}

void WindowInputBridge::ExecuteCommand(const std::string& accelerator_group_id,
                                       const std::string& command_id) {}

void WindowInputBridge::SetTrafficLights(const base::DictValue& params,
                                         RpcCallback callback) {
  const gfx::Point origin(
      static_cast<int>(params.FindDouble("x").value_or(20)),
      static_cast<int>(params.FindDouble("y").value_or(20)));
  const bool visible = params.FindBool("visible").value_or(true);
  // Linux windows have no traffic lights: remembered, and nothing to move.
  if (platform_) {
    platform_->SetTrafficLights(origin, visible, host_->IsShellUiActive());
  }
  std::move(callback).Run(Ok());
}

void WindowInputBridge::SetOsModeMethod(const base::DictValue& params,
                                        RpcCallback callback) {
  ASSIGN_OR_RETURN(bool enabled, ReqBool(params, "enabled"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  if (!platform_) {
    std::move(callback).Run(Error("No window"));
    return;
  }
  if (enabled && !host_->IsShellUiActive()) {
    std::move(callback).Run(Error("OS Mode needs the shell UI on"));
    return;
  }
  SetOsMode(enabled);
  std::move(callback).Run(Ok());
}

void WindowInputBridge::SetVibrancy(const base::DictValue& params,
                                    RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string material, ReqString(params, "material"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  // On Linux a known material is accepted and the window stays opaque.
  if (!platform_ || !platform_->ApplyVibrancy(host_->IsShellUiActive()
                                                  ? material
                                                  : std::string("none"))) {
    std::move(callback).Run(
        Error("material must be none, sidebar, hud or under-window"));
    return;
  }
  vibrancy_ = material;
  if (host_->IsShellUiActive()) {
    host_->SetVibrancyOpaque(vibrancy_ == "none");
  }
  ScheduleStateChanged();
  std::move(callback).Run(Ok());
}

void WindowInputBridge::SetBounds(const base::DictValue& params,
                                  RpcCallback callback) {
  const base::Value rect(params.Clone());
  base::expected<gfx::Rect, std::string> bounds = RectFromValue(&rect);
  views::Widget* widget = host_->browser_view()->GetWidget();
  if (!bounds.has_value() || !widget) {
    std::move(callback).Run(
        Error(bounds.has_value() ? "No window" : bounds.error()));
    return;
  }
  if (IsOsMode()) {
    std::move(callback).Run(Error("The window is in OS Mode"));
    return;
  }
  widget->SetBounds(*bounds);
  std::move(callback).Run(Ok());
}

void WindowInputBridge::GetStateMethod(const base::DictValue& params,
                                       RpcCallback callback) {
  std::move(callback).Run(Ok(GetState()));
}

void WindowInputBridge::SetFullscreen(const base::DictValue& params,
                                      RpcCallback callback) {
  ASSIGN_OR_RETURN(bool fullscreen, ReqBool(params, "fullscreen"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  if (host_->browser_view()->IsFullscreen() != fullscreen) {
    chrome::ToggleFullscreenMode(host_->browser(), /*user_initiated=*/true);
  }
  std::move(callback).Run(Ok());
}

void WindowInputBridge::SetAlwaysOnTop(const base::DictValue& params,
                                       RpcCallback callback) {
  ASSIGN_OR_RETURN(bool on_top, ReqBool(params, "alwaysOnTop"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  host_->browser_view()->GetWidget()->SetZOrderLevel(
      on_top ? ui::ZOrderLevel::kFloatingWindow : ui::ZOrderLevel::kNormal);
  std::move(callback).Run(Ok());
}

void WindowInputBridge::Minimize(const base::DictValue& params,
                                 RpcCallback callback) {
  host_->browser_view()->GetWidget()->Minimize();
  std::move(callback).Run(Ok());
}

void WindowInputBridge::Zoom(const base::DictValue& params,
                             RpcCallback callback) {
  if (IsOsMode()) {
    std::move(callback).Run(Error("The window is in OS Mode"));
    return;
  }
  if (platform_) {
    platform_->Zoom();
  }
  std::move(callback).Run(Ok());
}

void WindowInputBridge::Create(const base::DictValue& params,
                               RpcCallback callback) {
  GURL shell_url = host_->shell_url();
  if (const std::string* given = params.FindString("shellUrl")) {
    shell_url = GURL(*given);
    if (!shell_url.is_valid() || !shell_url.SchemeIsHTTPOrHTTPS()) {
      std::move(callback).Run(Error("shellUrl must be an http(s) URL"));
      return;
    }
  }
  std::optional<gfx::Rect> bounds;
  if (const base::Value* value = params.Find("bounds")) {
    base::expected<gfx::Rect, std::string> rect = RectFromValue(value);
    if (!rect.has_value()) {
      std::move(callback).Run(Error("bounds: " + rect.error()));
      return;
    }
    bounds = *rect;
  }
  tabs::TabInterface* tab = nullptr;
  if (params.FindString("tabId")) {
    base::expected<tabs::TabInterface*, std::string> found =
        TabsBridge::FindTab(params);
    if (!found.has_value()) {
      std::move(callback).Run(Error(found.error()));
      return;
    }
    tab = *found;
  }
  BrowserWindowCreateParams create(*host_->profile(),
                                   /*from_user_gesture=*/true);
  if (bounds) {
    create.initial_bounds = *bounds;
  }
  create.should_trigger_session_restore = false;
  SquishyShellHost::SetNextShellUrl(shell_url);
  std::optional<int32_t> tab_handle;
  if (tab) {
    tab_handle = tab->GetHandle().raw_value();
  }
  CreateBrowserWindow(
      std::move(create),
      base::BindOnce(
          [](std::optional<int32_t> tab_handle, RpcCallback callback,
             BrowserWindowInterface* window) {
            SquishyShellHost::SetNextShellUrl(GURL());
            if (!window) {
              std::move(callback).Run(Error("No window could be created"));
              return;
            }
            tabs::TabInterface* tab =
                tab_handle ? tabs::TabHandle(*tab_handle).Get() : nullptr;
            if (tab && tab->GetBrowserWindowInterface()) {
              TabStripModel* from =
                  tab->GetBrowserWindowInterface()->GetTabStripModel();
              std::unique_ptr<tabs::TabModel> detached =
                  from->DetachTabAtForInsertion(from->GetIndexOfTab(tab));
              window->GetTabStripModel()->InsertDetachedTabAt(
                  0, std::move(detached), AddTabTypes::ADD_ACTIVE);
            } else {
              chrome::AddTabAt(window, GURL(), -1, /*foreground=*/true);
            }
            window->GetWindow()->Show();
            std::move(callback).Run(Ok(base::DictValue().Set(
                "windowId",
                base::NumberToString(window->GetSessionID().id()))));
          },
          tab_handle, std::move(callback)));
}

void WindowInputBridge::List(const base::DictValue& params,
                             RpcCallback callback) {
  base::ListValue list;
  for (BrowserWindowInterface* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != host_->profile() ||
        browser->GetType() != BrowserWindowInterface::Type::TYPE_NORMAL) {
      continue;
    }
    BrowserView* view = BrowserView::GetBrowserViewForBrowser(browser);
    views::Widget* widget = view ? view->GetWidget() : nullptr;
    TabStripModel* model = browser->GetTabStripModel();
    base::DictValue summary;
    summary.Set("windowId", base::NumberToString(browser->GetSessionID().id()));
    summary.Set("bounds", RectToDict(widget ? widget->GetWindowBoundsInScreen()
                                            : gfx::Rect()));
    summary.Set("focused", widget && widget->IsActive());
    summary.Set("minimized", widget && widget->IsMinimized());
    summary.Set("fullscreen", widget && widget->IsFullscreen());
    summary.Set("tabCount", model ? model->count() : 0);
    if (model && model->GetActiveTab()) {
      summary.Set("activeTabId", TabsBridge::IdOf(model->GetActiveTab()));
    }
    SquishyShellHost* host = SquishyShellHost::FromBrowser(browser);
    summary.Set("shell", host != nullptr);
    if (host) {
      summary.Set("shellUrl", host->shell_url().spec());
      summary.Set("shellUiActive", host->IsShellUiActive());
    }
    list.Append(std::move(summary));
  }
  std::move(callback).Run(Ok(std::move(list)));
}

void WindowInputBridge::RunCommand(const base::DictValue& params,
                                   RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string name, ReqString(params, "command"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  const auto* command =
      std::ranges::find(kNamedCommands, name, &NamedCommand::name);
  if (command == std::ranges::end(kNamedCommands)) {
    std::move(callback).Run(
        Error("command must be newWindow, closeWindow, newIncognitoWindow, print, "
              "savePage, viewSource, hardReload, stop, taskManager or "
              "copyUrl"));
    return;
  }
  // Disabled by the window's state or by policy (incognito availability,
  // printing, view-source, a page that cannot be saved).
  if (!chrome::IsCommandEnabled(host_->browser(), command->id)) {
    std::move(callback).Run(Error("The " + name + " command is not available"));
    return;
  }
  if (command->id == IDC_COPY_URL && params.contains("tabId")) {
    auto tab = TabsBridge::FindTab(params);
    if (!tab.has_value() ||
        (*tab)->GetBrowserWindowInterface() != host_->browser()) {
      std::move(callback).Run(Error("The tab is no longer in this window"));
      return;
    }
    chrome::CopyURL(host_->browser(), (*tab)->GetContents());
    std::move(callback).Run(Ok());
    return;
  }
  bool ran = false;
  {
    base::AutoReset<bool> running(&running_command_, true);
    ran = chrome::ExecuteCommand(host_->browser(), command->id);
  }
  if (!ran) {
    std::move(callback).Run(Error("The " + name + " command did not run"));
    return;
  }
  std::move(callback).Run(Ok());
}

void WindowInputBridge::RegisterShortcut(const base::DictValue& params,
                                         RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string shortcut_id, ReqString(params, "id"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  ASSIGN_OR_RETURN(std::string accelerator, ReqString(params, "accelerator"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  base::expected<executor::KeyChord, std::string> chord =
      executor::ParseKeyChord(NormalizeAccelerator(accelerator));
  if (!chord.has_value()) {
    std::move(callback).Run(Error("accelerator: " + chord.error()));
    return;
  }
  Shortcut shortcut;
  shortcut.accelerator = accelerator;
  shortcut.parsed =
      ui::Accelerator(chord->key_code, chord->flags & kModifierMask);
  shortcut.global = params.FindBool("global").value_or(false);
  auto* listener = ui::GlobalAcceleratorListener::GetInstance();
  // Re-registering an id replaces it.
  if (auto old = shortcuts_.find(shortcut_id); old != shortcuts_.end()) {
    if (old->second.global && listener) {
      listener->UnregisterAccelerator(old->second.parsed, this);
    }
    shortcuts_.erase(old);
  }
  if (shortcut.global) {
#if !BUILDFLAG(IS_MAC)
    // X11 grabs and the Wayland GlobalShortcuts portal differ too much from
    // the macOS hotkeys this API promises; window shortcuts work.
    std::move(callback).Run(
        Error("Global shortcuts are not supported on Linux yet"));
    return;
#else
    if (!listener || !listener->RegisterAccelerator(shortcut.parsed, this)) {
      std::move(callback).Run(
          Error("The system did not grant the global shortcut " + accelerator));
      return;
    }
#endif
  }
  shortcuts_[shortcut_id] = std::move(shortcut);
  std::move(callback).Run(Ok());
}

void WindowInputBridge::UnregisterShortcut(const base::DictValue& params,
                                           RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string shortcut_id, ReqString(params, "id"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  auto it = shortcuts_.find(shortcut_id);
  if (it != shortcuts_.end()) {
    if (it->second.global) {
      if (auto* listener = ui::GlobalAcceleratorListener::GetInstance()) {
        listener->UnregisterAccelerator(it->second.parsed, this);
      }
    }
    shortcuts_.erase(it);
  }
  std::move(callback).Run(Ok());
}

}  // namespace squishy_shell
