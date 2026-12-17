// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_INSPECTOR_REPLAY_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_INSPECTOR_REPLAY_BRIDGE_H_

#include <map>
#include <string>

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"

namespace content {
class WebContents;
}  // namespace content

namespace squishy_shell {

class SquishyShellHost;

// inspector.startElementPicker / cancelElementPicker: DevTools' own element
// picker (Overlay.setInspectMode) in a tab; the picked element comes back as
// a selector, its outer HTML, text, rect and a screenshot of it.
// consoleErrors is always empty: this build keeps no console history.
//
// replay.getRecent: this build has no replay recorder (the Executor feedback
// patches are not in the vanilla-Chromium stack), so it answers
// {events: [{type: "replay", state: "unavailable"}]}.
class InspectorReplayBridge : public BridgeModule {
 public:
  explicit InspectorReplayBridge(SquishyShellHost& host);
  InspectorReplayBridge(const InspectorReplayBridge&) = delete;
  InspectorReplayBridge& operator=(const InspectorReplayBridge&) = delete;
  ~InspectorReplayBridge() override;

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

 private:
  struct Picker {
    Picker();
    Picker(Picker&&);
    Picker& operator=(Picker&&);
    ~Picker();
    base::WeakPtr<content::WebContents> contents;
    RpcCallback callback;
  };

  void StartElementPicker(const base::DictValue& params, RpcCallback callback);
  void CancelElementPicker(const base::DictValue& params, RpcCallback callback);
  void GetRecent(const base::DictValue& params, RpcCallback callback);

  void OnPickerEvent(const std::string& tab_id,
                     const std::string& method,
                     const base::DictValue& params);
  void OnNodePicked(const std::string& tab_id, int backend_node_id);
  void OnNodeResolved(const std::string& tab_id, RpcResult result);
  void OnNodeDescribed(const std::string& tab_id, RpcResult result);
  void OnScreenshot(const std::string& tab_id,
                    base::DictValue picked,
                    RpcResult result);
  void Finish(const std::string& tab_id, RpcResult result);

  const raw_ref<SquishyShellHost> host_;
  std::map<std::string, Picker> pickers_;
  base::WeakPtrFactory<InspectorReplayBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_INSPECTOR_REPLAY_BRIDGE_H_
