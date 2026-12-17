// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_BRIDGE_H_

#include <optional>
#include <set>
#include <string>

#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "url/origin.h"

namespace content {
class DevToolsAgentHost;
class WebContents;
}  // namespace content

namespace squishy_shell {

// window.__malleableShell for one shell WebContents (Layer 0, Layer 2 or a
// pane's titlebar), over a private DevTools session on its page target:
//
//  - Runtime.addBinding installs __malleableShellSend, and
//    Page.addScriptToEvaluateOnNewDocument the bridge script, which defines
//    window.__malleableShell = {invoke(method, params), subscribe(listener)}
//    in the top frame of a document of the trusted origin only;
//  - a call arrives as Runtime.bindingCalled. It is honoured only from the
//    default execution context of the WebContents' main frame while that
//    context's origin is the trusted (shell) origin: an iframe, another origin
//    the shell navigated to, or an isolated world gets no answer;
//  - replies and events go back with Runtime.evaluate in that same context.
//
// Arbitrary web pages never get the API: tabs are not shell WebContents, and
// the origin check above covers what a shell page itself embeds.
class ShellBridge : public content::DevToolsAgentHostClient {
 public:
  class Delegate {
   public:
    virtual ~Delegate() = default;
    // A trusted call; `callback` answers the page's Promise.
    virtual void OnShellInvoke(ShellBridge* bridge,
                               const std::string& method,
                               base::DictValue params,
                               RpcCallback callback) = 0;
    // The trusted main-world context appeared (the shell page loaded).
    virtual void OnShellReady(ShellBridge* bridge) {}
  };

  ShellBridge(Delegate* delegate,
              content::WebContents* web_contents,
              const url::Origin& trusted_origin);
  ShellBridge(const ShellBridge&) = delete;
  ShellBridge& operator=(const ShellBridge&) = delete;
  ~ShellBridge() override;

  // Attaches the session and installs the binding and the script. Call before
  // the first navigation so the very first document gets the API.
  bool Attach();

  // Sends an event to the page's subscribers ({_tag, ...}).
  void SendEvent(const base::DictValue& event);

  base::WeakPtr<ShellBridge> GetWeakPtr() { return weak_factory_.GetWeakPtr(); }
  void ResetContext();
  void AfterReply(base::OnceClosure callback);
  bool ready() const { return main_context_id_.has_value(); }

  // Whether a renderer has acknowledged the binding and the script, so the
  // next document of the WebContents gets the API before its first script.
  bool installed() const { return installed_; }
  // Runs `callback` once installed() (right away if it is).
  void OnInstalled(base::OnceClosure callback);

  // The bridge script, for tests and documentation.
  static std::string BuildScript(const url::Origin& trusted_origin);

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override;
  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override;
  bool MayAttachToURL(const GURL& url, bool is_webui) override;
  std::string GetTypeForMetrics() override;

 private:
  int SendCommand(std::string_view method, base::DictValue params);
  int Deliver(const base::DictValue& message);
  void Flush();
  int last_reply_ = 0;
  int flush_id_ = 0;
  base::OnceClosure on_flush_;
  base::OneShotTimer flush_timeout_;
  void OnBindingCalled(const base::DictValue& params);
  void OnContextCreated(const base::DictValue& params);
  void Reply(int call_id, int context_id, RpcResult result);

  const raw_ptr<Delegate> delegate_;
  const raw_ptr<content::WebContents> web_contents_;
  const url::Origin trusted_origin_;
  scoped_refptr<content::DevToolsAgentHost> agent_host_;
  int next_command_id_ = 1;
  // The setup commands still unacknowledged.
  std::set<int> pending_setup_;
  bool installed_ = false;
  base::OnceClosure on_installed_;
  // The trusted context: the main frame's default world on the shell origin.
  std::optional<int> main_context_id_;
  base::WeakPtrFactory<ShellBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_BRIDGE_H_
