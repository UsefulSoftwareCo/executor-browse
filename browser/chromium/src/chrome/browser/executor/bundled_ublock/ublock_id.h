// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_ID_H_
#define CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_ID_H_

namespace bundled_ublock {

// Every official uBlock Origin package is signed with the same key, and the
// id is that key's hash. A package signed by anyone else has another id and
// does not install.
inline constexpr char kExtensionId[] = "fkgkibajhfbepljeaefdnfnegdcjomkh";

}  // namespace bundled_ublock

#endif  // CHROME_BROWSER_EXECUTOR_BUNDLED_UBLOCK_UBLOCK_ID_H_
