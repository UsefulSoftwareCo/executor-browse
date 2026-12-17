// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_OVERLAY_HIT_TEST_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_OVERLAY_HIT_TEST_H_

#include <optional>
#include <vector>

#include "base/memory/raw_ptr.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/view_targeter_delegate.h"

namespace views {
class WebView;
}  // namespace views

namespace squishy_shell {

// Region-based click-through for Layer 2 (shell.setLayout's overlayRects).
// Layer 2 draws over the whole window, but takes pointer and wheel input only
// inside the declared rects; everywhere else input reaches Layer 1 panes and
// Layer 0 beneath. With no rects it is fully click-through; full-window
// (overlayFullWindow) it takes all of it.
//
// Two levels must agree: the views targeter (which views::View is under a
// point: drives BrowserView::NonClientHitTest and the AppKit content view's
// choice between views and native subviews), and the native view's own
// -hitTest: (NativeViewHost::SetNativeViewMouseHitTestRects), because on macOS
// AppKit hands mouse events to the topmost web contents NSView directly.
class OverlayHitTest : public views::ViewTargeterDelegate {
 public:
  explicit OverlayHitTest(views::WebView* overlay);
  OverlayHitTest(const OverlayHitTest&) = delete;
  OverlayHitTest& operator=(const OverlayHitTest&) = delete;
  ~OverlayHitTest() override;

  // In the overlay view's coordinates. `full_window` takes every point of
  // the overlay view instead (the rects stay, for when it ends).
  void Set(std::vector<gfx::Rect> rects, bool full_window);
  const std::vector<gfx::Rect>& rects() const { return rects_; }
  bool full_window() const { return full_window_; }

  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target,
                         const gfx::Rect& rect) const override;

 private:
  const raw_ptr<views::WebView> overlay_;
  std::vector<gfx::Rect> rects_;
  bool full_window_ = false;
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_OVERLAY_HIT_TEST_H_
