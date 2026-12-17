// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shell_appearance.h"

#include "build/build_config.h"

#if BUILDFLAG(IS_MAC)
#include "chrome/browser/ui/views/squishy_shell/shell_mac.h"
#else
#include <optional>

#include "base/strings/stringprintf.h"
#include "ui/native_theme/native_theme.h"
#endif

namespace squishy_shell {

#if BUILDFLAG(IS_MAC)

bool IsDarkAppearance() {
  return mac::IsDarkAppearance();
}

std::string AccentColor() {
  return mac::AccentColor();
}

#else

bool IsDarkAppearance() {
  const ui::NativeTheme* theme = ui::NativeTheme::GetInstanceForNativeUi();
  return theme && theme->preferred_color_scheme() ==
                      ui::NativeTheme::PreferredColorScheme::kDark;
}

std::string AccentColor() {
  const ui::NativeTheme* theme = ui::NativeTheme::GetInstanceForNativeUi();
  // Without a desktop accent color, GNOME's default blue.
  const SkColor color = (theme ? theme->user_color() : std::nullopt)
                            .value_or(SkColorSetRGB(0x35, 0x84, 0xe4));
  return base::StringPrintf("#%02x%02x%02x", SkColorGetR(color),
                            SkColorGetG(color), SkColorGetB(color));
}

#endif

SkColor ShellBackdropColor() {
  return IsDarkAppearance() ? SkColorSetRGB(0x12, 0x16, 0x1f)
                            : SkColorSetRGB(0xec, 0xee, 0xf2);
}

}  // namespace squishy_shell
