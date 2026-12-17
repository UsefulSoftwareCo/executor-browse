// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/cdp_bridge.h"

#include <utility>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/string_util.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/executor/private_cdp_client.h"
#include "chrome/browser/ui/views/squishy_shell/shell_assets.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/web_contents.h"
namespace squishy_shell {
namespace {
// Browser-wide CDP and file access would let a UI fork attach to private
// targets, observe their traffic or read the launcher's files.
bool TabOnly() {
  return ShellAssets::Get().packaged || !ShellAssets::Get().bundled.empty();
}
}  // namespace

// One private DevTools session on one target.
class CdpBridge::Session : public content::DevToolsAgentHostClient {
 public:
  Session(CdpBridge* owner, std::string tab_id)
      : owner_(owner), tab_id_(std::move(tab_id)) {}
  Session(const Session&) = delete;
  Session& operator=(const Session&) = delete;
  ~Session() override {
    if (agent_host_) {
      agent_host_->DetachClient(this);
    }
    if (!TabOnly()) {
      executor::UnregisterPrivateCdpClient(this);
    }
    for (auto& [id, callback] : pending_) {
      std::move(callback).Run(Error("The DevTools session closed"));
    }
  }

  bool Attach(scoped_refptr<content::DevToolsAgentHost> agent_host) {
    // Before AttachClient(): the Executor domain gate is evaluated in it.
    if (!TabOnly()) {
      executor::RegisterPrivateCdpClient(this);
    }
    if (!agent_host->AttachClient(this)) {
      return false;
    }
    agent_host_ = std::move(agent_host);
    return true;
  }

  void Send(const std::string& method,
            base::DictValue params,
            RpcCallback callback) {
    const int id = next_id_++;
    pending_[id] = std::move(callback);
    base::DictValue command;
    command.Set("id", id);
    command.Set("method", method);
    command.Set("params", std::move(params));
    std::string json;
    base::JSONWriter::Write(command, &json);
    agent_host_->DispatchProtocolMessage(this, base::as_byte_span(json));
  }

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override {
    std::optional<base::Value> parsed = base::JSONReader::Read(
        std::string_view(reinterpret_cast<const char*>(message.data()),
                         message.size()),
        base::JSON_PARSE_CHROMIUM_EXTENSIONS);
    if (!parsed || !parsed->is_dict()) {
      return;
    }
    base::DictValue& dict = parsed->GetDict();
    if (std::optional<int> id = dict.FindInt("id")) {
      auto it = pending_.find(*id);
      if (it == pending_.end()) {
        return;
      }
      RpcCallback callback = std::move(it->second);
      pending_.erase(it);
      if (const base::DictValue* error = dict.FindDict("error")) {
        const std::string* text = error->FindString("message");
        std::move(callback).Run(Error(text ? *text : "CDP error"));
        return;
      }
      base::Value* result = dict.Find("result");
      std::move(callback).Run(
          Ok(result ? std::move(*result) : base::Value(base::DictValue())));
      return;
    }
    const std::string* method = dict.FindString("method");
    if (!method) {
      return;
    }
    const base::DictValue* params = dict.FindDict("params");
    owner_->OnSessionEvent(tab_id_, *method,
                           params ? params->Clone() : base::DictValue());
  }

  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override {
    agent_host_ = nullptr;
    // Posted: the owner deletes this session.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&CdpBridge::OnSessionClosed,
                                  owner_->weak_factory_.GetWeakPtr(), tab_id_));
  }

  bool MayAttachToURL(const GURL& url, bool is_webui) override {
    return !TabOnly() ||
           (!is_webui && (url.SchemeIsHTTPOrHTTPS() || url.IsAboutBlank()));
  }
  bool IsTrusted() override { return !TabOnly(); }
  bool AllowUnsafeOperations() override { return !TabOnly(); }
  bool MayReadLocalFiles() override { return !TabOnly(); }
  bool MayWriteLocalFiles() override { return !TabOnly(); }
  // The shell is the person's own browser UI: its key events may run browser
  // and shell shortcuts like the person's keyboard does.
  bool MaySendInputEventsToBrowser() override { return true; }
  std::string GetTypeForMetrics() override { return "Other"; }

 private:
  const raw_ptr<CdpBridge> owner_;
  const std::string tab_id_;
  scoped_refptr<content::DevToolsAgentHost> agent_host_;
  int next_id_ = 1;
  std::map<int, RpcCallback> pending_;
};

CdpBridge::CdpBridge(SquishyShellHost& host) : host_(host) {}

CdpBridge::~CdpBridge() = default;

void CdpBridge::RegisterMethods(MethodTable& methods) {
  methods.Add("cdp.send", base::BindRepeating(&CdpBridge::Send,
                                              weak_factory_.GetWeakPtr()));
  methods.Add("cdp.subscribe", base::BindRepeating(&CdpBridge::Subscribe,
                                                   weak_factory_.GetWeakPtr()));
  methods.Add(
      "cdp.unsubscribe",
      base::BindRepeating(&CdpBridge::Unsubscribe, weak_factory_.GetWeakPtr()));
}

base::expected<CdpBridge::Session*, std::string> CdpBridge::GetSession(
    const std::string& tab_id) {
  auto it = sessions_.find(tab_id);
  if (it != sessions_.end()) {
    return it->second.get();
  }
  scoped_refptr<content::DevToolsAgentHost> agent_host;
  if (tab_id.empty() && TabOnly()) {
    return base::unexpected(
        std::string("Browser CDP is unavailable to a packaged shell"));
  }
  if (tab_id.empty()) {
    agent_host = content::DevToolsAgentHost::CreateForBrowser(
        /*tethering_task_runner=*/nullptr,
        content::DevToolsAgentHost::CreateServerSocketCallback());
  } else {
    base::DictValue lookup;
    lookup.Set("tabId", tab_id);
    ASSIGN_OR_RETURN(tabs::TabInterface * tab, TabsBridge::FindTab(lookup));
    agent_host = content::DevToolsAgentHost::GetOrCreateFor(tab->GetContents());
  }
  auto session = std::make_unique<Session>(this, tab_id);
  if (!agent_host || !session->Attach(std::move(agent_host))) {
    return base::unexpected(std::string("Cannot attach to the target"));
  }
  Session* raw = session.get();
  sessions_[tab_id] = std::move(session);
  return raw;
}

void CdpBridge::OnSessionClosed(const std::string& tab_id) {
  sessions_.erase(tab_id);
  subscriptions_.erase(tab_id);
}

void CdpBridge::OnSessionEvent(const std::string& tab_id,
                               const std::string& method,
                               const base::DictValue& params) {
  auto sink = sinks_.find(tab_id);
  if (sink != sinks_.end()) {
    sink->second.Run(method, params);
  }
  auto subscribed = subscriptions_.find(tab_id);
  if (subscribed == subscriptions_.end()) {
    return;
  }
  const std::string domain = method.substr(0, method.find('.'));
  if (!subscribed->second.contains(domain)) {
    return;
  }
  base::DictValue event;
  if (!tab_id.empty()) {
    event.Set("tabId", tab_id);
  }
  event.Set("method", method);
  event.Set("params", params.Clone());
  host_->Emit("CdpEvent", std::move(event));
}

void CdpBridge::SendCommand(const std::string& tab_id,
                            const std::string& method,
                            base::DictValue params,
                            RpcCallback callback) {
  base::expected<Session*, std::string> session = GetSession(tab_id);
  if (!session.has_value()) {
    std::move(callback).Run(Error(session.error()));
    return;
  }
  (*session)->Send(method, std::move(params), std::move(callback));
}

void CdpBridge::SetEventSink(const std::string& tab_id, EventSink sink) {
  if (sink) {
    sinks_[tab_id] = std::move(sink);
  } else {
    sinks_.erase(tab_id);
  }
}

void CdpBridge::Send(const base::DictValue& params, RpcCallback callback) {
  const std::string tab_id = OptString(params, "tabId").value_or("");
  ASSIGN_OR_RETURN(std::string method, ReqString(params, "method"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  if (TabOnly() &&
      (method.starts_with("Target.") || method.starts_with("Browser.") ||
       method.starts_with("Executor."))) {
    std::move(callback).Run(Error("Only tab-scoped CDP is available"));
    return;
  }
  base::DictValue command_params;
  if (const base::DictValue* given = params.FindDict("params")) {
    command_params = given->Clone();
  }
  SendCommand(tab_id, method, std::move(command_params), std::move(callback));
}

void CdpBridge::Subscribe(const base::DictValue& params, RpcCallback callback) {
  const std::string tab_id = OptString(params, "tabId").value_or("");
  ASSIGN_OR_RETURN(std::string domain, ReqString(params, "domain"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  base::expected<Session*, std::string> session = GetSession(tab_id);
  if (!session.has_value()) {
    std::move(callback).Run(Error(session.error()));
    return;
  }
  subscriptions_[tab_id].insert(domain);
  std::move(callback).Run(Ok());
}

void CdpBridge::Unsubscribe(const base::DictValue& params,
                            RpcCallback callback) {
  const std::string tab_id = OptString(params, "tabId").value_or("");
  ASSIGN_OR_RETURN(std::string domain, ReqString(params, "domain"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  auto it = subscriptions_.find(tab_id);
  if (it != subscriptions_.end()) {
    it->second.erase(domain);
  }
  std::move(callback).Run(Ok());
}

}  // namespace squishy_shell
