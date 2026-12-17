// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/squishy_sync_main_extra_parts.h"

#include "chrome/browser/executor/squishy_sync/squishy_sync_service.h"
#include "chrome/browser/executor/squishy_sync/squishy_sync_service_factory.h"

namespace squishy_sync {

SquishySyncMainExtraParts::SquishySyncMainExtraParts() = default;
SquishySyncMainExtraParts::~SquishySyncMainExtraParts() = default;

void SquishySyncMainExtraParts::PreEarlyInitialization() {
  SyncConfig::ApplyConfigFile();
}

void SquishySyncMainExtraParts::PreProfileInit() {
  SquishySyncServiceFactory::GetInstance();
}

}  // namespace squishy_sync
