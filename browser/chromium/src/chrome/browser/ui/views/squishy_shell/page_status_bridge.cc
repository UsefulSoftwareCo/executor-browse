// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/page_status_bridge.h"

#include <utility>

#include "chrome/browser/media/webrtc/media_capture_devices_dispatcher.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "components/blocked_content/popup_blocker_tab_helper.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"

namespace squishy_shell {

PageStatusBridge::PageStatusBridge(SquishyShellHost& host)
    : host_(host),
      capture_indicator_(MediaCaptureDevicesDispatcher::GetInstance()
                             ->GetMediaStreamCaptureIndicator()) {
  if (capture_indicator_) {
    capture_observation_.Observe(capture_indicator_.get());
  }
}

PageStatusBridge::~PageStatusBridge() = default;

// static
void PageStatusBridge::AddToSnapshot(content::WebContents* contents,
                                     base::DictValue& snapshot) {
  scoped_refptr<MediaStreamCaptureIndicator> indicator =
      MediaCaptureDevicesDispatcher::GetInstance()
          ->GetMediaStreamCaptureIndicator();
  if (indicator) {
    snapshot.Set("capturingCamera", indicator->IsCapturingVideo(contents));
    snapshot.Set("capturingMicrophone", indicator->IsCapturingAudio(contents));
    // getDisplayMedia() of a screen, a window or a tab.
    snapshot.Set("capturingScreen", indicator->IsCapturingDisplay(contents) ||
                                        indicator->IsCapturingWindow(contents) ||
                                        indicator->IsCapturingTab(contents));
  }
  // As the location bar's popup icon: how many of the page's popups were
  // blocked since it loaded. Read when a TabSnapshot is made (a blocked
  // popup sends no event of its own).
  if (auto* popups =
          blocked_content::PopupBlockerTabHelper::FromWebContents(contents)) {
    snapshot.Set("blockedPopups",
                 static_cast<int>(popups->GetBlockedPopupsCount()));
  }
}

void PageStatusBridge::OnTargetUrlChanged(content::WebContents* source,
                                          const GURL& url) {
  tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(source);
  if (!tab || tab->GetBrowserWindowInterface() != host_->browser()) {
    return;
  }
  // Tabs that closed or moved to another window have nothing to send here.
  std::erase_if(target_urls_, [&](const auto& entry) {
    tabs::TabInterface* known = tabs::TabHandle(entry.first).Get();
    return !known || known->GetBrowserWindowInterface() != host_->browser();
  });
  GURL& last = target_urls_[tab->GetHandle().raw_value()];
  if (last == url) {
    return;
  }
  last = url;
  host_->Emit("TabTargetUrlChanged", base::DictValue()
                                         .Set("tabId", TabsBridge::IdOf(tab))
                                         .Set("url", url.spec()));
}

void PageStatusBridge::OnIsCapturingVideoChanged(content::WebContents* contents,
                                                 bool is_capturing_video) {
  NoteCaptureChanged(contents);
}

void PageStatusBridge::OnIsCapturingAudioChanged(content::WebContents* contents,
                                                 bool is_capturing_audio) {
  NoteCaptureChanged(contents);
}

void PageStatusBridge::OnIsCapturingTabChanged(content::WebContents* contents,
                                               bool is_capturing_tab) {
  NoteCaptureChanged(contents);
}

void PageStatusBridge::OnIsCapturingWindowChanged(
    content::WebContents* contents,
    bool is_capturing_window) {
  NoteCaptureChanged(contents);
}

void PageStatusBridge::OnIsCapturingDisplayChanged(
    content::WebContents* contents,
    bool is_capturing_display) {
  NoteCaptureChanged(contents);
}

void PageStatusBridge::NoteCaptureChanged(content::WebContents* contents) {
  tabs::TabInterface* tab =
      contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
  if (tab && tab->GetBrowserWindowInterface() == host_->browser()) {
    host_->tabs().NoteTabUpdated(contents);
  }
}

}  // namespace squishy_shell
