#!/usr/bin/env bash
# Copyright 2026 The Malleable Authors
# Use of this source code is governed by a BSD-style license that can be
# found in the LICENSE file.
#
# macOS guardrail on a Linux build: runs clang -fsyntax-only, with
# //chrome/browser/ui's Linux flags, over every .cc of views/executor (whose
# Executor target is macOS-only) and squishy_shell (which Linux builds too;
# checking it here keeps the count stable). .mm files need the macOS SDK and
# are skipped, as are *_unittest.cc (these flags lack gtest; the
# squishy_host_unittests target compiles and runs them). This catches a
# rebase that breaks them (a missing include, a symbol from a dropped patch)
# before a Mac build. Errors fail; warnings are listed, as the real builds use
# treat_warnings_as_errors=false. It needs a Linux tree that has already built
# chrome, so the generated headers exist (protocol/executor.h and mojom).
#
# usage: syntax-check-mac-only.sh <src> [out dir, default out/Default]
set -uo pipefail
SRC=$(cd "${1:?src}" && pwd); OUT=${2:-out/Default}
cd "$SRC/$OUT"
N=obj/chrome/browser/ui/ui.ninja
var() { sed -n "s/^$1 = //p" "$N" | head -1; }
# The macOS-only action //chrome/browser/ui/views/executor:command_names.
GEN=$(mktemp -d); trap 'rm -rf "$GEN"' EXIT
mkdir -p "$GEN/chrome/browser/ui/views/executor"
python3 ../../chrome/browser/ui/views/executor/gen_command_names.py \
  ../../chrome/app/chrome_command_ids.h "$GEN/chrome/browser/ui/views/executor/command_names.inc"
FLAGS="$(var defines) $(var include_dirs) -I$GEN $(var cflags) $(var cflags_cc)"
CLANG=../../third_party/llvm-build/Release+Asserts/bin/clang++
fail=0; n=0; skipped=""
for f in $(cd "$SRC" && ls chrome/browser/ui/views/executor/*.cc chrome/browser/ui/views/squishy_shell/*.cc |
           grep -v '_unittest\.cc$'); do
  n=$((n + 1))
  out=$(eval "$CLANG $FLAGS -fsyntax-only -fno-color-diagnostics ../../$f" 2>&1); rc=$?
  # Headers only macOS generates (its remote_cocoa mojom) cannot be checked here.
  if [ $rc -ne 0 ] && grep -q "fatal error: 'components/remote_cocoa/.*mojom.h' file not found" <<<"$out"; then
    skipped="$skipped $f"; n=$((n - 1)); continue
  fi
  if [ $rc -ne 0 ]; then fail=$((fail + 1)); echo "FAIL $f"; grep -E 'error' <<<"$out" | head -5; fi
  grep -E 'warning:' <<<"$out" | sed "s#^#  warning in $f: #" | head -3
done
echo "syntax-only: $((n - fail))/$n translation units compile${skipped:+; needs macOS-generated mojom:$skipped}"
[ $fail -eq 0 ]
