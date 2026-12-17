// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_SOURCES_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_SOURCES_H_

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

#include "chrome/browser/ui/views/squishy_shell/import_data.h"

namespace squishy_shell {

// Worker thread only. The UI receives opaque ids, never filesystem paths.
std::vector<ImportSource> DiscoverImportSources(
    std::string_view default_app = {});

// Require a readable regular file that is not itself a symlink. Directories
// above it may be links (e.g. a symlinked profile). Only SQLite sidecars may
// be empty.
bool IsImportFile(const base::FilePath& path, bool allow_empty = false);

// Returns empty for invalid, unreadable or oversized source files.
std::string ReadImportFile(const base::FilePath& path, int64_t limit);

namespace import_sources_internal {

struct BrowserRoot {
  std::string_view browser;
  std::string_view name;
  base::FilePath directory;
};

std::vector<ImportSource> DiscoverInRoots(const std::vector<BrowserRoot>& roots,
                                          std::string_view default_app);

}  // namespace import_sources_internal
}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_SOURCES_H_
