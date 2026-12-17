// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SITE_INFO_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SITE_INFO_BRIDGE_H_

#include <string>

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"

namespace content {
class WebContents;
}  // namespace content

namespace squishy_shell {

class SquishyShellHost;

// siteInfo.*: what stock Page Info shows and changes for a tab's site, for the
// shell's own site panel: the connection's security state and certificate,
// the site's permissions (HostContentSettingsMap, as Page Info reads and
// writes them), clearing its stored data and opening its settings page.
class SiteInfoBridge : public BridgeModule {
 public:
  explicit SiteInfoBridge(SquishyShellHost& host);
  SiteInfoBridge(const SiteInfoBridge&) = delete;
  SiteInfoBridge& operator=(const SiteInfoBridge&) = delete;
  ~SiteInfoBridge() override;

  // The protocol's security state of `contents`' page: "secure", "insecure",
  // "neutral" or "error" (TabSnapshot.sslState and siteInfo.get).
  static std::string SecurityState(content::WebContents* contents);

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

 private:
  void Get(const base::DictValue& params, RpcCallback callback);
  void SetPermission(const base::DictValue& params, RpcCallback callback);
  void ClearData(const base::DictValue& params, RpcCallback callback);
  void OpenSettings(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  base::WeakPtrFactory<SiteInfoBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SITE_INFO_BRIDGE_H_
