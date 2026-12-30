// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_SETTINGS_H_
#define CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_SETTINGS_H_

#include <string>
#include <vector>

#include "base/values.h"

namespace bundled_ublock {

// What to change in uBlock Origin's storage to bring in the settings of
// another copy. An import adds and never takes away:
// - The filter lists replace the selection a new profile starts with. If the
//   person already chose their own, the imported lists join them.
// - Custom filters, trusted sites, rules and switches join the ones there.
// - Any other setting only fills in for one that was never changed.
// Values of an unexpected type are ignored.
base::DictValue MergeSettings(const base::DictValue& current,
                              const base::DictValue& imported,
                              const std::vector<std::string>& default_lists);

}  // namespace bundled_ublock

#endif  // CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_SETTINGS_H_
