// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/sync_commands.h"

#include <memory>
#include <optional>
#include <utility>

#include "base/base64.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/strings/strcat.h"
#include "base/strings/utf_string_conversions.h"
#include "base/supports_user_data.h"
#include "chrome/browser/executor/agent_tabs/agent_tab.h"
#include "chrome/browser/executor/context_partition.h"
#include "chrome/browser/executor/squishy_sync/context_storage.h"
#include "chrome/browser/executor/squishy_sync/extension_prompts.h"
#include "chrome/browser/executor/squishy_sync/oauth_flow.h"
#include "chrome/browser/executor/squishy_sync/page_eval.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/executor/context_network.h"
#include "chrome/browser/ui/views/executor/tab_targets.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "url/gurl.h"

namespace squishy_sync {

namespace {

using CommandResult = base::expected<base::Value, std::string>;

std::string ContextOf(content::WebContents* contents) {
  return executor::GetContextIdForWebContents(contents).value_or(
      kDefaultContextId);
}

base::DictValue DescribeTab(content::WebContents* contents,
                            tabs::TabInterface* tab) {
  const std::string target_id = executor::PageTargetIdForTab(tab);
  base::DictValue json;
  json.Set("targetId", target_id);
  json.Set("tabId", target_id);
  const GURL& url = contents->GetLastCommittedURL().is_empty()
                        ? contents->GetVisibleURL()
                        : contents->GetLastCommittedURL();
  json.Set("url", url.spec());
  json.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
  json.Set("contextId", ContextOf(contents));
  return json;
}

void OpenTab(Profile* profile,
             const base::DictValue& params,
             CommandCallback callback) {
  const std::string* url_spec = params.FindString("url");
  const GURL url(url_spec ? *url_spec : std::string());
  if (!url.is_valid() ||
      (!url.SchemeIsHTTPOrHTTPS() && url.spec() != "about:blank")) {
    std::move(callback).Run(base::unexpected(std::string(
        "openTab requires an HTTP or HTTPS URL or exactly about:blank")));
    return;
  }
  const std::string* context_id = params.FindString("contextId");
  if (context_id && !IsSyncContextId(*context_id)) {
    std::move(callback).Run(base::unexpected(std::string(
        "contextId must be \"default\" or a lowercase UUID v4")));
    return;
  }
  const bool pinned =
      context_id && *context_id != std::string_view(kDefaultContextId);
  NavigateParams navigate(profile, url, ui::PAGE_TRANSITION_AUTO_TOPLEVEL);
  bool new_window = params.FindBool("newWindow").value_or(false);
  // An unpinned navigation inherits its window's Space. Use a regular
  // window with no Space override for the profile's default partition.
  if (!pinned && !new_window) {
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
        [&](BrowserWindowInterface* window) {
          if (window->GetProfile() != profile ||
              window->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
              executor::GetWindowDefaultContextId(window->GetSessionID().id())) {
            return true;
          }
          navigate.browser = window;
          return false;
        });
    new_window = !navigate.browser;
  }
  navigate.disposition = new_window
                             ? WindowOpenDisposition::NEW_WINDOW
                             : (params.FindBool("active").value_or(true)
                                    ? WindowOpenDisposition::NEW_FOREGROUND_TAB
                                    : WindowOpenDisposition::NEW_BACKGROUND_TAB);
  navigate.window_action = NavigateParams::WindowAction::kShowWindowInactive;
  if (pinned) {
    navigate.executor_context_id = *context_id;
  }
  auto navigation = Navigate(&navigate);
  content::WebContents* contents = navigate.navigated_or_inserted_contents;
  tabs::TabInterface* tab =
      contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
  if (!tab) {
    std::move(callback).Run(
        base::unexpected(std::string("The tab could not be opened")));
    return;
  }
  // The shell hears of the tab in a later task, so it never shows as the
  // person's own first.
  executor::AgentTab::MarkOpened(contents);
  base::DictValue result = DescribeTab(contents, tab);
  int window_id = 0;
  if (BrowserWindowInterface* browser = tab->GetBrowserWindowInterface()) {
    window_id = browser->GetSessionID().id();
  }
  result.Set("windowId", window_id);
  if (url.spec() == "about:blank") {
    result.Set("url", url.spec());
    std::move(callback).Run(base::Value(std::move(result)));
    return;
  }
  if (!navigation || navigation->GetWebContents() != contents) {
    std::move(callback).Run(
        base::unexpected(std::string("The tab could not start navigating")));
    return;
  }
  WaitForNavigation(*navigation, std::move(result), std::move(callback));
}

CommandResult ListTabs(Profile* profile, const base::DictValue& params) {
  const std::string* only_context = params.FindString("contextId");
  base::ListValue tabs_json;
  base::ListValue windows_json;
  for (BrowserWindowInterface* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != profile) {
      continue;
    }
    TabStripModel* model = browser->GetTabStripModel();
    if (!model) {
      continue;
    }
    const int window_id = browser->GetSessionID().id();
    base::ListValue window_tabs;
    for (int i = 0; i < model->count(); ++i) {
      tabs::TabInterface* tab = model->GetTabAtIndex(i);
      content::WebContents* contents = tab ? tab->GetContents() : nullptr;
      if (!contents || (only_context && ContextOf(contents) != *only_context)) {
        continue;
      }
      base::DictValue json = DescribeTab(contents, tab);
      json.Set("active", model->active_index() == i);
      window_tabs.Append(json.Clone());
      tabs_json.Append(std::move(json));
    }
    if (window_tabs.empty()) {
      continue;
    }
    base::DictValue win;
    win.Set("windowId", window_id);
    if (std::optional<std::string> def_ctx =
            executor::GetWindowDefaultContextId(window_id);
        def_ctx && (!only_context || *def_ctx == *only_context)) {
      win.Set("defaultContextId", std::move(*def_ctx));
    }
    win.Set("tabs", std::move(window_tabs));
    windows_json.Append(std::move(win));
  }
  base::DictValue result;
  result.Set("windows", std::move(windows_json));
  result.Set("tabs", std::move(tabs_json));
  return base::Value(std::move(result));
}

base::expected<tabs::TabInterface*, std::string> ResolveTab(
    Profile* profile,
    const base::DictValue& params,
    bool require_id) {
  const std::string& context = *params.FindString("contextId");
  const base::Value* id = params.Find("tabId");
  if (id && !id->is_none()) {
    if (id->is_string() && !id->GetString().empty()) {
      auto tab = executor::FindTabByTargetId(id->GetString());
      auto* contents = tab.has_value() ? (*tab)->GetContents() : nullptr;
      if (contents &&
          Profile::FromBrowserContext(contents->GetBrowserContext()) == profile &&
          ContextOf(contents) == context) {
        return *tab;
      }
    }
    return base::unexpected(std::string("Tab unavailable in this Space"));
  }
  if (require_id) {
    return base::unexpected(std::string("Missing tabId"));
  }
  // Window focus changes as a user works. Never let it redirect an
  // implicit input command from one web tab to another.
  tabs::TabInterface* candidate = nullptr;
  for (auto* window : GetAllBrowserWindowInterfaces()) {
    auto* model = window->GetTabStripModel();
    if (window->GetProfile() != profile || !model) {
      continue;
    }
    for (int i = 0; i < model->count(); ++i) {
      auto* tab = model->GetTabAtIndex(i);
      auto* contents = tab ? tab->GetContents() : nullptr;
      if (!contents || ContextOf(contents) != context ||
          !contents->GetVisibleURL().SchemeIsHTTPOrHTTPS()) {
        continue;
      }
      if (candidate) {
        return base::unexpected(
            std::string("Multiple tabs in this Space. Specify tabId."));
      }
      candidate = tab;
    }
  }
  if (!candidate) {
    return base::unexpected(std::string("No web tab in this Space"));
  }
  return candidate;
}

void ReplyScreenshot(CommandCallback callback, CommandResult result) {
  if (result.has_value()) {
    auto data = result->GetDict().Extract("data");
    if (!data || !data->is_string()) {
      std::move(callback).Run(base::unexpected(std::string("No screenshot")));
      return;
    }
    result->GetDict().Set("image", std::move(*data));
  }
  std::move(callback).Run(std::move(result));
}

CommandResult CloseTab(Profile* profile, const base::DictValue& params) {
  auto tab = ResolveTab(profile, params, /*require_id=*/true);
  if (!tab.has_value()) {
    return base::unexpected(tab.error());
  }
  (*tab)->Close();
  base::DictValue result;
  result.Set("ok", true);
  return base::Value(std::move(result));
}

void ReplyFetched(
    CommandCallback callback,
    base::expected<executor::ContextFetchResponse, std::string> response) {
  if (!response.has_value()) {
    std::move(callback).Run(base::unexpected(response.error()));
    return;
  }
  base::ListValue headers;
  for (auto& [name, value] : response->headers) {
    base::DictValue header;
    header.Set("name", std::move(name));
    header.Set("value", std::move(value));
    headers.Append(std::move(header));
  }
  base::DictValue result;
  result.Set("status", response->status);
  result.Set("url", response->url);
  result.Set("headers", std::move(headers));
  result.Set("body", base::Base64Encode(response->body));
  std::move(callback).Run(base::Value(std::move(result)));
}

void ContextFetch(Profile* profile,
                  const base::DictValue& params,
                  CommandCallback callback) {
  const std::string* context_id = params.FindString("contextId");
  const std::string* url = params.FindString("url");
  if (!context_id || !IsSyncContextId(*context_id) || !url) {
    std::move(callback).Run(base::unexpected(std::string(
        "contextFetch needs a contextId (\"default\" or a lowercase UUID v4) "
        "and a url")));
    return;
  }
  const GURL target(*url);
  if (!target.is_valid() || !target.SchemeIsHTTPOrHTTPS()) {
    std::move(callback).Run(base::unexpected(
        std::string("contextFetch requires an HTTP or HTTPS URL")));
    return;
  }
  executor::ContextFetchRequest request;
  request.context_id = *context_id;
  request.url = *url;
  if (const std::string* method = params.FindString("method")) {
    request.method = *method;
  }
  // headers: [{ name, value }] or { name: value }.
  if (const base::ListValue* headers = params.FindList("headers")) {
    for (const base::Value& entry : *headers) {
      const base::DictValue* header = entry.GetIfDict();
      const std::string* name = header ? header->FindString("name") : nullptr;
      const std::string* value =
          header ? header->FindString("value") : nullptr;
      if (name && value) {
        request.headers.emplace_back(*name, *value);
      }
    }
  } else if (const base::DictValue* map = params.FindDict("headers")) {
    for (const auto [name, value] : *map) {
      if (value.is_string()) {
        request.headers.emplace_back(name, value.GetString());
      }
    }
  }
  if (const std::string* body = params.FindString("body")) {
    std::string decoded;
    if (base::Base64Decode(*body, &decoded)) {
      request.body = std::move(decoded);
    } else {
      request.body = *body;
    }
  }
  executor::ContextFetch(profile, std::move(request),
                         base::BindOnce(&ReplyFetched, std::move(callback)));
}

void ReplyStorage(std::string origin,
                  CommandCallback callback,
                  base::expected<StorageItems, std::string> items) {
  if (!items.has_value()) {
    std::move(callback).Run(base::unexpected(items.error()));
    return;
  }
  base::DictValue items_json;
  for (auto& [key, value] : *items) {
    items_json.Set(key, std::move(value));
  }
  base::DictValue result;
  result.Set("origin", std::move(origin));
  result.Set("items", std::move(items_json));
  std::move(callback).Run(base::Value(std::move(result)));
}

void ReplyStorageSet(CommandCallback callback,
                     base::expected<void, std::string> done) {
  if (!done.has_value()) {
    std::move(callback).Run(base::unexpected(done.error()));
    return;
  }
  base::DictValue result;
  result.Set("ok", true);
  std::move(callback).Run(base::Value(std::move(result)));
}

void ContextStorage(Profile* profile,
                    bool set,
                    const base::DictValue& params,
                    CommandCallback callback) {
  const std::string* context_id = params.FindString("contextId");
  const std::string* origin_text = params.FindString("origin");
  if (!context_id || !IsSyncContextId(*context_id) || !origin_text) {
    std::move(callback).Run(base::unexpected(std::string(
        "Needs a contextId (\"default\" or a lowercase UUID v4) and an "
        "origin")));
    return;
  }
  base::expected<url::Origin, std::string> origin =
      ParseStorageOrigin(*origin_text);
  if (!origin.has_value()) {
    std::move(callback).Run(base::unexpected(origin.error()));
    return;
  }
  if (!set) {
    GetOriginStorage(profile, *context_id, *origin,
                     base::BindOnce(&ReplyStorage, *origin_text,
                                    std::move(callback)));
    return;
  }
  const base::DictValue* items_json = params.FindDict("items");
  if (!items_json) {
    std::move(callback).Run(
        base::unexpected(std::string("setContextStorage needs items")));
    return;
  }
  StorageItems items;
  for (const auto [key, value] : *items_json) {
    if (!value.is_string()) {
      std::move(callback).Run(base::unexpected(
          base::StrCat({"Item '", key, "' is not a string"})));
      return;
    }
    items.emplace(key, value.GetString());
  }
  SetOriginStorage(profile, *context_id, *origin, std::move(items),
                   base::BindOnce(&ReplyStorageSet, std::move(callback)));
}

}  // namespace

void RunSyncCommand(Profile* profile,
                    const std::string& method,
                    base::DictValue params,
                    CommandCallback callback) {
  if (profile->IsOffTheRecord() || !params.FindString("contextId") ||
      params.contains("targetId")) {
    std::move(callback).Run(base::unexpected(
        std::string("Expected a regular profile, Space and optional tabId")));
    return;
  }
  const auto* tab_id = params.Find("tabId");
  const bool reuse = method == "browser_open_tab" && tab_id && !tab_id->is_none();
  if (method == "browser_open_tab" && !reuse) {
    OpenTab(profile, params, std::move(callback));
  } else if (method == "browser_list_tabs") {
    std::move(callback).Run(ListTabs(profile, params));
  } else if (method == "browser_close_tab") {
    std::move(callback).Run(CloseTab(profile, params));
  } else if (method == "contextFetch") {
    ContextFetch(profile, params, std::move(callback));
  } else if (method == "getContextStorage") {
    ContextStorage(profile, /*set=*/false, params, std::move(callback));
  } else if (method == "setContextStorage") {
    ContextStorage(profile, /*set=*/true, params, std::move(callback));
  } else if (method == "oauthFlow") {
    RunOAuthFlow(profile, params, std::move(callback));
  } else if (reuse || method == "browser_eval" || method == "browser_snapshot" ||
             method == "browser_screenshot" || method == "browser_action") {
    auto tab = ResolveTab(profile, params, /*require_id=*/false);
    if (!tab.has_value()) {
      std::move(callback).Run(base::unexpected(tab.error()));
      return;
    }
    // Reading a page or taking its picture leaves the person's tab alone.
    const std::string* asked = params.FindString("action");
    if (reuse || (method == "browser_action" && asked &&
                  *asked != "screenshot")) {
      executor::AgentTab::NoteAction((*tab)->GetContents());
    }
    // Keep focus, text insertion and optional Enter together. A second
    // command must not take focus in the middle of that sequence.
    static constexpr char kInputInProgress = 0;
    auto* contents = (*tab)->GetContents();
    if (contents->GetUserData(&kInputInProgress)) {
      std::move(callback).Run(base::unexpected(
          std::string("Another input command is active in this tab")));
      return;
    }
    if (method == "browser_action" && params.FindString("action") &&
        *params.FindString("action") != "navigate") {
      contents->SetUserData(&kInputInProgress,
                            std::make_unique<base::SupportsUserData::Data>());
      callback = base::BindOnce(
          [](base::WeakPtr<content::WebContents> page, CommandCallback done,
             CommandResult result) {
            if (page) {
              page->RemoveUserData(&kInputInProgress);
            }
            std::move(done).Run(std::move(result));
          },
          contents->GetWeakPtr(), std::move(callback));
    }
    params.Set("targetId", executor::PageTargetIdForTab(*tab));
    if (method == "browser_eval") {
      RunPageEval(profile, params, std::move(callback));
    } else if (method == "browser_snapshot" &&
               params.FindBool("prompts").value_or(false)) {
      ListExtensionPrompts(contents, std::move(callback));
    } else if (method == "browser_snapshot") {
      RunPageSnapshot(profile, params, std::move(callback));
    } else if (asked && method == "browser_action" && *asked == "pressPrompt") {
      PressExtensionPrompt(contents, params, std::move(callback));
    } else {
      if (reuse) {
        params.Set("action", "navigate");
      } else if (method == "browser_screenshot") {
        params.Set("action", "screenshot");
        callback = base::BindOnce(&ReplyScreenshot, std::move(callback));
      } else if (const auto* action = params.FindString("action");
                 action && *action == "type") {
        params.Set("action", "insertText");
      }
      RunPageAction(profile, params, std::move(callback));
    }
  } else {
    std::move(callback).Run(
        base::unexpected(base::StrCat({"Unknown command '", method, "'"})));
  }
}

}  // namespace squishy_sync
