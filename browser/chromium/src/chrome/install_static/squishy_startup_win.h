// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_INSTALL_STATIC_SQUISHY_STARTUP_WIN_H_
#define CHROME_INSTALL_STATIC_SQUISHY_STARTUP_WIN_H_

#include <windows.h>

#include <array>
#include <optional>
#include <string>

namespace install_static {

inline bool HasSquishyHost(const std::wstring& executable) {
  const auto slash = executable.find_last_of(L"\\/");
  if (slash == std::wstring::npos) {
    return false;
  }
  const auto directory = executable.substr(0, slash + 1);
  for (const auto* name : {L"sq.exe", L"resources\\sq.exe"}) {
    const DWORD attributes = ::GetFileAttributesW((directory + name).c_str());
    if (attributes != INVALID_FILE_ATTRIBUTES &&
        !(attributes & FILE_ATTRIBUTE_DIRECTORY)) {
      return true;
    }
  }
  return false;
}

// Crashpad's StartHandler is synchronous on Windows. Restore the host variables
// only after CreateProcess has copied the filtered environment to the handler.
inline constexpr const wchar_t* kHostVariables[] = {
    L"SQUISHY_HOST_URL", L"SQUISHY_HOST_SECRET",    L"SQUISHY_CONTROL_TOKEN",
    L"BROWSER_TOKEN",    L"BROWSER_ENCRYPTION_KEY", L"MALLEABLE_SYNC_TOKEN",
    L"SQ_CONTROL_TOKEN", L"SQ_MASTER_KEY",          L"SQ_TOKEN"};

template <typename Initialize>
bool InitializeWithoutHostSecrets(Initialize initialize) {
  std::array<std::optional<std::wstring>, std::size(kHostVariables)> saved;
  for (size_t i = 0; i < saved.size(); ++i) {
    const auto* key = kHostVariables[i];
    const DWORD capacity = ::GetEnvironmentVariableW(key, nullptr, 0);
    if (!capacity) {
      if (::GetLastError() != ERROR_ENVVAR_NOT_FOUND) {
        return false;
      }
      continue;
    }
    auto& value = saved[i].emplace(capacity, L'\0');
    const DWORD length = ::GetEnvironmentVariableW(key, value.data(), capacity);
    if (length + 1 != capacity || !::SetEnvironmentVariableW(key, nullptr)) {
      return false;
    }
    value.resize(length);
  }
  initialize();
  for (size_t i = 0; i < saved.size(); ++i) {
    if (saved[i] &&
        !::SetEnvironmentVariableW(kHostVariables[i], saved[i]->c_str())) {
      return false;
    }
  }
  return true;
}

}  // namespace install_static

#endif  // CHROME_INSTALL_STATIC_SQUISHY_STARTUP_WIN_H_
