// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_WEB_CONTENTS_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_WEB_CONTENTS_H_

#include <memory>
#include <optional>
#include <vector>

#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/process/kill.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/squishy_shell/shell_bridge.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_contents_observer.h"
#include "third_party/skia/include/core/SkRegion.h"
#include "url/gurl.h"

namespace squishy_shell {

class SquishyShellHost;

// A WebContents of the shell itself (not a tab): Layer 0, Layer 2 or a pane's
// titlebar. It carries the window.__malleableShell bridge, reports its
// -webkit-app-region areas, hands keyboard shortcuts to the shell and the
// browser, and opens the links and windows it starts as tabs of the window.
//
// A shell page is the browser's own UI: it never zooms. Pinch (touchscreen or
// trackpad, which on macOS also arrives as a synthetic Ctrl+wheel), a
// double-tap or smart-magnify, Ctrl+wheel and the page-zoom commands leave it
// at 100% and page scale 1, whatever HostZoomMap holds for the shell's host
// (a tab on the same origin zoomed by the person) or as the profile's
// default zoom. Tabs keep every kind of zoom.
class ShellWebContents : public content::WebContentsDelegate,
                         public content::WebContentsObserver,
                         public ShellBridge::Delegate {
 public:
  enum class Role { kBase, kOverlay, kPaneChrome };

  ShellWebContents(SquishyShellHost& host, Role role, GURL url);
  ShellWebContents(const ShellWebContents&) = delete;
  ShellWebContents& operator=(const ShellWebContents&) = delete;
  ~ShellWebContents() override;

  Role role() const { return role_; }
  content::WebContents* web_contents() { return web_contents_.get(); }
  ShellBridge& bridge() { return *bridge_; }
  const GURL& url() const { return url_; }

  // Navigates to url(). Reload() loads it again from scratch (the recovery
  // rail), so a shell that broke its own state starts over.
  void Load();
  // Readies a live renderer with the bridge installed on about:blank, so a
  // later Navigate() loads the shell page with no priming round trip (the
  // host's warm titlebar pool).
  void Prewarm();
  void Reload();
  void Navigate(const GURL& url);

  // Controls whether the WebContents paints a solid theme-matched fallback
  // color (vibrancy="none" / boot) or transparent pixels (vibrancy active).
  void SetOpaqueBackground(bool opaque);

  // The -webkit-app-region: drag area, in the WebContents' DIP coordinates.
  const SkRegion& draggable_region() const { return draggable_region_; }
  void SetDraggableRegionChangedCallback(base::RepeatingClosure callback);

  // content::WebContentsDelegate:
  content::WebContents* OpenURLFromTab(
      content::WebContents* source,
      const content::OpenURLParams& params,
      base::OnceCallback<void(content::NavigationHandle&)>
          navigation_handle_callback) override;
  content::WebContents* AddNewContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> new_contents,
      const GURL& target_url,
      WindowOpenDisposition disposition,
      const blink::mojom::WindowFeatures& window_features,
      bool user_gesture,
      bool* was_blocked) override;
  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(
      content::WebContents* source,
      const input::NativeWebKeyboardEvent& event) override;
  bool HandleKeyboardEvent(content::WebContents* source,
                           const input::NativeWebKeyboardEvent& event) override;
  bool PreHandleGestureEvent(content::WebContents* source,
                             const blink::WebGestureEvent& event) override;
  void ContentsZoomChange(bool zoom_in) override;
  bool CanOverscrollContent() override;
  void DraggableRegionsChanged(
      const std::vector<blink::mojom::DraggableRegionPtr>& regions,
      content::WebContents* contents) override;
  content::JavaScriptDialogManager* GetJavaScriptDialogManager(
      content::WebContents* source) override;
  void CloseContents(content::WebContents* source) override;

  // content::WebContentsObserver:
  void RenderFrameCreated(content::RenderFrameHost* render_frame_host) override;
  void PrimaryPageChanged(content::Page& page) override;
  void DidFinishNavigation(content::NavigationHandle* handle) override;
  void PrimaryMainFrameRenderProcessGone(
      base::TerminationStatus status) override;

  // ShellBridge::Delegate:
  void OnShellInvoke(ShellBridge* bridge,
                     const std::string& method,
                     base::DictValue params,
                     RpcCallback callback) override;
  void OnShellReady(ShellBridge* bridge) override;

  // The zoom level of the shell page shown now (0 is 100%), for debug.state.
  double GetZoomLevel();

 private:
  // Pins `render_frame_host` (a main frame of this WebContents) at 100%: a
  // temporary zoom level of 0 outranks the host's and the default level.
  void LockZoom(content::RenderFrameHost* render_frame_host);
  void LoadPrimedUrl();
  // A finished shell navigation that failed (a network error, or HTTP 5xx)
  // goes to the host's fallback logic.
  void CheckLoadFailure(content::NavigationHandle* handle);
  void AttachBridge();
  void WaitForBridge();
  // Recover a missing frame (e.g. after a crash) via a blank navigation.
  void StartPriming();

  const raw_ref<SquishyShellHost> host_;
  const Role role_;
  GURL url_;
  std::unique_ptr<content::WebContents> web_contents_;
  std::unique_ptr<ShellBridge> bridge_;
  SkRegion draggable_region_;
  // The first shell script must see the bridge, even in a warm renderer.
  bool priming_ = false;
  // What loads once priming ends; unset for a warm titlebar nobody took yet.
  std::optional<GURL> primed_url_;
  base::OneShotTimer primed_timeout_;
  base::RepeatingClosure draggable_region_changed_;
  base::WeakPtrFactory<ShellWebContents> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_WEB_CONTENTS_H_
