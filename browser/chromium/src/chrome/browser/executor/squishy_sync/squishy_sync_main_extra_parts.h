// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_MAIN_EXTRA_PARTS_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_MAIN_EXTRA_PARTS_H_

#include "chrome/browser/chrome_browser_main_extra_parts.h"

namespace squishy_sync {

// Registers the sync client's keyed service before any profile is created,
// so every regular profile gets one under --malleable-sync-url.
class SquishySyncMainExtraParts : public ChromeBrowserMainExtraParts {
 public:
  SquishySyncMainExtraParts();
  SquishySyncMainExtraParts(const SquishySyncMainExtraParts&) = delete;
  SquishySyncMainExtraParts& operator=(const SquishySyncMainExtraParts&) =
      delete;
  ~SquishySyncMainExtraParts() override;

  // ChromeBrowserMainExtraParts:
  void PreEarlyInitialization() override;
  void PreProfileInit() override;
};

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_MAIN_EXTRA_PARTS_H_
