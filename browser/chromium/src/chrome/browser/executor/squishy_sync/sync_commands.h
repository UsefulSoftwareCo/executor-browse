// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_COMMANDS_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_COMMANDS_H_

#include <string>

#include "base/functional/callback_forward.h"
#include "base/types/expected.h"
#include "base/values.h"

class Profile;

namespace squishy_sync {

using CommandCallback =
    base::OnceCallback<void(base::expected<base::Value, std::string>)>;

// Runs one hub CommandRequest against `profile` (regular) and answers with
// its result or an error message. `callback` may run synchronously.
//
//   browser_open_tab            { url, contextId?, active? }
//                        -> { tabId, url, title, contextId }
//   browser_list_tabs           { contextId? }
//                        -> { tabs: [{ tabId, url, title, contextId, active }] }
//   browser_close_tab           { tabId } -> { ok: true }
//   contextFetch       { contextId, url, method?, headers?, body? }
//                        -> { status, url, headers: [{ name, value }], body,
//                             bodyBase64 }
//   getContextStorage  { contextId, origin } -> { origin, items }
//   setContextStorage  { contextId, origin, items } -> { ok: true }
//   oauthFlow          see oauth_flow.h
//   browser_eval, browser_snapshot, browser_action, browser_screenshot
//     use tabId or the only web tab in the selected Space.
//
// tabId is the tab's CDP page target id; contextId "default" is the
// profile's own partition.
void RunSyncCommand(Profile* profile,
                    const std::string& method,
                    base::DictValue params,
                    CommandCallback callback);

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_COMMANDS_H_
