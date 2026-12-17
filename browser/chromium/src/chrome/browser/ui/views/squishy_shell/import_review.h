// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_REVIEW_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_REVIEW_H_

#include "chrome/browser/ui/views/squishy_shell/shell_types.h"

namespace squishy_shell {

// Choosing extensions in Squishy's import dialog and pressing Import is the
// user's consent, so there is no second native review. Each selected extension
// installs through Chromium's Web Store installer without a per-extension
// prompt. `browserImport.reviewExtensions` stays as an immediate approval for
// shells that still call it.
RpcResult ReviewImportExtensions();

}  // namespace squishy_shell
#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_REVIEW_H_
