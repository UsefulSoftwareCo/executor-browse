// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_COOKIES_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_COOKIES_H_

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/containers/span.h"
#include "chrome/browser/ui/views/squishy_shell/import_data.h"

namespace squishy_shell {

// Locates the source browser's cookie SQLite file (e.g. Cookies,
// Network/Cookies, or Firefox/Zen cookies.sqlite). Returns empty path if none.
base::FilePath FindCookieDatabase(const ImportSource& source);

// Returns the macOS Keychain service name (or Linux Secret Service application
// name) for a Chromium-family browser slug, if known.
std::string_view BrowserKeychainService(std::string_view browser);
std::string_view BrowserSecretApplication(std::string_view browser);

// Reads the source browser's OS-stored Safe Storage password (macOS Keychain
// or Linux Secret Service) or DPAPI-unwrapped Local State key (Windows).
// Only call during actual import, never during profile inspection.
std::optional<std::string> ReadBrowserSafeStoragePassword(
    const ImportSource& source,
    std::string_view prefix = "v10");

// Derives/prepares the symmetric decryption key once from raw key material
// (PBKDF2-SHA1 on macOS/Linux, raw 32-byte AES-256 key on Windows).
std::optional<std::vector<uint8_t>> PrepareChromiumKey(
    std::string_view key_material,
    bool is_mac,
    bool is_win);

// Decrypts a Chromium os_crypt blob (v10/v11) using a prepared key.
// Set |require_utf8| to false for binary payloads such as Sessions_Encrypted.
std::optional<std::string> DecryptChromiumWithKey(
    base::span<const uint8_t> encrypted,
    base::span<const uint8_t> key,
    bool is_win,
    bool has_domain_hash = false,
    std::string_view host_key = {},
    bool require_utf8 = true);

// Decrypts a Chromium os_crypt blob (v10/v11) using a raw Safe Storage password
// (macOS/Linux AES-128-CBC) or 32-byte AES-256-GCM key (Windows).
std::optional<std::string> DecryptChromiumValue(
    base::span<const uint8_t> encrypted,
    std::string_view key_material,
    bool is_mac,
    bool is_win,
    bool has_domain_hash = false,
    std::string_view host_key = {});

// Counts live cookies in the source profile without touching OS keychains.
std::optional<int> CountImportCookies(const ImportSource& source);

// Reads and decrypts cookies from a Chromium-family or Firefox/Zen profile.
// Populates data.cookies; sets data.errors["cookies"] on failure.
bool ReadImportCookies(const ImportSource& source, ImportData& data);

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_COOKIES_H_
