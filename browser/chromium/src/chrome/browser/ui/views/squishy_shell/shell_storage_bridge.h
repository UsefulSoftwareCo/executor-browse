// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_STORAGE_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_STORAGE_BRIDGE_H_

#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"

namespace squishy_shell {
class SquishyShellHost;
class ShellBridge;
class ShellStorageBridge {
 public:
  static void Register(SquishyShellHost* host, MethodTable& methods);
  static base::CallbackListSubscription ObserveSync();
  static void SelectUi(base::FilePath directory,
                       RpcCallback callback,
                       base::WeakPtr<ShellBridge> bridge = {});
  static void SaveHosting(bool enabled, RpcCallback callback);
};
}  // namespace squishy_shell
#endif
