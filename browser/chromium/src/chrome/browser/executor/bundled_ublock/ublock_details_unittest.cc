// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/bundled_ublock/ublock_details.h"

#include <string>
#include <vector>

#include "testing/gtest/include/gtest/gtest.h"

namespace bundled_ublock {
namespace {

using Lists = std::vector<std::string>;

TEST(UBlockDetailsTest, ChoosesTheListsForALanguage) {
  const auto details = ParseDetails(R"json({
    "id": "fkgkibajhfbepljeaefdnfnegdcjomkh",
    "version": "1.2.3",
    "lists": ["easylist", "ublock-filters"],
    "regional": {"DEU-0": "de dsb", "FRA-0": "br fr"}
  })json");
  ASSERT_TRUE(details);
  EXPECT_EQ(details->version, base::Version("1.2.3"));
  EXPECT_EQ(ListsForLocale(*details, "en-US"),
            (Lists{"easylist", "ublock-filters"}));
  EXPECT_EQ(ListsForLocale(*details, "de"),
            (Lists{"easylist", "ublock-filters", "DEU-0"}));
  EXPECT_EQ(ListsForLocale(*details, "fr-CA"),
            (Lists{"easylist", "ublock-filters", "FRA-0"}));
  EXPECT_EQ(ListsForLocale(*details, ""),
            (Lists{"easylist", "ublock-filters"}));
}

TEST(UBlockDetailsTest, RejectsAnotherExtensionAndIncompleteDetails) {
  EXPECT_FALSE(ParseDetails(""));
  EXPECT_FALSE(ParseDetails("[]"));
  EXPECT_FALSE(ParseDetails(R"json({
    "id": "cjpalhdlnbpafiamejdnhcphjbkeiagm",
    "version": "1.2.3", "lists": ["easylist"]
  })json"));
  EXPECT_FALSE(ParseDetails(R"json({
    "id": "fkgkibajhfbepljeaefdnfnegdcjomkh",
    "version": "new", "lists": ["easylist"]
  })json"));
  EXPECT_FALSE(ParseDetails(R"json({
    "id": "fkgkibajhfbepljeaefdnfnegdcjomkh",
    "version": "1.2.3", "lists": []
  })json"));
}

}  // namespace
}  // namespace bundled_ublock
