// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/extensions_bridge.h"

#include <utility>

#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/extensions/extension_action_runner.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/extensions/extension_view_host.h"
#include "chrome/browser/extensions/extension_view_host_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/extensions/extension_popup_types.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/executor/unpacked_extensions.h"
#include "chrome/browser/ui/views/extensions/extension_popup.h"
#include "chrome/browser/ui/views/squishy_shell/shell_host_view.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/disable_reason.h"
#include "extensions/browser/extension_action.h"
#include "extensions/browser/extension_action_manager.h"
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/ui_util.h"
#include "extensions/browser/uninstall_reason.h"
#include "extensions/common/extension.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/image/image.h"
#include "ui/views/bubble/bubble_anchor.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/view.h"

namespace squishy_shell {

namespace {

std::string CssColor(SkColor color) {
  return base::StringPrintf("rgba(%d, %d, %d, %.3f)", SkColorGetR(color),
                            SkColorGetG(color), SkColorGetB(color),
                            SkColorGetA(color) / 255.0);
}

std::string InstalledInfo(const extensions::Extension& extension) {
  return extension.VersionString();
}

}  // namespace

ExtensionsBridge::ExtensionsBridge(SquishyShellHost& host) : host_(host) {
  registry_observation_.Observe(
      extensions::ExtensionRegistry::Get(host_->profile()));
  toolbar_model_ = ToolbarActionsModel::Get(host_->profile());
  if (toolbar_model_) {
    toolbar_model_->AddObserver(this);
  }
  popup_anchor_ =
      host_->host_view()->AddChildView(std::make_unique<views::View>());
  popup_anchor_->SetVisible(false);
  popup_anchor_->SetCanProcessEventsWithinSubtree(false);
}

ExtensionsBridge::~ExtensionsBridge() {
  if (toolbar_model_) {
    toolbar_model_->RemoveObserver(this);
  }
  if (popup_anchor_ && host_->host_view()) {
    host_->host_view()->RemoveChildViewT(popup_anchor_.ExtractAsDangling());
  }
}

void ExtensionsBridge::RegisterMethods(MethodTable& methods) {
  auto add = [&](const char* name, auto handler) {
    methods.Add(name, base::BindRepeating(handler, weak_factory_.GetWeakPtr()));
  };
  add("extensions.list", &ExtensionsBridge::List);
  add("extensions.triggerAction", &ExtensionsBridge::TriggerAction);
  add("extensions.setEnabled", &ExtensionsBridge::SetEnabled);
  add("extensions.loadUnpacked", &ExtensionsBridge::LoadUnpacked);
  add("extensions.reload", &ExtensionsBridge::Reload);
  add("extensions.remove", &ExtensionsBridge::Remove);
}

base::ListValue ExtensionsBridge::ListExtensions() {
  Profile* profile = host_->profile();
  auto* registry = extensions::ExtensionRegistry::Get(profile);
  auto* actions = extensions::ExtensionActionManager::Get(profile);
  content::WebContents* active =
      host_->browser()->GetTabStripModel()->GetActiveWebContents();
  const int tab_id =
      active ? extensions::ExtensionTabUtil::GetTabId(active) : -1;

  base::ListValue list;
  const extensions::ExtensionSet all =
      registry->GenerateInstalledExtensionsSet();
  for (const auto& extension : all) {
    if (!extensions::ui_util::ShouldDisplayInExtensionSettings(*extension)) {
      continue;
    }
    const bool enabled =
        registry->enabled_extensions().Contains(extension->id());
    base::DictValue info;
    info.Set("id", extension->id());
    info.Set("name", extension->name());
    info.Set("version", InstalledInfo(*extension));
    info.Set("enabled", enabled);
    info.Set("pinned",
             toolbar_model_ && toolbar_model_->IsActionPinned(extension->id()));
    extensions::ExtensionAction* action =
        actions->GetExtensionAction(*extension);
    std::string badge_text;
    std::string badge_color;
    bool has_popup = false;
    std::string icon;
    if (action) {
      gfx::Image image = action->GetExplicitlySetIcon(tab_id);
      if (image.IsEmpty()) {
        image = action->GetDefaultIconImage();
      }
      icon = PngDataUrl(image);
      badge_text = action->GetDisplayBadgeText(tab_id);
      badge_color = CssColor(action->GetBadgeBackgroundColor(tab_id));
      has_popup = action->HasPopup(tab_id);
    }
    info.Set("iconDataUrl", icon);
    info.Set("badgeText", badge_text);
    info.Set("badgeColor", badge_color);
    info.Set("hasPopup", has_popup);
    list.Append(std::move(info));
  }
  return list;
}

void ExtensionsBridge::ScheduleUpdate() {
  if (update_scheduled_) {
    return;
  }
  update_scheduled_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&ExtensionsBridge::EmitUpdate,
                                weak_factory_.GetWeakPtr()));
}

void ExtensionsBridge::EmitUpdate() {
  update_scheduled_ = false;
  host_->Emit("ExtensionUpdated",
              base::DictValue().Set("extensions", ListExtensions()));
}

void ExtensionsBridge::OnExtensionLoaded(
    content::BrowserContext* browser_context,
    const extensions::Extension* extension) {
  ScheduleUpdate();
}

void ExtensionsBridge::OnExtensionUnloaded(
    content::BrowserContext* browser_context,
    const extensions::Extension* extension,
    extensions::UnloadedExtensionReason reason) {
  ScheduleUpdate();
}

void ExtensionsBridge::OnExtensionUninstalled(
    content::BrowserContext* browser_context,
    const extensions::Extension* extension,
    extensions::UninstallReason reason) {
  ScheduleUpdate();
}

void ExtensionsBridge::OnToolbarActionAdded(
    const ToolbarActionsModel::ActionId& id) {
  ScheduleUpdate();
}
void ExtensionsBridge::OnToolbarActionRemoved(
    const ToolbarActionsModel::ActionId& id) {
  ScheduleUpdate();
}
void ExtensionsBridge::OnToolbarActionUpdated(
    const ToolbarActionsModel::ActionId& id) {
  ScheduleUpdate();
}
void ExtensionsBridge::OnToolbarModelInitialized() {
  ScheduleUpdate();
}
void ExtensionsBridge::OnToolbarPinnedActionsChanged() {
  ScheduleUpdate();
}
void ExtensionsBridge::OnToolbarActionsModelShutdown() {
  if (toolbar_model_) {
    toolbar_model_->RemoveObserver(this);
    toolbar_model_ = nullptr;
  }
}

void ExtensionsBridge::List(const base::DictValue& params,
                            RpcCallback callback) {
  std::move(callback).Run(Ok(ListExtensions()));
}

void ExtensionsBridge::TriggerAction(const base::DictValue& params,
                                     RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "extensionId"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  base::expected<gfx::Rect, std::string> anchor =
      RectFromValue(params.Find("anchor"));
  if (!anchor.has_value()) {
    std::move(callback).Run(Error("anchor: " + anchor.error()));
    return;
  }
  Profile* profile = host_->profile();
  const extensions::Extension* extension =
      extensions::ExtensionRegistry::Get(profile)->enabled_extensions().GetByID(
          id);
  if (!extension) {
    std::move(callback).Run(Error("No enabled extension " + id));
    return;
  }
  content::WebContents* contents =
      host_->browser()->GetTabStripModel()->GetActiveWebContents();
  if (params.FindString("tabId")) {
    ASSIGN_OR_RETURN(tabs::TabInterface * tab, TabsBridge::FindTab(params),
                     [&](std::string error) {
                       std::move(callback).Run(Error(std::move(error)));
                     });
    contents = tab->GetContents();
  }
  auto* runner =
      contents ? extensions::ExtensionActionRunner::GetForWebContents(contents)
               : nullptr;
  extensions::ExtensionAction* action =
      extensions::ExtensionActionManager::Get(profile)->GetExtensionAction(
          *extension);
  if (!runner || !action) {
    std::move(callback).Run(Error("The extension has no action here"));
    return;
  }
  // What a click on its toolbar button does: grants activeTab, runs blocked
  // scripts, fires action.onClicked, or asks for the popup.
  const extensions::ExtensionAction::ShowAction show =
      runner->RunAction(extension, /*grant_tab_permissions=*/true);
  if (show == extensions::ExtensionAction::ShowAction::kShowPopup) {
    const GURL popup_url =
        action->GetPopupUrl(extensions::ExtensionTabUtil::GetTabId(contents));
    std::unique_ptr<extensions::ExtensionViewHost> view_host =
        extensions::ExtensionViewHostFactory::CreatePopupHost(
            *extension, popup_url, host_->browser());
    if (!view_host) {
      std::move(callback).Run(Error("The popup could not be created"));
      return;
    }
    popup_anchor_->SetBoundsRect(*anchor);
    popup_anchor_->SetVisible(true);
    ExtensionPopup::ShowPopup(host_->browser(), std::move(view_host),
                              views::BubbleAnchor(popup_anchor_.get()),
                              views::BubbleBorder::TOP_LEFT,
                              PopupShowAction::kShow, base::DoNothing());
  }
  std::move(callback).Run(Ok());
}

void ExtensionsBridge::SetEnabled(const base::DictValue& params,
                                  RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "extensionId"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  ASSIGN_OR_RETURN(bool enabled, ReqBool(params, "enabled"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  Profile* profile = host_->profile();
  if (!extensions::ExtensionRegistry::Get(profile)->GetInstalledExtension(id)) {
    std::move(callback).Run(Error("No extension " + id));
    return;
  }
  auto* registrar = extensions::ExtensionRegistrar::Get(profile);
  if (enabled) {
    registrar->EnableExtension(id);
  } else {
    registrar->DisableExtension(
        id, {extensions::disable_reason::DISABLE_USER_ACTION});
  }
  std::move(callback).Run(Ok());
}

void ExtensionsBridge::LoadUnpacked(const base::DictValue& params,
                                    RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string path, ReqString(params, "path"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  executor::LoadUnpackedExtension(
      base::FilePath::FromUTF8Unsafe(path),
      host_->profile()->GetBaseName().AsUTF8Unsafe(),
      base::BindOnce(
          [](RpcCallback callback,
             base::expected<executor::LoadedUnpackedExtension, std::string>
                 result) {
            if (!result.has_value()) {
              std::move(callback).Run(Error(result.error()));
              return;
            }
            std::move(callback).Run(
                Ok(base::DictValue()
                       .Set("id", result->extension.id)
                       .Set("name", result->extension.name)
                       .Set("version", result->extension.version)
                       .Set("enabled", result->extension.enabled)));
          },
          std::move(callback)));
}

void ExtensionsBridge::Reload(const base::DictValue& params,
                              RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "extensionId"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  Profile* profile = host_->profile();
  if (!extensions::ExtensionRegistry::Get(profile)->GetInstalledExtension(id)) {
    std::move(callback).Run(Error("No extension " + id));
    return;
  }
  extensions::ExtensionRegistrar::Get(profile)->ReloadExtension(id);
  std::move(callback).Run(Ok());
}

void ExtensionsBridge::Remove(const base::DictValue& params,
                              RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "extensionId"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  std::u16string error;
  if (!extensions::ExtensionRegistrar::Get(host_->profile())
           ->UninstallExtension(id, extensions::UNINSTALL_REASON_USER_INITIATED,
                                &error)) {
    std::move(callback).Run(Error(error.empty()
                                      ? "The extension could not be removed"
                                      : base::UTF16ToUTF8(error)));
    return;
  }
  std::move(callback).Run(Ok());
}

}  // namespace squishy_shell
