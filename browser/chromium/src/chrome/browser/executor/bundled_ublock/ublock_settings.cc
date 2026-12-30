// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/bundled_ublock/ublock_settings.h"

#include <algorithm>
#include <set>
#include <string_view>
#include <utility>

#include "base/containers/fixed_flat_set.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"

namespace bundled_ublock {
namespace {

constexpr char kLists[] = "selectedFilterLists";
constexpr char kUserFilters[] = "user-filters";

// Kept as arrays of strings.
constexpr auto kArrays = base::MakeFixedFlatSet<std::string_view>(
    {kLists, "importedLists", "netWhitelist"});

// Kept as one string with an entry on each line.
constexpr auto kLines = base::MakeFixedFlatSet<std::string_view>(
    {"dynamicFilteringString", "externalLists", "hostnameSwitchesString",
     "urlFilteringString", kUserFilters});

std::vector<std::string> Strings(const base::ListValue& list) {
  std::vector<std::string> strings;
  for (const auto& entry : list) {
    if (entry.is_string()) {
      strings.push_back(entry.GetString());
    }
  }
  return strings;
}

base::ListValue Union(const base::ListValue* first,
                      const base::ListValue& second) {
  base::ListValue result;
  std::set<std::string> seen;
  for (const auto* list : {first, &second}) {
    if (!list) {
      continue;
    }
    for (auto& entry : Strings(*list)) {
      if (seen.insert(entry).second) {
        result.Append(std::move(entry));
      }
    }
  }
  return result;
}

// Keeps the text there as it is, comments and blank lines included, and adds
// the lines it lacks.
std::string JoinLines(const std::string& there, const std::string& added) {
  std::set<std::string_view> seen;
  for (const auto line : base::SplitStringPiece(
           there, "\n", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
    seen.insert(line);
  }
  std::string result(base::TrimString(there, "\r\n", base::TRIM_TRAILING));
  if (result.empty()) {
    return added;
  }
  for (const auto line : base::SplitStringPiece(
           added, "\n", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
    if (!seen.contains(line)) {
      result += "\n";
      result += line;
    }
  }
  return result;
}

bool IsDefault(const base::ListValue& lists,
               const std::vector<std::string>& default_lists) {
  auto chosen = Strings(lists);
  std::erase(chosen, kUserFilters);
  auto defaults = default_lists;
  std::ranges::sort(chosen);
  std::ranges::sort(defaults);
  return chosen == defaults;
}

}  // namespace

base::DictValue MergeSettings(const base::DictValue& current,
                              const base::DictValue& imported,
                              const std::vector<std::string>& default_lists) {
  base::DictValue changes;
  for (const auto [key, value] : imported) {
    base::Value next;
    if (kArrays.contains(key)) {
      if (!value.is_list()) {
        continue;
      }
      const auto* there = current.FindList(key);
      if (key == kLists) {
        if (value.GetList().empty()) {
          continue;
        }
        if (there && IsDefault(*there, default_lists)) {
          there = nullptr;
        }
      }
      next = base::Value(Union(there, value.GetList()));
    } else if (kLines.contains(key)) {
      if (!value.is_string()) {
        continue;
      }
      const auto* there = current.FindString(key);
      next = base::Value(there ? JoinLines(*there, value.GetString())
                               : value.GetString());
    } else {
      if (current.contains(key) ||
          !(value.is_bool() || value.is_int() || value.is_string())) {
        continue;
      }
      next = value.Clone();
    }
    const auto* there = current.Find(key);
    if (!there || *there != next) {
      changes.Set(key, std::move(next));
    }
  }
  return changes;
}

}  // namespace bundled_ublock
