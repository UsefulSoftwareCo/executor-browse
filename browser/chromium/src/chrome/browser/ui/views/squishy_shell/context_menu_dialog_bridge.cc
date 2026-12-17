// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/context_menu_dialog_bridge.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/devtools/devtools_window.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/views/frame/contents_web_view.h"
#include "chrome/browser/ui/views/squishy_shell/pane_container.h"
#include "chrome/browser/ui/views/squishy_shell/shell_host_view.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/reload_type.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/referrer.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/page_transition_types.h"
#include "ui/views/view.h"

namespace squishy_shell {

ContextMenuDialogBridge::PendingDialog::PendingDialog() = default;
ContextMenuDialogBridge::PendingDialog::PendingDialog(PendingDialog&&) =
    default;
ContextMenuDialogBridge::PendingDialog&
ContextMenuDialogBridge::PendingDialog::operator=(PendingDialog&&) = default;
ContextMenuDialogBridge::PendingDialog::~PendingDialog() = default;

ContextMenuDialogBridge::ContextMenuDialogBridge(SquishyShellHost& host)
    : host_(host) {}

ContextMenuDialogBridge::~ContextMenuDialogBridge() {
  // Unanswered dialogs are dismissed, so their pages resume.
  std::map<std::string, PendingDialog> dialogs;
  dialogs.swap(dialogs_);
  for (auto& [id, dialog] : dialogs) {
    if (dialog.callback) {
      std::move(dialog.callback).Run(false, std::u16string());
    }
  }
}

void ContextMenuDialogBridge::RegisterMethods(MethodTable& methods) {
  methods.Add("contextMenu.runAction",
              base::BindRepeating(&ContextMenuDialogBridge::RunAction,
                                  weak_factory_.GetWeakPtr()));
  methods.Add("dialog.respond",
              base::BindRepeating(&ContextMenuDialogBridge::Respond,
                                  weak_factory_.GetWeakPtr()));
}

bool ContextMenuDialogBridge::HandleContextMenu(
    content::RenderFrameHost& render_frame_host,
    const content::ContextMenuParams& params) {
  content::WebContents* contents =
      content::WebContents::FromRenderFrameHost(&render_frame_host);
  tabs::TabInterface* tab =
      contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
  if (!tab) {
    return false;
  }
  const std::string menu_id = base::NumberToString(next_id_++);
  menus_[menu_id] = {render_frame_host.GetGlobalId(), params};

  // The point in window coordinates: the page's own, offset by its pane.
  gfx::Point point(params.x, params.y);
  if (ShellHostView* view = host_->host_view()) {
    if (PaneContainer* pane = view->FindPaneForContents(contents)) {
      views::View::ConvertPointToTarget(pane->contents_view(), view, &point);
    }
  }
  base::DictValue fields;
  fields.Set("menuId", menu_id);
  fields.Set("tabId", TabsBridge::IdOf(tab));
  fields.Set("x", point.x());
  fields.Set("y", point.y());
  if (params.link_url.is_valid()) {
    fields.Set("linkUrl", params.link_url.spec());
  }
  if (params.src_url.is_valid()) {
    fields.Set("srcUrl", params.src_url.spec());
  }
  if (!params.selection_text.empty()) {
    fields.Set("selectionText", base::UTF16ToUTF8(params.selection_text));
  }
  fields.Set("isEditable", params.is_editable);
  fields.Set("mediaType", static_cast<int>(params.media_type));
  host_->Emit("ContextMenuRequested", std::move(fields));
  return true;
}

void ContextMenuDialogBridge::RunAction(const base::DictValue& params,
                                        RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string menu_id, ReqString(params, "menuId"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  ASSIGN_OR_RETURN(std::string action, ReqString(params, "action"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  auto it = menus_.find(menu_id);
  if (it == menus_.end()) {
    std::move(callback).Run(Error("No open context menu " + menu_id));
    return;
  }
  // A menu runs one action (or is dismissed) and is gone.
  PendingMenu menu = std::move(it->second);
  menus_.erase(it);
  content::RenderFrameHost* frame =
      content::RenderFrameHost::FromID(menu.frame);
  content::WebContents* contents =
      frame ? content::WebContents::FromRenderFrameHost(frame) : nullptr;
  if (!contents) {
    std::move(callback).Run(Error("The page of the menu is gone"));
    return;
  }
  const content::ContextMenuParams& p = menu.params;
  if (action == "dismiss") {
  } else if (action == "copy") {
    contents->Copy();
  } else if (action == "cut") {
    contents->Cut();
  } else if (action == "paste") {
    contents->Paste();
  } else if (action == "selectAll") {
    contents->SelectAll();
  } else if (action == "inspect") {
    DevToolsWindow::InspectElement(frame, p.x, p.y);
  } else if (action == "back") {
    if (contents->GetController().CanGoBack()) {
      contents->GetController().GoBack();
    }
  } else if (action == "forward") {
    if (contents->GetController().CanGoForward()) {
      contents->GetController().GoForward();
    }
  } else if (action == "reload") {
    contents->GetController().Reload(content::ReloadType::NORMAL, true);
  } else if (action == "openLinkInNewTab") {
    if (!p.link_url.is_valid()) {
      std::move(callback).Run(Error("The menu has no link"));
      return;
    }
    // Like the stock item: background tab, same context as the page.
    NavigateParams nav(host_->browser(), p.link_url, ui::PAGE_TRANSITION_LINK);
    nav.disposition = WindowOpenDisposition::NEW_BACKGROUND_TAB;
    nav.source_contents = contents;
    nav.source_site_instance = frame->GetSiteInstance();
    nav.initiator_origin = frame->GetLastCommittedOrigin();
    nav.referrer = content::Referrer(p.page_url, p.referrer_policy);
    ::Navigate(&nav);
  } else if (action == "copyLinkAddress") {
    if (!p.link_url.is_valid()) {
      std::move(callback).Run(Error("The menu has no link"));
      return;
    }
    ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste)
        .WriteText(base::UTF8ToUTF16(p.link_url.spec()));
  } else if (action == "saveImageAs") {
    if (!p.src_url.is_valid()) {
      std::move(callback).Run(Error("The menu has no image"));
      return;
    }
    contents->SaveFrame(
        p.src_url, content::Referrer(p.page_url, p.referrer_policy), frame);
  } else {
    std::move(callback).Run(Error("Unknown context menu action " + action));
    return;
  }
  std::move(callback).Run(Ok());
}

void ContextMenuDialogBridge::ShowDialog(
    content::WebContents* web_contents,
    const std::string& kind,
    const std::u16string& message,
    const std::optional<std::u16string>& default_prompt,
    DialogClosedCallback callback) {
  tabs::TabInterface* tab =
      tabs::TabInterface::MaybeGetFromContents(web_contents);
  if (!tab) {
    std::move(callback).Run(false, std::u16string());
    return;
  }
  const std::string dialog_id = base::NumberToString(next_id_++);
  PendingDialog dialog;
  dialog.contents = web_contents->GetWeakPtr();
  dialog.callback = std::move(callback);
  dialogs_[dialog_id] = std::move(dialog);
  base::DictValue fields;
  fields.Set("dialogId", dialog_id);
  fields.Set("tabId", TabsBridge::IdOf(tab));
  fields.Set("kind", kind);
  fields.Set("message", base::UTF16ToUTF8(message));
  if (default_prompt) {
    fields.Set("defaultPrompt", base::UTF16ToUTF8(*default_prompt));
  }
  host_->Emit("DialogRequested", std::move(fields));
}

void ContextMenuDialogBridge::RunJavaScriptDialog(
    content::WebContents* web_contents,
    content::RenderFrameHost* render_frame_host,
    content::JavaScriptDialogType dialog_type,
    const std::u16string& message_text,
    const std::u16string& default_prompt_text,
    DialogClosedCallback callback,
    bool* did_suppress_message) {
  std::string kind = "alert";
  std::optional<std::u16string> prompt;
  if (dialog_type == content::JAVASCRIPT_DIALOG_TYPE_CONFIRM) {
    kind = "confirm";
  } else if (dialog_type == content::JAVASCRIPT_DIALOG_TYPE_PROMPT) {
    kind = "prompt";
    prompt = default_prompt_text;
  }
  *did_suppress_message = false;
  ShowDialog(web_contents, kind, message_text, prompt, std::move(callback));
}

void ContextMenuDialogBridge::RunBeforeUnloadDialog(
    content::WebContents* web_contents,
    content::RenderFrameHost* render_frame_host,
    bool is_reload,
    DialogClosedCallback callback) {
  ShowDialog(web_contents, "beforeunload",
             is_reload ? u"Reload site? Changes you made may not be saved."
                       : u"Leave site? Changes you made may not be saved.",
             std::nullopt, std::move(callback));
}

void ContextMenuDialogBridge::Finish(const std::string& dialog_id,
                                     bool accept,
                                     const std::u16string& prompt) {
  auto it = dialogs_.find(dialog_id);
  if (it == dialogs_.end()) {
    return;
  }
  DialogClosedCallback callback = std::move(it->second.callback);
  dialogs_.erase(it);
  host_->Emit("DialogClosed", base::DictValue().Set("dialogId", dialog_id));
  if (callback) {
    std::move(callback).Run(accept, prompt);
  }
}

void ContextMenuDialogBridge::Respond(const base::DictValue& params,
                                      RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string dialog_id, ReqString(params, "dialogId"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  ASSIGN_OR_RETURN(bool accept, ReqBool(params, "accept"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  if (!dialogs_.contains(dialog_id)) {
    std::move(callback).Run(Error("No open dialog " + dialog_id));
    return;
  }
  std::move(callback).Run(Ok());
  Finish(dialog_id, accept,
         base::UTF8ToUTF16(OptString(params, "promptText").value_or("")));
}

bool ContextMenuDialogBridge::HandleJavaScriptDialog(
    content::WebContents* web_contents,
    bool accept,
    const std::u16string* prompt_override) {
  for (auto& [id, dialog] : dialogs_) {
    if (dialog.contents.get() == web_contents) {
      const std::string dialog_id = id;
      Finish(dialog_id, accept,
             prompt_override ? *prompt_override : std::u16string());
      return true;
    }
  }
  return false;
}

void ContextMenuDialogBridge::CancelDialogs(content::WebContents* web_contents,
                                            bool reset_state) {
  std::vector<std::string> ids;
  for (const auto& [id, dialog] : dialogs_) {
    if (!dialog.contents || dialog.contents.get() == web_contents) {
      ids.push_back(id);
    }
  }
  for (const std::string& id : ids) {
    Finish(id, false, std::u16string());
  }
}

}  // namespace squishy_shell
