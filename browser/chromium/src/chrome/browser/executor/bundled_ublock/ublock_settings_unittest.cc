// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/bundled_ublock/ublock_settings.h"

#include "base/test/values_test_util.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace bundled_ublock {
namespace {

using base::test::ParseJsonDict;

const std::vector<std::string> kDefaults = {"easylist", "ublock-filters"};

TEST(UBlockSettingsTest, ImportedListsReplaceAnUntouchedSelection) {
  EXPECT_EQ(MergeSettings(ParseJsonDict(R"({"selectedFilterLists":
                      ["user-filters", "ublock-filters", "easylist"]})"),
                          ParseJsonDict(R"({"selectedFilterLists":
                      ["user-filters", "easylist", "FRA-0"]})"),
                          kDefaults),
            ParseJsonDict(R"({"selectedFilterLists":
        ["user-filters", "easylist", "FRA-0"]})"));
}

TEST(UBlockSettingsTest, AddsToSettingsThePersonAlreadyChanged) {
  EXPECT_EQ(MergeSettings(ParseJsonDict(R"json({
      "selectedFilterLists": ["user-filters", "DEU-0"],
      "user-filters": "! mine\n\nexample.test##.ad\n",
      "netWhitelist": ["one.test"],
      "hostnameSwitchesString": "no-popups: one.test true",
      "uiTheme": "dark"
    })json"),
                          ParseJsonDict(R"json({
      "selectedFilterLists": ["user-filters", "easylist"],
      "user-filters": "example.test##.ad\nother.test##.promo",
      "netWhitelist": ["two.test", "one.test"],
      "hostnameSwitchesString": "no-popups: two.test true",
      "uiTheme": "light",
      "collapseBlocked": false
    })json"),
                          kDefaults),
            ParseJsonDict(R"json({
      "selectedFilterLists": ["user-filters", "DEU-0", "easylist"],
      "user-filters":
        "! mine\n\nexample.test##.ad\nother.test##.promo",
      "netWhitelist": ["one.test", "two.test"],
      "hostnameSwitchesString":
        "no-popups: one.test true\nno-popups: two.test true",
      "collapseBlocked": false
    })json"));
}

TEST(UBlockSettingsTest, ImportingTwiceChangesNothing) {
  const auto imported = ParseJsonDict(R"json({
    "selectedFilterLists": ["user-filters", "easylist", "FRA-0"],
    "user-filters": "one.test##.ad\n! note\ntwo.test##.ad",
    "netWhitelist": ["one.test"],
    "largeMediaSize": 90
  })json");
  auto current = ParseJsonDict(R"json({
    "selectedFilterLists": ["user-filters", "easylist", "ublock-filters"]
  })json");
  current.Merge(MergeSettings(current, imported, kDefaults));
  EXPECT_EQ(current, imported);
  EXPECT_TRUE(MergeSettings(current, imported, kDefaults).empty());
}

TEST(UBlockSettingsTest, IgnoresUnexpectedValues) {
  EXPECT_TRUE(MergeSettings(base::DictValue(), ParseJsonDict(R"json({
    "selectedFilterLists": [],
    "importedLists": "text",
    "user-filters": ["list"],
    "uiTheme": {"nested": true}
  })json"),
                            kDefaults)
                  .empty());
}

}  // namespace
}  // namespace bundled_ublock
