// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_sql.h"

#include <algorithm>
#include <array>
#include <memory>
#include <string_view>
#include <utility>

#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/memory/ptr_util.h"
#include "base/numerics/byte_conversions.h"
#include "base/strings/string_util.h"
#include "build/build_config.h"
#include "chrome/browser/ui/views/squishy_shell/import_sources.h"
#include "sql/initialization.h"
#include "third_party/sqlite/sqlite3.h"

#if BUILDFLAG(IS_MAC)
#include <sys/clonefile.h>
#endif

namespace squishy_shell {
namespace {

// A source that keeps changing while it is copied is retried a few times. The
// last copy is used regardless: SQLite's rollback and WAL recovery make almost
// every racing copy consistent, and a torn copy fails with SQLITE_CORRUPT.
constexpr int kCopyAttempts = 3;

struct FileState {
  bool exists = false;
  int64_t size = 0;
  base::Time modified;

  friend bool operator==(const FileState&, const FileState&) = default;
};

FileState Stat(const base::FilePath& path) {
  base::File::Info info;
  if (!base::GetFileInfo(path, &info)) {
    return {};
  }
  return {true, info.size, info.last_modified};
}

bool CopyContents(const base::FilePath& from, const base::FilePath& to) {
#if BUILDFLAG(IS_MAC)
  // APFS clones are instant and copy-on-write.
  if (!clonefile(from.value().c_str(), to.value().c_str(), CLONE_NOFOLLOW)) {
    return true;
  }
  base::DeleteFile(to);
#endif
  // base::File shares read and write access on Windows, so this works while
  // the source browser has the database open. base::CopyFile (::CopyFileW)
  // also copies ACLs and is limited to MAX_PATH.
  uint32_t flags = base::File::FLAG_OPEN | base::File::FLAG_READ;
#if BUILDFLAG(IS_POSIX)
  flags |= base::File::FLAG_NO_FOLLOW;
#elif BUILDFLAG(IS_WIN)
  flags |= base::File::FLAG_WIN_SHARE_DELETE;
#endif
  base::File source(from, flags);
  base::File target(to,
                    base::File::FLAG_CREATE_ALWAYS | base::File::FLAG_WRITE);
  if (!source.IsValid() || !target.IsValid()) {
    return false;
  }
  std::vector<uint8_t> buffer(1 << 20);
  while (true) {
    auto read = source.ReadAtCurrentPosNoBestEffort(buffer);
    if (!read) {
      return false;
    }
    if (*read == 0) {
      return true;
    }
    if (!target.WriteAtCurrentPosAndCheck(base::span(buffer).first(*read))) {
      return false;
    }
  }
}

using Connection = std::unique_ptr<sqlite3, int (*)(sqlite3*)>;

Connection OpenCopy(const base::FilePath& path) {
  // Read-write so SQLite can roll back a copied hot journal or rebuild the
  // WAL index. Statements are still checked to be read-only and the copy is
  // private, so nothing ever reaches the source browser's files.
  sqlite3* raw = nullptr;
  const int status = sqlite3_open_v2(
      path.AsUTF8Unsafe().c_str(), &raw,
      SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW | SQLITE_OPEN_PRIVATECACHE,
      nullptr);
  Connection db(raw, sqlite3_close);
  if (status != SQLITE_OK) {
    db.reset();
    return db;
  }
  sqlite3_limit(raw, SQLITE_LIMIT_LENGTH, 1024 * 1024);
  sqlite3_db_config(raw, SQLITE_DBCONFIG_ENABLE_VIEW, 0, nullptr);
  sqlite3_db_config(raw, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, nullptr);
  sqlite3_db_config(raw, SQLITE_DBCONFIG_DEFENSIVE, 1, nullptr);
  sqlite3_db_config(raw, SQLITE_DBCONFIG_ENABLE_TRIGGER, 0, nullptr);
  if (sqlite3_exec(raw, "PRAGMA locking_mode=NORMAL", nullptr, nullptr,
                   nullptr) != SQLITE_OK) {
    db.reset();
  }
  return db;
}

}  // namespace

bool IsImportUrl(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS() &&
         url.spec().size() <= kImportMaxUrlBytes;
}

bool IsImportBookmarkUrl(const GURL& url) {
  return url.is_valid() &&
         (url.SchemeIsHTTPOrHTTPS() || url.SchemeIsFile() ||
          url.SchemeIs("javascript")) &&
         url.spec().size() <= kImportMaxUrlBytes;
}

ImportDatabase::ImportDatabase(base::ScopedTempDir dir, sqlite3* db)
    : dir_(std::move(dir)), db_(db, sqlite3_close) {}

ImportDatabase::~ImportDatabase() = default;

// static
std::unique_ptr<ImportDatabase> ImportDatabase::Open(
    const base::FilePath& path) {
  if (!IsImportFile(path)) {
    return nullptr;
  }
  constexpr std::array<const base::FilePath::CharType*, 3> kSidecars = {
      FILE_PATH_LITERAL("-journal"), FILE_PATH_LITERAL("-wal"),
      FILE_PATH_LITERAL("-shm")};
  for (auto suffix : kSidecars) {
    const base::FilePath sidecar(path.value() + suffix);
    if (base::IsLink(sidecar) ||
        (base::PathExists(sidecar) &&
         !IsImportFile(sidecar, /*allow_empty=*/true))) {
      return nullptr;
    }
  }

  base::ScopedTempDir dir;
  if (!dir.CreateUniqueTempDir()) {
    return nullptr;
  }
  // SQLITE_OPEN_NOFOLLOW rejects a symlink in any component, and the temp
  // directory itself may live behind one (/var on macOS).
  const auto root = base::MakeAbsoluteFilePath(dir.GetPath());
  if (root.empty()) {
    return nullptr;
  }
  const auto copy = root.AppendASCII("snapshot");
  // The -shm wal-index is shared memory, not data. SQLite rebuilds it from the
  // copied WAL, verifying every frame checksum and stopping at the last
  // complete commit, rather than trusting a live index from another process.
  constexpr std::array<const base::FilePath::CharType*, 2> kCopied = {
      FILE_PATH_LITERAL("-journal"), FILE_PATH_LITERAL("-wal")};
  auto state = [&] {
    std::array<FileState, 3> files;
    files[0] = Stat(path);
    for (size_t i = 0; i < kCopied.size(); ++i) {
      files[i + 1] = Stat(base::FilePath(path.value() + kCopied[i]));
    }
    return files;
  };
  bool copied = false;
  for (int attempt = 0; attempt < kCopyAttempts && !copied; ++attempt) {
    const auto before = state();
    base::DeleteFile(copy);
    if (!CopyContents(path, copy)) {
      return nullptr;
    }
    for (size_t i = 0; i < kCopied.size(); ++i) {
      const base::FilePath from(path.value() + kCopied[i]);
      const base::FilePath to(copy.value() + kCopied[i]);
      base::DeleteFile(to);
      // A sidecar can disappear between the check and the copy (commit or
      // checkpoint). That is a change, so it is caught by the state check.
      if (before[i + 1].exists && !CopyContents(from, to) &&
          base::PathExists(from)) {
        return nullptr;
      }
    }
    copied = before == state();
  }

  sql::EnsureSqliteInitialized();
  auto db = OpenCopy(copy);
  if (!db) {
    return nullptr;
  }
  return base::WrapUnique(new ImportDatabase(std::move(dir), db.release()));
}

bool ImportDatabase::Read(const char* query,
                          base::FunctionRef<bool(sqlite3_stmt*)> visit) {
  sqlite3_stmt* statement = nullptr;
  if (sqlite3_prepare_v3(db_.get(), query, -1, SQLITE_PREPARE_NO_VTAB,
                         &statement, nullptr) != SQLITE_OK) {
    sqlite3_finalize(statement);
    return false;
  }
  std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> rows(
      statement, sqlite3_finalize);
  if (!statement || !sqlite3_stmt_readonly(statement)) {
    return false;
  }
  int result;
  while ((result = sqlite3_step(statement)) == SQLITE_ROW) {
    if (!visit(statement)) {
      return false;
    }
  }
  return result == SQLITE_DONE;
}

std::optional<int64_t> ImportDatabase::ReadInt(const char* query) {
  std::optional<int64_t> value;
  Read(query, [&](sqlite3_stmt* row) {
    if (sqlite3_column_type(row, 0) == SQLITE_INTEGER) {
      value = sqlite3_column_int64(row, 0);
    }
    return false;
  });
  return value;
}

bool ReadImportRows(const base::FilePath& path,
                    const char* query,
                    base::FunctionRef<bool(sqlite3_stmt*)> visit) {
  auto db = ImportDatabase::Open(path);
  return db && db->Read(query, visit);
}

std::string SqlText(sqlite3_stmt* row, int index) {
  if (sqlite3_column_type(row, index) != SQLITE_TEXT) {
    return {};
  }
  const auto* text =
      reinterpret_cast<const char*>(sqlite3_column_text(row, index));
  int size = sqlite3_column_bytes(row, index);
  if (!text || size <= 0 || static_cast<size_t>(size) > kImportMaxUrlBytes) {
    return {};
  }
  std::string_view value(text, size);
  return !value.contains('\0') && base::IsStringUTF8(value) ? std::string(value)
                                                            : std::string();
}

namespace {

std::vector<uint8_t> ImportPng(sqlite3_stmt* row, int index) {
  if (sqlite3_column_type(row, index) != SQLITE_BLOB) {
    return {};
  }
  const auto* data =
      static_cast<const uint8_t*>(sqlite3_column_blob(row, index));
  const int size = sqlite3_column_bytes(row, index);
  if (!data || size < 57 || static_cast<size_t>(size) > kImportMaxIconBytes) {
    return {};
  }
  // SAFETY: sqlite3_column_bytes returns the exact BLOB length. The view
  // doesn't escape this call or outlive the current row.
  const auto bytes =
      UNSAFE_BUFFERS(base::span(data, static_cast<size_t>(size)));
  constexpr uint8_t kHeader[] = {137, 80, 78, 71, 13,  10,  26,  10,
                                 0,   0,  0,  13, 'I', 'H', 'D', 'R'};
  constexpr uint8_t kEnd[] = {0, 0, 0, 0, 'I', 'E', 'N', 'D', 174, 66, 96, 130};
  if (!std::ranges::starts_with(bytes, kHeader) ||
      !std::ranges::ends_with(bytes, kEnd)) {
    return {};
  }
  auto width = base::U32FromBigEndian(bytes.subspan<16, 4>());
  auto height = base::U32FromBigEndian(bytes.subspan<20, 4>());
  if (!width || width > 256 || !height || height > 256) {
    return {};
  }
  return {bytes.begin(), bytes.end()};
}

}  // namespace

size_t CollectBookmarks(const std::vector<ImportBookmark>& bookmarks,
                        std::set<GURL>* pages) {
  size_t count = 0;
  for (const auto& item : bookmarks) {
    if (item.url.is_empty()) {
      count += CollectBookmarks(item.children, pages);
    } else {
      ++count;
      if (pages) {
        pages->insert(item.url);
      }
    }
  }
  return count;
}

void ReadImportIcons(const base::FilePath& path,
                     const char* query,
                     ImportData& data) {
  std::set<GURL> pages;
  CollectBookmarks(data.bookmarks, &pages);
  for (const auto& visit : data.history) {
    pages.insert(visit.url);
  }
  if (pages.empty()) {
    return;
  }
  size_t budget = kImportIconBudget;
  ReadImportRows(path, query, [&](sqlite3_stmt* row) {
    GURL page(SqlText(row, 0));
    if (!pages.contains(page)) {
      return true;
    }
    GURL icon(SqlText(row, 1));
    if (!IsImportUrl(icon)) {
      return true;
    }
    auto png = ImportPng(row, 2);
    if (!png.empty() && png.size() <= budget) {
      budget -= png.size();
      pages.erase(page);
      data.icons.push_back({std::move(page), std::move(icon), std::move(png)});
    }
    return !pages.empty() && data.icons.size() < kImportMaxIcons && budget > 0;
  });
}

}  // namespace squishy_shell
