// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_CONTEXT_MENU_DIALOG_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_CONTEXT_MENU_DIALOG_BRIDGE_H_

#include <map>
#include <memory>
#include <string>

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "content/public/browser/context_menu_params.h"
#include "content/public/browser/global_routing_id.h"
#include "content/public/browser/javascript_dialog_manager.h"

namespace squishy_shell {

class SquishyShellHost;

// Tab context menus (ContextMenuRequested + contextMenu.runAction) and
// JavaScript dialogs (DialogRequested + dialog.respond, DialogClosed when the
// browser cancels one), drawn by the shell instead of native menus and
// tab-modal dialogs. Agent tabs keep the stock dialogs Executor's patches
// tune for them. Page.handleJavaScriptDialog (CDP, agents) still answers
// dialogs the shell shows.
class ContextMenuDialogBridge : public BridgeModule,
                                public content::JavaScriptDialogManager {
 public:
  explicit ContextMenuDialogBridge(SquishyShellHost& host);
  ContextMenuDialogBridge(const ContextMenuDialogBridge&) = delete;
  ContextMenuDialogBridge& operator=(const ContextMenuDialogBridge&) = delete;
  ~ContextMenuDialogBridge() override;

  bool HandleContextMenu(content::RenderFrameHost& render_frame_host,
                         const content::ContextMenuParams& params);
  // Null for tabs the shell leaves to the stock dialogs.
  content::JavaScriptDialogManager* dialog_manager() { return this; }

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

  // content::JavaScriptDialogManager:
  void RunJavaScriptDialog(content::WebContents* web_contents,
                           content::RenderFrameHost* render_frame_host,
                           content::JavaScriptDialogType dialog_type,
                           const std::u16string& message_text,
                           const std::u16string& default_prompt_text,
                           DialogClosedCallback callback,
                           bool* did_suppress_message) override;
  void RunBeforeUnloadDialog(content::WebContents* web_contents,
                             content::RenderFrameHost* render_frame_host,
                             bool is_reload,
                             DialogClosedCallback callback) override;
  bool HandleJavaScriptDialog(content::WebContents* web_contents,
                              bool accept,
                              const std::u16string* prompt_override) override;
  void CancelDialogs(content::WebContents* web_contents,
                     bool reset_state) override;

 private:
  struct PendingMenu {
    content::GlobalRenderFrameHostId frame;
    content::ContextMenuParams params;
  };
  struct PendingDialog {
    PendingDialog();
    PendingDialog(PendingDialog&&);
    PendingDialog& operator=(PendingDialog&&);
    ~PendingDialog();
    base::WeakPtr<content::WebContents> contents;
    DialogClosedCallback callback;
  };

  void ShowDialog(content::WebContents* web_contents,
                  const std::string& kind,
                  const std::u16string& message,
                  const std::optional<std::u16string>& default_prompt,
                  DialogClosedCallback callback);
  void Finish(const std::string& dialog_id,
              bool accept,
              const std::u16string& prompt);

  void RunAction(const base::DictValue& params, RpcCallback callback);
  void Respond(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  int next_id_ = 1;
  std::map<std::string, PendingMenu> menus_;
  std::map<std::string, PendingDialog> dialogs_;
  base::WeakPtrFactory<ContextMenuDialogBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_CONTEXT_MENU_DIALOG_BRIDGE_H_
