// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_CDP_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_CDP_BRIDGE_H_

#include <map>
#include <memory>
#include <set>
#include <string>

#include "base/memory/raw_ref.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "content/public/browser/devtools_agent_host_client.h"

namespace content {
class DevToolsAgentHost;
}  // namespace content

namespace squishy_shell {

class SquishyShellHost;

// cdp.send / cdp.subscribe / cdp.unsubscribe and CdpEvent: raw Chrome
// DevTools Protocol for the shell, on a tab's page target (tabId) or the
// browser target (no tabId) in unbundled development builds only.
// Packaged builds restrict access to web tabs. Development sessions are private
// Executor clients (executor::RegisterPrivateCdpClient), so the browser target
// serves the Executor domain: contexts, contextId cookies and fetch, the UI
// tree.
//
// Each target gets one session per window's shell. Events reach the shell
// only for the domains it subscribed to on that target.
class CdpBridge : public BridgeModule {
 public:
  explicit CdpBridge(SquishyShellHost& host);
  CdpBridge(const CdpBridge&) = delete;
  CdpBridge& operator=(const CdpBridge&) = delete;
  ~CdpBridge() override;

  // Sends one command on the target of `tab_id` (empty: the browser) and
  // answers with its result. For the inspector and other modules too.
  void SendCommand(const std::string& tab_id,
                   const std::string& method,
                   base::DictValue params,
                   RpcCallback callback);

  // Events of a session that no shell subscription asked for go here
  // (inspector element picker).
  using EventSink =
      base::RepeatingCallback<void(const std::string& method,
                                   const base::DictValue& params)>;
  void SetEventSink(const std::string& tab_id, EventSink sink);

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

 private:
  class Session;

  base::expected<Session*, std::string> GetSession(const std::string& tab_id);
  void OnSessionClosed(const std::string& tab_id);
  void OnSessionEvent(const std::string& tab_id,
                      const std::string& method,
                      const base::DictValue& params);

  void Send(const base::DictValue& params, RpcCallback callback);
  void Subscribe(const base::DictValue& params, RpcCallback callback);
  void Unsubscribe(const base::DictValue& params, RpcCallback callback);

  const raw_ref<SquishyShellHost> host_;
  std::map<std::string, std::unique_ptr<Session>> sessions_;
  std::map<std::string, std::set<std::string>> subscriptions_;
  std::map<std::string, EventSink> sinks_;
  base::WeakPtrFactory<CdpBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_CDP_BRIDGE_H_
