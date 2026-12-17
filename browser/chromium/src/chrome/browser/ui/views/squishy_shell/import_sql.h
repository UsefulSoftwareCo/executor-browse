// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_SQL_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_SQL_H_

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/files/file_path.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/function_ref.h"
#include "chrome/browser/ui/views/squishy_shell/import_data.h"

struct sqlite3;
struct sqlite3_stmt;

namespace squishy_shell {

inline constexpr size_t kImportMaxHistory = 250000;
inline constexpr size_t kImportMaxBookmarks = 200000;
inline constexpr size_t kImportMaxIcons = 50000;
inline constexpr size_t kImportMaxIconBytes = 128 * 1024;
inline constexpr size_t kImportIconBudget = 64 * 1024 * 1024;
inline constexpr size_t kImportMaxCookies = 100000;
inline constexpr size_t kImportMaxUrlBytes = 32768;

// History, tabs and favicons: http(s) only. Credentials in the URL are kept.
bool IsImportUrl(const GURL& url);
// Bookmarks additionally keep file: URLs and javascript: bookmarklets.
bool IsImportBookmarkUrl(const GURL& url);

// A private, consistent copy of a SQLite database that another browser may
// have open (and locked) right now. The database file and its rollback
// journal or WAL are copied into a temporary directory and the copy is opened,
// so SQLite rolls back a hot journal or replays committed WAL frames on the
// copy and never touches, locks or waits on the source browser's files.
class ImportDatabase {
 public:
  // Returns null if |path| isn't a readable regular file or can't be copied.
  static std::unique_ptr<ImportDatabase> Open(const base::FilePath& path);

  ImportDatabase(const ImportDatabase&) = delete;
  ImportDatabase& operator=(const ImportDatabase&) = delete;
  ~ImportDatabase();

  // Runs a fixed read-only SELECT. Returns false if the statement couldn't be
  // prepared, wasn't read-only, failed, or the visitor stopped the iteration.
  bool Read(const char* query, base::FunctionRef<bool(sqlite3_stmt*)> visit);

  // Returns the first column of the first row of |query| as an integer.
  std::optional<int64_t> ReadInt(const char* query);

 private:
  ImportDatabase(base::ScopedTempDir dir, sqlite3* db);

  // Declared first so the connection closes before the copy is deleted.
  base::ScopedTempDir dir_;
  std::unique_ptr<sqlite3, int (*)(sqlite3*)> db_;
};

// Opens a snapshot and runs one fixed SELECT on the import worker. Returns
// false if the database couldn't be read completely or the visitor stopped
// the iteration.
bool ReadImportRows(const base::FilePath& path,
                    const char* query,
                    base::FunctionRef<bool(sqlite3_stmt*)> visit);
std::string SqlText(sqlite3_stmt* row, int index);
size_t CollectBookmarks(const std::vector<ImportBookmark>& bookmarks,
                        std::set<GURL>* pages);

// The SELECT must return the page URL, icon URL and PNG blob in that order.
void ReadImportIcons(const base::FilePath& path,
                     const char* query,
                     ImportData& data);

}  // namespace squishy_shell
#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_SQL_H_
