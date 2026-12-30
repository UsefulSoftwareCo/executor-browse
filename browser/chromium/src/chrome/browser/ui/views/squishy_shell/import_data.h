// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_DATA_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_DATA_H_

#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/files/file_path.h"
#include "base/time/time.h"
#include "base/values.h"
#include "url/gurl.h"

namespace squishy_shell {

struct ImportSource {
  std::string id;
  std::string browser;  // lowercase slug
  std::string name;     // browser display name
  std::string profile;  // profile display name
  base::FilePath path;  // profile directory
  base::Time last_used;
  bool is_default = false;
  std::set<std::string> kinds;
};

struct ImportBookmark {
  std::string title;
  GURL url;  // empty for folder
  std::vector<ImportBookmark> children;
  bool other = false;  // top-level entry in Other Bookmarks
};

struct ImportVisit {
  GURL url;
  std::string title;
  base::Time last_visit;
  int visit_count = 1;
  int typed_count = 0;
};

struct ImportIcon {
  GURL page_url;
  GURL icon_url;
  std::vector<uint8_t> png;
};

struct ImportTab {
  GURL url;
  std::string title;
  bool pinned = false;
  std::string space;
};

struct ImportExtension {
  std::string id;
  std::string name;
  bool disabled = false;
  base::DictValue access;
};

// An extension the source browser has and the import can't bring over.
struct ImportLeftOut {
  std::string id;
  std::string name;
  // "folder", "theme", "app", "blocked" or "other".
  std::string reason;
  bool disabled = false;
};

struct ImportAddress {
  std::string name, email, phone, street, city, state, postal_code, country;
};

struct ImportCookie {
  std::string host_key;
  std::string name;
  std::string value;
  std::string path;
  base::Time creation_time;
  base::Time expiry_time;
  base::Time last_access_time;
  bool secure = false;
  bool http_only = false;
  int same_site = -1;  // -1 unspecified, 0 no_restriction, 1 lax, 2 strict
};

struct ImportData {
  std::vector<ImportBookmark> bookmarks;
  std::vector<ImportVisit> history;
  std::vector<ImportCookie> cookies;
  std::vector<ImportIcon> icons;
  std::vector<ImportTab> tabs;
  std::vector<ImportExtension> extensions;
  std::vector<ImportLeftOut> left_out;
  // The source has uBlock Origin. Its settings are empty if there are none,
  // and missing if they could not be read.
  bool has_ublock = false;
  // The person had every copy switched off.
  bool ublock_off = false;
  std::optional<base::DictValue> ublock;
  std::vector<ImportAddress> addresses;
  std::map<std::string, int> omitted;
  std::map<std::string, std::string> errors;
};

struct ImportOutcome {
  std::map<std::string, int> imported;
  std::map<std::string, int> skipped;
  std::map<std::string, std::string> errors;
};

}  // namespace squishy_shell
#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_DATA_H_
