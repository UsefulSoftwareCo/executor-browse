// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PAGE_STATUS_BRIDGE_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PAGE_STATUS_BRIDGE_H_

#include <cstdint>
#include <map>

#include "base/memory/raw_ref.h"
#include "base/memory/scoped_refptr.h"
#include "base/scoped_observation.h"
#include "base/values.h"
#include "chrome/browser/media/webrtc/media_stream_capture_indicator.h"
#include "url/gurl.h"

namespace content {
class WebContents;
}  // namespace content

namespace squishy_shell {

class SquishyShellHost;

// The live status of a window's pages that stock chrome shows around the
// page: the link under the pointer (the status bubble), camera, microphone
// and screen capture (the tab's media indicators) and blocked popups (the
// location bar's content setting icon). The shell hides that chrome, so it
// gets them as TabTargetUrlChanged events and TabSnapshot fields.
class PageStatusBridge : public MediaStreamCaptureIndicator::Observer {
 public:
  explicit PageStatusBridge(SquishyShellHost& host);
  PageStatusBridge(const PageStatusBridge&) = delete;
  PageStatusBridge& operator=(const PageStatusBridge&) = delete;
  ~PageStatusBridge() override;

  // TabSnapshot's capturingCamera, capturingMicrophone, capturingScreen and
  // blockedPopups of `contents`.
  static void AddToSnapshot(content::WebContents* contents,
                            base::DictValue& snapshot);

  // A tab of the window hovers a link (`url`) or stopped hovering one (an
  // empty `url`): TabTargetUrlChanged {tabId, url}, once per change, so
  // moving the pointer over one link sends nothing more.
  void OnTargetUrlChanged(content::WebContents* source, const GURL& url);

  // MediaStreamCaptureIndicator::Observer: a tab of this window starts or
  // stops capturing; its TabUpdated follows without waiting for the
  // browser's next UI update.
  void OnIsCapturingVideoChanged(content::WebContents* contents,
                                 bool is_capturing_video) override;
  void OnIsCapturingAudioChanged(content::WebContents* contents,
                                 bool is_capturing_audio) override;
  void OnIsCapturingTabChanged(content::WebContents* contents,
                               bool is_capturing_tab) override;
  void OnIsCapturingWindowChanged(content::WebContents* contents,
                                  bool is_capturing_window) override;
  void OnIsCapturingDisplayChanged(content::WebContents* contents,
                                   bool is_capturing_display) override;

 private:
  // TabUpdated for `contents`, if it is a tab of this window.
  void NoteCaptureChanged(content::WebContents* contents);

  const raw_ref<SquishyShellHost> host_;
  scoped_refptr<MediaStreamCaptureIndicator> capture_indicator_;
  base::ScopedObservation<MediaStreamCaptureIndicator,
                          MediaStreamCaptureIndicator::Observer>
      capture_observation_{this};
  // The last target URL sent, by tab handle (tabs of this window only).
  std::map<int32_t, GURL> target_urls_;
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_PAGE_STATUS_BRIDGE_H_
