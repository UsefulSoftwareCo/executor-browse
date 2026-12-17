// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/media_bridge.h"

#include <optional>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/media_session.h"
#include "content/public/browser/web_contents.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "services/media_session/public/cpp/media_image.h"
#include "services/media_session/public/cpp/media_metadata.h"
#include "services/media_session/public/mojom/media_session.mojom.h"
#include "third_party/skia/include/core/SkBitmap.h"

namespace squishy_shell {

// One tab's media session, mirrored from its MediaSessionObserver stream.
class MediaBridge::TabSession
    : public media_session::mojom::MediaSessionObserver {
 public:
  TabSession(MediaBridge* owner, tabs::TabInterface* tab)
      : owner_(owner), tab_(tab) {
    content::MediaSession::Get(tab->GetContents())
        ->AddObserver(receiver_.BindNewPipeAndPassRemote());
  }

  tabs::TabInterface* tab() { return tab_; }
  bool HasSession() const {
    return info_ &&
           info_->state !=
               media_session::mojom::MediaSessionInfo::SessionState::kInactive;
  }
  bool playing() const {
    return info_ && info_->playback_state ==
                        media_session::mojom::MediaPlaybackState::kPlaying;
  }

  base::DictValue Describe() const {
    base::DictValue dict;
    dict.Set("tabId", TabsBridge::IdOf(tab_));
    dict.Set("title",
             metadata_ ? base::UTF16ToUTF8(metadata_->title) : std::string());
    dict.Set("artist",
             metadata_ ? base::UTF16ToUTF8(metadata_->artist) : std::string());
    dict.Set("album",
             metadata_ ? base::UTF16ToUTF8(metadata_->album) : std::string());
    if (!artwork_.empty()) {
      dict.Set("artworkDataUrl", artwork_);
    }
    dict.Set("playing", playing());
    return dict;
  }

  // media_session::mojom::MediaSessionObserver:
  void MediaSessionInfoChanged(
      media_session::mojom::MediaSessionInfoPtr info) override {
    info_ = std::move(info);
    owner_->ScheduleUpdate();
  }
  void MediaSessionMetadataChanged(
      const std::optional<media_session::MediaMetadata>& metadata) override {
    metadata_ = metadata;
    owner_->ScheduleUpdate();
  }
  void MediaSessionActionsChanged(
      const std::vector<media_session::mojom::MediaSessionAction>& actions)
      override {}
  void MediaSessionImagesChanged(
      const base::flat_map<media_session::mojom::MediaSessionImageType,
                           std::vector<media_session::MediaImage>>& images)
      override {
    auto it =
        images.find(media_session::mojom::MediaSessionImageType::kArtwork);
    if (it == images.end() || it->second.empty()) {
      artwork_.clear();
      owner_->ScheduleUpdate();
      return;
    }
    content::MediaSession::Get(tab_->GetContents())
        ->GetMediaImageBitmap(
            it->second.front(), /*minimum_size_px=*/64,
            /*desired_size_px=*/256,
            base::BindOnce(&TabSession::OnArtwork, weak_factory_.GetWeakPtr()));
  }
  void MediaSessionPositionChanged(
      const std::optional<media_session::MediaPosition>& position) override {}

 private:
  void OnArtwork(const SkBitmap& bitmap) {
    artwork_ = PngDataUrl(bitmap);
    owner_->ScheduleUpdate();
  }

  const raw_ptr<MediaBridge> owner_;
  const raw_ptr<tabs::TabInterface> tab_;
  media_session::mojom::MediaSessionInfoPtr info_;
  std::optional<media_session::MediaMetadata> metadata_;
  std::string artwork_;
  mojo::Receiver<media_session::mojom::MediaSessionObserver> receiver_{this};
  base::WeakPtrFactory<TabSession> weak_factory_{this};
};

MediaBridge::MediaBridge(SquishyShellHost& host) : host_(host) {
  host_->browser()->GetTabStripModel()->AddObserver(this);
  SyncTabs();
}

// TabStripModelObserver unregisters itself (the Browser may be mid-teardown).
MediaBridge::~MediaBridge() {
  sessions_.clear();
}

void MediaBridge::RegisterMethods(MethodTable& methods) {
  methods.Add("media.list", base::BindRepeating(&MediaBridge::List,
                                                weak_factory_.GetWeakPtr()));
  methods.Add("media.action", base::BindRepeating(&MediaBridge::Action,
                                                  weak_factory_.GetWeakPtr()));
}

void MediaBridge::SyncTabs() {
  TabStripModel* model = host_->browser()->GetTabStripModel();
  std::map<int32_t, std::unique_ptr<TabSession>> sessions;
  for (int i = 0; i < model->count(); ++i) {
    tabs::TabInterface* tab = model->GetTabAtIndex(i);
    const int32_t id = tab->GetHandle().raw_value();
    auto it = sessions_.find(id);
    if (it != sessions_.end()) {
      sessions[id] = std::move(it->second);
    } else {
      sessions[id] = std::make_unique<TabSession>(this, tab);
    }
  }
  const bool removed = sessions.size() < sessions_.size();
  sessions_.swap(sessions);
  if (removed) {
    ScheduleUpdate();
  }
}

void MediaBridge::OnTabStripModelChanged(
    TabStripModel* tab_strip_model,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  if (change.type() == TabStripModelChange::kInserted ||
      change.type() == TabStripModelChange::kRemoved ||
      change.type() == TabStripModelChange::kReplaced) {
    SyncTabs();
  }
}

base::ListValue MediaBridge::ListSessions() {
  base::ListValue list;
  for (const auto& [id, session] : sessions_) {
    if (session->HasSession()) {
      list.Append(session->Describe());
    }
  }
  return list;
}

void MediaBridge::ScheduleUpdate() {
  if (update_scheduled_) {
    return;
  }
  update_scheduled_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(&MediaBridge::EmitUpdate, weak_factory_.GetWeakPtr()));
}

void MediaBridge::EmitUpdate() {
  update_scheduled_ = false;
  host_->Emit("MediaUpdated",
              base::DictValue().Set("sessions", ListSessions()));
}

void MediaBridge::List(const base::DictValue& params, RpcCallback callback) {
  std::move(callback).Run(Ok(ListSessions()));
}

void MediaBridge::Action(const base::DictValue& params, RpcCallback callback) {
  ASSIGN_OR_RETURN(tabs::TabInterface * tab, TabsBridge::FindTab(params),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  ASSIGN_OR_RETURN(std::string action, ReqString(params, "action"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  content::MediaSession* session =
      content::MediaSession::Get(tab->GetContents());
  auto it = sessions_.find(tab->GetHandle().raw_value());
  const bool playing = it != sessions_.end() && it->second->playing();
  using SuspendType = media_session::mojom::MediaSession::SuspendType;
  if (action == "play" || (action == "toggle" && !playing)) {
    session->Resume(SuspendType::kUI);
  } else if (action == "pause" || action == "toggle") {
    session->Suspend(SuspendType::kUI);
  } else if (action == "next") {
    session->NextTrack();
  } else if (action == "previous") {
    session->PreviousTrack();
  } else {
    std::move(callback).Run(
        Error("action must be play, pause, toggle, next or previous"));
    return;
  }
  std::move(callback).Run(Ok());
}

}  // namespace squishy_shell
