// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_HISTORY_BOOKMARKS_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_HISTORY_BOOKMARKS_BRIDGE_H_

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/task/cancelable_task_tracker.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"

namespace squishy_shell {

class SquishyShellHost;

// history.search / history.deleteUrl (HistoryService), bookmarks.favicon
// (FaviconService), bookmarks.tree /
// create / update / move / remove (BookmarkModel), sessions.recentlyClosed /
// restore (TabRestoreService, restoring into this window).
class HistoryBookmarksBridge : public BridgeModule {
 public:
  explicit HistoryBookmarksBridge(SquishyShellHost& host);
  HistoryBookmarksBridge(const HistoryBookmarksBridge&) = delete;
  HistoryBookmarksBridge& operator=(const HistoryBookmarksBridge&) = delete;
  ~HistoryBookmarksBridge() override;

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

 private:
  void HistorySearch(const base::DictValue& params, RpcCallback callback);
  void HistoryDeleteUrl(const base::DictValue& params, RpcCallback callback);
  void BookmarkFavicon(const base::DictValue& params, RpcCallback callback);
  void BookmarksTree(const base::DictValue& params, RpcCallback callback);
  void BookmarksCreate(const base::DictValue& params, RpcCallback callback);
  void BookmarksUpdate(const base::DictValue& params, RpcCallback callback);
  void BookmarksRemove(const base::DictValue& params, RpcCallback callback);
  void BookmarksMove(const base::DictValue& params, RpcCallback callback);
  void RecentlyClosed(const base::DictValue& params, RpcCallback callback);
  void Restore(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  base::CancelableTaskTracker tracker_;
  base::WeakPtrFactory<HistoryBookmarksBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_HISTORY_BOOKMARKS_BRIDGE_H_
