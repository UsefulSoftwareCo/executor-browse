// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_review.h"

#include "base/values.h"

namespace squishy_shell {

RpcResult ReviewImportExtensions() {
  return Ok(base::Value(true));
}

}  // namespace squishy_shell
