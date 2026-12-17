// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_MALLEABLE_CONFIG_WIN_FILES_H_
#define CHROME_BROWSER_EXECUTOR_MALLEABLE_CONFIG_WIN_FILES_H_

#include <windows.h>

#include <optional>
#include <string>
#include <vector>

#include "base/files/file.h"
#include "base/files/file_path.h"

namespace malleable_win {

// Deny delete sharing on every directory in the chain until the leaf has
// been opened. Check reparse points on the handle, never by pathname alone.
class Directory {
 public:
  bool Open(const base::FilePath& root, SECURITY_ATTRIBUTES* create = nullptr);
  bool Descend(const std::wstring& name,
               bool create,
               SECURITY_ATTRIBUTES* attributes = nullptr);
  const base::FilePath& path() const { return path_; }
  HANDLE handle() const { return handles_.back().get(); }

 private:
  base::FilePath path_;
  std::vector<base::win::ScopedHandle> handles_;
};

base::File OpenRegular(const base::FilePath& path,
                       DWORD access,
                       DWORD disposition = OPEN_EXISTING,
                       DWORD sharing = FILE_SHARE_READ | FILE_SHARE_WRITE);
bool Private(HANDLE handle);
bool EnsurePrivateDirectory(const base::FilePath& directory);
base::win::ScopedHandle Lock(const base::FilePath& directory, const char* name);
enum class Entry { kMissing, kPrivate, kUntrusted };
Entry Inspect(const base::FilePath& path, bool socket = false);
std::optional<std::string> ReadPrivate(const base::FilePath& path,
                                       size_t limit);

}  // namespace malleable_win
#endif  // CHROME_BROWSER_EXECUTOR_MALLEABLE_CONFIG_WIN_FILES_H_
