// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_APPLY_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_APPLY_H_

#include "base/functional/callback_forward.h"
#include "chrome/browser/ui/views/squishy_shell/import_data.h"

class Profile;

namespace squishy_shell {

// Starts on the UI sequence and returns the per-category results there once
// writes to the bookmark, history, favicon, address and cookie stores have
// finished.
void ApplyImport(Profile* profile,
                 ImportData data,
                 base::OnceCallback<void(ImportOutcome)> done);

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_APPLY_H_
