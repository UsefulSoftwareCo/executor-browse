// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/sync_socket.h"

#include <optional>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/logging.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "net/base/isolation_info.h"
#include "net/storage_access_api/status.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/constants.h"
#include "services/network/public/mojom/client_security_state.mojom.h"
#include "services/network/public/mojom/network_context.mojom.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace squishy_sync {

namespace {

// The hub sends whole cookie jars and origin snapshots; bound a runaway one.
constexpr size_t kMaxIncomingMessageBytes = 64 * 1024 * 1024;

constexpr net::NetworkTrafficAnnotationTag kSyncTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("squishy_sync_socket", R"(
        semantics {
          sender: "Executor Browse sync client"
          description:
            "The WebSocket to the person's own Executor Browse sync hub that keeps "
            "cookies, origin localStorage, history and bookmarks of their "
            "browser contexts in step across their devices."
          trigger: "Browser start with --malleable-sync-url."
          data:
            "Cookies, localStorage items, visited URLs and titles, "
            "bookmarks, and tab/fetch command results."
          destination: OTHER
          destination_other: "The sync hub named by --malleable-sync-url."
        }
        policy {
          cookies_allowed: NO
          setting: "Only runs with --malleable-sync-url."
          policy_exception_justification: "Not implemented."
        })");

}  // namespace

SyncSocket::SyncSocket(Delegate* delegate)
    : delegate_(delegate),
      readable_watcher_(FROM_HERE, mojo::SimpleWatcher::ArmingPolicy::MANUAL),
      writable_watcher_(FROM_HERE,
                        mojo::SimpleWatcher::ArmingPolicy::MANUAL) {}

SyncSocket::~SyncSocket() = default;

void SyncSocket::Connect(network::mojom::NetworkContext* network_context,
                         const GURL& url,
                         const std::string& bearer_token) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  std::vector<network::mojom::HttpHeaderPtr> headers;
  if (!bearer_token.empty()) {
    headers.push_back(network::mojom::HttpHeader::New(
        "Authorization", base::StrCat({"Bearer ", bearer_token})));
  }
  mojo::PendingRemote<network::mojom::WebSocketHandshakeClient> client =
      handshake_receiver_.BindNewPipeAndPassRemote();
  handshake_receiver_.set_disconnect_handler(base::BindOnce(
      &SyncSocket::OnPipeDisconnected, base::Unretained(this)));
  network_context->CreateWebSocket(
      url, /*requested_protocols=*/{}, net::StorageAccessApiStatus::kNone,
      // The default partition requires a network anonymization key; a
      // transient one keeps this connection's state out of every page's.
      net::IsolationInfo::CreateTransient(/*nonce=*/std::nullopt),
      std::move(headers),
      network::OriginatingProcessId::browser(), url::Origin::Create(url),
      network::mojom::ClientSecurityState::New(),
      network::mojom::kWebSocketOptionBlockAllCookies,
      net::MutableNetworkTrafficAnnotationTag(kSyncTrafficAnnotation),
      std::move(client),
      /*url_loader_network_observer=*/mojo::NullRemote(),
      /*auth_handler=*/mojo::NullRemote(),
      /*header_client=*/mojo::NullRemote(),
      /*throttling_profile_id=*/std::nullopt,
      // A browser-internal connection that belongs to no page.
      /*network_restrictions_id=*/network::GetNoOpNetworkRestrictionsId(),
      /*target_address_space=*/network::mojom::IPAddressSpace::kUnknown,
      /*target_network=*/std::nullopt);
}

void SyncSocket::Send(std::string text) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (closed_ || !open_) {
    return;
  }
  outgoing_.push_back(std::move(text));
  PumpWrites();
}

void SyncSocket::OnOpeningHandshakeStarted(
    network::mojom::WebSocketHandshakeRequestPtr request) {}

void SyncSocket::OnFailure(const std::string& message,
                           int net_error,
                           int response_code) {
  // The handshake pipe closes right after; OnPipeDisconnected() reports it.
  failure_ = base::StrCat({message, " (net error ",
                           base::NumberToString(net_error), ", HTTP ",
                           base::NumberToString(response_code), ")"});
}

void SyncSocket::OnConnectionEstablished(
    mojo::PendingRemote<network::mojom::WebSocket> socket,
    mojo::PendingReceiver<network::mojom::WebSocketClient> client_receiver,
    network::mojom::WebSocketHandshakeResponsePtr response,
    mojo::ScopedDataPipeConsumerHandle readable,
    mojo::ScopedDataPipeProducerHandle writable) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  socket_.Bind(std::move(socket));
  readable_ = std::move(readable);
  readable_watcher_.Watch(readable_.get(), MOJO_HANDLE_SIGNAL_READABLE,
                          MOJO_TRIGGER_CONDITION_SIGNALS_SATISFIED,
                          base::BindRepeating(&SyncSocket::OnReadable,
                                              base::Unretained(this)));
  writable_ = std::move(writable);
  writable_watcher_.Watch(writable_.get(), MOJO_HANDLE_SIGNAL_WRITABLE,
                          MOJO_TRIGGER_CONDITION_SIGNALS_SATISFIED,
                          base::BindRepeating(&SyncSocket::OnWritable,
                                              base::Unretained(this)));
  client_receiver_.Bind(std::move(client_receiver));
  // The handshake pipe closes now; the client pipe reports network service
  // crashes from here on.
  handshake_receiver_.set_disconnect_handler(base::DoNothing());
  client_receiver_.set_disconnect_handler(base::BindOnce(
      &SyncSocket::OnPipeDisconnected, base::Unretained(this)));
  socket_->StartReceiving();
  open_ = true;
  delegate_->OnSocketOpen();
}

void SyncSocket::OnDataFrame(bool finish,
                             network::mojom::WebSocketMessageType type,
                             uint64_t data_length) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (type == network::mojom::WebSocketMessageType::BINARY) {
    CloseWithReason("The hub sent a binary frame");
    return;
  }
  if (data_length == 0) {
    if (finish) {
      incoming_finished_ = true;
      OnReadable(MOJO_RESULT_OK, mojo::HandleSignalsState());
    }
    return;
  }
  if (data_length > kMaxIncomingMessageBytes - incoming_.size()) {
    CloseWithReason("The hub sent a message over 64 MiB");
    return;
  }
  incoming_.resize(incoming_.size() + data_length);
  incoming_finished_ = finish;
  // The network service announces a frame before it writes the bytes: wait
  // for them with no further frames in between.
  client_receiver_.Pause();
  OnReadable(MOJO_RESULT_OK, mojo::HandleSignalsState());
}

void SyncSocket::OnDropChannel(bool was_clean,
                               uint16_t code,
                               const std::string& reason) {
  CloseWithReason(base::StrCat({"Closed by the hub (", base::NumberToString(code),
                                reason.empty() ? "" : " ", reason, ")"}));
}

void SyncSocket::OnClosingHandshake() {}

void SyncSocket::OnReadable(MojoResult, const mojo::HandleSignalsState&) {
  if (closed_) {
    return;
  }
  if (incoming_read_ < incoming_.size()) {
    size_t read = 0;
    const MojoResult result = readable_->ReadData(
        MOJO_READ_DATA_FLAG_NONE,
        base::as_writable_byte_span(incoming_).subspan(incoming_read_), read);
    if (result == MOJO_RESULT_SHOULD_WAIT) {
      readable_watcher_.ArmOrNotify();
      return;
    }
    if (result != MOJO_RESULT_OK) {
      CloseWithReason("Reading a hub message failed");
      return;
    }
    incoming_read_ += read;
    if (incoming_read_ < incoming_.size()) {
      readable_watcher_.ArmOrNotify();
      return;
    }
    client_receiver_.Resume();
  }
  if (!incoming_finished_) {
    return;
  }
  incoming_read_ = 0;
  incoming_finished_ = false;
  delegate_->OnSocketMessage(std::exchange(incoming_, {}));
}

void SyncSocket::OnWritable(MojoResult result,
                            const mojo::HandleSignalsState&) {
  if (result != MOJO_RESULT_OK) {
    CloseWithReason("The hub socket's write pipe closed");
    return;
  }
  PumpWrites();
}

void SyncSocket::PumpWrites() {
  while (!closed_ && !outgoing_.empty()) {
    const std::string& front = outgoing_.front();
    if (!outgoing_announced_) {
      socket_->SendMessage(network::mojom::WebSocketMessageType::TEXT,
                           front.size());
      outgoing_announced_ = true;
      outgoing_written_ = 0;
    }
    if (outgoing_written_ < front.size()) {
      size_t written = 0;
      const MojoResult result = writable_->WriteData(
          base::as_byte_span(front).subspan(outgoing_written_),
          MOJO_WRITE_DATA_FLAG_NONE, written);
      if (result == MOJO_RESULT_SHOULD_WAIT) {
        writable_watcher_.ArmOrNotify();
        return;
      }
      if (result != MOJO_RESULT_OK) {
        CloseWithReason("Writing to the hub failed");
        return;
      }
      outgoing_written_ += written;
      if (outgoing_written_ < front.size()) {
        writable_watcher_.ArmOrNotify();
        return;
      }
    }
    outgoing_.pop_front();
    outgoing_announced_ = false;
    outgoing_written_ = 0;
  }
}

void SyncSocket::OnPipeDisconnected() {
  CloseWithReason(failure_.empty() ? std::string("Connection lost")
                                   : failure_);
}

void SyncSocket::CloseWithReason(const std::string& reason) {
  if (closed_) {
    return;
  }
  closed_ = true;
  open_ = false;
  readable_watcher_.Cancel();
  writable_watcher_.Cancel();
  client_receiver_.reset();
  handshake_receiver_.reset();
  socket_.reset();
  outgoing_.clear();
  // May delete `this`.
  delegate_->OnSocketClosed(reason);
}

}  // namespace squishy_sync
