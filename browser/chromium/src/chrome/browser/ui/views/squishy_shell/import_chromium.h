// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_CHROMIUM_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_CHROMIUM_H_

#include "chrome/browser/ui/views/squishy_shell/import_data.h"

namespace squishy_shell {

// Only exact, currently active grants may share a permission review.
bool HasImportGrants(const base::DictValue& access,
                     const base::DictValue& required);

std::map<std::string, int> CountChromiumImport(const ImportSource& source);
void ReadChromiumImport(const ImportSource& source, ImportData& data);

}  // namespace squishy_shell
#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_CHROMIUM_H_
