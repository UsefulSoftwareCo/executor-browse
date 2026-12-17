// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_STATE_FILE_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_STATE_FILE_H_

#include <optional>
#include <string>

#include "base/files/file_path.h"
#include "base/values.h"
#include "chrome/browser/executor/malleable_config/malleable_config.h"

namespace squishy_sync {

// Lives on the profile's file sequence. The ordinary state contains cursors
// and fingerprints. Pending edits that need actual URLs or bookmark data
// must be authenticated and encrypted before they can reach disk.
class SyncStateFile {
 public:
  SyncStateFile(base::FilePath profile,
                std::string device_id,
                std::optional<malleable_config::RecoveryKey> key);
  ~SyncStateFile();

  std::optional<base::DictValue> Read();
  void Write(base::DictValue state, base::DictValue pending);

 private:
  std::string AssociatedData(const base::DictValue& state) const;
  std::optional<base::DictValue> Open(const base::DictValue& state,
                                      const base::Value& sealed) const;

  const base::FilePath path_;
  const std::string device_id_;
  const std::optional<malleable_config::RecoveryKey> key_;
};

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_STATE_FILE_H_
