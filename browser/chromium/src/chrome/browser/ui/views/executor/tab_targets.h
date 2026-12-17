// Copyright 2026 The Executor Browser Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_EXECUTOR_TAB_TARGETS_H_
#define CHROME_BROWSER_UI_VIEWS_EXECUTOR_TAB_TARGETS_H_

#include <string>

#include "base/types/expected.h"

namespace tabs {
class TabInterface;
}  // namespace tabs

namespace executor {

// The tab of a CDP page target (main-frame host) or tab target, as
// getTabModel, Target.* and Playwright report them. Fails for unknown ids and
// for targets that are not tabs (workers, frames, extension pages, DevTools).
base::expected<tabs::TabInterface*, std::string> FindTabByTargetId(
    const std::string& target_id);

// The page targetId of `tab` (its main-frame host).
std::string PageTargetIdForTab(tabs::TabInterface* tab);

}  // namespace executor

#endif  // CHROME_BROWSER_UI_VIEWS_EXECUTOR_TAB_TARGETS_H_
