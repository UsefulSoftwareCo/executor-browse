// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/signin/signin_util_win.h"

namespace signin_util {

// Squishy has no Google sign-in preferences. Leave any Windows credential
// provider refresh token untouched, including on first launch.
void SigninWithCredentialProviderIfPossible(Profile*) {}

bool ReauthWithCredentialProviderIfPossible(Profile*) {
  return false;
}

void SetTurnSyncOnHelperDelegateForTesting(
    std::unique_ptr<TurnSyncOnHelper::Delegate>) {}

}  // namespace signin_util
