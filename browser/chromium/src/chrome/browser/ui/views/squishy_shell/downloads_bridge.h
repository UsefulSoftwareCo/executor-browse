// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_DOWNLOADS_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_DOWNLOADS_BRIDGE_H_

#include <memory>

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "components/download/content/public/all_download_item_notifier.h"

namespace download {
class DownloadItem;
}  // namespace download

namespace squishy_shell {

class SquishyShellHost;

// downloads.list / downloads.action and DownloadUpdated: the profile's
// DownloadManager (the stock download bubble lives in the hidden toolbar, so
// the shell shows downloads itself).
class DownloadsBridge : public BridgeModule,
                        public download::AllDownloadItemNotifier::Observer {
 public:
  explicit DownloadsBridge(SquishyShellHost& host);
  DownloadsBridge(const DownloadsBridge&) = delete;
  DownloadsBridge& operator=(const DownloadsBridge&) = delete;
  ~DownloadsBridge() override;

  static base::DictValue Describe(download::DownloadItem* item);

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

  // download::AllDownloadItemNotifier::Observer:
  void OnDownloadCreated(content::DownloadManager* manager,
                         download::DownloadItem* item) override;
  void OnDownloadUpdated(content::DownloadManager* manager,
                         download::DownloadItem* item) override;
  void OnDownloadRemoved(content::DownloadManager* manager,
                         download::DownloadItem* item) override;

 private:
  void List(const base::DictValue& params, RpcCallback callback);
  void Action(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  std::unique_ptr<download::AllDownloadItemNotifier> notifier_;
  base::WeakPtrFactory<DownloadsBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_DOWNLOADS_BRIDGE_H_
