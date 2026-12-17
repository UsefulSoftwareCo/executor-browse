#!/usr/bin/env python3
# Copyright 2026 The Malleable Authors
# Use of this source code is governed by a BSD-style license that can be
# found in the LICENSE file.
"""Generates patches/executor-browse-branding.patch from a vanilla Chromium tree.

usage: gen-executor-browse-branding.py <vanilla chromium src> <out patch>

Deterministic: rerun after a Chromium bump instead of hand-rebasing the patch.
What it rebrands (and nothing else):
  - chrome/app/theme/chromium/BRANDING: product/company name, Mac bundle id.
  - chrome/app/chromium_strings.grd: "Chromium" -> "Executor Browse" in English
    message text only (not ids, descriptions, "ChromiumOS"/"Chromium OS",
    "The Chromium Authors" copyright, or chromium.org URLs). The grd has
    fallback_to_english="true", so other locales show these English strings.
    IDS_PRODUCT_NAME drives the macOS app menu (About/Hide/Quit Executor Browse).
  - User-data directories: ~/Library/Application Support/Malleable and
    ~/.config/malleable, preserved for existing Executor Browse profiles.
  - macOS Keychain item: "Malleable Safe Storage".
"""
import difflib, pathlib, re, sys

SRC = pathlib.Path(sys.argv[1])
OUT = pathlib.Path(sys.argv[2])
NAME = "Executor Browse"
# Keep the established profile and Keychain names across upgrades.
PROFILE = "Malleable"


def branding(text):
    repl = {
        "COMPANY_FULLNAME": "Useful Software Company",
        "COMPANY_SHORTNAME": "Useful Software Company",
        "PRODUCT_FULLNAME": NAME,
        "PRODUCT_SHORTNAME": NAME,
        "PRODUCT_INSTALLER_FULLNAME": f"{NAME} Installer",
        "PRODUCT_INSTALLER_SHORTNAME": f"{NAME} Installer",
        "COPYRIGHT": "Copyright @LASTCHANGE_YEAR@ The Chromium Authors and The Malleable Authors. All rights reserved.",
        "MAC_BUNDLE_ID": "dev.malleable.browser",
    }
    out = []
    for line in text.splitlines(keepends=True):
        key = line.split("=", 1)[0]
        out.append(f"{key}={repl[key]}\n" if key in repl else line)
    return "".join(out)


WORD = re.compile(r"Chromium(?!\s?OS)(?! Authors)")


def strings(text):
    # Only text between a <message ...> start tag and </message>.
    def fix_body(m):
        return m.group(1) + WORD.sub(NAME, m.group(2)) + m.group(3)
    return re.sub(r"(<message\b[^>]*>)(.*?)(</message>)", fix_body, text,
                  flags=re.S)


def one(text, old, new):
    assert text.count(old) == 1, (old, text.count(old))
    return text.replace(old, new)


EDITS = {
    "chrome/app/theme/chromium/BRANDING": branding,
    "chrome/app/chromium_strings.grd": strings,
    "chrome/common/chrome_paths_mac.mm": lambda t: one(
        t, '      product_dir_name = "Chromium";\n',
        f'      product_dir_name = "{PROFILE}";\n'),
    "chrome/common/chrome_paths_linux.cc": lambda t: one(
        t, '  std::string data_dir_basename = "chromium";\n',
        f'  std::string data_dir_basename = "{PROFILE.lower()}";\n'),
    "components/os_crypt/common/keychain_password_mac.mm": lambda t: one(one(
        t, 'const char kDefaultServiceName[] = "Chromium Safe Storage";',
        f'const char kDefaultServiceName[] = "{PROFILE} Safe Storage";'),
        'const char kDefaultAccountName[] = "Chromium";',
        f'const char kDefaultAccountName[] = "{PROFILE}";'),
}

parts = []
for rel, fn in sorted(EDITS.items()):
    before = (SRC / rel).read_text(encoding="utf-8")
    after = fn(before)
    assert after != before, rel
    parts.append(f"diff --git a/{rel} b/{rel}\n")
    parts += difflib.unified_diff(before.splitlines(keepends=True),
                                  after.splitlines(keepends=True),
                                  f"a/{rel}", f"b/{rel}", n=3)
OUT.write_text("".join(parts), encoding="utf-8")
print(f"wrote {OUT}")
