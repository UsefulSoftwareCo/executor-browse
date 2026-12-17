// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SERVICE_FACTORY_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SERVICE_FACTORY_H_

#include "base/no_destructor.h"
#include "chrome/browser/profiles/profile_keyed_service_factory.h"

class Profile;

namespace squishy_sync {

class SquishySyncService;

// One SquishySyncService per regular profile, created with the profile,
// only when --malleable-sync-url is given.
class SquishySyncServiceFactory : public ProfileKeyedServiceFactory {
 public:
  static SquishySyncServiceFactory* GetInstance();
  static SquishySyncService* GetForProfile(Profile* profile);

  SquishySyncServiceFactory(const SquishySyncServiceFactory&) = delete;
  SquishySyncServiceFactory& operator=(const SquishySyncServiceFactory&) =
      delete;

 private:
  friend base::NoDestructor<SquishySyncServiceFactory>;

  SquishySyncServiceFactory();
  ~SquishySyncServiceFactory() override;

  // BrowserContextKeyedServiceFactory:
  std::unique_ptr<KeyedService> BuildServiceInstanceForBrowserContext(
      content::BrowserContext* context) const override;
  bool ServiceIsCreatedWithBrowserContext() const override;
  bool ServiceIsNULLWhileTesting() const override;
};

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SERVICE_FACTORY_H_
