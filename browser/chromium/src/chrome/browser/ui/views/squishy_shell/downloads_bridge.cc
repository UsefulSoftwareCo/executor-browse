// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/downloads_bridge.h"

#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/types/expected.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "components/download/public/common/download_item.h"
#include "components/download/public/common/download_source.h"
#include "components/download/public/common/download_url_parameters.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/download_manager.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/storage_partition_config.h"
#include "content/public/browser/web_contents.h"
#include "net/traffic_annotation/network_traffic_annotation.h"

namespace squishy_shell {

namespace {

std::string StateName(download::DownloadItem* item) {
  switch (item->GetState()) {
    case download::DownloadItem::IN_PROGRESS:
      return item->IsPaused() ? "paused" : "inProgress";
    case download::DownloadItem::COMPLETE:
      return "complete";
    case download::DownloadItem::CANCELLED:
      return "cancelled";
    case download::DownloadItem::INTERRUPTED:
      return "interrupted";
    default:
      return "unknown";
  }
}

// Whether the list shows `item`: not a temporary or transient download (a
// save-as or a download an extension or the system made for itself).
bool IsListed(download::DownloadItem* item) {
  return !item->IsTemporary() && !item->IsTransient();
}

// Whether `a` and `b` name the same StoragePartition: the same cookie jar
// and storage, whatever their blob URL fallback.
bool IsSamePartition(const content::StoragePartitionConfig& a,
                     const content::StoragePartitionConfig& b) {
  return a.partition_domain() == b.partition_domain() &&
         a.partition_name() == b.partition_name() &&
         a.in_memory() == b.in_memory();
}

// A live main frame of `profile`'s tabs in `partition`, to start a download
// in that partition: DownloadManager::DownloadUrl() takes a download's
// partition from its frame, and is otherwise in the default one.
content::RenderFrameHost* FindFrameInPartition(
    Profile* profile,
    const content::StoragePartitionConfig& partition) {
  for (BrowserWindowInterface* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != profile) {
      continue;
    }
    TabStripModel* model = browser->GetTabStripModel();
    for (int i = 0; model && i < model->count(); ++i) {
      content::RenderFrameHost* frame =
          model->GetTabAtIndex(i)->GetContents()->GetPrimaryMainFrame();
      if (frame && frame->IsRenderFrameLive() &&
          IsSamePartition(frame->GetStoragePartition()->GetConfig(),
                          partition)) {
        return frame;
      }
    }
  }
  return nullptr;
}

// Downloads the URL of an interrupted or cancelled download again, as the
// stock download bubble's Retry does, when it cannot resume: in the
// download's own StoragePartition (its Space's cookies), never another's.
base::expected<void, std::string> RetryDownload(
    Profile* profile,
    content::DownloadManager* manager,
    download::DownloadItem* item) {
  net::NetworkTrafficAnnotationTag traffic_annotation =
      net::DefineNetworkTrafficAnnotation("squishy_shell_download_retry", R"(
        semantics {
          sender: "Executor Browse shell downloads"
          description:
            "Downloads a file again after its download was interrupted or "
            "cancelled and cannot be resumed."
          trigger:
            "The user selects Retry on a failed download in the Executor Browse "
            "shell's downloads list."
          data: "None"
          destination: WEBSITE
        }
        policy {
          cookies_allowed: YES
          cookies_store: "user"
          setting:
            "This feature cannot be disabled by settings, but it's only "
            "triggered by user request."
          policy_exception_justification: "Not implemented."
        })");
  const content::StoragePartitionConfig partition =
      manager->SerializedEmbedderDownloadDataToStoragePartitionConfig(
          item->GetSerializedEmbedderDownloadData());
  // The last URL in the chain, as resumption and the bubble's Retry use.
  std::unique_ptr<download::DownloadUrlParameters> params;
  if (partition.is_default()) {
    params = std::make_unique<download::DownloadUrlParameters>(
        item->GetURL(), traffic_annotation);
  } else {
    // Another Space's download: a frame of that Space starts it, so its
    // request carries that Space's cookies (and the new download records
    // that Space for a later resume), as stock chrome://downloads' Retry
    // starts from a frame. Without one the request would be the default
    // Space's.
    content::RenderFrameHost* frame = FindFrameInPartition(profile, partition);
    if (!frame) {
      return base::unexpected(std::string(
          "This download came from another Space: open a tab in that Space "
          "to retry it"));
    }
    params =
        frame->CreateDownloadUrlParameters(item->GetURL(), traffic_annotation);
    // The original request's initiator, not the frame's page.
    params->set_initiator(item->GetRequestInitiator());
  }
  // A person asked for it: the download is not the page's.
  params->set_content_initiated(false);
  params->set_download_source(download::DownloadSource::RETRY);
  manager->DownloadUrl(std::move(params));
  return base::ok();
}

}  // namespace

DownloadsBridge::DownloadsBridge(SquishyShellHost& host) : host_(host) {
  notifier_ = std::make_unique<download::AllDownloadItemNotifier>(
      host_->profile()->GetDownloadManager(), this);
}

DownloadsBridge::~DownloadsBridge() = default;

// static
base::DictValue DownloadsBridge::Describe(download::DownloadItem* item) {
  base::DictValue dict;
  dict.Set("id", item->GetGuid());
  dict.Set("url", item->GetURL().spec());
  dict.Set("filename", item->GetFileNameToReportUser().AsUTF8Unsafe());
  dict.Set("path", item->GetTargetFilePath().AsUTF8Unsafe());
  dict.Set("state", StateName(item));
  dict.Set("paused", item->IsPaused());
  dict.Set("dangerous", item->IsDangerous());
  dict.Set("canResume", item->CanResume());
  // The completed file is still on disk (as far as the last check knows).
  dict.Set("exists", !item->GetFileExternallyRemoved());
  dict.Set("mimeType", item->GetMimeType());
  dict.Set("receivedBytes", static_cast<double>(item->GetReceivedBytes()));
  dict.Set("totalBytes", static_cast<double>(item->GetTotalBytes()));
  dict.Set("percent", item->PercentComplete());
  dict.Set("startTime", JsTime(item->GetStartTime()));
  if (!item->GetEndTime().is_null()) {
    dict.Set("endTime", JsTime(item->GetEndTime()));
  }
  return dict;
}

void DownloadsBridge::RegisterMethods(MethodTable& methods) {
  methods.Add(
      "downloads.list",
      base::BindRepeating(&DownloadsBridge::List, weak_factory_.GetWeakPtr()));
  methods.Add("downloads.action",
              base::BindRepeating(&DownloadsBridge::Action,
                                  weak_factory_.GetWeakPtr()));
}

void DownloadsBridge::OnDownloadCreated(content::DownloadManager* manager,
                                        download::DownloadItem* item) {
  host_->Emit("DownloadUpdated",
              base::DictValue().Set("download", Describe(item)));
}

void DownloadsBridge::OnDownloadUpdated(content::DownloadManager* manager,
                                        download::DownloadItem* item) {
  host_->Emit("DownloadUpdated",
              base::DictValue().Set("download", Describe(item)));
}

void DownloadsBridge::OnDownloadRemoved(content::DownloadManager* manager,
                                        download::DownloadItem* item) {
  base::DictValue download = Describe(item);
  download.Set("state", "removed");
  host_->Emit("DownloadUpdated",
              base::DictValue().Set("download", std::move(download)));
}

void DownloadsBridge::List(const base::DictValue& params,
                           RpcCallback callback) {
  content::DownloadManager::DownloadVector items;
  host_->profile()->GetDownloadManager()->GetAllDownloads(&items);
  base::ListValue list;
  for (download::DownloadItem* item : items) {
    if (IsListed(item)) {
      list.Append(Describe(item));
    }
  }
  std::move(callback).Run(Ok(std::move(list)));
}

void DownloadsBridge::Action(const base::DictValue& params,
                             RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string action, ReqString(params, "action"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  content::DownloadManager* manager = host_->profile()->GetDownloadManager();
  if (action == "clearCompleted") {
    // Every completed download leaves the list (and the history), as stock
    // chrome://downloads' Clear all does; no file on disk is deleted. An
    // interrupted or cancelled download stays: removing an interrupted one
    // deletes its partial file, which it needs to resume.
    content::DownloadManager::DownloadVector items;
    manager->GetAllDownloads(&items);
    std::vector<std::string> completed;
    for (download::DownloadItem* item : items) {
      if (IsListed(item) &&
          item->GetState() == download::DownloadItem::COMPLETE) {
        completed.push_back(item->GetGuid());
      }
    }
    // By id, each still complete when it goes: each Remove() destroys its
    // item, and its observers may change the others.
    for (const std::string& guid : completed) {
      download::DownloadItem* item = manager->GetDownloadByGuid(guid);
      if (item && item->GetState() == download::DownloadItem::COMPLETE) {
        item->Remove();
      }
    }
    std::move(callback).Run(Ok());
    return;
  }
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "id"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  download::DownloadItem* item = manager->GetDownloadByGuid(id);
  if (!item) {
    std::move(callback).Run(Error("No download " + id));
    return;
  }
  if (action == "pause") {
    item->Pause();
  } else if (action == "resume") {
    item->Resume(/*user_resume=*/true);
  } else if (action == "cancel") {
    item->Cancel(/*user_cancel=*/true);
  } else if (action == "open") {
    item->OpenDownload();
  } else if (action == "reveal" || action == "showInFolder") {
    item->ShowDownloadInShell();
  } else if (action == "remove") {
    item->Remove();
  } else if (action == "retry") {
    const download::DownloadItem::DownloadState state = item->GetState();
    if (state != download::DownloadItem::INTERRUPTED &&
        state != download::DownloadItem::CANCELLED) {
      std::move(callback).Run(
          Error("Only an interrupted or cancelled download can be retried"));
      return;
    }
    if (item->CanResume()) {
      // Picks up where it stopped.
      item->Resume(/*user_resume=*/true);
    } else if (item->GetURL().is_valid()) {
      if (base::expected<void, std::string> retried =
              RetryDownload(host_->profile(), manager, item);
          !retried.has_value()) {
        std::move(callback).Run(Error(std::move(retried.error())));
        return;
      }
    } else {
      std::move(callback).Run(Error("Download " + id + " cannot be retried"));
      return;
    }
  } else {
    std::move(callback).Run(
        Error("action must be pause, resume, cancel, open, reveal, "
              "showInFolder, remove, retry or clearCompleted"));
    return;
  }
  std::move(callback).Run(Ok());
}

}  // namespace squishy_shell
