// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_OTHER_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_OTHER_H_

#include "chrome/browser/ui/views/squishy_shell/import_data.h"

namespace squishy_shell {

// Run on a blocking sequence. An unreadable category has no preview count.
std::map<std::string, int> CountOtherImport(const ImportSource& source);
void ReadOtherImport(const ImportSource& source, ImportData& data);

}  // namespace squishy_shell
#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_OTHER_H_
