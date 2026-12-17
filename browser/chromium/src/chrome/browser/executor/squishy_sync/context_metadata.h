// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_CONTEXT_METADATA_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_CONTEXT_METADATA_H_

#include <string>

#include "base/callback_list.h"
#include "base/values.h"

class Profile;
namespace squishy_sync {
enum class MetadataEvent { kRemote, kAcknowledged, kCaughtUp };
using MetadataCallback = base::RepeatingCallback<
    void(Profile*, MetadataEvent, const base::DictValue&)>;
base::CallbackListSubscription ObserveMetadata(MetadataCallback callback);
base::CallbackListSubscription ObserveAgentAccess(
    Profile* profile,
    base::RepeatingClosure callback);
void PublishMetadata(Profile* profile,
                     const base::DictValue& space,
                     const std::string& mutation_id);
// Binds `context_id`'s StoragePartition to `vault_id` for `profile`'s sync
// client (Squishy Browser's rebindable context_bindings) and reconnects so
// the daemon receives the new Hello.vaultBindings. No-op without sync.
void BindContextToVault(Profile* profile,
                        const std::string& context_id,
                        const std::string& vault_id,
                        const std::string& instance_id);
}  // namespace squishy_sync
#endif
