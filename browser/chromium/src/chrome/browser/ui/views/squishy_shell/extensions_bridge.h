// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_EXTENSIONS_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_EXTENSIONS_BRIDGE_H_

#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "chrome/browser/ui/toolbar/toolbar_actions_model.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_registry_observer.h"

namespace views {
class View;
}  // namespace views

namespace squishy_shell {

class SquishyShellHost;

// extensions.*: the profile's extensions with their toolbar actions (icon,
// badge, popup, pinned), clicking an action the way its toolbar button does
// (ExtensionActionRunner, then a real ExtensionPopup anchored to the rect the
// shell drew the button at), and the chrome://extensions operations.
// ExtensionUpdated carries the whole list whenever any of it changes.
class ExtensionsBridge : public BridgeModule,
                         public extensions::ExtensionRegistryObserver,
                         public ToolbarActionsModel::Observer {
 public:
  explicit ExtensionsBridge(SquishyShellHost& host);
  ExtensionsBridge(const ExtensionsBridge&) = delete;
  ExtensionsBridge& operator=(const ExtensionsBridge&) = delete;
  ~ExtensionsBridge() override;

  base::ListValue ListExtensions();

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

  // extensions::ExtensionRegistryObserver:
  void OnExtensionLoaded(content::BrowserContext* browser_context,
                         const extensions::Extension* extension) override;
  void OnExtensionUnloaded(content::BrowserContext* browser_context,
                           const extensions::Extension* extension,
                           extensions::UnloadedExtensionReason reason) override;
  void OnExtensionUninstalled(content::BrowserContext* browser_context,
                              const extensions::Extension* extension,
                              extensions::UninstallReason reason) override;

  // ToolbarActionsModel::Observer:
  void OnToolbarActionAdded(const ToolbarActionsModel::ActionId& id) override;
  void OnToolbarActionRemoved(const ToolbarActionsModel::ActionId& id) override;
  void OnToolbarActionUpdated(const ToolbarActionsModel::ActionId& id) override;
  void OnToolbarModelInitialized() override;
  void OnToolbarPinnedActionsChanged() override;
  void OnToolbarActionsModelShutdown() override;

 private:
  void ScheduleUpdate();
  void EmitUpdate();

  void List(const base::DictValue& params, RpcCallback callback);
  void TriggerAction(const base::DictValue& params, RpcCallback callback);
  void SetEnabled(const base::DictValue& params, RpcCallback callback);
  void LoadUnpacked(const base::DictValue& params, RpcCallback callback);
  void Reload(const base::DictValue& params, RpcCallback callback);
  void Remove(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  raw_ptr<ToolbarActionsModel> toolbar_model_ = nullptr;
  // Positioned over the shell's button for the popup to anchor to.
  raw_ptr<views::View> popup_anchor_ = nullptr;
  bool update_scheduled_ = false;
  base::ScopedObservation<extensions::ExtensionRegistry,
                          extensions::ExtensionRegistryObserver>
      registry_observation_{this};
  base::WeakPtrFactory<ExtensionsBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_EXTENSIONS_BRIDGE_H_
