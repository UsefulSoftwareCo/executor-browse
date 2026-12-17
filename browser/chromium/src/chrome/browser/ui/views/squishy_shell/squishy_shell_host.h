// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_HOST_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_HOST_H_

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/auto_reset.h"
#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_hooks.h"
#include "components/tabs/public/tab_interface.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"
#include "url/gurl.h"

class Browser;
class BrowserView;
class Profile;

namespace content {
class SiteInstance;
}  // namespace content

namespace tabs {
class TabInterface;
}  // namespace tabs

namespace gfx {
class Vector2d;
}  // namespace gfx

namespace squishy_shell {

class AutocompleteBridge;
class CdpBridge;
class ContextMenuDialogBridge;
class DownloadsBridge;
class ExtensionsBridge;
class HistoryBookmarksBridge;
class ImportBridge;
class InspectorReplayBridge;
class MediaBridge;
class PageStatusBridge;
class PaneContainer;
class PermissionsNotificationsBridge;
class ShellHostView;
class ShellWebContents;
class SiteInfoBridge;
class TabsBridge;
class WindowInputBridge;

// The shell of one normal browser window. Owned by
// the BrowserView; the window's real Browser, TabStripModel and Profile stay
// in charge of the tabs, so extensions, passkeys, downloads, DevTools,
// session restore, contexts (context-partition.patch) and the Executor CDP
// domain work as in stock windows.
//
// It owns Layer 0 and Layer 2 (shell WebContents with the bridge), the
// ShellHostView, the protocol modules, and the recovery rail: Cmd+Alt+Shift+R
// (Ctrl+Alt+Shift+R on Linux) reloads the shell; window.toggleStockChrome and
// the Squishy Browser menu bring back stock chrome if the shell breaks. A shell that
// cannot run at all (Layer 0 fails to load or its renderer crashes, twice
// within 10 seconds) falls back to the bundled UI before stock chrome.
// Unpackaged builds can supply a development fallback URL.
class SquishyShellHost : public WindowShell, public views::WidgetObserver {
 public:
  // Where the shell wants keyboard focus: Layer 0, Layer 2 or a tab's page.
  // The window has one focus owner, this declared target; nothing else (tab
  // activation, a pane appearing or going, Chromium restoring a tab's
  // stored focus) moves the focus by itself.
  enum class FocusTargetKind { kBase, kOverlay, kTab };

  // Creates hosts for normal windows with a selected shell.
  static std::unique_ptr<WindowShell> CreateForBrowserView(
      BrowserView* browser_view);

  // The host of the window holding `browser`, or null.
  static SquishyShellHost* FromBrowser(const BrowserWindowInterface* browser);
  // Every live host (one per shell window).
  static std::vector<SquishyShellHost*> All();

  // The preview, override or bundled URL, or an empty GURL for stock Chrome.
  static GURL GetShellUrlFromCommandLine();
  // --malleable-shell-fallback, or an empty GURL if absent or invalid.
  static GURL GetFallbackUrlFromCommandLine();

  // window.create {shellUrl}: the next normal window created gets this shell
  // URL instead of the switch's. Cleared with an empty GURL.
  static void SetNextShellUrl(GURL url);

  // The capability a call needs (the names of malleable_config::
  // kShellCapabilities), or nullopt if every shell may make it.
  static std::optional<std::string_view> RequiredCapability(
      std::string_view method,
      const base::DictValue& params);

  // Whether --malleable-shell-capabilities grants `capability`.
  static bool HasCapability(std::string_view capability);

  // A tab with nothing to read yet: its visible URL is empty, about:blank or
  // the New Tab page. The visible URL turns real as soon as a typed URL
  // starts loading.
  static bool IsBlankTab(tabs::TabInterface* tab);

  SquishyShellHost(BrowserView* browser_view, GURL shell_url);
  SquishyShellHost(const SquishyShellHost&) = delete;
  SquishyShellHost& operator=(const SquishyShellHost&) = delete;
  ~SquishyShellHost() override;

  BrowserWindowInterface* browser() { return browser_; }
  BrowserView* browser_view() { return browser_view_; }
  Profile* profile();
  ShellHostView* host_view() { return host_view_; }
  // The shell the window runs now: its --malleable-shell (or window.create)
  // URL, or the fallback after that failed.
  const GURL& shell_url() const { return shell_url_; }
  // The one SiteInstance of every shell page of this window (Layer 0, Layer 2,
  // titlebars): they share a renderer process and its V8 isolate.
  content::SiteInstance* shell_site_instance() {
    return shell_site_instance_.get();
  }

  // A titlebar WebContents for a pane: a warm one from the pool (renderer
  // live, bridge installed) when there is one, else a new one. Either way
  // the caller Navigate()s it. The first call turns the pool on: from then on
  // it fills up again in the background.
  std::unique_ptr<ShellWebContents> TakePaneChromeContents();
  // The window's SessionID, the protocol's windowId.
  int window_id() const;
  std::string window_id_string() const;

  TabsBridge& tabs() { return *tabs_; }
  CdpBridge& cdp() { return *cdp_; }
  WindowInputBridge& window_input() { return *window_input_; }
  ContextMenuDialogBridge& context_menus() { return *context_menu_dialog_; }
  PermissionsNotificationsBridge& permissions() { return *permissions_; }

  base::WeakPtr<SquishyShellHost> GetWeakPtr() {
    return weak_factory_.GetWeakPtr();
  }

  // Routes one trusted call to its method.
  void Dispatch(ShellWebContents* source,
                const std::string& method,
                base::DictValue params,
                RpcCallback callback);
  // A shell page loaded (its bridge is ready).
  void OnShellReady(ShellWebContents* source);
  // A shell page failed to load or its renderer went away. Layer 0 failing
  // once is retried; twice within kFailureWindow switches the window to the
  // fallback shell, or to stock chrome.
  void OnShellFailed(ShellWebContents* source, std::string_view reason);

  // The WindowState fields of the shell itself: shellUrl and shellSource
  // (bundled, override, dev or the legacy primary, fallback and stock).
  void AddShellState(base::DictValue& state) const;

  // Sends {_tag: tag, ...fields} to every shell page of this window.
  void Emit(std::string_view tag, base::DictValue fields);
  // Sends an event to the shells of every window.
  static void EmitToAll(std::string_view tag, const base::DictValue& fields);

  // PaneDragDelta {tabId, windowId?, dx, dy, phase} for `pane`'s titlebar.
  void EmitPaneDragDelta(const PaneContainer& pane,
                         const gfx::Vector2d& delta,
                         std::string_view phase);

  // The recovery rail: reloads the shell's pages, or, after a fallback, loads
  // the --malleable-shell URL again (and turns the shell UI back on).
  void ReloadShell();
  void RecoverStock();
  static void SwitchUi(base::FilePath dir);
  base::DictValue UiSource() const;
  void WatchForLayout();
  void SetShellUiActive(bool active);

  // Gives `tab` keyboard focus in its pane, if it has one. Declares
  // nothing: DeclareFocusTarget() does.
  void FocusTab(tabs::TabInterface* tab);

  // Makes `kind` (and `tab`, for kTab) the window's focus target and gives
  // it the focus now, or, for a tab whose pane the shell has not laid out yet
  // (or Layer 2 before it shows), as soon as it can take it.
  void DeclareFocusTarget(FocusTargetKind kind,
                          tabs::TabInterface* tab = nullptr);

  // While the returned object lives, tab activations of this window are the
  // caller's (tabs.create, tabs.focus, shell.setLayout): the focus target
  // does not follow them; the caller declares the target itself.
  [[nodiscard]] base::AutoReset<bool> OwnTabActivation();

  // The window's active tab changed; `opened` if it is a tab just inserted
  // active (a link another app hands the running browser, a page's
  // window.open). A tab focus target follows activations the shell did not
  // make itself (a link opening a foreground tab, a closing tab's successor,
  // Chromium's own tab commands), as stock Chromium moves the focus to the
  // new tab. A Layer 0 target follows only a tab opened in the foreground
  // with a page to show (not a blank or New Tab page), so a link from another
  // app is not left behind the shell's own UI. A Layer 2 target stays.
  //
  // The active pane (activePane) shows the new tab before this returns, and a
  // tab focus target that can take the focus takes it.
  void OnActiveTabChanged(bool opened);

  // The active pane changed its tab or showed or hid: a tab focus target
  // still waiting for its page takes the focus now, if it can.
  void OnActivePaneSynced();

  // The active tab started, redirected or finished a navigation: the active
  // pane shows or hides (hideOnBlank) at once.
  void OnActiveTabNavigated();

  // The person pressed a pointer in `tab`'s pane (real input, not CDP's):
  // the tab becomes the focus target and, posted, the window's active tab,
  // so browser commands (Cmd+W, find, zoom) act on what they use. Programmatic
  // focus changes never activate a tab.
  void OnPanePointerPressed(tabs::TabInterface* tab);

  // Layer 2 showed (its first overlay rect) or hid (its last one went). A
  // Layer 2 focus target that hides becomes the active tab.
  void OnOverlayVisibilityChanged(bool visible);

  // Keyboard focus must never fall into a void: after a pane removal, a
  // layout, a window activation or at boot, the declared focus target takes
  // the focus if no visible view of the window has it (and a pending
  // declaration is applied). Posted, so it runs after the stock code moved
  // (or cleared) focus.
  void ScheduleEnsureFocus();

  // Moves views::FocusManager + WebContents focus to Layer 0 ("base") or
  // Layer 2 ("overlay") so Cmd+T / Cmd+L / Cmd+K receive keystrokes
  // immediately. Idempotent. Declares nothing.
  bool FocusShellLayer(const std::string& layer);

  // Syncs ShellHostView + Layer 0 backing opacity with window.setVibrancy.
  void SetVibrancyOpaque(bool opaque);

  // Whether a tab of the window is in tab fullscreen (an HTML5 video or
  // element), which the shell shows edge to edge.
  bool IsTabFullscreen() const;

  // Reconcile the pane with the exclusive access controller both when the
  // page toggles fullscreen and when the native window transition completes.
  void OnFullscreenStateChanged();

  // WindowShell:
  bool IsShellUiActive() const override;
  bool KeepAliveWhenTabStripEmpty() const override;
  void Layout() override;
  int NonClientHitTest(const gfx::Point& point_in_browser_view) override;
  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(
      const input::NativeWebKeyboardEvent& event) override;
  bool HandleContextMenu(content::RenderFrameHost& render_frame_host,
                         const content::ContextMenuParams& params) override;
  bool HandleBrowserCommand(int command_id) override;
  content::JavaScriptDialogManager* GetJavaScriptDialogManager(
      content::WebContents* source) override;
  void OnAddNewContents(content::WebContents* source,
                        content::WebContents* new_contents,
                        const GURL& target_url,
                        WindowOpenDisposition* disposition) override;
  bool OnTargetUrlChanged(content::WebContents* source,
                          const GURL& url) override;
  std::unique_ptr<permissions::PermissionPrompt> CreatePermissionPrompt(
      content::WebContents* web_contents,
      permissions::PermissionPrompt::Delegate* delegate) override;
  bool UpdateDevTools(content::WebContents* inspected) override;
  views::View* GetBubbleAnchorView() override;

  // views::WidgetObserver:
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override;
  void OnWidgetDestroying(views::Widget* widget) override;

 private:
  // Which shell runs: the window's own, the fallback, or none (stock chrome
  // after both failed).
  enum class ShellSource { kPrimary, kFallback, kStock };

  // Within this window, two Layer 0 failures make the shell fall back.
  static constexpr base::TimeDelta kFailureWindow = base::Seconds(10);
  // The pause before the one retry of a failed Layer 0.
  static constexpr base::TimeDelta kRetryDelay = base::Milliseconds(500);

  // Starts the shell at `url` from scratch: a new SiteInstance, Layer 0 and
  // Layer 2; the previous shell's pages, panes and warm titlebars go.
  void LoadShell(const GURL& url);
  // Reloads every shell page where it is.
  void ReloadShellPages();
  void FallBack();

  void RegisterCoreMethods();
  // shell.setLayout, per calling page: only Layer 0 lays out panes; Layer 0
  // and Layer 2 each own a set of overlay rects (the union takes input);
  // titlebar pages get an error.
  void SetLayout(ShellWebContents* source,
                 const base::DictValue& params,
                 RpcCallback callback);
  void ApplyOverlayRects();
  // The window's FullscreenController exists only once the window is built
  // (after this): subscribes to it as soon as it does.
  void ObserveFullscreen();
  // How applying the focus target went: done, not possible yet (its tab
  // has no pane yet, or Layer 2 is hidden), or not possible (no such tab,
  // or its pane is hidden).
  enum class FocusApply { kApplied, kPending, kUnavailable };
  FocusApply ApplyFocusTarget();
  // The declared tab, if it is still a tab of this window.
  tabs::TabInterface* DeclaredFocusTab();
  void EnsureFocus();
  void FocusLayerMethod(const base::DictValue& params, RpcCallback callback);
  // debug.state: the window's tabs, panes, focus and anchors as they are, a
  // read-only oracle for invariant tests.
  void DebugStateMethod(const base::DictValue& params, RpcCallback callback);
  // The protocol name of what has the window's keyboard focus: "base",
  // "overlay", "tab" (setting `tab`), "other" or "none".
  std::string FocusedViewKind(tabs::TabInterface** tab);
  // Hides (or restores) the stock BrowserView children under the shell.
  void UpdateStockViews();
  // Fills the warm titlebar pool up to kChromePoolSize, one per task, once
  // Layer 0 has booted and the shell has laid out a pane with a chromeUrl.
  void ScheduleChromePoolTopUp();
  void TopUpChromePool();

  const raw_ptr<BrowserView> browser_view_;
  const raw_ptr<BrowserWindowInterface> browser_;
  // The window's own shell, and the one to fall back to (may be empty).
  base::OneShotTimer layout_timeout_;
  GURL primary_shell_url_;
  const GURL fallback_shell_url_;
  GURL shell_url_;
  ShellSource source_ = ShellSource::kPrimary;
  // Layer 0 failures within kFailureWindow.
  std::vector<base::TimeTicks> failures_;
  base::OneShotTimer retry_timer_;
  bool ui_active_ = true;

  scoped_refptr<content::SiteInstance> shell_site_instance_;
  std::unique_ptr<ShellWebContents> base_contents_;
  std::unique_ptr<ShellWebContents> overlay_contents_;
  // Warm titlebars (about:blank, bridge installed) no pane holds yet. Small:
  // a floating window opening takes one, and idle memory stays tiny.
  static constexpr size_t kChromePoolSize = 2;
  std::vector<std::unique_ptr<ShellWebContents>> chrome_pool_;
  // Layer 0 booted: the pool may fill without slowing the window's startup.
  bool chrome_pool_enabled_ = false;
  // The shell took a titlebar (a pane with a chromeUrl): it uses floating
  // panes, so the pool keeps warm ones. A window whose shell never does (a
  // normal browser window) creates none.
  bool titlebar_pool_used_ = false;
  bool chrome_pool_top_up_scheduled_ = false;
  // shell.setLayout's overlayRects of Layer 0 and of Layer 2.
  std::vector<gfx::Rect> base_overlay_rects_;
  std::vector<gfx::Rect> overlay_overlay_rects_;
  // shell.setLayout's overlayFullWindow: one value for the window, set by
  // whichever layer sent the key last, so Layer 0 opens Layer 2 (Cmd+L) and
  // Layer 2 closes itself (Escape) each in one call, with no stale value of
  // the other layer keeping it open. A fresh Layer 0 or Layer 2 document
  // resets it.
  bool overlay_full_window_ = false;
  bool ensure_focus_scheduled_ = false;
  // The declared focus target. A null kTab handle is the active tab (at
  // boot, before the first activation).
  FocusTargetKind declared_focus_target_ = FocusTargetKind::kTab;
  tabs::TabHandle declared_focus_tab_;
  // The declared target has not had the focus since it was declared.
  bool focus_apply_pending_ = true;
  // OwnTabActivation() is in progress.
  bool own_tab_activation_ = false;
  raw_ptr<ShellHostView> host_view_ = nullptr;
  // Stock children hidden under the shell, and whether each was visible.
  std::map<raw_ptr<views::View>, bool> hidden_stock_views_;
  // The stock child holding the contents views stays visible (the stock
  // layout requires it) but draws nothing while the shell is on.
  raw_ptr<views::View> transparent_stock_view_ = nullptr;
  bool created_stock_layer_ = false;

  // The window's focus manager, until its widget goes.
  raw_ptr<views::FocusManager> focus_manager_ = nullptr;
  base::CallbackListSubscription fullscreen_subscription_;
  base::ScopedObservation<views::Widget, views::WidgetObserver>
      widget_observation_{this};

  MethodTable methods_;
  std::unique_ptr<TabsBridge> tabs_;
  std::unique_ptr<CdpBridge> cdp_;
  std::unique_ptr<AutocompleteBridge> autocomplete_;
  std::unique_ptr<ExtensionsBridge> extensions_;
  std::unique_ptr<DownloadsBridge> downloads_;
  std::unique_ptr<PermissionsNotificationsBridge> permissions_;
  std::unique_ptr<MediaBridge> media_;
  std::unique_ptr<HistoryBookmarksBridge> history_bookmarks_;
  std::unique_ptr<ImportBridge> imports_;
  std::unique_ptr<ContextMenuDialogBridge> context_menu_dialog_;
  std::unique_ptr<InspectorReplayBridge> inspector_replay_;
  std::unique_ptr<WindowInputBridge> window_input_;
  std::unique_ptr<SiteInfoBridge> site_info_;
  std::unique_ptr<PageStatusBridge> page_status_;

  base::WeakPtrFactory<SquishyShellHost> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_HOST_H_
