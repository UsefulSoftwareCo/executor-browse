// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_CONTEXT_STORAGE_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_CONTEXT_STORAGE_H_

#include <map>
#include <string>
#include <string_view>
#include <vector>

#include "base/functional/callback_forward.h"
#include "base/types/expected.h"
#include "url/origin.h"

namespace content {
class BrowserContext;
class StoragePartition;
}  // namespace content

namespace squishy_sync {

// The sync protocol's name for the profile's own (default) StoragePartition.
// Every other context is a lowercase UUID v4 (executor::IsValidContextId()).
inline constexpr char kDefaultContextId[] = "default";

// "default" or a valid context id.
bool IsSyncContextId(std::string_view context_id);

// The default partition for "default", else the context's partition (created
// lazily). Null for anything IsSyncContextId() rejects.
content::StoragePartition* GetSyncContextPartition(
    content::BrowserContext* browser_context,
    std::string_view context_id);

// An http(s) origin exactly as URL.origin prints it ("https://a.example",
// no path, no trailing slash), or why `text` is not one.
base::expected<url::Origin, std::string> ParseStorageOrigin(
    std::string_view text);

// localStorage keys and values, UTF-8.
using StorageItems = std::map<std::string, std::string>;

using GetStorageCallback =
    base::OnceCallback<void(base::expected<StorageItems, std::string>)>;
using SetStorageCallback =
    base::OnceCallback<void(base::expected<void, std::string>)>;

// Every localStorage item of `origin` (first-party storage key) in the
// partition of `context_id`, read through the partition's
// LocalStorageControl: no tab and no renderer needed. UI thread only.
void GetOriginStorage(content::BrowserContext* browser_context,
                      std::string_view context_id,
                      const url::Origin& origin,
                      GetStorageCallback callback);

// Replaces every localStorage item of `origin` in the partition of
// `context_id` with `items`. Open pages of the origin see the change as
// storage events from another source. UI thread only.
void SetOriginStorage(content::BrowserContext* browser_context,
                      std::string_view context_id,
                      const url::Origin& origin,
                      StorageItems items,
                      SetStorageCallback callback);

// Writes `puts` and removes `deletes` in localStorage of `origin` in the
// partition of `context_id`, leaving every other key as it is: unlike
// SetOriginStorage(), a key a page writes meanwhile survives. `before` is
// what the caller last read (the old values the area's observers are told).
// UI thread only.
void UpdateOriginStorage(content::BrowserContext* browser_context,
                         std::string_view context_id,
                         const url::Origin& origin,
                         const StorageItems& before,
                         StorageItems puts,
                         std::vector<std::string> deletes,
                         SetStorageCallback callback);

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_CONTEXT_STORAGE_H_
