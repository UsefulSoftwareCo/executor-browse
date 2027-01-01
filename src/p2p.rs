//! Selective-vault iroh P2P replication.
//!
//! * Pairing tickets (`sq-pair:...`) authorize an explicit set of vaults. During the
//!   `PairRequest`/`PairAccepted` handshake (inside iroh's authenticated QUIC/TLS stream) the
//!   inviter transfers those vaults' DEKs, additionally wrapped with a key derived from the
//!   single-use ticket secret; the joiner adopts them so both devices share each vault's key.
//! * Sessions only exchange ops and blocks of vaults granted in `peer_vaults`; anything else is
//!   never sent and is rejected if pushed.
//! * `FlushOrigin`/`FlushAck` let the daemon-side flush coordinator ask a connected peer's live
//!   browser to flush a site before handoff; `Command`/`CommandResult` route browser tools to a
//!   peer's daemon.
//!
//! Wire v2 is negotiated per link through `Hello.caps` (see [`LinkCaps`]). A capability's
//! messages are only ever sent to a peer that advertised it, so a v1 peer sees the v1 protocol:
//! - `blocks2`: numbered `BlockRequest`s answered by `BlockReply` frames in which every
//!   requested hash appears exactly once, as a page or a typed failure, before `done`.
//! - `refs1`: `SyncOpsV2` carries `site_bundle` ops with per-file references instead of full
//!   page lists. Unknown manifests are fetched with `ManifestRequest`, and the canonical op is
//!   rebuilt and verified before it is applied.
//! - `prio1`: `Priority` tells the peer which site a client is looking at.
//! - `lineage1`: `WantLineage`/`Lineage` fill parent gaps so conflicts converge.
//!
//! Each session runs a reader, a writer draining a byte-fair [`Outbox`], an op sender, an
//! apply worker, a block/manifest responder, a request pump and an ack flusher. The first of
//! them to stop records the [`CloseReason`] and tears the whole session down once. Every task
//! (flush and command handlers included) is owned by the session, and a drop guard
//! deregisters it even when the session future is cancelled.
//! [`Transfers`] and [`ManifestAssembler`] live on the node, so work survives reconnects, and
//! persisted `transfer_jobs` are resumed as soon as a peer that may serve them connects.
//!
//! `Hello`/`Ack` carry two cursor sets: `cursors` (durable receipts, transfer jobs included)
//! only suppress replays; additive `applied_cursors` (committed ops) drive progress and
//! `Synced`, so a peer still fetching an op's pages is never reported as synced.

use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4},
    path::Path,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::Engine;
use futures_util::future::BoxFuture;
use iroh::{
    Endpoint, EndpointAddr, EndpointId, SecretKey, TransportAddr,
    endpoint::{Connection, QuicTransportConfig, RecvStream, SendStream, presets},
    protocol::{AcceptError, ProtocolHandler, Router},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::{Mutex, Notify, mpsc, oneshot, watch},
    task::JoinSet,
    time::timeout,
};
use uuid::Uuid;

use crate::{
    blocks::{BLOCK_SIZE, BlockReadError, BlockWriteError},
    bundles::{BundleLineage, Stamp},
    sync::{
        ApplyResult, Cursors, JobCompletion, JobRole, OP_HISTORY, OP_SITE_BUNDLE, OpKindFilter,
        PairingPeer, PeerRecord, StoreEvent, SyncOp, SyncStore, TransferJobInfo, WireVaultKey,
    },
    transfer::{
        AddJob, BlockError, BlockFailure, CloseReason, FlowKey, ForegroundTarget, Frame, JobId,
        Lane, LinkCaps, ManifestAssembler, ManifestFailure, ManifestOutcome, ManifestSegment,
        ManifestWant, Outbox, OutboxClosed, PeerKey, PeerProgress, PeerSyncSnapshot, PendingOp,
        ProgressInput, REQUEST_WINDOW_BYTES, SERVE_QUEUE_MAX, SpaceProgress, SpaceSyncSnapshot,
        SyncCounters, SyncProgressSnapshot, SyncState, Transfers, WireOp, compact_site_op,
        now_ms_from, reconstruct_site_op, segment_manifest,
    },
};

pub const SQUISHY_ALPN: &[u8] = b"squishy/sync/2";
const TICKET_PREFIX: &str = "sq-pair:";
const MAX_FRAME_BYTES: usize = 256 * 1024 * 1024;
const CATCHUP_FRAME_TARGET_BYTES: usize = 1_000_000;
const CATCHUP_MAX_OPS_PER_FRAME: usize = 25;
pub const PAIR_TICKET_TTL_MS: i64 = 15 * 60 * 1000;

/// Largest block reply frame. A page is at most ~5.5 KiB as gzip + base64.
const DATA_FRAME_TARGET_BYTES: usize = 60 * 1024;
const PAGE_WIRE_ESTIMATE: usize = BLOCK_SIZE * 4 / 3 + 160;
/// Background page replies wait while this much Data is already queued, so a foreground
/// reply never sits behind a deep bulk backlog. Two frames keep the lane busy.
const BULK_DATA_SOFT_CAP: usize = 2 * DATA_FRAME_TARGET_BYTES;
/// The op sender waits while this much Meta is queued, so manifest, op and lineage replies
/// (the transfer's critical path) always find room in the lane.
const OPS_META_SOFT_CAP: usize = 512 * 1024;
/// Unacknowledged bytes QUIC may hold per connection. Everything beyond waits in the
/// outbox, where it is scheduled fairly, instead of in an opaque FIFO.
const QUIC_SEND_WINDOW: u64 = 128 * 1024;
/// How long a responder keeps pages it is serving out of garbage collection.
const SERVE_LEASE: Duration = Duration::from_secs(600);
const ACK_INTERVAL: Duration = Duration::from_millis(250);
const TOUCH_INTERVAL_MS: u64 = 10_000;
const PING_INTERVAL: Duration = Duration::from_secs(2);
/// A session that listened for this long and heard nothing (not even a Pong) is dead. Time
/// spent applying a backlog does not count: nothing is read then, so nothing can be heard.
const SILENCE_LIMIT_MS: u64 = 15_000;
/// A new connection from a peer replaces an existing session that has been this quiet.
const STALE_SESSION_MS: u64 = 4_000;
const PUMP_TICK: Duration = Duration::from_millis(50);
/// Smallest background request once some are outstanding: the window refills in batches
/// instead of one page at a time, so a full window is at most [`SERVE_QUEUE_MAX`] requests
/// and never earns a `Busy`.
const MIN_REQUEST_BYTES: usize = REQUEST_WINDOW_BYTES / SERVE_QUEUE_MAX;
const DEADLINE_TICK: Duration = Duration::from_millis(100);
const APPLY_QUEUE: usize = 32;
/// Page replies only come for pages this node asked for, so their queue is bounded by the
/// request window. Far beyond it the peer is sending what nobody asked for.
const PAGE_INBOX_MAX_BYTES: usize = 8 * 1024 * 1024;
const FOREGROUND_LEASE_MIN_MS: u64 = 1_000;
const FOREGROUND_LEASE_MAX_MS: u64 = 60_000;
/// Foreground block requests a responder holds beyond [`SERVE_QUEUE_MAX`] background ones.
/// More are answered `Busy`.
const FOREGROUND_SERVE_MAX: usize = 8;
/// v1 `WantBlocks` a responder holds. v1 has no `Busy`, so more are dropped and the
/// requester's own deadline asks again.
const LEGACY_SERVE_MAX: usize = 64;
/// `ManifestRequest`s in flight per session, so a burst of references never floods Control.
const MANIFEST_INFLIGHT_MAX: usize = 4;
/// How long an `OpRequest` may go unanswered before it is sent again.
const OP_REQUEST_DEADLINE_MS: u64 = 10_000;
/// `OpRequest`s per op before the referenced op is dropped (a reconnect replays it).
const OP_REQUEST_MAX_ATTEMPTS: u32 = 4;
/// How often a transfer job's durable counters and pin are refreshed while pages arrive.
const JOB_PROGRESS_MARK_MS: u64 = 15_000;
/// Concurrent flush/command handlers per session.
const SESSION_HANDLERS_MAX: usize = 32;

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

/// Which wire protocol this node speaks (`SQUISHY_P2P_WIRE_MODE`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WireMode {
    /// Advertise no capabilities: exactly the v1 protocol.
    V1,
    /// Advertise and use every capability.
    #[default]
    V2,
    /// Advertise the v2 capabilities (so peers send v2) but send canonical `SyncOps`. A
    /// rollback switch for the new op sender.
    V2RecvOnly,
}

impl WireMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "v1" => Some(Self::V1),
            "v2" | "" => Some(Self::V2),
            "v2-recv-only" | "v2_recv_only" | "recv-only" => Some(Self::V2RecvOnly),
            _ => None,
        }
    }
}

/// How a node binds, advertises itself and negotiates. [`P2pNode::start`] reads these from
/// the environment; tests construct them directly.
#[derive(Clone, Debug, Default)]
pub struct P2pOptions {
    /// Bind to loopback only, with no relay or address lookup.
    pub loopback: bool,
    /// The one socket to bind instead of the defaults (loopback only).
    pub bind_addr: Option<SocketAddr>,
    /// The address put in tickets and `Hello` instead of the bound one, for a proxy in front.
    pub advertise_addr: Option<SocketAddr>,
    pub wire_mode: WireMode,
    /// `SQUISHY_P2P_CAPS`: the capabilities to advertise in v2 modes. `None` means all.
    pub caps: Option<Vec<String>>,
}

impl P2pOptions {
    pub fn from_env() -> Self {
        let flag = |name: &str| {
            std::env::var(name)
                .map(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
                .unwrap_or(false)
        };
        let wire_mode = match std::env::var("SQUISHY_P2P_WIRE_MODE") {
            Ok(raw) => WireMode::parse(&raw).unwrap_or_else(|| {
                eprintln!("[sq:p2p] unknown SQUISHY_P2P_WIRE_MODE '{raw}', using v2");
                WireMode::V2
            }),
            Err(_) => WireMode::V2,
        };
        Self {
            loopback: flag("SQUISHY_P2P_LOOPBACK"),
            bind_addr: None,
            advertise_addr: None,
            wire_mode,
            caps: std::env::var("SQUISHY_P2P_CAPS")
                .ok()
                .map(|raw| LinkCaps::parse_override(&raw)),
        }
    }

    /// The capabilities this node advertises.
    pub fn advertised_caps(&self) -> Vec<String> {
        match self.wire_mode {
            WireMode::V1 => vec![],
            WireMode::V2 | WireMode::V2RecvOnly => {
                self.caps.clone().unwrap_or_else(LinkCaps::all_caps)
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Public status types
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairTicket {
    pub node_id: String,
    pub name: String,
    pub addr: EndpointAddr,
    pub secret: String,
    pub vault_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerStatus {
    pub node_id: String,
    #[serde(skip)]
    pub addr_json: String,
    pub name: String,
    pub role: String,
    pub connected: bool,
    pub paired_at: i64,
    pub last_seen_at: i64,
    pub revoked: bool,
    pub paused: bool,
    pub vault_ids: Vec<String>,
    /// Transfer progress and close history. Counters only: no site, path or hash.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync: Option<PeerProgress>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pOverview {
    pub node_id: String,
    pub name: String,
    pub online: bool,
    pub enabled: bool,
    pub peers: Vec<PeerStatus>,
}

/// Bytes a session wrote per outbox lane, and read.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireStats {
    pub session_id: u64,
    pub control_bytes: u64,
    pub meta_bytes: u64,
    pub data_bytes: u64,
    pub received_bytes: u64,
}

/// The answer to a foreground lease request (`POST`/`DELETE /v1/sync/foreground`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundGrant {
    /// False when the request carried an older generation than the current lease.
    pub ok: bool,
    pub generation: u64,
    pub vault_id: String,
    pub site_key: Option<String>,
    /// Wall-clock ms when the lease lapses unless renewed.
    pub expires_at: Option<i64>,
}

// ---------------------------------------------------------------------------------------------
// Wire format
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WireMsg {
    PairRequest {
        secret: String,
        name: String,
        addr: EndpointAddr,
        role: String,
    },
    PairAccepted {
        name: String,
        addr: EndpointAddr,
        role: String,
        vaults: Vec<WireVaultKey>,
    },
    PairRejected {
        reason: String,
    },
    Hello {
        name: String,
        addr: EndpointAddr,
        role: String,
        vaults: Vec<String>,
        /// Durable receipts: ops stored or persisted as transfer jobs. Replay suppression only.
        cursors: Cursors,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        caps: Vec<String>,
        /// Additive: ops actually applied (no pending transfer job). A v1 peer omits it; its
        /// `cursors` then stand in.
        #[serde(default, skip_serializing_if = "Cursors::is_empty")]
        applied_cursors: Cursors,
    },
    SyncOps {
        ops: Vec<SyncOp>,
    },
    WantBlocks {
        vault_id: String,
        hashes: Vec<String>,
    },
    BlockBatch {
        vault_id: String,
        blocks: Vec<WireBlock>,
    },
    Ack {
        cursors: Cursors,
        #[serde(default, skip_serializing_if = "Cursors::is_empty")]
        applied_cursors: Cursors,
    },
    FlushOrigin {
        request_id: String,
        vault_id: String,
        site_key: String,
    },
    FlushAck {
        request_id: String,
        vault_id: String,
        site_key: String,
        flushed: bool,
        epoch: Option<u64>,
        node_id: Option<String>,
    },
    Command {
        request_id: String,
        vault_id: String,
        tool: String,
        args: Value,
    },
    CommandResult {
        request_id: String,
        ok: bool,
        result: Option<Value>,
        error: Option<String>,
    },
    Ping,
    Pong,
    // `blocks2`
    BlockRequest {
        request_id: u64,
        vault_id: String,
        hashes: Vec<String>,
        #[serde(default)]
        max_bytes: u32,
        /// Milliseconds the requester waits for the whole reply.
        #[serde(default)]
        deadline_ms: u32,
        #[serde(default)]
        priority: u8,
    },
    BlockReply {
        request_id: u64,
        vault_id: String,
        #[serde(default)]
        blocks: Vec<WireBlock>,
        #[serde(default)]
        failed: Vec<BlockFailure>,
        #[serde(default)]
        done: bool,
    },
    BlockCancel {
        request_id: u64,
    },
    // `refs1`
    SyncOpsV2 {
        ops: Vec<WireOp>,
    },
    ManifestRequest {
        request_id: u64,
        vault_id: String,
        wants: Vec<ManifestWant>,
    },
    ManifestResponse {
        request_id: u64,
        vault_id: String,
        #[serde(default)]
        segments: Vec<ManifestSegment>,
        #[serde(default)]
        failed: Vec<ManifestFailure>,
        #[serde(default)]
        done: bool,
    },
    OpRequest {
        vault_id: String,
        origin_node: String,
        origin_seq: i64,
    },
    // `prio1`
    Priority {
        vault_id: String,
        #[serde(default)]
        site_key: Option<String>,
    },
    // `lineage1`
    WantLineage {
        vault_id: String,
        site_key: String,
        stamps: Vec<Stamp>,
    },
    Lineage {
        vault_id: String,
        site_key: String,
        entries: Vec<BundleLineage>,
    },
    TakeoverRequested {
        takeover_id: String,
        vault_id: String,
        site_key: String,
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        device_name: String,
        token: String,
        expires_at: u64,
    },
    TakeoverEnded {
        takeover_id: String,
        vault_id: String,
        site_key: String,
        reason: String,
    },
    TakeoverFinish {
        request_id: String,
        takeover_id: String,
        token: String,
    },
    TakeoverFinishResult {
        request_id: String,
        ok: bool,
        status: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    ProtectedSitesSync {
        vault_id: String,
        sites: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        fetch_sites: Vec<String>,
    },
    /// A message from a newer peer. Ignored instead of ending the session.
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct WireBlock {
    hash: String,
    /// Base64-encoded gzip-compressed plaintext 4 KiB page (the transport is encrypted).
    data_b64: String,
}

/// Result of a cooperative flush answered by a peer.
#[derive(Clone, Debug)]
pub struct PeerFlush {
    pub flushed: bool,
    pub head: Option<(u64, String)>,
}

/// Only the explicit peer wire message and the control-only open endpoint carry the token.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeoverNotice {
    pub takeover_id: String,
    pub vault_id: String,
    pub site_key: String,
    pub url: String,
    pub reason: Option<String>,
    pub device_name: String,
    pub node_id: String,
    pub remote: bool,
    pub expires_at: u64,
    #[serde(skip)]
    pub token: String,
}

impl TakeoverNotice {
    pub fn active(&self) -> bool {
        self.expires_at > crate::sync::now_ms() as u64
    }
}

#[derive(Clone, Debug, Default)]
struct PeerSiteSet {
    all: HashSet<String>,
    fetchable: HashSet<String>,
}

type PeerSites = HashMap<String, HashMap<String, PeerSiteSet>>;
pub type FinishReply = (u16, Option<Value>, Option<String>);
pub type ViewStream = (SendStream, RecvStream);
pub const VIEW_FRAME_LIMIT: usize = 16 * 1024 * 1024;
const VIEW_HEADER_LIMIT: usize = 64 * 1024;
const MAX_REMOTE_TAKEOVER_TTL_MS: u64 = 16 * 60 * 1000;
const MAX_REMOTE_TAKEOVERS_PER_PEER: usize = 16;

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum StreamHeader {
    TakeoverView { takeover_id: String },
}

pub(crate) async fn write_view_frame(send: &mut SendStream, text: &str) -> Result<()> {
    ensure!(text.len() <= VIEW_FRAME_LIMIT, "Viewer frame too large");
    send.write_all(&(text.len() as u32).to_be_bytes()).await?;
    send.write_all(text.as_bytes()).await?;
    Ok(())
}

pub(crate) async fn read_view_frame(recv: &mut RecvStream, limit: usize) -> Result<String> {
    let mut len = [0; 4];
    recv.read_exact(&mut len).await?;
    let len = u32::from_be_bytes(len) as usize;
    ensure!(len <= limit, "Viewer frame too large");
    let mut buf = vec![0; len];
    recv.read_exact(&mut buf).await?;
    Ok(String::from_utf8(buf)?)
}

/// Local services a peer can invoke over an authenticated session.
pub trait P2pHandler: Send + Sync {
    /// Returns `(all_protected_sites, headless_fetchable_sites)` for `vault`.
    fn protected_sites(&self, vault: &str) -> (Vec<String>, Vec<String>);
    fn takeover_requested(&self, notice: &TakeoverNotice);
    fn takeover_ended(&self, vault: &str, id: &str, site: &str, reason: &str);
    fn takeover_vault(&self, id: &str) -> Option<String>;
    fn finish_takeover(&self, id: String, token: String) -> BoxFuture<'static, FinishReply>;
    fn view_takeover(&self, id: String, streams: ViewStream) -> BoxFuture<'static, ()>;
    /// Flush the local live writer of `(vault, site)` and report the resulting head.
    fn local_flush(
        &self,
        peer: String,
        vault: String,
        site: String,
    ) -> BoxFuture<'static, PeerFlush>;
    /// Run a browser tool on this device on behalf of `peer`.
    fn run_command(
        &self,
        peer: String,
        vault: String,
        tool: String,
        args: Value,
    ) -> BoxFuture<'static, Result<Value>>;
}

// Each side can withdraw a share independently. The connection may carry
// data, flushes and commands only for Identities still accepted by both.
fn shared_vaults(local: &[String], remote: &[String]) -> Vec<String> {
    let remote: HashSet<_> = remote.iter().collect();
    local
        .iter()
        .filter(|id| remote.contains(id))
        .cloned()
        .collect()
}

#[derive(Clone)]
struct SessionGrants {
    local: Vec<String>,
    revision: Option<u64>,
}

impl SessionGrants {
    async fn current(&mut self, store: &SyncStore, peer: &str) -> bool {
        loop {
            let revision = store.peer_revision();
            if self.revision == Some(revision) {
                return true;
            }
            if !matches!(store.peer(peer).await,
                Ok(Some(p)) if !p.paused && !p.revoked && p.vault_ids == self.local)
            {
                return false;
            }
            self.revision = Some(revision);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------------------------

/// What every task of one session shares.
struct SessionShared {
    node_id: String,
    session_id: u64,
    key: PeerKey,
    caps: LinkCaps,
    /// Send `SyncOpsV2` (refs1 negotiated and the local sender enabled).
    send_refs: bool,
    connected_since: i64,
    /// Vaults both sides share on this link.
    vaults: Vec<String>,
    granted: HashSet<String>,
    outbox: Outbox,
    /// The single close latch: the first reason wins.
    life: watch::Sender<Option<CloseReason>>,
    /// The peer's contiguous cursors, from `Hello` and then every `Ack`.
    acked: std::sync::Mutex<PeerCursors>,
    lane_bytes: [AtomicU64; 3],
    rx_bytes: AtomicU64,
    last_rx_ms: AtomicU64,
    /// Since when the read loop has been waiting for the peer, or 0 while it is busy with what
    /// already arrived.
    reading_since_ms: AtomicU64,
    ack_dirty: Notify,
    serve: std::sync::Mutex<ServeQueue>,
    /// Wakes the page responder.
    serve_ready: Notify,
    /// Wakes the manifest/op/lineage responder, which never waits behind pages.
    meta_ready: Notify,
    /// Received page frames, applied by their own worker so ops never wait behind pages.
    pages_in: std::sync::Mutex<PageInbox>,
    pages_ready: Notify,
    /// Our outstanding foreground requests: their replies jump the page queue.
    fg_requests: std::sync::Mutex<HashSet<u64>>,
    /// Our `ManifestRequest`s in flight: request id -> deadline (engine ms).
    manifest_inflight: std::sync::Mutex<HashMap<u64, u64>>,
    /// Sites the peer told us (`Priority`) it is looking at, per vault.
    remote_foreground: std::sync::Mutex<HashMap<String, String>>,
}

impl SessionShared {
    fn close(&self, reason: CloseReason) {
        self.life.send_if_modified(|current| {
            if current.is_none() {
                *current = Some(reason);
                true
            } else {
                false
            }
        });
    }

    fn is_closed(&self) -> bool {
        self.life.borrow().is_some()
    }

    /// Whether this node has been listening for [`SILENCE_LIMIT_MS`] without hearing anything.
    fn is_silent(&self, now_ms: u64) -> bool {
        let reading_since = self.reading_since_ms.load(Ordering::Relaxed);
        let heard = self.last_rx_ms.load(Ordering::Relaxed);
        reading_since > 0 && now_ms.saturating_sub(heard.max(reading_since)) > SILENCE_LIMIT_MS
    }

    fn vault_ix(&self, vault: &str) -> u32 {
        self.vaults
            .iter()
            .position(|v| v == vault)
            .map_or(u32::MAX, |i| i as u32)
    }

    /// Queues a small message ahead of everything else without waiting. A full control
    /// queue means the peer stopped reading: the session ends.
    fn control(&self, msg: &WireMsg, now_ms: u64) -> bool {
        let Ok(bytes) = encode_frame(msg) else {
            return false;
        };
        let frame = Frame::new(bytes, FlowKey::default(), now_ms);
        if self.outbox.try_push_control(frame).is_err() {
            self.close(CloseReason::ControlOverflow);
            return false;
        }
        true
    }

    /// Queues `msg` in `lane`, waiting for room.
    async fn send(
        &self,
        lane: Lane,
        flow: FlowKey,
        msg: &WireMsg,
        now_ms: u64,
    ) -> Result<(), OutboxClosed> {
        let bytes = encode_frame(msg).map_err(|_| OutboxClosed)?;
        if lane == Lane::Control {
            return if self.control(msg, now_ms) {
                Ok(())
            } else {
                Err(OutboxClosed)
            };
        }
        let permit = self.outbox.reserve(lane, bytes.len()).await?;
        self.outbox.push(permit, Frame::new(bytes, flow, now_ms));
        Ok(())
    }

    /// What the peer durably received of `vault`: only for replay suppression.
    fn acked_for(&self, vault: &str) -> HashMap<String, i64> {
        self.acked
            .lock()
            .expect("acked")
            .received
            .get(vault)
            .cloned()
            .unwrap_or_default()
    }

    fn stats(&self) -> WireStats {
        WireStats {
            session_id: self.session_id,
            control_bytes: self.lane_bytes[0].load(Ordering::Relaxed),
            meta_bytes: self.lane_bytes[1].load(Ordering::Relaxed),
            data_bytes: self.lane_bytes[2].load(Ordering::Relaxed),
            received_bytes: self.rx_bytes.load(Ordering::Relaxed),
        }
    }
}

/// What a peer reported in `Hello` and `Ack`.
#[derive(Default)]
struct PeerCursors {
    /// Durable receipts (`cursors`): stored ops and persisted transfer jobs. Only decides
    /// what not to send again.
    received: Cursors,
    /// Applied ops (`applied_cursors`, or a v1 peer's `cursors`). Progress and `Synced` use
    /// these: an op whose pages are still being fetched is not synced.
    applied: Cursors,
    at: Option<i64>,
}

impl PeerCursors {
    /// The cursors of a session's first `Hello`, limited to the vaults it shares.
    fn from_hello(received: Cursors, applied: Cursors, granted: &HashSet<String>) -> Self {
        let keep = |c: Cursors| -> Cursors {
            c.into_iter().filter(|(v, _)| granted.contains(v)).collect()
        };
        let received = keep(received);
        let applied = if applied.is_empty() {
            received.clone()
        } else {
            keep(applied)
        };
        Self {
            received,
            applied,
            at: None,
        }
    }

    /// Merges an `Ack`. Receipts only grow (replay suppression may not regress mid-session);
    /// applied cursors are replaced by the peer's latest view. A v1 `Ack` without
    /// `applied_cursors` counts its receipts as applied, as before.
    fn merge_ack(&mut self, received: Cursors, applied: Cursors, granted: &HashSet<String>) {
        let v1 = applied.is_empty();
        for (vault, origins) in received {
            if !granted.contains(&vault) {
                continue;
            }
            let entry = self.received.entry(vault.clone()).or_default();
            for (origin, seq) in &origins {
                let at = entry.entry(origin.clone()).or_insert(0);
                *at = (*at).max(*seq);
            }
            if v1 {
                let entry = self.applied.entry(vault).or_default();
                for (origin, seq) in origins {
                    let at = entry.entry(origin).or_insert(0);
                    *at = (*at).max(seq);
                }
            }
        }
        for (vault, origins) in applied {
            if granted.contains(&vault) {
                self.applied.insert(vault, origins);
            }
        }
        self.at = Some(crate::sync::now_ms());
    }
}

#[derive(Default)]
struct PageInbox {
    urgent: VecDeque<(WireMsg, usize)>,
    normal: VecDeque<(WireMsg, usize)>,
    bytes: usize,
}

/// Requests a responder has accepted and not finished.
#[derive(Default)]
struct ServeQueue {
    blocks: VecDeque<BlockServe>,
    meta: VecDeque<ServeJob>,
    /// Ids of numbered block requests queued or being answered. Only these can be cancelled.
    serving: HashSet<u64>,
    /// `BlockCancel`s for requests in `serving`, cleared when the request ends.
    cancelled: HashSet<u64>,
}

enum ServeJob {
    Blocks(BlockServe),
    Manifests {
        request_id: u64,
        vault_id: String,
        wants: Vec<ManifestWant>,
    },
    Op {
        vault_id: String,
        origin_node: String,
        origin_seq: i64,
    },
    Lineage {
        vault_id: String,
        site_key: String,
        stamps: Vec<Stamp>,
    },
}

/// One block request being answered frame by frame.
struct BlockServe {
    /// `None` for a v1 `WantBlocks`, which has no request id or failure replies.
    request_id: Option<u64>,
    vault_id: String,
    remaining: VecDeque<String>,
    /// `None` for a v1 `WantBlocks`: v1 has no failure reply, so it runs until it is done or
    /// the session closes.
    deadline: Option<Instant>,
    foreground: bool,
    /// Keeps the pages out of garbage collection until the reply is done.
    _lease: Option<crate::blocks::BlockLease>,
}

struct PeerSession {
    session_id: u64,
    // Dropping this session wakes its callers. Replies cannot cross sessions or peers.
    pending: HashMap<String, oneshot::Sender<WireMsg>>,
    conn: Connection,
    shared: Arc<SessionShared>,
    local_vaults: Vec<String>,
    shared_vaults: HashSet<String>,
}

type ActivePeerMap = Arc<Mutex<HashMap<String, PeerSession>>>;

/// A refs op waiting for manifests.
#[derive(Clone)]
struct PendingRef {
    pending: PendingOp,
    from: PeerKey,
}

/// An `OpRequest` waiting for its canonical op.
struct OpAsk {
    attempts: u32,
    due_ms: u64,
}

#[derive(Default)]
struct ForegroundLease {
    site_key: Option<String>,
    generation: u64,
    expires_wall: i64,
    expires_mono: u64,
}

#[derive(Default)]
struct CloseHistory {
    close_reasons: BTreeMap<CloseReason, u64>,
    last_close: Option<CloseReason>,
}

/// Node-level state shared by every session and background task.
struct EngineState {
    clock: Instant,
    refs: std::sync::Mutex<HashMap<JobId, PendingRef>>,
    links: std::sync::Mutex<HashMap<String, Arc<SessionShared>>>,
    kick: Notify,
    progress: watch::Sender<u64>,
    completions: mpsc::UnboundedSender<JobId>,
    completing: std::sync::Mutex<HashSet<JobId>>,
    /// Counts finished [`P2pNode::on_local_sites_changed`] cancellations.
    local_sites_changes: AtomicU64,
    foreground: std::sync::Mutex<HashMap<String, ForegroundLease>>,
    closes: std::sync::Mutex<HashMap<String, CloseHistory>>,
    lineage_asked: std::sync::Mutex<HashMap<(String, String), u64>>,
    /// Referenced ops whose canonical form was asked for with `OpRequest`.
    op_asks: std::sync::Mutex<HashMap<JobId, OpAsk>>,
    /// Stalled targets already offered to [`P2pNode::promote_newest`] in this stall.
    stall_tried: std::sync::Mutex<HashSet<JobId>>,
    /// Per job: when its durable progress was last written, and its verified pages then.
    progress_marked: std::sync::Mutex<HashMap<JobId, (u64, u64)>>,
    stop: watch::Sender<bool>,
}

impl EngineState {
    fn now(&self) -> u64 {
        now_ms_from(self.clock)
    }

    fn bump(&self) {
        self.progress.send_modify(|v| *v = v.wrapping_add(1));
    }

    fn link(&self, key: &PeerKey) -> Option<Arc<SessionShared>> {
        self.links
            .lock()
            .expect("links")
            .get(&key.0)
            .filter(|s| s.session_id == key.1)
            .cloned()
    }

    fn links_for(&self, vault: &str) -> Vec<Arc<SessionShared>> {
        self.links
            .lock()
            .expect("links")
            .values()
            .filter(|s| s.granted.contains(vault))
            .cloned()
            .collect()
    }

    fn all_links(&self) -> Vec<Arc<SessionShared>> {
        self.links
            .lock()
            .expect("links")
            .values()
            .cloned()
            .collect()
    }
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

fn load_or_create_secret_key(data_dir: &Path) -> Result<SecretKey> {
    std::fs::create_dir_all(data_dir)?;
    let path = data_dir.join("device.key");
    if path.is_file() {
        crate::crypto::tighten_private_file(&path)?;
        let raw = std::fs::read(&path).context("Failed to read device.key")?;
        ensure!(raw.len() == 32, "device.key must be 32 bytes");
        let mut bytes = [0u8; 32];
        bytes.copy_from_slice(&raw);
        return Ok(SecretKey::from_bytes(&bytes));
    }
    let mut bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::rng(), &mut bytes);
    crate::crypto::write_private_file(&path, &bytes)?;
    Ok(SecretKey::from_bytes(&bytes))
}

pub fn load_or_create_node_identity(data_dir: &Path) -> Result<(SecretKey, String)> {
    let key = load_or_create_secret_key(data_dir)?;
    let id = key.public().to_string();
    Ok((key, id))
}

#[cfg(not(target_os = "ios"))]
pub fn default_node_name() -> String {
    if let Ok(explicit) = std::env::var("SQUISHY_NAME")
        && !explicit.trim().is_empty()
    {
        return explicit.trim().to_string();
    }
    if let Ok(host) = std::fs::read_to_string("/etc/hostname") {
        let trimmed = host.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(out) = std::process::Command::new("hostname").output()
        && out.status.success()
    {
        let h = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !h.is_empty() {
            return h;
        }
    }
    "Executor Browse".to_string()
}

/// A length-prefixed JSON frame, prefix included.
fn encode_frame(msg: &WireMsg) -> Result<Vec<u8>> {
    let json = serde_json::to_vec(msg)?;
    ensure!(json.len() <= MAX_FRAME_BYTES, "Outbound frame too large");
    let mut out = Vec::with_capacity(json.len() + 4);
    out.extend_from_slice(&(json.len() as u32).to_be_bytes());
    out.extend_from_slice(&json);
    Ok(out)
}

async fn write_wire(send: &mut SendStream, msg: &WireMsg) -> Result<()> {
    send.write_all(&encode_frame(msg)?).await?;
    Ok(())
}

enum ReadFail {
    Io(String),
    Decode(String),
}

// A large frame can occupy the stream for longer than the silence limit, blocking
// pings behind it. Only successful reads are evidence that the peer is still active.
async fn read_frame_part(
    recv: &mut (impl AsyncRead + Unpin),
    mut buf: &mut [u8],
    progress: &mut impl FnMut(),
) -> Result<usize, ReadFail> {
    let size = buf.len();
    while !buf.is_empty() {
        let n = recv
            .read(buf)
            .await
            .map_err(|e| ReadFail::Io(format!("Wire read error: {e}")))?;
        if n == 0 {
            break;
        }
        progress();
        buf = &mut buf[n..];
    }
    Ok(size - buf.len())
}

async fn read_frame(
    recv: &mut (impl AsyncRead + Unpin),
    mut progress: impl FnMut(),
) -> Result<Option<(WireMsg, usize)>, ReadFail> {
    let mut len_buf = [0u8; 4];
    match read_frame_part(recv, &mut len_buf, &mut progress).await? {
        0 => return Ok(None),
        4 => {}
        _ => return Err(ReadFail::Io("Truncated frame header".into())),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(ReadFail::Decode("Inbound frame exceeds limit".into()));
    }
    let mut buf = vec![0u8; len];
    if read_frame_part(recv, &mut buf, &mut progress).await? != len {
        return Err(ReadFail::Io("Truncated frame body".into()));
    }
    serde_json::from_slice(&buf)
        .map(|msg| Some((msg, len + 4)))
        .map_err(|e| ReadFail::Decode(e.to_string()))
}

async fn read_wire(recv: &mut RecvStream) -> Result<Option<WireMsg>> {
    match read_frame(recv, || {}).await {
        Ok(msg) => Ok(msg.map(|(m, _)| m)),
        Err(ReadFail::Io(e) | ReadFail::Decode(e)) => Err(anyhow!(e)),
    }
}

fn encode_block_gz(raw: &[u8]) -> Result<String> {
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;
    let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(raw)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(enc.finish()?))
}

fn decode_block_gz(b64: &str) -> Result<Vec<u8>> {
    use flate2::read::GzDecoder;
    use std::io::Read;
    let gz = base64::engine::general_purpose::STANDARD.decode(b64)?;
    let dec = GzDecoder::new(&gz[..]);
    let mut out = Vec::new();
    dec.take((BLOCK_SIZE + 1) as u64).read_to_end(&mut out)?;
    ensure!(out.len() <= BLOCK_SIZE, "Block larger than a page");
    Ok(out)
}

fn flow_of(vault_ix: u32, label: &str, foreground: bool) -> FlowKey {
    let job = label.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    });
    FlowKey {
        vault: vault_ix,
        job,
        foreground,
    }
}

/// Job bookkeeping keeps only what scheduling needs, not the (possibly huge) payload.
fn skeleton(op: &SyncOp) -> PendingOp {
    let epoch = op.payload.get("epoch").cloned().unwrap_or(Value::Null);
    PendingOp {
        op: SyncOp {
            vault_id: op.vault_id.clone(),
            origin_node: op.origin_node.clone(),
            origin_seq: op.origin_seq,
            hlc: op.hlc,
            kind: op.kind.clone(),
            item_key: op.item_key.clone(),
            payload: serde_json::json!({ "epoch": epoch }),
            tombstone: op.tombstone,
        },
        files: vec![],
    }
}

fn skeleton_of_job(job: &TransferJobInfo) -> PendingOp {
    PendingOp {
        op: SyncOp {
            vault_id: job.vault_id.clone(),
            origin_node: job.origin_node.clone(),
            origin_seq: job.origin_seq,
            hlc: 0,
            kind: OP_SITE_BUNDLE.to_string(),
            item_key: job.site_key.clone(),
            payload: serde_json::json!({ "epoch": job.epoch }),
            tombstone: false,
        },
        files: vec![],
    }
}

fn job_id_of(job: &TransferJobInfo) -> JobId {
    JobId {
        vault_id: job.vault_id.clone(),
        origin_node: job.origin_node.clone(),
        origin_seq: job.origin_seq,
    }
}

fn block_error_of(err: &BlockReadError) -> BlockError {
    match err {
        BlockReadError::Missing => BlockError::Missing,
        BlockReadError::Corrupt => BlockError::Corrupt,
        BlockReadError::Storage(_) => BlockError::StorageError,
        BlockReadError::KeyUnavailable => BlockError::Unauthorized,
    }
}

fn close_code(reason: CloseReason) -> (u32, &'static [u8]) {
    match reason {
        CloseReason::PeerClosed => (0, b"closed"),
        CloseReason::ReadError => (8, b"read-error"),
        CloseReason::WriteError => (8, b"write-error"),
        CloseReason::DecodeError => (9, b"decode-error"),
        CloseReason::GrantsChanged => (6, b"grants-changed"),
        CloseReason::Superseded => (3, b"superseded"),
        CloseReason::Duplicate => (3, b"duplicate"),
        CloseReason::HostingDisabled => (5, b"hosting-disabled"),
        CloseReason::Paused => (5, b"paused"),
        CloseReason::Shutdown => (5, b"shutdown"),
        CloseReason::CatchupFailed => (7, b"catchup-failed"),
        CloseReason::ControlOverflow => (10, b"control-overflow"),
        CloseReason::ProtocolViolation => (11, b"protocol-violation"),
    }
}

/// Whether `msg` belongs to a capability `caps` negotiated (or to v1). A peer that sends a
/// capability's request without having negotiated it gets no answer.
fn negotiated(caps: &LinkCaps, msg: &WireMsg) -> bool {
    match msg {
        WireMsg::BlockRequest { .. } | WireMsg::BlockCancel { .. } | WireMsg::BlockReply { .. } => {
            caps.blocks2
        }
        WireMsg::SyncOpsV2 { .. }
        | WireMsg::ManifestRequest { .. }
        | WireMsg::ManifestResponse { .. }
        | WireMsg::OpRequest { .. } => caps.refs1,
        WireMsg::Priority { .. } => caps.prio1,
        WireMsg::WantLineage { .. } | WireMsg::Lineage { .. } => caps.lineage1,
        _ => true,
    }
}

/// A `BlockCancel`. A cancel for a request that already ended (or never came) is dropped,
/// so cancelled ids cannot pile up.
fn on_block_cancel(sh: &SessionShared, request_id: u64) {
    let mut serve = sh.serve.lock().expect("serve");
    if serve.serving.contains(&request_id) {
        serve.cancelled.insert(request_id);
        drop(serve);
        sh.serve_ready.notify_one();
    }
}

/// A block request was answered in full: its id and any cancel for it are forgotten.
fn end_serve(sh: &SessionShared, request_id: Option<u64>) {
    if let Some(id) = request_id {
        let mut serve = sh.serve.lock().expect("serve");
        serve.serving.remove(&id);
        serve.cancelled.remove(&id);
    }
}

/// Local ops the peer has not confirmed.
fn ops_behind(mine: Option<&HashMap<String, i64>>, acked: &HashMap<String, i64>) -> u64 {
    mine.into_iter()
        .flatten()
        .map(|(origin, seq)| (seq - acked.get(origin).copied().unwrap_or(0)).max(0) as u64)
        .sum()
}

#[cfg(target_os = "linux")]
fn container_bridge_subnets() -> Vec<(u32, u32)> {
    let Ok(contents) = std::fs::read_to_string("/proc/net/route") else {
        return Vec::new();
    };
    let mut subnets = Vec::new();
    for line in contents.lines().skip(1) {
        let mut cols = line.split_whitespace();
        let Some(iface) = cols.next() else { continue };
        let is_bridge = ["docker", "br-", "veth", "virbr", "cni"]
            .iter()
            .any(|p| iface.starts_with(p));
        if !is_bridge {
            continue;
        }
        let Some(dest_hex) = cols.next() else {
            continue;
        };
        let Some(mask_hex) = cols.nth(5) else {
            continue;
        };
        if let (Ok(dest), Ok(mask)) = (
            u32::from_str_radix(dest_hex, 16),
            u32::from_str_radix(mask_hex, 16),
        ) && mask != 0
        {
            subnets.push((dest & mask, mask));
        }
    }
    subnets
}

#[cfg(not(target_os = "linux"))]
fn container_bridge_subnets() -> Vec<(u32, u32)> {
    Vec::new()
}

fn sanitized_addr(endpoint: &Endpoint, opts: &P2pOptions) -> EndpointAddr {
    let raw = endpoint.addr();
    if let Some(addr) = opts.advertise_addr {
        return EndpointAddr::from_parts(raw.id, [TransportAddr::Ip(addr)]);
    }
    if opts.loopback {
        return raw;
    }
    let blocked_v4 = container_bridge_subnets();
    let filtered: Vec<TransportAddr> = raw
        .addrs
        .iter()
        .filter(|addr| match addr {
            TransportAddr::Relay(_) => true,
            TransportAddr::Ip(sa) => match sa.ip() {
                IpAddr::V4(v4) => {
                    if v4.is_link_local() || v4.is_loopback() {
                        return false;
                    }
                    let raw_ip = u32::from_ne_bytes(v4.octets());
                    !blocked_v4.iter().any(|&(net, mask)| (raw_ip & mask) == net)
                }
                IpAddr::V6(v6) => !v6.is_loopback() && (v6.segments()[0] & 0xffc0) != 0xfe80,
            },
            _ => true,
        })
        .cloned()
        .collect();
    if filtered.is_empty() {
        raw
    } else {
        EndpointAddr::from_parts(raw.id, filtered)
    }
}

// ---------------------------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------------------------

#[derive(Clone)]
pub struct P2pNode {
    endpoint: Endpoint,
    router: Arc<Router>,
    store: SyncStore,
    name: String,
    role: String,
    opts: Arc<P2pOptions>,
    caps: Arc<Vec<String>>,
    active: ActivePeerMap,
    remote_takeovers: Arc<std::sync::Mutex<HashMap<String, TakeoverNotice>>>,
    // Last advertisement survives disconnects for sign-in hints.
    peer_sites: Arc<std::sync::Mutex<PeerSites>>,
    enabled: Arc<AtomicBool>,
    // An explicit stop or settings change supersedes a join still on the wire.
    hosting_revision: Arc<Mutex<u64>>,
    handler: Arc<std::sync::Mutex<Option<Arc<dyn P2pHandler>>>>,
    /// Node-level block scheduler: survives sessions, so reconnects resume.
    transfers: Arc<std::sync::Mutex<Transfers>>,
    /// Node-level manifest fetches for `refs1` ops.
    manifests: Arc<std::sync::Mutex<ManifestAssembler>>,
    engine: Arc<EngineState>,
}

impl std::fmt::Debug for P2pNode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("P2pNode")
            .field("node_id", &self.endpoint.id().to_string())
            .field("name", &self.name)
            .finish()
    }
}

#[derive(Clone)]
struct SquishyProtocol {
    node: Arc<OnceLock<P2pNode>>,
}

impl std::fmt::Debug for SquishyProtocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SquishyProtocol")
    }
}

impl ProtocolHandler for SquishyProtocol {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let Some(node) = self.node.get().cloned() else {
            connection.close(4u32.into(), b"starting");
            return Ok(());
        };
        node.accept(connection).await;
        Ok(())
    }
}

impl P2pNode {
    pub async fn start(
        secret_key: SecretKey,
        store: SyncStore,
        name: String,
        sidecar: bool,
    ) -> Result<Self> {
        Self::bind_with(secret_key, store, name, sidecar, P2pOptions::from_env()).await
    }

    #[cfg(test)]
    async fn bind(
        secret_key: SecretKey,
        store: SyncStore,
        name: String,
        sidecar: bool,
        loopback: bool,
    ) -> Result<Self> {
        let opts = P2pOptions {
            loopback,
            ..P2pOptions::default()
        };
        Self::bind_with(secret_key, store, name, sidecar, opts).await
    }

    /// Binds a node with explicit options (wire mode, capabilities, addresses).
    pub async fn bind_with(
        secret_key: SecretKey,
        store: SyncStore,
        name: String,
        sidecar: bool,
        opts: P2pOptions,
    ) -> Result<Self> {
        let node = Self::bind_without_dialer(secret_key, store, name, sidecar, opts).await?;
        node.spawn_dialer();
        Ok(node)
    }

    async fn bind_without_dialer(
        secret_key: SecretKey,
        store: SyncStore,
        name: String,
        sidecar: bool,
        opts: P2pOptions,
    ) -> Result<Self> {
        let transport = QuicTransportConfig::builder()
            .send_window(QUIC_SEND_WINDOW)
            .build();
        let endpoint = if opts.loopback {
            let builder = Endpoint::builder(presets::Minimal).secret_key(secret_key);
            let builder = match opts.bind_addr {
                Some(addr) => builder.clear_ip_transports().bind_addr(addr)?,
                None => builder.bind_addr(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))?,
            };
            builder
                .transport_config(transport)
                .bind()
                .await
                .context("Failed to bind loopback iroh P2P endpoint")?
        } else {
            Endpoint::builder(presets::N0)
                .secret_key(secret_key)
                .transport_config(transport)
                .bind()
                .await
                .context("Failed to bind iroh P2P endpoint")?
        };
        let cell: Arc<OnceLock<P2pNode>> = Arc::new(OnceLock::new());
        let router = Arc::new(
            Router::builder(endpoint.clone())
                .accept(SQUISHY_ALPN, SquishyProtocol { node: cell.clone() })
                .spawn(),
        );
        let enabled = store.hosting_enabled(sidecar).await?;
        let role = if sidecar { "interactive" } else { "headless" };
        let (completions, completion_rx) = mpsc::unbounded_channel();
        let caps = opts.advertised_caps();
        let node = Self {
            endpoint,
            router,
            store,
            name,
            role: role.to_string(),
            opts: Arc::new(opts),
            caps: Arc::new(caps),
            active: Arc::new(Mutex::new(HashMap::new())),
            remote_takeovers: Arc::default(),
            peer_sites: Arc::default(),
            enabled: Arc::new(AtomicBool::new(enabled)),
            hosting_revision: Arc::default(),
            handler: Arc::default(),
            transfers: Arc::new(std::sync::Mutex::new(Transfers::new())),
            manifests: Arc::new(std::sync::Mutex::new(ManifestAssembler::new())),
            engine: Arc::new(EngineState {
                clock: Instant::now(),
                refs: Default::default(),
                links: Default::default(),
                kick: Notify::new(),
                progress: watch::channel(0).0,
                completions,
                completing: Default::default(),
                local_sites_changes: Default::default(),
                foreground: Default::default(),
                closes: Default::default(),
                lineage_asked: Default::default(),
                op_asks: Default::default(),
                stall_tried: Default::default(),
                progress_marked: Default::default(),
                stop: watch::channel(false).0,
            }),
        };
        let _ = cell.set(node.clone());
        node.spawn_grant_watcher();
        node.spawn_deadline_ticker();
        node.spawn_completer(completion_rx);
        Ok(node)
    }

    pub fn set_handler(&self, handler: Arc<dyn P2pHandler>) {
        self.handler
            .lock()
            .expect("peer handler")
            .get_or_insert(handler);
    }

    pub fn node_id(&self) -> String {
        self.endpoint.id().to_string()
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn store(&self) -> &SyncStore {
        &self.store
    }

    /// The capabilities this node advertises in `Hello`.
    pub fn advertised_caps(&self) -> Vec<String> {
        self.caps.as_ref().clone()
    }

    /// The IP sockets the endpoint is bound to.
    pub fn local_addrs(&self) -> Vec<SocketAddr> {
        self.endpoint
            .addr()
            .addrs
            .iter()
            .filter_map(|a| match a {
                TransportAddr::Ip(sa) => Some(*sa),
                _ => None,
            })
            .collect()
    }

    pub fn online(&self) -> bool {
        !self.endpoint.addr().addrs.is_empty()
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    /// Persistently enables/disables P2P hosting. Disabling closes every live session.
    pub async fn set_enabled(&self, enabled: bool) -> Result<()> {
        let mut revision = self.hosting_revision.lock().await;
        self.store
            .set_setting("hosting_enabled", enabled.to_string())
            .await?;
        *revision += 1;
        self.enabled.store(enabled, Ordering::SeqCst);
        drop(revision);
        if !enabled {
            self.close_all(CloseReason::HostingDisabled).await;
        }
        Ok(())
    }

    /// Stops P2P activity until re-enabled (not persisted across restarts).
    pub async fn stop(&self) {
        let mut revision = self.hosting_revision.lock().await;
        *revision += 1;
        self.enabled.store(false, Ordering::SeqCst);
        drop(revision);
        self.close_all(CloseReason::HostingDisabled).await;
    }

    /// Closes every peer connection and the iroh router so paired devices see this one go
    /// offline immediately instead of waiting for the QUIC idle timeout.
    pub async fn shutdown(&self) {
        self.shutdown_with_timeout(Duration::from_secs(4)).await;
    }

    /// As [`Self::shutdown`], finishing within `budget` however slow the peers are.
    pub async fn shutdown_with_timeout(&self, budget: Duration) {
        let deadline = tokio::time::Instant::now() + budget;
        self.enabled.store(false, Ordering::SeqCst);
        // PeerServices owns AppState, which holds this node. Break the cycle on every
        // shutdown so repeated foreground sessions release the store and its keys.
        self.handler.lock().expect("peer handler").take();
        self.engine.stop.send_replace(true);
        let close = async {
            self.close_all(CloseReason::Shutdown).await;
            // Sessions deregister themselves once their tasks have stopped.
            while !self.active.lock().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let _ = tokio::time::timeout_at(deadline, close).await;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let _ = tokio::time::timeout(remaining, self.router.shutdown()).await;
    }

    async fn close_all(&self, reason: CloseReason) {
        let sessions: Vec<Arc<SessionShared>> = self
            .active
            .lock()
            .await
            .values()
            .map(|s| s.shared.clone())
            .collect();
        for s in sessions {
            s.close(reason);
        }
    }

    pub async fn is_connected(&self, node_id: &str) -> bool {
        self.active.lock().await.contains_key(node_id)
    }

    /// The current session with `node_id`, if connected.
    pub async fn session_id(&self, node_id: &str) -> Option<u64> {
        self.active.lock().await.get(node_id).map(|s| s.session_id)
    }

    /// The capabilities negotiated with `node_id`, if connected.
    pub fn link_caps(&self, node_id: &str) -> Option<LinkCaps> {
        self.engine
            .links
            .lock()
            .expect("links")
            .get(node_id)
            .map(|s| s.caps)
    }

    /// Bytes written and read on the current session with `node_id`.
    pub fn wire_stats(&self, node_id: &str) -> Option<WireStats> {
        self.engine
            .links
            .lock()
            .expect("links")
            .get(node_id)
            .map(|s| s.stats())
    }

    /// The transfer counters of `vault_id`.
    pub fn transfer_counters(&self, vault_id: &str) -> SyncCounters {
        self.transfers.lock().expect("transfers").counters(vault_id)
    }

    /// Changes whenever transfer progress may have changed, for throttled client events.
    pub fn subscribe_progress(&self) -> watch::Receiver<u64> {
        self.engine.progress.subscribe()
    }

    fn spawn_dialer(&self) {
        // The lexicographically smaller node id dials every 4s; the larger one every 3rd tick
        // as a fallback, so simultaneous dials are rare and resolved deterministically.
        let bg = self.clone();
        let mut stop = self.engine.stop.subscribe();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(4));
            let mut tick: u64 = 0;
            loop {
                tokio::select! {
                    _ = interval.tick() => {}
                    _ = stop.wait_for(|s| *s) => return,
                }
                tick = tick.wrapping_add(1);
                if !bg.is_enabled() {
                    continue;
                }
                let Ok(peers) = bg.store.list_peers().await else {
                    continue;
                };
                let my_id = bg.node_id();
                for peer in peers {
                    if peer.revoked || peer.paused || peer.node_id == my_id {
                        continue;
                    }
                    if my_id > peer.node_id && !tick.is_multiple_of(3) {
                        continue;
                    }
                    if bg.active.lock().await.contains_key(&peer.node_id) {
                        continue;
                    }
                    let dialer = bg.clone();
                    tokio::spawn(async move {
                        let _ = dialer.connect_peer(&peer).await;
                    });
                }
            }
        });
    }

    /// Closes sessions whose vault grants changed so they restart with the new scope, and
    /// reconciles the scheduler with storage when peers or vaults went away.
    fn spawn_grant_watcher(&self) {
        let bg = self.clone();
        let mut stop = self.engine.stop.subscribe();
        tokio::spawn(async move {
            let mut rx = bg.store.subscribe_events();
            loop {
                let event = tokio::select! {
                    ev = rx.recv() => ev,
                    _ = stop.wait_for(|s| *s) => return,
                };
                match event {
                    Ok(StoreEvent::PeersChanged)
                    | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        bg.refresh_grants().await;
                        bg.on_local_sites_changed().await;
                    }
                    Ok(StoreEvent::LocalSitesChanged { .. }) => bg.on_local_sites_changed().await,
                    Ok(StoreEvent::VaultsChanged) => bg.reconcile_transfers().await,
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        });
    }

    /// Drives request deadlines, retries and lease expiry for every session.
    fn spawn_deadline_ticker(&self) {
        let bg = self.clone();
        let mut stop = self.engine.stop.subscribe();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(DEADLINE_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = interval.tick() => {}
                    _ = stop.wait_for(|s| *s) => return,
                }
                let now = bg.engine.now();
                bg.expire_remote_takeovers();
                let cancels = bg.transfers.lock().expect("transfers").on_deadline(now);
                let timeouts = bg.manifests.lock().expect("manifests").on_deadline(now);
                let changed = !cancels.is_empty() || !timeouts.fallbacks.is_empty();
                bg.send_cancels(cancels);
                for (key, request_id) in timeouts.cancels {
                    if let Some(link) = bg.engine.link(&key) {
                        link.manifest_inflight
                            .lock()
                            .expect("manifest inflight")
                            .remove(&request_id);
                    }
                }
                for job in timeouts.fallbacks {
                    bg.request_op(&job);
                }
                bg.retry_op_requests(now);
                bg.promote_stalled().await;
                bg.mark_job_progress(now).await;
                if changed {
                    bg.engine.bump();
                }
                // Retries and backoffs that just became due.
                bg.engine.kick.notify_waiters();
            }
        });
    }

    /// Commits jobs whose pages have all arrived, one at a time, off every session's path.
    fn spawn_completer(&self, mut rx: mpsc::UnboundedReceiver<JobId>) {
        let bg = self.clone();
        let mut stop = self.engine.stop.subscribe();
        tokio::spawn(async move {
            loop {
                let id = tokio::select! {
                    id = rx.recv() => match id { Some(id) => id, None => return },
                    _ = stop.wait_for(|s| *s) => return,
                };
                bg.complete_job(&id).await;
                bg.engine.completing.lock().expect("completing").remove(&id);
            }
        });
    }

    pub async fn refresh_grants(&self) {
        let active = self.active.lock().await;
        let grants: HashMap<_, _> = self
            .store
            .list_peers()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|p| !p.paused && !p.revoked)
            .map(|p| (p.node_id, p.vault_ids))
            .collect();
        self.retain_peer_state(|id, vault| {
            grants
                .get(id)
                .is_some_and(|list| list.iter().any(|v| v == vault))
        });
        for (id, session) in active.iter() {
            if grants.get(id) != Some(&session.local_vaults) {
                session.shared.close(CloseReason::GrantsChanged);
            }
        }
    }

    async fn accept(&self, connection: Connection) {
        if !self.is_enabled() {
            connection.close(5u32.into(), b"hosting-disabled");
            return;
        }
        let remote_id = connection.remote_id().to_string();
        let Ok((mut send, mut recv)) = connection.accept_bi().await else {
            return;
        };
        let first = match timeout(Duration::from_secs(15), read_wire(&mut recv)).await {
            Ok(Ok(Some(msg))) => msg,
            _ => return,
        };
        match first {
            WireMsg::PairRequest {
                secret,
                name,
                addr,
                role,
            } => {
                let reply = match self
                    .accept_pairing(&remote_id, &secret, name, addr, role)
                    .await
                {
                    Ok(reply) => reply,
                    Err(err) => WireMsg::PairRejected {
                        reason: format!("{err:#}"),
                    },
                };
                let _ = write_wire(&mut send, &reply).await;
                let _ = send.finish();
                // Give the joiner time to read the reply before the connection drops.
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
            WireMsg::Hello {
                addr,
                role,
                vaults: remote_vaults,
                cursors,
                caps,
                applied_cursors,
                ..
            } => {
                if !self
                    .store
                    .is_peer_allowed(&remote_id)
                    .await
                    .unwrap_or(false)
                {
                    connection.close(1u32.into(), b"unauthorized");
                    return;
                }
                let addr_json = serde_json::to_string(&addr).ok();
                let _ = self
                    .store
                    .touch_peer(remote_id.clone(), addr_json, Some(role))
                    .await;
                let vaults = self
                    .store
                    .granted_vaults(&remote_id)
                    .await
                    .unwrap_or_default();
                let shared = shared_vaults(&vaults, &remote_vaults);
                let my_cursors = self
                    .store
                    .my_cursors(shared.clone())
                    .await
                    .unwrap_or_default();
                let applied = self
                    .store
                    .applied_cursors(shared.clone())
                    .await
                    .unwrap_or_default();
                let hello = WireMsg::Hello {
                    name: self.name.clone(),
                    addr: sanitized_addr(&self.endpoint, &self.opts),
                    role: self.role.clone(),
                    vaults: shared.clone(),
                    cursors: my_cursors,
                    caps: self.advertised_caps(),
                    applied_cursors: applied,
                };
                if write_wire(&mut send, &hello).await.is_err() {
                    return;
                }
                self.run_session(SessionStart {
                    remote_id,
                    is_initiator: false,
                    connection,
                    send,
                    recv,
                    remote_cursors: cursors,
                    remote_applied: applied_cursors,
                    remote_caps: caps,
                    local_vaults: vaults,
                    vaults: shared,
                })
                .await;
            }
            _ => {}
        }
    }

    async fn accept_pairing(
        &self,
        remote_id: &str,
        secret: &str,
        name: String,
        addr: EndpointAddr,
        role: String,
    ) -> Result<WireMsg> {
        let peer = PairingPeer {
            node_id: remote_id.to_string(),
            name,
            addr_json: serde_json::to_string(&addr)?,
            role,
        };
        let vaults = self
            .store
            .accept_pairing(peer, secret.to_string())
            .await?
            .ok_or_else(|| anyhow!("Invalid or expired pairing ticket"))?;
        self.refresh_grants().await;
        Ok(WireMsg::PairAccepted {
            name: self.name.clone(),
            addr: sanitized_addr(&self.endpoint, &self.opts),
            role: self.role.clone(),
            vaults,
        })
    }

    /// Creates a single-use ticket authorizing `vault_ids` (default: every vault).
    pub async fn create_pair_ticket(
        &self,
        vault_ids: Option<Vec<String>>,
    ) -> Result<(String, String, Vec<String>)> {
        ensure!(
            self.is_enabled(),
            crate::sync::bad_request("Turn on sync before creating a pairing code")
        );
        let vault_ids = match vault_ids {
            Some(ids) => {
                ensure!(
                    !ids.is_empty(),
                    crate::sync::bad_request("Choose at least one Identity to share")
                );
                for v in &ids {
                    ensure!(
                        self.store.vault_exists(v),
                        crate::sync::not_found(format!("Unknown vault '{v}'"))
                    );
                }
                ids
            }
            None => self.store.keyring().vault_ids(),
        };
        if !self.opts.loopback {
            // Give relay discovery a moment so the ticket includes relay + direct addresses.
            let _ = timeout(Duration::from_secs(5), self.endpoint.online()).await;
        }
        let (ticket_id, secret) = self
            .store
            .create_pair_ticket(vault_ids.clone(), PAIR_TICKET_TTL_MS)
            .await?;
        let ticket = PairTicket {
            node_id: self.node_id(),
            name: self.name.clone(),
            addr: sanitized_addr(&self.endpoint, &self.opts),
            secret,
            vault_ids: vault_ids.clone(),
        };
        let encoded =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(&ticket)?);
        Ok((format!("{TICKET_PREFIX}{encoded}"), ticket_id, vault_ids))
    }

    pub fn parse_ticket(raw: &str) -> Result<PairTicket> {
        let b64 = raw
            .trim()
            .strip_prefix(TICKET_PREFIX)
            .ok_or_else(|| anyhow!("Expected a pairing ticket starting with '{TICKET_PREFIX}'"))?;
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(b64)
            .context("Invalid base64 in pairing ticket")?;
        serde_json::from_slice(&bytes).context("Invalid JSON in pairing ticket")
    }

    pub async fn join_pair_ticket(&self, raw: &str) -> Result<PeerRecord> {
        let ticket = Self::parse_ticket(raw)?;
        let revision = *self.hosting_revision.lock().await;
        ensure!(
            ticket.node_id != self.node_id(),
            "Cannot pair a node with itself"
        );
        let conn = timeout(
            Duration::from_secs(20),
            self.endpoint.connect(ticket.addr.clone(), SQUISHY_ALPN),
        )
        .await
        .context("Timed out connecting to peer over iroh")?
        .context("Failed to connect to peer over iroh")?;
        let (mut send, mut recv) = conn.open_bi().await?;
        write_wire(
            &mut send,
            &WireMsg::PairRequest {
                secret: ticket.secret.clone(),
                name: self.name.clone(),
                addr: sanitized_addr(&self.endpoint, &self.opts),
                role: self.role.clone(),
            },
        )
        .await?;
        let _ = send.finish();
        let reply = timeout(Duration::from_secs(15), read_wire(&mut recv))
            .await
            .context("Timed out waiting for PairAccepted")??
            .ok_or_else(|| anyhow!("Peer closed stream during pairing"))?;
        let (peer_name, peer_addr, peer_role, vaults) = match reply {
            WireMsg::PairAccepted {
                name,
                addr,
                role,
                vaults,
            } => (name, addr, role, vaults),
            WireMsg::PairRejected { reason } => bail!("Pairing rejected: {reason}"),
            other => bail!("Unexpected pairing reply: {other:?}"),
        };
        conn.close(0u32.into(), b"paired");

        let expected: HashSet<_> = ticket.vault_ids.iter().collect();
        let received: HashSet<_> = vaults.iter().map(|v| &v.vault_id).collect();
        ensure!(
            !expected.is_empty() && received == expected && received.len() == vaults.len(),
            "Peer did not return exactly the Identities authorized by the pairing ticket"
        );
        let peer = PairingPeer {
            node_id: ticket.node_id.clone(),
            name: peer_name,
            addr_json: serde_json::to_string(&peer_addr)?,
            role: peer_role,
        };
        let current = self.hosting_revision.lock().await;
        ensure!(
            revision == *current && !*self.engine.stop.borrow(),
            "Sync settings changed while pairing. Request a new code to try again."
        );
        self.store.join_pairing(peer, ticket.secret, vaults).await?;
        if !*self.engine.stop.borrow() {
            self.enabled.store(true, Ordering::SeqCst);
        }
        drop(current);
        self.refresh_grants().await;
        let peer = self
            .store
            .peer(&ticket.node_id)
            .await?
            .ok_or_else(|| anyhow!("Peer record missing after pairing"))?;
        let dialer = self.clone();
        let target = peer.clone();
        tokio::spawn(async move {
            let _ = dialer.connect_peer(&target).await;
        });
        Ok(peer)
    }

    pub async fn connect_peer(&self, peer: &PeerRecord) -> Result<()> {
        if peer.revoked || peer.paused || !self.is_enabled() {
            return Ok(());
        }
        let target: EndpointAddr = match serde_json::from_str(&peer.addr_json) {
            Ok(addr) => addr,
            Err(_) => EndpointAddr::new(peer.node_id.parse::<EndpointId>()?),
        };
        let conn = timeout(
            Duration::from_secs(12),
            self.endpoint.connect(target, SQUISHY_ALPN),
        )
        .await
        .context("Timed out dialing peer")?
        .context("Failed to dial peer")?;
        let (mut send, mut recv) = conn.open_bi().await?;
        let vaults = self.store.granted_vaults(&peer.node_id).await?;
        let my_cursors = self.store.my_cursors(vaults.clone()).await?;
        let applied = self.store.applied_cursors(vaults.clone()).await?;
        write_wire(
            &mut send,
            &WireMsg::Hello {
                name: self.name.clone(),
                addr: sanitized_addr(&self.endpoint, &self.opts),
                role: self.role.clone(),
                vaults: vaults.clone(),
                cursors: my_cursors,
                caps: self.advertised_caps(),
                applied_cursors: applied,
            },
        )
        .await?;
        let reply = timeout(Duration::from_secs(15), read_wire(&mut recv))
            .await
            .context("Timed out waiting for peer Hello")??
            .ok_or_else(|| anyhow!("Peer closed connection during Hello"))?;
        let (remote_addr, remote_role, remote_cursors, remote_applied, remote_vaults, remote_caps) =
            match reply {
                WireMsg::Hello {
                    addr,
                    role,
                    vaults: remote_vaults,
                    cursors,
                    caps,
                    applied_cursors,
                    ..
                } => (addr, role, cursors, applied_cursors, remote_vaults, caps),
                _ => bail!("Expected Hello from peer"),
            };
        let addr_json = serde_json::to_string(&remote_addr).ok();
        let _ = self
            .store
            .touch_peer(peer.node_id.clone(), addr_json, Some(remote_role))
            .await;
        let shared = shared_vaults(&vaults, &remote_vaults);
        self.run_session(SessionStart {
            remote_id: peer.node_id.clone(),
            is_initiator: true,
            connection: conn,
            send,
            recv,
            remote_cursors,
            remote_applied,
            remote_caps,
            local_vaults: vaults,
            vaults: shared,
        })
        .await;
        Ok(())
    }
}

struct SessionStart {
    remote_id: String,
    is_initiator: bool,
    connection: Connection,
    send: SendStream,
    recv: RecvStream,
    remote_cursors: Cursors,
    remote_applied: Cursors,
    remote_caps: Vec<String>,
    /// Vaults this node grants the peer.
    local_vaults: Vec<String>,
    /// Vaults both sides share.
    vaults: Vec<String>,
}

/// Deregisters a session however [`P2pNode::run_session`] ends: normally, cancelled (its
/// future dropped, as a bounded shutdown does) or after a worker panicked. The session stops
/// being a link, a transfer source and an `active` entry, so nothing waits for it.
struct SessionRegistration {
    node: P2pNode,
    shared: Arc<SessionShared>,
    conn: Connection,
    /// The normal teardown already closed the connection and left `active`.
    deregistered: bool,
}

impl Drop for SessionRegistration {
    fn drop(&mut self) {
        let sh = self.shared.clone();
        let reason = (*sh.life.borrow()).unwrap_or(CloseReason::Shutdown);
        sh.close(reason);
        sh.outbox.close();
        self.node.release_session(&sh, reason);
        if self.deregistered {
            return;
        }
        // Cancelled mid-session: nothing is left to wait for a graceful FIN.
        let (code, bytes) = close_code(reason);
        self.conn.close(code.into(), bytes);
        let active = self.node.active.clone();
        let (node_id, session_id) = sh.key.clone();
        let remove = move |map: &mut HashMap<String, PeerSession>| {
            if map
                .get(&node_id)
                .is_some_and(|s| s.session_id == session_id)
            {
                map.remove(&node_id);
            }
        };
        if let Ok(mut map) = active.try_lock() {
            remove(&mut map);
            return;
        }
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move { remove(&mut *active.lock().await) });
        }
    }
}

/// Closes the session when a worker ends without reporting a reason: it panicked or was
/// aborted. The first reason recorded wins, so a normal exit is unaffected.
struct CloseOnExit(Arc<SessionShared>);

impl Drop for CloseOnExit {
    fn drop(&mut self) {
        self.0.close(CloseReason::PeerClosed);
    }
}

/// Why an incoming page could not be stored.
enum PutFail {
    Corrupt,
    Storage { full: bool },
}

enum ItemOp {
    Canonical(SyncOp),
    Wire(WireOp),
}

impl P2pNode {
    async fn run_session(&self, start: SessionStart) {
        let SessionStart {
            remote_id,
            is_initiator,
            connection,
            send,
            recv,
            remote_cursors,
            remote_applied,
            remote_caps,
            local_vaults,
            vaults,
        } = start;
        let store = self.store.clone();
        let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
        let caps = LinkCaps::negotiate(&self.caps, &remote_caps);
        let now = self.engine.now();
        let (life, mut life_rx) = watch::channel(None);
        let granted: HashSet<String> = vaults.iter().cloned().collect();
        let acked = PeerCursors::from_hello(remote_cursors.clone(), remote_applied, &granted);
        let shared = Arc::new(SessionShared {
            node_id: remote_id.clone(),
            session_id,
            key: (remote_id.clone(), session_id),
            caps,
            send_refs: caps.refs1 && self.opts.wire_mode == WireMode::V2,
            connected_since: crate::sync::now_ms(),
            vaults: vaults.clone(),
            granted: granted.clone(),
            outbox: Outbox::new(),
            life,
            acked: std::sync::Mutex::new(acked),
            lane_bytes: Default::default(),
            rx_bytes: AtomicU64::new(0),
            last_rx_ms: AtomicU64::new(now),
            reading_since_ms: AtomicU64::new(0),
            ack_dirty: Notify::new(),
            serve: Default::default(),
            serve_ready: Notify::new(),
            meta_ready: Notify::new(),
            pages_in: Default::default(),
            pages_ready: Notify::new(),
            fg_requests: Default::default(),
            manifest_inflight: Default::default(),
            remote_foreground: Default::default(),
        });
        let mut grants = SessionGrants {
            local: local_vaults.clone(),
            revision: None,
        };
        {
            let my_node_id = self.node_id();
            let mut active = self.active.lock().await;
            // A revoke or a fresh pairing can finish while Hello is in flight.
            if !self.is_enabled() || !grants.current(&store, &remote_id).await {
                connection.close(6u32.into(), b"grants-changed");
                return;
            }
            if let Some(existing) = active.get(&remote_id) {
                // Deterministic simultaneous-open tiebreak: keep the connection initiated by the
                // lexicographically smaller node id. A session that went quiet is a dead link
                // the peer already replaced (it restarted or lost the path): replace it too.
                let prefer_this = (my_node_id < remote_id) == is_initiator;
                let quiet = now.saturating_sub(existing.shared.last_rx_ms.load(Ordering::Relaxed))
                    >= STALE_SESSION_MS;
                if prefer_this || quiet {
                    existing.shared.close(CloseReason::Superseded);
                    existing.conn.close(3u32.into(), b"superseded");
                } else {
                    connection.close(3u32.into(), b"duplicate");
                    self.record_close(&remote_id, CloseReason::Duplicate);
                    return;
                }
            }
            self.retain_peer_state(|id, vault| id != remote_id || granted.contains(vault));
            active.insert(
                remote_id.clone(),
                PeerSession {
                    session_id,
                    pending: HashMap::new(),
                    conn: connection.clone(),
                    shared: shared.clone(),
                    local_vaults: local_vaults.clone(),
                    shared_vaults: granted.clone(),
                },
            );
            self.engine
                .links
                .lock()
                .expect("links")
                .insert(remote_id.clone(), shared.clone());
        }
        // From here on the session is registered: this guard deregisters it however this
        // future ends, cancelled (a bounded shutdown) included.
        let mut registration = SessionRegistration {
            node: self.clone(),
            shared: shared.clone(),
            conn: connection.clone(),
            deregistered: false,
        };
        self.engine.bump();

        // Subscribe to live ops before catch-up so nothing is missed across the handoff.
        let op_rx = store.subscribe_ops();
        let (apply_tx, apply_rx) = mpsc::channel::<WireMsg>(APPLY_QUEUE);
        // Every task lives in a set this future owns: dropping the future aborts them all.
        let mut writer: JoinSet<()> = JoinSet::new();
        {
            let exit = CloseOnExit(shared.clone());
            let fut = self
                .clone()
                .write_loop(shared.clone(), send, grants.clone());
            writer.spawn(async move {
                fut.await;
                drop(exit);
            });
        }
        let mut tasks: JoinSet<()> = JoinSet::new();
        let spawn = |tasks: &mut JoinSet<()>, fut: BoxFuture<'static, CloseReason>| {
            let exit = CloseOnExit(shared.clone());
            tasks.spawn(async move {
                let reason = fut.await;
                exit.0.close(reason);
            });
        };
        spawn(
            &mut tasks,
            Box::pin(
                self.clone()
                    .read_loop(shared.clone(), recv, grants.clone(), apply_tx),
            ),
        );
        spawn(
            &mut tasks,
            Box::pin(
                self.clone()
                    .send_ops_loop(shared.clone(), remote_cursors, op_rx),
            ),
        );
        spawn(
            &mut tasks,
            Box::pin(self.clone().apply_loop(shared.clone(), apply_rx)),
        );
        spawn(&mut tasks, Box::pin(self.clone().page_loop(shared.clone())));
        spawn(
            &mut tasks,
            Box::pin(self.clone().serve_loop(shared.clone(), grants.clone())),
        );
        spawn(
            &mut tasks,
            Box::pin(self.clone().serve_meta_loop(shared.clone())),
        );
        spawn(
            &mut tasks,
            Box::pin(self.clone().accept_viewers(
                shared.clone(),
                connection.clone(),
                grants.clone(),
            )),
        );
        if let Some(handler) = self.services() {
            for vault in &shared.vaults {
                let (sites, fetch_sites) = handler.protected_sites(vault);
                shared.control(
                    &WireMsg::ProtectedSitesSync {
                        vault_id: vault.clone(),
                        sites,
                        fetch_sites,
                    },
                    self.engine.now(),
                );
            }
        }
        spawn(&mut tasks, Box::pin(self.clone().pump_loop(shared.clone())));
        spawn(&mut tasks, Box::pin(self.clone().ack_loop(shared.clone())));

        // The first task to stop (or panic) decides why the session ends.
        let reason = match life_rx.wait_for(|r| r.is_some()).await {
            Ok(r) => r.unwrap_or(CloseReason::PeerClosed),
            Err(_) => CloseReason::PeerClosed,
        };
        // Tear down exactly once: stop output, stop every task, then let the peer see the FIN
        // before the connection closes.
        shared.outbox.close();
        tasks.abort_all();
        while tasks.join_next().await.is_some() {}
        if timeout(Duration::from_millis(500), writer.join_next())
            .await
            .is_err()
        {
            writer.abort_all();
        }
        let (code, bytes) = close_code(reason);
        let conn = connection.clone();
        tokio::spawn(async move {
            let _ = timeout(Duration::from_secs(1), conn.closed()).await;
            conn.close(code.into(), bytes);
        });
        {
            let mut active = self.active.lock().await;
            if active
                .get(&remote_id)
                .is_some_and(|s| s.session_id == session_id)
            {
                active.remove(&remote_id);
            }
        }
        registration.deregistered = true;
        drop(registration);
    }

    /// The synchronous half of a session's cleanup: it stops being a link and a source.
    fn release_session(&self, sh: &SessionShared, reason: CloseReason) {
        {
            let mut links = self.engine.links.lock().expect("links");
            if links
                .get(&sh.node_id)
                .is_some_and(|s| s.session_id == sh.session_id)
            {
                links.remove(&sh.node_id);
            }
        }
        let now = self.engine.now();
        self.transfers
            .lock()
            .expect("transfers")
            .on_peer_gone(&sh.key, now);
        self.manifests
            .lock()
            .expect("manifests")
            .on_peer_gone(&sh.key, now);
        self.record_close(&sh.node_id, reason);
        self.engine.kick.notify_waiters();
        self.engine.bump();
    }

    fn record_close(&self, node: &str, reason: CloseReason) {
        let mut closes = self.engine.closes.lock().expect("closes");
        let entry = closes.entry(node.to_string()).or_default();
        *entry.close_reasons.entry(reason).or_default() += 1;
        entry.last_close = Some(reason);
    }

    async fn write_loop(
        self,
        sh: Arc<SessionShared>,
        mut send: SendStream,
        mut grants: SessionGrants,
    ) {
        loop {
            let Some((lane, frame)) = sh.outbox.next().await else {
                break;
            };
            // Nothing leaves after a grant change, even before the session notices.
            if !grants.current(&self.store, &sh.node_id).await {
                sh.close(CloseReason::GrantsChanged);
                break;
            }
            if let Err(err) = send.write_all(&frame.bytes).await {
                eprintln!("[sq:p2p] write to {} failed: {err:#}", sh.node_id);
                sh.close(CloseReason::WriteError);
                break;
            }
            let at = match lane {
                Lane::Control => 0,
                Lane::Meta => 1,
                Lane::Data => 2,
            };
            sh.lane_bytes[at].fetch_add(frame.len() as u64, Ordering::Relaxed);
        }
        let _ = send.finish();
    }

    async fn read_loop(
        self,
        sh: Arc<SessionShared>,
        mut recv: RecvStream,
        mut grants: SessionGrants,
        apply_tx: mpsc::Sender<WireMsg>,
    ) -> CloseReason {
        let mut last_touch = 0u64;
        // Flush and command handlers belong to the session: dropping this loop aborts them.
        let mut handlers: JoinSet<()> = JoinSet::new();
        loop {
            while handlers.try_join_next().is_some() {}
            sh.reading_since_ms
                .store(self.engine.now().max(1), Ordering::Relaxed);
            let frame = read_frame(&mut recv, || {
                sh.last_rx_ms.store(self.engine.now(), Ordering::Relaxed)
            })
            .await;
            sh.reading_since_ms.store(0, Ordering::Relaxed);
            let (msg, len) = match frame {
                Ok(Some(m)) => m,
                Ok(None) => return CloseReason::PeerClosed,
                Err(ReadFail::Io(_)) => return CloseReason::ReadError,
                Err(ReadFail::Decode(err)) => {
                    eprintln!("[sq:p2p] bad frame from {}: {err}", sh.node_id);
                    return CloseReason::DecodeError;
                }
            };
            let now = self.engine.now();
            sh.rx_bytes.fetch_add(len as u64, Ordering::Relaxed);
            if last_touch == 0 || now.saturating_sub(last_touch) >= TOUCH_INTERVAL_MS {
                last_touch = now.max(1);
                let _ = self.store.touch_peer(sh.node_id.clone(), None, None).await;
            }
            if !grants.current(&self.store, &sh.node_id).await {
                return CloseReason::GrantsChanged;
            }
            // A capability's messages are only honoured on a link that negotiated it.
            if !negotiated(&sh.caps, &msg) {
                continue;
            }
            match msg {
                WireMsg::Ping => {
                    sh.control(&WireMsg::Pong, now);
                }
                WireMsg::Ack {
                    cursors,
                    applied_cursors,
                } => self.on_ack(&sh, cursors, applied_cursors),
                WireMsg::BlockRequest {
                    request_id,
                    vault_id,
                    hashes,
                    deadline_ms,
                    priority,
                    ..
                } => self.enqueue_blocks(
                    &sh,
                    Some(request_id),
                    vault_id,
                    hashes,
                    deadline_ms,
                    priority > 0,
                    now,
                ),
                WireMsg::WantBlocks { vault_id, hashes } => {
                    self.enqueue_blocks(&sh, None, vault_id, hashes, 0, false, now)
                }
                WireMsg::BlockCancel { request_id } => on_block_cancel(&sh, request_id),
                WireMsg::ManifestRequest {
                    request_id,
                    vault_id,
                    wants,
                } => {
                    if !self.enqueue_serve(
                        &sh,
                        ServeJob::Manifests {
                            request_id,
                            vault_id: vault_id.clone(),
                            wants: wants.clone(),
                        },
                    ) {
                        sh.control(
                            &WireMsg::ManifestResponse {
                                request_id,
                                vault_id,
                                segments: vec![],
                                failed: wants
                                    .into_iter()
                                    .map(|w| ManifestFailure {
                                        root_hash: w.root_hash,
                                        error: BlockError::Busy,
                                    })
                                    .collect(),
                                done: true,
                            },
                            now,
                        );
                    }
                }
                WireMsg::OpRequest {
                    vault_id,
                    origin_node,
                    origin_seq,
                } => {
                    self.enqueue_serve(
                        &sh,
                        ServeJob::Op {
                            vault_id,
                            origin_node,
                            origin_seq,
                        },
                    );
                }
                WireMsg::WantLineage {
                    vault_id,
                    site_key,
                    stamps,
                } => {
                    self.enqueue_serve(
                        &sh,
                        ServeJob::Lineage {
                            vault_id,
                            site_key,
                            stamps,
                        },
                    );
                }
                WireMsg::Priority { vault_id, site_key } => {
                    if sh.granted.contains(&vault_id) {
                        let mut fg = sh.remote_foreground.lock().expect("foreground");
                        match site_key {
                            Some(site) => fg.insert(vault_id, site),
                            None => fg.remove(&vault_id),
                        };
                    }
                }
                WireMsg::FlushOrigin {
                    request_id,
                    vault_id,
                    site_key,
                } => {
                    let handler = self.handler.lock().expect("peer handler").clone();
                    let allowed = sh.granted.contains(&vault_id);
                    let busy = handlers.len() >= SESSION_HANDLERS_MAX;
                    let sh = sh.clone();
                    let engine = self.engine.clone();
                    handlers.spawn(async move {
                        let result = match (allowed && !busy, handler) {
                            (true, Some(h)) => {
                                h.local_flush(
                                    sh.node_id.clone(),
                                    vault_id.clone(),
                                    site_key.clone(),
                                )
                                .await
                            }
                            _ => PeerFlush {
                                flushed: false,
                                head: None,
                            },
                        };
                        let (epoch, node_id) = result
                            .head
                            .map(|(e, n)| (Some(e), Some(n)))
                            .unwrap_or((None, None));
                        sh.control(
                            &WireMsg::FlushAck {
                                request_id,
                                vault_id,
                                site_key,
                                flushed: result.flushed,
                                epoch,
                                node_id,
                            },
                            engine.now(),
                        );
                    });
                }
                WireMsg::Command {
                    request_id,
                    vault_id,
                    tool,
                    args,
                } => {
                    let handler = self.handler.lock().expect("peer handler").clone();
                    let allowed = sh.granted.contains(&vault_id);
                    // Keep sign-in replies behind their TakeoverRequested frame in the same FIFO.
                    let lane = if tool == "browser_request_login" {
                        Lane::Control
                    } else {
                        Lane::Meta
                    };
                    let busy = handlers.len() >= SESSION_HANDLERS_MAX;
                    let sh = sh.clone();
                    let engine = self.engine.clone();
                    handlers.spawn(async move {
                        let result = match (allowed, handler) {
                            _ if busy => Err(anyhow!("The device is busy; try again")),
                            (false, _) => {
                                Err(anyhow!("Vault '{vault_id}' is not shared with this device"))
                            }
                            (true, None) => Err(anyhow!("Remote commands are unavailable")),
                            (true, Some(h)) => {
                                h.run_command(sh.node_id.clone(), vault_id, tool, args)
                                    .await
                            }
                        };
                        let msg = match result {
                            Ok(value) => WireMsg::CommandResult {
                                request_id,
                                ok: true,
                                result: Some(value),
                                error: None,
                            },
                            Err(err) => WireMsg::CommandResult {
                                request_id,
                                ok: false,
                                result: None,
                                error: Some(format!("{err:#}")),
                            },
                        };
                        let _ = sh.send(lane, FlowKey::default(), &msg, engine.now()).await;
                    });
                }
                WireMsg::ProtectedSitesSync {
                    vault_id,
                    sites,
                    fetch_sites,
                } if sh.granted.contains(&vault_id) => {
                    let all: HashSet<String> = sites.into_iter().collect();
                    let fetchable: HashSet<String> = fetch_sites
                        .into_iter()
                        .filter(|s| all.contains(s))
                        .collect();
                    self.peer_sites
                        .lock()
                        .expect("peer sites")
                        .entry(sh.node_id.clone())
                        .or_default()
                        .insert(vault_id, PeerSiteSet { all, fetchable });
                }
                WireMsg::TakeoverRequested {
                    takeover_id,
                    vault_id,
                    site_key,
                    url,
                    reason,
                    device_name,
                    token,
                    expires_at,
                } if sh.granted.contains(&vault_id) => {
                    let notice = TakeoverNotice {
                        takeover_id,
                        vault_id,
                        site_key,
                        url,
                        reason,
                        device_name,
                        node_id: sh.node_id.clone(),
                        remote: true,
                        token,
                        expires_at,
                    };
                    self.register_remote_takeover(notice);
                }
                WireMsg::TakeoverEnded {
                    takeover_id,
                    vault_id,
                    site_key,
                    reason,
                } if sh.granted.contains(&vault_id) => {
                    self.end_remote_takeover(
                        &sh.node_id,
                        &vault_id,
                        &takeover_id,
                        &site_key,
                        &reason,
                    );
                }
                WireMsg::TakeoverFinish {
                    request_id,
                    takeover_id,
                    token,
                } => {
                    let handler = self.takeover_handler(&sh, &takeover_id);
                    let busy = handlers.len() >= SESSION_HANDLERS_MAX;
                    let sh = sh.clone();
                    let engine = self.engine.clone();
                    handlers.spawn(async move {
                        let (status, result, error) = match handler {
                            None => (404, None, Some("This sign-in has ended".into())),
                            Some(_) if busy => (503, None, Some("Device busy".into())),
                            Some(h) => h.finish_takeover(takeover_id, token).await,
                        };
                        let reply = WireMsg::TakeoverFinishResult {
                            request_id,
                            ok: (200..300).contains(&status),
                            status,
                            result,
                            error,
                        };
                        let _ = sh
                            .send(Lane::Meta, FlowKey::default(), &reply, engine.now())
                            .await;
                    });
                }
                reply @ (WireMsg::FlushAck { .. }
                | WireMsg::CommandResult { .. }
                | WireMsg::TakeoverFinishResult { .. }) => {
                    let id = match &reply {
                        WireMsg::FlushAck { request_id, .. }
                        | WireMsg::TakeoverFinishResult { request_id, .. }
                        | WireMsg::CommandResult { request_id, .. } => request_id.clone(),
                        _ => unreachable!(),
                    };
                    let mut active = self.active.lock().await;
                    if let Some(session) = active.get_mut(&sh.node_id)
                        && session.session_id == sh.session_id
                        && let Some(waiter) = session.pending.remove(&id)
                    {
                        let _ = waiter.send(reply);
                    }
                }
                // Replies to our own requests go to their own worker: pages, and manifests and
                // lineage (first), which unblock transfers and must not wait behind ops.
                msg @ (WireMsg::BlockReply { .. }
                | WireMsg::BlockBatch { .. }
                | WireMsg::ManifestResponse { .. }
                | WireMsg::Lineage { .. }) => {
                    let urgent = match &msg {
                        WireMsg::BlockReply { request_id, .. } => sh
                            .fg_requests
                            .lock()
                            .expect("fg requests")
                            .contains(request_id),
                        WireMsg::BlockBatch { .. } => false,
                        _ => true,
                    };
                    let mut inbox = sh.pages_in.lock().expect("pages");
                    inbox.bytes += len;
                    if inbox.bytes > PAGE_INBOX_MAX_BYTES {
                        eprintln!("[sq:p2p] {} sent pages nobody asked for", sh.node_id);
                        return CloseReason::ProtocolViolation;
                    }
                    if urgent {
                        inbox.urgent.push_back((msg, len));
                    } else {
                        inbox.normal.push_back((msg, len));
                    }
                    drop(inbox);
                    sh.pages_ready.notify_one();
                }
                msg @ (WireMsg::SyncOps { .. } | WireMsg::SyncOpsV2 { .. }) => {
                    // Applying waits on the store, never on the outbox.
                    if apply_tx.send(msg).await.is_err() {
                        return CloseReason::PeerClosed;
                    }
                }
                _ => {}
            }
        }
    }

    fn on_ack(&self, sh: &SessionShared, cursors: Cursors, applied: Cursors) {
        sh.acked
            .lock()
            .expect("acked")
            .merge_ack(cursors, applied, &sh.granted);
        let mut t = self.transfers.lock().expect("transfers");
        for vault in &sh.vaults {
            t.counters_mut(vault).acks_received += 1;
        }
        drop(t);
        self.engine.bump();
    }

    /// Adds a responder job unless its queue is full. Returns false when it was not queued.
    fn enqueue_serve(&self, sh: &SessionShared, job: ServeJob) -> bool {
        let mut serve = sh.serve.lock().expect("serve");
        match job {
            ServeJob::Blocks(block) => {
                // Background, foreground and v1 requests each have their own cap, so the
                // foreground never waits for the background to drain and a v1 peer (which
                // cannot be told `Busy`) cannot grow the queue without bound.
                let class = |b: &BlockServe| (b.request_id.is_some(), b.foreground);
                let held = serve
                    .blocks
                    .iter()
                    .filter(|b| class(b) == class(&block))
                    .count();
                let cap = match class(&block) {
                    (false, _) => LEGACY_SERVE_MAX,
                    (true, true) => FOREGROUND_SERVE_MAX,
                    (true, false) => SERVE_QUEUE_MAX,
                };
                if held >= cap {
                    return false;
                }
                if let Some(id) = block.request_id {
                    serve.serving.insert(id);
                }
                serve.blocks.push_back(block);
                drop(serve);
                sh.serve_ready.notify_one();
            }
            job => {
                if serve.meta.len() >= SERVE_QUEUE_MAX {
                    return false;
                }
                serve.meta.push_back(job);
                drop(serve);
                sh.meta_ready.notify_one();
            }
        }
        true
    }

    #[allow(clippy::too_many_arguments)]
    fn enqueue_blocks(
        &self,
        sh: &SessionShared,
        request_id: Option<u64>,
        vault_id: String,
        hashes: Vec<String>,
        deadline_ms: u32,
        foreground: bool,
        now: u64,
    ) {
        // Each hash is answered exactly once, however often it was asked for.
        let mut seen = HashSet::new();
        let hashes: Vec<String> = hashes
            .into_iter()
            .filter(|h| seen.insert(h.clone()))
            .collect();
        let budget = if deadline_ms == 0 {
            crate::transfer::BLOCK_REQUEST_DEADLINE_MS
        } else {
            u64::from(deadline_ms)
        };
        let lease = sh.granted.contains(&vault_id).then(|| {
            self.store
                .blocks()
                .lease(&vault_id, hashes.iter().cloned(), SERVE_LEASE)
        });
        let job = ServeJob::Blocks(BlockServe {
            request_id,
            vault_id: vault_id.clone(),
            remaining: hashes.iter().cloned().collect(),
            // A v1 `WantBlocks` has no failure reply, so a deadline could only drop pages
            // silently. It is served until done or the session closes.
            deadline: request_id.map(|_| Instant::now() + Duration::from_millis(budget)),
            foreground,
            _lease: lease,
        });
        if !self.enqueue_serve(sh, job) {
            let Some(request_id) = request_id else {
                eprintln!(
                    "[sq:p2p] {} has too many v1 block requests queued; dropped one",
                    sh.node_id
                );
                return;
            };
            // Over the cap: an explicit answer, so the requester backs off instead of waiting.
            sh.control(
                &WireMsg::BlockReply {
                    request_id,
                    vault_id,
                    blocks: vec![],
                    failed: hashes
                        .into_iter()
                        .map(|hash| BlockFailure {
                            hash,
                            error: BlockError::Busy,
                        })
                        .collect(),
                    done: true,
                },
                now,
            );
        }
    }

    /// Answers block requests one frame at a time, foreground requests first.
    async fn serve_loop(self, sh: Arc<SessionShared>, mut grants: SessionGrants) -> CloseReason {
        loop {
            let mut st = loop {
                let notified = sh.serve_ready.notified();
                {
                    let mut serve = sh.serve.lock().expect("serve");
                    let pick = serve
                        .blocks
                        .iter()
                        .position(|b| b.foreground)
                        .or((!serve.blocks.is_empty()).then_some(0));
                    if let Some(at) = pick {
                        break serve.blocks.remove(at).expect("picked request");
                    }
                }
                notified.await;
            };
            match self.serve_block_frame(&sh, &mut grants, &mut st).await {
                Ok(true) => end_serve(&sh, st.request_id),
                // More frames to go: back to the front, behind any foreground request.
                Ok(false) => sh.serve.lock().expect("serve").blocks.push_front(st),
                Err(_) => return CloseReason::PeerClosed,
            }
        }
    }

    /// Answers manifest, op and lineage requests in arrival order.
    async fn serve_meta_loop(self, sh: Arc<SessionShared>) -> CloseReason {
        loop {
            let job = loop {
                let notified = sh.meta_ready.notified();
                if let Some(job) = sh.serve.lock().expect("serve").meta.pop_front() {
                    break job;
                }
                notified.await;
            };
            let result = match job {
                ServeJob::Blocks(_) => Ok(()),
                ServeJob::Manifests {
                    request_id,
                    vault_id,
                    wants,
                } => self.serve_manifests(&sh, request_id, vault_id, wants).await,
                ServeJob::Op {
                    vault_id,
                    origin_node,
                    origin_seq,
                } => self.serve_op(&sh, vault_id, origin_node, origin_seq).await,
                ServeJob::Lineage {
                    vault_id,
                    site_key,
                    stamps,
                } => self.serve_lineage(&sh, vault_id, site_key, stamps).await,
            };
            if result.is_err() {
                return CloseReason::PeerClosed;
            }
        }
    }

    /// Sends one frame of a block request. Returns whether the request is finished.
    async fn serve_block_frame(
        &self,
        sh: &SessionShared,
        grants: &mut SessionGrants,
        st: &mut BlockServe,
    ) -> Result<bool, OutboxClosed> {
        let now = self.engine.now();
        let cancelled = st
            .request_id
            .is_some_and(|r| sh.serve.lock().expect("serve").cancelled.contains(&r));
        let terminal = if cancelled {
            Some(BlockError::Cancelled)
        } else if !sh.granted.contains(&st.vault_id)
            || !grants.current(&self.store, &sh.node_id).await
        {
            Some(BlockError::Unauthorized)
        } else if st.deadline.is_some_and(|at| Instant::now() >= at) {
            Some(BlockError::Expired)
        } else {
            None
        };
        if let Some(error) = terminal {
            let failed: Vec<BlockFailure> = st
                .remaining
                .drain(..)
                .map(|hash| BlockFailure { hash, error })
                .collect();
            if let Some(request_id) = st.request_id {
                sh.control(
                    &WireMsg::BlockReply {
                        request_id,
                        vault_id: st.vault_id.clone(),
                        blocks: vec![],
                        failed,
                        done: true,
                    },
                    now,
                );
                self.transfers
                    .lock()
                    .expect("transfers")
                    .counters_mut(&st.vault_id)
                    .replies_sent += 1;
            }
            return Ok(true);
        }
        let per_frame = (DATA_FRAME_TARGET_BYTES / PAGE_WIRE_ESTIMATE).max(1);
        let take = per_frame.min(st.remaining.len());
        let batch: Vec<String> = st.remaining.drain(..take).collect();
        if !st.foreground {
            // Keep the Data lane shallow so a foreground reply never queues behind bulk.
            while sh.outbox.depths()[2] >= BULK_DATA_SOFT_CAP {
                if sh.outbox.is_closed() {
                    return Err(OutboxClosed);
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        }
        let permit = sh
            .outbox
            .reserve(Lane::Data, batch.len().max(1) * PAGE_WIRE_ESTIMATE)
            .await?;
        let blocks = self.store.blocks().clone();
        let vault = st.vault_id.clone();
        let (pages, failed, raw_bytes) = tokio::task::spawn_blocking(move || {
            let mut pages = Vec::with_capacity(batch.len());
            let mut failed = Vec::new();
            let mut raw_bytes = 0u64;
            for hash in batch {
                match blocks.read_block_typed(&vault, &hash) {
                    Ok(raw) => match encode_block_gz(&raw) {
                        Ok(data_b64) => {
                            raw_bytes += raw.len() as u64;
                            pages.push(WireBlock { hash, data_b64 });
                        }
                        Err(_) => failed.push(BlockFailure {
                            hash,
                            error: BlockError::StorageError,
                        }),
                    },
                    Err(err) => failed.push(BlockFailure {
                        error: block_error_of(&err),
                        hash,
                    }),
                }
            }
            (pages, failed, raw_bytes)
        })
        .await
        .unwrap_or_default();
        let done = st.remaining.is_empty();
        {
            let mut t = self.transfers.lock().expect("transfers");
            let c = t.counters_mut(&st.vault_id);
            c.pages_served += pages.len() as u64;
            c.sender_reads_failed += failed.len() as u64;
            c.bytes_sent += raw_bytes;
            if done {
                c.replies_sent += 1;
            }
        }
        let msg = match st.request_id {
            Some(request_id) => WireMsg::BlockReply {
                request_id,
                vault_id: st.vault_id.clone(),
                blocks: pages,
                failed,
                done,
            },
            // v1 has no way to say a page is missing: the requester's deadline covers it.
            None if pages.is_empty() => return Ok(done),
            None => WireMsg::BlockBatch {
                vault_id: st.vault_id.clone(),
                blocks: pages,
            },
        };
        let label = format!("req:{}", st.request_id.unwrap_or(0));
        let flow = flow_of(sh.vault_ix(&st.vault_id), &label, st.foreground);
        let bytes = encode_frame(&msg).map_err(|_| OutboxClosed)?;
        sh.outbox.push(permit, Frame::new(bytes, flow, now));
        Ok(done)
    }

    async fn serve_manifests(
        &self,
        sh: &SessionShared,
        request_id: u64,
        vault_id: String,
        wants: Vec<ManifestWant>,
    ) -> Result<(), OutboxClosed> {
        let mut failed = Vec::new();
        let mut segments: Vec<ManifestSegment> = Vec::new();
        let mut frame_bytes = 0usize;
        let flow = flow_of(sh.vault_ix(&vault_id), "manifests", false);
        for want in wants {
            if !sh.granted.contains(&vault_id) {
                failed.push(ManifestFailure {
                    root_hash: want.root_hash,
                    error: BlockError::Unauthorized,
                });
                continue;
            }
            let manifest = match self
                .store
                .opfs_manifest_by_root(&vault_id, want.root_hash.clone())
                .await
            {
                Ok(m) => m,
                Err(_) => {
                    failed.push(ManifestFailure {
                        root_hash: want.root_hash,
                        error: BlockError::Missing,
                    });
                    continue;
                }
            };
            let parts = segment_manifest(&manifest, want.offset, 0);
            if parts.is_empty() {
                failed.push(ManifestFailure {
                    root_hash: want.root_hash,
                    error: BlockError::Invalid,
                });
                continue;
            }
            for segment in parts {
                let est = segment.blocks.len() * 68 + 256;
                if !segments.is_empty() && frame_bytes + est > DATA_FRAME_TARGET_BYTES {
                    let msg = WireMsg::ManifestResponse {
                        request_id,
                        vault_id: vault_id.clone(),
                        segments: std::mem::take(&mut segments),
                        failed: vec![],
                        done: false,
                    };
                    sh.send(Lane::Meta, flow, &msg, self.engine.now()).await?;
                    frame_bytes = 0;
                }
                frame_bytes += est;
                segments.push(segment);
            }
        }
        let msg = WireMsg::ManifestResponse {
            request_id,
            vault_id,
            segments,
            failed,
            done: true,
        };
        sh.send(Lane::Meta, flow, &msg, self.engine.now()).await
    }

    async fn serve_op(
        &self,
        sh: &SessionShared,
        vault_id: String,
        origin_node: String,
        origin_seq: i64,
    ) -> Result<(), OutboxClosed> {
        if !sh.granted.contains(&vault_id) {
            return Ok(());
        }
        let Ok(Some(op)) = self
            .store
            .op_at(vault_id.clone(), origin_node, origin_seq)
            .await
        else {
            return Ok(());
        };
        // The canonical op, whole: the requester could not rebuild it from references.
        let msg = if sh.caps.refs1 {
            WireMsg::SyncOpsV2 {
                ops: vec![WireOp::Full { op }],
            }
        } else {
            WireMsg::SyncOps { ops: vec![op] }
        };
        let flow = flow_of(sh.vault_ix(&vault_id), "ops", false);
        sh.send(Lane::Meta, flow, &msg, self.engine.now()).await
    }

    async fn serve_lineage(
        &self,
        sh: &SessionShared,
        vault_id: String,
        site_key: String,
        stamps: Vec<Stamp>,
    ) -> Result<(), OutboxClosed> {
        if !sh.granted.contains(&vault_id) || !sh.caps.lineage1 {
            return Ok(());
        }
        let Ok(entries) = self
            .store
            .lineage_entries(vault_id.clone(), site_key.clone(), stamps)
            .await
        else {
            return Ok(());
        };
        if entries.is_empty() {
            return Ok(());
        }
        let flow = flow_of(sh.vault_ix(&vault_id), &site_key, false);
        let msg = WireMsg::Lineage {
            vault_id,
            site_key,
            entries,
        };
        sh.send(Lane::Meta, flow, &msg, self.engine.now()).await
    }

    async fn send_ops_loop(
        self,
        sh: Arc<SessionShared>,
        initial: Cursors,
        mut op_rx: tokio::sync::broadcast::Receiver<SyncOp>,
    ) -> CloseReason {
        let (mut sent_priority, mut sent_history) = (initial.clone(), initial);
        if let Err(reason) = self
            .catch_up(&sh, &mut sent_priority, &mut sent_history, &mut op_rx)
            .await
        {
            return reason;
        }
        loop {
            match op_rx.recv().await {
                Ok(op) => {
                    if op.origin_node == sh.node_id || !sh.granted.contains(&op.vault_id) {
                        continue;
                    }
                    // A relay may receive 2 before 1. Only the peer's contiguous cursor is
                    // proof it already has 1; the receiver deduplicates any overlap.
                    let seen = sh
                        .acked_for(&op.vault_id)
                        .get(&op.origin_node)
                        .copied()
                        .unwrap_or(0);
                    if op.origin_seq <= seen {
                        continue;
                    }
                    if self.send_ops(&sh, vec![op]).await.is_err() {
                        return CloseReason::PeerClosed;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    // The live feed outran the lane: replay from what the peer confirmed
                    // instead of dropping the session.
                    let acked = sh.acked.lock().expect("acked").received.clone();
                    sent_priority = acked.clone();
                    sent_history = acked;
                    if let Err(reason) = self
                        .catch_up(&sh, &mut sent_priority, &mut sent_history, &mut op_rx)
                        .await
                    {
                        return reason;
                    }
                }
                Err(_) => return CloseReason::Shutdown,
            }
        }
    }

    /// Two-phase catch-up: deliver spaces, site bundles (cookies/storage), bookmarks, tabs, and
    /// lineage stubs across every shared vault BEFORE bulk browsing history so a large history
    /// backlog never blocks sign-ins. While streaming history, live non-history ops preempt the
    /// backlog between batches.
    async fn catch_up(
        &self,
        sh: &SessionShared,
        sent_priority: &mut Cursors,
        sent_history: &mut Cursors,
        op_rx: &mut tokio::sync::broadcast::Receiver<SyncOp>,
    ) -> Result<(), CloseReason> {
        self.catch_up_priority(sh, sent_priority).await?;
        self.catch_up_history(sh, sent_history, sent_priority, op_rx)
            .await
    }

    async fn catch_up_priority(
        &self,
        sh: &SessionShared,
        sent: &mut Cursors,
    ) -> Result<(), CloseReason> {
        loop {
            let batch = match self
                .store
                .ops_since_filtered(sh.vaults.clone(), sent.clone(), 200, OpKindFilter::Priority)
                .await
            {
                Ok(b) => b,
                Err(err) => {
                    eprintln!("[sq:p2p] ops_since failed for {}: {err:#}", sh.node_id);
                    return Err(CloseReason::CatchupFailed);
                }
            };
            if batch.is_empty() {
                return Ok(());
            }
            self.send_catchup_batch(sh, sent, batch).await?;
        }
    }

    async fn drain_live_priority_ops(
        &self,
        sh: &SessionShared,
        sent_priority: &mut Cursors,
        op_rx: &mut tokio::sync::broadcast::Receiver<SyncOp>,
    ) -> Result<(), CloseReason> {
        loop {
            match op_rx.try_recv() {
                Ok(op) => {
                    if op.origin_node == sh.node_id || !sh.granted.contains(&op.vault_id) {
                        continue;
                    }
                    if op.kind == OP_HISTORY {
                        // History pass will pick this up from SQLite after higher-priority work.
                        continue;
                    }
                    let seen = sh
                        .acked_for(&op.vault_id)
                        .get(&op.origin_node)
                        .copied()
                        .unwrap_or(0);
                    if op.origin_seq <= seen {
                        continue;
                    }
                    self.send_ops(sh, vec![op])
                        .await
                        .map_err(|_| CloseReason::PeerClosed)?;
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => return Ok(()),
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {
                    // Catch up any missed high-priority ops right now ahead of remaining history.
                    self.catch_up_priority(sh, sent_priority).await?;
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Closed) => {
                    return Err(CloseReason::Shutdown);
                }
            }
        }
    }

    async fn catch_up_history(
        &self,
        sh: &SessionShared,
        sent_history: &mut Cursors,
        sent_priority: &mut Cursors,
        op_rx: &mut tokio::sync::broadcast::Receiver<SyncOp>,
    ) -> Result<(), CloseReason> {
        loop {
            self.drain_live_priority_ops(sh, sent_priority, op_rx)
                .await?;
            let batch = match self
                .store
                .ops_since_filtered(
                    sh.vaults.clone(),
                    sent_history.clone(),
                    200,
                    OpKindFilter::History,
                )
                .await
            {
                Ok(b) => b,
                Err(err) => {
                    eprintln!("[sq:p2p] ops_since failed for {}: {err:#}", sh.node_id);
                    return Err(CloseReason::CatchupFailed);
                }
            };
            if batch.is_empty() {
                return Ok(());
            }
            for op in &batch {
                let e = sent_history
                    .entry(op.vault_id.clone())
                    .or_default()
                    .entry(op.origin_node.clone())
                    .or_insert(0);
                *e = (*e).max(op.origin_seq);
            }
            let mut frame: Vec<SyncOp> = Vec::new();
            let mut frame_bytes = 0usize;
            for op in batch {
                let est = serde_json::to_vec(&op.payload)
                    .map(|v| v.len())
                    .unwrap_or(256);
                let vault_changed = frame
                    .first()
                    .is_some_and(|first| first.vault_id != op.vault_id);
                if !frame.is_empty()
                    && (vault_changed
                        || frame.len() >= CATCHUP_MAX_OPS_PER_FRAME
                        || frame_bytes + est > CATCHUP_FRAME_TARGET_BYTES)
                {
                    self.drain_live_priority_ops(sh, sent_priority, op_rx)
                        .await?;
                    frame_bytes = 0;
                    self.send_ops(sh, std::mem::take(&mut frame))
                        .await
                        .map_err(|_| CloseReason::PeerClosed)?;
                }
                frame_bytes += est;
                frame.push(op);
            }
            if !frame.is_empty() {
                self.drain_live_priority_ops(sh, sent_priority, op_rx)
                    .await?;
                self.send_ops(sh, frame)
                    .await
                    .map_err(|_| CloseReason::PeerClosed)?;
            }
        }
    }

    async fn send_catchup_batch(
        &self,
        sh: &SessionShared,
        sent: &mut Cursors,
        batch: Vec<SyncOp>,
    ) -> Result<(), CloseReason> {
        for op in &batch {
            let e = sent
                .entry(op.vault_id.clone())
                .or_default()
                .entry(op.origin_node.clone())
                .or_insert(0);
            *e = (*e).max(op.origin_seq);
        }
        // Stream in ~1 MB frames so small ops are never stuck behind huge payloads.
        let mut frame: Vec<SyncOp> = Vec::new();
        let mut frame_bytes = 0usize;
        for op in batch {
            let est = if sh.send_refs {
                serde_json::to_vec(&compact_site_op(&op)).map(|v| v.len())
            } else {
                serde_json::to_vec(&op.payload).map(|v| v.len())
            }
            .unwrap_or(256);
            let vault_changed = frame
                .first()
                .is_some_and(|first| first.vault_id != op.vault_id);
            if !frame.is_empty()
                && (vault_changed
                    || frame.len() >= CATCHUP_MAX_OPS_PER_FRAME
                    || frame_bytes + est > CATCHUP_FRAME_TARGET_BYTES)
            {
                frame_bytes = 0;
                self.send_ops(sh, std::mem::take(&mut frame))
                    .await
                    .map_err(|_| CloseReason::PeerClosed)?;
            }
            frame_bytes += est;
            frame.push(op);
        }
        if !frame.is_empty() {
            self.send_ops(sh, frame)
                .await
                .map_err(|_| CloseReason::PeerClosed)?;
        }
        Ok(())
    }

    /// Sends ops in the link's form: per-file references on a `refs1` link, else canonical.
    async fn send_ops(&self, sh: &SessionShared, ops: Vec<SyncOp>) -> Result<(), OutboxClosed> {
        let Some(first) = ops.first() else {
            return Ok(());
        };
        let vault = first.vault_id.clone();
        let is_history = ops.iter().all(|o| o.kind == OP_HISTORY);
        let site = (first.kind == OP_SITE_BUNDLE).then(|| first.item_key.clone());
        let foreground = site.as_ref().is_some_and(|site| {
            sh.remote_foreground
                .lock()
                .expect("foreground")
                .get(&vault)
                .is_some_and(|s| s == site)
                || self
                    .transfers
                    .lock()
                    .expect("transfers")
                    .is_foreground_site(&vault, site)
        });
        // One flow for a vault's ops, so a burst of edits across many sites cannot crowd out
        // manifest replies. The foreground site gets a flow of its own at a higher weight, and
        // pure browsing history rides the lower-priority Data lane so it never blocks logins.
        let label = if is_history {
            "history"
        } else {
            match (&site, foreground) {
                (Some(site), true) => site.as_str(),
                _ => "ops",
            }
        };
        let flow = flow_of(sh.vault_ix(&vault), label, foreground);
        let lane = if is_history { Lane::Data } else { Lane::Meta };
        if is_history {
            while sh.outbox.depths()[2] >= BULK_DATA_SOFT_CAP {
                if sh.outbox.is_closed() {
                    return Err(OutboxClosed);
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        } else if !foreground {
            while sh.outbox.depths()[1] >= OPS_META_SOFT_CAP {
                if sh.outbox.is_closed() {
                    return Err(OutboxClosed);
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        }
        let items: Vec<ItemOp> = ops
            .into_iter()
            .map(|op| {
                if sh.send_refs {
                    ItemOp::Wire(compact_site_op(&op))
                } else {
                    ItemOp::Canonical(op)
                }
            })
            .collect();
        let msg = if sh.send_refs {
            WireMsg::SyncOpsV2 {
                ops: items
                    .into_iter()
                    .map(|i| match i {
                        ItemOp::Wire(w) => w,
                        ItemOp::Canonical(op) => WireOp::Full { op },
                    })
                    .collect(),
            }
        } else {
            WireMsg::SyncOps {
                ops: items
                    .into_iter()
                    .map(|i| match i {
                        ItemOp::Canonical(op) => op,
                        ItemOp::Wire(w) => w.op().clone(),
                    })
                    .collect(),
            }
        };
        sh.send(lane, flow, &msg, self.engine.now()).await
    }

    async fn apply_loop(
        self,
        sh: Arc<SessionShared>,
        mut rx: mpsc::Receiver<WireMsg>,
    ) -> CloseReason {
        while let Some(msg) = rx.recv().await {
            let progressed = self.on_frame(&sh, msg).await;
            if progressed {
                sh.ack_dirty.notify_one();
            }
            self.engine.bump();
        }
        CloseReason::PeerClosed
    }

    /// Stores received pages, foreground replies first.
    async fn page_loop(self, sh: Arc<SessionShared>) -> CloseReason {
        loop {
            let notified = sh.pages_ready.notified();
            let next = {
                let mut inbox = sh.pages_in.lock().expect("pages");
                let next = inbox
                    .urgent
                    .pop_front()
                    .or_else(|| inbox.normal.pop_front());
                if let Some((_, len)) = &next {
                    inbox.bytes -= len;
                }
                next
            };
            let Some((msg, _)) = next else {
                notified.await;
                continue;
            };
            if let WireMsg::BlockReply {
                request_id,
                done: true,
                ..
            } = &msg
            {
                sh.fg_requests
                    .lock()
                    .expect("fg requests")
                    .remove(request_id);
            }
            if self.on_frame(&sh, msg).await {
                sh.ack_dirty.notify_one();
            }
            self.engine.bump();
        }
    }

    async fn on_frame(&self, sh: &Arc<SessionShared>, msg: WireMsg) -> bool {
        let mut progressed = false;
        match msg {
            WireMsg::SyncOps { ops } => {
                for op in ops {
                    progressed |= self.incoming_full(sh, op).await;
                }
            }
            WireMsg::SyncOpsV2 { ops } => {
                for wire in ops {
                    progressed |= match wire {
                        WireOp::Full { op } => self.incoming_full(sh, op).await,
                        WireOp::Refs { op, files } => self.incoming_refs(sh, op, files).await,
                    };
                }
            }
            WireMsg::BlockReply {
                request_id,
                vault_id,
                blocks,
                failed,
                done,
            } => {
                progressed = self
                    .incoming_blocks(sh, Some(request_id), vault_id, blocks, failed, done)
                    .await;
            }
            WireMsg::BlockBatch { vault_id, blocks } => {
                progressed = self
                    .incoming_blocks(sh, None, vault_id, blocks, vec![], false)
                    .await;
            }
            WireMsg::ManifestResponse {
                request_id,
                vault_id,
                segments,
                failed,
                done,
            } => {
                progressed = self
                    .incoming_manifests(sh, request_id, vault_id, segments, failed, done)
                    .await;
            }
            WireMsg::Lineage {
                vault_id,
                site_key,
                entries,
            } => {
                if sh.granted.contains(&vault_id)
                    && let Err(err) = self
                        .store
                        .apply_lineage_entries(vault_id, site_key, entries)
                        .await
                {
                    eprintln!(
                        "[sq:p2p] lineage from {} rejected: {err:#}",
                        sh.node_id
                    );
                }
            }
            _ => {}
        }
        progressed
    }

    /// Applies a canonical op. Returns whether the local cursor may have moved.
    fn incoming_full<'a>(&'a self, sh: &'a Arc<SessionShared>, op: SyncOp) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            if !sh.granted.contains(&op.vault_id) {
                eprintln!(
                    "[sq:p2p] rejected op for unshared vault {} from {}",
                    op.vault_id, sh.node_id
                );
                return false;
            }
            // A canonical op ends any wait for its manifests or its `OpRequest`.
            let id = JobId::of(&op);
            self.engine.refs.lock().expect("refs").remove(&id);
            self.engine.op_asks.lock().expect("op asks").remove(&id);
            let bundle_site = (op.kind == OP_SITE_BUNDLE).then(|| op.item_key.clone());
            match self.store.apply_peer_op(&sh.node_id, op.clone()).await {
                Ok(ApplyResult::Applied) => {
                    if let Some(site) = bundle_site {
                        self.ask_lineage(sh, &op.vault_id, &site).await;
                    }
                    true
                }
                Ok(ApplyResult::Duplicate) => false,
                Ok(ApplyResult::NeedsBlocks(missing)) => {
                    self.register_job(sh, &op, missing).await;
                    // The persisted job counts toward the cursor.
                    true
                }
                Err(err) => {
                    eprintln!("[sq:p2p] apply_remote_op error: {err:#}");
                    false
                }
            }
        })
    }

    async fn register_job(&self, sh: &SessionShared, op: &SyncOp, missing: Vec<String>) {
        let id = JobId::of(op);
        let now = self.engine.now();
        let anchor = self
            .store
            .transfer_job_anchor(op.vault_id.clone(), op.origin_node.clone(), op.origin_seq)
            .await
            .ok()
            .flatten();
        if let Some((node, seq)) = anchor {
            // A `newest` is fetched once its target is done, unless storage hands the target
            // over to it now: it needs no more bytes, or the target cannot be served (one of
            // its pages ran out of attempts).
            let target = JobId {
                vault_id: op.vault_id.clone(),
                origin_node: node,
                origin_seq: seq,
            };
            let unservable = self
                .transfers
                .lock()
                .expect("transfers")
                .stalled_jobs(&op.vault_id)
                .contains(&target);
            if !self.promote_newest(&target, unservable).await {
                // A new announcement is still news: pages that ran out of attempts get
                // another chance.
                self.transfers
                    .lock()
                    .expect("transfers")
                    .on_state_change(&op.vault_id, now);
            }
            self.engine.kick.notify_waiters();
            return;
        }
        let add = {
            let mut t = self.transfers.lock().expect("transfers");
            t.on_state_change(&op.vault_id, now);
            t.add_job(id.clone(), skeleton(op), missing, &sh.key, now)
        };
        self.handle_add(&id, add);
        self.engine.kick.notify_waiters();
    }

    /// Acts on [`Transfers::add_job`]. Adding never replaces another job (only storage knows
    /// lineage, see [`Self::promote_newest`]), so there is nothing to retire here.
    fn handle_add(&self, id: &JobId, add: AddJob) {
        self.send_cancels(add.cancels);
        let kept = {
            let mut t = self.transfers.lock().expect("transfers");
            let sites = self.store.local_sites();
            t.pending(id)
                .and_then(PendingOp::site_key)
                .is_some_and(|site| sites.contains(site))
                .then(|| t.cancel_job(id))
        };
        if let Some(cancels) = kept {
            // The site was set to stay on this device after storage asked for these pages.
            self.send_cancels(cancels);
            return;
        }
        if add.state == crate::transfer::JobState::Ready {
            self.enqueue_completion(id.clone());
        }
    }

    /// Storage-directed promotion: `target`'s proven `newest` becomes the target when it
    /// needs no more bytes, or, with `unservable`, whenever one exists. The old target is
    /// stored as a stub; the new one is scheduled before the old one leaves the scheduler,
    /// so pages both need stay in flight. Returns whether it switched.
    async fn promote_newest(&self, target: &JobId, unservable: bool) -> bool {
        match self
            .store
            .switch_target_to_newest(
                target.vault_id.clone(),
                target.origin_node.clone(),
                target.origin_seq,
                unservable,
            )
            .await
        {
            Ok(true) => {}
            Ok(false) => return false,
            Err(err) => {
                eprintln!("[sq:p2p] promoting a newer revision failed: {err:#}");
                return false;
            }
        }
        self.resume_jobs(None, false).await;
        let cancels = self
            .transfers
            .lock()
            .expect("transfers")
            .supersede_job(target);
        self.send_cancels(cancels);
        self.engine
            .progress_marked
            .lock()
            .expect("progress")
            .remove(target);
        self.engine.kick.notify_waiters();
        self.engine.bump();
        true
    }

    /// Offers every stalled target to [`Self::promote_newest`] once per stall: a target whose
    /// pages ran out of attempts must not strand a newer revision that can be served.
    async fn promote_stalled(&self) {
        let stalled: Vec<JobId> = {
            let t = self.transfers.lock().expect("transfers");
            t.vaults().iter().flat_map(|v| t.stalled_jobs(v)).collect()
        };
        let fresh: Vec<JobId> = {
            let mut tried = self.engine.stall_tried.lock().expect("stall tried");
            tried.retain(|id| stalled.contains(id));
            stalled
                .into_iter()
                .filter(|id| tried.insert(id.clone()))
                .collect()
        };
        for id in fresh {
            self.promote_newest(&id, true).await;
        }
    }

    /// Writes the durable progress of jobs whose verified pages moved, at most every
    /// [`JOB_PROGRESS_MARK_MS`] per job: the stored counters stay current and the pin's TTL is
    /// extended while a long transfer is still making progress.
    async fn mark_job_progress(&self, now: u64) {
        let due: Vec<(JobId, u64)> = {
            let t = self.transfers.lock().expect("transfers");
            let mut marked = self.engine.progress_marked.lock().expect("progress");
            let live: HashSet<JobId> = t.vaults().iter().flat_map(|v| t.job_ids(v)).collect();
            marked.retain(|id, _| live.contains(id));
            live.into_iter()
                .filter_map(|id| {
                    let verified = t.job_progress(&id)?.blocks_verified;
                    let (at, last) = marked.get(&id).copied().unwrap_or((0, 0));
                    (verified > last && now.saturating_sub(at) >= JOB_PROGRESS_MARK_MS)
                        .then_some((id, verified))
                })
                .collect()
        };
        for (id, verified) in due {
            let result = self
                .store
                .mark_transfer_job_progress(
                    id.vault_id.clone(),
                    id.origin_node.clone(),
                    id.origin_seq,
                )
                .await;
            if let Err(err) = result {
                eprintln!("[sq:p2p] recording transfer progress failed: {err:#}");
            }
            self.engine
                .progress_marked
                .lock()
                .expect("progress")
                .insert(id, (now.max(1), verified));
        }
    }

    /// Brings the scheduler back in line with `transfer_jobs` after storage removed or
    /// promoted jobs behind it (a vault deleted, a peer forgotten): jobs storage no longer has
    /// are cancelled, targets it promoted are scheduled.
    pub async fn reconcile_transfers(&self) {
        let stored: HashSet<JobId> = match self.store.list_active_transfer_jobs(None).await {
            Ok(jobs) => jobs
                .iter()
                .filter(|j| j.role == JobRole::Target)
                .map(job_id_of)
                .collect(),
            Err(err) => {
                eprintln!("[sq:p2p] listing transfer jobs failed: {err:#}");
                return;
            }
        };
        let cancels: Vec<(PeerKey, u64)> = {
            let completing = self.engine.completing.lock().expect("completing").clone();
            let mut t = self.transfers.lock().expect("transfers");
            let gone: Vec<JobId> = t
                .vaults()
                .iter()
                .flat_map(|v| t.job_ids(v))
                .filter(|id| !stored.contains(id) && !completing.contains(id))
                .collect();
            gone.iter().flat_map(|id| t.cancel_job(id)).collect()
        };
        self.send_cancels(cancels);
        let vaults: HashSet<String> = self.store.keyring().vault_ids().into_iter().collect();
        self.engine
            .refs
            .lock()
            .expect("refs")
            .retain(|id, _| vaults.contains(&id.vault_id));
        self.engine
            .op_asks
            .lock()
            .expect("op asks")
            .retain(|id, _| vaults.contains(&id.vault_id));
        self.resume_jobs(None, false).await;
    }

    /// Storage dropped the transfers of sites that now stay on this device: stop fetching their
    /// pages and remove the ones that arrived in the meantime.
    async fn on_local_sites_changed(&self) {
        self.reconcile_transfers().await;
        // Pages accepted before this point and written after the sweep below see the new count.
        self.engine
            .local_sites_changes
            .fetch_add(1, Ordering::SeqCst);
        for vault in self.store.keyring().vault_ids() {
            self.sweep_pages(vault).await;
        }
    }

    async fn sweep_pages(&self, vault_id: String) {
        if let Err(err) = self.store.collect_garbage_blocks_now(vault_id).await {
            eprintln!("[sq:p2p] removing unused pages failed: {err:#}");
        }
    }

    /// A vault was deleted: its transfers, manifest fetches and foreground lease end now.
    pub async fn on_vault_deleted(&self, vault_id: &str) {
        let cancels = self
            .transfers
            .lock()
            .expect("transfers")
            .cancel_vault(vault_id);
        self.send_cancels(cancels);
        let refs: Vec<JobId> = self
            .engine
            .refs
            .lock()
            .expect("refs")
            .keys()
            .filter(|id| id.vault_id == vault_id)
            .cloned()
            .collect();
        for id in refs {
            self.abandon_ref(&id);
        }
        self.engine
            .foreground
            .lock()
            .expect("foreground")
            .remove(vault_id);
        self.transfers
            .lock()
            .expect("transfers")
            .set_foreground(&Self::api_holder(vault_id), None);
        self.reconcile_transfers().await;
    }

    fn enqueue_completion(&self, id: JobId) {
        if self
            .engine
            .completing
            .lock()
            .expect("completing")
            .insert(id.clone())
        {
            let _ = self.engine.completions.send(id);
        }
    }

    fn send_cancels(&self, cancels: Vec<(PeerKey, u64)>) {
        let now = self.engine.now();
        for (key, request_id) in cancels {
            if let Some(link) = self.engine.link(&key)
                && link.caps.blocks2
            {
                link.control(&WireMsg::BlockCancel { request_id }, now);
            }
        }
    }

    /// Asks the op's announcer first (later attempts rotate over every `refs1` peer sharing its
    /// vault) for the canonical op. Each ask has a deadline (see [`Self::retry_op_requests`]);
    /// after [`OP_REQUEST_MAX_ATTEMPTS`] the referenced op is dropped, so a lost or refused
    /// `OpRequest` never wedges it. A reconnect replays it: it was never received.
    fn request_op(&self, job: &JobId) {
        let now = self.engine.now();
        let attempt = {
            let mut asks = self.engine.op_asks.lock().expect("op asks");
            let ask = asks.entry(job.clone()).or_insert(OpAsk {
                attempts: 0,
                due_ms: 0,
            });
            if ask.attempts >= OP_REQUEST_MAX_ATTEMPTS {
                asks.remove(job);
                None
            } else {
                ask.attempts += 1;
                ask.due_ms = now + OP_REQUEST_DEADLINE_MS;
                Some(ask.attempts)
            }
        };
        let Some(attempt) = attempt else {
            eprintln!(
                "[sq:p2p] no peer returned a referenced op of {}; dropping it until it is announced again",
                job.vault_id
            );
            self.abandon_ref(job);
            return;
        };
        let from = self
            .engine
            .refs
            .lock()
            .expect("refs")
            .get(job)
            .map(|p| p.from.clone());
        let announcer = from
            .and_then(|k| self.engine.link(&k))
            .filter(|l| l.caps.refs1);
        let link = match announcer {
            Some(link) if attempt == 1 => Some(link),
            _ => {
                let mut links: Vec<Arc<SessionShared>> = self
                    .engine
                    .links_for(&job.vault_id)
                    .into_iter()
                    .filter(|l| l.caps.refs1)
                    .collect();
                links.sort_by_key(|l| l.key.clone());
                (!links.is_empty()).then(|| links[(attempt as usize - 1) % links.len()].clone())
            }
        };
        if let Some(link) = link {
            link.control(
                &WireMsg::OpRequest {
                    vault_id: job.vault_id.clone(),
                    origin_node: job.origin_node.clone(),
                    origin_seq: job.origin_seq,
                },
                now,
            );
        }
    }

    /// Asks again for referenced ops whose `OpRequest` went unanswered.
    fn retry_op_requests(&self, now: u64) {
        let due: Vec<JobId> = self
            .engine
            .op_asks
            .lock()
            .expect("op asks")
            .iter()
            .filter(|(_, ask)| ask.due_ms <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in due {
            if self.engine.refs.lock().expect("refs").contains_key(&id) {
                self.request_op(&id);
            } else {
                self.engine.op_asks.lock().expect("op asks").remove(&id);
            }
        }
    }

    /// Stops waiting for a referenced op: its manifests and its `OpRequest`.
    fn abandon_ref(&self, job: &JobId) {
        self.engine.refs.lock().expect("refs").remove(job);
        self.engine.op_asks.lock().expect("op asks").remove(job);
        let _ = self
            .manifests
            .lock()
            .expect("manifests")
            .cancel_waiter(job);
        self.engine.bump();
    }

    /// Records only the lineage of a referenced op.
    async fn incoming_refs_stub(&self, sh: &Arc<SessionShared>, op: &SyncOp) -> bool {
        match crate::sync::stub_of(op) {
            Ok(stub) => matches!(
                self.store.apply_peer_op(&sh.node_id, stub).await,
                Ok(ApplyResult::Applied)
            ),
            Err(err) => {
                eprintln!("[sq:p2p] invalid bundle reference op: {err:#}");
                false
            }
        }
    }

    async fn incoming_refs(
        &self,
        sh: &Arc<SessionShared>,
        op: SyncOp,
        files: Vec<crate::bundles::OpfsRef>,
    ) -> bool {
        if !sh.granted.contains(&op.vault_id) {
            eprintln!(
                "[sq:p2p] rejected op for unshared vault {} from {}",
                op.vault_id, sh.node_id
            );
            return false;
        }
        let id = JobId::of(&op);
        match self.store.bundle_op_is_dead(&op).await {
            // Known or superseded: only its lineage matters, so no manifest is fetched.
            Ok(true) => return self.incoming_refs_stub(sh, &op).await,
            Ok(false) => {}
            Err(err) => {
                eprintln!("[sq:p2p] invalid bundle reference op: {err:#}");
                return false;
            }
        }
        let mut roots: Vec<String> = files.iter().map(|f| f.root_hash.clone()).collect();
        roots.sort();
        roots.dedup();
        let (found, unknown) = match self
            .store
            .resolve_manifests(op.vault_id.clone(), roots)
            .await
        {
            Ok(r) => r,
            Err(err) => {
                eprintln!("[sq:p2p] resolve_manifests failed: {err:#}");
                return false;
            }
        };
        if unknown.is_empty() {
            return match reconstruct_site_op(&op, &files, &found) {
                Ok(canonical) => self.incoming_full(sh, canonical).await,
                Err(err) => {
                    eprintln!("[sq:p2p] cannot rebuild a referenced op: {err:#}");
                    self.engine.refs.lock().expect("refs").insert(
                        id.clone(),
                        PendingRef {
                            pending: PendingOp { op, files },
                            from: sh.key.clone(),
                        },
                    );
                    self.request_op(&id);
                    false
                }
            };
        }
        let sizes: HashMap<&str, u64> = files
            .iter()
            .map(|f| (f.root_hash.as_str(), f.size))
            .collect();
        let mut malformed = false;
        {
            let mut m = self.manifests.lock().expect("manifests");
            for root in &unknown {
                let size = sizes.get(root.as_str()).copied().unwrap_or(0);
                if m.want(&op.vault_id, root, size, id.clone(), &sh.key)
                    .is_err()
                {
                    malformed = true;
                }
            }
            if malformed {
                // Nothing to cancel on the wire: manifest requests simply expire.
                let _ = m.cancel_waiter(&id);
            }
        }
        self.engine.refs.lock().expect("refs").insert(
            id.clone(),
            PendingRef {
                pending: PendingOp { op, files },
                from: sh.key.clone(),
            },
        );
        if malformed {
            self.request_op(&id);
        }
        self.transfers
            .lock()
            .expect("transfers")
            .counters_mut(&id.vault_id)
            .manifests_requested += unknown.len() as u64;
        self.engine.kick.notify_waiters();
        false
    }

    async fn incoming_manifests(
        &self,
        sh: &Arc<SessionShared>,
        request_id: u64,
        vault_id: String,
        segments: Vec<ManifestSegment>,
        failed: Vec<ManifestFailure>,
        done: bool,
    ) -> bool {
        if !sh.granted.contains(&vault_id) {
            return false;
        }
        let now = self.engine.now();
        let outcomes = {
            let mut m = self.manifests.lock().expect("manifests");
            let mut out = Vec::new();
            for segment in segments {
                out.push(m.on_segment(&sh.key, request_id, &vault_id, segment, now));
            }
            for failure in &failed {
                out.push(m.on_failure(&sh.key, request_id, &vault_id, failure, now));
            }
            if done {
                out.extend(m.on_request_done(&sh.key, request_id, now));
            }
            out
        };
        if done {
            sh.manifest_inflight
                .lock()
                .expect("manifest inflight")
                .remove(&request_id);
        }
        let mut progressed = false;
        for outcome in outcomes {
            match outcome {
                ManifestOutcome::Complete { manifest, waiters } => {
                    self.transfers
                        .lock()
                        .expect("transfers")
                        .counters_mut(&vault_id)
                        .manifests_resolved += 1;
                    let sites: HashSet<String> = {
                        let refs = self.engine.refs.lock().expect("refs");
                        waiters
                            .iter()
                            .filter_map(|job| refs.get(job)?.pending.site_key().map(str::to_owned))
                            .collect()
                    };
                    let site = match sites.len() {
                        1 => sites.into_iter().next(),
                        _ => None,
                    };
                    match self
                        .store
                        .stage_manifest(vault_id.clone(), site, manifest)
                        .await
                    {
                        Ok(()) => {
                            for job in waiters {
                                progressed |= self.finish_ref(sh, &job).await;
                            }
                        }
                        Err(err) => {
                            // A local storage error: the verified manifest cannot be used, so
                            // each waiter asks for its canonical op instead of waiting forever.
                            eprintln!("[sq:p2p] stage_manifest failed: {err:#}");
                            for job in waiters {
                                self.request_op(&job);
                            }
                        }
                    }
                }
                ManifestOutcome::Fallback { waiters, .. } => {
                    self.transfers
                        .lock()
                        .expect("transfers")
                        .counters_mut(&vault_id)
                        .manifests_failed += 1;
                    for job in waiters {
                        self.request_op(&job);
                    }
                }
                _ => {}
            }
        }
        self.engine.kick.notify_waiters();
        progressed
    }

    /// Rebuilds and applies a refs op once every manifest it references is known.
    async fn finish_ref(&self, sh: &Arc<SessionShared>, job: &JobId) -> bool {
        let Some(pending) = self.engine.refs.lock().expect("refs").get(job).cloned() else {
            return false;
        };
        if pending
            .pending
            .site_key()
            .is_some_and(|site| self.store.local_sites().contains(site))
        {
            // The site was set to stay on this device while its files were on their way.
            self.abandon_ref(job);
            return self.incoming_refs_stub(sh, &pending.pending.op).await;
        }
        let mut roots: Vec<String> = pending
            .pending
            .files
            .iter()
            .map(|f| f.root_hash.clone())
            .collect();
        roots.sort();
        roots.dedup();
        let (found, unknown) = match self
            .store
            .resolve_manifests(job.vault_id.clone(), roots)
            .await
        {
            Ok(r) => r,
            Err(err) => {
                eprintln!("[sq:p2p] resolve_manifests failed: {err:#}");
                self.request_op(job);
                return false;
            }
        };
        if !unknown.is_empty() {
            // Another manifest this op references is still being fetched.
            return false;
        }
        match pending.pending.canonical(&found) {
            Ok(op) => self.incoming_full(sh, op).await,
            Err(err) => {
                eprintln!("[sq:p2p] referenced op does not match its manifests: {err:#}");
                self.request_op(job);
                false
            }
        }
    }

    async fn incoming_blocks(
        &self,
        sh: &Arc<SessionShared>,
        request_id: Option<u64>,
        vault_id: String,
        blocks: Vec<WireBlock>,
        failed: Vec<BlockFailure>,
        done: bool,
    ) -> bool {
        if !sh.granted.contains(&vault_id) {
            return false;
        }
        let now = self.engine.now();
        // Unsolicited pages are dropped without touching the disk.
        let (accepted, sites_changes) = {
            let mut t = self.transfers.lock().expect("transfers");
            let accepted: Vec<WireBlock> = blocks
                .into_iter()
                .filter(|b| t.accepts_block(&vault_id, &b.hash))
                .collect();
            t.counters_mut(&vault_id).pages_received += accepted.len() as u64;
            let changes = self.engine.local_sites_changes.load(Ordering::SeqCst);
            (accepted, changes)
        };
        let store_blocks = self.store.blocks().clone();
        let v = vault_id.clone();
        let results: Vec<(String, Result<usize, PutFail>)> =
            tokio::task::spawn_blocking(move || {
                accepted
                    .into_iter()
                    .map(|b| {
                        let result = match decode_block_gz(&b.data_b64) {
                            Err(_) => Err(PutFail::Corrupt),
                            // Replacing repairs a torn or corrupt local copy of the page.
                            Ok(raw) => match store_blocks.put_block_replacing(&v, &b.hash, &raw) {
                                Ok(()) => Ok(raw.len()),
                                Err(BlockWriteError::HashMismatch) => Err(PutFail::Corrupt),
                                Err(err) => Err(PutFail::Storage {
                                    full: err.is_storage_full(),
                                }),
                            },
                        };
                        (b.hash, result)
                    })
                    .collect()
            })
            .await
            .unwrap_or_default();
        if sites_changes != self.engine.local_sites_changes.load(Ordering::SeqCst) {
            // Some of these pages may belong to a site that was just set to stay here.
            self.sweep_pages(vault_id.clone()).await;
        }
        let mut ready = Vec::new();
        let mut blocked: Vec<(JobId, &'static str)> = Vec::new();
        {
            let mut t = self.transfers.lock().expect("transfers");
            // v1 replies carry no request id: find the request that asked for the page.
            let outstanding: HashMap<String, u64> = if request_id.is_none() {
                t.outstanding_requests()
                    .into_iter()
                    .filter(|r| r.peer == sh.key && r.vault_id == vault_id)
                    .flat_map(|r| r.hashes.into_iter().map(move |h| (h, r.request_id)))
                    .collect()
            } else {
                HashMap::new()
            };
            let rid_of = |hash: &str| request_id.or_else(|| outstanding.get(hash).copied());
            let mut write_failed: Vec<(String, bool)> = Vec::new();
            for (hash, result) in results {
                match result {
                    Ok(len) => {
                        t.counters_mut(&vault_id).bytes_received += len as u64;
                        ready.extend(t.on_block_stored(&vault_id, &hash, len, now));
                    }
                    Err(PutFail::Corrupt) => {
                        if let Some(rid) = rid_of(&hash) {
                            t.on_block_failed(&sh.key, rid, &hash, BlockError::Corrupt, now);
                        }
                    }
                    Err(PutFail::Storage { full }) => {
                        if let Some(rid) = rid_of(&hash) {
                            t.on_local_write_failed(&sh.key, rid, &hash, now);
                        }
                        write_failed.push((hash, full));
                    }
                }
            }
            if let Some(rid) = request_id {
                for f in &failed {
                    t.on_block_failed(&sh.key, rid, &f.hash, f.error, now);
                }
                if done {
                    t.on_request_done(&sh.key, rid, now);
                }
            }
            if !write_failed.is_empty() {
                for id in t.job_ids(&vault_id) {
                    let Some(missing) = t.job_missing(&id) else {
                        continue;
                    };
                    if let Some((_, full)) = write_failed.iter().find(|(h, _)| missing.contains(h))
                    {
                        blocked.push((
                            id,
                            if *full {
                                "storage_full"
                            } else {
                                "storage_error"
                            },
                        ));
                    }
                }
            }
        }
        for (id, reason) in blocked {
            let _ = self
                .store
                .mark_transfer_job_blocked(
                    id.vault_id,
                    id.origin_node,
                    id.origin_seq,
                    reason.into(),
                )
                .await;
        }
        ready.sort();
        ready.dedup();
        let progressed = !ready.is_empty();
        for id in ready {
            self.enqueue_completion(id);
        }
        self.engine.kick.notify_waiters();
        progressed
    }

    async fn complete_job(&self, id: &JobId) {
        let result = self
            .store
            .complete_transfer_job(id.vault_id.clone(), id.origin_node.clone(), id.origin_seq)
            .await;
        let now = self.engine.now();
        match result {
            Ok(JobCompletion::Applied) => {
                let site = {
                    let mut t = self.transfers.lock().expect("transfers");
                    let site = t.pending(id).and_then(|p| p.site_key().map(str::to_string));
                    t.finish_job(id);
                    site
                };
                let links = self.engine.links_for(&id.vault_id);
                for link in &links {
                    link.ack_dirty.notify_one();
                }
                if let (Some(site), Some(link)) = (site, links.iter().find(|l| l.caps.lineage1)) {
                    self.ask_lineage(link, &id.vault_id, &site).await;
                }
                // Completing a target promotes its newest descendant.
                self.resume_jobs(None, false).await;
            }
            Ok(JobCompletion::NeedsBlocks(still)) => {
                let known = self.transfers.lock().expect("transfers").job_state(id)
                    != crate::transfer::JobState::Unknown;
                if known {
                    let recheck = self
                        .transfers
                        .lock()
                        .expect("transfers")
                        .on_recheck(id, still, now);
                    self.send_cancels(recheck.cancels);
                    if recheck.state == crate::transfer::JobState::Ready {
                        let node = self.clone();
                        let id = id.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                            node.enqueue_completion(id);
                        });
                    }
                } else if let Ok(Some(op)) = self
                    .store
                    .transfer_job_op(id.vault_id.clone(), id.origin_node.clone(), id.origin_seq)
                    .await
                {
                    // Found complete on disk at resume, then a page failed verification.
                    for link in self.engine.links_for(&id.vault_id) {
                        let add = self.transfers.lock().expect("transfers").add_job(
                            id.clone(),
                            skeleton(&op),
                            still.clone(),
                            &link.key,
                            now,
                        );
                        self.handle_add(id, add);
                    }
                }
            }
            Ok(JobCompletion::Revoked | JobCompletion::Gone) => {
                let cancels = self.transfers.lock().expect("transfers").cancel_job(id);
                self.send_cancels(cancels);
            }
            Err(err) => {
                eprintln!("[sq:p2p] completing a transfer failed: {err:#}");
                self.transfers
                    .lock()
                    .expect("transfers")
                    .counters_mut(&id.vault_id)
                    .applies_failed += 1;
                let node = self.clone();
                let id = id.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    node.enqueue_completion(id);
                });
            }
        }
        self.engine.kick.notify_waiters();
        self.engine.bump();
    }

    /// Registers persisted `transfer_jobs` with the scheduler, with every connected peer
    /// sharing their vault (or only `only`) as a source, so a restart or reconnect resumes
    /// at once instead of waiting for the op to be announced again.
    async fn resume_jobs(&self, only: Option<&Arc<SessionShared>>, replan: bool) {
        if replan && let Err(err) = self.store.replan_expired_jobs(None).await {
            eprintln!("[sq:p2p] replanning transfer jobs failed: {err:#}");
        }
        let jobs = match self.store.list_active_transfer_jobs(None).await {
            Ok(jobs) => jobs,
            Err(err) => {
                eprintln!("[sq:p2p] listing transfer jobs failed: {err:#}");
                return;
            }
        };
        let links: Vec<Arc<SessionShared>> = match only {
            Some(link) => vec![link.clone()],
            None => self.engine.all_links(),
        };
        let now = self.engine.now();
        for job in jobs.into_iter().filter(|j| j.role == JobRole::Target) {
            let sources: Vec<&Arc<SessionShared>> = links
                .iter()
                .filter(|l| l.granted.contains(&job.vault_id))
                .collect();
            if sources.is_empty() {
                continue;
            }
            let id = job_id_of(&job);
            let known = self.transfers.lock().expect("transfers").job_state(&id)
                != crate::transfer::JobState::Unknown;
            let missing = if known {
                vec![]
            } else {
                let blocks = self.store.blocks().clone();
                let vault = job.vault_id.clone();
                let hashes = job.blocks.clone();
                tokio::task::spawn_blocking(move || blocks.missing_blocks(&vault, &hashes))
                    .await
                    .unwrap_or_default()
            };
            if !known && missing.is_empty() {
                self.enqueue_completion(id);
                continue;
            }
            for source in sources {
                let add = {
                    let mut t = self.transfers.lock().expect("transfers");
                    t.on_state_change(&job.vault_id, now);
                    t.add_job(
                        id.clone(),
                        skeleton_of_job(&job),
                        missing.clone(),
                        &source.key,
                        now,
                    )
                };
                self.handle_add(&id, add);
            }
        }
        self.engine.kick.notify_waiters();
        self.engine.bump();
    }

    async fn ask_lineage(&self, sh: &SessionShared, vault: &str, site: &str) {
        if !sh.caps.lineage1 {
            return;
        }
        let now = self.engine.now();
        {
            let mut asked = self.engine.lineage_asked.lock().expect("lineage");
            let key = (vault.to_string(), site.to_string());
            if asked
                .get(&key)
                .is_some_and(|at| now.saturating_sub(*at) < 2_000)
            {
                return;
            }
            asked.insert(key, now);
        }
        let Ok(mut stamps) = self
            .store
            .missing_lineage_stamps(vault.to_string(), site.to_string())
            .await
        else {
            return;
        };
        if stamps.is_empty() {
            return;
        }
        stamps.truncate(256);
        sh.control(
            &WireMsg::WantLineage {
                vault_id: vault.to_string(),
                site_key: site.to_string(),
                stamps,
            },
            now,
        );
    }

    async fn pump_loop(self, sh: Arc<SessionShared>) -> CloseReason {
        self.on_session_start(&sh).await;
        let mut last_ping = Instant::now();
        loop {
            let notified = self.engine.kick.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if sh.is_closed() {
                return CloseReason::PeerClosed;
            }
            self.pump_requests(&sh);
            let now = self.engine.now();
            if sh.is_silent(now) {
                return CloseReason::ReadError;
            }
            if last_ping.elapsed() >= PING_INTERVAL {
                last_ping = Instant::now();
                sh.control(&WireMsg::Ping, now);
            }
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep(PUMP_TICK) => {}
            }
        }
    }

    async fn on_session_start(&self, sh: &Arc<SessionShared>) {
        let now = self.engine.now();
        let targets = {
            let mut t = self.transfers.lock().expect("transfers");
            for vault in &sh.vaults {
                t.on_state_change(vault, now);
            }
            t.foreground_targets()
        };
        if sh.caps.prio1 {
            for target in targets
                .into_iter()
                .filter(|t| sh.granted.contains(&t.vault_id))
            {
                sh.control(
                    &WireMsg::Priority {
                        vault_id: target.vault_id,
                        site_key: Some(target.site_key),
                    },
                    now,
                );
            }
        }
        self.resume_jobs(Some(sh), true).await;
    }

    /// Fills this peer's request window from the node-level scheduler.
    fn pump_requests(&self, sh: &SessionShared) {
        let now = self.engine.now();
        loop {
            let plan = {
                let mut t = self.transfers.lock().expect("transfers");
                let mine: HashSet<u64> = t
                    .outstanding_requests()
                    .into_iter()
                    .filter(|r| r.peer == sh.key)
                    .map(|r| r.request_id)
                    .collect();
                let idle = mine.is_empty();
                // A foreground request that ended without a final reply (expired, cancelled)
                // stops jumping the page queue.
                sh.fg_requests
                    .lock()
                    .expect("fg requests")
                    .retain(|id| mine.contains(id));
                let foreground = t
                    .foreground_targets()
                    .iter()
                    .filter(|f| sh.granted.contains(&f.vault_id))
                    .any(|f| {
                        t.site_progress(&f.vault_id, &f.site_key)
                            .is_some_and(|p| p.blocks_needed > p.blocks_verified)
                    });
                if idle || foreground || t.window_left(&sh.key) >= MIN_REQUEST_BYTES {
                    t.next_request(&sh.key, REQUEST_WINDOW_BYTES, now)
                } else {
                    None
                }
            };
            let Some(plan) = plan else { break };
            // Only a numbered reply can be matched to its request.
            if plan.priority > 0 && sh.caps.blocks2 {
                sh.fg_requests
                    .lock()
                    .expect("fg requests")
                    .insert(plan.request_id);
            }
            let msg = if sh.caps.blocks2 {
                WireMsg::BlockRequest {
                    request_id: plan.request_id,
                    vault_id: plan.vault_id,
                    hashes: plan.hashes,
                    max_bytes: plan.max_bytes,
                    deadline_ms: plan.timeout_ms,
                    priority: plan.priority,
                }
            } else {
                WireMsg::WantBlocks {
                    vault_id: plan.vault_id,
                    hashes: plan.hashes,
                }
            };
            if !sh.control(&msg, now) {
                return;
            }
        }
        if sh.caps.refs1 {
            loop {
                {
                    let mut inflight = sh.manifest_inflight.lock().expect("manifest inflight");
                    inflight.retain(|_, deadline| *deadline > now);
                    if inflight.len() >= MANIFEST_INFLIGHT_MAX {
                        break;
                    }
                }
                let plan = self
                    .manifests
                    .lock()
                    .expect("manifests")
                    .next_request(&sh.key, now);
                let Some(plan) = plan else { break };
                sh.manifest_inflight
                    .lock()
                    .expect("manifest inflight")
                    .insert(plan.request_id, plan.deadline_ms);
                if !sh.control(
                    &WireMsg::ManifestRequest {
                        request_id: plan.request_id,
                        vault_id: plan.vault_id,
                        wants: plan.wants,
                    },
                    now,
                ) {
                    return;
                }
            }
        }
    }

    async fn ack_loop(self, sh: Arc<SessionShared>) -> CloseReason {
        loop {
            sh.ack_dirty.notified().await;
            let cursors = self.store.my_cursors(sh.vaults.clone()).await;
            let applied = self.store.applied_cursors(sh.vaults.clone()).await;
            match cursors.and_then(|c| Ok((c, applied?))) {
                Ok((cursors, applied_cursors)) => {
                    let ack = WireMsg::Ack {
                        cursors,
                        applied_cursors,
                    };
                    if !sh.control(&ack, self.engine.now()) {
                        return CloseReason::ControlOverflow;
                    }
                    let mut t = self.transfers.lock().expect("transfers");
                    for vault in &sh.vaults {
                        t.counters_mut(vault).acks_sent += 1;
                    }
                }
                Err(err) => eprintln!("[sq:p2p] reading cursors failed: {err:#}"),
            }
            // At most one Ack per interval; marks in between coalesce into the next.
            tokio::time::sleep(ACK_INTERVAL).await;
        }
    }
}

impl P2pNode {
    fn services(&self) -> Option<Arc<dyn P2pHandler>> {
        self.handler.lock().expect("peer handler").clone()
    }

    fn takeover_handler(&self, sh: &SessionShared, id: &str) -> Option<Arc<dyn P2pHandler>> {
        let handler = self.services()?;
        let vault = handler.takeover_vault(id)?;
        (!sh.is_closed() && sh.granted.contains(&vault)).then_some(handler)
    }

    async fn accept_viewers(
        self,
        sh: Arc<SessionShared>,
        connection: Connection,
        mut grants: SessionGrants,
    ) -> CloseReason {
        let mut viewers = JoinSet::new();
        loop {
            let Ok((mut send, mut recv)) = connection.accept_bi().await else {
                return CloseReason::PeerClosed;
            };
            while viewers.try_join_next().is_some() {}
            if viewers.len() >= SESSION_HANDLERS_MAX {
                continue;
            }
            if !grants.current(&self.store, &sh.node_id).await {
                return CloseReason::GrantsChanged;
            }
            let node = self.clone();
            let sh = sh.clone();
            viewers.spawn(async move {
                let header = timeout(
                    Duration::from_secs(5),
                    read_view_frame(&mut recv, VIEW_HEADER_LIMIT),
                )
                .await;
                if let Ok(Ok(header)) = header
                    && let Ok(StreamHeader::TakeoverView { takeover_id }) =
                        serde_json::from_str(&header)
                    && let Some(handler) = node.takeover_handler(&sh, &takeover_id)
                {
                    handler.view_takeover(takeover_id, (send, recv)).await;
                } else {
                    let _ = write_view_frame(
                        &mut send,
                        r#"{"type":"close","code":4404,"reason":"This sign-in has ended"}"#,
                    )
                    .await;
                    let _ = send.finish();
                }
            });
        }
    }

    pub async fn open_takeover_stream(
        &self,
        peer_node_id: &str,
        takeover_id: &str,
    ) -> Result<ViewStream> {
        let notice = self
            .remote_takeover(takeover_id)
            .filter(|t| t.node_id == peer_node_id)
            .context("Unknown remote sign-in")?;
        let conn = {
            let active = self.active.lock().await;
            let session = active
                .get(peer_node_id)
                .filter(|s| !s.shared.is_closed() && s.shared_vaults.contains(&notice.vault_id))
                .context("Sign-in device unavailable")?;
            session.conn.clone()
        };
        let (mut send, recv) = conn.open_bi().await?;
        let header = StreamHeader::TakeoverView {
            takeover_id: takeover_id.to_owned(),
        };
        write_view_frame(&mut send, &serde_json::to_string(&header)?).await?;
        Ok((send, recv))
    }

    pub async fn finish_remote_takeover(
        &self,
        peer_node_id: &str,
        takeover_id: &str,
        token: &str,
    ) -> Result<FinishReply> {
        let Some(notice) = self
            .remote_takeover(takeover_id)
            .filter(|t| t.node_id == peer_node_id)
        else {
            return Ok((404, None, Some("This sign-in has ended".into())));
        };
        let request_id = Uuid::new_v4().to_string();
        let reply = self
            .request(
                peer_node_id,
                &notice.vault_id,
                WireMsg::TakeoverFinish {
                    request_id: request_id.clone(),
                    takeover_id: takeover_id.to_owned(),
                    token: token.to_owned(),
                },
                request_id,
                Duration::from_secs(60),
            )
            .await?;
        let WireMsg::TakeoverFinishResult {
            status,
            result,
            error,
            ..
        } = reply
        else {
            bail!("Unexpected sign-in reply");
        };
        if (200..300).contains(&status) || status == 404 {
            self.end_remote_takeover(
                peer_node_id,
                &notice.vault_id,
                takeover_id,
                &notice.site_key,
                "finished",
            );
        }
        Ok((status, result, error))
    }

    fn register_remote_takeover(&self, mut notice: TakeoverNotice) {
        let now = crate::sync::now_ms() as u64;
        notice.expires_at = notice.expires_at.min(now.saturating_add(MAX_REMOTE_TAKEOVER_TTL_MS));
        if !notice.active()
            || Uuid::parse_str(&notice.takeover_id).is_err()
            || !crate::sync::valid_http_url(&notice.url)
            || crate::sync::site_key(&notice.url).as_deref() != Some(notice.site_key.as_str())
            || self
                .services()
                .is_some_and(|h| h.takeover_vault(&notice.takeover_id).is_some())
            || !notice.token.starts_with("sq_takeover_")
            || !notice
                .token
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return;
        }
        let mut pending = self.remote_takeovers.lock().expect("remote takeovers");
        pending.retain(|_, t| t.active());
        let from_peer = pending
            .values()
            .filter(|t| t.node_id == notice.node_id)
            .count();
        if from_peer >= MAX_REMOTE_TAKEOVERS_PER_PEER {
            return;
        }
        if let std::collections::hash_map::Entry::Vacant(entry) =
            pending.entry(notice.takeover_id.clone())
        {
            let notice = entry.insert(notice);
            if let Some(handler) = self.services() {
                handler.takeover_requested(notice);
            }
        }
    }

    pub fn remote_takeovers(&self) -> Vec<TakeoverNotice> {
        self.remote_takeovers
            .lock()
            .expect("remote takeovers")
            .values()
            .filter(|t| t.active())
            .cloned()
            .collect()
    }

    pub fn remote_takeover(&self, id: &str) -> Option<TakeoverNotice> {
        self.remote_takeovers
            .lock()
            .expect("remote takeovers")
            .get(id)
            .filter(|t| t.active())
            .cloned()
    }

    /// Disconnects preserve site hints, but withdrawing a share invalidates both the
    /// advertisement and any outstanding viewer credentials for that identity.
    fn retain_peer_state(&self, shared: impl Fn(&str, &str) -> bool) {
        self.peer_sites
            .lock()
            .expect("peer sites")
            .retain(|peer, sites| {
                sites.retain(|vault, _| shared(peer, vault));
                !sites.is_empty()
            });
        self.remote_takeovers
            .lock()
            .expect("remote takeovers")
            .retain(|_, t| {
                if shared(&t.node_id, &t.vault_id) {
                    return true;
                }
                if let Some(handler) = self.services() {
                    handler.takeover_ended(&t.vault_id, &t.takeover_id, &t.site_key, "unshared");
                }
                false
            });
    }

    fn expire_remote_takeovers(&self) {
        self.remote_takeovers
            .lock()
            .expect("remote takeovers")
            .retain(|_, t| {
                if t.active() {
                    return true;
                }
                if let Some(handler) = self.services() {
                    handler.takeover_ended(&t.vault_id, &t.takeover_id, &t.site_key, "expired");
                }
                false
            });
    }

    fn end_remote_takeover(&self, node: &str, vault: &str, id: &str, site: &str, reason: &str) {
        let mut pending = self.remote_takeovers.lock().expect("remote takeovers");
        if pending
            .get(id)
            .is_some_and(|t| t.node_id == node && t.vault_id == vault && t.site_key == site)
        {
            pending.remove(id);
            if let Some(handler) = self.services() {
                handler.takeover_ended(vault, id, site, reason);
            }
        }
    }

    fn broadcast(&self, vault: &str, msg: WireMsg) -> Vec<String> {
        let mut peers: Vec<_> = self
            .engine
            .links_for(vault)
            .into_iter()
            .filter(|s| !s.is_closed() && s.control(&msg, self.engine.now()))
            .map(|s| s.node_id.clone())
            .collect();
        peers.sort();
        peers
    }

    pub fn broadcast_takeover_requested(&self, t: &TakeoverNotice) -> Vec<String> {
        self.broadcast(
            &t.vault_id,
            WireMsg::TakeoverRequested {
                takeover_id: t.takeover_id.clone(),
                vault_id: t.vault_id.clone(),
                site_key: t.site_key.clone(),
                device_name: t.device_name.clone(),
                url: t.url.clone(),
                reason: t.reason.clone(),
                expires_at: t.expires_at,
                token: t.token.clone(),
            },
        )
    }

    pub fn broadcast_takeover_ended(&self, vault: &str, id: &str, site: &str, reason: &str) {
        self.broadcast(
            vault,
            WireMsg::TakeoverEnded {
                takeover_id: id.into(),
                vault_id: vault.into(),
                site_key: site.into(),
                reason: reason.into(),
            },
        );
    }

    pub fn sync_protected_sites(
        &self,
        vault_id: &str,
        sites: Vec<String>,
        fetch_sites: Vec<String>,
    ) {
        self.broadcast(
            vault_id,
            WireMsg::ProtectedSitesSync {
                vault_id: vault_id.into(),
                sites,
                fetch_sites,
            },
        );
    }

    pub fn refresh_protected_sites(&self, vault: &str) {
        if let Some(handler) = self.services() {
            let (sites, fetch_sites) = handler.protected_sites(vault);
            self.sync_protected_sites(vault, sites, fetch_sites);
        }
    }

    pub async fn protecting_peers(
        &self,
        vault: &str,
        site: &str,
        require_fetchable: bool,
    ) -> Result<Vec<PeerStatus>> {
        let nodes: HashSet<String> = self
            .peer_sites
            .lock()
            .expect("peer sites")
            .iter()
            .filter(|(_, by_vault)| {
                by_vault.get(vault).is_some_and(|set| {
                    if require_fetchable {
                        set.fetchable.contains(site)
                    } else {
                        set.all.contains(site)
                    }
                })
            })
            .map(|(node, _)| node.clone())
            .collect();
        if nodes.is_empty() {
            return Ok(Vec::new());
        }
        let mut peers: Vec<_> = self
            .peers()
            .await?
            .into_iter()
            .filter(|p| {
                nodes.contains(&p.node_id)
                    && !p.revoked
                    && !p.paused
                    && p.vault_ids.iter().any(|v| v == vault)
            })
            .collect();
        peers.sort_by(|a, b| {
            b.connected
                .cmp(&a.connected)
                .then(a.node_id.cmp(&b.node_id))
        });
        Ok(peers)
    }

    async fn request(
        &self,
        node_id: &str,
        vault_id: &str,
        msg: WireMsg,
        request_id: String,
        wait: Duration,
    ) -> Result<WireMsg> {
        let (tx, rx) = oneshot::channel();
        let shared = {
            let mut active = self.active.lock().await;
            let session = active
                .get_mut(node_id)
                .ok_or_else(|| anyhow!("Device is no longer connected"))?;
            ensure!(
                session.shared_vaults.contains(vault_id),
                "Identity is no longer shared with this device"
            );
            ensure!(!session.shared.is_closed(), "Peer session closed");
            session.pending.insert(request_id.clone(), tx);
            session.shared.clone()
        };
        let lane = if encode_frame(&msg).map(|f| f.len()).unwrap_or(usize::MAX) <= 16 * 1024 {
            Lane::Control
        } else {
            Lane::Meta
        };
        if shared
            .send(lane, FlowKey::default(), &msg, self.engine.now())
            .await
            .is_err()
        {
            bail!("Peer session closed");
        }
        match timeout(wait, rx).await {
            Ok(Ok(reply)) => Ok(reply),
            Ok(Err(_)) => bail!("Peer session closed before replying"),
            Err(_) => {
                if let Some(session) = self.active.lock().await.get_mut(node_id) {
                    session.pending.remove(&request_id);
                }
                bail!("No reply within {}ms", wait.as_millis())
            }
        }
    }

    /// Asks a connected peer to flush its live writer for `(vault, site)`.
    pub async fn request_flush(
        &self,
        node_id: &str,
        vault_id: &str,
        site_key: &str,
        wait: Duration,
    ) -> Result<PeerFlush> {
        let request_id = Uuid::new_v4().to_string();
        let reply = self
            .request(
                node_id,
                vault_id,
                WireMsg::FlushOrigin {
                    request_id: request_id.clone(),
                    vault_id: vault_id.to_string(),
                    site_key: site_key.to_string(),
                },
                request_id,
                wait,
            )
            .await?;
        match reply {
            WireMsg::FlushAck {
                flushed,
                epoch,
                node_id,
                ..
            } => Ok(PeerFlush {
                flushed,
                head: epoch.zip(node_id),
            }),
            _ => bail!("Unexpected flush reply"),
        }
    }

    /// Runs a browser tool on a connected peer's daemon.
    pub async fn remote_command(
        &self,
        node_id: &str,
        vault_id: &str,
        tool: &str,
        args: Value,
        wait: Duration,
    ) -> Result<Value> {
        let request_id = Uuid::new_v4().to_string();
        let reply = self
            .request(
                node_id,
                vault_id,
                WireMsg::Command {
                    request_id: request_id.clone(),
                    vault_id: vault_id.to_string(),
                    tool: tool.to_string(),
                    args,
                },
                request_id,
                wait,
            )
            .await?;
        match reply {
            WireMsg::CommandResult {
                ok: true, result, ..
            } => Ok(result.unwrap_or(Value::Null)),
            WireMsg::CommandResult { error, .. } => {
                bail!(error.unwrap_or_else(|| "Remote command failed".into()))
            }
            _ => bail!("Unexpected command reply"),
        }
    }

    /// Revokes a peer and closes its session. Current data is retained locally.
    pub async fn revoke_peer(&self, node_id: &str) -> Result<bool> {
        let revoked = self.store.revoke_peer(node_id).await?;
        self.refresh_grants().await;
        if revoked {
            self.store.forget_peer(node_id.to_string()).await?;
            // Forgetting deletes the jobs it was delivering and promotes `newest`s anchored to
            // them: cancel the former and schedule the latter now.
            self.reconcile_transfers().await;
        }
        Ok(revoked)
    }

    /// Pauses (`true`) or resumes every paired peer without forgetting pairings.
    pub async fn set_paused(&self, paused: bool) -> Result<()> {
        self.store.set_peers_paused(paused).await?;
        if paused {
            self.close_all(CloseReason::Paused).await;
        }
        Ok(())
    }

    pub async fn peers(&self) -> Result<Vec<PeerStatus>> {
        let peers = self.store.list_peers().await?;
        let mut progress = self.peer_progress().await;
        let active = self.active.lock().await;
        Ok(peers
            .into_iter()
            .map(|mut p| {
                let session = active.get(&p.node_id);
                if let Some(session) = session {
                    p.vault_ids.retain(|id| session.shared_vaults.contains(id));
                }
                PeerStatus {
                    connected: session.is_some(),
                    sync: progress.remove(&p.node_id),
                    addr_json: p.addr_json,
                    node_id: p.node_id,
                    name: p.name,
                    role: p.role,
                    paired_at: p.paired_at,
                    last_seen_at: p.last_seen_at,
                    revoked: p.revoked,
                    paused: p.paused,
                    vault_ids: p.vault_ids,
                }
            })
            .collect())
    }

    pub async fn overview(&self) -> P2pOverview {
        P2pOverview {
            node_id: self.node_id(),
            name: self.name.clone(),
            online: self.online(),
            enabled: self.is_enabled(),
            peers: self.peers().await.unwrap_or_default(),
        }
    }

    // -----------------------------------------------------------------------------------------
    // Foreground priority
    // -----------------------------------------------------------------------------------------

    fn api_holder(vault_id: &str) -> String {
        format!("api:{vault_id}")
    }

    /// Leases foreground priority for `(vault, site)`: its head op and pages go first, here
    /// and (with `prio1`) at every peer. A request older than the live lease's generation is
    /// refused, and so is one older than a recent clear (a delayed `POST` cannot resurrect a
    /// lease its client already ended). A lapsed lease, or a clear older than
    /// [`FOREGROUND_LEASE_MAX_MS`], accepts any generation, so a restarted client recovers.
    pub fn set_foreground_site(
        &self,
        vault_id: &str,
        site_key: &str,
        lease_ms: u64,
        generation: u64,
    ) -> ForegroundGrant {
        let lease = lease_ms.clamp(FOREGROUND_LEASE_MIN_MS, FOREGROUND_LEASE_MAX_MS);
        let now = self.engine.now();
        let wall = crate::sync::now_ms();
        {
            let mut fg = self.engine.foreground.lock().expect("foreground");
            let entry = fg.entry(vault_id.to_string()).or_default();
            if let Some(refused) = Self::stale_foreground(vault_id, entry, generation, now) {
                return refused;
            }
            *entry = ForegroundLease {
                site_key: Some(site_key.to_string()),
                generation,
                expires_wall: wall + lease as i64,
                expires_mono: now + lease,
            };
        }
        self.transfers
            .lock()
            .expect("transfers")
            .set_foreground_until(
                &Self::api_holder(vault_id),
                Some(ForegroundTarget {
                    vault_id: vault_id.to_string(),
                    site_key: site_key.to_string(),
                    origin: None,
                }),
                Some(now + lease),
            );
        self.broadcast_priority(vault_id);
        self.engine.kick.notify_waiters();
        self.engine.bump();
        ForegroundGrant {
            ok: true,
            generation,
            vault_id: vault_id.to_string(),
            site_key: Some(site_key.to_string()),
            expires_at: Some(wall + lease as i64),
        }
    }

    /// The refusal for a request of `generation` that an entry still guards: a live lease, or
    /// a clear within the last [`FOREGROUND_LEASE_MAX_MS`], of a newer generation.
    fn stale_foreground(
        vault_id: &str,
        entry: &ForegroundLease,
        generation: u64,
        now: u64,
    ) -> Option<ForegroundGrant> {
        let guarded = entry.expires_mono > now;
        (guarded && generation < entry.generation).then(|| ForegroundGrant {
            ok: false,
            generation: entry.generation,
            vault_id: vault_id.to_string(),
            site_key: entry.site_key.clone(),
            expires_at: entry.site_key.is_some().then_some(entry.expires_wall),
        })
    }

    /// Ends the foreground lease of `vault_id` unless a newer generation holds it. The clear
    /// is remembered for [`FOREGROUND_LEASE_MAX_MS`] so an older delayed request cannot
    /// resurrect the lease.
    pub fn clear_foreground_site(&self, vault_id: &str, generation: u64) -> ForegroundGrant {
        let now = self.engine.now();
        {
            let mut fg = self.engine.foreground.lock().expect("foreground");
            if let Some(entry) = fg.get(vault_id)
                && let Some(refused) = Self::stale_foreground(vault_id, entry, generation, now)
            {
                return refused;
            }
            fg.insert(
                vault_id.to_string(),
                ForegroundLease {
                    site_key: None,
                    generation,
                    expires_wall: 0,
                    expires_mono: now + FOREGROUND_LEASE_MAX_MS,
                },
            );
        }
        self.transfers
            .lock()
            .expect("transfers")
            .set_foreground(&Self::api_holder(vault_id), None);
        self.broadcast_priority(vault_id);
        self.engine.bump();
        ForegroundGrant {
            ok: true,
            generation,
            vault_id: vault_id.to_string(),
            site_key: None,
            expires_at: None,
        }
    }

    /// Ends when [`Self::shutdown`] (or [`Self::shutdown_with_timeout`]) begins, for
    /// background workers outside the node, such as client progress events.
    pub fn stopped(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let mut stop = self.engine.stop.subscribe();
        async move {
            let _ = stop.wait_for(|s| *s).await;
        }
    }

    /// Sets or clears what a connected client (`holder`) is looking at. Lasts until replaced
    /// or cleared, typically when the client disconnects.
    pub fn set_client_foreground(&self, holder: &str, target: Option<(String, String)>) {
        let previous = {
            let t = self.transfers.lock().expect("transfers");
            t.foreground_targets()
        };
        self.transfers.lock().expect("transfers").set_foreground(
            holder,
            target.clone().map(|(vault_id, site_key)| ForegroundTarget {
                vault_id,
                site_key,
                origin: None,
            }),
        );
        let mut vaults: HashSet<String> = previous.into_iter().map(|t| t.vault_id).collect();
        if let Some((vault, _)) = &target {
            vaults.insert(vault.clone());
        }
        for vault in vaults {
            self.broadcast_priority(&vault);
        }
        self.engine.kick.notify_waiters();
        self.engine.bump();
    }

    /// Tells every `prio1` peer sharing `vault_id` which of its sites is in the foreground.
    fn broadcast_priority(&self, vault_id: &str) {
        let site = self
            .transfers
            .lock()
            .expect("transfers")
            .foreground_targets()
            .into_iter()
            .find(|t| t.vault_id == vault_id)
            .map(|t| t.site_key);
        let now = self.engine.now();
        for link in self.engine.links_for(vault_id) {
            if link.caps.prio1 {
                link.control(
                    &WireMsg::Priority {
                        vault_id: vault_id.to_string(),
                        site_key: site.clone(),
                    },
                    now,
                );
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Progress
    // -----------------------------------------------------------------------------------------

    fn progress_input(
        link: Option<&SessionShared>,
        vault: &str,
        mine: Option<&HashMap<String, i64>>,
        manifests_pending: usize,
        wall_ms: i64,
    ) -> ProgressInput {
        let Some(link) = link else {
            return ProgressInput {
                manifests_pending,
                wall_ms,
                ..ProgressInput::default()
            };
        };
        // Applied, not merely received: an op whose pages are still being fetched there is
        // not synced.
        let (acked, at) = {
            let acked = link.acked.lock().expect("acked");
            (acked.applied.get(vault).cloned().unwrap_or_default(), acked.at)
        };
        ProgressInput {
            ops_behind: ops_behind(mine, &acked),
            confirmed: acked.into_iter().collect(),
            confirmed_at: at,
            outbox: link.outbox.depths(),
            manifests_pending,
            wall_ms,
        }
    }

    /// The body of `/v1/sync/progress`, limited to vaults `allow` accepts. Per-site rows (the
    /// only part naming sites) are filled only with `include_sites`.
    pub async fn sync_progress(
        &self,
        allow: &(dyn Fn(&str) -> bool + Send + Sync),
        include_sites: bool,
    ) -> SyncProgressSnapshot {
        let vaults: Vec<String> = self
            .store
            .list_vaults()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|v| v.vault_id)
            .filter(|v| allow(v))
            .collect();
        let peers: Vec<PeerRecord> = self
            .store
            .list_peers()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|p| !p.revoked)
            .collect();
        // What this node can offer is what it applied: it relays an op only once complete.
        let mine = self
            .store
            .applied_cursors(vaults.clone())
            .await
            .unwrap_or_default();
        let links = self.engine.all_links();
        let now = self.engine.now();
        let wall = crate::sync::now_ms();
        let t = self.transfers.lock().expect("transfers");
        let m = self.manifests.lock().expect("manifests");
        let mut spaces = Vec::new();
        for vault in &vaults {
            let sharing: Vec<&Arc<SessionShared>> =
                links.iter().filter(|l| l.granted.contains(vault)).collect();
            let paired = peers.iter().any(|p| p.vault_ids.contains(vault));
            let pending = m.pending(vault);
            // The Space is as far along as its best-synced connected peer.
            let input = sharing
                .iter()
                .map(|l| Self::progress_input(Some(l), vault, mine.get(vault), pending, wall))
                .min_by_key(|i| i.ops_behind)
                .unwrap_or_else(|| Self::progress_input(None, vault, None, pending, wall));
            let progress = t.space_progress(vault, &input, now);
            let connected = !sharing.is_empty() || !paired;
            let mut row = SpaceSyncSnapshot::from_progress(&progress, connected);
            if include_sites {
                row.sites = t.site_snapshots(vault);
            }
            spaces.push(row);
        }
        let mut rows = Vec::new();
        for peer in peers {
            let link = links.iter().find(|l| l.node_id == peer.node_id);
            let visible: Vec<&String> = peer
                .vault_ids
                .iter()
                .filter(|v| allow(v) && link.is_none_or(|l| l.granted.contains(*v)))
                .collect();
            if visible.is_empty() {
                continue;
            }
            let peer_spaces = visible
                .into_iter()
                .map(|vault| {
                    let input = Self::progress_input(
                        link.map(|l| l.as_ref()),
                        vault,
                        mine.get(vault),
                        m.pending(vault),
                        wall,
                    );
                    SpaceSyncSnapshot::from_progress(
                        &t.space_progress(vault, &input, now),
                        link.is_some(),
                    )
                })
                .collect();
            rows.push(PeerSyncSnapshot::new(
                peer.node_id,
                peer.name,
                link.is_some(),
                peer_spaces,
            ));
        }
        SyncProgressSnapshot {
            generated_at: wall,
            spaces,
            peers: rows,
        }
    }

    /// Per-peer counters and close history for `/v1/peers`.
    async fn peer_progress(&self) -> HashMap<String, PeerProgress> {
        let links = self.engine.all_links();
        let mut all_vaults: Vec<String> = links.iter().flat_map(|l| l.vaults.clone()).collect();
        all_vaults.sort();
        all_vaults.dedup();
        let mine = self
            .store
            .applied_cursors(all_vaults)
            .await
            .unwrap_or_default();
        let now = self.engine.now();
        let wall = crate::sync::now_ms();
        let mut out: HashMap<String, PeerProgress> = HashMap::new();
        {
            let t = self.transfers.lock().expect("transfers");
            let m = self.manifests.lock().expect("manifests");
            for link in &links {
                let spaces: Vec<SpaceProgress> = link
                    .vaults
                    .iter()
                    .map(|vault| {
                        let input = Self::progress_input(
                            Some(link),
                            vault,
                            mine.get(vault),
                            m.pending(vault),
                            wall,
                        );
                        t.space_progress(vault, &input, now)
                    })
                    .collect();
                out.insert(
                    link.node_id.clone(),
                    PeerProgress {
                        session_id: link.session_id,
                        caps: link.caps.names(),
                        connected_since: link.connected_since,
                        spaces,
                        ..PeerProgress::default()
                    },
                );
            }
        }
        let closes = self.engine.closes.lock().expect("closes");
        for (node, history) in closes.iter() {
            let entry = out.entry(node.clone()).or_default();
            entry.close_reasons = history.close_reasons.clone();
            entry.last_close = history.last_close;
        }
        out
    }

    /// The states of every Space and device in a snapshot, to notice transitions.
    pub fn progress_states(snapshot: &SyncProgressSnapshot) -> Vec<(String, SyncState)> {
        snapshot
            .spaces
            .iter()
            .map(|s| (s.vault_id.clone(), s.state))
            .chain(snapshot.peers.iter().flat_map(|p| {
                p.spaces
                    .iter()
                    .map(move |s| (format!("{}/{}", p.device_id, s.vault_id), s.state))
            }))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::Source;

    async fn loopback_peer(path: &Path, name: &str) -> Result<P2pNode> {
        let (key, id) = load_or_create_node_identity(path)?;
        P2pNode::bind(key, SyncStore::open(path, id)?, name.into(), false, true).await
    }

    async fn write_cookie(store: &SyncStore, domain: &str) -> Result<()> {
        let cookie = serde_json::from_value(serde_json::json!({
            "domain": domain, "name": "sid", "value": "fixture",
        }))?;
        store
            .apply_cookie_delta(
                "personal".into(),
                "browser".into(),
                vec![cookie],
                vec![],
                vec![],
                Source::Local,
            )
            .await?;
        Ok(())
    }

    #[tokio::test]
    async fn slow_frame_refreshes_activity_only_when_bytes_arrive() -> Result<()> {
        use tokio::io::AsyncWriteExt;

        let op = SyncOp {
            vault_id: "personal".into(),
            origin_node: "peer".into(),
            origin_seq: 1,
            hlc: 1,
            kind: OP_SITE_BUNDLE.into(),
            item_key: "example.org".into(),
            payload: serde_json::json!({ "localStorage": { "large": "x".repeat(5 * 1024 * 1024) } }),
            tombstone: false,
        };
        let frame = encode_frame(&WireMsg::SyncOpsV2 {
            ops: vec![WireOp::Full { op }],
        })?;
        let chunk = 158 * 1024;
        let (mut tx, mut rx) = tokio::io::duplex(chunk);
        let now = AtomicU64::new(0);
        let last_rx = AtomicU64::new(0);
        let read = read_frame(&mut rx, || {
            last_rx.store(now.load(Ordering::Relaxed), Ordering::Relaxed);
        });
        tokio::pin!(read);
        // Simulate 158 KiB/s without sleeping. Hold the last byte to check a real stall.
        let (last, body) = frame.split_last().unwrap();
        for part in body.chunks(chunk) {
            let at = now.fetch_add(1000, Ordering::Relaxed) + 1000;
            tx.write_all(part).await?;
            assert!(futures_util::poll!(&mut read).is_pending());
            assert_eq!(last_rx.load(Ordering::Relaxed), at);
        }
        assert!(now.load(Ordering::Relaxed) > SILENCE_LIMIT_MS);
        let stalled = now.load(Ordering::Relaxed) + SILENCE_LIMIT_MS + 1;
        now.store(stalled, Ordering::Relaxed);
        assert!(futures_util::poll!(&mut read).is_pending());
        assert!(stalled - last_rx.load(Ordering::Relaxed) > SILENCE_LIMIT_MS);
        tx.write_all(&[*last]).await?;
        assert!(matches!(read.await, Ok(Some((WireMsg::SyncOpsV2 { .. }, n))) if n == frame.len()));
        Ok(())
    }

    /// A device that needs long to apply what it got is not a device that hears nothing.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_slow_receiver_keeps_its_session() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(&dir.path().join("a"), "a").await?;
        let b = loopback_peer(&dir.path().join("b"), "b").await?;
        let (ticket, _, _) = a.create_pair_ticket(None).await?;
        b.join_pair_ticket(&ticket).await?;
        let session =
            |node: &P2pNode, peer: &P2pNode| node.wire_stats(&peer.node_id()).map(|s| s.session_id);
        let deadline = Instant::now() + Duration::from_secs(30);
        while session(&a, &b).is_none() || session(&b, &a).is_none() {
            ensure!(Instant::now() < deadline, "never connected");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let before = (session(&a, &b), session(&b, &a));

        // Nothing can be applied for longer than the silence limit, and more frames than the
        // apply queue holds arrive in the meantime.
        let busy = b.store().clone();
        let busy = tokio::spawn(async move {
            busy.read(|_, _| {
                std::thread::sleep(Duration::from_millis(SILENCE_LIMIT_MS + 3_000));
                Ok(())
            })
            .await
        });
        for i in 0..APPLY_QUEUE * 2 {
            write_cookie(a.store(), &format!("site{i}.test")).await?;
        }
        busy.await??;

        let sent =
            a.store().applied_cursors(vec!["personal".into()]).await?["personal"][&a.node_id()];
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let got = b.store().applied_cursors(vec!["personal".into()]).await?;
            if got["personal"].get(&a.node_id()) == Some(&sent) {
                break;
            }
            ensure!(Instant::now() < deadline, "the backlog never arrived");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!((session(&a, &b), session(&b, &a)), before);
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    #[test]
    fn only_listening_counts_as_silence() {
        let dir = tempfile::tempdir().unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        let node = rt.block_on(loopback_peer(dir.path(), "a")).unwrap();
        let link = test_link(&node, "peer", LinkCaps::default());
        link.last_rx_ms.store(1_000, Ordering::Relaxed);
        // Busy with a backlog.
        assert!(!link.is_silent(1_000 + 10 * SILENCE_LIMIT_MS));
        // Listening again: the limit starts over, and it still holds.
        link.reading_since_ms.store(100_000, Ordering::Relaxed);
        assert!(!link.is_silent(100_000 + SILENCE_LIMIT_MS));
        assert!(link.is_silent(100_001 + SILENCE_LIMIT_MS));
        // A byte counts from when it came.
        link.last_rx_ms.store(105_000, Ordering::Relaxed);
        assert!(!link.is_silent(100_001 + SILENCE_LIMIT_MS));
        rt.block_on(node.shutdown());
    }

    #[tokio::test]
    async fn frame_reader_distinguishes_clean_eof_truncation_and_invalid_lengths() -> Result<()> {
        let frame = encode_frame(&WireMsg::Ping)?;
        assert!(matches!(
            read_frame(&mut &frame[..0], || panic!()).await,
            Ok(None)
        ));
        for end in [1, 3, 4, frame.len() - 1] {
            assert!(matches!(
                read_frame(&mut &frame[..end], || {}).await,
                Err(ReadFail::Io(_))
            ));
        }
        let oversized = (MAX_FRAME_BYTES as u32 + 1).to_be_bytes();
        assert!(matches!(
            read_frame(&mut &oversized[..], || {}).await,
            Err(ReadFail::Decode(_))
        ));
        Ok(())
    }

    #[tokio::test]
    async fn pending_viewer_tokens_are_private_expire_and_belong_to_one_peer() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let node = loopback_peer(dir.path(), "laptop").await?;
        let t = TakeoverNotice {
            takeover_id: Uuid::new_v4().to_string(),
            vault_id: "personal".into(),
            site_key: "login.test".into(),
            url: "https://login.test/".into(),
            reason: None,
            node_id: "server".into(),
            device_name: "server".into(),
            remote: true,
            token: crate::crypto::random_token("sq_takeover_"),
            expires_at: crate::sync::now_ms() as u64 + 60000,
        };
        let id = &t.takeover_id;
        node.register_remote_takeover(t.clone());
        let list = serde_json::to_value(node.remote_takeovers())?;
        assert_eq!(list[0]["takeoverId"], *id);
        assert!(list[0].get("token").is_none());
        assert!(!list.to_string().contains(&t.token));
        let mut impostor = t.clone();
        impostor.node_id = "other".into();
        node.register_remote_takeover(impostor);
        node.end_remote_takeover("other", "personal", id, "login.test", "finished");
        node.end_remote_takeover("server", "work", id, "login.test", "finished");
        assert_eq!(node.remote_takeover(id).unwrap().node_id, "server");
        node.remote_takeovers
            .lock()
            .unwrap()
            .get_mut(id)
            .unwrap()
            .expires_at = 0;
        assert!(node.remote_takeover(id).is_none());
        node.expire_remote_takeovers();
        assert!(node.remote_takeovers.lock().unwrap().is_empty());
        node.shutdown().await;
        Ok(())
    }

    #[test]
    fn takeover_stream_header_and_optional_fields_are_additive() -> Result<()> {
        use serde_json::json;
        let header = StreamHeader::TakeoverView {
            takeover_id: "abc".into(),
        };
        assert_eq!(
            serde_json::to_value(header)?,
            json!({"kind":"takeover_view","takeoverId":"abc"})
        );
        let reply: WireMsg = serde_json::from_value(json!({
            "type":"takeover_finish_result","request_id":"abc","ok":false,"status":404,
        }))?;
        assert!(matches!(
            reply,
            WireMsg::TakeoverFinishResult {
                result: None,
                error: None,
                ..
            }
        ));
        let message: WireMsg = serde_json::from_value(json!({
            "type":"takeover_requested","takeover_id":"abc","vault_id":"personal",
            "site_key":"login.test","url":"https://login.test","device_name":"server",
            "token":"fixture","expires_at":42
        }))?;
        assert!(matches!(
            message,
            WireMsg::TakeoverRequested { reason: None, .. }
        ));
        assert!(serde_json::to_value(message)?.get("reason").is_none());
        Ok(())
    }

    #[test]
    fn wire_v2_messages_parse_and_unknown_types_are_ignored() -> Result<()> {
        let hello: WireMsg = serde_json::from_value(serde_json::json!({
            "type": "hello", "name": "a", "addr": EndpointAddr::new(SecretKey::generate().public()),
            "role": "headless", "vaults": ["personal"], "cursors": {},
        }))?;
        assert!(matches!(hello, WireMsg::Hello { ref caps, .. } if caps.is_empty()));
        // A v1 Hello serializes without `caps`, so old peers see exactly what they expect.
        let v1 = serde_json::to_value(&hello)?;
        assert!(v1.get("caps").is_none());
        let future: WireMsg = serde_json::from_value(serde_json::json!({
            "type": "hologram", "anything": 1,
        }))?;
        assert!(matches!(future, WireMsg::Unknown));
        let reply: WireMsg = serde_json::from_value(serde_json::json!({
            "type": "block_reply", "request_id": 7, "vault_id": "personal",
            "failed": [{ "hash": "ab", "error": "from_the_future" }], "done": true,
        }))?;
        assert!(
            matches!(reply, WireMsg::BlockReply { ref failed, done: true, .. }
            if failed[0].error == BlockError::Unknown)
        );
        Ok(())
    }

    #[test]
    fn wire_mode_controls_advertised_caps() {
        let v1 = P2pOptions {
            wire_mode: WireMode::V1,
            caps: Some(LinkCaps::all_caps()),
            ..P2pOptions::default()
        };
        assert!(v1.advertised_caps().is_empty());
        let recv_only = P2pOptions {
            wire_mode: WireMode::V2RecvOnly,
            ..P2pOptions::default()
        };
        assert_eq!(recv_only.advertised_caps(), LinkCaps::all_caps());
        let narrowed = P2pOptions {
            caps: Some(LinkCaps::parse_override("refs1,prio1")),
            ..P2pOptions::default()
        };
        // refs1 without blocks2 never negotiates.
        let caps = LinkCaps::negotiate(&narrowed.advertised_caps(), &LinkCaps::all_caps());
        assert!(!caps.refs1 && caps.prio1 && !caps.blocks2);
        assert_eq!(WireMode::parse("v2-recv-only"), Some(WireMode::V2RecvOnly));
        assert_eq!(WireMode::parse("V1"), Some(WireMode::V1));
        assert_eq!(WireMode::parse("v9"), None);
    }

    /// A link that exists only in the engine, for driving per-session logic directly.
    fn test_link(node: &P2pNode, peer: &str, caps: LinkCaps) -> Arc<SessionShared> {
        let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
        let vaults = vec!["personal".to_string()];
        let link = Arc::new(SessionShared {
            node_id: peer.into(),
            session_id,
            key: (peer.into(), session_id),
            caps,
            send_refs: caps.refs1,
            connected_since: 0,
            granted: vaults.iter().cloned().collect(),
            vaults,
            outbox: Outbox::new(),
            life: watch::channel(None).0,
            acked: Default::default(),
            lane_bytes: Default::default(),
            rx_bytes: AtomicU64::new(0),
            last_rx_ms: AtomicU64::new(node.engine.now()),
            reading_since_ms: AtomicU64::new(0),
            ack_dirty: Notify::new(),
            serve: Default::default(),
            serve_ready: Notify::new(),
            meta_ready: Notify::new(),
            pages_in: Default::default(),
            pages_ready: Notify::new(),
            fg_requests: Default::default(),
            manifest_inflight: Default::default(),
            remote_foreground: Default::default(),
        });
        node.engine
            .links
            .lock()
            .unwrap()
            .insert(peer.into(), link.clone());
        link
    }

    /// Every frame queued on `link`, decoded.
    async fn drain(link: &SessionShared) -> Vec<WireMsg> {
        let mut out = Vec::new();
        while let Ok(Some((_, frame))) =
            timeout(Duration::from_millis(20), link.outbox.next()).await
        {
            out.push(serde_json::from_slice(&frame.bytes[4..]).unwrap());
        }
        out
    }

    fn hash(i: usize) -> String {
        blake3::hash(&i.to_le_bytes()).to_hex().to_string()
    }

    fn test_job(vault: &str, origin: &str, seq: i64) -> (JobId, PendingOp) {
        let op = SyncOp {
            vault_id: vault.into(),
            origin_node: origin.into(),
            origin_seq: seq,
            hlc: seq,
            kind: OP_SITE_BUNDLE.into(),
            item_key: "example.com".into(),
            payload: serde_json::json!({ "epoch": 1 }),
            tombstone: false,
        };
        (JobId::of(&op), skeleton(&op))
    }

    #[test]
    fn applied_cursors_are_additive_and_fall_back_to_receipts_for_v1() -> Result<()> {
        let addr = EndpointAddr::new(SecretKey::generate().public());
        // A v1 Hello and Ack have no `applied_cursors`.
        let hello: WireMsg = serde_json::from_value(serde_json::json!({
            "type": "hello", "name": "a", "addr": addr, "role": "headless",
            "vaults": ["personal"], "cursors": { "personal": { "o": 3 } },
        }))?;
        let WireMsg::Hello {
            cursors,
            applied_cursors,
            ..
        } = hello
        else {
            panic!("not a hello");
        };
        assert!(applied_cursors.is_empty());
        let granted: HashSet<String> = ["personal".to_string()].into();
        let mut peer = PeerCursors::from_hello(cursors, applied_cursors, &granted);
        assert_eq!(peer.applied["personal"]["o"], 3);
        let ack: WireMsg = serde_json::from_value(serde_json::json!({
            "type": "ack", "cursors": { "personal": { "o": 4 }, "other": { "o": 9 } },
        }))?;
        let WireMsg::Ack {
            cursors,
            applied_cursors,
        } = ack
        else {
            panic!("not an ack");
        };
        peer.merge_ack(cursors, applied_cursors, &granted);
        assert_eq!(peer.received["personal"]["o"], 4);
        assert_eq!(peer.applied["personal"]["o"], 4);
        assert!(!peer.received.contains_key("other"));

        // A v2 peer reports both; the applied view follows it even when receipts run ahead.
        let both = WireMsg::Ack {
            cursors: [("personal".into(), [("o".to_string(), 6)].into())].into(),
            applied_cursors: [("personal".into(), [("o".to_string(), 5)].into())].into(),
        };
        let wire = serde_json::to_value(&both)?;
        assert_eq!(wire["applied_cursors"]["personal"]["o"], 5);
        let WireMsg::Ack {
            cursors,
            applied_cursors,
        } = serde_json::from_value(wire)?
        else {
            panic!("not an ack");
        };
        peer.merge_ack(cursors, applied_cursors, &granted);
        assert_eq!(peer.received["personal"]["o"], 6);
        assert_eq!(peer.applied["personal"]["o"], 5);
        // An empty view serializes exactly as v1 did.
        let v1 = serde_json::to_value(WireMsg::Ack {
            cursors: Cursors::new(),
            applied_cursors: Cursors::new(),
        })?;
        assert!(v1.get("applied_cursors").is_none());
        Ok(())
    }

    #[test]
    fn capability_messages_need_the_capability() {
        let v1 = LinkCaps::default();
        let all = LinkCaps {
            blocks2: true,
            refs1: true,
            prio1: true,
            lineage1: true,
        };
        let v2_only = [
            WireMsg::BlockRequest {
                request_id: 1,
                vault_id: "personal".into(),
                hashes: vec![],
                max_bytes: 0,
                deadline_ms: 0,
                priority: 0,
            },
            WireMsg::BlockCancel { request_id: 1 },
            WireMsg::ManifestRequest {
                request_id: 1,
                vault_id: "personal".into(),
                wants: vec![],
            },
            WireMsg::OpRequest {
                vault_id: "personal".into(),
                origin_node: "o".into(),
                origin_seq: 1,
            },
            WireMsg::Priority {
                vault_id: "personal".into(),
                site_key: None,
            },
            WireMsg::WantLineage {
                vault_id: "personal".into(),
                site_key: "example.com".into(),
                stamps: vec![],
            },
        ];
        for msg in &v2_only {
            assert!(!negotiated(&v1, msg), "{msg:?} accepted on a v1 link");
            assert!(negotiated(&all, msg));
        }
        let refs_only = LinkCaps {
            blocks2: true,
            ..LinkCaps::default()
        };
        assert!(!negotiated(&refs_only, &v2_only[2]));
        assert!(negotiated(
            &v1,
            &WireMsg::WantBlocks {
                vault_id: "personal".into(),
                hashes: vec![],
            }
        ));
    }

    #[tokio::test]
    async fn serve_queues_are_bounded_and_cancel_ids_do_not_leak() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(dir.path(), "a").await?;
        let all = LinkCaps {
            blocks2: true,
            refs1: true,
            prio1: true,
            lineage1: true,
        };
        let link = test_link(&a, "peer", all);
        let now = a.engine.now();
        // Legacy v1 requests have no deadline and their own cap.
        for i in 0..LEGACY_SERVE_MAX + 3 {
            a.enqueue_blocks(&link, None, "personal".into(), vec![hash(i)], 0, false, now);
        }
        {
            let serve = link.serve.lock().unwrap();
            assert_eq!(serve.blocks.len(), LEGACY_SERVE_MAX);
            assert!(serve.blocks.iter().all(|b| b.deadline.is_none()));
        }
        // Foreground requests have a small reserve; the overflow is told `Busy`.
        for i in 0..FOREGROUND_SERVE_MAX + 2 {
            let id = 100 + i as u64;
            a.enqueue_blocks(&link, Some(id), "personal".into(), vec![hash(i)], 0, true, now);
        }
        let busy: Vec<u64> = drain(&link)
            .await
            .into_iter()
            .filter_map(|m| match m {
                WireMsg::BlockReply {
                    request_id, failed, ..
                } if failed.iter().all(|f| f.error == BlockError::Busy) => Some(request_id),
                _ => None,
            })
            .collect();
        assert_eq!(busy, vec![108, 109]);
        {
            let serve = link.serve.lock().unwrap();
            let numbered: Vec<&BlockServe> =
                serve.blocks.iter().filter(|b| b.request_id.is_some()).collect();
            assert_eq!(numbered.len(), FOREGROUND_SERVE_MAX);
            assert!(numbered.iter().all(|b| b.deadline.is_some()));
            assert_eq!(serve.serving.len(), FOREGROUND_SERVE_MAX);
        }
        // Cancels only stick to requests being served, and go when the request ends.
        on_block_cancel(&link, 9_999);
        on_block_cancel(&link, 100);
        assert_eq!(
            link.serve.lock().unwrap().cancelled,
            HashSet::from([100])
        );
        end_serve(&link, Some(100));
        {
            let serve = link.serve.lock().unwrap();
            assert!(serve.cancelled.is_empty() && !serve.serving.contains(&100));
        }
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn manifest_requests_and_foreground_ids_stay_bounded() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(dir.path(), "a").await?;
        let all = LinkCaps {
            blocks2: true,
            refs1: true,
            prio1: true,
            lineage1: true,
        };
        let link = test_link(&a, "peer", all);
        {
            let mut m = a.manifests.lock().unwrap();
            for i in 0..(MANIFEST_INFLIGHT_MAX + 3) * crate::transfer::MANIFEST_REQUEST_MAX_WANTS {
                let (job, _) = test_job("personal", "o", i as i64 + 1);
                m.want("personal", &hash(i), 4096, job, &link.key)?;
            }
        }
        a.pump_requests(&link);
        let requests = drain(&link)
            .await
            .into_iter()
            .filter(|m| matches!(m, WireMsg::ManifestRequest { .. }))
            .count();
        assert_eq!(requests, MANIFEST_INFLIGHT_MAX);
        assert!(!link.is_closed());
        assert_eq!(
            link.manifest_inflight.lock().unwrap().len(),
            MANIFEST_INFLIGHT_MAX
        );
        // Nothing more goes out until a request ends.
        a.pump_requests(&link);
        assert!(drain(&link).await.is_empty());

        // A v1 link gets `WantBlocks`, which have no reply id to clear: no foreground id kept.
        let v1 = test_link(&a, "old", LinkCaps::default());
        a.set_client_foreground("client", Some(("personal".into(), "example.com".into())));
        let (job, pending) = test_job("personal", "o", 1_000);
        let now = a.engine.now();
        a.transfers
            .lock()
            .unwrap()
            .add_job(job, pending, vec![hash(1), hash(2)], &v1.key, now);
        a.pump_requests(&v1);
        let msgs = drain(&v1).await;
        assert!(
            msgs.iter()
                .any(|m| matches!(m, WireMsg::WantBlocks { .. })),
            "{msgs:?}"
        );
        assert!(v1.fg_requests.lock().unwrap().is_empty());
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn unanswered_op_requests_are_retried_then_dropped() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(dir.path(), "a").await?;
        let all = LinkCaps {
            blocks2: true,
            refs1: true,
            prio1: true,
            lineage1: true,
        };
        let link = test_link(&a, "peer", all);
        let (job, pending) = test_job("personal", "o", 1);
        a.engine.refs.lock().unwrap().insert(
            job.clone(),
            PendingRef {
                pending,
                from: link.key.clone(),
            },
        );
        a.request_op(&job);
        let mut asked = 0;
        let mut now = a.engine.now();
        for _ in 0..OP_REQUEST_MAX_ATTEMPTS + 2 {
            asked += drain(&link)
                .await
                .iter()
                .filter(|m| matches!(m, WireMsg::OpRequest { .. }))
                .count();
            now += OP_REQUEST_DEADLINE_MS;
            a.retry_op_requests(now);
        }
        assert_eq!(asked as u32, OP_REQUEST_MAX_ATTEMPTS);
        assert!(!a.engine.refs.lock().unwrap().contains_key(&job));
        assert!(a.engine.op_asks.lock().unwrap().is_empty());
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn deleted_vaults_and_vanished_jobs_leave_the_scheduler() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(dir.path(), "a").await?;
        let link = test_link(&a, "peer", LinkCaps::default());
        let now = a.engine.now();
        for (vault, seq) in [("work", 1), ("personal", 2)] {
            let (job, pending) = test_job(vault, "o", seq);
            a.transfers
                .lock()
                .unwrap()
                .add_job(job, pending, vec![hash(seq as usize)], &link.key, now);
        }
        a.on_vault_deleted("work").await;
        assert!(a.transfers.lock().unwrap().job_ids("work").is_empty());
        // `personal` has no such job in storage either: reconciling drops it.
        assert!(a.transfers.lock().unwrap().job_ids("personal").is_empty());
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn a_cancelled_session_still_deregisters() -> Result<()> {
        let dir = tempfile::tempdir()?;
        // The periodic dialer ticks immediately. Either peer could otherwise register
        // a different session before the task we abort reaches run_session.
        async fn peer(path: &Path, name: &str) -> Result<P2pNode> {
            let (key, id) = load_or_create_node_identity(path)?;
            let opts = P2pOptions {
                loopback: true,
                ..Default::default()
            };
            P2pNode::bind_without_dialer(key, SyncStore::open(path, id)?, name.into(), false, opts)
                .await
        }
        let a = peer(&dir.path().join("a"), "a").await?;
        let b = peer(&dir.path().join("b"), "b").await?;
        let (_, secret) = a.store.create_pair_ticket(vec!["personal".into()], 60_000).await?;
        let keys = a
            .store
            .accept_pairing(
                PairingPeer {
                    node_id: b.node_id(),
                    name: "b".into(),
                    addr_json: serde_json::to_string(&b.endpoint.addr())?,
                    role: "headless".into(),
                },
                secret.clone(),
            )
            .await?
            .unwrap();
        b.store
            .join_pairing(
                PairingPeer {
                    node_id: a.node_id(),
                    name: "a".into(),
                    addr_json: serde_json::to_string(&a.endpoint.addr())?,
                    role: "headless".into(),
                },
                secret,
                keys,
            )
            .await?;
        let peer = a.store.peer(&b.node_id()).await?.unwrap();
        let dialer = a.clone();
        let session = tokio::spawn(async move { dialer.connect_peer(&peer).await });
        let id = timeout(Duration::from_secs(10), async {
            loop {
                if let Some(id) = a.session_id(&b.node_id()).await {
                    return id;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await?;
        // Cancel the session future itself, as a bounded shutdown does.
        session.abort();
        assert!(session.await.unwrap_err().is_cancelled());
        let gone = |node: &P2pNode| {
            node.engine
                .links
                .lock()
                .unwrap()
                .get(&b.node_id())
                .is_none_or(|l| l.session_id != id)
        };
        assert!(gone(&a), "a cancelled session stayed a link");
        timeout(Duration::from_secs(5), async {
            while a
                .active
                .lock()
                .await
                .get(&b.node_id())
                .is_some_and(|s| s.session_id == id)
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await?;
        assert!(
            a.engine.closes.lock().unwrap().contains_key(&b.node_id()),
            "the cancelled session recorded no close"
        );
        a.shutdown().await;
        b.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn foreground_generations_are_monotonic_and_leases_clamped() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(dir.path(), "a").await?;
        let granted = a.set_foreground_site("personal", "example.com", 10, 5);
        assert!(granted.ok);
        let expires = granted.expires_at.unwrap();
        let lease = expires - crate::sync::now_ms();
        assert!((500..=1_000).contains(&lease), "lease {lease} not clamped");
        assert!(!a.set_foreground_site("personal", "other.com", 15_000, 4).ok);
        assert!(!a.clear_foreground_site("personal", 4).ok);
        assert!(
            a.transfers
                .lock()
                .unwrap()
                .is_foreground_site("personal", "example.com")
        );
        let cleared = a.clear_foreground_site("personal", 6);
        assert!(cleared.ok && cleared.site_key.is_none());
        // A delayed older request cannot resurrect the cleared lease.
        let late = a.set_foreground_site("personal", "example.com", 15_000, 5);
        assert!(!late.ok && late.site_key.is_none() && late.generation == 6);
        assert!(!a.clear_foreground_site("personal", 5).ok);
        assert!(
            !a.transfers
                .lock()
                .unwrap()
                .is_foreground_site("personal", "example.com")
        );
        assert!(a.set_foreground_site("personal", "other.com", 15_000, 7).ok);
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn sidecar_enables_sync_only_after_a_successful_join() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(&dir.path().join("a"), "a").await?;
        let path = dir.path().join("desktop");
        let (key, id) = load_or_create_node_identity(&path)?;
        let store = SyncStore::open(&path, id)?;
        let b = P2pNode::bind(key, store.clone(), "desktop".into(), true, true).await?;
        assert!(!b.is_enabled());
        assert!(b.create_pair_ticket(None).await.is_err());
        assert!(b.join_pair_ticket("invalid").await.is_err());
        assert!(!b.is_enabled());
        assert_eq!(store.setting("hosting_enabled").await?, None);

        let (code, _, _) = a.create_pair_ticket(None).await?;
        let mut received = store.subscribe_ops();
        b.join_pair_ticket(&code).await?;
        assert!(b.is_enabled());
        assert!(store.hosting_enabled(true).await?);
        write_cookie(&a.store, "joined.test").await?;
        timeout(Duration::from_secs(10), received.recv()).await??;
        assert!(b.is_connected(&a.node_id()).await);

        b.set_enabled(false).await?;
        assert!(b.join_pair_ticket(&code).await.is_err());
        assert!(!b.is_enabled());
        assert!(!store.hosting_enabled(true).await?);
        a.shutdown().await;
        b.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn sidecar_peer_command_does_not_open_headless_while_native_reconnects() -> Result<()> {
        use crate::browser::BrowserManager;
        use crate::protocol::{AppState, Hub, PeerServices};

        let dir = tempfile::tempdir()?;
        let (key, id) = load_or_create_node_identity(dir.path())?;
        let store = SyncStore::open(dir.path(), id)?;
        let p2p = P2pNode::bind(key, store.clone(), "desktop".into(), true, true).await?;
        let browser = BrowserManager::new(dir.path(), store.clone(), false);
        let services = PeerServices(AppState {
            hub: Hub::new(store.clone(), "desktop".into()),
            browser: browser.clone(),
            p2p: p2p.clone(),
            store,
            control_token_hash: Arc::new(blake3::hash(b"fixture")),
            port: 0,
            sidecar: true,
            started_at: 0,
        });
        for args in [
            serde_json::json!({ "target": "auto" }),
            serde_json::Value::Null,
        ] {
            let result = services
                .run_command(
                    "laptop".into(),
                    "personal".into(),
                    "browser_list_tabs".into(),
                    args,
                )
                .await;
            let (status, message) = crate::sync::api_err(result.unwrap_err());
            assert_eq!(status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
            assert!(message.contains("Executor Browse"), "{message}");
            assert!(browser.statuses().await.is_empty());
        }
        browser.shutdown().await;
        p2p.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_revocation_stops_writes_before_session_cleanup() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(&dir.path().join("a"), "a").await?;
        let b = loopback_peer(&dir.path().join("b"), "b").await?;
        let mut received = b.store.subscribe_ops();
        let (code, _, _) = a.create_pair_ticket(None).await?;
        b.join_pair_ticket(&code).await?;
        write_cookie(&a.store, "before.test").await?;
        timeout(Duration::from_secs(10), received.recv()).await??;

        // Hold the session registry so the asynchronous cleanup cannot run.
        // Drop the API call after the revocation commits, then write a new site.
        let active = a.active.lock().await;
        let peer = b.node_id();
        let outbox = active.get(&peer).unwrap().shared.outbox.clone();
        assert!(!outbox.is_closed());
        let mut events = a.store.subscribe_events();
        let revoker = a.clone();
        let request = tokio::spawn(async move { revoker.revoke_peer(&peer).await });
        timeout(Duration::from_secs(5), async {
            while !matches!(events.recv().await.unwrap(), StoreEvent::PeersChanged) {}
        })
        .await?;
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        write_cookie(&a.store, "after.test").await?;
        timeout(Duration::from_secs(5), async {
            while !outbox.is_closed() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        timeout(Duration::from_secs(5), async {
            while b.is_connected(&a.node_id()).await {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        assert!(matches!(
            received.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ));
        drop(active);
        a.shutdown().await;
        b.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn a_late_relay_operation_reaches_an_already_connected_peer() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source = SyncStore::open(&dir.path().join("source"), "source".into())?;
        let relay = loopback_peer(&dir.path().join("relay"), "relay").await?;
        let b = loopback_peer(&dir.path().join("b"), "b").await?;
        let mut received = b.store.subscribe_ops();
        let (code, _, _) = relay.create_pair_ticket(None).await?;
        b.join_pair_ticket(&code).await?;
        write_cookie(&relay.store, "ready.test").await?;
        timeout(Duration::from_secs(10), received.recv()).await??;
        let session = relay.active.lock().await[&b.node_id()].session_id;
        write_cookie(&source, "one.test").await?;
        write_cookie(&source, "two.test").await?;
        let ops = source
            .ops_since(vec!["personal".into()], Cursors::new(), 10)
            .await?;
        assert_eq!(ops.len(), 2);
        // File transfers can delay an earlier operation from the same origin.
        for op in ops.into_iter().rev() {
            let seq = op.origin_seq;
            relay.store.apply_remote_op(op).await?;
            let forwarded = timeout(Duration::from_secs(3), received.recv()).await??;
            assert_eq!(forwarded.origin_seq, seq);
        }
        assert_eq!(relay.active.lock().await[&b.node_id()].session_id, session);
        assert_eq!(
            b.store.my_cursors(vec!["personal".into()]).await?["personal"]["source"],
            2
        );
        relay.shutdown().await;
        b.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn a_lagged_live_feed_resyncs_from_acked_cursors_on_the_same_connection() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = loopback_peer(&dir.path().join("a"), "a").await?;
        let b = loopback_peer(&dir.path().join("b"), "b").await?;
        let mut received = b.store.subscribe_ops();
        let (code, _, _) = a.create_pair_ticket(None).await?;
        b.join_pair_ticket(&code).await?;
        write_cookie(&a.store, "ready.test").await?;
        timeout(Duration::from_secs(10), received.recv()).await??;
        let session = a.active.lock().await[&b.node_id()].session_id;

        // Keep the single-threaded network runtime parked while another thread
        // commits a real edit and fills the broadcast queue with unrelated ops.
        let store = a.store.clone();
        std::thread::spawn(move || -> Result<()> {
            tokio::runtime::Builder::new_current_thread()
                .build()?
                .block_on(async {
                    write_cookie(&store, "missed.test").await?;
                    store
                        .write(|_, _, fx| {
                            fx.ops.extend((1..=4097).map(|origin_seq| SyncOp {
                                vault_id: "other".into(),
                                origin_node: "other".into(),
                                origin_seq,
                                hlc: origin_seq,
                                kind: "fixture".into(),
                                item_key: String::new(),
                                payload: Value::Null,
                                tombstone: false,
                            }));
                            Ok(())
                        })
                        .await
                })
        })
        .join()
        .unwrap()?;
        timeout(Duration::from_secs(15), async {
            loop {
                if b.store
                    .bundle_view("personal".into(), "missed.test".into())
                    .await?
                    .is_some()
                {
                    return Ok::<_, anyhow::Error>(());
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await??;
        // Replayed from the peer's acknowledged cursors, without a reconnect.
        assert_eq!(a.session_id(&b.node_id()).await, Some(session));
        a.shutdown().await;
        b.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn delayed_cleanup_cannot_remove_a_new_pairing() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a_dir = dir.path().join("a");
        let b_dir = dir.path().join("b");
        let a = SyncStore::open(&a_dir, "alpha".into())?;
        let b = SyncStore::open(&b_dir, "bravo".into())?;
        a.create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        let peer = |name: &str| PairingPeer {
            node_id: name.into(),
            name: name.into(),
            addr_json: String::new(),
            role: "headless".into(),
        };
        for ids in [vec!["personal".into(), "work".into()], vec!["work".into()]] {
            let (_, secret) = a.create_pair_ticket(ids.clone(), 60_000).await?;
            let keys = a
                .accept_pairing(peer("bravo"), secret.clone())
                .await?
                .unwrap();
            b.join_pairing(peer("alpha"), secret, keys).await?;
            if ids.len() == 2 {
                assert!(a.revoke_peer("bravo").await?);
            }
        }
        // Resume the first revoke after both ends have stored the fresh pairing.
        a.forget_peer("bravo".into()).await?;
        drop((a, b));
        let a = SyncStore::open(&a_dir, "alpha".into())?;
        let b = SyncStore::open(&b_dir, "bravo".into())?;
        assert_eq!(a.granted_vaults("bravo").await?, ["work"]);
        assert_eq!(b.granted_vaults("alpha").await?, ["work"]);
        Ok(())
    }
}
