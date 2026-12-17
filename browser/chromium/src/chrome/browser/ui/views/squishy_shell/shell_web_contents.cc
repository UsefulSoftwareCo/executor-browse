// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shell_web_contents.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/process/kill.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/profiles/profile.h"
// Only //chrome/browser/ui:ui has it, which depends on //chrome/browser and so
// on this target; the chrome binary links both.
#include "chrome/browser/ui/browser_tabstrip.h"  // nogncheck
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/squishy_shell/shell_appearance.h"
#include "chrome/browser/ui/views/squishy_shell/shell_assets.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "components/javascript_dialogs/app_modal_dialog_manager.h"
#include "content/public/browser/host_zoom_map.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/page.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/referrer.h"
#include "net/base/net_errors.h"
#include "net/http/http_response_headers.h"
#include "third_party/blink/public/common/input/web_gesture_event.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/mojom/page/draggable_region.mojom.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/page_transition_types.h"
#include "url/origin.h"
#include "url/url_constants.h"

namespace squishy_shell {

ShellWebContents::ShellWebContents(SquishyShellHost& host,
                                   Role role,
                                   GURL url)
    : host_(host), role_(role), url_(std::move(url)) {
  // Every shell page of the window shares one SiteInstance, so Layer 0,
  // Layer 2 and all titlebars run in one renderer process.
  content::WebContents::CreateParams params(host_->profile(),
                                            host_->shell_site_instance());
  // A browser-initiated about:blank navigation can choose an unrelated
  // SiteInstance and launch a throwaway renderer for each shell page.
  // Initialize the frame in the window's shell renderer instead.
  params.desired_renderer_state =
      content::WebContents::CreateParams::kInitializeAndWarmupRendererProcess;
  web_contents_ = content::WebContents::Create(params);
  AllowAssetNavigation(web_contents_.get(), host_->shell_url());
  web_contents_->SetDelegate(this);
  Observe(web_contents_.get());
  web_contents_->SetSupportsDraggableRegions(true);
  // No pinch or double-tap zoom (content drops them before the delegate sees
  // them; PreHandleGestureEvent() drops the rest).
  web_contents_->SetIgnoreZoomGestures(true);
  // Layer 2 and pane titlebars are transparent by design. Layer 0 starts
  // opaque with a system-matched neutral color so boot never exposes an
  // uninitialized compositor surface, and flips transparent when vibrancy is
  // on.
  SetOpaqueBackground(role_ == Role::kBase);
  AttachBridge();
  auto* frame = web_contents_->GetPrimaryMainFrame();
  if (frame->IsRenderFrameLive()) {
    // Process launch can outlast the bridge timeout. Start that clock only
    // once the renderer can answer the setup commands.
    priming_ = true;
    frame->GetProcess()->PostTaskWhenProcessIsReady(base::BindOnce(
        &ShellWebContents::WaitForBridge, weak_factory_.GetWeakPtr()));
  }
}

ShellWebContents::~ShellWebContents() {
  Observe(nullptr);
  bridge_.reset();
  web_contents_->SetDelegate(nullptr);
}

void ShellWebContents::Load() {
  Navigate(url_);
}

void ShellWebContents::Reload() {
  draggable_region_.setEmpty();
  if (draggable_region_changed_) {
    draggable_region_changed_.Run();
  }
  Navigate(url_);
}

void ShellWebContents::Prewarm() {
  if (!priming_ && !web_contents_->GetPrimaryMainFrame()->IsRenderFrameLive()) {
    StartPriming();
  }
}

void ShellWebContents::Navigate(const GURL& url) {
  url_ = url;
  if (priming_) {
    // Loads when priming ends.
    primed_url_ = url_;
    return;
  }
  if (!web_contents_->GetPrimaryMainFrame()->IsRenderFrameLive()) {
    primed_url_ = url_;
    StartPriming();
    return;
  }
  content::NavigationController::LoadURLParams params(url_);
  params.transition_type = ui::PAGE_TRANSITION_AUTO_TOPLEVEL;
  web_contents_->GetController().LoadURLWithParams(params);
}

void ShellWebContents::StartPriming() {
  priming_ = true;
  web_contents_->GetController().LoadURL(
      GURL(url::kAboutBlankURL), content::Referrer(),
      ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
}

void ShellWebContents::RenderFrameCreated(
    content::RenderFrameHost* render_frame_host) {
  // The first document (before any navigation commits) is a primary main
  // frame too; later ones arrive through PrimaryPageChanged().
  if (render_frame_host->IsInPrimaryMainFrame()) {
    LockZoom(render_frame_host);
  }
}

void ShellWebContents::PrimaryPageChanged(content::Page& page) {
  // A new document may have a new RenderFrameHost, which no temporary level
  // covers yet.
  LockZoom(&page.GetMainDocument());
}

void ShellWebContents::LockZoom(content::RenderFrameHost* render_frame_host) {
  content::HostZoomMap* zoom_map =
      content::HostZoomMap::GetForWebContents(web_contents_.get());
  if (!zoom_map || !render_frame_host->IsRenderFrameLive()) {
    return;
  }
  const content::GlobalRenderFrameHostId id = render_frame_host->GetGlobalId();
  if (zoom_map->UsesTemporaryZoomLevel(id) &&
      content::HostZoomMap::GetZoomLevel(web_contents_.get(), id) == 0) {
    return;
  }
  zoom_map->SetTemporaryZoomLevel(id, 0);
}

double ShellWebContents::GetZoomLevel() {
  return content::HostZoomMap::GetZoomLevel(web_contents_.get());
}

void ShellWebContents::DidFinishNavigation(content::NavigationHandle* handle) {
  if (!priming_) {
    CheckLoadFailure(handle);
    return;
  }
  if (!handle->IsInPrimaryMainFrame() || !handle->HasCommitted() ||
      primed_timeout_.IsRunning()) {
    return;
  }
  // A crash during setup discards pending DevTools commands. Start a fresh
  // session on the recovered frame before loading the shell document.
  if (!bridge_->installed()) {
    AttachBridge();
  }
  WaitForBridge();
}

void ShellWebContents::AttachBridge() {
  bridge_ = std::make_unique<ShellBridge>(
      this, web_contents_.get(), url::Origin::Create(host_->shell_url()));
  bridge_->Attach();
}

void ShellWebContents::WaitForBridge() {
  // Wait for the binding and script before loading the shell. With no
  // DevTools acknowledgement, keep the existing timeout for recovery.
  primed_timeout_.Start(FROM_HERE, base::Seconds(3),
                        base::BindOnce(&ShellWebContents::LoadPrimedUrl,
                                       weak_factory_.GetWeakPtr()));
  // OnInstalled can call back synchronously.
  bridge_->OnInstalled(base::BindOnce(&ShellWebContents::LoadPrimedUrl,
                                      weak_factory_.GetWeakPtr()));
}

void ShellWebContents::CheckLoadFailure(content::NavigationHandle* handle) {
  if (!handle->IsInPrimaryMainFrame() || handle->IsSameDocument() ||
      handle->GetURL().IsAboutBlank()) {
    return;
  }
  const net::Error error = handle->GetNetErrorCode();
  // ERR_ABORTED: another navigation (a reload, say) replaced this one.
  if (error != net::OK && error != net::ERR_ABORTED) {
    host_->OnShellFailed(this, net::ErrorToString(error));
    return;
  }
  const net::HttpResponseHeaders* headers = handle->GetResponseHeaders();
  if (handle->HasCommitted() && headers && headers->response_code() >= 400) {
    host_->OnShellFailed(
        this, base::StrCat(
                  {"HTTP ", base::NumberToString(headers->response_code())}));
  }
}

void ShellWebContents::PrimaryMainFrameRenderProcessGone(
    base::TerminationStatus status) {
  if (bridge_) {
    bridge_->ResetContext();
  }
  // Discard startup callbacks belonging to the old renderer.
  weak_factory_.InvalidateWeakPtrs();
  primed_timeout_.Stop();
  priming_ = false;
  primed_url_.reset();
  // A renderer the browser ended on purpose (shutdown, the warm pool going)
  // is no failure.
  if (status == base::TERMINATION_STATUS_NORMAL_TERMINATION ||
      status == base::TERMINATION_STATUS_STILL_RUNNING) {
    return;
  }
  host_->OnShellFailed(
      this,
      base::StrCat({"renderer gone (termination status ",
                    base::NumberToString(static_cast<int>(status)), ")"}));
}

void ShellWebContents::LoadPrimedUrl() {
  primed_timeout_.Stop();
  if (!priming_) {
    return;
  }
  priming_ = false;
  if (!primed_url_) {
    // A warm titlebar: it waits, primed, for Navigate().
    return;
  }
  GURL url = std::move(*primed_url_);
  primed_url_.reset();
  // Avoid navigating from inside a bridge callback or navigation commit.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&ShellWebContents::Navigate,
                                weak_factory_.GetWeakPtr(), std::move(url)));
}

void ShellWebContents::SetOpaqueBackground(bool opaque) {
  if (!opaque || role_ != Role::kBase) {
    web_contents_->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
    return;
  }
  web_contents_->SetPageBaseBackgroundColor(ShellBackdropColor());
}

void ShellWebContents::SetDraggableRegionChangedCallback(
    base::RepeatingClosure callback) {
  draggable_region_changed_ = std::move(callback);
}

content::WebContents* ShellWebContents::OpenURLFromTab(
    content::WebContents* source,
    const content::OpenURLParams& params,
    base::OnceCallback<void(content::NavigationHandle&)>
        navigation_handle_callback) {
  // The shell navigates itself within its own origin; anything else it opens
  // (a link to the web, a new-tab disposition) becomes a tab of the window.
  if (params.disposition == WindowOpenDisposition::CURRENT_TAB &&
      url::Origin::Create(params.url).IsSameOriginWith(host_->shell_url())) {
    web_contents_->GetController().LoadURLWithParams(
        content::NavigationController::LoadURLParams(params));
    return web_contents_.get();
  }
  NavigateParams nav(host_->browser(), params.url, params.transition);
  nav.disposition =
      params.disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB
          ? WindowOpenDisposition::NEW_BACKGROUND_TAB
          : WindowOpenDisposition::NEW_FOREGROUND_TAB;
  nav.referrer = params.referrer;
  nav.user_gesture = params.user_gesture;
  ::Navigate(&nav);
  return nav.navigated_or_inserted_contents;
}

content::WebContents* ShellWebContents::AddNewContents(
    content::WebContents* source,
    std::unique_ptr<content::WebContents> new_contents,
    const GURL& target_url,
    WindowOpenDisposition disposition,
    const blink::mojom::WindowFeatures& window_features,
    bool user_gesture,
    bool* was_blocked) {
  // window.open() from the shell: a tab of the window, which the shell lays
  // out like any other.
  return chrome::AddWebContents(
      host_->browser(), source, std::move(new_contents), target_url,
      disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB
          ? WindowOpenDisposition::NEW_BACKGROUND_TAB
          : WindowOpenDisposition::NEW_FOREGROUND_TAB,
      window_features, NavigateParams::WindowAction::kNoAction, user_gesture);
}

content::KeyboardEventProcessingResult ShellWebContents::PreHandleKeyboardEvent(
    content::WebContents* source,
    const input::NativeWebKeyboardEvent& event) {
  const content::KeyboardEventProcessingResult result =
      host_->PreHandleKeyboardEvent(event);
  if (result != content::KeyboardEventProcessingResult::NOT_HANDLED) {
    return result;
  }
  return host_->browser_view()->PreHandleKeyboardEvent(event);
}

bool ShellWebContents::HandleKeyboardEvent(
    content::WebContents* source,
    const input::NativeWebKeyboardEvent& event) {
  // Keys the shell page did not take go to the browser (Cmd+T, Cmd+W, menus).
  return host_->browser_view()->HandleKeyboardEvent(event);
}

bool ShellWebContents::PreHandleGestureEvent(
    content::WebContents* source,
    const blink::WebGestureEvent& event) {
  // Pinch (a touchscreen's, or a trackpad's: macOS magnify, Linux touchpad
  // pinch) and double-tap / smart-magnify never reach a shell page: it stays
  // at page scale 1. This also drops the synthetic Ctrl+wheel a trackpad
  // pinch sends a page first, so a shell cannot be zoomed through it either.
  switch (event.GetType()) {
    case blink::WebInputEvent::Type::kGesturePinchBegin:
    case blink::WebInputEvent::Type::kGesturePinchUpdate:
    case blink::WebInputEvent::Type::kGesturePinchEnd:
    case blink::WebInputEvent::Type::kGestureDoubleTap:
      return true;
    default:
      return false;
  }
}

void ShellWebContents::ContentsZoomChange(bool zoom_in) {
  // Ctrl+wheel over a shell page (content consumes it and asks the delegate;
  // the stock browser would zoom the active tab): nothing zooms. The page-
  // zoom commands (Ctrl/Cmd +, -, 0) act on the active tab, never here.
}

bool ShellWebContents::CanOverscrollContent() {
  // No history-swipe or overscroll glow over the shell's own UI.
  return false;
}

void ShellWebContents::DraggableRegionsChanged(
    const std::vector<blink::mojom::DraggableRegionPtr>& regions,
    content::WebContents* contents) {
  // Regions apply in order, later ones winning: drag adds, no-drag removes.
  SkRegion region;
  for (const blink::mojom::DraggableRegionPtr& item : regions) {
    const SkIRect rect =
        SkIRect::MakeXYWH(item->bounds.x(), item->bounds.y(),
                          item->bounds.width(), item->bounds.height());
    region.op(rect,
              item->draggable ? SkRegion::kUnion_Op : SkRegion::kDifference_Op);
  }
  draggable_region_ = std::move(region);
  if (draggable_region_changed_) {
    draggable_region_changed_.Run();
  }
}

content::JavaScriptDialogManager* ShellWebContents::GetJavaScriptDialogManager(
    content::WebContents* source) {
  return javascript_dialogs::AppModalDialogManager::GetInstance();
}

void ShellWebContents::CloseContents(content::WebContents* source) {
  // window.close() in the shell: the window lives on. Reload instead, which is
  // what a shell asking to go away almost always wants.
}

void ShellWebContents::OnShellInvoke(ShellBridge* bridge,
                                     const std::string& method,
                                     base::DictValue params,
                                     RpcCallback callback) {
  host_->Dispatch(this, method, std::move(params), std::move(callback));
}

void ShellWebContents::OnShellReady(ShellBridge* bridge) {
  host_->OnShellReady(this);
}

}  // namespace squishy_shell
