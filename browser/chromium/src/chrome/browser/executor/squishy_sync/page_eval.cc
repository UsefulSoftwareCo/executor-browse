// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/page_eval.h"
#include "chrome/browser/executor/squishy_sync/protocol.h"

#include <algorithm>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/json/string_escape.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/executor/tab_targets.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "extensions/common/constants.h"
#include "ui/events/keycodes/dom/keycode_converter.h"
#include "ui/events/keycodes/keyboard_code_conversion.h"
#include "url/gurl.h"
#include "url/url_constants.h"

namespace squishy_sync {

namespace {

using CommandResult = base::expected<base::Value, std::string>;

constexpr int kDefaultTimeoutMs = 15000;
constexpr int kMaxTimeoutMs = 30000;
constexpr int kDefaultMaxChars = 32000;
constexpr int kMaxMaxChars = 1000000;
constexpr int kDefaultMaxElements = 200;
constexpr int kMaxMaxElements = 2000;
// A reply larger than this is refused rather than sent over the socket.
constexpr size_t kMaxResultBytes = 8 * 1024 * 1024;

// Collects the rendered text and the visible interactive elements. `%MAX%`
// and `%MAX_ELEMENTS%` are replaced by integers before it runs.
constexpr std::string_view kSnapshotScript = R"JS((() => {
  const maxChars = %MAX%, maxElements = %MAX_ELEMENTS%;
  const clip = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const root = document.body || document.documentElement;
  const text = root ? root.innerText || '' : '';
  const selectorOf = (el) => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 6;
         e = e.parentElement) {
      if (e.id) { parts.unshift('#' + CSS.escape(e.id)); break; }
      let part = e.localName;
      const parent = e.parentElement;
      if (parent) {
        const same = Array.from(parent.children)
            .filter((c) => c.localName === e.localName);
        if (same.length > 1) {
          part += ':nth-of-type(' + (same.indexOf(e) + 1) + ')';
        }
      }
      parts.unshift(part);
    }
    return parts.join(' > ');
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  const query = 'a[href], button, input, select, textarea, summary, ' +
      '[role=button], [role=link], [role=checkbox], [role=radio], ' +
      '[role=tab], [role=menuitem], [role=switch], [role=option], ' +
      '[role=textbox], [role=combobox], [contenteditable=""], ' +
      '[contenteditable=true]';
  const elements = [];
  for (const el of document.querySelectorAll(query)) {
    if (elements.length >= maxElements) break;
    if (el.type === 'hidden' || !visible(el)) continue;
    const item = { tag: el.localName, selector: selectorOf(el) };
    const role = el.getAttribute('role');
    if (role) item.role = role;
    const isField = el.localName === 'input' || el.localName === 'textarea';
    const content = clip(isField ? '' : el.innerText, 200);
    if (content) item.text = content;
    const labelled = el.labels && el.labels.length ? el.labels[0].innerText : '';
    const label = clip(el.getAttribute('aria-label') || labelled ||
        el.getAttribute('placeholder') || el.getAttribute('title') ||
        el.getAttribute('alt'), 200);
    if (label) item.label = label;
    if (el.localName === 'a' && el.href) item.href = el.href;
    if (el.localName === 'input') item.type = el.type;
    if (el.name) item.name = el.name;
    if (el.type === 'checkbox' || el.type === 'radio') {
      item.checked = el.checked;
    } else if (el.localName === 'select') {
      const chosen = el.selectedOptions && el.selectedOptions[0];
      if (chosen) item.value = clip(chosen.text, 200);
    } else if (isField && el.type !== 'password' && el.value) {
      item.value = el.value.slice(0, 200);
    }
    if (el.disabled) item.disabled = true;
    elements.push(item);
  }
  return {
    url: location.href,
    title: document.title,
    text: text.length > maxChars ? text.slice(0, maxChars) : text,
    textLength: text.length,
    truncated: text.length > maxChars,
    elements,
  };
})())JS";

bool IsAgentPage(const GURL& url, bool is_webui) {
  return !is_webui && url.is_valid() && url.SchemeIsHTTPOrHTTPS() &&
         !v1::IsTakeoverUrl(url);
}

bool IsAgentFrame(content::RenderFrameHost* frame) {
  return IsAgentPage(frame->GetLastCommittedURL(),
                     frame->GetWebUI() != nullptr);
}

// The regular-profile tab with this page target id.
base::expected<content::WebContents*, std::string> FindContents(
    Profile* profile,
    const base::DictValue& params,
    std::string_view command) {
  const std::string* target_id = params.FindString("targetId");
  if (!target_id || target_id->empty()) {
    return base::unexpected(base::StrCat({command, " needs a targetId"}));
  }
  base::expected<tabs::TabInterface*, std::string> tab =
      executor::FindTabByTargetId(*target_id);
  if (!tab.has_value()) {
    return base::unexpected(tab.error());
  }
  content::WebContents* contents = (*tab)->GetContents();
  if (!contents ||
      Profile::FromBrowserContext(contents->GetBrowserContext()) != profile) {
    return base::unexpected(
        base::StrCat({"Tab ", *target_id, " is not in this profile"}));
  }
  return contents;
}

bool OpeningPage(content::WebContents* contents) {
  return contents->GetController().GetPendingEntry() != nullptr;
}

bool CanInspect(content::WebContents* contents) {
  const auto* entry = contents->GetController().GetLastCommittedEntry();
  return entry && !entry->IsViewSourceMode() &&
         IsAgentFrame(contents->GetPrimaryMainFrame()) &&
         IsAgentPage(contents->GetLastCommittedURL(), false);
}

base::expected<content::WebContents*, std::string> TabContents(
    Profile* profile,
    const base::DictValue& params,
    std::string_view command) {
  auto contents = FindContents(profile, params, command);
  if (!contents.has_value()) {
    return contents;
  }
  if (OpeningPage(*contents)) {
    return base::unexpected(
        base::StrCat({command,
                      ": the page is still opening. Wait for the page to load, "
                      "then retry."}));
  }
  if (!CanInspect(*contents)) {
    return base::unexpected(base::StrCat(
        {command, " requires an HTTP or HTTPS page without WebUI bindings"}));
  }
  return contents;
}

int ClampedInt(const base::DictValue& params,
               std::string_view key,
               int fallback,
               int max) {
  const std::optional<double> value = params.FindDouble(key);
  if (!value.has_value() || !(*value >= 1)) {
    return fallback;
  }
  return static_cast<int>(std::min(*value, static_cast<double>(max)));
}

// One command and, for paired input events, its release on the same client.
// Owns itself: it is deleted once it has answered.
class PageCommand : public content::DevToolsAgentHostClient {
 public:
  static void Start(content::WebContents* contents,
                    std::string_view method,
                    base::DictValue params,
                    base::TimeDelta timeout,
                    CommandCallback done,
                    std::optional<base::DictValue> release = std::nullopt) {
    (new PageCommand(method, std::move(done), std::move(release)))
        ->Begin(contents, std::move(params), timeout);
  }

  static void Evaluate(content::WebContents* contents,
                       std::string expression,
                       bool await_promise,
                       bool user_gesture,
                       base::TimeDelta timeout,
                       CommandCallback done) {
    base::DictValue params;
    params.Set("expression", std::move(expression));
    params.Set("returnByValue", true);
    params.Set("awaitPromise", await_promise);
    params.Set("userGesture", user_gesture);
    // Ends a runaway synchronous script; the timer bounds the whole call.
    params.Set("timeout", static_cast<double>(timeout.InMilliseconds()));
    Start(contents, "Runtime.evaluate", std::move(params), timeout,
          std::move(done));
  }

  PageCommand(const PageCommand&) = delete;
  PageCommand& operator=(const PageCommand&) = delete;

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override {
    if (finished_) {
      return;
    }
    std::optional<base::DictValue> reply = base::JSONReader::ReadDict(
        base::as_string_view(message), base::JSON_REPLACE_INVALID_CHARACTERS);
    if (!reply || reply->FindInt("id") != request_id_) {
      return;  // an event
    }
    // Detaching from inside the host's dispatch is not safe: answer next.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&PageCommand::Answer, weak_factory_.GetWeakPtr(),
                       std::move(*reply)));
  }

  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override {
    attached_ = false;
    Finish(base::unexpected(
        std::string("The tab closed or navigated away before it answered")));
  }

  bool MaySendInputEventsToBrowser() override { return false; }

  // Recheck on attach and on navigations during the command.
  bool MayAttachToRenderFrameHost(
      content::RenderFrameHost* render_frame_host) override {
    return IsAgentFrame(render_frame_host);
  }

  // Also asked about every frame that starts loading in the page while a
  // command runs, such as an extension's prompt. The page itself, and what it
  // becomes, is up to MayAttachToRenderFrameHost().
  bool MayAttachToURL(const GURL& url, bool is_webui) override {
    return IsAgentPage(url, is_webui) ||
           (!is_webui &&
            (url.SchemeIs(extensions::kExtensionScheme) ||
             url.SchemeIs(url::kAboutScheme) ||
             url.SchemeIs(url::kDataScheme) || url.SchemeIs(url::kBlobScheme)));
  }

 private:
  PageCommand(std::string_view method,
              CommandCallback done,
              std::optional<base::DictValue> release)
      : method_(method), done_(std::move(done)), release_(std::move(release)) {}
  ~PageCommand() override = default;

  void Begin(content::WebContents* contents,
             base::DictValue params,
             base::TimeDelta timeout) {
    host_ = content::DevToolsAgentHost::GetOrCreateFor(contents);
    if (!host_ || !host_->AttachClient(this)) {
      Finish(base::unexpected(
          std::string("Could not attach to the tab (a WebUI or other "
                      "restricted page)")));
      return;
    }
    attached_ = true;
    timer_.Start(FROM_HERE, timeout,
                 base::BindOnce(&PageCommand::OnTimeout,
                                weak_factory_.GetWeakPtr(), timeout));

    Send(std::move(params));
  }

  void Send(base::DictValue params) {
    base::DictValue command;
    command.Set("id", ++request_id_);
    command.Set("method", method_);
    command.Set("params", std::move(params));
    std::optional<std::string> json = base::WriteJson(command);
    if (!json) {
      Finish(base::unexpected(std::string("Unencodable page command")));
      return;
    }
    host_->DispatchProtocolMessage(this, base::as_byte_span(*json));
  }

  void OnTimeout(base::TimeDelta timeout) {
    Finish(base::unexpected(
        base::StrCat({"The page did not answer within ",
                      base::NumberToString(timeout.InMilliseconds()), " ms"})));
  }

  void Answer(base::DictValue reply) {
    if (finished_) {
      return;
    }
    if (const base::DictValue* error = reply.FindDict("error")) {
      const std::string* message = error->FindString("message");
      Finish(base::unexpected(base::StrCat(
          {method_,
           " failed: ", message ? *message : std::string("no reason")})));
      return;
    }
    base::DictValue* result = reply.FindDict("result");
    if (!result) {
      Finish(base::unexpected(base::StrCat({method_, " gave no result"})));
      return;
    }
    if (release_) {
      base::DictValue release = std::move(*release_);
      release_.reset();
      Send(std::move(release));
      return;
    }
    Finish(base::Value(std::move(*result)));
  }

  void Finish(CommandResult result) {
    if (finished_) {
      return;
    }
    finished_ = true;
    timer_.Stop();
    if (attached_) {
      attached_ = false;
      host_->DetachClient(this);
    }
    host_ = nullptr;
    std::move(done_).Run(std::move(result));
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
  }

  const std::string method_;
  CommandCallback done_;
  std::optional<base::DictValue> release_;
  int request_id_ = 0;
  scoped_refptr<content::DevToolsAgentHost> host_;
  bool attached_ = false;
  bool finished_ = false;
  base::OneShotTimer timer_;
  base::WeakPtrFactory<PageCommand> weak_factory_{this};

  friend class base::DeleteHelper<PageCommand>;
};

// The page's url and title, read when the answer is sent.
base::DictValue PageFields(base::WeakPtr<content::WebContents> contents) {
  base::DictValue page;
  if (contents) {
    const GURL& url = contents->GetLastCommittedURL();
    page.Set("url", url.spec());
    page.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
  }
  return page;
}

void Reply(CommandCallback callback, base::DictValue result) {
  std::optional<std::string> json = base::WriteJson(result);
  if (!json) {
    std::move(callback).Run(base::unexpected(
        std::string("The result is too deeply nested to send")));
    return;
  }
  if (json->size() > kMaxResultBytes) {
    std::move(callback).Run(base::unexpected(base::StrCat(
        {"The result is ", base::NumberToString(json->size()),
         " bytes; the limit is ", base::NumberToString(kMaxResultBytes)})));
    return;
  }
  std::move(callback).Run(base::Value(std::move(result)));
}

void OnAction(CommandCallback callback, CommandResult result) {
  if (!result.has_value()) {
    std::move(callback).Run(base::unexpected(result.error()));
    return;
  }
  Reply(std::move(callback), std::move(result->GetDict()));
}

void OnEvaluated(base::WeakPtr<content::WebContents> contents,
                 CommandCallback callback,
                 CommandResult evaluated) {
  if (!evaluated.has_value()) {
    std::move(callback).Run(base::unexpected(evaluated.error()));
    return;
  }
  base::DictValue& reply = evaluated->GetDict();
  base::DictValue answer = PageFields(contents);
  if (base::DictValue* details = reply.FindDict("exceptionDetails")) {
    const auto* error = details->FindStringByDottedPath("exception.description");
    if (!error) {
      error = details->FindString("text");
    }
    std::move(callback).Run(base::unexpected(
        error ? error->substr(0, 1024) : std::string("JavaScript exception")));
    return;
  }
  base::DictValue* remote = reply.FindDict("result");
  if (!remote) {
    std::move(callback).Run(
        base::unexpected(std::string("Runtime.evaluate gave no value")));
    return;
  }
  const std::string* type = remote->FindString("type");
  answer.Set("type", type ? *type : std::string("undefined"));
  if (base::Value* value = remote->Find("value")) {
    answer.Set("value", std::move(*value));
  } else if (const std::string* unserializable =
                 remote->FindString("unserializableValue")) {
    answer.Set("description", *unserializable);
  } else if (const std::string* description =
                 remote->FindString("description")) {
    answer.Set("description", *description);
  }
  Reply(std::move(callback), std::move(answer));
}

void OnSnapshot(CommandCallback callback, CommandResult evaluated) {
  if (!evaluated.has_value()) {
    std::move(callback).Run(base::unexpected(evaluated.error()));
    return;
  }
  base::DictValue& reply = evaluated->GetDict();
  if (const base::DictValue* details = reply.FindDict("exceptionDetails")) {
    const base::DictValue* thrown = details->FindDict("exception");
    const std::string* description =
        thrown ? thrown->FindString("description") : nullptr;
    std::move(callback).Run(base::unexpected(base::StrCat(
        {"The snapshot script failed: ",
         description ? *description : std::string("exception")})));
    return;
  }
  base::DictValue* remote = reply.FindDict("result");
  base::DictValue* snapshot = remote ? remote->FindDict("value") : nullptr;
  if (!snapshot) {
    std::move(callback).Run(
        base::unexpected(std::string("The snapshot script gave no value")));
    return;
  }
  Reply(std::move(callback), std::move(*snapshot));
}

std::string SnapshotScript(int max_chars, int max_elements) {
  std::string script(kSnapshotScript);
  const auto replace = [&script](std::string_view key, int value) {
    const size_t at = script.find(key);
    script.replace(at, key.size(), base::NumberToString(value));
  };
  replace("%MAX_ELEMENTS%", max_elements);
  replace("%MAX%", max_chars);
  return script;
}

// A snapshot can arrive while a page is loading. Only read-only snapshots
// wait for the document. Never queue input or page scripts.
class PendingSnapshot : public content::WebContentsObserver {
 public:
  static void Start(content::WebContents* contents,
                    int chars,
                    int elements,
                    CommandCallback callback) {
    if (OpeningPage(contents) ||
        (CanInspect(contents) && contents->IsLoading() &&
         !contents->GetPrimaryMainFrame()->IsDOMContentLoaded())) {
      new PendingSnapshot(contents, chars, elements, std::move(callback));
      return;
    }
    Capture(contents, chars, elements, std::move(callback));
  }

 private:
  PendingSnapshot(content::WebContents* contents,
                  int chars,
                  int elements,
                  CommandCallback callback)
      : content::WebContentsObserver(contents),
        chars_(chars),
        elements_(elements),
        callback_(std::move(callback)) {
    timer_.Start(FROM_HERE, base::Seconds(5), this, &PendingSnapshot::Timeout);
  }

  static void Capture(content::WebContents* contents,
                      int chars,
                      int elements,
                      CommandCallback callback) {
    if (!CanInspect(contents)) {
      std::move(callback).Run(base::unexpected(std::string(
          "snapshot requires an HTTP or HTTPS page without WebUI bindings")));
      return;
    }
    PageCommand::Evaluate(contents, SnapshotScript(chars, elements),
                          /*await_promise=*/false, /*user_gesture=*/false,
                          base::Milliseconds(kDefaultTimeoutMs),
                          base::BindOnce(&OnSnapshot, std::move(callback)));
  }

  void DOMContentLoaded(content::RenderFrameHost* frame) override {
    if (frame == web_contents()->GetPrimaryMainFrame()) {
      Ready();
    }
  }

  void DidStopLoading() override { Ready(); }

  CommandCallback TakeCallback() {
    Observe(nullptr);
    timer_.Stop();
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
    return std::move(callback_);
  }

  void Ready() {
    content::WebContents* contents = web_contents();
    if (OpeningPage(contents)) {
      return;
    }
    if (contents->IsBeingDestroyed()) {
      Closed();
      return;
    }
    Capture(contents, chars_, elements_, TakeCallback());
  }

  void WebContentsDestroyed() override { Closed(); }

  void Closed() {
    TakeCallback().Run(base::unexpected(
        std::string("The tab closed before its page was ready")));
  }

  void Timeout() {
    TakeCallback().Run(base::unexpected(std::string(
        "The page is still opening. Try another snapshot shortly.")));
  }

  const int chars_;
  const int elements_;
  CommandCallback callback_;
  base::OneShotTimer timer_;
};

}  // namespace

void RunPageEval(Profile* profile,
                 const base::DictValue& params,
                 CommandCallback callback) {
  base::expected<content::WebContents*, std::string> contents =
      TabContents(profile, params, "eval");
  if (!contents.has_value()) {
    std::move(callback).Run(base::unexpected(contents.error()));
    return;
  }
  const std::string* expression = params.FindString("expression");
  if (!expression || expression->empty()) {
    std::move(callback).Run(
        base::unexpected(std::string("eval needs an expression")));
    return;
  }
  const int timeout_ms =
      ClampedInt(params, "timeoutMs", kDefaultTimeoutMs, kMaxTimeoutMs);
  PageCommand::Evaluate(*contents, *expression,
                        params.FindBool("awaitPromise").value_or(true),
                        /*user_gesture=*/true, base::Milliseconds(timeout_ms),
                        base::BindOnce(&OnEvaluated, (*contents)->GetWeakPtr(),
                                       std::move(callback)));
}

void RunPageSnapshot(Profile* profile,
                     const base::DictValue& params,
                     CommandCallback callback) {
  base::expected<content::WebContents*, std::string> contents =
      FindContents(profile, params, "snapshot");
  if (!contents.has_value()) {
    std::move(callback).Run(base::unexpected(contents.error()));
    return;
  }
  const int max_chars =
      ClampedInt(params, "maxChars", kDefaultMaxChars, kMaxMaxChars);
  const int max_elements =
      ClampedInt(params, "maxElements", kDefaultMaxElements, kMaxMaxElements);
  PendingSnapshot::Start(*contents, max_chars, max_elements, std::move(callback));
}

namespace {

// A navigation response authorizes the caller to act on the new document.
// Wait for this specific navigation, even when the old tab was already loaded.
class PendingNavigation final : public content::WebContentsObserver {
 public:
  PendingNavigation(content::NavigationHandle& navigation,
                    base::DictValue result,
                    CommandCallback callback)
      : content::WebContentsObserver(navigation.GetWebContents()),
        navigation_id_(navigation.GetNavigationId()),
        result_(std::move(result)),
        callback_(std::move(callback)) {
    timer_.Start(FROM_HERE, base::Seconds(30), this, &PendingNavigation::Timeout);
  }

 private:
  void DidFinishNavigation(content::NavigationHandle* handle) override {
    if (handle->GetNavigationId() != navigation_id_) {
      return;
    }
    if (!handle->HasCommitted() || handle->IsErrorPage() ||
        !handle->GetURL().SchemeIsHTTPOrHTTPS()) {
      Finish(base::unexpected(std::string("Navigation cancelled or failed")));
      return;
    }
    result_.Set("url", handle->GetURL().spec());
    Finish(base::Value(std::move(result_)));
  }

  void WebContentsDestroyed() override {
    Finish(base::unexpected(std::string("Tab closed during navigation")));
  }

  void Timeout() {
    Finish(base::unexpected(std::string("Navigation timed out")));
  }

  void Finish(CommandResult result) {
    Observe(nullptr);
    timer_.Stop();
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
    std::move(callback_).Run(std::move(result));
  }

  const int64_t navigation_id_;
  base::DictValue result_;
  CommandCallback callback_;
  base::OneShotTimer timer_;
};

// Selector lookup and key delivery are separate DevTools calls. Do not
// deliver input to a new document if the first operation navigated the tab.
void ContinueInput(content::WeakDocumentPtr document,
                   base::DictValue params,
                   CommandCallback callback,
                   CommandResult result) {
  if (!result.has_value()) {
    std::move(callback).Run(base::unexpected(result.error()));
    return;
  }
  if (result->GetDict().contains("exceptionDetails") ||
      result->GetDict().FindBoolByDottedPath("result.value") == false) {
    std::move(callback).Run(base::unexpected(
        std::string("Could not select the requested element")));
    return;
  }
  if (params.empty()) {
    std::move(callback).Run(base::Value(base::DictValue()));
    return;
  }
  auto* frame = document.AsRenderFrameHostIfValid();
  if (!frame || !frame->IsInPrimaryMainFrame()) {
    std::move(callback).Run(base::unexpected(
        std::string("The tab navigated before input could be delivered")));
    return;
  }
  RunPageAction(Profile::FromBrowserContext(frame->GetBrowserContext()),
                params, std::move(callback));
}

}  // namespace

void WaitForNavigation(content::NavigationHandle& navigation,
                       base::DictValue result,
                       CommandCallback callback) {
  new PendingNavigation(navigation, std::move(result), std::move(callback));
}

void RunPageAction(Profile* profile,
                   const base::DictValue& params,
                   CommandCallback callback) {
  auto contents = TabContents(profile, params, "pageAction");
  if (!contents.has_value()) {
    std::move(callback).Run(base::unexpected(contents.error()));
    return;
  }
  const auto string_param = [&params](std::string_view field) {
    const std::string* value = params.FindString(field);
    return value ? std::string_view(*value) : std::string_view();
  };
  const std::string_view action = string_param("action");
  std::string_view method;
  base::DictValue args;
  std::optional<base::DictValue> release;
  const auto selector = string_param("selector");
  if ((action == "click" || action == "insertText") && !selector.empty()) {
    // Focus handlers can move focus before a separate Input.insertText
    // reaches the renderer. Check and edit the same element in one turn.
    std::string operation = "el.click(); return true;";
    base::DictValue next;
    if (action == "insertText") {
      const auto text = string_param("text");
      const bool enter = params.FindBool("enter").value_or(false);
      if (text.empty() && !enter) {
        std::move(callback).Run(base::unexpected(std::string("Missing text")));
        return;
      }
      if (enter) {
        next.Set("targetId", string_param("targetId"));
        next.Set("action", "press");
        next.Set("key", "Enter");
      }
      operation = base::StrCat({
          "el.focus(); await Promise.resolve(); "
          "if (document.activeElement !== el) return false; const text = ",
          base::GetQuotedJSONString(text),
          "; if (text && !document.execCommand('insertText',false,text)) "
          "return false; await Promise.resolve(); "
          "return document.activeElement === el;"});
    }
    PageCommand::Evaluate(
        *contents,
        base::StrCat({"(async () => { const el = document.querySelector(",
                      base::GetQuotedJSONString(selector),
                      "); if (!el) return false; "
                      "el.scrollIntoView({block:'center'}); ",
                      operation, " })()"}),
        /*await_promise=*/true, /*user_gesture=*/true,
        base::Milliseconds(kDefaultTimeoutMs),
        base::BindOnce(&ContinueInput,
                       (*contents)->GetPrimaryMainFrame()->GetWeakDocumentPtr(),
                       std::move(next), std::move(callback)));
    return;
  }
  if (action == "navigate") {
    const GURL url(string_param("url"));
    if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
      std::move(callback).Run(base::unexpected(
          std::string("navigate requires an HTTP or HTTPS URL")));
      return;
    }
    // Navigating can detach a DevTools client before Page.navigate replies.
    content::NavigationController::LoadURLParams load(url);
    auto navigation = (*contents)->GetController().LoadURLWithParams(load);
    if (!navigation) {
      std::move(callback).Run(base::unexpected(
          std::string("The tab could not start navigating")));
      return;
    }
    base::DictValue result;
    result.Set("tabId", string_param("targetId"));
    WaitForNavigation(*navigation, std::move(result), std::move(callback));
    return;
  } else if (action == "scroll") {
    method = "Input.dispatchMouseEvent";
    args.Set("type", "mouseWheel");
    args.Set("x", params.FindDouble("x").value_or(0));
    args.Set("y", params.FindDouble("y").value_or(0));
    args.Set("deltaX", params.FindDouble("deltaX").value_or(0));
    args.Set("deltaY", params.FindDouble("deltaY").value_or(600));
  } else if (action == "screenshot") {
    method = "Page.captureScreenshot";
    args.Set("format", "png");
  } else if (action == "attention") {
    method = "Page.bringToFront";
  } else if (action == "insertText") {
    const std::string_view text = string_param("text");
    if (params.FindBool("enter").value_or(false)) {
      base::DictValue next;
      next.Set("targetId", string_param("targetId"));
      next.Set("action", "press");
      next.Set("key", "Enter");
      if (text.empty()) {
        RunPageAction(profile, next, std::move(callback));
        return;
      }
      callback = base::BindOnce(
          &ContinueInput,
          (*contents)->GetPrimaryMainFrame()->GetWeakDocumentPtr(),
          std::move(next), std::move(callback));
    }
    if (text.empty()) {
      std::move(callback).Run(
          base::unexpected(std::string("insertText needs non-empty text")));
      return;
    }
    method = "Input.insertText";
    args.Set("text", text);
  } else if (action == "click") {
    const auto x = params.FindDouble("x");
    const auto y = params.FindDouble("y");
    if (!x || !y || *x < 0 || *y < 0) {
      std::move(callback).Run(base::unexpected(std::string(
          "click needs non-negative viewport coordinates x and y")));
      return;
    }
    method = "Input.dispatchMouseEvent";
    args.Set("x", *x);
    args.Set("y", *y);
    args.Set("button", "left");
    args.Set("clickCount", 1);
    release = args.Clone();
    args.Set("type", "mousePressed");
    args.Set("buttons", 1);
    release->Set("type", "mouseReleased");
    release->Set("buttons", 0);
  } else if (action == "press") {
    std::string_view name = string_param("key");
    if (name == "Space") {
      name = " ";
    }
    const ui::DomKey dom_key = ui::KeycodeConverter::KeyStringToDomKey(name);
    const ui::DomCode code = ui::UsLayoutDomKeyToDomCode(dom_key);
    const auto vkey = ui::DomCodeToUsLayoutNonLocatedKeyboardCode(code);
    if (vkey == ui::VKEY_UNKNOWN || !std::ranges::all_of(name, [](char c) {
          return base::IsAsciiPrintable(c);
        })) {
      std::move(callback).Run(base::unexpected(
          std::string("press needs a supported key such as Enter or Tab")));
      return;
    }
    method = "Input.dispatchKeyEvent";
    args.Set("key", name);
    args.Set("code", ui::KeycodeConverter::DomCodeToCodeString(code));
    args.Set("windowsVirtualKeyCode", static_cast<int>(vkey));
    release = args.Clone();
    release->Set("type", "keyUp");
    if (dom_key == ui::DomKey::ENTER || name.size() == 1) {
      args.Set("type", "keyDown");
      args.Set("text", dom_key == ui::DomKey::ENTER ? "\r" : name);
    } else {
      args.Set("type", "rawKeyDown");
    }
  } else {
    std::move(callback).Run(
        base::unexpected(std::string("Unknown pageAction action")));
    return;
  }
  PageCommand::Start(
      *contents, method, std::move(args), base::Milliseconds(kDefaultTimeoutMs),
      base::BindOnce(&OnAction, std::move(callback)), std::move(release));
}

}  // namespace squishy_sync
