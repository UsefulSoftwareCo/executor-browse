// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/inspector_replay_bridge.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "chrome/browser/ui/views/squishy_shell/cdp_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"

namespace squishy_shell {

namespace {

// Describes the picked element, in the page's main world.
constexpr char kDescribeElement[] = R"JS(function() {
  const el = this;
  const cssEscape = (s) => (globalThis.CSS && CSS.escape) ? CSS.escape(s) : s;
  const selectorOf = (node) => {
    if (!(node instanceof Element)) return "";
    if (node.id) return "#" + cssEscape(node.id);
    const parts = [];
    for (let e = node; e && e.nodeType === 1 && parts.length < 8;
         e = e.parentElement) {
      if (e.id) { parts.unshift("#" + cssEscape(e.id)); break; }
      let part = e.localName;
      const parent = e.parentElement;
      if (parent) {
        const same = [...parent.children].filter(c => c.localName === e.localName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(e) + 1) + ")";
      }
      parts.unshift(part);
    }
    return parts.join(" > ");
  };
  const r = el.getBoundingClientRect();
  return {
    selector: selectorOf(el),
    outerHTML: (el.outerHTML || "").slice(0, 20000),
    text: (el.innerText || el.textContent || "").slice(0, 5000),
    rect: {x: Math.round(r.left), y: Math.round(r.top),
           width: Math.round(r.width), height: Math.round(r.height)},
    page: {x: r.left + scrollX, y: r.top + scrollY,
           width: r.width, height: r.height},
  };
})JS";

}  // namespace

InspectorReplayBridge::Picker::Picker() = default;
InspectorReplayBridge::Picker::Picker(Picker&&) = default;
InspectorReplayBridge::Picker& InspectorReplayBridge::Picker::operator=(
    Picker&&) = default;
InspectorReplayBridge::Picker::~Picker() = default;

InspectorReplayBridge::InspectorReplayBridge(SquishyShellHost& host)
    : host_(host) {}

InspectorReplayBridge::~InspectorReplayBridge() {
  std::map<std::string, Picker> pickers;
  pickers.swap(pickers_);
  for (auto& [tab_id, picker] : pickers) {
    if (picker.callback) {
      std::move(picker.callback)
          .Run(Ok(base::DictValue().Set("cancelled", true)));
    }
  }
}

void InspectorReplayBridge::RegisterMethods(MethodTable& methods) {
  methods.Add("inspector.startElementPicker",
              base::BindRepeating(&InspectorReplayBridge::StartElementPicker,
                                  weak_factory_.GetWeakPtr()));
  methods.Add("inspector.cancelElementPicker",
              base::BindRepeating(&InspectorReplayBridge::CancelElementPicker,
                                  weak_factory_.GetWeakPtr()));
  methods.Add("replay.getRecent",
              base::BindRepeating(&InspectorReplayBridge::GetRecent,
                                  weak_factory_.GetWeakPtr()));
}

void InspectorReplayBridge::StartElementPicker(const base::DictValue& params,
                                               RpcCallback callback) {
  ASSIGN_OR_RETURN(tabs::TabInterface * tab, TabsBridge::FindTab(params),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  const std::string tab_id = TabsBridge::IdOf(tab);
  // One picker per tab: a new one cancels the old.
  Finish(tab_id, Ok(base::DictValue().Set("cancelled", true)));
  Picker picker;
  picker.contents = tab->GetContents()->GetWeakPtr();
  picker.callback = std::move(callback);
  pickers_[tab_id] = std::move(picker);

  CdpBridge& cdp = host_->cdp();
  cdp.SetEventSink(tab_id,
                   base::BindRepeating(&InspectorReplayBridge::OnPickerEvent,
                                       weak_factory_.GetWeakPtr(), tab_id));
  cdp.SendCommand(tab_id, "DOM.enable", base::DictValue(), base::DoNothing());
  cdp.SendCommand(tab_id, "Overlay.enable", base::DictValue(),
                  base::DoNothing());
  base::DictValue highlight;
  highlight.Set("showInfo", true);
  highlight.Set("showStyles", true);
  highlight.Set("contentColor",
                base::DictValue().Set("r", 111).Set("g", 168).Set("b", 220).Set(
                    "a", 0.55));
  highlight.Set("paddingColor",
                base::DictValue().Set("r", 147).Set("g", 196).Set("b", 125).Set(
                    "a", 0.45));
  highlight.Set("marginColor",
                base::DictValue().Set("r", 246).Set("g", 178).Set("b", 107).Set(
                    "a", 0.45));
  cdp.SendCommand(tab_id, "Overlay.setInspectMode",
                  base::DictValue()
                      .Set("mode", "searchForNode")
                      .Set("highlightConfig", std::move(highlight)),
                  base::BindOnce(
                      [](base::WeakPtr<InspectorReplayBridge> self,
                         std::string tab_id, RpcResult result) {
                        if (self && !result.has_value()) {
                          self->Finish(tab_id, Error(result.error()));
                        }
                      },
                      weak_factory_.GetWeakPtr(), tab_id));
  // The picker focuses the page, so hover and click reach it.
  host_->FocusTab(tab);
}

void InspectorReplayBridge::CancelElementPicker(const base::DictValue& params,
                                                RpcCallback callback) {
  ASSIGN_OR_RETURN(tabs::TabInterface * tab, TabsBridge::FindTab(params),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  Finish(TabsBridge::IdOf(tab), Ok(base::DictValue().Set("cancelled", true)));
  std::move(callback).Run(Ok());
}

void InspectorReplayBridge::OnPickerEvent(const std::string& tab_id,
                                          const std::string& method,
                                          const base::DictValue& params) {
  if (!pickers_.contains(tab_id)) {
    return;
  }
  if (method == "Overlay.inspectNodeRequested") {
    if (std::optional<int> node = params.FindInt("backendNodeId")) {
      OnNodePicked(tab_id, *node);
    }
  } else if (method == "Overlay.inspectModeCanceled") {
    Finish(tab_id, Ok(base::DictValue().Set("cancelled", true)));
  }
}

void InspectorReplayBridge::OnNodePicked(const std::string& tab_id,
                                         int backend_node_id) {
  CdpBridge& cdp = host_->cdp();
  cdp.SendCommand(tab_id, "Overlay.setInspectMode",
                  base::DictValue()
                      .Set("mode", "none")
                      .Set("highlightConfig", base::DictValue()),
                  base::DoNothing());
  cdp.SendCommand(tab_id, "DOM.resolveNode",
                  base::DictValue().Set("backendNodeId", backend_node_id),
                  base::BindOnce(&InspectorReplayBridge::OnNodeResolved,
                                 weak_factory_.GetWeakPtr(), tab_id));
}

void InspectorReplayBridge::OnNodeResolved(const std::string& tab_id,
                                           RpcResult result) {
  const std::string* object_id =
      result.has_value() && result->is_dict()
          ? result->GetDict().FindStringByDottedPath("object.objectId")
          : nullptr;
  if (!object_id) {
    Finish(tab_id, Error("The picked element is gone"));
    return;
  }
  host_->cdp().SendCommand(
      tab_id, "Runtime.callFunctionOn",
      base::DictValue()
          .Set("objectId", *object_id)
          .Set("functionDeclaration", kDescribeElement)
          .Set("returnByValue", true),
      base::BindOnce(&InspectorReplayBridge::OnNodeDescribed,
                     weak_factory_.GetWeakPtr(), tab_id));
}

void InspectorReplayBridge::OnNodeDescribed(const std::string& tab_id,
                                            RpcResult result) {
  const base::DictValue* value =
      result.has_value() && result->is_dict()
          ? result->GetDict().FindDictByDottedPath("result.value")
          : nullptr;
  if (!value) {
    Finish(tab_id, Error("The picked element could not be described"));
    return;
  }
  base::DictValue picked;
  picked.Set("cancelled", false);
  for (const char* key : {"selector", "outerHTML", "text"}) {
    if (const std::string* field = value->FindString(key)) {
      picked.Set(key, *field);
    }
  }
  if (const base::DictValue* rect = value->FindDict("rect")) {
    picked.Set("rect", rect->Clone());
  }
  const base::DictValue* page = value->FindDict("page");
  if (!page || page->FindDouble("width").value_or(0) <= 0 ||
      page->FindDouble("height").value_or(0) <= 0) {
    OnScreenshot(tab_id, std::move(picked), Error("empty element"));
    return;
  }
  base::DictValue clip = page->Clone();
  clip.Set("scale", 1.0);
  host_->cdp().SendCommand(
      tab_id, "Page.captureScreenshot",
      base::DictValue()
          .Set("format", "png")
          .Set("clip", std::move(clip))
          .Set("captureBeyondViewport", true),
      base::BindOnce(&InspectorReplayBridge::OnScreenshot,
                     weak_factory_.GetWeakPtr(), tab_id, std::move(picked)));
}

void InspectorReplayBridge::OnScreenshot(const std::string& tab_id,
                                         base::DictValue picked,
                                         RpcResult result) {
  if (result.has_value() && result->is_dict()) {
    if (const std::string* data = result->GetDict().FindString("data")) {
      picked.Set("screenshotDataUrl",
                 base::StrCat({"data:image/png;base64,", *data}));
    }
  }
  // This build keeps no per-tab console history (the Executor feedback
  // patches' RecentEvents are not in the vanilla-Chromium stack).
  picked.Set("consoleErrors", base::ListValue());
  Finish(tab_id, Ok(std::move(picked)));
}

void InspectorReplayBridge::Finish(const std::string& tab_id,
                                   RpcResult result) {
  auto it = pickers_.find(tab_id);
  if (it == pickers_.end()) {
    return;
  }
  RpcCallback callback = std::move(it->second.callback);
  pickers_.erase(it);
  host_->cdp().SetEventSink(tab_id, CdpBridge::EventSink());
  host_->cdp().SendCommand(tab_id, "Overlay.setInspectMode",
                           base::DictValue()
                               .Set("mode", "none")
                               .Set("highlightConfig", base::DictValue()),
                           base::DoNothing());
  if (callback) {
    std::move(callback).Run(std::move(result));
  }
}

void InspectorReplayBridge::GetRecent(const base::DictValue& params,
                                      RpcCallback callback) {
  // This build has no recent-events timeline and no replay recorder (the
  // Executor feedback patches are not in the vanilla-Chromium stack), so it
  // answers as notes/07 specifies for a build without the replay.
  std::move(callback).Run(Ok(base::DictValue().Set(
      "events", base::ListValue().Append(base::DictValue()
                                             .Set("type", "replay")
                                             .Set("state", "unavailable")))));
}

}  // namespace squishy_shell
