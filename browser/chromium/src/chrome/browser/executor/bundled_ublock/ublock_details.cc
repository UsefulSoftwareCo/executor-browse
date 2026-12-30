// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/bundled_ublock/ublock_details.h"

#include <algorithm>

#include "base/json/json_reader.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/values.h"

namespace bundled_ublock {

Details::Details() = default;
Details::Details(const Details&) = default;
Details::~Details() = default;

std::optional<Details> ParseDetails(std::string_view json) {
  const auto root = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!root) {
    return std::nullopt;
  }
  const auto* id = root->FindString("id");
  const auto* version = root->FindString("version");
  const auto* lists = root->FindList("lists");
  if (!id || *id != kExtensionId || !version || !lists || lists->empty()) {
    return std::nullopt;
  }
  Details details;
  details.version = base::Version(*version);
  if (!details.version.IsValid()) {
    return std::nullopt;
  }
  for (const auto& list : *lists) {
    if (!list.is_string()) {
      return std::nullopt;
    }
    details.lists.push_back(list.GetString());
  }
  if (const auto* regional = root->FindDict("regional")) {
    for (const auto [list, languages] : *regional) {
      if (!languages.is_string()) {
        return std::nullopt;
      }
      details.regional[list] = languages.GetString();
    }
  }
  return details;
}

std::vector<std::string> ListsForLocale(const Details& details,
                                        std::string_view locale) {
  auto lists = details.lists;
  const auto parts = base::SplitStringPiece(locale, "-_", base::TRIM_WHITESPACE,
                                            base::SPLIT_WANT_NONEMPTY);
  if (parts.empty()) {
    return lists;
  }
  const auto language = base::ToLowerASCII(parts.front());
  for (const auto& [list, languages] : details.regional) {
    if (std::ranges::contains(
            base::SplitStringPiece(languages, " ", base::TRIM_WHITESPACE,
                                   base::SPLIT_WANT_NONEMPTY),
            language)) {
      lists.push_back(list);
    }
  }
  return lists;
}

}  // namespace bundled_ublock
