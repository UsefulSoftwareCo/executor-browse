// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_EXTENSION_PROMPTS_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_EXTENSION_PROMPTS_H_

#include "base/values.h"
#include "chrome/browser/executor/squishy_sync/sync_commands.h"

class GURL;

namespace content {
class WebContents;
}  // namespace content

namespace squishy_sync {

// What extensions draw over a tab's page, such as a password manager's sign-in
// prompt. It sits in a frame of the extension's, often inside a closed shadow
// root, so page scripts and page snapshots can't see it, and a click by
// position misses it while the tab is out of sight.
//
// The agent never sends code: these run one fixed script in the frame, in an
// isolated world, and send real input to the frame itself. The tab stays
// where it is and nothing is activated.

// Whether agents may read and use the extension page at `url`. Everything a
// password manager shows is closed to them except its sign-in prompts, since
// its menus can hold passwords. So is any prompt over a frame of another site.
enum class PromptAccess { kOpen, kSignInOnly, kClosed };
PromptAccess PromptAccessFor(const GURL& url);

// prompts {} -> { origin, prompts: [{ id, extension, kind, title?, text?,
//                 buttons?: [{ ref, label, disabled? }] }] }
// `kind` is "prompt", or for a password manager "sign-in", "save-passkey" or
// "closed" (it shows something agents may not read, and only that is said).
// Field values are never read.
void ListExtensionPrompts(content::WebContents* contents,
                          CommandCallback callback);

// pressPrompt { origin, prompt, ref, label, save? } -> { pressed, gone }
// Presses the button of that prompt with a real click. Fails, and presses
// nothing, unless the tab's page is still at `origin` and the button is still
// there with exactly this label. A prompt that saves a passkey needs
// `save: true`, and `save: true` works on no other.
void PressExtensionPrompt(content::WebContents* contents,
                          const base::DictValue& params,
                          CommandCallback callback);

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_EXTENSION_PROMPTS_H_
