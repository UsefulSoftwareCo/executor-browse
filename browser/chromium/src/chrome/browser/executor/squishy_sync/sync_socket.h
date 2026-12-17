// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_SOCKET_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_SOCKET_H_

#include <cstdint>
#include <string>

#include "base/containers/circular_deque.h"
#include "base/memory/raw_ptr.h"
#include "base/sequence_checker.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/system/data_pipe.h"
#include "mojo/public/cpp/system/simple_watcher.h"
#include "services/network/public/mojom/websocket.mojom.h"

class GURL;

namespace network::mojom {
class NetworkContext;
}  // namespace network::mojom

namespace squishy_sync {

// One text-message WebSocket from the browser process, over the network
// service's native WebSocket (network::mojom::NetworkContext::
// CreateWebSocket), modeled on device/fido/cable/websocket_adapter.cc. No
// cookies are sent or stored. Outgoing messages of any size are queued and
// streamed through the data pipe as it drains. UI thread (one sequence).
class SyncSocket : public network::mojom::WebSocketHandshakeClient,
                   public network::mojom::WebSocketClient {
 public:
  class Delegate {
   public:
    virtual void OnSocketOpen() = 0;
    virtual void OnSocketMessage(std::string message) = 0;
    // Once, after OnSocketOpen() or instead of it. The delegate may delete
    // the socket from here.
    virtual void OnSocketClosed(const std::string& reason) = 0;

   protected:
    virtual ~Delegate() = default;
  };

  explicit SyncSocket(Delegate* delegate);
  SyncSocket(const SyncSocket&) = delete;
  SyncSocket& operator=(const SyncSocket&) = delete;
  ~SyncSocket() override;

  // `bearer_token` non-empty: sent as Authorization: Bearer <token> in the
  // upgrade request.
  void Connect(network::mojom::NetworkContext* network_context,
               const GURL& url,
               const std::string& bearer_token);

  // Queues one text message. Dropped once the socket closed.
  void Send(std::string text);

  bool is_open() const { return open_; }

  // network::mojom::WebSocketHandshakeClient:
  void OnOpeningHandshakeStarted(
      network::mojom::WebSocketHandshakeRequestPtr request) override;
  void OnFailure(const std::string& message,
                 int net_error,
                 int response_code) override;
  void OnConnectionEstablished(
      mojo::PendingRemote<network::mojom::WebSocket> socket,
      mojo::PendingReceiver<network::mojom::WebSocketClient> client_receiver,
      network::mojom::WebSocketHandshakeResponsePtr response,
      mojo::ScopedDataPipeConsumerHandle readable,
      mojo::ScopedDataPipeProducerHandle writable) override;

  // network::mojom::WebSocketClient:
  void OnDataFrame(bool finish,
                   network::mojom::WebSocketMessageType type,
                   uint64_t data_length) override;
  void OnDropChannel(bool was_clean,
                     uint16_t code,
                     const std::string& reason) override;
  void OnClosingHandshake() override;

 private:
  void OnReadable(MojoResult result, const mojo::HandleSignalsState& state);
  void OnWritable(MojoResult result, const mojo::HandleSignalsState& state);
  void PumpWrites();
  void OnPipeDisconnected();
  void CloseWithReason(const std::string& reason);

  raw_ptr<Delegate> delegate_;
  bool open_ = false;
  bool closed_ = false;
  std::string failure_;

  // The message being reassembled and how much of it is read.
  std::string incoming_;
  size_t incoming_read_ = 0;
  bool incoming_finished_ = false;

  // Messages to send; the front one has `outgoing_written_` bytes in the
  // pipe once `outgoing_announced_` (SendMessage() was called for it).
  base::circular_deque<std::string> outgoing_;
  size_t outgoing_written_ = 0;
  bool outgoing_announced_ = false;

  mojo::Receiver<network::mojom::WebSocketHandshakeClient> handshake_receiver_{
      this};
  mojo::Receiver<network::mojom::WebSocketClient> client_receiver_{this};
  mojo::Remote<network::mojom::WebSocket> socket_;
  mojo::ScopedDataPipeConsumerHandle readable_;
  mojo::SimpleWatcher readable_watcher_;
  mojo::ScopedDataPipeProducerHandle writable_;
  mojo::SimpleWatcher writable_watcher_;

  SEQUENCE_CHECKER(sequence_checker_);
};

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_SOCKET_H_
