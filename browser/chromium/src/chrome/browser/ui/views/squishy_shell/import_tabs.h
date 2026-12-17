// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_TABS_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_TABS_H_

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

#include "base/containers/span.h"
#include "base/functional/function_ref.h"
#include "chrome/browser/ui/views/squishy_shell/import_data.h"

namespace squishy_shell {

// Both functions perform blocking reads. The profile comes from discovery.
// Chromium-family sources read Sessions/ or Sessions_Encrypted/, Arc reads its
// sidebar, and Firefox/Zen read their session store.
bool HasImportTabs(const ImportSource& source);

// Encrypted Chromium sessions need the source browser's Safe Storage key. Pass
// `allow_keychain = false` (profile inspection) to never touch the OS keychain;
// the newest cleartext snapshot, if any, is read instead.
void ReadImportTabs(const ImportSource& source,
                    ImportData& data,
                    bool allow_keychain = true);

namespace import_tabs_internal {

// Decrypts one os_crypt record (including its "v10"/"v11"/... prefix).
using SessionDecryptor = base::FunctionRef<std::optional<std::string>(
    base::span<const uint8_t> record)>;

// Reads a Sessions_Encrypted/Session_* snapshot (file version 5).
bool ReadEncryptedSession(std::string_view contents,
                          SessionDecryptor decrypt,
                          const ImportSource& source,
                          ImportData& data);

// Decodes a Mozilla "mozLz40\0" (jsonlz4) container.
std::optional<std::string> DecodeMozLz4(std::string_view contents);

}  // namespace import_tabs_internal
}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_TABS_H_
