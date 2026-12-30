// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <optional>
#include <utility>

#include "base/auto_reset.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "build/build_config.h"
#include "chrome/browser/devtools/devtools_window.h"
#include "chrome/browser/executor/agent_tabs/agent_tab.h"
#include "chrome/browser/executor/context_partition.h"
#include "chrome/browser/printing/print_view_manager_common.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/resource_coordinator/tab_lifecycle_unit_external.h"
#include "chrome/browser/sessions/session_service.h"
#include "chrome/browser/sessions/session_service_factory.h"
#include "chrome/browser/tab_list/tab_removed_reason.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/browser_window/public/create_browser_window.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_model.h"
#include "chrome/browser/ui/tabs/tab_muted_utils.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/squishy_shell/page_status_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/shell_host_view.h"
#include "chrome/browser/ui/views/squishy_shell/site_info_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/common/pref_names.h"
#include "components/favicon/content/content_favicon_driver.h"
#include "components/find_in_page/find_types.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "components/sessions/content/session_tab_helper.h"
#include "components/tabs/public/tab_interface.h"
#include "components/url_formatter/url_fixer.h"
#include "components/viz/common/frame_sinks/copy_output_result.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/reload_type.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "third_party/blink/public/common/page/page_zoom.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/base/base_window.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "ui/gfx/image/image.h"
#include "ui/gfx/image/image_skia.h"
#include "url/url_constants.h"

#if BUILDFLAG(IS_MAC)
#include "chrome/browser/ui/views/squishy_shell/shell_mac.h"
#endif

namespace squishy_shell {

namespace {

BrowserWindowInterface* FindWindow(int window_id) {
  for (BrowserWindowInterface* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetSessionID().id() == window_id) {
      return browser;
    }
  }
  return nullptr;
}

// A typed address, as the omnibox would take it.
GURL FixUrl(const std::string& input) {
  if (input.empty()) {
    return GURL("chrome://newtab/");
  }
  GURL url(input);
  if (url.is_valid() && !url.scheme().empty()) {
    return url;
  }
  return url_formatter::FixupURL(input, std::string());
}

// The protocol's contextId: a context partition's id, or "default".
base::expected<std::optional<std::string>, std::string> ParseContextId(
    const base::DictValue& params) {
  const std::string* context_id = params.FindString("contextId");
  if (!context_id || *context_id == kDefaultContextId) {
    return std::optional<std::string>();
  }
  if (!executor::IsValidContextId(*context_id)) {
    return base::unexpected(
        std::string("contextId must be \"default\" or a lowercase UUID v4"));
  }
  return std::optional<std::string>(*context_id);
}

}  // namespace

class TabsBridge::LoadObserver : public content::WebContentsObserver {
 public:
  LoadObserver(TabsBridge& bridge, content::WebContents* contents)
      : content::WebContentsObserver(contents), bridge_(bridge) {}

  // content::WebContentsObserver:
  void DidStartLoading() override { bridge_->NoteTabUpdated(web_contents()); }
  void DidStopLoading() override { bridge_->NoteTabUpdated(web_contents()); }
  void LoadProgressChanged(double progress) override {
    bridge_->NoteTabUpdated(web_contents());
  }
  // The visible URL turns real when a typed URL starts (its pending entry)
  // and when a page-initiated one commits, and back to blank when one fails
  // or goes back: the active pane shows or hides in that task.
  void DidStartNavigation(content::NavigationHandle* handle) override {
    OnNavigation(handle);
  }
  void DidRedirectNavigation(content::NavigationHandle* handle) override {
    OnNavigation(handle);
  }
  void DidFinishNavigation(content::NavigationHandle* handle) override {
    OnNavigation(handle);
  }
  void DidToggleFullscreenModeForTab(bool entered_fullscreen,
                                     bool will_cause_resize) override {
#if BUILDFLAG(IS_MAC)
    // Chromium drops tab ownership before AppKit starts its exit animation.
    // Only a native window exit needs to wait for the completion notification.
    if (!entered_fullscreen &&
        mac::ShouldDeferTabRestore(bridge_->host_->browser_view()->GetWidget(),
                                   will_cause_resize)) {
      return;
    }
#endif
    // Expand the owning pane before the window starts moving. The controller
    // distinguishes real tab fullscreen from capture within the pane.
    bridge_->host_->OnFullscreenStateChanged();
  }

  void WebContentsDestroyed() override {
    // Erases this.
    bridge_->load_observers_.erase(web_contents());
  }

 private:
  void OnNavigation(content::NavigationHandle* handle) {
    if (!handle->IsInPrimaryMainFrame() || handle->IsSameDocument()) {
      return;
    }
    tabs::TabInterface* tab =
        tabs::TabInterface::MaybeGetFromContents(web_contents());
    if (tab &&
        tab == bridge_->host_->browser()->GetTabStripModel()->GetActiveTab()) {
      bridge_->host_->OnActiveTabNavigated();
    }
  }

  const raw_ref<TabsBridge> bridge_;
};

TabsBridge::TabsBridge(SquishyShellHost& host) : host_(host) {
  host_->browser()->GetTabStripModel()->AddObserver(this);
  ObserveZoom();
  ObserveLoads();
  // The subscription ends with this.
  agent_tabs_ = executor::AgentTab::AddChangedCallback(base::BindRepeating(
      &TabsBridge::OnAgentTabChanged, base::Unretained(this)));
}

// TabStripModelObserver unregisters itself (the Browser may be mid-teardown).
TabsBridge::~TabsBridge() = default;

// static
std::string TabsBridge::IdOf(const tabs::TabInterface* tab) {
  return base::NumberToString(
      const_cast<tabs::TabInterface*>(tab)->GetHandle().raw_value());
}

// static
base::expected<tabs::TabInterface*, std::string> TabsBridge::FindTab(
    const base::DictValue& params,
    std::string_view key) {
  const std::string* id = params.FindString(key);
  int raw = 0;
  if (!id || !base::StringToInt(*id, &raw)) {
    return base::unexpected(std::string(key) + " must be a tab id string");
  }
  tabs::TabInterface* tab = tabs::TabHandle(raw).Get();
  if (!tab || !tab->GetContents() || !tab->GetBrowserWindowInterface()) {
    return base::unexpected("No tab " + *id);
  }
  return tab;
}

base::expected<tabs::TabInterface*, std::string> TabsBridge::FindTabOrActive(
    const base::DictValue& params) {
  if (params.Find("tabId")) {
    return FindTab(params);
  }
  tabs::TabInterface* active =
      host_->browser()->GetTabStripModel()->GetActiveTab();
  if (!active || !active->GetContents()) {
    return base::unexpected(std::string("The window has no active tab"));
  }
  return active;
}

std::string TabsBridge::FaviconDataUrl(content::WebContents* contents) {
  auto* driver = favicon::ContentFaviconDriver::FromWebContents(contents);
  if (!driver || !driver->FaviconIsValid()) {
    return std::string();
  }
  gfx::Image image = driver->GetFavicon();
  if (image.IsEmpty()) {
    return std::string();
  }
  tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(contents);
  const int32_t key = tab ? tab->GetHandle().raw_value() : 0;
  const gfx::ImageSkia skia = image.AsImageSkia();
  const void* identity = skia.GetBackingObject();
  auto it = favicons_.find(key);
  if (it != favicons_.end() && it->second.first == identity) {
    return it->second.second;
  }
  std::string url = PngDataUrl(image);
  favicons_[key] = {identity, url};
  return url;
}

base::DictValue TabsBridge::Snapshot(tabs::TabInterface* tab) {
  content::WebContents* contents = tab->GetContents();
  BrowserWindowInterface* browser = tab->GetBrowserWindowInterface();
  TabStripModel* model = browser ? browser->GetTabStripModel() : nullptr;
  const int index = model ? model->GetIndexOfTab(tab) : TabStripModel::kNoTab;
  content::NavigationController& controller = contents->GetController();

  base::DictValue snapshot;
  snapshot.Set("id", IdOf(tab));
  // The tab's place in its window's strip (TabsChanged lists tabs in order;
  // tabs.move takes the same index).
  if (index != TabStripModel::kNoTab) {
    snapshot.Set("index", index);
  }
  snapshot.Set("windowId",
               browser ? base::NumberToString(browser->GetSessionID().id())
                       : std::string());
  snapshot.Set("contextId",
               executor::GetContextIdForWebContents(contents).value_or(
                   kDefaultContextId));
  snapshot.Set("url", contents->GetVisibleURL().spec());
  snapshot.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
  std::string favicon = FaviconDataUrl(contents);
  if (!favicon.empty()) {
    snapshot.Set("favicon", std::move(favicon));
  }
  // As the stock tab strip's throbber: IsLoading() stays true while any
  // subframe or background fetch of a single-page app loads.
  const bool loading = contents->ShouldShowLoadingUI();
  snapshot.Set("loading", loading);
  snapshot.Set("loadProgress", loading ? contents->GetLoadProgress() : 1.0);
  snapshot.Set("audible", contents->IsCurrentlyAudible());
  snapshot.Set("muted", contents->IsAudioMuted());
  snapshot.Set("pinned", model && index != TabStripModel::kNoTab &&
                             model->IsTabPinned(index));
  snapshot.Set("discarded", contents->WasDiscarded());
  snapshot.Set("crashed", contents->IsCrashed());
  snapshot.Set("active", model && index != TabStripModel::kNoTab &&
                             model->active_index() == index);
  snapshot.Set("canGoBack", controller.CanGoBack());
  snapshot.Set("canGoForward", controller.CanGoForward());
  auto* zoom = zoom::ZoomController::FromWebContents(contents);
  snapshot.Set("zoomFactor",
               zoom ? blink::ZoomLevelToZoomFactor(zoom->GetZoomLevel()) : 1.0);
  snapshot.Set("sslState", SiteInfoBridge::SecurityState(contents));
  if (model && index != TabStripModel::kNoTab) {
    if (tabs::TabInterface* opener = model->GetOpenerOfTabAt(index)) {
      snapshot.Set("openerTabId", IdOf(opener));
    }
  }
  // Chromium counts a tab's creation as its first use. For an agent's tab in
  // the background that would make it the one the person used last.
  snapshot.Set("lastActiveAt",
               executor::AgentTab::IsUnseen(contents)
                   ? 0.0
                   : JsTime(contents->GetLastActiveTime()));
  switch (executor::AgentTab::KindOf(contents)) {
    case executor::AgentTab::Kind::kNone:
      break;
    case executor::AgentTab::Kind::kOpened:
      snapshot.Set("agent", "opened");
      break;
    case executor::AgentTab::Kind::kBorrowed:
      snapshot.Set("agent", "borrowed");
      break;
  }
  PageStatusBridge::AddToSnapshot(contents, snapshot);
  return snapshot;
}

base::ListValue TabsBridge::SnapshotAll() {
  base::ListValue list;
  TabStripModel* model = host_->browser()->GetTabStripModel();
  for (int i = 0; i < model->count(); ++i) {
    list.Append(Snapshot(model->GetTabAtIndex(i)));
  }
  return list;
}

base::DictValue TabsBridge::TabsChangedFields() {
  // JSON numbers are doubles: exact up to 2^53 revisions.
  return base::DictValue()
      .Set("tabs", SnapshotAll())
      .Set("revision", static_cast<double>(revision_));
}

void TabsBridge::RegisterMethods(MethodTable& methods) {
  const std::pair<const char*, Handler> handlers[] = {
      {"tabs.list", &TabsBridge::List},
      {"tabs.create", &TabsBridge::Create},
      {"tabs.close", &TabsBridge::Close},
      {"tabs.focus", &TabsBridge::Focus},
      {"tabs.duplicate", &TabsBridge::Duplicate},
      {"tabs.navigate", &TabsBridge::NavigateTab},
      {"tabs.navAction", &TabsBridge::NavAction},
      {"tabs.reload", &TabsBridge::Reload},
      {"tabs.stop", &TabsBridge::Stop},
      {"tabs.goToHistoryIndex", &TabsBridge::GoToHistoryIndex},
      {"tabs.getHistoryEntries", &TabsBridge::GetHistoryEntries},
      {"tabs.setMuted", &TabsBridge::SetMuted},
      {"tabs.setPinned", &TabsBridge::SetPinned},
      {"tabs.move", &TabsBridge::Move},
      {"tabs.setZoom", &TabsBridge::SetZoom},
      {"tabs.discard", &TabsBridge::Discard},
      {"tabs.wake", &TabsBridge::Wake},
      {"tabs.findInPage", &TabsBridge::FindInPage},
      {"tabs.stopFindInPage", &TabsBridge::StopFindInPage},
      {"tabs.captureThumbnail", &TabsBridge::CaptureThumbnail},
      {"tabs.moveToContext", &TabsBridge::MoveToContext},
      {"tabs.detach", &TabsBridge::Detach},
      {"tabs.attach", &TabsBridge::Attach},
      {"tabs.openDevTools", &TabsBridge::OpenDevTools},
      {"tabs.print", &TabsBridge::Print},
      {"tabs.savePage", &TabsBridge::SavePage},
  };
  for (const auto& [name, handler] : handlers) {
    methods.Add(name, base::BindRepeating(handler, weak_factory_.GetWeakPtr()));
  }
}

// Events --------------------------------------------------------------------

void TabsBridge::ScheduleFlush() {
  if (flush_scheduled_) {
    return;
  }
  flush_scheduled_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(&TabsBridge::Flush, weak_factory_.GetWeakPtr()));
}

void TabsBridge::Flush() {
  flush_scheduled_ = false;
  if (tabs_changed_) {
    tabs_changed_ = false;
    updated_tabs_.clear();
    ObserveZoom();
    host_->Emit("TabsChanged", TabsChangedFields());
    return;
  }
  std::set<int32_t> updated;
  updated.swap(updated_tabs_);
  for (int32_t id : updated) {
    tabs::TabInterface* tab = tabs::TabHandle(id).Get();
    if (tab && tab->GetContents()) {
      host_->Emit("TabUpdated",
                  base::DictValue()
                      .Set("tab", Snapshot(tab))
                      .Set("revision", static_cast<double>(revision_)));
    }
  }
}

void TabsBridge::FlushNow() {
  // The posted flush, if any, finds nothing left to send.
  if (tabs_changed_ || !updated_tabs_.empty()) {
    Flush();
  }
}

void TabsBridge::NoteTabsChanged() {
  ++revision_;
  tabs_changed_ = true;
  ScheduleFlush();
}

void TabsBridge::FlushAndRespond(RpcCallback callback,
                                 RpcResult result,
                                 BrowserWindowInterface* other) {
  FlushNow();
  if (other && other != host_->browser()) {
    if (SquishyShellHost* host = SquishyShellHost::FromBrowser(other)) {
      host->tabs().FlushNow();
    }
  }
  std::move(callback).Run(std::move(result));
}

void TabsBridge::NoteTabUpdated(content::WebContents* contents) {
  if (tabs::TabInterface* tab =
          tabs::TabInterface::MaybeGetFromContents(contents)) {
    updated_tabs_.insert(tab->GetHandle().raw_value());
    ScheduleFlush();
  }
}

void TabsBridge::ObserveZoom() {
  TabStripModel* model = host_->browser()->GetTabStripModel();
  for (int i = 0; i < model->count(); ++i) {
    auto* zoom = zoom::ZoomController::FromWebContents(
        model->GetTabAtIndex(i)->GetContents());
    if (zoom && !zoom_observations_.IsObservingSource(zoom)) {
      zoom_observations_.AddObservation(zoom);
    }
  }
}

void TabsBridge::ObserveLoads() {
  TabStripModel* model = host_->browser()->GetTabStripModel();
  std::set<content::WebContents*> in_strip;
  for (int i = 0; i < model->count(); ++i) {
    content::WebContents* contents = model->GetTabAtIndex(i)->GetContents();
    in_strip.insert(contents);
    if (!load_observers_.contains(contents)) {
      load_observers_[contents] =
          std::make_unique<LoadObserver>(*this, contents);
    }
  }
  std::erase_if(load_observers_, [&](const auto& entry) {
    return !in_strip.contains(entry.first);
  });
}

void TabsBridge::OnAgentTabChanged(content::WebContents* contents) {
  tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(contents);
  if (!tab || tab->GetBrowserWindowInterface() != host_->browser()) {
    return;
  }
  NoteTabUpdated(contents);
  // After a restart it is still the agent's (agent-tabs.patch).
  if (executor::AgentTab::KindOf(contents) !=
      executor::AgentTab::Kind::kOpened) {
    return;
  }
  if (SessionService* sessions =
          SessionServiceFactory::GetForProfileIfExisting(host_->profile())) {
    sessions->AddTabExtraData(
        sessions::SessionTabHelper::IdForWindowContainingTab(contents),
        sessions::SessionTabHelper::IdForTab(contents),
        executor::AgentTab::kSessionKey, "1");
  }
}

void TabsBridge::OnTabStripModelChanged(
    TabStripModel* tab_strip_model,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  // Inserted, removed and replaced (discarded) contents.
  ObserveLoads();
  if (change.type() == TabStripModelChange::kReplaced) {
    executor::AgentTab::Transfer(change.GetReplace()->old_contents,
                                 change.GetReplace()->new_contents);
  }
  if (change.type() == TabStripModelChange::kRemoved) {
    for (const TabStripModelChange::RemovedTab& removed :
         change.GetRemove()->contents) {
      if (removed.contents) {
        auto* zoom = zoom::ZoomController::FromWebContents(removed.contents);
        if (zoom && zoom_observations_.IsObservingSource(zoom)) {
          zoom_observations_.RemoveObservation(zoom);
        }
      }
      if (removed.tab) {
        // Its pane lets go now, before the WebContents goes or moves.
        if (ShellHostView* view = host_->host_view()) {
          view->RemovePane(removed.tab);
        }
        favicons_.erase(removed.tab->GetHandle().raw_value());
        if (removed.remove_reason == TabRemovedReason::kDeleted ||
            removed.remove_reason ==
                TabRemovedReason::kDeletedAndExpandSidePanel) {
          host_->Emit("TabClosed",
                      base::DictValue().Set("tabId", IdOf(removed.tab)));
        }
      }
    }
  }
  if (selection.active_tab_changed()) {
    // The focus target may follow, and the bubble anchor does.
    bool opened = false;
    if (change.type() == TabStripModelChange::kInserted && selection.new_tab) {
      for (const TabStripModelChange::ContentsWithIndex& inserted :
           change.GetInsert()->contents) {
        opened |= inserted.tab == selection.new_tab;
      }
    }
    host_->OnActiveTabChanged(opened);
  } else if (change.type() == TabStripModelChange::kReplaced) {
    // A tab's WebContents was swapped (discarded and back): the active pane
    // shows the new one.
    host_->OnActiveTabNavigated();
  }
  NoteTabsChanged();
}

void TabsBridge::OnTabChangedAt(tabs::TabInterface* tab,
                                TabChangeType change_type) {
  if (tab && tab->GetContents()) {
    NoteTabUpdated(tab->GetContents());
  }
}

void TabsBridge::OnTabPinnedStateChanged(tabs::TabInterface* tab, int index) {
  NoteTabsChanged();
}

void TabsBridge::OnFindResultAvailable(content::WebContents* web_contents) {
  auto* helper = find_in_page::FindTabHelper::FromWebContents(web_contents);
  tabs::TabInterface* tab =
      tabs::TabInterface::MaybeGetFromContents(web_contents);
  if (!helper || !tab) {
    return;
  }
  const find_in_page::FindNotificationDetails& result = helper->find_result();
  host_->Emit("FindResult",
              base::DictValue()
                  .Set("tabId", IdOf(tab))
                  .Set("activeMatchOrdinal", result.active_match_ordinal())
                  .Set("numberOfMatches", result.number_of_matches())
                  .Set("finalUpdate", result.final_update()));
}

void TabsBridge::OnFindTabHelperDestroyed(find_in_page::FindTabHelper* helper) {
  if (find_observations_.IsObservingSource(helper)) {
    find_observations_.RemoveObservation(helper);
  }
}

void TabsBridge::OnZoomControllerDestroyed(zoom::ZoomController* controller) {
  if (zoom_observations_.IsObservingSource(controller)) {
    zoom_observations_.RemoveObservation(controller);
  }
}

void TabsBridge::OnZoomChanged(
    const zoom::ZoomController::ZoomChangedEventData& data) {
  if (data.web_contents) {
    NoteTabUpdated(data.web_contents);
  }
}

// Methods -------------------------------------------------------------------

void TabsBridge::List(const base::DictValue& params, RpcCallback callback) {
  if (!params.FindBool("allWindows").value_or(false)) {
    std::move(callback).Run(Ok(SnapshotAll()));
    return;
  }
  base::ListValue list;
  for (BrowserWindowInterface* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != host_->profile()) {
      continue;
    }
    TabStripModel* model = browser->GetTabStripModel();
    for (int i = 0; model && i < model->count(); ++i) {
      list.Append(Snapshot(model->GetTabAtIndex(i)));
    }
  }
  std::move(callback).Run(Ok(std::move(list)));
}

void TabsBridge::Create(const base::DictValue& params, RpcCallback callback) {
  ASSIGN_OR_RETURN(std::optional<std::string> context_id,
                   ParseContextId(params), [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  const GURL url = FixUrl(OptString(params, "url").value_or(std::string()));
  if (url.SchemeIs(url::kJavaScriptScheme)) {
    std::move(callback).Run(Error(kJavaScriptUrlError));
    return;
  }
  if (!url.is_valid()) {
    std::move(callback).Run(Error("Invalid url"));
    return;
  }
  if (context_id) {
    if (!executor::InheritsContextForUrl(url)) {
      std::move(callback).Run(
          Error("A contextId tab must load a web URL, not " + url.spec()));
      return;
    }
    if (!host_->profile()->IsRegularProfile()) {
      std::move(callback).Run(Error("Contexts exist only in regular profiles"));
      return;
    }
  }
  const bool active = params.FindBool("active").value_or(true);
  // Where the keyboard focus goes: focusTarget, else (the older form) an
  // active tab takes it unless {focus: false}, which keeps typing in Layer 0
  // (Cmd+T's omnibox), and a background tab leaves it alone.
  using FocusTargetKind = SquishyShellHost::FocusTargetKind;
  std::optional<FocusTargetKind> focus_target;
  if (const base::Value* value = params.Find("focusTarget")) {
    const std::string* name = value->GetIfString();
    if (name && *name == "base") {
      focus_target = FocusTargetKind::kBase;
    } else if (name && *name == "overlay") {
      focus_target = FocusTargetKind::kOverlay;
    } else if (name && *name == "tab") {
      if (!active) {
        std::move(callback).Run(
            Error("focusTarget \"tab\" needs an active tab (active: true)"));
        return;
      }
      focus_target = FocusTargetKind::kTab;
    } else if (!name || *name != "none") {
      std::move(callback).Run(
          Error("focusTarget must be base, overlay, tab or none"));
      return;
    }
  } else if (active) {
    focus_target = params.FindBool("focus").value_or(true)
                       ? FocusTargetKind::kTab
                       : FocusTargetKind::kBase;
  }
  NavigateParams nav(host_->browser(), url, ui::PAGE_TRANSITION_TYPED);
  nav.disposition = active ? WindowOpenDisposition::NEW_FOREGROUND_TAB
                           : WindowOpenDisposition::NEW_BACKGROUND_TAB;
  nav.window_action = NavigateParams::WindowAction::kNoAction;
  nav.executor_context_id = context_id;
  if (params.FindBool("pinned").value_or(false)) {
    nav.tabstrip_add_types |= AddTabTypes::ADD_PINNED;
  }
  {
    // The new tab's activation is this call's: the focus target is the one
    // declared below, never the previously focused pane's.
    base::AutoReset<bool> own = host_->OwnTabActivation();
    ::Navigate(&nav);
  }
  tabs::TabInterface* tab = nav.navigated_or_inserted_contents
                                ? tabs::TabInterface::MaybeGetFromContents(
                                      nav.navigated_or_inserted_contents)
                                : nullptr;
  if (!tab) {
    std::move(callback).Run(Error("The tab could not be created"));
    return;
  }
  if (focus_target) {
    host_->DeclareFocusTarget(*focus_target, tab);
  }
  FlushAndRespond(std::move(callback), Ok(Snapshot(tab)));
}

#define FIND_TAB_OR_RETURN(tab)                                        \
  ASSIGN_OR_RETURN(tabs::TabInterface* tab, FindTab(params),           \
                   [&](std::string error) {                            \
                     std::move(callback).Run(Error(std::move(error))); \
                   })

void TabsBridge::Close(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  BrowserWindowInterface* browser = tab->GetBrowserWindowInterface();
  TabStripModel* model = browser->GetTabStripModel();
  // nextTabId: the tab that is active once `tab` closed, in one change of
  // the strip (and one TabsChanged), instead of Chromium's pick followed by
  // the shell's tabs.focus.
  tabs::TabInterface* next = nullptr;
  if (params.Find("nextTabId")) {
    ASSIGN_OR_RETURN(next, FindTab(params, "nextTabId"),
                     [&](std::string error) {
                       std::move(callback).Run(Error(std::move(error)));
                     });
    if (next == tab || next->GetBrowserWindowInterface() != browser) {
      std::move(callback).Run(
          Error("nextTabId must be another tab of the closing tab's window"));
      return;
    }
  }
  const bool was_active = model->GetActiveTab() == tab;
  // A page with beforeunload or unload handlers may stay (the person can
  // cancel its dialog), so its successor is not activated ahead of time.
  if (next && !tab->GetContents()->NeedToFireBeforeUnloadOrUnloadEvents()) {
    model->ActivateTabAt(model->GetIndexOfTab(next));
  }
  model->CloseWebContentsAt(model->GetIndexOfTab(tab),
                            TabCloseTypes::CLOSE_USER_GESTURE |
                                TabCloseTypes::CLOSE_CREATE_HISTORICAL_TAB);
  // Closing the active tab (including a New Tab whose focus was on Layer 0's
  // omnibox) hands focus to the successor tab once its pane is visible.
  if (was_active) {
    if (tabs::TabInterface* active = model->GetActiveTab();
        active && active != tab) {
      if (SquishyShellHost* owner = SquishyShellHost::FromBrowser(browser)) {
        owner->DeclareFocusTarget(SquishyShellHost::FocusTargetKind::kTab,
                                  active);
      }
    }
  }
  FlushAndRespond(std::move(callback), Ok(), browser);
}

void TabsBridge::Focus(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  BrowserWindowInterface* browser = tab->GetBrowserWindowInterface();
  TabStripModel* model = browser->GetTabStripModel();
  // {focus: false}: the tab becomes active; the keyboard focus stays.
  const bool focus = params.FindBool("focus").value_or(true);
  SquishyShellHost* owner = SquishyShellHost::FromBrowser(browser);
  {
    std::optional<base::AutoReset<bool>> own;
    if (owner) {
      own.emplace(owner->OwnTabActivation());
    }
    model->ActivateTabAt(model->GetIndexOfTab(tab));
  }
  if (browser != host_->browser()) {
    browser->GetWindow()->Activate();
  }
  if (owner && focus) {
    owner->DeclareFocusTarget(SquishyShellHost::FocusTargetKind::kTab, tab);
  }
  FlushAndRespond(std::move(callback), Ok(), browser);
}

void TabsBridge::Duplicate(const base::DictValue& params,
                           RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  BrowserWindowInterface* browser = tab->GetBrowserWindowInterface();
  content::WebContents* duplicate = chrome::DuplicateTabAt(
      browser, browser->GetTabStripModel()->GetIndexOfTab(tab));
  tabs::TabInterface* copy =
      duplicate ? tabs::TabInterface::MaybeGetFromContents(duplicate) : nullptr;
  if (!copy) {
    std::move(callback).Run(Error("The tab could not be duplicated"));
    return;
  }
  // The copy's TabSnapshot, with its id as tabId too.
  base::DictValue result = Snapshot(copy);
  result.Set("tabId", IdOf(copy));
  FlushAndRespond(std::move(callback), Ok(std::move(result)), browser);
}

void TabsBridge::NavigateTab(const base::DictValue& params,
                             RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  ASSIGN_OR_RETURN(std::string input, ReqString(params, "url"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  const GURL url = FixUrl(input);
  if (url.SchemeIs(url::kJavaScriptScheme)) {
    std::move(callback).Run(Error(kJavaScriptUrlError));
    return;
  }
  if (!url.is_valid()) {
    std::move(callback).Run(Error("Invalid url"));
    return;
  }
  content::NavigationController::LoadURLParams load(url);
  load.transition_type = ui::PageTransitionFromInt(
      ui::PAGE_TRANSITION_TYPED | ui::PAGE_TRANSITION_FROM_ADDRESS_BAR);
  tab->GetContents()->GetController().LoadURLWithParams(load);
  std::move(callback).Run(Ok());
}

void TabsBridge::NavAction(const base::DictValue& params,
                           RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  const std::string action = OptString(params, "action").value_or("");
  content::WebContents* contents = tab->GetContents();
  content::NavigationController& controller = contents->GetController();
  if (action == "back") {
    if (controller.CanGoBack()) {
      controller.GoBack();
    }
  } else if (action == "forward") {
    if (controller.CanGoForward()) {
      controller.GoForward();
    }
  } else if (action == "reload") {
    controller.Reload(content::ReloadType::NORMAL, /*check_for_repost=*/true);
  } else if (action == "reloadBypassCache") {
    controller.Reload(content::ReloadType::BYPASSING_CACHE,
                      /*check_for_repost=*/true);
  } else if (action == "stop") {
    contents->Stop();
  } else {
    std::move(callback).Run(
        Error("action must be back, forward, reload, reloadBypassCache or "
              "stop"));
    return;
  }
  std::move(callback).Run(Ok());
}

void TabsBridge::Reload(const base::DictValue& params, RpcCallback callback) {
  ASSIGN_OR_RETURN(tabs::TabInterface * tab, FindTabOrActive(params),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  tab->GetContents()->GetController().Reload(
      params.FindBool("bypassCache").value_or(false)
          ? content::ReloadType::BYPASSING_CACHE
          : content::ReloadType::NORMAL,
      /*check_for_repost=*/true);
  std::move(callback).Run(Ok());
}

void TabsBridge::Stop(const base::DictValue& params, RpcCallback callback) {
  ASSIGN_OR_RETURN(tabs::TabInterface * tab, FindTabOrActive(params),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  tab->GetContents()->Stop();
  std::move(callback).Run(Ok());
}

void TabsBridge::GoToHistoryIndex(const base::DictValue& params,
                                  RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  std::optional<int> index = params.FindInt("index");
  content::NavigationController& controller =
      tab->GetContents()->GetController();
  if (!index || *index < 0 || *index >= controller.GetEntryCount()) {
    std::move(callback).Run(Error("index is out of range"));
    return;
  }
  controller.GoToIndex(*index);
  std::move(callback).Run(Ok());
}

void TabsBridge::GetHistoryEntries(const base::DictValue& params,
                                   RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  content::NavigationController& controller =
      tab->GetContents()->GetController();
  base::ListValue entries;
  for (int i = 0; i < controller.GetEntryCount(); ++i) {
    content::NavigationEntry* entry = controller.GetEntryAtIndex(i);
    entries.Append(base::DictValue()
                       .Set("index", i)
                       .Set("url", entry->GetVirtualURL().spec())
                       .Set("title", base::UTF16ToUTF8(entry->GetTitle())));
  }
  std::move(callback).Run(
      Ok(base::DictValue()
             .Set("currentIndex", controller.GetCurrentEntryIndex())
             .Set("entries", std::move(entries))));
}

void TabsBridge::SetMuted(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  ASSIGN_OR_RETURN(bool muted, ReqBool(params, "muted"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  SetTabAudioMuted(tab->GetContents(), muted, TabMutedReason::kAudioIndicator,
                   std::string());
  NoteTabUpdated(tab->GetContents());
  std::move(callback).Run(Ok());
}

void TabsBridge::SetPinned(const base::DictValue& params,
                           RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  ASSIGN_OR_RETURN(bool pinned, ReqBool(params, "pinned"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  TabStripModel* model = tab->GetBrowserWindowInterface()->GetTabStripModel();
  model->SetTabPinned(model->GetIndexOfTab(tab), pinned);
  FlushAndRespond(std::move(callback), Ok(), tab->GetBrowserWindowInterface());
}

void TabsBridge::Move(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  TabStripModel* model = tab->GetBrowserWindowInterface()->GetTabStripModel();
  const std::optional<double> to = params.FindDouble("index");
  if (!to || !std::isfinite(*to)) {
    std::move(callback).Run(Error("index must be a number"));
    return;
  }
  // An index past either end means that end (a drop before the first or
  // after the last tab). Pinned tabs stay before unpinned ones: the model
  // clamps the move to its side of that boundary, so the answer is where the
  // tab really went.
  const int target = static_cast<int>(
      std::clamp(*to, 0.0, static_cast<double>(model->count() - 1)));
  const int index = model->MoveWebContentsAt(model->GetIndexOfTab(tab), target,
                                             /*select_after_move=*/false);
  FlushAndRespond(std::move(callback),
                  Ok(base::DictValue().Set("index", index)),
                  tab->GetBrowserWindowInterface());
}

void TabsBridge::SetZoom(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  ASSIGN_OR_RETURN(double factor, ReqNumber(params, "zoomFactor"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  auto* zoom = zoom::ZoomController::FromWebContents(tab->GetContents());
  if (!zoom || factor <= 0) {
    std::move(callback).Run(Error("This tab cannot zoom to that factor"));
    return;
  }
  zoom->SetZoomLevel(blink::ZoomFactorToZoomLevel(factor));
  NoteTabUpdated(tab->GetContents());
  std::move(callback).Run(Ok());
}

void TabsBridge::Discard(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  auto* lifecycle =
      resource_coordinator::TabLifecycleUnitExternal::FromWebContents(
          tab->GetContents());
  if (!lifecycle ||
      !lifecycle->DiscardTab(::mojom::LifecycleUnitDiscardReason::EXTERNAL)) {
    std::move(callback).Run(
        Error("The tab cannot be discarded now (active, audible or "
              "already discarded)"));
    return;
  }
  std::move(callback).Run(Ok());
}

void TabsBridge::Wake(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  content::NavigationController& controller =
      tab->GetContents()->GetController();
  if (tab->GetContents()->WasDiscarded()) {
    controller.SetNeedsReload();
  }
  controller.LoadIfNecessary();
  NoteTabUpdated(tab->GetContents());
  std::move(callback).Run(Ok());
}

void TabsBridge::FindInPage(const base::DictValue& params,
                            RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  ASSIGN_OR_RETURN(std::string query, ReqString(params, "query"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  auto* helper =
      find_in_page::FindTabHelper::FromWebContents(tab->GetContents());
  if (!helper) {
    std::move(callback).Run(Error("Find is not available in this tab"));
    return;
  }
  if (!find_observations_.IsObservingSource(helper)) {
    find_observations_.AddObservation(helper);
  }
  helper->StartFinding(base::UTF8ToUTF16(query),
                       params.FindBool("forward").value_or(true),
                       params.FindBool("matchCase").value_or(false),
                       params.FindBool("findNext").value_or(false));
  std::move(callback).Run(Ok());
}

void TabsBridge::StopFindInPage(const base::DictValue& params,
                                RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  auto* helper =
      find_in_page::FindTabHelper::FromWebContents(tab->GetContents());
  if (!helper) {
    std::move(callback).Run(Error("Find is not available in this tab"));
    return;
  }
  const std::string action = OptString(params, "action").value_or("clear");
  find_in_page::SelectionAction selection =
      find_in_page::SelectionAction::kClear;
  if (action == "keep") {
    selection = find_in_page::SelectionAction::kKeep;
  } else if (action == "activate") {
    selection = find_in_page::SelectionAction::kActivate;
  } else if (action != "clear") {
    std::move(callback).Run(Error("action must be clear, keep or activate"));
    return;
  }
  helper->StopFinding(selection);
  std::move(callback).Run(Ok());
}

namespace {

// Copies the tab's last frame, retrying while a background tab warms up its
// first frame under the capture lock.
void CopyThumbnail(base::WeakPtr<content::WebContents> contents,
                   int max_width,
                   int attempts_left,
                   base::ScopedClosureRunner capture_lock,
                   RpcCallback callback) {
  content::RenderWidgetHostView* view =
      contents ? contents->GetRenderWidgetHostView() : nullptr;
  if (!view) {
    std::move(callback).Run(Error("The tab has no rendered frame"));
    return;
  }
  const gfx::Size size = view->GetViewBounds().size();
  gfx::Size output = size;
  if (max_width > 0 && size.width() > max_width) {
    output = gfx::Size(max_width, std::max(1, size.height() * max_width /
                                                  std::max(1, size.width())));
  }
  view->CopyFromSurface(
      gfx::Rect(), output, base::Seconds(2),
      base::BindOnce(
          [](base::WeakPtr<content::WebContents> contents, int max_width,
             int attempts_left, base::ScopedClosureRunner capture_lock,
             RpcCallback callback,
             const content::CopyFromSurfaceResult& result) {
            if (result.has_value() && !result->bitmap.drawsNothing()) {
              const SkBitmap& bitmap = result->bitmap;
              std::move(callback).Run(
                  Ok(base::DictValue()
                         .Set("dataUrl", JpegDataUrl(bitmap, 85))
                         .Set("width", bitmap.width())
                         .Set("height", bitmap.height())));
              return;
            }
            if (attempts_left <= 0 || !contents) {
              std::move(callback).Run(Error("The tab has no rendered frame"));
              return;
            }
            base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
                FROM_HERE,
                base::BindOnce(&CopyThumbnail, contents, max_width,
                               attempts_left - 1, std::move(capture_lock),
                               std::move(callback)),
                base::Milliseconds(150));
          },
          contents, max_width, attempts_left, std::move(capture_lock),
          std::move(callback)));
}

}  // namespace

void TabsBridge::CaptureThumbnail(const base::DictValue& params,
                                  RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  content::WebContents* contents = tab->GetContents();
  const int max_width =
      static_cast<int>(params.FindDouble("maxWidth").value_or(0));
  // Background tabs render while captured, without being shown.
  base::ScopedClosureRunner capture_lock = contents->IncrementCapturerCount(
      gfx::Size(), /*stay_hidden=*/true, /*stay_awake=*/true,
      /*is_activity=*/false);
  CopyThumbnail(contents->GetWeakPtr(), max_width, /*attempts_left=*/8,
                std::move(capture_lock), std::move(callback));
}

void TabsBridge::MoveToContext(const base::DictValue& params,
                               RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  ASSIGN_OR_RETURN(std::optional<std::string> context_id,
                   ParseContextId(params), [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  if (!params.FindString("contextId")) {
    std::move(callback).Run(Error("contextId must be a string"));
    return;
  }
  content::WebContents* contents = tab->GetContents();
  if (executor::GetContextIdForWebContents(contents) == context_id) {
    std::move(callback).Run(Ok(Snapshot(tab)));
    return;
  }
  const GURL url = contents->GetLastCommittedURL().is_valid()
                       ? contents->GetLastCommittedURL()
                       : contents->GetVisibleURL();
  if (context_id && !executor::InheritsContextForUrl(url)) {
    std::move(callback).Run(
        Error("Only web pages can move into a context, not " + url.spec()));
    return;
  }
  // A partition is fixed for a WebContents' life: the page reloads in a new
  // tab of the context, in the old one's place, and the old one closes.
  BrowserWindowInterface* browser = tab->GetBrowserWindowInterface();
  TabStripModel* model = browser->GetTabStripModel();
  const int index = model->GetIndexOfTab(tab);
  const bool active = model->active_index() == index;
  const bool pinned = model->IsTabPinned(index);
  NavigateParams nav(browser, url, ui::PAGE_TRANSITION_AUTO_BOOKMARK);
  nav.disposition = active ? WindowOpenDisposition::NEW_FOREGROUND_TAB
                           : WindowOpenDisposition::NEW_BACKGROUND_TAB;
  nav.window_action = NavigateParams::WindowAction::kNoAction;
  nav.tabstrip_index = index + 1;
  nav.tabstrip_add_types |= AddTabTypes::ADD_FORCE_INDEX;
  if (pinned) {
    nav.tabstrip_add_types |= AddTabTypes::ADD_PINNED;
  }
  nav.executor_context_id = context_id;
  ::Navigate(&nav);
  tabs::TabInterface* moved = nav.navigated_or_inserted_contents
                                  ? tabs::TabInterface::MaybeGetFromContents(
                                        nav.navigated_or_inserted_contents)
                                  : nullptr;
  if (!moved) {
    std::move(callback).Run(Error("The tab could not be moved"));
    return;
  }
  executor::AgentTab::Transfer(contents, moved->GetContents());
  model->CloseWebContentsAt(model->GetIndexOfTab(tab),
                            TabCloseTypes::CLOSE_NONE);
  FlushAndRespond(std::move(callback), Ok(Snapshot(moved)), browser);
}

void TabsBridge::Detach(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  std::optional<gfx::Rect> bounds;
  if (const base::Value* value = params.Find("bounds")) {
    base::expected<gfx::Rect, std::string> rect = RectFromValue(value);
    if (!rect.has_value()) {
      std::move(callback).Run(Error("bounds: " + rect.error()));
      return;
    }
    bounds = *rect;
  }
  BrowserWindowInterface* source = tab->GetBrowserWindowInterface();
  TabStripModel* model = source->GetTabStripModel();
  // Its window would close under it: the tab is that window already.
  if (model->count() <= 1) {
    std::move(callback).Run(
        Error("The only tab of a window cannot be detached from it"));
    return;
  }
  Profile* profile = source->GetProfile();
  const std::string tab_id = IdOf(tab);
  std::unique_ptr<tabs::TabModel> detached =
      model->DetachTabAtForInsertion(model->GetIndexOfTab(tab));
  BrowserWindowCreateParams create(*profile, /*from_user_gesture=*/true);
  if (bounds) {
    create.initial_bounds = *bounds;
  }
  create.should_trigger_session_restore = false;
  CreateBrowserWindow(
      std::move(create),
      base::BindOnce(
          [](std::unique_ptr<tabs::TabModel> detached, std::string tab_id,
             base::WeakPtr<SquishyShellHost> host, RpcCallback callback,
             BrowserWindowInterface* window) {
            if (!window) {
              // Put it back rather than lose it.
              if (host) {
                host->browser()->GetTabStripModel()->InsertDetachedTabAt(
                    host->browser()->GetTabStripModel()->count(),
                    std::move(detached), AddTabTypes::ADD_ACTIVE);
              }
              std::move(callback).Run(Error("No window could be created"));
              return;
            }
            window->GetTabStripModel()->InsertDetachedTabAt(
                0, std::move(detached), AddTabTypes::ADD_ACTIVE);
            window->GetWindow()->Show();
            // Both strips changed: their TabsChanged before the answer.
            if (host) {
              host->tabs().FlushNow();
            }
            if (SquishyShellHost* target =
                    SquishyShellHost::FromBrowser(window)) {
              target->tabs().FlushNow();
            }
            std::move(callback).Run(
                Ok(base::DictValue()
                       .Set("windowId",
                            base::NumberToString(window->GetSessionID().id()))
                       .Set("tabId", tab_id)));
          },
          std::move(detached), tab_id, host_->GetWeakPtr(),
          std::move(callback)));
}

void TabsBridge::Attach(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  const std::string* target_id = params.FindString("targetWindowId");
  int window_id = 0;
  if (!target_id || !base::StringToInt(*target_id, &window_id)) {
    std::move(callback).Run(Error("targetWindowId must be a window id string"));
    return;
  }
  BrowserWindowInterface* target = FindWindow(window_id);
  if (!target || !target->GetTabStripModel()) {
    std::move(callback).Run(Error("No window " + *target_id));
    return;
  }
  BrowserWindowInterface* source = tab->GetBrowserWindowInterface();
  if (source == target) {
    std::move(callback).Run(Ok());
    return;
  }
  if (source->GetProfile() != target->GetProfile()) {
    std::move(callback).Run(
        Error("Tabs move only between windows of a profile"));
    return;
  }
  TabStripModel* from = source->GetTabStripModel();
  std::unique_ptr<tabs::TabModel> detached =
      from->DetachTabAtForInsertion(from->GetIndexOfTab(tab));
  TabStripModel* to = target->GetTabStripModel();
  to->InsertDetachedTabAt(to->count(), std::move(detached),
                          AddTabTypes::ADD_ACTIVE);
  // Both strips changed: the source's and the target's TabsChanged first.
  if (SquishyShellHost* source_host =
          SquishyShellHost::FromBrowser(source)) {
    source_host->tabs().FlushNow();
  }
  FlushAndRespond(std::move(callback), Ok(), target);
}

void TabsBridge::OpenDevTools(const base::DictValue& params,
                              RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  const std::string mode = OptString(params, "mode").value_or("pane");
  if (mode != "pane" && mode != "window") {
    std::move(callback).Run(Error("mode must be pane or window"));
    return;
  }
  content::WebContents* contents = tab->GetContents();
  // The DevTools frontend docks as its own dock preference says, the way its
  // dock-side menu records the person's choice: "window" undocks, "pane"
  // docks (to the right unless a side was chosen before) into the tab's
  // pane (PaneContainer::UpdateDevTools).
  {
    Profile* profile =
        Profile::FromBrowserContext(contents->GetBrowserContext());
    ScopedDictPrefUpdate update(profile->GetPrefs(),
                                prefs::kDevToolsPreferences);
    const std::string* current = update->FindString("currentDockState");
    if (mode == "window") {
      update->Set("currentDockState", "\"undocked\"");
    } else if (!current || *current == "\"undocked\"") {
      update->Set("currentDockState", "\"right\"");
    }
  }
  DevToolsWindow::OpenDevToolsWindow(contents, DevToolsToggleAction::Show(),
                                     DevToolsOpenedByAction::kUnknown);
  std::move(callback).Run(Ok(base::DictValue()));
}

void TabsBridge::Print(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  printing::StartPrint(tab->GetContents(), /*print_preview_disabled=*/false,
                       /*has_selection=*/false);
  std::move(callback).Run(Ok());
}

void TabsBridge::SavePage(const base::DictValue& params, RpcCallback callback) {
  FIND_TAB_OR_RETURN(tab);
  tab->GetContents()->OnSavePage();
  std::move(callback).Run(Ok());
}

#undef FIND_TAB_OR_RETURN

}  // namespace squishy_shell
