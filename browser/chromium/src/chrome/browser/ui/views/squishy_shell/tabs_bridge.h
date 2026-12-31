// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_TABS_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_TABS_BRIDGE_H_

#include <cstdint>
#include <map>
#include <memory>
#include <set>
#include <string>

#include "base/callback_list.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_multi_source_observation.h"
#include "base/types/expected.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "components/find_in_page/find_result_observer.h"
#include "components/find_in_page/find_tab_helper.h"
#include "components/zoom/zoom_controller.h"
#include "components/zoom/zoom_observer.h"

class BrowserWindowInterface;

namespace content {
class WebContents;
}  // namespace content

namespace tabs {
class TabInterface;
}  // namespace tabs

namespace squishy_shell {

class SquishyShellHost;

// tabs.*: the window's real TabStripModel, as TabSnapshots,
// with TabsChanged, TabUpdated, TabClosed and FindResult.
// Tab ids are tabs::TabHandle values, stable for a tab's life and valid
// across windows (tabs.attach, tabs.detach).
//
// TabsChanged {tabs, revision} and TabUpdated {tab, revision} carry the
// window's tab strip revision, which grows with every change to the strip
// (insert, remove, move, replace, activation, selection, pinning), so a shell
// can drop a stale snapshot. A method that changes a strip sends that strip's
// TabsChanged before it answers: the caller's Promise resolves after the
// shell has seen the result.
class TabsBridge : public BridgeModule,
                   public TabStripModelObserver,
                   public find_in_page::FindResultObserver,
                   public zoom::ZoomObserver {
 public:
  explicit TabsBridge(SquishyShellHost& host);
  TabsBridge(const TabsBridge&) = delete;
  TabsBridge& operator=(const TabsBridge&) = delete;
  ~TabsBridge() override;

  // The protocol's id for `tab`, and back (any window).
  static std::string IdOf(const tabs::TabInterface* tab);
  static base::expected<tabs::TabInterface*, std::string> FindTab(
      const base::DictValue& params,
      std::string_view key = "tabId");
  // The tab of `tabId` if params has one, else this window's active tab.
  base::expected<tabs::TabInterface*, std::string> FindTabOrActive(
      const base::DictValue& params);

  base::DictValue Snapshot(tabs::TabInterface* tab);
  // This window's tabs, in tab strip order.
  base::ListValue SnapshotAll();
  // TabsChanged's fields: {tabs: SnapshotAll(), revision}.
  base::DictValue TabsChangedFields();

  // The tab strip revision: grows with every change to this window's strip.
  uint64_t revision() const { return revision_; }

  // Sends what changed since the last flush now (TabsChanged, else
  // TabUpdated), instead of on the posted flush.
  void FlushNow();

  // TabUpdated for `contents`' tab, with the next flush.
  void NoteTabUpdated(content::WebContents* contents);

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

  // TabStripModelObserver:
  void OnTabStripModelChanged(
      TabStripModel* tab_strip_model,
      const TabStripModelChange& change,
      const TabStripSelectionChange& selection) override;
  void OnTabChangedAt(tabs::TabInterface* tab,
                      TabChangeType change_type) override;
  void OnTabPinnedStateChanged(tabs::TabInterface* tab, int index) override;

  // find_in_page::FindResultObserver:
  void OnFindResultAvailable(content::WebContents* web_contents) override;
  void OnFindTabHelperDestroyed(find_in_page::FindTabHelper* helper) override;

  // zoom::ZoomObserver:
  void OnZoomControllerDestroyed(zoom::ZoomController* controller) override;
  void OnZoomChanged(
      const zoom::ZoomController::ZoomChangedEventData& data) override;

 private:
  using Handler = void (TabsBridge::*)(const base::DictValue&, RpcCallback);
  // Watches one tab's loading: TabUpdated follows its loading state and
  // progress as they change.
  class LoadObserver;

  void ScheduleFlush();
  void Flush();
  // The strip changed (TabsChanged): a new revision, flushed soon.
  void NoteTabsChanged();
  // Answers `callback` with `result` once this window's strip, and `other`'s
  // when a method changed another window's, sent their TabsChanged.
  void FlushAndRespond(RpcCallback callback,
                       RpcResult result,
                       BrowserWindowInterface* other = nullptr);
  void ObserveZoom();
  // One LoadObserver per WebContents in the strip, none for any other.
  void ObserveLoads();
  std::string FaviconDataUrl(content::WebContents* contents);
  void OnAgentTabChanged(content::WebContents* contents);

  void List(const base::DictValue& params, RpcCallback callback);
  void Create(const base::DictValue& params, RpcCallback callback);
  void Close(const base::DictValue& params, RpcCallback callback);
  void Focus(const base::DictValue& params, RpcCallback callback);
  void Duplicate(const base::DictValue& params, RpcCallback callback);
  void NavigateTab(const base::DictValue& params, RpcCallback callback);
  void NavAction(const base::DictValue& params, RpcCallback callback);
  void Reload(const base::DictValue& params, RpcCallback callback);
  void Stop(const base::DictValue& params, RpcCallback callback);
  void GoToHistoryIndex(const base::DictValue& params, RpcCallback callback);
  void GetHistoryEntries(const base::DictValue& params, RpcCallback callback);
  void SetMuted(const base::DictValue& params, RpcCallback callback);
  void SetPinned(const base::DictValue& params, RpcCallback callback);
  void Move(const base::DictValue& params, RpcCallback callback);
  void SetZoom(const base::DictValue& params, RpcCallback callback);
  void Discard(const base::DictValue& params, RpcCallback callback);
  void Wake(const base::DictValue& params, RpcCallback callback);
  void FindInPage(const base::DictValue& params, RpcCallback callback);
  void StopFindInPage(const base::DictValue& params, RpcCallback callback);
  void CaptureThumbnail(const base::DictValue& params, RpcCallback callback);
  void MoveToContext(const base::DictValue& params, RpcCallback callback);
  void Detach(const base::DictValue& params, RpcCallback callback);
  void Attach(const base::DictValue& params, RpcCallback callback);
  void OpenDevTools(const base::DictValue& params, RpcCallback callback);
  void Print(const base::DictValue& params, RpcCallback callback);
  void SavePage(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  bool flush_scheduled_ = false;
  bool tabs_changed_ = false;
  uint64_t revision_ = 0;
  std::set<int32_t> updated_tabs_;
  // Favicon data URLs by tab, re-encoded only when the image changes.
  std::map<int32_t, std::pair<const void*, std::string>> favicons_;
  base::ScopedMultiSourceObservation<find_in_page::FindTabHelper,
                                     find_in_page::FindResultObserver>
      find_observations_{this};
  base::ScopedMultiSourceObservation<zoom::ZoomController, zoom::ZoomObserver>
      zoom_observations_{this};
  std::map<content::WebContents*, std::unique_ptr<LoadObserver>>
      load_observers_;
  base::CallbackListSubscription agent_tabs_;
  base::WeakPtrFactory<TabsBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_TABS_BRIDGE_H_
