// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/permissions_notifications_bridge.h"

#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/notifications/notification_display_service_factory.h"
#include "chrome/browser/notifications/notification_display_service_impl.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "components/permissions/permission_request.h"
#include "components/permissions/permission_uma_constants.h"
#include "components/permissions/request_type.h"
#include "components/permissions/resolvers/permission_prompt_options.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/models/image_model.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/message_center/public/cpp/notification.h"
#include "url/origin.h"

namespace squishy_shell {

// The shell's prompt for one batch of requests of one tab. The manager
// destroys it once the batch is decided or abandoned.
class PermissionsNotificationsBridge::ShellPrompt
    : public permissions::PermissionPrompt {
 public:
  ShellPrompt(PermissionsNotificationsBridge* owner,
              std::string request_id,
              permissions::PermissionPrompt::Delegate* delegate)
      : owner_(owner->weak_factory_.GetWeakPtr()),
        request_id_(std::move(request_id)),
        delegate_(delegate->GetWeakPtr()) {}
  ~ShellPrompt() override {
    if (owner_) {
      owner_->prompts_.erase(request_id_);
    }
  }

  permissions::PermissionPrompt::Delegate* delegate() {
    return delegate_.get();
  }

  // permissions::PermissionPrompt:
  bool UpdateAnchor() override { return true; }
  TabSwitchingBehavior GetTabSwitchingBehavior() override {
    // Panes of inactive tabs stay on screen, so their prompts do too.
    return kKeepPromptAlive;
  }
  permissions::PermissionPromptDisposition GetPromptDisposition()
      const override {
    return permissions::PermissionPromptDisposition::CUSTOM_MODAL_DIALOG;
  }
  bool IsAskPrompt() const override { return true; }
  std::optional<gfx::Rect> GetViewBoundsInScreen() const override {
    return std::nullopt;
  }
  std::vector<permissions::ElementAnchoredBubbleVariant> GetPromptVariants()
      const override {
    return {};
  }
  std::optional<permissions::feature_params::PermissionElementPromptPosition>
  GetPromptPosition() const override {
    return std::nullopt;
  }

 private:
  base::WeakPtr<PermissionsNotificationsBridge> owner_;
  const std::string request_id_;
  base::WeakPtr<permissions::PermissionPrompt::Delegate> delegate_;
};

PermissionsNotificationsBridge::PermissionsNotificationsBridge(
    SquishyShellHost& host)
    : host_(host) {
  if (NotificationDisplayService* service =
          NotificationDisplayServiceFactory::GetForProfile(host_->profile())) {
    notification_observation_.Observe(service);
  }
}

PermissionsNotificationsBridge::~PermissionsNotificationsBridge() = default;

void PermissionsNotificationsBridge::RegisterMethods(MethodTable& methods) {
  methods.Add("permissions.respond",
              base::BindRepeating(&PermissionsNotificationsBridge::Respond,
                                  weak_factory_.GetWeakPtr()));
  methods.Add("notifications.click",
              base::BindRepeating(&PermissionsNotificationsBridge::Click,
                                  weak_factory_.GetWeakPtr()));
  methods.Add("notifications.close",
              base::BindRepeating(&PermissionsNotificationsBridge::Close,
                                  weak_factory_.GetWeakPtr()));
}

std::unique_ptr<permissions::PermissionPrompt>
PermissionsNotificationsBridge::CreatePrompt(
    content::WebContents* web_contents,
    permissions::PermissionPrompt::Delegate* delegate) {
  tabs::TabInterface* tab =
      tabs::TabInterface::MaybeGetFromContents(web_contents);
  if (!tab || delegate->Requests().empty()) {
    return nullptr;
  }
  const std::string request_id = base::NumberToString(next_request_id_++);
  auto prompt = std::make_unique<ShellPrompt>(this, request_id, delegate);
  prompts_[request_id] = prompt.get();

  base::ListValue permissions;
  for (const std::unique_ptr<permissions::PermissionRequest>& request :
       delegate->Requests()) {
    permissions.Append(
        permissions::PermissionKeyForRequestType(request->request_type()));
  }
  const std::string first =
      permissions.front().is_string() ? permissions.front().GetString() : "";
  host_->Emit(
      "PermissionRequested",
      base::DictValue()
          .Set("requestId", request_id)
          .Set("tabId", TabsBridge::IdOf(tab))
          .Set("origin",
               url::Origin::Create(delegate->GetRequestingOrigin()).Serialize())
          .Set("permission", first)
          .Set("permissions", std::move(permissions)));
  delegate->SetPromptShown();
  return prompt;
}

void PermissionsNotificationsBridge::Respond(const base::DictValue& params,
                                             RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string request_id, ReqString(params, "requestId"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  ASSIGN_OR_RETURN(std::string decision, ReqString(params, "decision"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  auto it = prompts_.find(request_id);
  if (it == prompts_.end() || !it->second->delegate()) {
    std::move(callback).Run(
        Error("No pending permission request " + request_id));
    return;
  }
  permissions::PermissionPrompt::Delegate* delegate = it->second->delegate();
  const PromptOptions options = std::monostate();
  delegate->SetDecisionTime();
  // Deciding destroys the prompt (and its entry): answer first.
  std::move(callback).Run(Ok());
  if (decision == "allowAlways") {
    delegate->Accept(options);
  } else if (decision == "allowOnce") {
    delegate->AcceptThisTime(options);
  } else if (decision == "deny") {
    delegate->Deny(options);
  } else {
    delegate->Dismiss(options);
  }
}

void PermissionsNotificationsBridge::OnNotificationDisplayed(
    const message_center::Notification& notification,
    const NotificationCommon::Metadata* const metadata) {
  const NotificationHandler::Type type =
      metadata ? metadata->type : NotificationHandler::Type::WEB_NON_PERSISTENT;
  if (type != NotificationHandler::Type::WEB_PERSISTENT &&
      type != NotificationHandler::Type::WEB_NON_PERSISTENT) {
    return;
  }
  notifications_[notification.id()] = {type, notification.origin_url()};
  base::DictValue fields;
  fields.Set("id", notification.id());
  fields.Set("origin",
             url::Origin::Create(notification.origin_url()).Serialize());
  fields.Set("title", base::UTF16ToUTF8(notification.title()));
  fields.Set("body", base::UTF16ToUTF8(notification.message()));
  fields.Set("requireInteraction", notification.never_timeout());
  if (!notification.icon().IsEmpty()) {
    std::string icon = PngDataUrl(notification.icon().Rasterize(nullptr));
    if (!icon.empty()) {
      fields.Set("iconDataUrl", std::move(icon));
    }
  }
  host_->Emit("NotificationCreated", std::move(fields));
}

void PermissionsNotificationsBridge::OnNotificationClosed(
    const std::string& notification_id) {
  notifications_.erase(notification_id);
}

void PermissionsNotificationsBridge::OnNotificationDisplayServiceDestroyed(
    NotificationDisplayService* service) {
  notification_observation_.Reset();
}

void PermissionsNotificationsBridge::Click(const base::DictValue& params,
                                           RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "id"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  auto it = notifications_.find(id);
  if (it == notifications_.end()) {
    std::move(callback).Run(Error("No notification " + id));
    return;
  }
  NotificationDisplayServiceImpl::GetForProfile(host_->profile())
      ->ProcessNotificationOperation(
          NotificationOperation::kClick, it->second.type, it->second.origin, id,
          /*action_index=*/std::nullopt, /*reply=*/std::nullopt,
          /*by_user=*/true, /*is_suspicious=*/std::nullopt, base::DoNothing());
  std::move(callback).Run(Ok());
}

void PermissionsNotificationsBridge::Close(const base::DictValue& params,
                                           RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "id"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  auto it = notifications_.find(id);
  if (it == notifications_.end()) {
    std::move(callback).Run(Error("No notification " + id));
    return;
  }
  const NotificationInfo info = it->second;
  NotificationDisplayServiceImpl* service =
      NotificationDisplayServiceImpl::GetForProfile(host_->profile());
  service->ProcessNotificationOperation(
      NotificationOperation::kClose, info.type, info.origin, id,
      /*action_index=*/std::nullopt, /*reply=*/std::nullopt,
      /*by_user=*/true, /*is_suspicious=*/std::nullopt, base::DoNothing());
  service->Close(info.type, id);
  std::move(callback).Run(Ok());
}

}  // namespace squishy_shell
