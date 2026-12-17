// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/overlay_hit_test.h"

#include <memory>
#include <utility>

#include "ui/views/controls/native/native_view_host.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/view_targeter.h"

namespace squishy_shell {

OverlayHitTest::OverlayHitTest(views::WebView* overlay) : overlay_(overlay) {
  overlay_->SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
  overlay_->holder()->SetNativeViewMouseHitTestRects(rects_);
}

OverlayHitTest::~OverlayHitTest() {
  overlay_->SetEventTargeter(nullptr);
}

void OverlayHitTest::Set(std::vector<gfx::Rect> rects, bool full_window) {
  rects_ = std::move(rects);
  full_window_ = full_window;
  // The holder fills the overlay, so the coordinates are the same; nullopt is
  // the native view's normal hit testing (all of it).
  overlay_->holder()->SetNativeViewMouseHitTestRects(
      full_window_ ? std::nullopt
                   : std::optional<std::vector<gfx::Rect>>(rects_));
}

bool OverlayHitTest::DoesIntersectRect(const views::View* target,
                                       const gfx::Rect& rect) const {
  if (full_window_) {
    return true;
  }
  for (const gfx::Rect& region : rects_) {
    if (region.Intersects(rect)) {
      return true;
    }
  }
  return false;
}

}  // namespace squishy_shell
