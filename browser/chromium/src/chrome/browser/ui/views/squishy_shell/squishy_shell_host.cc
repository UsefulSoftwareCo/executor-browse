// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/no_destructor.h"
#include "base/numerics/safe_conversions.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/task/sequenced_task_runner.h"
#include "base/types/expected.h"
#include "base/types/expected_macros.h"
#include "chrome/browser/executor/agent_input_attribution.h"
#include "chrome/browser/executor/agent_registry.h"
#include "chrome/browser/executor/agent_tabs/agent_tab.h"
#include "chrome/browser/executor/context_partition.h"
#include "chrome/browser/executor/malleable_config/malleable_config.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/exclusive_access/exclusive_access_manager.h"
#include "chrome/browser/ui/exclusive_access/fullscreen_controller.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/contents_web_view.h"
#include "chrome/browser/ui/views/frame/multi_contents_view.h"
#include "chrome/browser/ui/views/squishy_shell/autocomplete_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/cdp_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/context_menu_dialog_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/downloads_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/extensions_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/history_bookmarks_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/import_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/inspector_replay_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/media_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/page_status_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/pane_container.h"
#include "chrome/browser/ui/views/squishy_shell/permissions_notifications_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/shell_assets.h"
#include "chrome/browser/ui/views/squishy_shell/shell_host_view.h"
#include "chrome/browser/ui/views/squishy_shell/shell_storage_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/shell_web_contents.h"
#include "chrome/browser/ui/views/squishy_shell/site_info_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_host_controller.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_switches.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/window_input_bridge.h"
#include "chrome/common/webui_url_constants.h"
#include "components/input/native_web_keyboard_event.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/site_instance.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/url_constants.h"
#include "net/base/url_util.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "ui/base/hit_test.h"
#include "ui/compositor/layer.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/geometry/vector2d.h"
#include "ui/views/view_utils.h"
#include "url/origin.h"

#if BUILDFLAG(IS_MAC)
#include "chrome/browser/ui/views/squishy_shell/shell_mac.h"
#endif

namespace squishy_shell {

namespace {

// A non-negative finite number at `key` of `dict`, if there is the key.
base::expected<std::optional<double>, std::string> OptNonNegative(
    const base::DictValue& dict,
    std::string_view key) {
  const base::Value* value = dict.Find(key);
  if (!value) {
    return std::optional<double>();
  }
  if (!value->is_int() && !value->is_double()) {
    return base::unexpected(base::StrCat({key, " must be a number"}));
  }
  const double number = value->GetDouble();
  if (!std::isfinite(number) || number < 0) {
    return base::unexpected(
        base::StrCat({key, " must be a finite non-negative number"}));
  }
  return std::optional<double>(number);
}

// An optional boolean at `key` of `dict`.
base::expected<std::optional<bool>, std::string> OptBoolean(
    const base::DictValue& dict,
    std::string_view key) {
  const base::Value* value = dict.Find(key);
  if (!value) {
    return std::optional<bool>();
  }
  if (!value->is_bool()) {
    return base::unexpected(base::StrCat({key, " must be a boolean"}));
  }
  return std::optional<bool>(value->GetBool());
}

// shell.setLayout's activePane: {insets?: {top, left, right, bottom},
// hideOnBlank?, cornerRadius?, shadow?, visible?}.
base::expected<ActivePaneSlot, std::string> ActivePaneFromValue(
    const base::Value& value) {
  if (!value.is_dict()) {
    return base::unexpected(std::string("must be an object or null"));
  }
  const base::DictValue& dict = value.GetDict();
  ActivePaneSlot slot;
  if (const base::Value* insets = dict.Find("insets")) {
    if (!insets->is_dict()) {
      return base::unexpected(
          std::string("insets must be {top, left, right, bottom}"));
    }
    constexpr const char* kSides[4] = {"top", "left", "right", "bottom"};
    int sides[4] = {0, 0, 0, 0};
    for (size_t i = 0; i < 4; ++i) {
      ASSIGN_OR_RETURN(std::optional<double> inset,
                       OptNonNegative(insets->GetDict(), kSides[i]),
                       [](std::string error) { return "insets." + error; });
      sides[i] = base::ClampRound(inset.value_or(0));
    }
    slot.top = sides[0];
    slot.left = sides[1];
    slot.right = sides[2];
    slot.bottom = sides[3];
  }
  ASSIGN_OR_RETURN(std::optional<double> radius,
                   OptNonNegative(dict, "cornerRadius"));
  slot.corner_radius = base::ClampRound(radius.value_or(0));
  ASSIGN_OR_RETURN(std::optional<bool> hide_on_blank,
                   OptBoolean(dict, "hideOnBlank"));
  slot.hide_on_blank = hide_on_blank.value_or(true);
  ASSIGN_OR_RETURN(std::optional<bool> shadow, OptBoolean(dict, "shadow"));
  slot.shadow = shadow.value_or(false);
  ASSIGN_OR_RETURN(std::optional<bool> visible, OptBoolean(dict, "visible"));
  slot.visible = visible.value_or(true);
  return slot;
}

GURL& NextShellUrl() {
  static base::NoDestructor<GURL> url;
  return *url;
}

std::vector<SquishyShellHost*>& Hosts() {
  static base::NoDestructor<std::vector<SquishyShellHost*>> hosts;
  return *hosts;
}

std::string DispositionName(WindowOpenDisposition disposition) {
  switch (disposition) {
    case WindowOpenDisposition::NEW_BACKGROUND_TAB:
      return "background";
    case WindowOpenDisposition::NEW_POPUP:
      return "popup";
    case WindowOpenDisposition::NEW_WINDOW:
      return "newWindow";
    default:
      return "foreground";
  }
}

// The recovery accelerator: Cmd+Alt+Shift+R (Ctrl+Alt+Shift+R off macOS).
bool IsRecoveryAccelerator(const input::NativeWebKeyboardEvent& event) {
  if (event.GetType() != blink::WebInputEvent::Type::kRawKeyDown ||
      event.windows_key_code != ui::VKEY_R) {
    return false;
  }
#if BUILDFLAG(IS_MAC)
  constexpr int kPrimary = blink::WebInputEvent::kMetaKey;
#else
  constexpr int kPrimary = blink::WebInputEvent::kControlKey;
#endif
  constexpr int kWanted = kPrimary | blink::WebInputEvent::kAltKey |
                          blink::WebInputEvent::kShiftKey;
  constexpr int kModifiers =
      blink::WebInputEvent::kMetaKey | blink::WebInputEvent::kControlKey |
      blink::WebInputEvent::kAltKey | blink::WebInputEvent::kShiftKey;
  return (event.GetModifiers() & kModifiers) == kWanted;
}

// The shell's URL without a window's ?win= (window.create may be given a
// layer's own URL): each window's layers get their own.
GURL WithoutWindowParameter(const GURL& url) {
  if (!url.has_query()) {
    return url;
  }
  std::vector<std::string> kept;
  bool found = false;
  for (net::QueryIterator it(url); !it.IsAtEnd(); it.Advance()) {
    if (it.GetKey() == "win") {
      found = true;
      continue;
    }
    kept.push_back(base::StrCat({it.GetKey(), "=", it.GetValue()}));
  }
  if (!found) {
    return url;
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

// --malleable-shell-capabilities, parsed once. Unknown names are ignored
// (logged).
const std::set<std::string, std::less<>>& GrantedCapabilities() {
  static const base::NoDestructor<std::set<std::string, std::less<>>> granted(
      [] {
        std::set<std::string, std::less<>> names;
        for (const std::string& name : base::SplitString(
                 base::CommandLine::ForCurrentProcess()->GetSwitchValueASCII(
                     switches::kSquishyShellCapabilities),
                 ",", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
          if (std::ranges::contains(malleable_config::kShellCapabilities, name)) {
            names.insert(name);
          } else {
            LOG(WARNING) << "--" << switches::kSquishyShellCapabilities
                         << ": unknown capability " << name << " ignored";
          }
        }
        return names;
      }());
  return *granted;
}

}  // namespace

// static
std::optional<std::string_view> SquishyShellHost::RequiredCapability(
    std::string_view method,
    const base::DictValue& params) {
  static constexpr std::pair<std::string_view, std::string_view> kGated[] = {
      {"cdp.send", "cdp"},
      {"cdp.subscribe", "cdp"},
      {"cdp.unsubscribe", "cdp"},
      {"extensions.loadUnpacked", "extensions.manage"},
      {"extensions.setEnabled", "extensions.manage"},
      {"extensions.remove", "extensions.manage"},
      {"extensions.reload", "extensions.manage"},
      {"permissions.respond", "permissions"},
      {"dialog.respond", "dialogs"},
      {"contextMenu.runAction", "context-menu"},
      {"tabs.captureThumbnail", "capture"},
      {"inspector.startElementPicker", "inspector"},
      {"inspector.cancelElementPicker", "inspector"},
  };
  for (const auto& [gated, capability] : kGated) {
    if (method == gated) {
      return capability;
    }
  }
  // Window-local shortcuts need nothing; global ones fire in other apps.
  if (method == "shortcuts.register" &&
      params.FindBool("global").value_or(false)) {
    return "global-shortcuts";
  }
  return std::nullopt;
}

// static
bool SquishyShellHost::HasCapability(std::string_view capability) {
  return GrantedCapabilities().contains(capability);
}

// static
GURL SquishyShellHost::GetShellUrlFromCommandLine() {
  const base::CommandLine* command_line =
      base::CommandLine::ForCurrentProcess();
  GURL url(command_line->GetSwitchValueASCII(switches::kSquishyShell));
  if (url.is_valid() && url.SchemeIsHTTPOrHTTPS()) {
    return url;
  }
  if (command_line->HasSwitch("headless")) {
    return GURL();
  }
  auto& assets = ShellAssets::Get();
  if (!assets.override_dir.empty()) {
    return GURL(kOverrideUrl);
  }
  return assets.bundled.empty() ? GURL() : GURL(kBundledUrl);
}

// static
GURL SquishyShellHost::GetFallbackUrlFromCommandLine() {
  const base::CommandLine* command_line =
      base::CommandLine::ForCurrentProcess();
  if (!command_line->HasSwitch(switches::kSquishyShellFallback)) {
    return GURL();
  }
  GURL url(
      command_line->GetSwitchValueASCII(switches::kSquishyShellFallback));
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
    LOG(ERROR) << "--" << switches::kSquishyShellFallback
               << " must be an http(s) URL; it is ignored";
    return GURL();
  }
  return url;
}

// static
void SquishyShellHost::SetNextShellUrl(GURL url) {
  NextShellUrl() = std::move(url);
}

// static
std::unique_ptr<WindowShell> SquishyShellHost::CreateForBrowserView(
    BrowserView* browser_view) {
  GURL url = GetShellUrlFromCommandLine();
  if (!url.is_empty() && !NextShellUrl().is_empty()) {
    url = std::exchange(NextShellUrl(), GURL());
  }
  if (url.is_empty() || !browser_view->browser() ||
      browser_view->browser()->GetType() !=
          BrowserWindowInterface::Type::TYPE_NORMAL) {
    return nullptr;
  }
  return std::make_unique<SquishyShellHost>(browser_view, std::move(url));
}

// static
SquishyShellHost* SquishyShellHost::FromBrowser(
    const BrowserWindowInterface* browser) {
  // SquishyShellHost is the only WindowShell.
  return static_cast<SquishyShellHost*>(GetWindowShell(browser));
}

// static
std::vector<SquishyShellHost*> SquishyShellHost::All() {
  return Hosts();
}

SquishyShellHost::SquishyShellHost(BrowserView* browser_view,
                                       GURL shell_url)
    : browser_view_(browser_view),
      browser_(browser_view->browser()),
      primary_shell_url_(WithoutWindowParameter(shell_url)),
      fallback_shell_url_(
          WithoutWindowParameter(GetFallbackUrlFromCommandLine())),
      shell_url_(primary_shell_url_) {
  Hosts().push_back(this);
  RegisterWindowShell(browser_, this);

  host_view_ =
      browser_view_->AddChildView(std::make_unique<ShellHostView>(*this));

  tabs_ = std::make_unique<TabsBridge>(*this);
  cdp_ = std::make_unique<CdpBridge>(*this);
  autocomplete_ = std::make_unique<AutocompleteBridge>(*this);
  extensions_ = std::make_unique<ExtensionsBridge>(*this);
  downloads_ = std::make_unique<DownloadsBridge>(*this);
  permissions_ = std::make_unique<PermissionsNotificationsBridge>(*this);
  media_ = std::make_unique<MediaBridge>(*this);
  history_bookmarks_ = std::make_unique<HistoryBookmarksBridge>(*this);
  imports_ = std::make_unique<ImportBridge>(*this);
  context_menu_dialog_ = std::make_unique<ContextMenuDialogBridge>(*this);
  inspector_replay_ = std::make_unique<InspectorReplayBridge>(*this);
  window_input_ = std::make_unique<WindowInputBridge>(*this);
  site_info_ = std::make_unique<SiteInfoBridge>(*this);
  page_status_ = std::make_unique<PageStatusBridge>(*this);

  RegisterCoreMethods();
  ShellStorageBridge::Register(this, methods_);
  SquishyHostController::RegisterMethods(this, methods_);
  for (BridgeModule* module : std::initializer_list<BridgeModule*>{
           tabs_.get(), cdp_.get(), autocomplete_.get(), extensions_.get(),
           downloads_.get(), permissions_.get(), media_.get(),
           history_bookmarks_.get(), imports_.get(), context_menu_dialog_.get(),
           inspector_replay_.get(), window_input_.get(), site_info_.get()}) {
    module->RegisterMethods(methods_);
  }

  focus_manager_ = browser_view_->GetFocusManager();
  if (views::Widget* widget = browser_view_->GetWidget()) {
    widget_observation_.Observe(widget);
  }

  LoadShell(primary_shell_url_);

  // BrowserWindowFeatures::InitPostWindowConstruction() creates the
  // FullscreenController right after the window.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&SquishyShellHost::ObserveFullscreen,
                                weak_factory_.GetWeakPtr()));
}

SquishyShellHost::~SquishyShellHost() {
  focus_manager_ = nullptr;
  widget_observation_.Reset();
  retry_timer_.Stop();
  fullscreen_subscription_ = {};
  // Modules first: they observe the window and may still emit.
  page_status_.reset();
  site_info_.reset();
  window_input_.reset();
  inspector_replay_.reset();
  context_menu_dialog_.reset();
  history_bookmarks_.reset();
  imports_.reset();
  media_.reset();
  permissions_.reset();
  downloads_.reset();
  extensions_.reset();
  autocomplete_.reset();
  cdp_.reset();
  tabs_.reset();

  // The view lets go of every WebContents before they (shell) or their tabs
  // go away.
  if (host_view_) {
    ShellHostView* view = host_view_;
    host_view_ = nullptr;
    browser_view_->RemoveChildViewT(view);
  }
  chrome_pool_.clear();
  overlay_contents_.reset();
  base_contents_.reset();

  UnregisterWindowShell(browser_);
  std::erase(Hosts(), this);
}

Profile* SquishyShellHost::profile() {
  return browser_->GetProfile();
}

int SquishyShellHost::window_id() const {
  return browser_->GetSessionID().id();
}

std::string SquishyShellHost::window_id_string() const {
  return base::NumberToString(window_id());
}

void SquishyShellHost::RegisterCoreMethods() {
  // shell.setLayout depends on the calling page: Dispatch() routes it.
  methods_.Add("shell.focusLayer",
               base::BindRepeating(&SquishyShellHost::FocusLayerMethod,
                                   weak_factory_.GetWeakPtr()));
  methods_.Add("debug.state",
               base::BindRepeating(&SquishyShellHost::DebugStateMethod,
                                   weak_factory_.GetWeakPtr()));
  methods_.Add(
      "window.reloadShell",
      base::BindRepeating(
          [](base::WeakPtr<SquishyShellHost> host,
             const base::DictValue& params, RpcCallback callback) {
            // Answer first: the reload destroys the asking page.
            std::move(callback).Run(Ok());
            base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
                FROM_HERE,
                base::BindOnce(&SquishyShellHost::ReloadShell, host));
          },
          weak_factory_.GetWeakPtr()));
  methods_.Add("window.toggleStockChrome",
               base::BindRepeating(
                   [](base::WeakPtr<SquishyShellHost> host,
                      const base::DictValue& params, RpcCallback callback) {
                     if (!host) {
                       return;
                     }
                     const bool stock =
                         params.FindBool("enabled").value_or(host->ui_active_);
                     std::move(callback).Run(
                         Ok(base::DictValue().Set("enabled", stock)));
                     base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
                         FROM_HERE,
                         base::BindOnce(&SquishyShellHost::SetShellUiActive,
                                        host, !stock));
                   },
                   weak_factory_.GetWeakPtr()));
}

// static
bool SquishyShellHost::IsBlankTab(tabs::TabInterface* tab) {
  content::WebContents* contents = tab ? tab->GetContents() : nullptr;
  const GURL url = contents ? contents->GetVisibleURL() : GURL();
  return url.is_empty() || url.IsAboutBlank() ||
         (url.SchemeIs(content::kChromeUIScheme) &&
          (url.host() == chrome::kChromeUINewTabHost ||
           url.host() == chrome::kChromeUINewTabPageHost));
}

void SquishyShellHost::Dispatch(ShellWebContents* source,
                                  const std::string& method,
                                  base::DictValue params,
                                  RpcCallback callback) {
  if (method == "shell.setLayout") {
    SetLayout(source, params, std::move(callback));
    return;
  }
  if (method == "shell.resetToStockUi" || method == "shell.setUiOverride") {
    if (!profile()->IsRegularProfile()) {
      std::move(callback).Run(Error("Requires a regular profile"));
      return;
    }
    const auto* dir = params.Find("dir");
    if (method == "shell.setUiOverride" &&
        (!dir || (!dir->is_none() &&
                  (!dir->is_string() || dir->GetString().empty() ||
                   dir->GetString().find('\0') != std::string::npos)))) {
      std::move(callback).Run(Error("dir must be an absolute path or null"));
      return;
    }
    ShellStorageBridge::SelectUi(
        method == "shell.setUiOverride" && dir->is_string()
            ? base::FilePath::FromUTF8Unsafe(dir->GetString())
            : base::FilePath(),
        std::move(callback), source->bridge().GetWeakPtr());
    return;
  }
  const RpcHandler* handler = methods_.Find(method);
  if (!handler) {
    std::move(callback).Run(Error("Unknown method: " + method));
    return;
  }
  if (std::optional<std::string_view> capability =
          RequiredCapability(method, params);
      capability && !HasCapability(*capability)) {
    std::move(callback).Run(Error(base::StrCat(
        {"Capability '", *capability, "' is not enabled in Executor Browse config"})));
    return;
  }
  handler->Run(params, std::move(callback));
}

void SquishyShellHost::OnShellReady(ShellWebContents* source) {
  // A fresh Layer 0 or Layer 2 document has no overlays yet: drop the rects
  // its previous document set, so they stop eating clicks.
  if (source == base_contents_.get()) {
    base_overlay_rects_.clear();
    // The full-window Layer 2 the previous Layer 0 opened is no one's now.
    overlay_full_window_ = false;
    ApplyOverlayRects();
    ScheduleEnsureFocus();
    chrome_pool_enabled_ = true;
    ScheduleChromePoolTopUp();
  } else if (source == overlay_contents_.get()) {
    overlay_overlay_rects_.clear();
    // A fresh Layer 2 shows nothing yet: it must not cover the window.
    overlay_full_window_ = false;
    ApplyOverlayRects();
  }
  // A fresh shell page gets the window's state without asking.
  base::DictValue tabs_changed = tabs_->TabsChangedFields();
  tabs_changed.Set("_tag", "TabsChanged");
  source->bridge().SendEvent(tabs_changed);
  base::DictValue state;
  state.Set("_tag", "WindowStateChanged");
  state.Set("state", window_input_->GetState());
  source->bridge().SendEvent(state);
  // A titlebar learns the tab it decorates now, in case it changed (a
  // windowId pane swapped tabs) while the page was loading.
  if (source->role() == ShellWebContents::Role::kPaneChrome && host_view_) {
    for (PaneContainer* pane : host_view_->panes()) {
      if (pane->chrome_contents() == source) {
        pane->NotifyChromeOfTab();
        break;
      }
    }
  }
}

std::unique_ptr<ShellWebContents> SquishyShellHost::TakePaneChromeContents() {
  std::unique_ptr<ShellWebContents> contents;
  if (!chrome_pool_.empty()) {
    contents = std::move(chrome_pool_.front());
    chrome_pool_.erase(chrome_pool_.begin());
  } else {
    contents = std::make_unique<ShellWebContents>(
        *this, ShellWebContents::Role::kPaneChrome, GURL());
  }
  titlebar_pool_used_ = true;
  ScheduleChromePoolTopUp();
  return contents;
}

void SquishyShellHost::ScheduleChromePoolTopUp() {
  if (!chrome_pool_enabled_ || !titlebar_pool_used_ ||
      chrome_pool_top_up_scheduled_ || chrome_pool_.size() >= kChromePoolSize) {
    return;
  }
  chrome_pool_top_up_scheduled_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&SquishyShellHost::TopUpChromePool,
                                weak_factory_.GetWeakPtr()));
}

void SquishyShellHost::TopUpChromePool() {
  chrome_pool_top_up_scheduled_ = false;
  if (!ui_active_ || chrome_pool_.size() >= kChromePoolSize) {
    return;
  }
  auto contents = std::make_unique<ShellWebContents>(
      *this, ShellWebContents::Role::kPaneChrome, GURL());
  contents->Prewarm();
  chrome_pool_.push_back(std::move(contents));
  ScheduleChromePoolTopUp();
}

void SquishyShellHost::Emit(std::string_view tag, base::DictValue fields) {
  VLOG(1) << "Executor Browse shell event " << tag;
  base::DictValue event;
  event.Set("_tag", tag);
  event.Merge(std::move(fields));
  if (base_contents_) {
    base_contents_->bridge().SendEvent(event);
  }
  if (overlay_contents_) {
    overlay_contents_->bridge().SendEvent(event);
  }
  if (host_view_) {
    for (PaneContainer* pane : host_view_->panes()) {
      if (ShellWebContents* chrome = pane->chrome_contents()) {
        chrome->bridge().SendEvent(event);
      }
    }
  }
}

// static
void SquishyShellHost::EmitToAll(std::string_view tag,
                                   const base::DictValue& fields) {
  for (SquishyShellHost* host : Hosts()) {
    host->Emit(tag, fields.Clone());
  }
}

void SquishyShellHost::EmitPaneDragDelta(const PaneContainer& pane,
                                           const gfx::Vector2d& delta,
                                           std::string_view phase) {
  base::DictValue fields;
  if (const tabs::TabInterface* tab = pane.tab()) {
    fields.Set("tabId", base::NumberToString(tab->GetHandle().raw_value()));
  }
  if (const std::optional<std::string>& window_id = pane.layout().window_id) {
    fields.Set("windowId", *window_id);
  }
  fields.Set("dx", delta.x());
  fields.Set("dy", delta.y());
  fields.Set("phase", phase);
  Emit("PaneDragDelta", std::move(fields));
}

void SquishyShellHost::SetLayout(ShellWebContents* source,
                                   const base::DictValue& params,
                                   RpcCallback callback) {
  // Layer 0 owns the panes. Layer 2 sends only its overlay rects (an empty
  // `panes` is allowed, the protocol's Layout requires the key), and a
  // titlebar page lays out nothing: either would replace Layer 0's panes.
  if (source->role() == ShellWebContents::Role::kPaneChrome) {
    std::move(callback).Run(
        Error("shell.setLayout is for the base and overlay pages, not a "
              "titlebar page"));
    return;
  }
  const bool from_base = source->role() == ShellWebContents::Role::kBase;
  std::vector<PaneLayout> panes;
  if (const base::Value* list = params.Find("panes")) {
    if (!list->is_list()) {
      std::move(callback).Run(Error("panes must be an array"));
      return;
    }
    if (!from_base && !list->GetList().empty()) {
      std::move(callback).Run(
          Error("panes belong to the base page: the overlay page's "
                "shell.setLayout takes only overlayRects"));
      return;
    }
    const url::Origin shell_origin = url::Origin::Create(shell_url_);
    for (const base::Value& item : list->GetList()) {
      if (!item.is_dict()) {
        std::move(callback).Run(Error("a pane must be an object"));
        return;
      }
      const base::DictValue& dict = item.GetDict();
      PaneLayout pane;
      const std::string* tab_id = dict.FindString("tabId");
      int raw_id = 0;
      if (!tab_id || !base::StringToInt(*tab_id, &raw_id)) {
        std::move(callback).Run(Error("pane.tabId must be a tab id string"));
        return;
      }
      pane.tab = tabs::TabHandle(raw_id);
      base::expected<gfx::Rect, std::string> bounds =
          RectFromValue(dict.Find("bounds"));
      if (!bounds.has_value()) {
        std::move(callback).Run(Error("pane.bounds: " + bounds.error()));
        return;
      }
      pane.bounds = *bounds;
      pane.z_index = static_cast<int>(dict.FindDouble("zIndex").value_or(0));
      pane.corner_radius = std::max(
          0, static_cast<int>(dict.FindDouble("cornerRadius").value_or(0)));
      pane.shadow = dict.FindBool("shadow").value_or(false);
      pane.visible = dict.FindBool("visible").value_or(true);
      if (const std::string* chrome_url = dict.FindString("chromeUrl")) {
        GURL url = shell_url_.Resolve(*chrome_url);
        if (!url.is_valid() ||
            !url::Origin::Create(url).IsSameOriginWith(shell_origin)) {
          std::move(callback).Run(
              Error("pane.chromeUrl must be on the shell's origin"));
          return;
        }
        pane.chrome_url = std::move(url);
      }
      pane.chrome_height = std::max(
          0, static_cast<int>(dict.FindDouble("chromeHeight").value_or(32)));
      if (const base::Value* insets = dict.Find("contentInsets")) {
        if (!insets->is_dict()) {
          std::move(callback).Run(
              Error("pane.contentInsets must be {top, left, right, bottom}"));
          return;
        }
        int sides[4] = {0, 0, 0, 0};
        constexpr const char* kSides[4] = {"top", "left", "right", "bottom"};
        for (size_t i = 0; i < 4; ++i) {
          const base::Value* side = insets->GetDict().Find(kSides[i]);
          if (!side) {
            continue;
          }
          if (!side->is_int() && !side->is_double()) {
            std::move(callback).Run(Error(base::StrCat(
                {"pane.contentInsets.", kSides[i], " must be a number"})));
            return;
          }
          sides[i] = std::max(0, static_cast<int>(side->GetDouble()));
        }
        pane.content_insets =
            gfx::Insets::TLBR(sides[0], sides[1], sides[3], sides[2]);
      }
      if (const base::Value* window_id = dict.Find("windowId")) {
        if (!window_id->is_string() || window_id->GetString().empty()) {
          std::move(callback).Run(
              Error("pane.windowId must be a non-empty string"));
          return;
        }
        pane.window_id = window_id->GetString();
      }
      panes.push_back(std::move(pane));
    }
  }
  base::expected<std::vector<gfx::Rect>, std::string> overlay =
      RectsFromValue(params.Find("overlayRects"));
  if (!overlay.has_value()) {
    std::move(callback).Run(Error("overlayRects: " + overlay.error()));
    return;
  }
  // overlayFullWindow?: bool, from either layer; absent leaves it as it is.
  base::expected<std::optional<bool>, std::string> full_window =
      OptBoolean(params, "overlayFullWindow");
  if (!full_window.has_value()) {
    std::move(callback).Run(Error(full_window.error()));
    return;
  }
  // activePane?: ActivePaneSlot | null, Layer 0's only. Absent or null:
  // no active pane, only `panes`.
  std::optional<ActivePaneSlot> active_pane;
  if (const base::Value* slot = params.Find("activePane");
      slot && !slot->is_none()) {
    if (!from_base) {
      std::move(callback).Run(
          Error("activePane belongs to the base page: the overlay page's "
                "shell.setLayout takes only overlayRects and "
                "overlayFullWindow"));
      return;
    }
    base::expected<ActivePaneSlot, std::string> parsed =
        ActivePaneFromValue(*slot);
    if (!parsed.has_value()) {
      std::move(callback).Run(Error("activePane: " + parsed.error()));
      return;
    }
    active_pane = *parsed;
  }
  // focusTarget?: {kind: "base"} | {kind: "overlay"} | {kind: "tab", tabId},
  // declared once the layout is applied.
  std::optional<FocusTargetKind> focus_kind;
  tabs::TabInterface* focus_tab = nullptr;
  if (const base::Value* target = params.Find("focusTarget")) {
    const std::string* kind =
        target->is_dict() ? target->GetDict().FindString("kind") : nullptr;
    if (!kind) {
      std::move(callback).Run(
          Error("focusTarget must be {kind: \"base\" | \"overlay\" | "
                "\"tab\", tabId?}"));
      return;
    }
    if (*kind == "base") {
      focus_kind = FocusTargetKind::kBase;
    } else if (*kind == "overlay") {
      focus_kind = FocusTargetKind::kOverlay;
    } else if (*kind == "tab") {
      base::expected<tabs::TabInterface*, std::string> tab =
          TabsBridge::FindTab(target->GetDict());
      if (!tab.has_value()) {
        std::move(callback).Run(Error("focusTarget: " + tab.error()));
        return;
      }
      if ((*tab)->GetBrowserWindowInterface() != browser_.get()) {
        std::move(callback).Run(
            Error("focusTarget.tabId must be a tab of this window"));
        return;
      }
      focus_kind = FocusTargetKind::kTab;
      focus_tab = *tab;
    } else {
      std::move(callback).Run(
          Error("focusTarget.kind must be base, overlay or tab"));
      return;
    }
  }
  if (!ui_active_) {
    std::move(callback).Run(
        Error("Stock chrome is on (window.toggleStockChrome)"));
    return;
  }
  if (!from_base) {
    // Layer 2 never touches Layer 0's panes or active pane.
    overlay_overlay_rects_ = std::move(*overlay);
  } else {
    base::expected<void, std::string> applied =
        host_view_->ApplyLayout(std::move(panes), std::move(active_pane));
    if (!applied.has_value()) {
      std::move(callback).Run(Error(applied.error()));
      return;
    }
    layout_timeout_.Stop();
    base_overlay_rects_ = std::move(*overlay);
  }
  if (full_window->has_value()) {
    overlay_full_window_ = **full_window;
  }
  ApplyOverlayRects();
  if (focus_kind) {
    if (focus_tab) {
      // The focused tab is the active one, so browser commands act on it.
      TabStripModel* model = browser_->GetTabStripModel();
      const int index = model->GetIndexOfTab(focus_tab);
      if (index != TabStripModel::kNoTab && index != model->active_index()) {
        base::AutoReset<bool> own = OwnTabActivation();
        model->ActivateTabAt(index);
      }
    }
    DeclareFocusTarget(*focus_kind, focus_tab);
    // An activation is a change of the strip: its TabsChanged goes first.
    tabs_->FlushNow();
  }
  // A pane may have arrived for the focus target, or left with the focus.
  ScheduleEnsureFocus();
  std::move(callback).Run(Ok());
}

void SquishyShellHost::ApplyOverlayRects() {
  if (!host_view_) {
    return;
  }
  std::vector<gfx::Rect> rects = base_overlay_rects_;
  rects.insert(rects.end(), overlay_overlay_rects_.begin(),
               overlay_overlay_rects_.end());
  host_view_->SetOverlay(std::move(rects), overlay_full_window_);
}

void SquishyShellHost::LoadShell(const GURL& url) {
  retry_timer_.Stop();
  layout_timeout_.Stop();
  shell_url_ = WithoutWindowParameter(url);
  // The previous shell's pages go first: the panes with their titlebars (the
  // new shell lays the tabs out again), the warm pool and both layers.
  if (host_view_) {
    host_view_->RemoveAllPanes();
    host_view_->SetShellContents(nullptr, nullptr);
  }
  chrome_pool_.clear();
  chrome_pool_enabled_ = false;
  titlebar_pool_used_ = false;
  base_overlay_rects_.clear();
  overlay_overlay_rects_.clear();
  overlay_full_window_ = false;
  ApplyOverlayRects();
  overlay_contents_.reset();
  base_contents_.reset();

  // One SiteInstance for every shell page of the window: one renderer.
  shell_site_instance_ =
      content::SiteInstance::CreateForURL(profile(), shell_url_);
  // Both layers know their window (?win=<windowId>), so a shell can keep one
  // BroadcastChannel per window.
  const GURL base_url =
      net::AppendOrReplaceQueryParameter(shell_url_, "win", window_id_string());
  base_contents_ = std::make_unique<ShellWebContents>(
      *this, ShellWebContents::Role::kBase, base_url);
  overlay_contents_ = std::make_unique<ShellWebContents>(
      *this, ShellWebContents::Role::kOverlay,
      net::AppendOrReplaceQueryParameter(base_url, "layer", "overlay"));
  host_view_->SetShellContents(base_contents_.get(), overlay_contents_.get());
  WatchForLayout();
  base_contents_->Load();
  overlay_contents_->Load();
}

void SquishyShellHost::OnShellFailed(ShellWebContents* source,
                                       std::string_view reason) {
  // Only Layer 0 decides: the overlay and titlebars share its renderer, and a
  // shell without Layer 0 shows nothing. Once on stock chrome, nothing more.
  if (source != base_contents_.get() || source_ == ShellSource::kStock ||
      browser_shutdown::HasShutdownStarted()) {
    return;
  }
  layout_timeout_.Stop();
  if (retry_timer_.IsRunning()) {
    return;
  }
  LOG(WARNING) << "Executor Browse shell " << shell_url_.spec()
               << " failed: " << reason;
  const base::TimeTicks now = base::TimeTicks::Now();
  std::erase_if(failures_, [now](base::TimeTicks failed) {
    return now - failed > kFailureWindow;
  });
  failures_.push_back(now);
  if (failures_.size() < 2) {
    // Once more, after a pause: a dev server restarting, a one-off crash.
    retry_timer_.Start(FROM_HERE, kRetryDelay,
                       base::BindOnce(&SquishyShellHost::ReloadShellPages,
                                      base::Unretained(this)));
    return;
  }
  failures_.clear();
  retry_timer_.Stop();
  // Posted: Layer 0 is reporting from inside its own WebContents, which the
  // fallback destroys.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&SquishyShellHost::FallBack,
                                weak_factory_.GetWeakPtr()));
}

void SquishyShellHost::WatchForLayout() {
  if (ShellAssets::Get().bundled.empty() || shell_url_ == GURL(kBundledUrl)) {
    return;
  }
  layout_timeout_.Start(FROM_HERE, base::Seconds(4),
                        base::BindOnce(
                            [](SquishyShellHost* host) {
                              host->OnShellFailed(
                                  host->base_contents_.get(),
                                  "no layout after four seconds");
                            },
                            base::Unretained(this)));
}
void SquishyShellHost::RecoverStock() {
  ShellStorageBridge::SelectUi({}, base::BindOnce([](RpcResult result) {
                                 if (!result.has_value()) {
                                   LOG(ERROR) << result.error();
                                   if (!ShellAssets::Get().bundled.empty()) {
                                     SwitchUi({});
                                   }
                                 }
                               }));
}
void SquishyShellHost::SwitchUi(base::FilePath dir) {
  auto& assets = ShellAssets::Get();
  assets.override_dir = dir;
  assets.reset_dev = true;
  base::CommandLine::ForCurrentProcess()->RemoveSwitch(
      switches::kSquishyShell);
  NextShellUrl() = GURL();
  for (auto* host : All()) {
    host->primary_shell_url_ = GURL(dir.empty() ? kBundledUrl : kOverrideUrl);
    host->source_ = ShellSource::kPrimary;
    host->failures_.clear();
    host->LoadShell(host->primary_shell_url_);
    host->SetShellUiActive(true);
  }
}
base::DictValue SquishyShellHost::UiSource() const {
  auto& assets = ShellAssets::Get();
  auto mode = shell_url_.SchemeIsHTTPOrHTTPS()  ? "dev"
              : shell_url_.host() == "override" ? "override"
                                                : "bundled";
  auto result = base::DictValue()
                    .Set("mode", mode)
                    .Set("url", shell_url_.spec())
                    .Set("bundledAvailable", !assets.bundled.empty())
                    .Set("canRecoverStock", !assets.bundled.empty());
  if (!assets.override_dir.empty()) {
    result.Set("overrideDir", assets.override_dir.AsUTF8Unsafe());
  }
  return result;
}
void SquishyShellHost::FallBack() {
  if (!ShellAssets::Get().bundled.empty() &&
      !url::Origin::Create(shell_url_).IsSameOriginWith(GURL(kBundledUrl))) {
    RecoverStock();
    return;
  }
  if (ShellAssets::Get().bundled.empty() && source_ == ShellSource::kPrimary &&
      fallback_shell_url_.is_valid() && fallback_shell_url_ != shell_url_) {
    LOG(ERROR) << "Executor Browse shell " << shell_url_.spec()
               << " failed twice within " << kFailureWindow
               << ": switching to --" << switches::kSquishyShellFallback
               << " " << fallback_shell_url_.spec();
    source_ = ShellSource::kFallback;
    LoadShell(fallback_shell_url_);
    return;
  }
  LOG(ERROR) << "Executor Browse shell " << shell_url_.spec()
             << " failed twice within " << kFailureWindow
             << ": switching to stock Chromium UI (window.reloadShell or "
                "Ctrl/Cmd+Alt+Shift+R tries "
             << primary_shell_url_.spec() << " again)";
  source_ = ShellSource::kStock;
  SetShellUiActive(false);
}

void SquishyShellHost::AddShellState(base::DictValue& state) const {
  state.Set("shellUrl", shell_url_.spec());
  if (!ShellAssets::Get().bundled.empty() && source_ != ShellSource::kStock) {
    state.Set("shellSource", *UiSource().FindString("mode"));
    return;
  }
  switch (source_) {
    case ShellSource::kPrimary:
      state.Set("shellSource", "primary");
      break;
    case ShellSource::kFallback:
      state.Set("shellSource", "fallback");
      break;
    case ShellSource::kStock:
      state.Set("shellSource", "stock");
      break;
  }
}

void SquishyShellHost::ReloadShell() {
  retry_timer_.Stop();
  failures_.clear();
  if (source_ == ShellSource::kPrimary) {
    ReloadShellPages();
    return;
  }
  // After a fallback: the window's own shell again, from scratch.
  LOG(WARNING) << "Executor Browse shell: loading " << primary_shell_url_.spec()
               << " again";
  const bool was_stock = source_ == ShellSource::kStock;
  source_ = ShellSource::kPrimary;
  LoadShell(primary_shell_url_);
  if (was_stock) {
    SetShellUiActive(true);
  }
}

void SquishyShellHost::ReloadShellPages() {
  WatchForLayout();
  if (base_contents_) {
    base_contents_->Reload();
  }
  if (overlay_contents_) {
    overlay_contents_->Reload();
  }
  if (host_view_) {
    for (PaneContainer* pane : host_view_->panes()) {
      if (ShellWebContents* chrome = pane->chrome_contents()) {
        chrome->Reload();
      }
    }
  }
}

void SquishyShellHost::SetShellUiActive(bool active) {
  if (ui_active_ == active) {
    return;
  }
  ui_active_ = active;
  if (!active) {
    // Hand every tab back before stock chrome takes the active one.
    host_view_->RemoveAllPanes();
    chrome_pool_.clear();
  } else {
    ScheduleChromePoolTopUp();
  }
  host_view_->SetVisible(active);
  browser_view_->OnSquishyShellUiChanged();
  UpdateStockViews();
  browser_view_->InvalidateLayout();
  window_input_->OnShellUiActiveChanged(active);
  if (active) {
    // The focus target may still be the same tab, but it will have a new
    // WebView when the shell lays its panes out again.
    focus_apply_pending_ = true;
    ScheduleEnsureFocus();
    Emit("TabsChanged", tabs_->TabsChangedFields());
  } else if (browser_view_->GetWidget() &&
             browser_view_->GetWidget()->IsActive()) {
    browser_view_->RestoreFocus();
  }
}

void SquishyShellHost::FocusTab(tabs::TabInterface* tab) {
  if (!host_view_ || !tab) {
    return;
  }
  if (PaneContainer* pane = host_view_->FindPane(tab)) {
    pane->contents_view()->RequestFocus();
  }
  if (content::WebContents* contents = tab->GetContents()) {
    contents->Focus();
  }
}

base::AutoReset<bool> SquishyShellHost::OwnTabActivation() {
  return base::AutoReset<bool>(&own_tab_activation_, true);
}

void SquishyShellHost::DeclareFocusTarget(FocusTargetKind kind,
                                            tabs::TabInterface* tab) {
  declared_focus_target_ = kind;
  declared_focus_tab_ = kind == FocusTargetKind::kTab && tab
                            ? tab->GetHandle()
                            : tabs::TabHandle();
  focus_apply_pending_ = true;
  views::Widget* widget = browser_view_->GetWidget();
  if (ui_active_ && widget && widget->IsActive() &&
      ApplyFocusTarget() == FocusApply::kApplied) {
    focus_apply_pending_ = false;
  }
  // Once more after anything the caller's own changes posted.
  ScheduleEnsureFocus();
}

void SquishyShellHost::OnActiveTabChanged(bool opened) {
  tabs::TabInterface* active = browser_->GetTabStripModel()->GetActiveTab();
  if (!own_tab_activation_ && active) {
    const bool follow =
        declared_focus_target_ == FocusTargetKind::kTab
            ? declared_focus_tab_ != active->GetHandle()
            : declared_focus_target_ == FocusTargetKind::kBase && opened &&
                  !IsBlankTab(active);
    if (follow) {
      declared_focus_target_ = FocusTargetKind::kTab;
      declared_focus_tab_ = active->GetHandle();
      focus_apply_pending_ = true;
      ScheduleEnsureFocus();
    }
  }
  if (host_view_) {
    // The active pane swaps pages now (and a followed tab target takes the
    // focus in it); without one, only the bubble anchor moves.
    host_view_->SyncActivePane();
    host_view_->UpdateBubbleAnchor();
  }
}

void SquishyShellHost::OnActivePaneSynced() {
  if (!ui_active_ || !focus_apply_pending_ ||
      declared_focus_target_ != FocusTargetKind::kTab) {
    return;
  }
  views::Widget* widget = browser_view_->GetWidget();
  if (widget && widget->IsActive() &&
      ApplyFocusTarget() == FocusApply::kApplied) {
    focus_apply_pending_ = false;
  }
}

void SquishyShellHost::OnActiveTabNavigated() {
  if (ui_active_ && host_view_) {
    host_view_->SyncActivePane();
  }
}

void SquishyShellHost::OnPanePointerPressed(tabs::TabInterface* tab) {
  if (!ui_active_ || !tab) {
    return;
  }
  // The press already gave the page the focus; it is the target from now on.
  declared_focus_target_ = FocusTargetKind::kTab;
  declared_focus_tab_ = tab->GetHandle();
  focus_apply_pending_ = false;
  // Posted: the press arrives inside input dispatch, and an activation must
  // never re-enter TabStripModel from there.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<SquishyShellHost> host, tabs::TabHandle handle) {
            tabs::TabInterface* tab = handle.Get();
            if (!host || !host->ui_active_ || !tab) {
              return;
            }
            TabStripModel* model = host->browser_->GetTabStripModel();
            const int index = model->GetIndexOfTab(tab);
            if (index != TabStripModel::kNoTab &&
                index != model->active_index()) {
              base::AutoReset<bool> own = host->OwnTabActivation();
              model->ActivateTabAt(
                  index, TabStripUserGestureDetails(
                             TabStripUserGestureDetails::GestureType::kMouse));
            }
          },
          weak_factory_.GetWeakPtr(), tab->GetHandle()));
}

void SquishyShellHost::OnOverlayVisibilityChanged(bool visible) {
  if (!visible && declared_focus_target_ == FocusTargetKind::kOverlay) {
    // Cmd+K closed without the shell naming a new target: the active tab
    // takes the focus, as before Layer 2 opened over it.
    declared_focus_target_ = FocusTargetKind::kTab;
    tabs::TabInterface* active = browser_->GetTabStripModel()->GetActiveTab();
    declared_focus_tab_ = active ? active->GetHandle() : tabs::TabHandle();
    focus_apply_pending_ = true;
  }
  ScheduleEnsureFocus();
}

void SquishyShellHost::ScheduleEnsureFocus() {
  if (ensure_focus_scheduled_) {
    return;
  }
  ensure_focus_scheduled_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&SquishyShellHost::EnsureFocus,
                                weak_factory_.GetWeakPtr()));
}

tabs::TabInterface* SquishyShellHost::DeclaredFocusTab() {
  TabStripModel* model = browser_->GetTabStripModel();
  if (declared_focus_tab_ == tabs::TabHandle()) {
    return model->GetActiveTab();
  }
  tabs::TabInterface* tab = declared_focus_tab_.Get();
  return tab && model->GetIndexOfTab(tab) != TabStripModel::kNoTab ? tab
                                                                   : nullptr;
}

SquishyShellHost::FocusApply SquishyShellHost::ApplyFocusTarget() {
  if (!host_view_) {
    return FocusApply::kUnavailable;
  }
  switch (declared_focus_target_) {
    case FocusTargetKind::kBase:
      FocusShellLayer("base");
      return FocusApply::kApplied;
    case FocusTargetKind::kOverlay:
      // Layer 2 takes the focus once it shows (its first overlay rect).
      if (!host_view_->overlay_view()->IsDrawn()) {
        return FocusApply::kPending;
      }
      FocusShellLayer("overlay");
      return FocusApply::kApplied;
    case FocusTargetKind::kTab: {
      tabs::TabInterface* tab = DeclaredFocusTab();
      if (!tab) {
        return FocusApply::kUnavailable;
      }
      PaneContainer* pane = host_view_->FindPane(tab);
      if (!pane || !pane->IsDrawn() || !pane->contents_view()->IsDrawn()) {
        // Its pane arrives or unhides with the shell's next shell.setLayout.
        return FocusApply::kPending;
      }
      FocusTab(tab);
      return FocusApply::kApplied;
    }
  }
}

void SquishyShellHost::EnsureFocus() {
  ensure_focus_scheduled_ = false;
  views::Widget* widget = browser_view_->GetWidget();
  // An inactive window has no focused view; OnWidgetActivationChanged checks
  // again when it is activated.
  if (!ui_active_ || !host_view_ || !focus_manager_ || !widget ||
      !widget->IsActive()) {
    return;
  }
  // A focused stock view the shell hides (the omnibox) counts as no focus.
  views::View* focused = focus_manager_->GetFocusedView();
  const bool no_focus = !focused || !focused->IsDrawn();
  if (!focus_apply_pending_ && !no_focus) {
    // Something visible has the focus the target got (or the person moved
    // it since).
    return;
  }
  switch (ApplyFocusTarget()) {
    case FocusApply::kApplied:
      focus_apply_pending_ = false;
      return;
    case FocusApply::kPending:
      // The pane or overlay is not shown yet: Layer 0 holds focus if nothing
      // visible has it, while focus_apply_pending_ stays true so the target
      // takes focus as soon as shell.setLayout shows it.
      if (no_focus) {
        FocusShellLayer("base");
      }
      return;
    case FocusApply::kUnavailable:
      // The target's tab is gone or hidden: Layer 0, so the shell's
      // shortcuts still work.
      focus_apply_pending_ = false;
      if (no_focus) {
        FocusShellLayer("base");
      }
      return;
  }
}

bool SquishyShellHost::FocusShellLayer(const std::string& layer) {
  if (!host_view_) {
    return false;
  }
  if (layer == "base") {
    host_view_->base_view()->RequestFocus();
    if (base_contents_ && base_contents_->web_contents()) {
      base_contents_->web_contents()->Focus();
    }
    return true;
  }
  if (layer == "overlay") {
    host_view_->overlay_view()->RequestFocus();
    if (overlay_contents_ && overlay_contents_->web_contents()) {
      overlay_contents_->web_contents()->Focus();
    }
    return true;
  }
  return false;
}

void SquishyShellHost::FocusLayerMethod(const base::DictValue& params,
                                          RpcCallback callback) {
  const std::string layer = OptString(params, "layer").value_or("base");
  if (layer != "base" && layer != "overlay") {
    std::move(callback).Run(Error("layer must be base or overlay"));
    return;
  }
  DeclareFocusTarget(layer == "base" ? FocusTargetKind::kBase
                                     : FocusTargetKind::kOverlay);
  std::move(callback).Run(Ok());
}

std::string SquishyShellHost::FocusedViewKind(tabs::TabInterface** tab) {
  *tab = nullptr;
  views::View* focused =
      focus_manager_ ? focus_manager_->GetFocusedView() : nullptr;
  if (!focused) {
    return "none";
  }
  if (!host_view_) {
    return "other";
  }
  if (host_view_->base_view()->Contains(focused)) {
    return "base";
  }
  if (host_view_->overlay_view()->Contains(focused)) {
    return "overlay";
  }
  for (PaneContainer* pane : host_view_->panes()) {
    if (pane->tab() && pane->contents_view()->Contains(focused)) {
      *tab = pane->tab();
      return "tab";
    }
  }
  return "other";
}

void SquishyShellHost::DebugStateMethod(const base::DictValue& params,
                                          RpcCallback callback) {
  TabStripModel* model = browser_->GetTabStripModel();
  base::DictValue state;
  state.Set("revision", static_cast<double>(tabs_->revision()));
  base::ListValue tab_ids;
  for (int i = 0; i < model->count(); ++i) {
    tab_ids.Append(TabsBridge::IdOf(model->GetTabAtIndex(i)));
  }
  state.Set("tabIds", std::move(tab_ids));
  if (tabs::TabInterface* active = model->GetActiveTab()) {
    state.Set("activeTabId", TabsBridge::IdOf(active));
  }
  // Every pane the shell laid out, shown or not, in its zIndex order.
  base::ListValue panes;
  if (host_view_) {
    // A native fullscreen transition may resize between two IPC calls.
    // Sample the window and pane geometry together.
    state.Set("shellBounds", RectToDict(host_view_->GetLocalBounds()));
    for (PaneContainer* pane : host_view_->panes()) {
      base::DictValue entry;
      if (pane->tab()) {
        entry.Set("tabId", TabsBridge::IdOf(pane->tab()));
      }
      if (const std::optional<std::string>& window_id =
              pane->layout().window_id) {
        entry.Set("windowId", *window_id);
      }
      if (pane == host_view_->active_pane()) {
        entry.Set("activePane", true);
      }
      entry.Set("bounds", RectToDict(pane->GetPaneBounds()));
      entry.Set("visible", pane->GetVisible());
      entry.Set("contentsVisible", pane->contents_view()->GetVisible() &&
                                       pane->contents_view()->web_contents());
      panes.Append(std::move(entry));
    }
  }
  state.Set("visiblePanes", std::move(panes));
  tabs::TabInterface* focused_tab = nullptr;
  state.Set("focusedView", FocusedViewKind(&focused_tab));
  if (focused_tab) {
    state.Set("focusedTabId", TabsBridge::IdOf(focused_tab));
  }
  switch (declared_focus_target_) {
    case FocusTargetKind::kBase:
      state.Set("declaredFocusTarget", "base");
      break;
    case FocusTargetKind::kOverlay:
      state.Set("declaredFocusTarget", "overlay");
      break;
    case FocusTargetKind::kTab:
      state.Set("declaredFocusTarget", "tab");
      if (tabs::TabInterface* tab = DeclaredFocusTab()) {
        state.Set("declaredFocusTabId", TabsBridge::IdOf(tab));
      }
      break;
  }
  state.Set("focusApplyPending", focus_apply_pending_);
  views::Widget* widget = browser_view_->GetWidget();
  state.Set("windowActive", widget && widget->IsActive());
  state.Set("overlayVisible",
            host_view_ && host_view_->overlay_view()->GetVisible());
  state.Set("overlayRectCount",
            static_cast<int>(base_overlay_rects_.size() +
                             overlay_overlay_rects_.size()));
  state.Set("overlayFullWindow", overlay_full_window_);
  state.Set("activePaneMode", host_view_ && host_view_->HasActivePane());
  // The shell pages' zoom levels: always 0 (100%), whatever the tabs do.
  base::DictValue shell_zoom;
  if (base_contents_) {
    shell_zoom.Set("base", base_contents_->GetZoomLevel());
  }
  if (overlay_contents_) {
    shell_zoom.Set("overlay", overlay_contents_->GetZoomLevel());
  }
  if (host_view_) {
    base::ListValue chrome_levels;
    for (PaneContainer* pane : host_view_->panes()) {
      if (ShellWebContents* chrome = pane->chrome_contents()) {
        chrome_levels.Append(chrome->GetZoomLevel());
      }
    }
    shell_zoom.Set("titlebars", std::move(chrome_levels));
  }
  state.Set("shellZoomLevels", std::move(shell_zoom));
  state.Set("shellUiActive", ui_active_);
  state.Set("tabFullscreen", IsTabFullscreen());
  // In the coordinates of shell.setLayout (the shell's root view, which
  // fills the window's client area), and in screen coordinates; DIPs.
  if (views::View* anchor = GetBubbleAnchorView()) {
    state.Set("bubbleAnchorRect", RectToDict(anchor->bounds()));
    state.Set("bubbleAnchorScreenRect",
              RectToDict(anchor->GetBoundsInScreen()));
  }
  std::move(callback).Run(Ok(std::move(state)));
}

void SquishyShellHost::SetVibrancyOpaque(bool opaque) {
  if (host_view_) {
    host_view_->SetOpaqueBackground(opaque);
  }
  if (base_contents_) {
    base_contents_->SetOpaqueBackground(opaque);
  }
}

bool SquishyShellHost::IsShellUiActive() const {
  return ui_active_;
}

bool SquishyShellHost::KeepAliveWhenTabStripEmpty() const {
  return IsShellUiActive() && window_input_ && window_input_->IsOsMode();
}

bool SquishyShellHost::IsTabFullscreen() const {
  return host_view_ && host_view_->IsTabFullscreen();
}

void SquishyShellHost::ObserveFullscreen() {
  if (fullscreen_subscription_) {
    return;
  }
  ExclusiveAccessManager* manager = ExclusiveAccessManager::From(browser_);
  if (!manager || !manager->fullscreen_controller()) {
    return;
  }
  // Posted by the controller after every change: the window's own (green
  // button, Ctrl+Cmd+F, a page's requestFullscreen()) and browser <-> tab
  // fullscreen within a fullscreen window, which BrowserView's
  // FullscreenStateChanged() never sees.
  fullscreen_subscription_ =
      manager->fullscreen_controller()->RegisterOnFullscreenStateChanged(
          base::BindRepeating(&SquishyShellHost::OnFullscreenStateChanged,
                              weak_factory_.GetWeakPtr()));
  // The state now (a window restored fullscreen), posted: this may run in
  // Layout().
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&SquishyShellHost::OnFullscreenStateChanged,
                                weak_factory_.GetWeakPtr()));
}

void SquishyShellHost::OnFullscreenStateChanged() {
  if (!host_view_) {
    return;
  }
  ExclusiveAccessManager* manager = ExclusiveAccessManager::From(browser_);
  FullscreenController* controller =
      manager ? manager->fullscreen_controller() : nullptr;
  const tabs::TabInterface* fullscreen_tab = nullptr;
  // An exclusive tab can be pending even when policy denied the request.
  // Chromium sets IsTabFullscreen() before animating an accepted request.
  content::WebContents* contents = controller && controller->IsTabFullscreen()
                                       ? controller->exclusive_access_tab()
                                       : nullptr;
  if (ui_active_ && contents && !controller->IsFullscreenWithinTab(contents)) {
    fullscreen_tab = tabs::TabInterface::MaybeGetFromContents(contents);
  }
  const bool was_tab_fullscreen = host_view_->IsTabFullscreen();
  host_view_->SetTabFullscreen(fullscreen_tab);
#if BUILDFLAG(IS_MAC)
  if (!was_tab_fullscreen && host_view_->IsTabFullscreen()) {
    mac::PresentTabBeforeFullscreen(browser_view_->GetWidget());
  }
#endif
  if (was_tab_fullscreen && !host_view_->IsTabFullscreen()) {
    // The page that left fullscreen keeps the focus it had, if it can.
    ScheduleEnsureFocus();
  }
  // The window may have entered or left AppKit's fullscreen too.
  browser_view_->InvalidateLayout();
  if (window_input_) {
    window_input_->ScheduleStateChanged();
  }
}

void SquishyShellHost::Layout() {
  if (!host_view_) {
    return;
  }
  ObserveFullscreen();
  // Topmost child of the BrowserView, filling it.
  if (browser_view_->children().back() != host_view_) {
    browser_view_->ReorderChildView(host_view_,
                                    browser_view_->children().size());
  }
  host_view_->SetBoundsRect(browser_view_->GetLocalBounds());
  host_view_->SetVisible(ui_active_);
  UpdateStockViews();
}

void SquishyShellHost::UpdateStockViews() {
  // The BrowserView child that holds the stock contents views.
  views::View* contents_child = browser_view_->multi_contents_view();
  while (contents_child && contents_child->parent() != browser_view_) {
    contents_child = contents_child->parent();
  }
  if (ui_active_) {
    for (views::View* child : browser_view_->children()) {
      if (child == host_view_) {
        continue;
      }
      if (child == contents_child) {
        if (transparent_stock_view_ != child) {
          if (!child->layer()) {
            child->SetPaintToLayer();
            created_stock_layer_ = true;
          }
          child->layer()->SetOpacity(0.0f);
          transparent_stock_view_ = child;
        }
        continue;
      }
      if (!child->GetVisible()) {
        continue;
      }
      hidden_stock_views_.emplace(child, true);
      child->SetVisible(false);
    }
    return;
  }
  if (views::View* view = transparent_stock_view_.get()) {
    transparent_stock_view_ = nullptr;
    if (created_stock_layer_) {
      view->DestroyLayer();
      created_stock_layer_ = false;
    } else if (view->layer()) {
      view->layer()->SetOpacity(1.0f);
    }
  }
  std::map<raw_ptr<views::View>, bool> hidden;
  hidden.swap(hidden_stock_views_);
  for (views::View* child : browser_view_->children()) {
    auto it = hidden.find(child);
    if (it != hidden.end() && it->second) {
      child->SetVisible(true);
    }
  }
}

int SquishyShellHost::NonClientHitTest(
    const gfx::Point& point_in_browser_view) {
  if (!ui_active_ || !host_view_) {
    return HTNOWHERE;
  }
  gfx::Point point = point_in_browser_view;
  views::View::ConvertPointToTarget(browser_view_, host_view_, &point);
  return host_view_->NonClientHitTest(point);
}

content::KeyboardEventProcessingResult
SquishyShellHost::PreHandleKeyboardEvent(
    const input::NativeWebKeyboardEvent& event) {
  if (IsRecoveryAccelerator(event)) {
    // Posted: the key may come from Layer 0, which a reload after a fallback
    // replaces.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&SquishyShellHost::ReloadShell,
                                  weak_factory_.GetWeakPtr()));
    return content::KeyboardEventProcessingResult::HANDLED;
  }
  if (!ui_active_) {
    return content::KeyboardEventProcessingResult::NOT_HANDLED;
  }
  // Escape leaves tab fullscreen (a page's own keyboard lock may take it
  // first): no shell shortcut takes it from the page and the browser.
  if (IsTabFullscreen() && event.windows_key_code == ui::VKEY_ESCAPE) {
    return content::KeyboardEventProcessingResult::NOT_HANDLED;
  }
  return window_input_->PreHandleKeyboardEvent(event);
}

bool SquishyShellHost::HandleContextMenu(
    content::RenderFrameHost& render_frame_host,
    const content::ContextMenuParams& params) {
  // Without the "context-menu" capability every tab keeps Chromium's native
  // menu (image and link items, spellcheck, extension items, Inspect). Agent
  // tabs keep it too, as agents drive it through Executor.
  if (!HasCapability("context-menu") ||
      executor::IsAgentOpenedContents(
          content::WebContents::FromRenderFrameHost(&render_frame_host))) {
    return false;
  }
  return context_menu_dialog_->HandleContextMenu(render_frame_host, params);
}

content::JavaScriptDialogManager*
SquishyShellHost::GetJavaScriptDialogManager(content::WebContents* source) {
  // Agent tabs keep the stock dialogs Executor tunes for them. Without the
  // "dialogs" capability every tab does.
  if (executor::IsAgentOpenedContents(source) || !HasCapability("dialogs")) {
    return nullptr;
  }
  return context_menu_dialog_->dialog_manager();
}

void SquishyShellHost::OnAddNewContents(content::WebContents* source,
                                          content::WebContents* new_contents,
                                          const GURL& target_url,
                                          WindowOpenDisposition* disposition) {
  const std::string disposition_name = DispositionName(*disposition);
  // The shell presents every new window as a pane of this window; the tab
  // keeps its opener (OAuth popups, postMessage) and its context.
  if (*disposition == WindowOpenDisposition::NEW_POPUP ||
      *disposition == WindowOpenDisposition::NEW_WINDOW) {
    *disposition = WindowOpenDisposition::NEW_FOREGROUND_TAB;
  }
  // What an agent's tab opens is the agent's too, unless the person's own click
  // or key press there caused it. An agent's click on an element is a script,
  // not input, so theirs must also have come after its latest action.
  const std::optional<base::TimeTicks> person_input =
      executor::PersonInputTime(source);
  const executor::AgentTab::Kind kind = executor::AgentTab::KindOf(source);
  if (kind != executor::AgentTab::Kind::kNone &&
      !(person_input &&
        *person_input > executor::AgentTab::LastActionTime(source))) {
    if (kind == executor::AgentTab::Kind::kBorrowed) {
      // The person's tab, so the new one is theirs too, and only borrowed.
      executor::AgentTab::NoteAction(new_contents);
    } else {
      executor::AgentTab::MarkOpened(new_contents);
      // A person on another tab stays there.
      if (source != browser()->GetTabStripModel()->GetActiveWebContents()) {
        *disposition = WindowOpenDisposition::NEW_BACKGROUND_TAB;
      }
    }
  }
  std::optional<std::string> opener_tab_id;
  if (tabs::TabInterface* opener =
          source ? tabs::TabInterface::MaybeGetFromContents(source) : nullptr) {
    opener_tab_id = base::NumberToString(opener->GetHandle().raw_value());
  }
  const std::string context_id =
      executor::GetContextIdForWebContents(new_contents)
          .value_or(kDefaultContextId);
  // Reported once the tab is in the strip, with its id.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<SquishyShellHost> host,
             base::WeakPtr<content::WebContents> contents, GURL url,
             std::string context_id, std::string disposition,
             std::optional<std::string> opener_tab_id) {
            if (!host) {
              return;
            }
            base::DictValue fields;
            if (opener_tab_id) {
              fields.Set("openerTabId", *opener_tab_id);
            }
            fields.Set("url", url.spec());
            fields.Set("contextId", context_id);
            fields.Set("disposition", disposition);
            if (tabs::TabInterface* tab =
                    contents ? tabs::TabInterface::MaybeGetFromContents(
                                   contents.get())
                             : nullptr) {
              fields.Set("tabId",
                         base::NumberToString(tab->GetHandle().raw_value()));
            }
            host->Emit("NewWindowRequested", std::move(fields));
          },
          weak_factory_.GetWeakPtr(), new_contents->GetWeakPtr(), target_url,
          context_id, disposition_name, opener_tab_id));
}

std::unique_ptr<permissions::PermissionPrompt>
SquishyShellHost::CreatePermissionPrompt(
    content::WebContents* web_contents,
    permissions::PermissionPrompt::Delegate* delegate) {
  // Without the "permissions" capability the stock bubble asks.
  if (!HasCapability("permissions")) {
    return nullptr;
  }
  return permissions_->CreatePrompt(web_contents, delegate);
}

views::View* SquishyShellHost::GetBubbleAnchorView() {
  return ui_active_ && host_view_ ? host_view_->bubble_anchor() : nullptr;
}

bool SquishyShellHost::UpdateDevTools(content::WebContents* inspected) {
  PaneContainer* pane =
      host_view_ ? host_view_->FindPaneForContents(inspected) : nullptr;
  if (pane) {
    pane->UpdateDevTools();
  }
  return pane != nullptr;
}

bool SquishyShellHost::OnTargetUrlChanged(content::WebContents* source,
                                            const GURL& url) {
  if (!page_status_) {
    return false;
  }
  page_status_->OnTargetUrlChanged(source, url);
  return true;
}

bool SquishyShellHost::HandleBrowserCommand(int command_id) {
  return ui_active_ && window_input_ &&
         window_input_->HandleBrowserCommand(command_id);
}

void SquishyShellHost::OnWidgetActivationChanged(views::Widget* widget,
                                                   bool active) {
  if (active) {
    ScheduleEnsureFocus();
  }
}

void SquishyShellHost::OnWidgetDestroying(views::Widget* widget) {
  focus_manager_ = nullptr;
  widget_observation_.Reset();
}

}  // namespace squishy_shell
