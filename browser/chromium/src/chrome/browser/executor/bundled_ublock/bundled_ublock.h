// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_BUNDLED_UBLOCK_H_
#define CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_BUNDLED_UBLOCK_H_

#include "base/functional/callback_forward.h"
#include "base/values.h"

class Profile;

namespace bundled_ublock {

// "on" or "off". Without it uBlock Origin is on, except in a headless browser
// and in one that `sq` runs for agents.
inline constexpr char kSwitch[] = "executor-ublock";

// Gives `profile` the uBlock Origin package that ships beside the browser, or
// updates the copy it has. The package is unmodified and installs like any
// other extension: Chromium verifies its signature, and it gets the
// permissions in its manifest and nothing more. People can turn it off, not
// remove it, so it is always there to turn on again.
void Start(Profile* profile);

// Adds settings from another copy of uBlock Origin (see MergeSettings) and
// starts uBlock Origin again to use them. It stays off if it is off. Answers
// false if the settings could not be saved.
void ImportSettings(Profile* profile,
                    base::DictValue settings,
                    base::OnceCallback<void(bool)> done);

// Switches uBlock Origin off the way a person does, for one who had it off in
// the browser they come from.
void TurnOff(Profile* profile);

}  // namespace bundled_ublock

#endif  // CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_BUNDLED_UBLOCK_H_
