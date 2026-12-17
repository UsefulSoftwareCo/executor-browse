// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_ASSETS_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_ASSETS_H_

#include <optional>

#include "base/files/file_path.h"
#include "content/public/browser/content_browser_client.h"
#include "content/public/browser/frame_tree_node_id.h"
#include "url/origin.h"

namespace squishy_shell {

inline constexpr char kBundledUrl[] = "squishy-shell://app/";
inline constexpr char kOverrideUrl[] = "squishy-shell://override/";

struct ShellAssets {
  static ShellAssets& Get();
  // Runs before browser threads start.
  void Initialize();
  base::FilePath config_dir;
  base::FilePath user_data;
  base::FilePath bundled;
  base::FilePath override_dir;
  // A packaged Squishy Browser: it ships its `sq` sidecar.
  bool packaged = false;
  bool reset_dev = false;
  std::optional<bool> hosting;
};

bool HasIndex(const base::FilePath& root);
void AllowAssetNavigation(content::WebContents* contents, const GURL& url);
mojo::PendingRemote<network::mojom::URLLoaderFactory>
CreateAssetNavigationFactory(content::FrameTreeNodeId id);
void RegisterAssetFactory(
    const std::optional<url::Origin>& initiator,
    content::ContentBrowserClient::NonNetworkURLLoaderFactoryMap* factories,
    int process_id = -1,
    int frame_id = -1);

}  // namespace squishy_shell
#endif
