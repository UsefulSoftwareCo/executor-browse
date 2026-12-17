// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/squishy_sync_service_factory.h"

#include <optional>
#include <utility>

#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/executor/squishy_sync/squishy_sync_service.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/common/chrome_constants.h"
#include "components/keyed_service/core/service_access_type.h"

namespace squishy_sync {

// static
SquishySyncServiceFactory* SquishySyncServiceFactory::GetInstance() {
  static base::NoDestructor<SquishySyncServiceFactory> instance;
  return instance.get();
}

// static
SquishySyncService* SquishySyncServiceFactory::GetForProfile(
    Profile* profile) {
  return static_cast<SquishySyncService*>(
      GetInstance()->GetServiceForBrowserContext(profile, /*create=*/false));
}

SquishySyncServiceFactory::SquishySyncServiceFactory()
    : ProfileKeyedServiceFactory("SquishySyncService",
                                 ProfileSelections::BuildForRegularProfile()) {
  DependsOn(HistoryServiceFactory::GetInstance());
  DependsOn(BookmarkModelFactory::GetInstance());
}

SquishySyncServiceFactory::~SquishySyncServiceFactory() = default;

std::unique_ptr<KeyedService>
SquishySyncServiceFactory::BuildServiceInstanceForBrowserContext(
    content::BrowserContext* context) const {
  std::optional<SyncConfig> config = SyncConfig::FromCommandLine();
  if (!config) {
    return nullptr;
  }
  Profile* profile = Profile::FromBrowserContext(context);
  // Two profiles are two identities to the hub: only the Default profile is
  // the device itself.
  const std::string dir = profile->GetBaseName().AsUTF8Unsafe();
  if (dir != chrome::kInitialProfile) {
    config->device_id = SanitizeDeviceId(config->device_id + ":" + dir);
  }
  return std::make_unique<SquishySyncService>(
      profile, std::move(*config),
      HistoryServiceFactory::GetForProfile(profile,
                                           ServiceAccessType::EXPLICIT_ACCESS),
      BookmarkModelFactory::GetForBrowserContext(profile));
}

bool SquishySyncServiceFactory::ServiceIsCreatedWithBrowserContext() const {
  return true;
}

bool SquishySyncServiceFactory::ServiceIsNULLWhileTesting() const {
  return true;
}

}  // namespace squishy_sync
