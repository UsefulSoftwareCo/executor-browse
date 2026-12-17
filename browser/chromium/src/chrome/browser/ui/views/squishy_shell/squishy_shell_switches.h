// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_SWITCHES_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_SWITCHES_H_

namespace switches {

// Replaces the stock tab strip, toolbar, bookmarks bar and side
// panel of every normal browser window with a web shell loaded from this
// http(s) URL (Layer 0 at the URL, Layer 2 at the URL with ?layer=overlay),
// which lays out the window's tabs as native panes through
// window.__malleableShell (browser/shell-protocol/src/protocol.ts).
inline constexpr char kSquishyShell[] = "malleable-shell";

// The shell a window switches to when the --malleable-shell one
// cannot run: its Layer 0 fails to load (a network error, or HTTP 5xx) or its
// renderer crashes, twice within 10 seconds. Without it (or when it fails
// too) the window goes back to stock Chromium UI. Ctrl/Cmd+Alt+Shift+R and
// window.reloadShell try the --malleable-shell URL again.
inline constexpr char kSquishyShellFallback[] = "malleable-shell-fallback";

// Shell windows start in OS Mode (window.setOsMode): the window
// takes the whole display and the menu bar and Dock hide while it is key.
inline constexpr char kMalleableOsMode[] = "malleable-os-mode";

// Comma-separated grants from malleable_config::kShellCapabilities.
// Methods without a grant return an error. Chromium handles permission
// prompts and JavaScript dialogs when their respective grants are absent.
inline constexpr char kSquishyShellCapabilities[] =
    "malleable-shell-capabilities";

}  // namespace switches

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_SHELL_SWITCHES_H_
