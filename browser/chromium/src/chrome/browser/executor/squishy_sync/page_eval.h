// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_PAGE_EVAL_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_PAGE_EVAL_H_

#include "base/values.h"
#include "chrome/browser/executor/squishy_sync/sync_commands.h"

class Profile;

namespace content {
class NavigationHandle;
}

namespace squishy_sync {

// Complete a tab command with the committed URL of this navigation.
void WaitForNavigation(content::NavigationHandle& navigation,
                       base::DictValue result,
                       CommandCallback callback);

// Each /v1/sync page command attaches its own DevTools client to the tab's
// main frame without --remote-debugging-port. It detaches on completion,
// timeout or tab closure. Only HTTP(S) pages without WebUI
// bindings may be attached, including during navigation.

// eval { targetId, expression, awaitPromise? = true, timeoutMs? = 15000 }
//   -> { url, title, type, value?, description? }
//   JavaScript exceptions are returned as command failures.
// timeoutMs is capped at 30000. `value` is absent for undefined; values
// JSON can't hold (NaN, Infinity, -0, bigint) come as `description`. Object
// keys come back sorted (base::Value dictionaries are ordered maps).
void RunPageEval(Profile* profile,
                 const base::DictValue& params,
                 CommandCallback callback);

// snapshot { targetId, maxChars? = 32000, maxElements? = 200 }
//   -> { url, title, text, textLength, truncated,
//        elements: [{ tag, selector, role?, text?, label?, href?, type?,
//                     name?, value?, checked?, disabled? }] }
// `text` is the rendered body text; `elements` the visible links, buttons,
// form fields and ARIA widgets in document order. Password values are never
// read.
void RunPageSnapshot(Profile* profile,
                     const base::DictValue& params,
                     CommandCallback callback);

// pageAction { targetId, action, x?, y?, key?, text? }
//   screenshot -> { data } (base64 PNG of the viewport)
//   click (viewport CSS pixels x, y), press (DOM key), insertText (text)
//   and attention (bring the tab to the front) -> {}
void RunPageAction(Profile* profile,
                   const base::DictValue& params,
                   CommandCallback callback);

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_PAGE_EVAL_H_
