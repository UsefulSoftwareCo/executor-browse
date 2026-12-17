// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_AUTOCOMPLETE_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_AUTOCOMPLETE_BRIDGE_H_

#include <memory>
#include <string>

#include "base/containers/flat_set.h"
#include "base/containers/lru_cache.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/task/cancelable_task_tracker.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "components/omnibox/browser/autocomplete_controller.h"
#include "url/gurl.h"

namespace favicon_base {
struct FaviconImageResult;
}

namespace squishy_shell {

class SquishyShellHost;

// autocomplete.query / autocomplete.stop: Chromium's own omnibox
// AutocompleteController (history, bookmarks, search suggestions, open tabs,
// keywords) for the shell's omnibox.
//
// A query answers as soon as the controller's synchronous pass finishes, inside
// `AutocompleteController::Start()`: history, bookmarks, open tabs, inline
// autocompletion and the what-you-typed match. Later changes to the active
// query (asynchronous search suggestions, favicons read from the profile's
// favicon database) arrive as coalesced `AutocompleteUpdated` events until the
// next query or `autocomplete.stop`.
class AutocompleteBridge : public BridgeModule,
                           public AutocompleteController::Observer {
 public:
  explicit AutocompleteBridge(SquishyShellHost& host);
  AutocompleteBridge(const AutocompleteBridge&) = delete;
  AutocompleteBridge& operator=(const AutocompleteBridge&) = delete;
  ~AutocompleteBridge() override;

  // BridgeModule:
  void RegisterMethods(MethodTable& methods) override;

  // AutocompleteController::Observer:
  void OnResultChanged(AutocompleteController* controller,
                       bool default_match_changed) override;

 private:
  void Query(const base::DictValue& params, RpcCallback callback);
  void StopQuery(const base::DictValue& params, RpcCallback callback);
  AutocompleteController* controller();

  // `{ queryId, input, matches, done }` for the controller's published result.
  // Attaches cached favicons and requests the missing ones.
  base::DictValue Snapshot();
  base::DictValue MatchToDict(const AutocompleteMatch& match);

  // Posts one `AutocompleteUpdated` for the active query; repeated requests
  // before it runs coalesce into it.
  void ScheduleUpdate();
  void EmitUpdate();
  void CancelUpdate();

  void RequestFavicon(const GURL& page_url);
  void OnFavicon(const GURL& page_url,
                 const favicon_base::FaviconImageResult& result);

  const raw_ref<SquishyShellHost> host_;
  std::unique_ptr<AutocompleteController> controller_;

  // The active query: `query_id_` increases with every query; `active_` is
  // false before the first query and after `autocomplete.stop`.
  int query_id_ = 0;
  bool active_ = false;
  std::string current_input_;
  // True inside `controller()->Start()`, whose synchronous pass the RPC answer
  // already carries.
  bool starting_ = false;

  // Page URL -> PNG data URL, for favicons the profile has cached.
  base::LRUCache<GURL, std::string> favicons_;
  base::flat_set<GURL> favicon_requests_;
  base::CancelableTaskTracker favicon_tracker_;

  base::WeakPtrFactory<AutocompleteBridge> update_weak_factory_{this};
  base::WeakPtrFactory<AutocompleteBridge> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_AUTOCOMPLETE_BRIDGE_H_
