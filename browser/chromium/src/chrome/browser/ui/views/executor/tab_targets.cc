// Copyright 2026 The Executor Browser Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/executor/tab_targets.h"

#include "base/memory/scoped_refptr.h"
#include "base/strings/strcat.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/web_contents.h"

namespace executor {

base::expected<tabs::TabInterface*, std::string> FindTabByTargetId(
    const std::string& target_id) {
  scoped_refptr<content::DevToolsAgentHost> host =
      content::DevToolsAgentHost::GetForId(target_id);
  if (!host) {
    return base::unexpected(base::StrCat({"No target ", target_id}));
  }
  const std::string type = host->GetType();
  content::WebContents* contents = host->GetWebContents();
  tabs::TabInterface* tab =
      (type == content::DevToolsAgentHost::kTypePage ||
       type == content::DevToolsAgentHost::kTypeTab) &&
              contents
          ? tabs::TabInterface::MaybeGetFromContents(contents)
          : nullptr;
  if (!tab) {
    return base::unexpected(
        base::StrCat({"Target ", target_id, " is not a browser tab"}));
  }
  return tab;
}

std::string PageTargetIdForTab(tabs::TabInterface* tab) {
  return content::DevToolsAgentHost::GetOrCreateFor(tab->GetContents())
      ->GetId();
}

}  // namespace executor
