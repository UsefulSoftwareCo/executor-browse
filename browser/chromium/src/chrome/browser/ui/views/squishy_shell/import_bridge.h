// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_BRIDGE_H_

#include <optional>
#include <set>
#include <string>
#include <utility>

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/squishy_shell/import_data.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"

namespace squishy_shell {

class SquishyShellHost;

class ImportBridge : public BridgeModule {
 public:
  explicit ImportBridge(SquishyShellHost& host);
  ~ImportBridge() override;
  void RegisterMethods(MethodTable& methods) override;

 private:
  void List(const base::DictValue& params, RpcCallback callback);
  void Inspect(const base::DictValue& params, RpcCallback callback);
  void Run(const base::DictValue& params, RpcCallback callback);
  void ReviewExtensions(const base::DictValue& params, RpcCallback callback);
  void InstallExtension(const base::DictValue& params, RpcCallback callback);
  void Apply(RpcCallback callback,
             std::optional<std::pair<ImportSource, ImportData>> selection);
  bool Available() const;

  const raw_ref<SquishyShellHost> host_;
  // Store ids found by an import in this window. Only these can be installed.
  std::set<std::string> offered_extensions_;
  base::WeakPtrFactory<ImportBridge> weak_factory_{this};
};

}  // namespace squishy_shell
#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_BRIDGE_H_
