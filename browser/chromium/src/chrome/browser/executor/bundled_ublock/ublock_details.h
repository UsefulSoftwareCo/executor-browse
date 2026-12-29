// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_DETAILS_H_
#define CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_DETAILS_H_

#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/version.h"
#include "chrome/browser/executor/bundled_ublock/ublock_id.h"

namespace bundled_ublock {

// resources/ublock/ublock.json, written when the browser is packaged.
struct Details {
  Details();
  Details(const Details&);
  ~Details();

  base::Version version;
  // The filter lists a new profile starts with.
  std::vector<std::string> lists;
  // Lists for particular languages: list to its space separated languages.
  std::map<std::string, std::string> regional;
};

std::optional<Details> ParseDetails(std::string_view json);

// The lists for a new profile in a browser running in `locale` ("de-CH").
std::vector<std::string> ListsForLocale(const Details& details,
                                        std::string_view locale);

}  // namespace bundled_ublock

#endif  // CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_DETAILS_H_
