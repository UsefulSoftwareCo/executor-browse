// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_MEDIA_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_MEDIA_BRIDGE_H_

#include <map>
#include <memory>

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"

namespace squishy_shell {

class SquishyShellHost;

// media.list / media.action and MediaUpdated: the Media Session of every tab
// of the window (title, artist, album, artwork, playing), from each tab's
// content::MediaSession, and play / pause / next / previous on it.
class MediaBridge : public BridgeModule, public TabStripModelObserver {
 public:
  explicit MediaBridge(SquishyShellHost& host);
  MediaBridge(const MediaBridge&) = delete;
  MediaBridge& operator=(const MediaBridge&) = delete;
  ~MediaBridge() override;

  base::ListValue ListSessions();

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

  // TabStripModelObserver:
  void OnTabStripModelChanged(
      TabStripModel* tab_strip_model,
      const TabStripModelChange& change,
      const TabStripSelectionChange& selection) override;

 private:
  class TabSession;
  friend class TabSession;

  void SyncTabs();
  void ScheduleUpdate();
  void EmitUpdate();

  void List(const base::DictValue& params, RpcCallback callback);
  void Action(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  std::map<int32_t, std::unique_ptr<TabSession>> sessions_;
  bool update_scheduled_ = false;
  base::WeakPtrFactory<MediaBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_MEDIA_BRIDGE_H_
