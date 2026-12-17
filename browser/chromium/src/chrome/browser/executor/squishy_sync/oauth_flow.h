// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_OAUTH_FLOW_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_OAUTH_FLOW_H_

#include "base/values.h"
#include "chrome/browser/executor/squishy_sync/sync_commands.h"

class Profile;

namespace content {
class NavigationThrottleRegistry;
}  // namespace content

namespace squishy_sync {

// `oauthFlow` CommandRequest: opens `url` in an inactive new window of the
// context, and answers once the provider redirects the tab to `callback.url`.
// The redirect is cancelled by a NavigationThrottle before any request reaches
// the callback host, so the code never touches a local listener, an error page
// or History. Pages are classified in an isolated world; login, CAPTCHA /
// Turnstile and 2FA pages answer NeedsHuman at once and are never touched.
//
//   params { url, contextId?, callback: { url, state },
//            consent?: { origins: [..], labels: [..] } | null,
//            timeoutMs (1000..300000), settleMs (500..30000) }
//   result { outcome: "Redirected", redirectUrl, providerError?, ... }
//        | { outcome: "NeedsHuman", reason, at, title, ... }
//        | { outcome: "StateMismatch" | "Timeout" | "Cancelled", at?, ... }
//        | { outcome: "NavigationFailed", netError, at, ... }
//   where every result also has clicks and elapsedMs.
//
// Bad params are an error reply; every page outcome is an ok reply.
void RunOAuthFlow(Profile* profile,
                  const base::DictValue& params,
                  CommandCallback callback);

// Called for every navigation from CreateAndAddChromeThrottlesForNavigation.
// Adds a throttle only to primary-main-frame navigations of a tab an oauthFlow
// owns, so ordinary browsing pays one pointer lookup.
void MaybeAddOAuthCallbackThrottle(
    content::NavigationThrottleRegistry& registry);

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_OAUTH_FLOW_H_
