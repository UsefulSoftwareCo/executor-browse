// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PERMISSIONS_NOTIFICATIONS_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PERMISSIONS_NOTIFICATIONS_BRIDGE_H_

#include <map>
#include <memory>
#include <string>

#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "chrome/browser/notifications/notification_common.h"
#include "chrome/browser/notifications/notification_display_service.h"
#include "chrome/browser/notifications/notification_handler.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "components/permissions/permission_prompt.h"
#include "url/gurl.h"

namespace squishy_shell {

class SquishyShellHost;

// Permission prompts of the window's tabs (PermissionRequested /
// permissions.respond), in place of the stock bubble and chip, and the
// profile's web notifications (NotificationCreated / notifications.click /
// notifications.close). Notifications still reach the OS notification
// center; the shell gets a copy it can show and act on.
class PermissionsNotificationsBridge
    : public BridgeModule,
      public NotificationDisplayService::Observer {
 public:
  explicit PermissionsNotificationsBridge(SquishyShellHost& host);
  PermissionsNotificationsBridge(const PermissionsNotificationsBridge&) =
      delete;
  PermissionsNotificationsBridge& operator=(
      const PermissionsNotificationsBridge&) = delete;
  ~PermissionsNotificationsBridge() override;

  // The WindowShell hook: a prompt the shell shows.
  std::unique_ptr<permissions::PermissionPrompt> CreatePrompt(
      content::WebContents* web_contents,
      permissions::PermissionPrompt::Delegate* delegate);

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

  // NotificationDisplayService::Observer:
  void OnNotificationDisplayed(
      const message_center::Notification& notification,
      const NotificationCommon::Metadata* const metadata) override;
  void OnNotificationClosed(const std::string& notification_id) override;
  void OnNotificationDisplayServiceDestroyed(
      NotificationDisplayService* service) override;

 private:
  class ShellPrompt;
  struct NotificationInfo {
    NotificationHandler::Type type;
    GURL origin;
  };

  void Respond(const base::DictValue& params, RpcCallback callback);
  void Click(const base::DictValue& params, RpcCallback callback);
  void Close(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  int next_request_id_ = 1;
  std::map<std::string, raw_ptr<ShellPrompt>> prompts_;
  std::map<std::string, NotificationInfo> notifications_;
  base::ScopedObservation<NotificationDisplayService,
                          NotificationDisplayService::Observer>
      notification_observation_{this};
  base::WeakPtrFactory<PermissionsNotificationsBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PERMISSIONS_NOTIFICATIONS_BRIDGE_H_
