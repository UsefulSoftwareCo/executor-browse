// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shell_bridge.h"

#include <utility>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/strings/strcat.h"
#include "base/task/sequenced_task_runner.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"

namespace squishy_shell {

namespace {

constexpr char kBindingName[] = "__malleableShellSend";

// The bridge script. ORIGIN is replaced by the trusted origin (a JSON string).
constexpr char kScriptTemplate[] = R"JS((() => {
  const ORIGIN = $ORIGIN;
  const SEND = "__malleableShellSend";
  if (globalThis.top !== globalThis || globalThis.location.origin !== ORIGIN ||
      globalThis.__malleableShell) {
    return;
  }
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  const deliver = (message) => {
    if (message && message.event) {
      for (const listener of [...listeners]) {
        try {
          listener(message.event);
        } catch (error) {
          queueMicrotask(() => { throw error; });
        }
      }
      return;
    }
    const call = pending.get(message.id);
    if (!call) {
      return;
    }
    pending.delete(message.id);
    if (Object.prototype.hasOwnProperty.call(message, "error")) {
      call.reject(new Error(message.error));
    } else {
      call.resolve(call.nullable ? message.result : (message.result ?? undefined));
    }
  };
  Object.defineProperty(globalThis, "__malleableShellDeliver", {value: deliver});
  queueMicrotask(() => globalThis.dispatchEvent(new Event("malleableshellready")));
  Object.defineProperty(globalThis, "__malleableShell", {
    value: Object.freeze({
      invoke(method, params) {
        return new Promise((resolve, reject) => {
          if (typeof method !== "string") {
            reject(new TypeError("method must be a string"));
            return;
          }
          const send = globalThis[SEND];
          if (typeof send !== "function") {
            reject(new Error("The Executor Browse shell host is not connected"));
            return;
          }
          const id = nextId++;
          pending.set(id, {resolve, reject, nullable:method==="shellStorage.loadPrefs"});
          send(JSON.stringify({id, method, params: params ?? {}}));
        });
      },
      subscribe(listener) {
        if (typeof listener !== "function") {
          throw new TypeError("listener must be a function");
        }
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    }),
  });
})();)JS";

}  // namespace

ShellBridge::ShellBridge(Delegate* delegate,
                         content::WebContents* web_contents,
                         const url::Origin& trusted_origin)
    : delegate_(delegate),
      web_contents_(web_contents),
      trusted_origin_(trusted_origin) {}

ShellBridge::~ShellBridge() {
  Flush();
  if (agent_host_) {
    agent_host_->DetachClient(this);
  }
}

// static
std::string ShellBridge::BuildScript(const url::Origin& trusted_origin) {
  std::string origin_json;
  base::JSONWriter::Write(base::Value(trusted_origin.Serialize()),
                          &origin_json);
  std::string script = kScriptTemplate;
  const size_t at = script.find("$ORIGIN");
  script.replace(at, sizeof("$ORIGIN") - 1, origin_json);
  return script;
}

bool ShellBridge::Attach() {
  agent_host_ = content::DevToolsAgentHost::GetOrCreateFor(web_contents_);
  if (!agent_host_ || !agent_host_->AttachClient(this)) {
    LOG(ERROR) << "Executor Browse shell: cannot attach the bridge session";
    agent_host_ = nullptr;
    return false;
  }
  SendCommand("Runtime.enable", base::DictValue());
  SendCommand("Page.enable", base::DictValue());
  pending_setup_.insert(SendCommand(
      "Runtime.addBinding", base::DictValue().Set("name", kBindingName)));
  pending_setup_.insert(SendCommand(
      "Page.addScriptToEvaluateOnNewDocument",
      base::DictValue().Set("source", BuildScript(trusted_origin_))));
  return true;
}

void ShellBridge::OnInstalled(base::OnceClosure callback) {
  if (installed_) {
    std::move(callback).Run();
    return;
  }
  on_installed_ = std::move(callback);
}

int ShellBridge::SendCommand(std::string_view method, base::DictValue params) {
  if (!agent_host_) {
    return 0;
  }
  const int id = next_command_id_++;
  base::DictValue command;
  command.Set("id", id);
  command.Set("method", method);
  command.Set("params", std::move(params));
  std::string json;
  base::JSONWriter::Write(command, &json);
  agent_host_->DispatchProtocolMessage(this, base::as_byte_span(json));
  return id;
}

void ShellBridge::SendEvent(const base::DictValue& event) {
  if (!main_context_id_) {
    return;
  }
  Deliver(base::DictValue().Set("event", event.Clone()));
}

// Wait for the renderer to run the reply before destroying its WebContents.
// A crashed or unresponsive renderer cannot prevent stock recovery.
void ShellBridge::AfterReply(base::OnceClosure callback) {
  Flush();
  flush_id_ = last_reply_;
  on_flush_ = std::move(callback);
  flush_timeout_.Start(FROM_HERE, base::Seconds(1), this, &ShellBridge::Flush);
}
void ShellBridge::Flush() {
  flush_timeout_.Stop();
  if (on_flush_) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, std::move(on_flush_));
  }
}
int ShellBridge::Deliver(const base::DictValue& message) {
  if (!main_context_id_) {
    return 0;
  }
  std::string json;
  base::JSONWriter::Write(message, &json);
  return SendCommand(
      "Runtime.evaluate",
      base::DictValue()
          .Set("expression",
               base::StrCat({"globalThis.__malleableShellDeliver && "
                             "globalThis.__malleableShellDeliver(",
                             json, ")"}))
          .Set("contextId", *main_context_id_)
          .Set("silent", true)
          .Set("returnByValue", false));
}

void ShellBridge::DispatchProtocolMessage(
    content::DevToolsAgentHost* agent_host,
    base::span<const uint8_t> message) {
  std::optional<base::Value> parsed = base::JSONReader::Read(
      std::string_view(reinterpret_cast<const char*>(message.data()),
                       message.size()),
      base::JSON_PARSE_CHROMIUM_EXTENSIONS);
  if (!parsed || !parsed->is_dict()) {
    return;
  }
  const base::DictValue& dict = parsed->GetDict();
  const std::string* method = dict.FindString("method");
  if (!method) {
    // A reply to one of our commands.
    const int id = dict.FindInt("id").value_or(-1);
    if (const base::DictValue* error = dict.FindDict("error")) {
      LOG(WARNING) << "Executor Browse shell bridge: command " << id
                   << " failed: " << error->DebugString();
      return;
    }
    if (id == flush_id_) {
      Flush();
    }
    if (pending_setup_.erase(id) && pending_setup_.empty() && !installed_) {
      installed_ = true;
      if (on_installed_) {
        std::move(on_installed_).Run();
      }
    }
    return;
  }
  const base::DictValue* params = dict.FindDict("params");
  if (!params) {
    return;
  }
  if (*method == "Runtime.bindingCalled") {
    OnBindingCalled(*params);
  } else if (*method == "Runtime.executionContextCreated") {
    OnContextCreated(*params);
  } else if (*method == "Runtime.executionContextDestroyed") {
    std::optional<int> id = params->FindInt("executionContextId");
    if (id && main_context_id_ == id) {
      ResetContext();
    }
  } else if (*method == "Runtime.executionContextsCleared") {
    ResetContext();
  }
}

void ShellBridge::ResetContext() {
  // A new renderer can reuse the same numeric context and call IDs.
  main_context_id_.reset();
  weak_factory_.InvalidateWeakPtrs();
}

void ShellBridge::OnContextCreated(const base::DictValue& params) {
  const base::DictValue* context = params.FindDict("context");
  if (!context) {
    return;
  }
  std::optional<int> id = context->FindInt("id");
  const std::string* origin = context->FindString("origin");
  const base::DictValue* aux = context->FindDict("auxData");
  if (!id || !origin || !aux) {
    return;
  }
  const std::string* frame_id = aux->FindString("frameId");
  const bool is_default = aux->FindBool("isDefault").value_or(false);
  content::RenderFrameHost* main_frame = web_contents_->GetPrimaryMainFrame();
  VLOG(1) << "Executor Browse shell bridge: context " << *id << " " << *origin
          << " default=" << is_default;
  if (!is_default || !frame_id || !main_frame ||
      *frame_id != main_frame->GetDevToolsFrameToken().ToString() ||
      *origin != trusted_origin_.Serialize() ||
      main_frame->GetLastCommittedOrigin() != trusted_origin_) {
    return;
  }
  ResetContext();
  main_context_id_ = *id;
  // The document may have started before the session reached its renderer
  // (the very first load of a WebContents): install the API now too. The
  // script does nothing where it already ran.
  SendCommand("Runtime.evaluate",
              base::DictValue()
                  .Set("expression", BuildScript(trusted_origin_))
                  .Set("contextId", *id)
                  .Set("silent", true));
  delegate_->OnShellReady(this);
}

void ShellBridge::OnBindingCalled(const base::DictValue& params) {
  const std::string* name = params.FindString("name");
  const std::string* payload = params.FindString("payload");
  std::optional<int> context_id = params.FindInt("executionContextId");
  if (!name || *name != kBindingName || !payload || !context_id) {
    return;
  }
  // Only the trusted context, and only while its document is still the shell
  // origin's (a same-document history push cannot change the origin; a
  // navigation destroys the context first).
  content::RenderFrameHost* main_frame = web_contents_->GetPrimaryMainFrame();
  if (main_context_id_ != context_id || !main_frame ||
      main_frame->GetLastCommittedOrigin() != trusted_origin_) {
    return;
  }
  std::optional<base::Value> call =
      base::JSONReader::Read(*payload, base::JSON_PARSE_CHROMIUM_EXTENSIONS);
  if (!call || !call->is_dict()) {
    return;
  }
  base::DictValue& dict = call->GetDict();
  std::optional<int> call_id = dict.FindInt("id");
  const std::string* method = dict.FindString("method");
  if (!call_id || !method) {
    return;
  }
  base::DictValue call_params;
  if (base::DictValue* given = dict.FindDict("params")) {
    call_params = std::move(*given);
  }
  delegate_->OnShellInvoke(
      this, *method, std::move(call_params),
      base::BindOnce(&ShellBridge::Reply, weak_factory_.GetWeakPtr(), *call_id,
                     *context_id));
}

void ShellBridge::Reply(int call_id, int context_id, RpcResult result) {
  // The page that asked may be gone.
  if (main_context_id_ != context_id) {
    return;
  }
  base::DictValue message;
  message.Set("id", call_id);
  if (result.has_value()) {
    message.Set("result", std::move(result).value());
  } else {
    message.Set("error", std::move(result).error());
  }
  last_reply_ = Deliver(message);
}

void ShellBridge::AgentHostClosed(content::DevToolsAgentHost* agent_host) {
  agent_host_ = nullptr;
  ResetContext();
}

bool ShellBridge::MayAttachToURL(const GURL& url, bool is_webui) {
  return !is_webui;
}

std::string ShellBridge::GetTypeForMetrics() {
  return "Other";
}

}  // namespace squishy_shell
