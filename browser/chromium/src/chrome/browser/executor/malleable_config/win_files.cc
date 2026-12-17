// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/executor/malleable_config/win_files.h"

#include "base/files/file_util.h"
#include "base/win/access_token.h"
#include "base/win/security_descriptor.h"
#include "base/win/sid.h"

namespace malleable_win {
namespace {
using base::win::ScopedHandle;
using base::win::SecurityDescriptor;
using base::win::SecurityObjectType;

bool SafeName(const std::wstring& name) {
  return !name.empty() && !base::IsReservedNameOnWindows(name) &&
         name.find_first_of(L":/\\") == name.npos && !name.ends_with(L'.') &&
         !name.ends_with(L' ');
}

ScopedHandle OpenDirectory(const base::FilePath& path) {
  ScopedHandle handle(CreateFileW(
      path.value().c_str(), FILE_READ_ATTRIBUTES | READ_CONTROL,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr));
  if (!handle.is_valid()) {
    return {};
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(handle.get(), &info) ||
      !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
    SetLastError(ERROR_ACCESS_DENIED);
    return {};
  }
  return handle;
}
}  // namespace

bool Directory::Open(const base::FilePath& root, SECURITY_ATTRIBUTES* create) {
  auto parts = root.GetComponents();
  if (!root.IsAbsolute() || parts.size() < 2 || parts[0].size() != 2 ||
      parts[0][1] != L':' || root.ReferencesParent()) {
    SetLastError(ERROR_ACCESS_DENIED);
    return false;
  }
  path_ = base::FilePath(parts[0] + L"\\");
  if (GetDriveTypeW(path_.value().c_str()) != DRIVE_FIXED) {
    SetLastError(ERROR_ACCESS_DENIED);
    return false;
  }
  for (size_t i = 2; i < parts.size(); ++i) {
    if (!Descend(parts[i], create != nullptr, create)) {
      return false;
    }
  }
  return !handles_.empty();
}

bool Directory::Descend(const std::wstring& name,
                        bool create,
                        SECURITY_ATTRIBUTES* attributes) {
  if (!SafeName(name)) {
    SetLastError(ERROR_ACCESS_DENIED);
    return false;
  }
  auto child = path_.Append(name);
  auto handle = OpenDirectory(child);
  if (!handle.is_valid() && create && GetLastError() == ERROR_FILE_NOT_FOUND) {
    if (!CreateDirectoryW(child.value().c_str(), attributes) &&
        GetLastError() != ERROR_ALREADY_EXISTS) {
      return false;
    }
    handle = OpenDirectory(child);
  }
  if (!handle.is_valid()) {
    return false;
  }
  handles_.push_back(std::move(handle));
  path_ = std::move(child);
  return true;
}

base::File OpenRegular(const base::FilePath& path,
                       DWORD access,
                       DWORD disposition,
                       DWORD sharing) {
  if (!SafeName(path.BaseName().value())) {
    SetLastError(ERROR_ACCESS_DENIED);
    return {};
  }
  ScopedHandle handle(
      CreateFileW(path.value().c_str(), access | FILE_READ_ATTRIBUTES, sharing,
                  nullptr, disposition, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!handle.is_valid()) {
    return {};
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (GetFileType(handle.get()) != FILE_TYPE_DISK ||
      !GetFileInformationByHandle(handle.get(), &info) ||
      (info.dwFileAttributes &
       (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
      info.nNumberOfLinks != 1) {
    SetLastError(ERROR_ACCESS_DENIED);
    return {};
  }
  return base::File(std::move(handle));
}

bool Private(HANDLE handle) {
  auto token = base::win::AccessToken::FromCurrentProcess();
  auto sd = SecurityDescriptor::FromHandle(
      handle, SecurityObjectType::kFile,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION);
  if (!token || !sd || !sd->owner() || !sd->dacl() || sd->dacl()->is_null()) {
    return false;
  }
  auto user = token->User();
  if (*sd->owner() != user) {
    return false;
  }
  ACL* acl = sd->dacl()->get();
  for (DWORD i = 0; i < acl->AceCount; ++i) {
    void* entry;
    if (!GetAce(acl, i, &entry)) {
      return false;
    }
    auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(entry);
    PSID sid = &ace->SidStart;
    if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE ||
        (!user.Equal(sid) && !IsWellKnownSid(sid, WinLocalSystemSid) &&
         !IsWellKnownSid(sid, WinBuiltinAdministratorsSid))) {
      return false;
    }
  }
  return true;
}

namespace {
bool OpenPrivateDirectory(const base::FilePath& directory, Directory& dir) {
  auto token = base::win::AccessToken::FromCurrentProcess();
  if (!token || token->IsElevated() || !directory.IsAbsolute()) {
    return false;
  }
  auto sd = SecurityDescriptor::CreateWithEmptyDacl();
  sd.set_dacl_protected(true);
  if (!sd.SetDaclEntry(token->User(), base::win::SecurityAccessMode::kGrant,
                       FILE_ALL_ACCESS,
                       OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) {
    return false;
  }
  auto absolute = sd.ToAbsolute();
  SECURITY_ATTRIBUTES sa{sizeof(sa), &absolute, FALSE};
  return dir.Open(directory, &sa) && Private(dir.handle());
}
}  // namespace

bool EnsurePrivateDirectory(const base::FilePath& directory) {
  Directory dir;
  return OpenPrivateDirectory(directory, dir);
}

ScopedHandle Lock(const base::FilePath& directory, const char* name) {
  Directory dir;
  if (!OpenPrivateDirectory(directory, dir)) {
    return {};
  }
  auto file = OpenRegular(directory.AppendASCII(name),
                          GENERIC_READ | GENERIC_WRITE, OPEN_ALWAYS, 0);
  if (!file.IsValid() || !Private(file.GetPlatformFile())) {
    return {};
  }
  return ScopedHandle(file.TakePlatformFile());
}

Entry Inspect(const base::FilePath& path, bool socket) {
  ScopedHandle handle(CreateFileW(
      path.value().c_str(), FILE_READ_ATTRIBUTES | READ_CONTROL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
      OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
      nullptr));
  if (!handle.is_valid()) {
    return GetLastError() == ERROR_FILE_NOT_FOUND ||
                   GetLastError() == ERROR_PATH_NOT_FOUND
               ? Entry::kMissing
               : Entry::kUntrusted;
  }
  FILE_ATTRIBUTE_TAG_INFO info;
  BY_HANDLE_FILE_INFORMATION basic;
  if (!GetFileInformationByHandleEx(handle.get(), FileAttributeTagInfo, &info,
                                    sizeof(info)) ||
      !GetFileInformationByHandle(handle.get(), &basic) ||
      basic.nNumberOfLinks != 1 ||
      (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (socket ? info.ReparseTag != IO_REPARSE_TAG_AF_UNIX
              : (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) ||
      !Private(handle.get())) {
    return Entry::kUntrusted;
  }
  return Entry::kPrivate;
}

std::optional<std::string> ReadPrivate(const base::FilePath& path,
                                       size_t limit) {
  Directory dir;
  if (!dir.Open(path.DirName())) {
    return std::nullopt;
  }
  auto file = OpenRegular(path, GENERIC_READ, OPEN_EXISTING, FILE_SHARE_READ);
  if (!file.IsValid() || !Private(file.GetPlatformFile())) {
    return std::nullopt;
  }
  auto size = file.GetLength();
  if (size < 0 || static_cast<uint64_t>(size) > limit) {
    return std::nullopt;
  }
  std::string bytes(size, '\0');
  if (!file.ReadAndCheck(0, base::as_writable_byte_span(bytes))) {
    return std::nullopt;
  }
  return bytes;
}
}  // namespace malleable_win
