// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_APPEARANCE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_APPEARANCE_H_

#include <string>

#include "third_party/skia/include/core/SkColor.h"

// The system appearance the shell follows, on every platform: macOS asks
// AppKit (shell_mac.h), Linux the native theme (GTK / the desktop portal).
namespace squishy_shell {

bool IsDarkAppearance();

// The accent color, "#rrggbb".
std::string AccentColor();

// The solid neutral that Layer 0 and the shell's host view paint until the
// shell draws (or while window.setVibrancy is "none"), matching the
// appearance, so a booting window never shows an uninitialized surface.
SkColor ShellBackdropColor();

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_APPEARANCE_H_
