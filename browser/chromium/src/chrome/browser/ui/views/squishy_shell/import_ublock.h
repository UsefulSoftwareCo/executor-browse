// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_UBLOCK_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_UBLOCK_H_

#include <optional>
#include <string_view>

#include "base/files/file_path.h"
#include "base/values.h"

namespace squishy_shell {

// The full uBlock Origin under any id it has: the Web Store's, Helium's
// built-in copy and the official package, which Executor Browse ships.
bool IsUBlockOrigin(std::string_view extension_id);

// The settings a person makes in uBlock Origin: filter lists, custom filters,
// trusted sites, rules and switches. Downloaded lists, counters and caches are
// left behind. Reads a private copy, so the source browser may be running.
// Returns nothing if the settings can't be read, and an empty dictionary if
// there are none.
std::optional<base::DictValue> ReadUBlockSettings(
    const base::FilePath& profile,
    std::string_view extension_id);

}  // namespace squishy_shell
#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_UBLOCK_H_
