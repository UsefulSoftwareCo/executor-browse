// Copyright 2026 The Executor Browser Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

// The `Executor` domain's viewer windows ("viewer"): ExecutorHandler's
// PresentTab. The work is in viewer_window.{h,mm}.

#include <optional>
#include <string>
#include <utility>

#include "base/strings/string_util.h"
#include "base/types/expected.h"
#include "chrome/browser/devtools/protocol/executor.h"
#include "chrome/browser/executor/context_partition.h"
#include "chrome/browser/ui/views/executor/executor_handler.h"
#include "chrome/browser/ui/views/executor/tab_targets.h"
#include "chrome/browser/ui/views/executor/viewer_window.h"

namespace executor {

namespace {

using protocol::Response;

// A title bar shows far less; this only bounds what is kept.
constexpr size_t kMaxTitleBytes = 256;

}  // namespace

Response ExecutorHandler::PresentTab(const std::string& target_id,
                                     const std::string& context_id,
                                     std::optional<std::string> title,
                                     std::optional<int> width,
                                     std::optional<int> height,
                                     int* out_window_id) {
  if (!ViewerWindowsEnabled()) {
    return Response::ServerError(kViewerWindowsDisabledMessage);
  }
  if (!IsValidContextId(context_id)) {
    return Response::InvalidParams("contextId must be a lowercase UUID v4");
  }
  base::expected<tabs::TabInterface*, std::string> tab =
      FindTabByTargetId(target_id);
  if (!tab.has_value()) {
    return Response::InvalidParams(tab.error());
  }
  base::expected<void, std::string> allowed =
      CheckViewerTab(*tab, context_id, owner_.get());
  if (!allowed.has_value()) {
    return Response::InvalidParams(allowed.error());
  }

  ViewerWindowRequest request;
  request.context_id = context_id;
  if (title) {
    base::TruncateUTF8ToByteSize(*title, kMaxTitleBytes, &request.title);
  }
  request.width = width;
  request.height = height;
  base::expected<int, std::string> window_id =
      PresentTabInViewerWindow(*tab, std::move(request));
  if (!window_id.has_value()) {
    return Response::ServerError(window_id.error());
  }
  *out_window_id = *window_id;
  return Response::Success();
}

}  // namespace executor
