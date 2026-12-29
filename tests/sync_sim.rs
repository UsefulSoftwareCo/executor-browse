//! Deterministic 3-peer fault-injection simulation and convergence oracle for peer sync.
//!
//! [`SimCluster`] runs three real [`SyncStore`]s (`mac`, `iphone`, `minisforum`) paired with the
//! real pairing calls, so every op goes through real encryption, grants, SQLite transactions,
//! `transfer_jobs` and the sweep fence. Peer sessions are simulated: a virtual clock, an event
//! heap ordered by `(at_ms, seq)` and a [`LinkModel`] per pair replace the sockets, while the
//! session logic drives the real [`Transfers`], [`ManifestAssembler`] and [`DrrScheduler`].
//! Nothing here iterates a `HashMap` or reads a wall clock to make a decision, so a schedule
//! replays exactly.
//!
//! [`SimCluster::assert_converged`] is the oracle: identical heads, conflicts, deletions and
//! byte-for-byte OPFS content against [`GroundTruth`], `minisforum` isolation, clean transfer
//! state and no orphaned blocks. A failure prints the schedule and a per-peer state dump.
//!
//! Protocol modes of a peer:
//! - `V1Legacy` advertises no capabilities: canonical ops, `WantBlocks` and `BlockBatch`.
//! - `V2Negotiated` advertises everything: compact refs, typed block replies, priority, lineage.
//! - `V2RecvOnly` advertises everything and accepts compact ops, but only ever emits canonical
//!   ones (a staged-rollout receiver).

// Peers are indices into `NODES` and into the cluster's own tables throughout.
#![allow(clippy::needless_range_loop)]

use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet, BinaryHeap, VecDeque},
    fmt::Write as _,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::json;
use squishy::{
    agents::Principal,
    blocks::{BLOCK_SIZE, BlockFaultOp, BlockReadError, FileManifest, compute_root_hash},
    bundles::{
        BundleLineage, ClientBundle, OpfsRef, OriginState, SiteBundle, Stamp, bundle_op_blocks,
    },
    items::{BookmarkItem, ItemKind},
    sync::{
        ApplyResult, Cursors, JobCompletion, JobRole, OP_COMPACTED, OP_SITE_BUNDLE, PairingPeer,
        Source, SyncOp, SyncStore, SyncedCookie,
    },
    transfer::{
        BLOCK_REQUEST_MAX_HASHES, BlockError, BlockFailure, DRR_QUANTUM, DrrScheduler, FlowKey,
        ForegroundTarget, Frame, JobId, JobState, Lane, LinkCaps, MANIFEST_SEGMENT_BLOCKS,
        ManifestAssembler, ManifestFailure, ManifestOutcome, ManifestSegment, ManifestWant,
        PeerKey, PendingOp, RETRY_CAP_MS, SERVE_QUEUE_MAX, SyncCounters, Transfers, WireOp,
        compact_site_op, reconstruct_site_op, segment_manifest,
    },
};
use tear_pbt::prelude::*;

// ---------------------------------------------------------------------------------------------
// Topology
// ---------------------------------------------------------------------------------------------

const MAC: usize = 0;
const IPHONE: usize = 1;
const MINI: usize = 2;
const NODES: [&str; 3] = ["mac", "iphone", "minisforum"];
const ROLES: [&str; 3] = ["interactive", "interactive", "headless"];
const PERSONAL: &str = "personal";
const WORK: &str = "work";
const VAULTS: [&str; 2] = [PERSONAL, WORK];
const SITES: [&str; 3] = ["example.com", "example.org", "example.net"];
const PAIRS: [(usize, usize); 3] = [(MAC, IPHONE), (MAC, MINI), (IPHONE, MINI)];

/// Replica groups: who is meant to hold the same copy of a vault. `minisforum` has its own
/// `personal`, with its own key, that it shares with nobody.
const GROUP_PERSONAL: usize = 0;
const GROUP_WORK: usize = 1;
const GROUP_MINI_PERSONAL: usize = 2;

fn group_of(peer: usize, vault: &str) -> usize {
    match (peer, vault) {
        (MINI, PERSONAL) => GROUP_MINI_PERSONAL,
        (_, PERSONAL) => GROUP_PERSONAL,
        _ => GROUP_WORK,
    }
}

/// What `from` grants `to` in the reference topology.
fn topology_grants(from: usize, to: usize) -> Vec<&'static str> {
    if from == MINI || to == MINI {
        vec![WORK]
    } else {
        vec![PERSONAL, WORK]
    }
}

fn origin_of(site: &str) -> String {
    format!("https://app.{site}")
}

fn vault_ix(vault: &str) -> u32 {
    VAULTS.iter().position(|v| *v == vault).unwrap_or(9) as u32
}

/// How long a session survives a partition before both ends give up on it.
const IDLE_TIMEOUT_MS: u64 = 15_000;
/// Dial delay after a session ends or a peer comes back.
const RECONNECT_MS: u64 = 500;
/// How long a peer takes to notice that the other end was killed.
const PEER_LOST_MS: u64 = 3_000;
/// A stalled Space is given fresh attempts this long after it stalled.
const REVIVE_MS: u64 = RETRY_CAP_MS;
const V1_BLOCK_BATCH: usize = 256;
const V1_OPS_PER_FRAME: usize = 25;
const V1_FRAME_TARGET_BYTES: usize = 1_000_000;
const TRACE_LINES: usize = 160;
const DEVICE: &str = "sim-client";

// ---------------------------------------------------------------------------------------------
// Deterministic randomness and page content
// ---------------------------------------------------------------------------------------------

fn splitmix(x: u64) -> u64 {
    let mut z = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

fn mix(a: u64, b: u64) -> u64 {
    splitmix(a ^ splitmix(b).rotate_left(23))
}

struct SimRng(u64);

impl SimRng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        splitmix(self.0)
    }

    fn below(&mut self, n: u64) -> u64 {
        if n == 0 { 0 } else { self.next() % n }
    }

    /// True `pct` times in 100. Draws nothing at 0, so a fault-free link stays on the same
    /// random stream whatever its other settings.
    fn pct(&mut self, pct: u8) -> bool {
        pct > 0 && self.below(100) < u64::from(pct)
    }
}

/// `len` incompressible bytes fixed by `key`.
fn page_bytes(key: u64, len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(len + 8);
    let mut state = key;
    while out.len() < len {
        state = splitmix(state);
        out.extend_from_slice(&state.to_le_bytes());
    }
    out.truncate(len);
    out
}

/// `len` incompressible bytes: page `i` depends only on `(seed, i)`.
fn random_bytes(seed: u64, len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(len);
    let mut page = 0u64;
    while out.len() < len {
        let take = (len - out.len()).min(BLOCK_SIZE);
        out.extend_from_slice(&page_bytes(mix(seed, page), take));
        page += 1;
    }
    out
}

fn hash_hex(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

// ---------------------------------------------------------------------------------------------
// Content model
// ---------------------------------------------------------------------------------------------

/// The bytes of one OPFS file.
#[derive(Clone, Debug)]
enum FileSpec {
    Bytes(Arc<Vec<u8>>),
    /// `pages` pages, the last one `tail` bytes long. With `pool > 0` each page is one of `pool`
    /// shared pages, so many hashes are backed by few blocks; with `pool == 0` every page is
    /// unique.
    Pooled {
        seed: u64,
        pages: u32,
        tail: u32,
        pool: u32,
    },
}

const POOL_DOMAIN: u64 = 0x504F_4F4C_5F50_4147;

impl FileSpec {
    fn page(&self, index: u32) -> Vec<u8> {
        match self {
            FileSpec::Bytes(bytes) => {
                let start = index as usize * BLOCK_SIZE;
                bytes[start..(start + BLOCK_SIZE).min(bytes.len())].to_vec()
            }
            FileSpec::Pooled {
                seed,
                pages,
                tail,
                pool,
            } => {
                let slot = mix(*seed, u64::from(index));
                let key = if *pool == 0 {
                    slot
                } else {
                    mix(POOL_DOMAIN, slot % u64::from(*pool))
                };
                let len = if index + 1 == *pages {
                    *tail as usize
                } else {
                    BLOCK_SIZE
                };
                page_bytes(key, len)
            }
        }
    }

    fn pages(&self) -> u32 {
        match self {
            FileSpec::Bytes(bytes) => bytes.len().div_ceil(BLOCK_SIZE) as u32,
            FileSpec::Pooled { pages, .. } => *pages,
        }
    }

    fn size(&self) -> u64 {
        match self {
            FileSpec::Bytes(bytes) => bytes.len() as u64,
            FileSpec::Pooled { pages, tail, .. } => {
                u64::from(pages.saturating_sub(1)) * BLOCK_SIZE as u64
                    + if *pages == 0 { 0 } else { u64::from(*tail) }
            }
        }
    }
}

/// A file with its manifest. Two entries are the same content when their roots are.
#[derive(Clone, Debug)]
struct FileEntry {
    spec: FileSpec,
    size: u64,
    root: String,
    blocks: Arc<Vec<String>>,
}

impl PartialEq for FileEntry {
    fn eq(&self, other: &Self) -> bool {
        self.root == other.root && self.size == other.size
    }
}

impl Eq for FileEntry {}

impl FileEntry {
    fn new(spec: FileSpec) -> Self {
        // A pooled page is hashed once however often the file repeats it.
        let mut pool_hashes: BTreeMap<u64, String> = BTreeMap::new();
        let pages = spec.pages();
        let blocks: Vec<String> = (0..pages)
            .map(|i| match &spec {
                FileSpec::Pooled { seed, pool, .. } if *pool > 0 && i + 1 < pages => {
                    let slot = mix(*seed, u64::from(i)) % u64::from(*pool);
                    pool_hashes
                        .entry(slot)
                        .or_insert_with(|| hash_hex(&spec.page(i)))
                        .clone()
                }
                _ => hash_hex(&spec.page(i)),
            })
            .collect();
        let size = spec.size();
        Self {
            root: compute_root_hash(&blocks, size),
            size,
            blocks: Arc::new(blocks),
            spec,
        }
    }

    fn bytes(bytes: Vec<u8>) -> Self {
        Self::new(FileSpec::Bytes(Arc::new(bytes)))
    }

    fn manifest(&self) -> FileManifest {
        FileManifest {
            total_size: self.size,
            block_size: BLOCK_SIZE,
            blocks: self.blocks.to_vec(),
            root_hash: self.root.clone(),
        }
    }

    /// The whole file. Only for files small enough to hold in memory.
    fn materialize(&self) -> Vec<u8> {
        match &self.spec {
            FileSpec::Bytes(bytes) => bytes.to_vec(),
            spec => (0..spec.pages()).flat_map(|i| spec.page(i)).collect(),
        }
    }
}

/// Everything one site holds in one version: the unit the store versions and replicates.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct SiteContent {
    cookies: BTreeMap<String, String>,
    session_cookies: BTreeSet<String>,
    /// Same cookie name in distinct top-level storage partitions.
    embedded: BTreeMap<String, String>,
    indexed_db: Vec<serde_json::Value>,
    local_storage: BTreeMap<String, String>,
    files: BTreeMap<String, FileEntry>,
}

fn cookie(site: &str, name: &str, value: &str) -> SyncedCookie {
    serde_json::from_value(json!({
        "name": name,
        "value": value,
        "domain": format!("app.{site}"),
        "httpOnly": true,
    }))
    .expect("cookie json")
}

impl SiteContent {
    /// The bundle a client would push for this content. A pure function of the content, so
    /// equal content is an equal bundle.
    fn client_bundle(&self, site: &str) -> ClientBundle {
        let origin = origin_of(site);
        ClientBundle {
            preserve_origins: false,
            preserve_session_cookies: vec![],
            cookies: self
                .cookies
                .iter()
                .map(|(name, value)| {
                    let mut c = cookie(site, name, value);
                    c.session = self.session_cookies.contains(name);
                    c
                })
                .chain(self.embedded.iter().map(|(partition, value)| {
                    let mut c = cookie(site, "embedded", value);
                    c.secure = true;
                    c.partition_key = Some(squishy::sync::PartitionKey {
                        top_level_site: Some(partition.clone()),
                        has_cross_site_ancestor: Some(true),
                    });
                    c
                }))
                .collect(),
            origins: if self.local_storage.is_empty() && self.indexed_db.is_empty() {
                vec![]
            } else {
                vec![OriginState {
                    origin: origin.clone(),
                    local_storage: json!(self.local_storage),
                    indexed_db: json!(self.indexed_db),
                    ..Default::default()
                }]
            },
            opfs_manifests: self
                .files
                .iter()
                .map(|(path, file)| OpfsRef {
                    origin: origin.clone(),
                    path: path.clone(),
                    last_modified: 1,
                    root_hash: file.root.clone(),
                    size: file.size,
                })
                .collect(),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Ground truth
// ---------------------------------------------------------------------------------------------

struct VersionRec {
    parent: Stamp,
    resolves: Vec<Stamp>,
    content: Arc<SiteContent>,
}

/// What a fully connected replica group must hold for one site.
#[derive(Debug)]
struct Expected {
    head: Stamp,
    /// Every surviving version except the head.
    open: BTreeSet<Stamp>,
    /// `open` without the versions hidden as same-parent duplicates.
    visible: BTreeSet<Stamp>,
}

/// Every version any peer ever authored, with its content and lineage. The expected state of a
/// site is a pure function of this: the head is the largest version no other version descends
/// from, and every other such version is an open conflict.
#[derive(Default)]
struct GroundTruth {
    versions: BTreeMap<(usize, String), BTreeMap<Stamp, VersionRec>>,
    /// Every block hash authored into each replica group.
    blocks: [BTreeSet<String>; 3],
    /// `(group, bookmark id) -> titles ever written`.
    bookmark_titles: BTreeMap<(usize, String), BTreeSet<String>>,
    bookmark_deleted: BTreeSet<(usize, String)>,
}

impl GroundTruth {
    fn record(
        &mut self,
        group: usize,
        site: &str,
        stamp: Stamp,
        parent: Stamp,
        resolves: Vec<Stamp>,
        content: Arc<SiteContent>,
    ) {
        for file in content.files.values() {
            self.blocks[group].extend(file.blocks.iter().cloned());
        }
        self.versions
            .entry((group, site.to_string()))
            .or_default()
            .insert(
                stamp,
                VersionRec {
                    parent,
                    resolves,
                    content,
                },
            );
    }

    fn content(&self, group: usize, site: &str, stamp: &Stamp) -> Option<Arc<SiteContent>> {
        self.versions
            .get(&(group, site.to_string()))?
            .get(stamp)
            .map(|v| v.content.clone())
    }

    /// Strict ancestors of `stamp` along parent and resolve edges.
    fn ancestors(&self, group: usize, site: &str, stamp: &Stamp) -> BTreeSet<Stamp> {
        let mut seen = BTreeSet::new();
        let Some(versions) = self.versions.get(&(group, site.to_string())) else {
            return seen;
        };
        let mut stack = vec![stamp.clone()];
        while let Some(at) = stack.pop() {
            let Some(version) = versions.get(&at) else {
                continue;
            };
            for up in std::iter::once(&version.parent).chain(&version.resolves) {
                if !up.is_root() && seen.insert(up.clone()) {
                    stack.push(up.clone());
                }
            }
        }
        seen
    }

    fn sites(&self, group: usize) -> Vec<String> {
        self.versions
            .keys()
            .filter(|(g, _)| *g == group)
            .map(|(_, site)| site.clone())
            .collect()
    }

    fn expected(&self, group: usize, site: &str) -> Option<Expected> {
        let versions = self.versions.get(&(group, site.to_string()))?;
        let mut covered = BTreeSet::new();
        for stamp in versions.keys() {
            covered.extend(self.ancestors(group, site, stamp));
        }
        let survivors: Vec<&Stamp> = versions.keys().filter(|s| !covered.contains(*s)).collect();
        let head = (*survivors.iter().max()?).clone();
        let open: BTreeSet<Stamp> = survivors
            .iter()
            .filter(|s| ***s != head)
            .map(|s| (*s).clone())
            .collect();
        let visible = open
            .iter()
            .filter(|m| {
                !survivors.iter().any(|n| {
                    *n > *m
                        && versions[*n].parent == versions[*m].parent
                        && versions[*n].content == versions[*m].content
                })
            })
            .cloned()
            .collect();
        Some(Expected {
            head,
            open,
            visible,
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
struct WireBlock {
    hash: String,
    /// Base64 of the gzip of the page, as the legacy protocol sends it.
    data_b64: String,
}

/// Everything a session sends after its handshake. Frames are this, as JSON, so the byte counts
/// the link and the outbound scheduler see are those of a real encoding.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Msg {
    // Legacy dialect.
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
        applied_cursors: Cursors,
    },
    // Negotiated dialect.
    Ops {
        ops: Vec<WireOp>,
    },
    ManifestRequest {
        request_id: u64,
        vault_id: String,
        wants: Vec<ManifestWant>,
        /// 1 when a site the requester has in the foreground waits for one of them.
        priority: u8,
    },
    ManifestPart {
        request_id: u64,
        vault_id: String,
        segment: ManifestSegment,
    },
    ManifestDone {
        request_id: u64,
        vault_id: String,
        failed: Vec<ManifestFailure>,
    },
    BlockRequest {
        request_id: u64,
        vault_id: String,
        hashes: Vec<String>,
        max_bytes: u32,
        timeout_ms: u32,
        priority: u8,
    },
    Block {
        request_id: u64,
        vault_id: String,
        hash: String,
        data_b64: String,
    },
    BlockDone {
        request_id: u64,
        vault_id: String,
        failed: Vec<BlockFailure>,
    },
    BlockCancel {
        request_id: u64,
    },
    OpRequest {
        vault_id: String,
        origin_node: String,
        origin_seq: i64,
    },
    OpReply {
        vault_id: String,
        origin_node: String,
        origin_seq: i64,
        op: Option<SyncOp>,
    },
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
    Priority {
        targets: Vec<ForegroundTarget>,
    },
}

impl Msg {
    fn name(&self) -> &'static str {
        match self {
            Msg::SyncOps { .. } => "sync_ops",
            Msg::WantBlocks { .. } => "want_blocks",
            Msg::BlockBatch { .. } => "block_batch",
            Msg::Ack { .. } => "ack",
            Msg::Ops { .. } => "ops",
            Msg::ManifestRequest { .. } => "manifest_request",
            Msg::ManifestPart { .. } => "manifest_part",
            Msg::ManifestDone { .. } => "manifest_done",
            Msg::BlockRequest { .. } => "block_request",
            Msg::Block { .. } => "block",
            Msg::BlockDone { .. } => "block_done",
            Msg::BlockCancel { .. } => "block_cancel",
            Msg::OpRequest { .. } => "op_request",
            Msg::OpReply { .. } => "op_reply",
            Msg::WantLineage { .. } => "want_lineage",
            Msg::Lineage { .. } => "lineage",
            Msg::Priority { .. } => "priority",
        }
    }

    /// The vault a frame carries data of, for the isolation check on the wire.
    fn vault(&self) -> Option<&str> {
        match self {
            Msg::SyncOps { ops } => ops.first().map(|op| op.vault_id.as_str()),
            Msg::Ops { ops } => ops.first().map(|op| op.op().vault_id.as_str()),
            Msg::WantBlocks { vault_id, .. }
            | Msg::BlockBatch { vault_id, .. }
            | Msg::ManifestRequest { vault_id, .. }
            | Msg::ManifestPart { vault_id, .. }
            | Msg::ManifestDone { vault_id, .. }
            | Msg::BlockRequest { vault_id, .. }
            | Msg::Block { vault_id, .. }
            | Msg::BlockDone { vault_id, .. }
            | Msg::OpRequest { vault_id, .. }
            | Msg::OpReply { vault_id, .. }
            | Msg::WantLineage { vault_id, .. }
            | Msg::Lineage { vault_id, .. } => Some(vault_id),
            Msg::Ack { .. } | Msg::BlockCancel { .. } | Msg::Priority { .. } => None,
        }
    }
}

fn b64_encode(raw: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(raw)
}

fn b64_decode(text: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(text).ok()
}

fn gz_encode(raw: &[u8]) -> String {
    use std::io::Write;
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    enc.write_all(raw).expect("gzip");
    b64_encode(&enc.finish().expect("gzip"))
}

fn gz_decode(text: &str) -> Option<Vec<u8>> {
    use std::io::Read;
    let gz = b64_decode(text)?;
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(&gz[..])
        .read_to_end(&mut out)
        .ok()?;
    Some(out)
}

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

/// One pair's link, the same in both directions. Ops, manifests and control frames travel on a
/// reliable ordered stream; each block reply is a stream of its own.
#[derive(Clone, Copy, Debug)]
struct LinkModel {
    bandwidth_bps: u64,
    rtt_ms: u64,
    jitter_ms: u64,
    /// Chance a frame is lost and retransmitted, which delays it by two round trips.
    loss_pct: u8,
    /// Chance a block frame is held back long enough to land behind later ones.
    reorder_pct: u8,
    /// Chance a block reply stream is reset at a frame, losing the rest of that reply.
    stream_reset_pct: u8,
    /// Chance, in parts per 10,000 frames, that the whole connection drops.
    conn_drop_per_10k: u16,
}

impl LinkModel {
    const fn lan() -> Self {
        Self {
            bandwidth_bps: 200_000_000,
            rtt_ms: 2,
            jitter_ms: 0,
            loss_pct: 0,
            reorder_pct: 0,
            stream_reset_pct: 0,
            conn_drop_per_10k: 0,
        }
    }

    const fn wifi() -> Self {
        Self {
            bandwidth_bps: 20_000_000,
            rtt_ms: 20,
            jitter_ms: 6,
            loss_pct: 1,
            reorder_pct: 5,
            stream_reset_pct: 0,
            conn_drop_per_10k: 0,
        }
    }

    const fn mobile() -> Self {
        Self {
            bandwidth_bps: 2_000_000,
            rtt_ms: 90,
            jitter_ms: 40,
            loss_pct: 3,
            reorder_pct: 15,
            stream_reset_pct: 1,
            conn_drop_per_10k: 0,
        }
    }

    const fn lossy() -> Self {
        Self {
            bandwidth_bps: 4_000_000,
            rtt_ms: 60,
            jitter_ms: 50,
            loss_pct: 10,
            reorder_pct: 40,
            stream_reset_pct: 4,
            conn_drop_per_10k: 30,
        }
    }

    const fn with_bandwidth(mut self, bps: u64) -> Self {
        self.bandwidth_bps = bps;
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Arbitrary)]
enum ProtoMode {
    V1Legacy,
    #[arbitrary(weight = 3)]
    V2Negotiated,
    V2RecvOnly,
}

impl ProtoMode {
    fn caps(self) -> Vec<String> {
        match self {
            ProtoMode::V1Legacy => vec![],
            ProtoMode::V2Negotiated | ProtoMode::V2RecvOnly => LinkCaps::all_caps(),
        }
    }
}

/// Bytes and frames one direction of a pair carried, across every session it had.
#[derive(Clone, Debug, Default)]
struct LinkStats {
    /// Bytes written per lane: control, meta, data.
    lane_bytes: [u64; 3],
    /// Meta and data bytes written while both lanes had frames waiting.
    contended_bytes: [u64; 2],
    frames: BTreeMap<&'static str, u64>,
    /// Largest op frame, and how ops travelled.
    max_op_frame: usize,
    compact_ops: u64,
    canonical_ops: u64,
    /// When the last page of each vault was written to the wire.
    last_block_tx_ms: BTreeMap<String, u64>,
    blocks_tx: u64,
    /// The last committed sequence acknowledged back to this link's original sender.
    applied_ack: BTreeMap<String, i64>,
    retransmits: u64,
    delayed_blocks: u64,
    dropped_blocks: u64,
    sessions: u64,
    negotiated: Vec<LinkCaps>,
}

// ---------------------------------------------------------------------------------------------
// Fault injection
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Arbitrary)]
enum ReadFault {
    Missing,
    Corrupt,
    Eio,
}

const ENOSPC: i32 = 28;
const EIO: i32 = 5;

/// Pauses a garbage-collection sweep after its keep set is fixed and before it unlinks anything.
struct RetainGate {
    entered: tokio::sync::mpsc::UnboundedSender<()>,
    release: std::sync::mpsc::Receiver<()>,
}

/// What a peer's disk does wrong. It outlives restarts: the hook is installed again on reopen.
#[derive(Default)]
struct FaultState {
    /// The next `write_fail` block writes fail with `write_errno`.
    write_fail: u32,
    write_errno: i32,
    /// The next `serve_fail` reads made to serve a peer fail as `serve_kind`.
    serve_fail: u32,
    serve_kind: Option<ReadFault>,
    /// A block is being read for a peer right now.
    serving: bool,
    retain_gate: Option<RetainGate>,
    retain_fail: bool,
    writes_failed: u64,
    reads_failed: u64,
}

type Faults = Arc<Mutex<FaultState>>;

fn install_fault_hook(store: &SyncStore, faults: &Faults) {
    let faults = faults.clone();
    store.blocks().set_fault_hook(Some(Arc::new(move |op| {
        let mut state = faults.lock().unwrap_or_else(|e| e.into_inner());
        match op {
            BlockFaultOp::Write { .. } if state.write_fail > 0 => {
                state.write_fail -= 1;
                state.writes_failed += 1;
                Err(std::io::Error::from_raw_os_error(state.write_errno).into())
            }
            BlockFaultOp::Read { .. } if state.serving && state.serve_fail > 0 => {
                state.serve_fail -= 1;
                state.reads_failed += 1;
                match state.serve_kind.unwrap_or(ReadFault::Missing) {
                    ReadFault::Missing => Err(BlockReadError::Missing.into()),
                    ReadFault::Corrupt => Err(BlockReadError::Corrupt.into()),
                    ReadFault::Eio => Err(std::io::Error::from_raw_os_error(EIO).into()),
                }
            }
            BlockFaultOp::Retain { .. } => {
                let gate = state.retain_gate.take();
                let fail = std::mem::take(&mut state.retain_fail);
                drop(state);
                if let Some(gate) = gate {
                    let _ = gate.entered.send(());
                    let _ = gate.release.recv();
                }
                if fail {
                    return Err(std::io::Error::from_raw_os_error(EIO).into());
                }
                Ok(())
            }
            _ => Ok(()),
        }
    })));
}

/// The state boundaries a peer can be killed at.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum KillPoint {
    /// The op was announced and its `transfer_jobs` row persisted; nothing was requested yet.
    AfterAnnounced,
    /// A manifest segment arrived and more are to come.
    MidManifestFetch,
    /// The first page of the transfer is on disk.
    AfterFirstPage,
    /// Some pages of a request window are on disk and others are still in flight.
    MidBlockWindow,
    /// Every page is on disk and the op is not committed.
    AllPagesPreCommit,
    /// The op is committed and no `Ack` was sent.
    PostCommitPreAck,
    /// A sweep fixed its keep set and has not unlinked anything.
    MidGcSweep,
    /// The iOS foreground window ran out.
    ForegroundWindowExpiry,
}

struct KillArm {
    point: KillPoint,
    /// Checkpoints to let pass first.
    skip: u32,
    down_ms: u64,
    torn: bool,
}

// ---------------------------------------------------------------------------------------------
// Peers and sessions
// ---------------------------------------------------------------------------------------------

struct ServeJob {
    request_id: u64,
    vault: String,
    hashes: VecDeque<String>,
    failed: Vec<BlockFailure>,
    priority: bool,
    legacy: bool,
}

/// One end of a peer session.
struct Session {
    id: u64,
    caps: LinkCaps,
    /// This end sends compact ops.
    emit_refs: bool,
    /// What this end granted the peer when the session opened. A change ends the session.
    local_vaults: Vec<String>,
    shared: BTreeSet<String>,
    outbox: DrrScheduler,
    tx_busy: bool,
    /// Arrival time of the last frame on the ordered stream, and on each block reply stream.
    ordered_arrival_ms: u64,
    flow_arrival_ms: BTreeMap<u64, u64>,
    reset_flows: BTreeSet<u64>,
    /// What the peer has been sent, starting from the cursors it reported.
    sent: Cursors,
    initial_remote: Cursors,
    catching_up: bool,
    ops_rx: tokio::sync::broadcast::Receiver<SyncOp>,
    backlog: VecDeque<SyncOp>,
    serve: VecDeque<ServeJob>,
    remote_foreground: Vec<ForegroundTarget>,
    sent_foreground: Option<Vec<ForegroundTarget>>,
    /// Legacy `WantBlocks` still waiting for pages: `request -> (vault, hashes)`.
    legacy_requests: BTreeMap<u64, (String, BTreeSet<String>)>,
    lineage_asked: BTreeSet<(String, String, Vec<Stamp>)>,
}

/// A compact op waiting for its manifests. It is not persisted and commits nothing.
struct PendingRef {
    pending: PendingOp,
    from: usize,
    session: u64,
    /// Roots whose manifests are still being fetched.
    unknown: BTreeSet<String>,
}

/// Everything a kill takes away.
struct PeerRt {
    store: SyncStore,
    transfers: Transfers,
    manifests: ManifestAssembler,
    pending_refs: BTreeMap<JobId, PendingRef>,
    sessions: BTreeMap<usize, Session>,
    /// Sessions each job is scheduled on as a source of pages.
    job_sources: BTreeMap<JobId, BTreeSet<u64>>,
    /// Sessions that announced each op in this life: those peers hold its pages.
    announcers: BTreeMap<JobId, BTreeSet<u64>>,
    stall_handled: BTreeSet<JobId>,
    revive_pending: BTreeSet<String>,
    timer_at: Option<u64>,
    jobs_dirty: bool,
    heads_dirty: bool,
    progress_at: BTreeMap<JobId, u64>,
    /// Vaults that stored a page since their jobs' progress was last recorded.
    progressed: BTreeSet<String>,
    /// How often in a row each job's commit found bad pages, and the jobs given up on.
    bad_commits: BTreeMap<JobId, u32>,
    abandoned: BTreeSet<JobId>,
}

#[derive(Clone, Debug, Default)]
struct PeerStats {
    kills: u64,
    restarts: u64,
    torn_pages: u64,
    jobs_completed: u64,
    jobs_revoked: u64,
    rechecks: u64,
    pages_stored: u64,
    pages_repaired: u64,
    write_failures: u64,
    unsolicited: u64,
    forbidden: u64,
    gc_runs: u64,
    gc_removed: u64,
    edits: u64,
    edits_rejected: u64,
    op_requests: u64,
    lineage_requests: u64,
    cursor_regressions: u64,
    target_switches: u64,
    max_site_jobs: usize,
    manifests_resolved: u64,
    manifest_segments: u64,
    manifest_fallbacks: u64,
}

struct Peer {
    dir: PathBuf,
    mode: ProtoMode,
    faults: Faults,
    rt: Option<PeerRt>,
    /// Bumped by every restart, so events scheduled for an earlier life are dropped.
    life: u64,
    /// What this peer grants each other peer. The simulation makes every grant change, so this
    /// mirrors `peer_vaults` exactly.
    grants: BTreeMap<usize, BTreeSet<String>>,
    foreground: Option<ForegroundTarget>,
    last_heads: BTreeMap<(String, String), Stamp>,
    /// When each head was first seen here: `(vault, site, stamp) -> ms`.
    first_seen: BTreeMap<(String, String, Stamp), u64>,
    /// The last page written for a transfer that has not committed, which a power loss can tear.
    torn_candidate: Option<(String, String)>,
    /// Cursors to report lower at the next handshake, so the peer announces an op again.
    cursor_regress: BTreeMap<(String, String), i64>,
    /// Scheduler counters of earlier lives.
    counters: BTreeMap<String, SyncCounters>,
    stats: PeerStats,
}

#[derive(Clone, Debug)]
struct SimConfig {
    seed: u64,
    modes: [ProtoMode; 3],
    /// Link of each pair, in [`PAIRS`] order.
    links: [LinkModel; 3],
    /// Scheduler parking threshold; small values park jobs with small files.
    needed_cap: usize,
    /// Blocks per manifest segment (0 = the protocol default).
    segment_blocks: usize,
    /// Least virtual time between two progress checkpoints of one job.
    progress_interval_ms: u64,
    /// Sweep every vault right after a restart, before any transfer resumes.
    gc_on_restart: bool,
    /// Bytes per `write_opfs_chunk` call when a file is uploaded.
    upload_chunk: usize,
    /// Most events one wait for quiet may run: a cluster that never settles fails here.
    max_events: u64,
}

impl Default for SimConfig {
    fn default() -> Self {
        Self {
            seed: 1,
            modes: [ProtoMode::V2Negotiated; 3],
            links: [LinkModel::lan(); 3],
            needed_cap: squishy::transfer::NEEDED_MAX_PER_SPACE,
            segment_blocks: 0,
            progress_interval_ms: 0,
            gc_on_restart: true,
            upload_chunk: 256 * 1024,
            max_events: 400_000,
        }
    }
}

#[derive(Debug)]
enum Ev {
    TxDone {
        from: usize,
        to: usize,
        session: u64,
    },
    Deliver {
        from: usize,
        to: usize,
        session: u64,
        bytes: Vec<u8>,
    },
    Timer {
        peer: usize,
        life: u64,
        at: u64,
    },
    Connect {
        a: usize,
        b: usize,
    },
    PeerLost {
        peer: usize,
        lost: usize,
        session: u64,
    },
    IdleTimeout {
        a: usize,
        b: usize,
        session: u64,
    },
    Kill {
        peer: usize,
        torn: bool,
        down_ms: Option<u64>,
        plan: u64,
        point: KillPoint,
    },
    Restart {
        peer: usize,
        plan: u64,
    },
    Revive {
        peer: usize,
        life: u64,
        vault: String,
    },
}

struct SimEvent {
    at_ms: u64,
    seq: u64,
    ev: Ev,
}

impl PartialEq for SimEvent {
    fn eq(&self, other: &Self) -> bool {
        (self.at_ms, self.seq) == (other.at_ms, other.seq)
    }
}

impl Eq for SimEvent {}

impl PartialOrd for SimEvent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SimEvent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.at_ms, self.seq).cmp(&(other.at_ms, other.seq))
    }
}

/// What a restarted peer holds before any session is back.
struct RestartObs {
    peer: usize,
    /// Active transfer jobs: `(job, pages present, pages in total)`.
    jobs: Vec<(JobId, usize, usize)>,
    heads: BTreeMap<(String, String), Stamp>,
}

/// Outcome of a local edit.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Edited {
    /// The peer is down.
    Offline,
    /// The content equals the head.
    Unchanged,
    /// The store refused the write (a disk fault). Nothing changed.
    Rejected,
    /// A new version, and whether it became this peer's head.
    Version { stamp: Stamp, applied: bool },
}

impl Edited {
    fn stamp(&self) -> Stamp {
        match self {
            Edited::Version { stamp, .. } => stamp.clone(),
            other => panic!("edit produced no version: {other:?}"),
        }
    }
}

/// Frames waiting at a blocked direction: `(session, bytes)`.
type HeldFrames = VecDeque<(u64, Vec<u8>)>;

struct SimCluster {
    cfg: SimConfig,
    _tmp: tempfile::TempDir,
    now_ms: u64,
    seq: u64,
    events: BinaryHeap<Reverse<SimEvent>>,
    events_run: u64,
    peers: Vec<Peer>,
    /// Directions that deliver nothing right now: `(from, to)`.
    blocked: BTreeSet<(usize, usize)>,
    /// Frames that arrived at a blocked direction, released in order when it heals.
    held: BTreeMap<(usize, usize), HeldFrames>,
    connecting: BTreeSet<(usize, usize)>,
    next_session: u64,
    /// Bumped to cancel every scheduled kill and restart.
    plan: u64,
    rng: SimRng,
    truth: GroundTruth,
    link_stats: BTreeMap<(usize, usize), LinkStats>,
    /// Invariants broken while running. The oracle fails on any.
    violations: Vec<String>,
    trace: VecDeque<String>,
    /// Every scripted action, for the failure report.
    schedule: Vec<String>,
    kill_arm: BTreeMap<usize, KillArm>,
    kill_log: Vec<(u64, usize, KillPoint)>,
    /// Delivery order forced on a peer: an op listed here is held until those before it arrived.
    gates: BTreeMap<usize, Vec<JobId>>,
    parked_ops: BTreeMap<usize, Vec<(usize, WireOp)>>,
    delivered: BTreeSet<(usize, JobId)>,
    /// When each grant was last revoked: `(by, of, vault) -> ms`.
    revoked_at: BTreeMap<(usize, usize, String), u64>,
    /// Model checks need every version to have reached every member of its group.
    model_checks: bool,
    /// Every op in the order each peer first handed it to its store.
    delivery_log: Vec<(usize, JobId)>,
    /// What each restart found before it reconnected to anyone.
    restart_log: Vec<RestartObs>,
}

fn sim_tmp_root() -> PathBuf {
    if let Some(dir) = std::env::var_os("SQUISHY_SIM_TMP") {
        return PathBuf::from(dir);
    }
    // A memory-backed directory keeps SQLite's fsyncs off the disk.
    let shm = PathBuf::from("/dev/shm");
    if shm.is_dir() && tempfile::tempdir_in(&shm).is_ok() {
        return shm;
    }
    std::env::temp_dir()
}

fn pair_key(a: usize, b: usize) -> (usize, usize) {
    (a.min(b), a.max(b))
}

impl SimCluster {
    async fn new(cfg: SimConfig) -> Self {
        let tmp = tempfile::Builder::new()
            .prefix("squishy-sim-")
            .tempdir_in(sim_tmp_root())
            .expect("simulation temp dir");
        let mut peers = Vec::new();
        for (ix, node) in NODES.iter().enumerate() {
            peers.push(Peer {
                dir: tmp.path().join(node),
                mode: cfg.modes[ix],
                faults: Faults::default(),
                rt: None,
                life: 0,
                grants: BTreeMap::new(),
                foreground: None,
                last_heads: BTreeMap::new(),
                first_seen: BTreeMap::new(),
                torn_candidate: None,
                cursor_regress: BTreeMap::new(),
                counters: BTreeMap::new(),
                stats: PeerStats::default(),
            });
        }
        let mut sim = Self {
            rng: SimRng(cfg.seed),
            cfg,
            _tmp: tmp,
            now_ms: 0,
            seq: 0,
            events: BinaryHeap::new(),
            events_run: 0,
            peers,
            blocked: BTreeSet::new(),
            held: BTreeMap::new(),
            connecting: BTreeSet::new(),
            next_session: 1,
            plan: 0,
            truth: GroundTruth::default(),
            link_stats: BTreeMap::new(),
            violations: Vec::new(),
            trace: VecDeque::new(),
            schedule: Vec::new(),
            kill_arm: BTreeMap::new(),
            kill_log: Vec::new(),
            gates: BTreeMap::new(),
            parked_ops: BTreeMap::new(),
            delivered: BTreeSet::new(),
            revoked_at: BTreeMap::new(),
            model_checks: true,
            delivery_log: Vec::new(),
            restart_log: Vec::new(),
        };
        for p in 0..NODES.len() {
            sim.open_store(p).await;
        }
        sim.store(MAC)
            .create_vault(Some(WORK.into()), "Work".into(), None)
            .await
            .expect("create the work vault");
        // The real pairing calls: a ticket, the inviter's wrapped keys, the joiner's adoption.
        for (inviter, joiner) in PAIRS {
            let vaults: Vec<String> = topology_grants(inviter, joiner)
                .into_iter()
                .map(String::from)
                .collect();
            let (_, secret) = sim
                .store(inviter)
                .create_pair_ticket(vaults.clone(), 60_000)
                .await
                .expect("pair ticket");
            let keys = sim
                .store(inviter)
                .accept_pairing(
                    PairingPeer {
                        node_id: NODES[joiner].into(),
                        name: NODES[joiner].into(),
                        addr_json: String::new(),
                        role: ROLES[joiner].into(),
                    },
                    secret.clone(),
                )
                .await
                .expect("accept pairing")
                .expect("the ticket is valid");
            sim.store(joiner)
                .join_pairing(
                    PairingPeer {
                        node_id: NODES[inviter].into(),
                        name: NODES[inviter].into(),
                        addr_json: String::new(),
                        role: ROLES[inviter].into(),
                    },
                    secret,
                    keys,
                )
                .await
                .expect("join pairing");
            for (from, to) in [(inviter, joiner), (joiner, inviter)] {
                sim.peers[from]
                    .grants
                    .insert(to, vaults.iter().cloned().collect());
            }
        }
        for (a, b) in PAIRS {
            sim.schedule_connect(a, b);
        }
        sim
    }

    // -- Small accessors --------------------------------------------------------------------------

    fn online(&self, p: usize) -> bool {
        self.peers[p].rt.is_some()
    }

    fn rt(&mut self, p: usize) -> &mut PeerRt {
        self.peers[p].rt.as_mut().expect("peer is online")
    }

    fn store(&self, p: usize) -> SyncStore {
        self.peers[p]
            .rt
            .as_ref()
            .expect("peer is online")
            .store
            .clone()
    }

    fn session(&mut self, p: usize, r: usize) -> Option<&mut Session> {
        self.peers[p].rt.as_mut()?.sessions.get_mut(&r)
    }

    fn session_id(&self, p: usize, r: usize) -> Option<u64> {
        Some(self.peers[p].rt.as_ref()?.sessions.get(&r)?.id)
    }

    fn peer_key(&self, p: usize, r: usize) -> Option<PeerKey> {
        Some((NODES[r].to_string(), self.session_id(p, r)?))
    }

    fn link(&self, a: usize, b: usize) -> LinkModel {
        let key = pair_key(a, b);
        let ix = PAIRS.iter().position(|p| *p == key).expect("a pair");
        self.cfg.links[ix]
    }

    fn set_link(&mut self, a: usize, b: usize, model: LinkModel) {
        let key = pair_key(a, b);
        let ix = PAIRS.iter().position(|p| *p == key).expect("a pair");
        self.cfg.links[ix] = model;
    }

    fn stats(&mut self, from: usize, to: usize) -> &mut LinkStats {
        self.link_stats.entry((from, to)).or_default()
    }

    /// Scheduler counters of `vault` on `p`, across restarts.
    fn counters(&self, p: usize, vault: &str) -> SyncCounters {
        let mut total = self.peers[p]
            .counters
            .get(vault)
            .cloned()
            .unwrap_or_default();
        if let Some(rt) = &self.peers[p].rt {
            total.add(&rt.transfers.counters(vault));
        }
        total
    }

    fn trace(&mut self, line: impl AsRef<str>) {
        if self.trace.len() == TRACE_LINES {
            self.trace.pop_front();
        }
        self.trace
            .push_back(format!("{:>9} {}", self.now_ms, line.as_ref()));
    }

    fn note(&mut self, action: impl AsRef<str>) {
        let line = format!("t={} {}", self.now_ms, action.as_ref());
        self.trace(format!("ACTION {}", action.as_ref()));
        self.schedule.push(line);
    }

    fn violation(&mut self, what: impl AsRef<str>) {
        let line = format!("t={} {}", self.now_ms, what.as_ref());
        self.trace(format!("VIOLATION {}", what.as_ref()));
        if self.violations.len() < 40 {
            self.violations.push(line);
        }
    }

    fn push_event(&mut self, at_ms: u64, ev: Ev) {
        self.seq += 1;
        self.events.push(Reverse(SimEvent {
            at_ms: at_ms.max(self.now_ms),
            seq: self.seq,
            ev,
        }));
    }

    // -- Store lifecycle --------------------------------------------------------------------------

    async fn open_store(&mut self, p: usize) {
        let store =
            SyncStore::open(&self.peers[p].dir, NODES[p].to_string()).expect("open the store");
        install_fault_hook(&store, &self.peers[p].faults);
        let mut transfers = Transfers::with_needed_cap(self.cfg.needed_cap);
        if let Some(target) = self.peers[p].foreground.clone() {
            transfers.set_foreground("ui", Some(target));
        }
        self.peers[p].life += 1;
        self.peers[p].rt = Some(PeerRt {
            store,
            transfers,
            manifests: ManifestAssembler::new(),
            pending_refs: BTreeMap::new(),
            sessions: BTreeMap::new(),
            job_sources: BTreeMap::new(),
            announcers: BTreeMap::new(),
            stall_handled: BTreeSet::new(),
            revive_pending: BTreeSet::new(),
            timer_at: None,
            jobs_dirty: true,
            heads_dirty: true,
            progress_at: BTreeMap::new(),
            progressed: BTreeSet::new(),
            bad_commits: BTreeMap::new(),
            abandoned: BTreeSet::new(),
        });
    }

    /// Kills `p` where it stands: its store handle, sessions and scheduler are dropped without
    /// any goodbye. With `torn`, the last page it wrote for an uncommitted transfer is left
    /// torn, as a power loss leaves a page that was never flushed.
    fn kill(&mut self, p: usize, torn: bool, point: KillPoint) {
        let Some(rt) = self.peers[p].rt.take() else {
            return;
        };
        for vault in rt.transfers.vaults() {
            let live = rt.transfers.counters(&vault);
            self.peers[p].counters.entry(vault).or_default().add(&live);
        }
        let sessions: Vec<(usize, u64)> = rt.sessions.iter().map(|(r, s)| (*r, s.id)).collect();
        drop(rt);
        if torn && let Some((vault, hash)) = self.peers[p].torn_candidate.take() {
            let path = self.peers[p].dir.join("blocks").join(&vault).join(&hash);
            if let Ok(meta) = std::fs::metadata(&path) {
                std::fs::write(&path, vec![0u8; meta.len() as usize]).expect("tear a page");
                self.peers[p].stats.torn_pages += 1;
                self.trace(format!("{} tore page {}", NODES[p], &hash[..8]));
            }
        }
        self.peers[p].torn_candidate = None;
        self.peers[p].stats.kills += 1;
        self.kill_log.push((self.now_ms, p, point));
        self.trace(format!("KILL {} at {point:?}", NODES[p]));
        for (r, session) in sessions {
            self.held.remove(&(p, r));
            self.held.remove(&(r, p));
            self.push_event(
                self.now_ms + PEER_LOST_MS,
                Ev::PeerLost {
                    peer: r,
                    lost: p,
                    session,
                },
            );
        }
        self.parked_ops.remove(&p);
    }

    async fn restart(&mut self, p: usize) {
        if self.online(p) {
            return;
        }
        self.open_store(p).await;
        self.peers[p].stats.restarts += 1;
        self.trace(format!("RESTART {} as {:?}", NODES[p], self.peers[p].mode));
        let store = self.store(p);
        let jobs = self.job_progress(p).await;
        let mut heads = BTreeMap::new();
        for vault in VAULTS {
            if !store.vault_exists(vault) {
                continue;
            }
            for head in store
                .site_heads(vault.to_string())
                .await
                .unwrap_or_default()
            {
                heads.insert(
                    (vault.to_string(), head.site_key),
                    Stamp {
                        epoch: head.epoch,
                        node_id: head.node_id,
                    },
                );
            }
        }
        self.restart_log.push(RestartObs {
            peer: p,
            jobs,
            heads,
        });
        if let Err(err) = store.replan_expired_jobs(None).await {
            self.violation(format!("{} replan failed: {err:#}", NODES[p]));
        }
        if self.cfg.gc_on_restart {
            for vault in VAULTS {
                if store.vault_exists(vault) {
                    self.gc(p, vault).await;
                }
            }
        }
        for r in 0..NODES.len() {
            if r != p {
                self.schedule_connect(p, r);
            }
        }
        self.settle(p).await;
    }

    /// Active transfer jobs of `p` with the pages each already has on disk.
    async fn job_progress(&self, p: usize) -> Vec<(JobId, usize, usize)> {
        let store = self.store(p);
        let jobs = store
            .list_active_transfer_jobs(None)
            .await
            .unwrap_or_default();
        jobs.into_iter()
            .map(|job| {
                let missing = store.blocks().missing_blocks(&job.vault_id, &job.blocks);
                (
                    JobId {
                        vault_id: job.vault_id,
                        origin_node: job.origin_node,
                        origin_seq: job.origin_seq,
                    },
                    job.blocks.len() - missing.len(),
                    job.blocks.len(),
                )
            })
            .collect()
    }

    /// Kills `p` now and restarts it `down_ms` later.
    fn kill_for(&mut self, p: usize, down_ms: u64, torn: bool, point: KillPoint) {
        if !self.online(p) {
            return;
        }
        self.kill(p, torn, point);
        self.push_event(
            self.now_ms + down_ms,
            Ev::Restart {
                peer: p,
                plan: self.plan,
            },
        );
    }

    /// Arms a kill of `p` at the next `point` it reaches, after letting `skip` of them pass.
    fn arm_kill(&mut self, p: usize, point: KillPoint, skip: u32, down_ms: u64, torn: bool) {
        self.kill_arm.insert(
            p,
            KillArm {
                point,
                skip,
                down_ms,
                torn,
            },
        );
    }

    /// A state boundary. Returns true if `p` was killed here.
    fn checkpoint(&mut self, p: usize, point: KillPoint) -> bool {
        let Some(arm) = self.kill_arm.get_mut(&p) else {
            return false;
        };
        if arm.point != point {
            return false;
        }
        if arm.skip > 0 {
            arm.skip -= 1;
            return false;
        }
        let arm = self.kill_arm.remove(&p).expect("armed");
        self.kill_for(p, arm.down_ms, arm.torn, point);
        true
    }

    /// Schedules `count` iOS foreground windows for `p`: up for `on_ms`, then killed without
    /// warning and down for `off_ms`.
    fn schedule_foreground_windows(&mut self, p: usize, on_ms: u64, off_ms: u64, count: u32) {
        let mut at = self.now_ms + on_ms;
        for _ in 0..count {
            self.push_event(
                at,
                Ev::Kill {
                    peer: p,
                    torn: false,
                    down_ms: Some(off_ms),
                    plan: self.plan,
                    point: KillPoint::ForegroundWindowExpiry,
                },
            );
            at += off_ms + on_ms;
        }
    }

    // -- Links ------------------------------------------------------------------------------------

    fn is_blocked(&self, from: usize, to: usize) -> bool {
        self.blocked.contains(&(from, to))
    }

    /// Stops delivery from `from` to `to`. Frames already sent wait, as a transport would
    /// retransmit them, until the direction heals or the session times out.
    fn partition_dir(&mut self, from: usize, to: usize) {
        if !self.blocked.insert((from, to)) {
            return;
        }
        if let Some(session) = self.session_id(from, to).or(self.session_id(to, from)) {
            let (a, b) = pair_key(from, to);
            self.push_event(
                self.now_ms + IDLE_TIMEOUT_MS,
                Ev::IdleTimeout { a, b, session },
            );
        }
    }

    fn partition(&mut self, a: usize, b: usize) {
        self.partition_dir(a, b);
        self.partition_dir(b, a);
    }

    fn heal(&mut self, a: usize, b: usize) {
        for (from, to) in [(a, b), (b, a)] {
            if !self.blocked.remove(&(from, to)) {
                continue;
            }
            let latency = self.link(from, to).rtt_ms / 2;
            let held = self.held.remove(&(from, to)).unwrap_or_default();
            for (session, bytes) in held {
                self.push_event(
                    self.now_ms + latency,
                    Ev::Deliver {
                        from,
                        to,
                        session,
                        bytes,
                    },
                );
            }
        }
        for (from, to) in [(a, b), (b, a)] {
            self.try_tx(from, to);
        }
        self.schedule_connect(a, b);
    }

    fn schedule_connect(&mut self, a: usize, b: usize) {
        let (a, b) = pair_key(a, b);
        if !self.online(a)
            || !self.online(b)
            || self.is_blocked(a, b)
            || self.is_blocked(b, a)
            || (self.session_id(a, b).is_some() && self.session_id(b, a).is_some())
            || !self.connecting.insert((a, b))
        {
            return;
        }
        let at = self.now_ms + RECONNECT_MS + self.link(a, b).rtt_ms;
        self.push_event(at, Ev::Connect { a, b });
    }

    /// The handshake: each end reports the vaults it grants, its capabilities and its cursors.
    async fn open_session(&mut self, a: usize, b: usize) {
        self.connecting.remove(&(a, b));
        if !self.online(a) || !self.online(b) || self.is_blocked(a, b) || self.is_blocked(b, a) {
            return;
        }
        // A stale half-open session gives way to the new one.
        self.close_session(a, b, "superseded", false);
        let mut hello = Vec::new();
        for (p, r) in [(a, b), (b, a)] {
            let store = self.store(p);
            let vaults = match store.granted_vaults(NODES[r]).await {
                Ok(vaults) => vaults,
                Err(err) => {
                    self.violation(format!("granted_vaults failed: {err:#}"));
                    return;
                }
            };
            let mut cursors = store.my_cursors(vaults.clone()).await.unwrap_or_default();
            // Asking for an op again is reporting a lower cursor for its stream.
            let regress = std::mem::take(&mut self.peers[p].cursor_regress);
            for ((vault, origin), upto) in regress {
                if let Some(seen) = cursors.get_mut(&vault).and_then(|m| m.get_mut(&origin)) {
                    *seen = (*seen).min(upto);
                }
            }
            hello.push((vaults, cursors, self.peers[p].mode.caps()));
        }
        let id = self.next_session;
        self.next_session += 1;
        let caps = LinkCaps::negotiate(&hello[0].2, &hello[1].2);
        let shared: BTreeSet<String> = hello[0]
            .0
            .iter()
            .filter(|v| hello[1].0.contains(v))
            .cloned()
            .collect();
        for (side, (p, r)) in [(a, b), (b, a)].into_iter().enumerate() {
            let remote_cursors = hello[1 - side].1.clone();
            let emit_refs = caps.refs1 && self.peers[p].mode != ProtoMode::V2RecvOnly;
            let ops_rx = self.store(p).subscribe_ops();
            self.rt(p).sessions.insert(
                r,
                Session {
                    id,
                    caps,
                    emit_refs,
                    local_vaults: hello[side].0.clone(),
                    shared: shared.clone(),
                    outbox: DrrScheduler::new(),
                    tx_busy: false,
                    ordered_arrival_ms: 0,
                    flow_arrival_ms: BTreeMap::new(),
                    reset_flows: BTreeSet::new(),
                    sent: remote_cursors.clone(),
                    initial_remote: remote_cursors,
                    catching_up: true,
                    ops_rx,
                    backlog: VecDeque::new(),
                    serve: VecDeque::new(),
                    remote_foreground: Vec::new(),
                    sent_foreground: None,
                    legacy_requests: BTreeMap::new(),
                    lineage_asked: BTreeSet::new(),
                },
            );
            let stats = self.stats(p, r);
            stats.sessions += 1;
            stats.negotiated.push(caps);
            let now = self.now_ms;
            let rt = self.rt(p);
            for vault in &shared {
                rt.transfers.on_state_change(vault, now);
            }
            rt.stall_handled.clear();
            rt.jobs_dirty = true;
        }
        self.trace(format!(
            "SESSION {id} {}<->{} caps={:?} shared={shared:?}",
            NODES[a],
            NODES[b],
            caps.names()
        ));
        self.settle(a).await;
        self.settle(b).await;
    }

    /// Ends the session between `a` and `b` at both ends that still have it.
    fn close_session(&mut self, a: usize, b: usize, why: &str, reconnect: bool) {
        let mut closed = false;
        for (p, r) in [(a, b), (b, a)] {
            closed |= self.drop_session_end(p, r);
            self.held.remove(&(p, r));
        }
        if closed {
            self.trace(format!("CLOSE {}<->{} ({why})", NODES[a], NODES[b]));
        }
        if reconnect {
            self.schedule_connect(a, b);
        }
    }

    /// Forgets `p`'s end of its session with `r`: everything in flight on it is wanted again,
    /// and compact ops still waiting for manifests are dropped uncommitted.
    fn drop_session_end(&mut self, p: usize, r: usize) -> bool {
        let now = self.now_ms;
        let Some(rt) = self.peers[p].rt.as_mut() else {
            return false;
        };
        let Some(session) = rt.sessions.remove(&r) else {
            return false;
        };
        let key: PeerKey = (NODES[r].to_string(), session.id);
        rt.transfers.on_peer_gone(&key, now);
        rt.manifests.on_peer_gone(&key, now);
        let dropped: Vec<JobId> = rt
            .pending_refs
            .iter()
            .filter(|(_, pending)| pending.session == session.id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in dropped {
            rt.pending_refs.remove(&id);
            rt.manifests.cancel_waiter(&id);
        }
        for sources in rt.job_sources.values_mut() {
            sources.remove(&session.id);
        }
        rt.jobs_dirty = true;
        true
    }

    // -- Sending ----------------------------------------------------------------------------------

    /// Queues `msg` for `r` on `lane` and starts the link if it is idle. Returns false if the
    /// session is gone, or was closed because its control queue overflowed.
    fn send(&mut self, p: usize, r: usize, msg: &Msg, lane: Lane, flow: FlowKey) -> bool {
        let now = self.now_ms;
        let bytes = serde_json::to_vec(msg).expect("wire json");
        let len = bytes.len();
        let name = msg.name();
        let Some(session) = self.session(p, r) else {
            return false;
        };
        let frame = Frame::new(bytes, flow, now);
        if lane == Lane::Control {
            if session.outbox.try_push_control(frame).is_err() {
                self.close_session(p, r, "control overflow", true);
                return false;
            }
        } else {
            session.outbox.push(lane, frame);
        }
        let stats = self.stats(p, r);
        *stats.frames.entry(name).or_default() += 1;
        match msg {
            Msg::Ops { ops } => {
                stats.max_op_frame = stats.max_op_frame.max(len);
                for op in ops {
                    match op {
                        WireOp::Refs { .. } => stats.compact_ops += 1,
                        WireOp::Full { .. } => stats.canonical_ops += 1,
                    }
                }
            }
            Msg::SyncOps { ops } => {
                stats.max_op_frame = stats.max_op_frame.max(len);
                stats.canonical_ops += ops.len() as u64;
            }
            _ => {}
        }
        self.try_tx(p, r);
        true
    }

    fn send_control(&mut self, p: usize, r: usize, msg: &Msg) -> bool {
        self.send(p, r, msg, Lane::Control, FlowKey::default())
    }

    /// Puts the next queued frame of `from -> to` on the wire, if the link is free.
    fn try_tx(&mut self, from: usize, to: usize) {
        if self.is_blocked(from, to) {
            return;
        }
        let model = self.link(from, to);
        let now = self.now_ms;
        let Some(session) = self.session(from, to) else {
            return;
        };
        if session.tx_busy {
            return;
        }
        let depths = session.outbox.depths();
        let Some((lane, frame)) = session.outbox.pop() else {
            return;
        };
        session.tx_busy = true;
        let id = session.id;
        let len = frame.len() as u64;
        let duration = (len * 8 * 1000).div_ceil(model.bandwidth_bps.max(1)).max(1);
        let jitter = if model.jitter_ms > 0 {
            self.rng.below(model.jitter_ms + 1)
        } else {
            0
        };
        let lost = self.rng.pct(model.loss_pct);
        let mut arrival = now + duration + model.rtt_ms / 2 + jitter;
        if lost {
            arrival += 2 * model.rtt_ms;
        }
        let mut deliver = true;
        let mut delayed = false;
        if lane == Lane::Data {
            let reset = self.rng.pct(model.stream_reset_pct);
            if self.rng.pct(model.reorder_pct) {
                let extra = self.rng.below(4 * model.rtt_ms + 1);
                delayed = extra > 0;
                arrival += extra;
            }
            let session = self.session(from, to).expect("session checked above");
            if reset {
                session.reset_flows.insert(frame.flow.job);
            }
            if session.reset_flows.contains(&frame.flow.job) {
                deliver = false;
            } else {
                // Pages of one reply stay in order; replies overtake each other.
                let last = session.flow_arrival_ms.entry(frame.flow.job).or_default();
                arrival = arrival.max(*last);
                *last = arrival;
            }
        } else {
            let session = self.session(from, to).expect("session checked above");
            arrival = arrival.max(session.ordered_arrival_ms);
            session.ordered_arrival_ms = arrival;
        }
        let stats = self.stats(from, to);
        stats.retransmits += u64::from(lost);
        stats.delayed_blocks += u64::from(delayed && deliver);
        stats.dropped_blocks += u64::from(!deliver);
        stats.lane_bytes[lane as usize] += len;
        if depths[1] > 0 && depths[2] > 0 {
            match lane {
                Lane::Meta => stats.contended_bytes[0] += len,
                Lane::Data => stats.contended_bytes[1] += len,
                Lane::Control => {}
            }
        }
        self.push_event(
            now + duration,
            Ev::TxDone {
                from,
                to,
                session: id,
            },
        );
        if deliver {
            self.push_event(
                arrival,
                Ev::Deliver {
                    from,
                    to,
                    session: id,
                    bytes: frame.bytes,
                },
            );
        }
        if model.conn_drop_per_10k > 0
            && self.rng.below(10_000) < u64::from(model.conn_drop_per_10k)
        {
            self.close_session(from, to, "connection dropped", true);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Event loop
// ---------------------------------------------------------------------------------------------

impl SimCluster {
    /// Runs every event due within the next `ms` of virtual time.
    async fn run_for(&mut self, ms: u64) {
        let until = self.now_ms + ms;
        while self
            .events
            .peek()
            .is_some_and(|Reverse(next)| next.at_ms <= until)
        {
            self.step().await;
        }
        self.now_ms = until;
    }

    /// Runs until no event is left or `cap_ms` of virtual time passed. Returns whether the
    /// cluster went quiet.
    async fn run_until_idle(&mut self, cap_ms: u64) -> bool {
        let until = self.now_ms + cap_ms;
        let budget = self.events_run + self.cfg.max_events;
        while let Some(Reverse(next)) = self.events.peek() {
            if next.at_ms > until || self.events_run >= budget {
                return false;
            }
            self.step().await;
        }
        true
    }

    /// Runs until `done` holds, checking after every event. Returns whether it came to hold.
    async fn run_until(&mut self, cap_ms: u64, mut done: impl FnMut(&Self) -> bool) -> bool {
        let until = self.now_ms + cap_ms;
        loop {
            if done(self) {
                return true;
            }
            match self.events.peek() {
                Some(Reverse(next)) if next.at_ms <= until => self.step().await,
                _ => return false,
            }
        }
    }

    async fn step(&mut self) {
        let Some(Reverse(event)) = self.events.pop() else {
            return;
        };
        self.now_ms = self.now_ms.max(event.at_ms);
        self.events_run += 1;
        match event.ev {
            Ev::TxDone { from, to, session } => {
                if self.session_id(from, to) != Some(session) {
                    return;
                }
                if let Some(s) = self.session(from, to) {
                    s.tx_busy = false;
                }
                self.pump_session(from, to).await;
                self.try_tx(from, to);
            }
            Ev::Deliver {
                from,
                to,
                session,
                bytes,
            } => {
                if self.session_id(to, from) != Some(session) {
                    return;
                }
                if self.is_blocked(from, to) {
                    self.held
                        .entry((from, to))
                        .or_default()
                        .push_back((session, bytes));
                    return;
                }
                let msg: Msg = match serde_json::from_slice(&bytes) {
                    Ok(msg) => msg,
                    Err(err) => {
                        self.violation(format!("undecodable frame: {err}"));
                        return;
                    }
                };
                self.on_msg(to, from, msg).await;
                self.settle(to).await;
            }
            Ev::Timer { peer, life, at } => {
                if self.peers[peer].life != life || !self.online(peer) {
                    return;
                }
                if self.rt(peer).timer_at != Some(at) {
                    return;
                }
                self.rt(peer).timer_at = None;
                self.on_timer(peer).await;
                self.settle(peer).await;
            }
            Ev::Connect { a, b } => self.open_session(a, b).await,
            Ev::PeerLost {
                peer,
                lost,
                session,
            } => {
                if self.session_id(peer, lost) == Some(session) {
                    self.drop_session_end(peer, lost);
                    self.trace(format!("{} lost {}", NODES[peer], NODES[lost]));
                    self.schedule_connect(peer, lost);
                    self.settle(peer).await;
                }
            }
            Ev::IdleTimeout { a, b, session } => {
                let partitioned = self.is_blocked(a, b) || self.is_blocked(b, a);
                let same = self.session_id(a, b) == Some(session)
                    || self.session_id(b, a) == Some(session);
                if partitioned && same {
                    self.close_session(a, b, "idle timeout", false);
                    self.settle(a).await;
                    self.settle(b).await;
                }
            }
            Ev::Kill {
                peer,
                torn,
                down_ms,
                plan,
                point,
            } => {
                if plan != self.plan || !self.online(peer) {
                    return;
                }
                match down_ms {
                    Some(down_ms) => self.kill_for(peer, down_ms, torn, point),
                    None => self.kill(peer, torn, point),
                }
            }
            Ev::Restart { peer, plan } => {
                if plan == self.plan {
                    self.restart(peer).await;
                }
            }
            Ev::Revive { peer, life, vault } => {
                if self.peers[peer].life != life || !self.online(peer) {
                    return;
                }
                let now = self.now_ms;
                let rt = self.rt(peer);
                rt.revive_pending.remove(&vault);
                rt.stall_handled.retain(|id| id.vault_id != vault);
                rt.transfers.on_state_change(&vault, now);
                rt.jobs_dirty = true;
                self.settle(peer).await;
            }
        }
    }

    /// Brings `p` to rest after an event: reconciles the scheduler with the store's jobs, sends
    /// whatever each session can now send, and arms the next deadline.
    async fn settle(&mut self, p: usize) {
        if self.online(p)
            && self
                .parked_ops
                .get(&p)
                .is_some_and(|parked| !parked.is_empty())
        {
            self.release_parked(p).await;
        }
        for _ in 0..16 {
            if !self.online(p) || !self.rt(p).jobs_dirty {
                break;
            }
            self.sync_jobs(p).await;
        }
        if !self.online(p) {
            return;
        }
        self.check_stalled(p).await;
        if !self.online(p) {
            return;
        }
        let remotes: Vec<usize> = self.rt(p).sessions.keys().copied().collect();
        for r in remotes {
            self.pump_session(p, r).await;
            if !self.online(p) {
                return;
            }
        }
        if self.rt(p).heads_dirty {
            self.observe_heads(p).await;
        }
        // The check walks every tracked page, so a huge transfer is checked now and then.
        let tracked: usize = VAULTS
            .iter()
            .map(|vault| {
                let depths = self.rt(p).transfers.depths(vault, 0);
                depths.needed_pages + depths.inflight_pages
            })
            .sum();
        if (tracked <= 2_048 || self.events_run.is_multiple_of(512))
            && let Err(broken) = self.rt(p).transfers.check_invariants()
        {
            self.violation(format!("{} scheduler invariant: {broken}", NODES[p]));
        }
        self.arm_timer(p);
    }

    fn arm_timer(&mut self, p: usize) {
        let now = self.now_ms;
        let life = self.peers[p].life;
        let rt = self.rt(p);
        let next = [
            rt.transfers.next_deadline_ms(),
            rt.manifests.next_deadline_ms(),
        ]
        .into_iter()
        .flatten()
        .min();
        let Some(next) = next else {
            return;
        };
        let at = next.max(now + 1);
        if rt.timer_at.is_some_and(|armed| armed <= at && armed > now) {
            return;
        }
        rt.timer_at = Some(at);
        self.push_event(at, Ev::Timer { peer: p, life, at });
    }

    async fn on_timer(&mut self, p: usize) {
        let now = self.now_ms;
        let expired = self.rt(p).transfers.on_deadline(now);
        self.send_block_cancels(p, expired);
        let timeouts = self.rt(p).manifests.on_deadline(now);
        for waiter in timeouts.fallbacks {
            self.manifest_fallback(p, &waiter).await;
        }
    }

    fn send_block_cancels(&mut self, p: usize, cancels: Vec<(PeerKey, u64)>) {
        for ((node, session), request_id) in cancels {
            let Some(r) = NODES.iter().position(|n| *n == node) else {
                continue;
            };
            if self.session_id(p, r) != Some(session) {
                continue;
            }
            let Some(s) = self.session(p, r) else {
                continue;
            };
            s.legacy_requests.remove(&request_id);
            if s.caps.blocks2 {
                self.send_control(p, r, &Msg::BlockCancel { request_id });
            }
        }
    }

    // -- Outbound ---------------------------------------------------------------------------------

    /// Sends everything `p` has for `r` that fits: requests, ops and the pages it is serving.
    async fn pump_session(&mut self, p: usize, r: usize) {
        if !self.online(p) {
            return;
        }
        self.pump_requests(p, r);
        self.pump_ops(p, r).await;
        self.pump_serve(p, r);
        self.try_tx(p, r);
    }

    fn pump_requests(&mut self, p: usize, r: usize) {
        let now = self.now_ms;
        let Some(key) = self.peer_key(p, r) else {
            return;
        };
        let caps = self.session(p, r).expect("session").caps;
        if caps.refs1 {
            while let Some(plan) = self.rt(p).manifests.next_request(&key, now) {
                let rt = self.rt(p);
                let urgent =
                    rt.pending_refs.values().any(|pending| {
                        pending.pending.site_key().is_some_and(|site| {
                            rt.transfers.is_foreground_site(&plan.vault_id, site)
                        }) && plan
                            .wants
                            .iter()
                            .any(|want| pending.unknown.contains(&want.root_hash))
                    });
                let msg = Msg::ManifestRequest {
                    request_id: plan.request_id,
                    vault_id: plan.vault_id,
                    wants: plan.wants,
                    priority: u8::from(urgent),
                };
                if !self.send_control(p, r, &msg) {
                    return;
                }
            }
        }
        // A full window frees one page at a time. Asking again for each would send one request
        // per page, so more is asked for only once a whole request fits, unless nothing is
        // outstanding or a foreground site is waiting.
        let rt = self.rt(p);
        let room = rt.transfers.window_left(&key) >= BLOCK_REQUEST_MAX_HASHES * BLOCK_SIZE;
        let idle = !rt
            .transfers
            .outstanding_requests()
            .iter()
            .any(|request| request.peer == key);
        let urgent = rt.transfers.foreground_targets().iter().any(|target| {
            rt.transfers
                .site_progress(&target.vault_id, &target.site_key)
                .is_some_and(|job| job.blocks_needed > job.blocks_verified)
        });
        while (room || idle || urgent)
            && let Some(plan) = self.rt(p).transfers.next_request(&key, usize::MAX, now)
        {
            let msg = if caps.blocks2 {
                Msg::BlockRequest {
                    request_id: plan.request_id,
                    vault_id: plan.vault_id,
                    hashes: plan.hashes,
                    max_bytes: plan.max_bytes,
                    timeout_ms: plan.timeout_ms,
                    priority: plan.priority,
                }
            } else {
                let Some(s) = self.session(p, r) else {
                    return;
                };
                s.legacy_requests.insert(
                    plan.request_id,
                    (plan.vault_id.clone(), plan.hashes.iter().cloned().collect()),
                );
                Msg::WantBlocks {
                    vault_id: plan.vault_id,
                    hashes: plan.hashes,
                }
            };
            if !self.send_control(p, r, &msg) {
                return;
            }
        }
        if caps.prio1 {
            let targets = self.rt(p).transfers.foreground_targets();
            let Some(s) = self.session(p, r) else {
                return;
            };
            if s.sent_foreground.as_ref() != Some(&targets) {
                s.sent_foreground = Some(targets.clone());
                self.send_control(p, r, &Msg::Priority { targets });
            }
        }
    }

    /// Catches `r` up from the op log, then forwards live ops, as the real session does: the
    /// live subscription starts before catch-up, so nothing falls between the two.
    async fn pump_ops(&mut self, p: usize, r: usize) {
        let store = self.store(p);
        loop {
            let Some(s) = self.session(p, r) else {
                return;
            };
            if !s.catching_up || s.shared.is_empty() || !s.outbox.has_room(Lane::Meta, 1) {
                break;
            }
            let vaults: Vec<String> = s.shared.iter().cloned().collect();
            let batch = match store.ops_since(vaults, s.sent.clone(), 200).await {
                Ok(batch) => batch,
                Err(err) => {
                    self.violation(format!("{} ops_since failed: {err:#}", NODES[p]));
                    self.close_session(p, r, "catch-up failed", true);
                    return;
                }
            };
            let Some(s) = self.session(p, r) else {
                return;
            };
            if batch.is_empty() {
                s.catching_up = false;
                break;
            }
            for op in &batch {
                let seen = s
                    .sent
                    .entry(op.vault_id.clone())
                    .or_default()
                    .entry(op.origin_node.clone())
                    .or_insert(0);
                *seen = (*seen).max(op.origin_seq);
            }
            self.send_ops(p, r, batch);
        }
        let Some(s) = self.session(p, r) else {
            return;
        };
        if s.catching_up {
            return;
        }
        let mut lagged = false;
        loop {
            match s.ops_rx.try_recv() {
                Ok(op) => {
                    let seen = s
                        .initial_remote
                        .get(&op.vault_id)
                        .and_then(|m| m.get(&op.origin_node))
                        .copied()
                        .unwrap_or(0);
                    if op.origin_node != NODES[r]
                        && s.shared.contains(&op.vault_id)
                        && op.origin_seq > seen
                    {
                        s.backlog.push_back(op);
                    }
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {
                    lagged = true;
                    break;
                }
                Err(_) => break,
            }
        }
        if lagged {
            // Reconnect to replay what was missed from durable cursors.
            self.close_session(p, r, "live ops lagged", true);
            return;
        }
        // An op of a site the peer is looking at does not wait behind the rest.
        let foreground = s.remote_foreground.clone();
        let is_foreground = |op: &SyncOp| {
            op.kind == OP_SITE_BUNDLE
                && foreground
                    .iter()
                    .any(|t| t.vault_id == op.vault_id && t.site_key == op.item_key)
        };
        let mut urgent = Vec::new();
        let mut rest = VecDeque::new();
        for op in std::mem::take(&mut s.backlog) {
            if is_foreground(&op) {
                urgent.push(op);
            } else {
                rest.push_back(op);
            }
        }
        s.backlog = rest;
        if !urgent.is_empty() {
            self.send_ops(p, r, urgent);
        }
        loop {
            let Some(s) = self.session(p, r) else {
                return;
            };
            if s.backlog.is_empty() || !s.outbox.has_room(Lane::Meta, 1) {
                return;
            }
            let take = s.backlog.len().min(V1_OPS_PER_FRAME);
            let ops: Vec<SyncOp> = s.backlog.drain(..take).collect();
            self.send_ops(p, r, ops);
        }
    }

    fn send_ops(&mut self, p: usize, r: usize, ops: Vec<SyncOp>) {
        let Some(s) = self.session(p, r) else {
            return;
        };
        let (blocks2, emit_refs) = (s.caps.blocks2, s.emit_refs);
        let foreground = s.remote_foreground.clone();
        if !blocks2 {
            // The legacy session streams canonical ops in frames of about a megabyte.
            let mut frame: Vec<SyncOp> = Vec::new();
            let mut bytes = 0;
            for op in ops {
                let size = serde_json::to_vec(&op.payload).map_or(256, |v| v.len());
                if !frame.is_empty()
                    && (frame.len() >= V1_OPS_PER_FRAME || bytes + size > V1_FRAME_TARGET_BYTES)
                {
                    bytes = 0;
                    let msg = Msg::SyncOps {
                        ops: std::mem::take(&mut frame),
                    };
                    if !self.send(p, r, &msg, Lane::Meta, FlowKey::default()) {
                        return;
                    }
                }
                bytes += size;
                frame.push(op);
            }
            if !frame.is_empty() {
                self.send(
                    p,
                    r,
                    &Msg::SyncOps { ops: frame },
                    Lane::Meta,
                    FlowKey::default(),
                );
            }
            return;
        }
        // One op per frame. Each site is a flow, so sites share the lane fairly; everything
        // else shares one flow per vault, because a flow that joins waits for a turn of every
        // flow ahead of it, and a flow per bookmark would make that wait the whole backlog.
        for op in ops {
            let site = if op.kind == OP_SITE_BUNDLE {
                op.item_key.bytes().fold(7, |a, b| mix(a, u64::from(b)))
            } else {
                0
            };
            let flow = FlowKey {
                vault: vault_ix(&op.vault_id),
                job: mix(1, site),
                foreground: op.kind == OP_SITE_BUNDLE
                    && foreground
                        .iter()
                        .any(|t| t.vault_id == op.vault_id && t.site_key == op.item_key),
            };
            let wire = if emit_refs {
                compact_site_op(&op)
            } else {
                WireOp::Full { op }
            };
            if !self.send(p, r, &Msg::Ops { ops: vec![wire] }, Lane::Meta, flow) {
                return;
            }
        }
    }

    /// Serves queued block requests while the data lane has room. Each page is read from the
    /// real block store at the moment it is queued, and only while the vault is still granted.
    fn pump_serve(&mut self, p: usize, r: usize) {
        let now = self.now_ms;
        loop {
            let granted = self.peers[p].grants.get(&r).cloned().unwrap_or_default();
            let Some(s) = self.session(p, r) else {
                return;
            };
            let Some(job) = s.serve.front_mut() else {
                return;
            };
            let flow = FlowKey {
                vault: vault_ix(&job.vault),
                job: job.request_id,
                foreground: job.priority,
            };
            let vault = job.vault.clone();
            if job.hashes.is_empty() {
                let done = s.serve.pop_front().expect("front checked");
                if !done.legacy {
                    let msg = Msg::BlockDone {
                        request_id: done.request_id,
                        vault_id: done.vault,
                        failed: done.failed,
                    };
                    if !self.send(p, r, &msg, Lane::Data, flow) {
                        return;
                    }
                }
                continue;
            }
            // Background pages are read as the link drains them: a deep queue would stand
            // between a foreground page and the wire, and hold pages a cancel no longer wants.
            let queued = s.outbox.depths()[2];
            if !s.outbox.has_room(Lane::Data, BLOCK_SIZE * 3 / 2)
                || (!job.priority && queued >= 2 * DRR_QUANTUM)
            {
                return;
            }
            let allowed = s.shared.contains(&vault) && granted.contains(&vault);
            let legacy = job.legacy;
            let take = if legacy { V1_BLOCK_BATCH } else { 1 };
            let hashes: Vec<String> = (0..take).map_while(|_| job.hashes.pop_front()).collect();
            let request_id = job.request_id;
            let store = self.store(p);
            let faults = self.peers[p].faults.clone();
            let mut pages: Vec<(String, Vec<u8>)> = Vec::new();
            let mut failed: Vec<BlockFailure> = Vec::new();
            for hash in hashes {
                if !allowed {
                    failed.push(BlockFailure {
                        hash,
                        error: BlockError::Unauthorized,
                    });
                    continue;
                }
                faults.lock().unwrap_or_else(|e| e.into_inner()).serving = true;
                let read = store.blocks().read_block_typed(&vault, &hash);
                faults.lock().unwrap_or_else(|e| e.into_inner()).serving = false;
                match read {
                    Ok(data) => pages.push((hash, data)),
                    Err(err) => failed.push(BlockFailure {
                        hash,
                        error: match err {
                            BlockReadError::Missing => BlockError::Missing,
                            BlockReadError::Corrupt => BlockError::Corrupt,
                            BlockReadError::Storage(_) => BlockError::StorageError,
                            BlockReadError::KeyUnavailable => BlockError::Unauthorized,
                        },
                    }),
                }
            }
            let counters = self.rt(p).transfers.counters_mut(&vault);
            counters.sender_reads_failed += failed.len() as u64;
            counters.pages_served += pages.len() as u64;
            let served = pages.len() as u64;
            if let Some(job) = self.session(p, r).and_then(|s| s.serve.front_mut()) {
                job.failed.extend(failed);
            }
            if legacy {
                // The legacy reply has no way to say a page is missing: it is left out.
                if !pages.is_empty() {
                    let msg = Msg::BlockBatch {
                        vault_id: vault.clone(),
                        blocks: pages
                            .iter()
                            .map(|(hash, data)| WireBlock {
                                hash: hash.clone(),
                                data_b64: gz_encode(data),
                            })
                            .collect(),
                    };
                    if !self.send(p, r, &msg, Lane::Data, flow) {
                        return;
                    }
                }
            } else {
                for (hash, data) in pages {
                    let msg = Msg::Block {
                        request_id,
                        vault_id: vault.clone(),
                        hash,
                        data_b64: b64_encode(&data),
                    };
                    if !self.send(p, r, &msg, Lane::Data, flow) {
                        return;
                    }
                }
            }
            if served > 0 {
                let stats = self.stats(p, r);
                stats.blocks_tx += served;
                stats.last_block_tx_ms.insert(vault, now);
            }
        }
    }

    // -- Inbound ----------------------------------------------------------------------------------

    async fn on_msg(&mut self, p: usize, r: usize, msg: Msg) {
        let now = self.now_ms;
        let Some(key) = self.peer_key(p, r) else {
            return;
        };
        let (shared, caps) = {
            let s = self.session(p, r).expect("session");
            (s.shared.clone(), s.caps)
        };
        if let Some(vault) = msg.vault() {
            // Isolation on the wire: `personal` never crosses a link that touches minisforum,
            // and nothing travels for a vault the session does not share.
            if vault == PERSONAL && (p == MINI || r == MINI) {
                self.violation(format!(
                    "{} frame for personal on {}->{}",
                    msg.name(),
                    NODES[r],
                    NODES[p]
                ));
                return;
            }
            if !shared.contains(vault) {
                match &msg {
                    // Requests for an unshared vault are answered, with a refusal.
                    Msg::BlockRequest { .. }
                    | Msg::ManifestRequest { .. }
                    | Msg::OpRequest { .. }
                    | Msg::WantBlocks { .. }
                    | Msg::WantLineage { .. } => {}
                    _ => {
                        self.violation(format!(
                            "{} frame for unshared vault {vault} on {}->{}",
                            msg.name(),
                            NODES[r],
                            NODES[p]
                        ));
                        return;
                    }
                }
            }
        }
        match msg {
            Msg::SyncOps { ops } => {
                for op in ops {
                    self.recv_op(p, r, WireOp::Full { op }).await;
                    if self.session_id(p, r) != Some(key.1) {
                        return;
                    }
                }
                self.send_ack(p, r).await;
            }
            Msg::Ops { ops } => {
                for op in ops {
                    self.recv_op(p, r, op).await;
                    if self.session_id(p, r) != Some(key.1) {
                        return;
                    }
                }
                self.send_ack(p, r).await;
            }
            Msg::Ack {
                cursors,
                applied_cursors,
            } => {
                for vault in cursors.keys() {
                    if shared.contains(vault) {
                        self.rt(p).transfers.counters_mut(vault).acks_received += 1;
                        if let Some(&seq) = applied_cursors.get(vault).and_then(|c| c.get(NODES[p]))
                        {
                            assert!(seq <= cursors[vault][NODES[p]]);
                            self.stats(p, r).applied_ack.insert(vault.clone(), seq);
                        }
                    }
                }
            }
            Msg::WantBlocks { vault_id, hashes } => {
                if !shared.contains(&vault_id) {
                    return;
                }
                let s = self.session(p, r).expect("session");
                s.serve.push_back(ServeJob {
                    request_id: mix(2, s.serve.len() as u64 + now),
                    vault: vault_id,
                    hashes: hashes.into(),
                    failed: vec![],
                    priority: false,
                    legacy: true,
                });
            }
            Msg::BlockBatch { vault_id, blocks } => {
                for block in blocks {
                    let request_id = self.session(p, r).and_then(|s| {
                        s.legacy_requests
                            .iter()
                            .find(|(_, (vault, hashes))| {
                                *vault == vault_id && hashes.contains(&block.hash)
                            })
                            .map(|(id, _)| *id)
                    });
                    let Some(data) = gz_decode(&block.data_b64) else {
                        self.violation("undecodable legacy block");
                        continue;
                    };
                    let request_id = request_id.unwrap_or(0);
                    self.recv_block(p, r, request_id, &vault_id, &block.hash, data)
                        .await;
                    if self.session_id(p, r) != Some(key.1) {
                        return;
                    }
                    // A legacy reply has no end marker: a request ends with its last page.
                    let s = self.session(p, r).expect("session");
                    let finished = s.legacy_requests.get_mut(&request_id).is_some_and(|req| {
                        req.1.remove(&block.hash);
                        req.1.is_empty()
                    });
                    if finished {
                        s.legacy_requests.remove(&request_id);
                        self.rt(p).transfers.on_request_done(&key, request_id, now);
                        self.checkpoint_progress(p, &vault_id).await;
                    }
                }
            }
            Msg::ManifestRequest {
                request_id,
                vault_id,
                wants,
                priority,
            } => {
                self.serve_manifests(p, r, request_id, vault_id, wants, priority > 0)
                    .await
            }
            Msg::ManifestPart {
                request_id,
                vault_id,
                segment,
            } => {
                self.peers[p].stats.manifest_segments += 1;
                let outcome = self
                    .rt(p)
                    .manifests
                    .on_segment(&key, request_id, &vault_id, segment, now);
                self.on_manifest_outcome(p, &vault_id, outcome).await;
            }
            Msg::ManifestDone {
                request_id,
                vault_id,
                failed,
            } => {
                for failure in failed {
                    let outcome = self
                        .rt(p)
                        .manifests
                        .on_failure(&key, request_id, &vault_id, &failure, now);
                    self.on_manifest_outcome(p, &vault_id, outcome).await;
                    if !self.online(p) {
                        return;
                    }
                }
                let outcomes = self.rt(p).manifests.on_request_done(&key, request_id, now);
                for outcome in outcomes {
                    self.on_manifest_outcome(p, &vault_id, outcome).await;
                    if !self.online(p) {
                        return;
                    }
                }
            }
            Msg::BlockRequest {
                request_id,
                vault_id,
                hashes,
                priority,
                ..
            } => {
                let granted = self.peers[p]
                    .grants
                    .get(&r)
                    .is_some_and(|g| g.contains(&vault_id));
                let s = self.session(p, r).expect("session");
                let refusal = if !shared.contains(&vault_id) || !granted {
                    Some(BlockError::Unauthorized)
                } else if s.serve.len() >= SERVE_QUEUE_MAX {
                    Some(BlockError::Busy)
                } else {
                    None
                };
                if let Some(error) = refusal {
                    let flow = FlowKey {
                        vault: vault_ix(&vault_id),
                        job: request_id,
                        foreground: priority > 0,
                    };
                    let msg = Msg::BlockDone {
                        request_id,
                        vault_id,
                        failed: hashes
                            .into_iter()
                            .map(|hash| BlockFailure { hash, error })
                            .collect(),
                    };
                    self.send(p, r, &msg, Lane::Data, flow);
                    return;
                }
                let job = ServeJob {
                    request_id,
                    vault: vault_id,
                    hashes: hashes.into(),
                    failed: vec![],
                    priority: priority > 0,
                    legacy: false,
                };
                // A foreground request is served before every background one, including one
                // that is part way through: the rest of its pages follow.
                let at = if job.priority {
                    s.serve
                        .iter()
                        .position(|queued| !queued.priority)
                        .unwrap_or(s.serve.len())
                } else {
                    s.serve.len()
                };
                s.serve.insert(at, job);
            }
            Msg::Block {
                request_id,
                vault_id,
                hash,
                data_b64,
            } => {
                let Some(data) = b64_decode(&data_b64) else {
                    self.violation("undecodable block");
                    return;
                };
                self.recv_block(p, r, request_id, &vault_id, &hash, data)
                    .await;
            }
            Msg::BlockDone {
                request_id,
                vault_id,
                failed,
            } => {
                let transfers = &mut self.rt(p).transfers;
                for failure in &failed {
                    transfers.on_block_failed(&key, request_id, &failure.hash, failure.error, now);
                }
                transfers.on_request_done(&key, request_id, now);
                self.checkpoint_progress(p, &vault_id).await;
            }
            Msg::BlockCancel { request_id } => {
                if let Some(s) = self.session(p, r) {
                    // The request being served finishes its current page; queued ones go.
                    let serving = s.serve.front().map(|job| job.request_id);
                    s.serve
                        .retain(|job| job.request_id != request_id || serving == Some(request_id));
                    if let Some(job) = s.serve.front_mut()
                        && job.request_id == request_id
                    {
                        job.hashes.clear();
                    }
                }
            }
            Msg::OpRequest {
                vault_id,
                origin_node,
                origin_seq,
            } => {
                let granted = self.peers[p]
                    .grants
                    .get(&r)
                    .is_some_and(|g| g.contains(&vault_id));
                let op = if shared.contains(&vault_id) && granted {
                    self.store(p)
                        .op_at(vault_id.clone(), origin_node.clone(), origin_seq)
                        .await
                        .unwrap_or(None)
                } else {
                    None
                };
                let msg = Msg::OpReply {
                    vault_id,
                    origin_node,
                    origin_seq,
                    op,
                };
                self.send(p, r, &msg, Lane::Meta, FlowKey::default());
            }
            Msg::OpReply {
                vault_id,
                origin_node,
                origin_seq,
                op,
            } => {
                let id = JobId {
                    vault_id: vault_id.clone(),
                    origin_node,
                    origin_seq,
                };
                let was_pending = self.rt(p).pending_refs.remove(&id).is_some();
                if was_pending {
                    self.rt(p).manifests.cancel_waiter(&id);
                }
                match op {
                    Some(op) if was_pending || op.kind == OP_COMPACTED => {
                        self.ingest(p, r, op).await;
                    }
                    // The source still holds the op, so its pages are worth another try.
                    Some(_) => self.schedule_revive(p, &vault_id),
                    None if was_pending => {
                        // The source has neither the manifests nor the op: start over.
                        self.close_session(p, r, "op unavailable", true);
                    }
                    None => {}
                }
            }
            Msg::WantLineage {
                vault_id,
                site_key,
                stamps,
            } => {
                if !caps.lineage1 || !shared.contains(&vault_id) {
                    return;
                }
                let entries = self
                    .store(p)
                    .lineage_entries(vault_id.clone(), site_key.clone(), stamps)
                    .await
                    .unwrap_or_default();
                let msg = Msg::Lineage {
                    vault_id,
                    site_key,
                    entries,
                };
                self.send(p, r, &msg, Lane::Meta, FlowKey::default());
            }
            Msg::Lineage {
                vault_id,
                site_key,
                entries,
            } => {
                if entries.is_empty() {
                    return;
                }
                match self
                    .store(p)
                    .apply_lineage_entries(vault_id, site_key, entries)
                    .await
                {
                    Ok(added) if added > 0 => {
                        let rt = self.rt(p);
                        rt.heads_dirty = true;
                        rt.jobs_dirty = true;
                    }
                    Ok(_) => {}
                    Err(err) => self.violation(format!("lineage rejected: {err:#}")),
                }
            }
            Msg::Priority { targets } => {
                if let Some(s) = self.session(p, r) {
                    s.remote_foreground = targets;
                }
            }
        }
    }

    async fn send_ack(&mut self, p: usize, r: usize) {
        let Some(s) = self.session(p, r) else {
            return;
        };
        let vaults = s.local_vaults.clone();
        let cursors = self
            .store(p)
            .my_cursors(vaults.clone())
            .await
            .unwrap_or_default();
        // Receipt includes incomplete transfer jobs. Only a committed cursor is an
        // acknowledgment of durable content, just as in the production peer protocol.
        let applied_cursors = self.store(p).applied_cursors(vaults.clone()).await.unwrap();
        if self.send_control(
            p,
            r,
            &Msg::Ack {
                cursors,
                applied_cursors,
            },
        ) {
            for vault in vaults {
                self.rt(p).transfers.counters_mut(&vault).acks_sent += 1;
            }
        }
    }

    /// An op arrived from `r`. A delivery order forced on `p` may hold it back.
    async fn recv_op(&mut self, p: usize, r: usize, wire: WireOp) {
        let id = JobId::of(wire.op());
        if let Some(order) = self.gates.get(&p)
            && let Some(at) = order.iter().position(|gated| *gated == id)
            && !order[..at]
                .iter()
                .all(|earlier| self.delivered.contains(&(p, earlier.clone())))
        {
            self.trace(format!(
                "{} holds back {}:{} (forced order)",
                NODES[p], id.origin_node, id.origin_seq
            ));
            self.parked_ops.entry(p).or_default().push((r, wire));
            return;
        }
        self.deliver_op(p, r, wire).await;
    }

    /// Hands over the held-back ops whose turn has come.
    async fn release_parked(&mut self, p: usize) {
        loop {
            if !self.online(p) {
                return;
            }
            let Some(order) = self.gates.get(&p).cloned() else {
                return;
            };
            let parked = self.parked_ops.entry(p).or_default();
            let ready = parked.iter().position(|(_, wire)| {
                let id = JobId::of(wire.op());
                order.iter().position(|g| *g == id).is_none_or(|at| {
                    order[..at]
                        .iter()
                        .all(|earlier| self.delivered.contains(&(p, earlier.clone())))
                })
            });
            let Some(ready) = ready else {
                return;
            };
            let (from, wire) = parked.remove(ready);
            if self.session_id(p, from).is_some() {
                self.deliver_op(p, from, wire).await;
            }
        }
    }

    async fn deliver_op(&mut self, p: usize, r: usize, wire: WireOp) {
        let store = self.store(p);
        let Some(key) = self.peer_key(p, r) else {
            return;
        };
        let (op, files) = match wire {
            WireOp::Full { op } => {
                self.ingest(p, r, op).await;
                return;
            }
            WireOp::Refs { op, files } => (op, files),
        };
        let vault = op.vault_id.clone();
        // A version that is already stored or covered needs no manifests: it is recorded as
        // its lineage-only stub.
        if store.bundle_op_is_dead(&op).await.unwrap_or(false) {
            self.ingest(p, r, op).await;
            return;
        }
        let roots: Vec<String> = files.iter().map(|f| f.root_hash.clone()).collect();
        let (found, unknown) = match store.resolve_manifests(vault.clone(), roots).await {
            Ok(resolved) => resolved,
            Err(err) => {
                self.violation(format!("resolve_manifests failed: {err:#}"));
                return;
            }
        };
        if unknown.is_empty() {
            match reconstruct_site_op(&op, &files, &found) {
                Ok(canonical) => self.ingest(p, r, canonical).await,
                Err(err) => self.violation(format!("compact op did not rebuild: {err:#}")),
            }
            return;
        }
        let pending = PendingOp { op, files };
        let id = pending.job_id();
        let rt = self.rt(p);
        for file in &pending.files {
            if !unknown.contains(&file.root_hash) {
                continue;
            }
            if let Err(err) =
                rt.manifests
                    .want(&vault, &file.root_hash, file.size, id.clone(), &key)
            {
                self.violation(format!("manifest reference rejected: {err:#}"));
                return;
            }
        }
        self.trace(format!(
            "{} <- {} {}:{} compact, {} manifests to fetch",
            NODES[p],
            NODES[r],
            id.origin_node,
            id.origin_seq,
            unknown.len()
        ));
        let rt = self.rt(p);
        rt.transfers.counters_mut(&vault).manifests_requested += unknown.len() as u64;
        rt.pending_refs.insert(
            id,
            PendingRef {
                pending,
                from: r,
                session: key.1,
                unknown: unknown.into_iter().collect(),
            },
        );
    }

    /// Hands a canonical op to the store, as received from `r`.
    async fn ingest(&mut self, p: usize, r: usize, op: SyncOp) {
        let id = JobId::of(&op);
        let lineage1 = self.session(p, r).is_some_and(|s| s.caps.lineage1);
        let site = (op.kind == OP_SITE_BUNDLE || op.kind == OP_COMPACTED)
            .then(|| op.item_key.clone())
            .filter(|site| !site.is_empty());
        let vault = op.vault_id.clone();
        let kind = op.kind.clone();
        let result = self.store(p).apply_peer_op(NODES[r], op).await;
        self.trace(format!(
            "{} <- {} {}:{} {kind} ({}): {}",
            NODES[p],
            NODES[r],
            id.origin_node,
            id.origin_seq,
            id.vault_id,
            match &result {
                Ok(ApplyResult::Applied) => "applied".to_string(),
                Ok(ApplyResult::Duplicate) => "duplicate".to_string(),
                Ok(ApplyResult::NeedsBlocks(missing)) => format!("needs {} pages", missing.len()),
                Err(err) => format!("refused: {err:#}"),
            }
        ));
        if self.delivered.insert((p, id.clone())) {
            self.delivery_log.push((p, id.clone()));
        }
        match result {
            Ok(ApplyResult::Applied) => {
                // Only a version or its stub can move a head or retire a transfer.
                if site.is_some() {
                    let rt = self.rt(p);
                    rt.heads_dirty = true;
                    rt.jobs_dirty = true;
                    // A commit may rely on any page already here, so none counts as unflushed.
                    self.peers[p].torn_candidate = None;
                }
            }
            Ok(ApplyResult::Duplicate) => {}
            Ok(ApplyResult::NeedsBlocks(_)) => {
                let session = self.session_id(p, r);
                let rt = self.rt(p);
                rt.jobs_dirty = true;
                rt.announcers.entry(id.clone()).or_default().extend(session);
                if self.checkpoint(p, KillPoint::AfterAnnounced) {
                    return;
                }
            }
            Err(err) => {
                let text = format!("{err:#}");
                if text.contains("no longer shared") {
                    self.peers[p].stats.forbidden += 1;
                } else {
                    self.violation(format!(
                        "{} rejected {}:{} from {}: {text}",
                        NODES[p], id.origin_node, id.origin_seq, NODES[r]
                    ));
                }
                return;
            }
        }
        if lineage1 && let Some(site) = site {
            self.want_lineage(p, r, &vault, &site).await;
        }
    }

    /// Asks `r` for the lineage of versions `p` only knows as someone's parent.
    async fn want_lineage(&mut self, p: usize, r: usize, vault: &str, site: &str) {
        let stamps = match self
            .store(p)
            .missing_lineage_stamps(vault.to_string(), site.to_string())
            .await
        {
            Ok(stamps) if !stamps.is_empty() => stamps,
            _ => return,
        };
        let Some(s) = self.session(p, r) else {
            return;
        };
        if !s
            .lineage_asked
            .insert((vault.to_string(), site.to_string(), stamps.clone()))
        {
            return;
        }
        self.peers[p].stats.lineage_requests += 1;
        self.send_control(
            p,
            r,
            &Msg::WantLineage {
                vault_id: vault.to_string(),
                site_key: site.to_string(),
                stamps,
            },
        );
    }

    async fn serve_manifests(
        &mut self,
        p: usize,
        r: usize,
        request_id: u64,
        vault: String,
        wants: Vec<ManifestWant>,
        foreground: bool,
    ) {
        let allowed = self
            .session(p, r)
            .is_some_and(|s| s.caps.refs1 && s.shared.contains(&vault))
            && self.peers[p]
                .grants
                .get(&r)
                .is_some_and(|g| g.contains(&vault));
        let flow = FlowKey {
            vault: vault_ix(&vault),
            job: mix(3, request_id),
            foreground,
        };
        let mut failed = Vec::new();
        let roots: Vec<String> = wants.iter().map(|w| w.root_hash.clone()).collect();
        let found = if allowed {
            self.store(p)
                .resolve_manifests(vault.clone(), roots)
                .await
                .map(|(found, _)| found)
                .unwrap_or_default()
        } else {
            Default::default()
        };
        let per_segment = match self.cfg.segment_blocks {
            0 => MANIFEST_SEGMENT_BLOCKS,
            n => n,
        };
        for want in wants {
            let error = if !allowed {
                BlockError::Unauthorized
            } else if let Some(manifest) = found.get(&want.root_hash) {
                let segments = segment_manifest(manifest, want.offset, per_segment);
                if !segments.is_empty() {
                    for segment in segments {
                        let msg = Msg::ManifestPart {
                            request_id,
                            vault_id: vault.clone(),
                            segment,
                        };
                        if !self.send(p, r, &msg, Lane::Meta, flow) {
                            return;
                        }
                    }
                    continue;
                }
                BlockError::Invalid
            } else {
                BlockError::Missing
            };
            failed.push(ManifestFailure {
                root_hash: want.root_hash,
                error,
            });
        }
        let msg = Msg::ManifestDone {
            request_id,
            vault_id: vault,
            failed,
        };
        self.send(p, r, &msg, Lane::Meta, flow);
    }

    async fn on_manifest_outcome(&mut self, p: usize, vault: &str, outcome: ManifestOutcome) {
        match outcome {
            ManifestOutcome::Ignored | ManifestOutcome::Retry { .. } => {}
            ManifestOutcome::Progress => {
                self.checkpoint(p, KillPoint::MidManifestFetch);
            }
            ManifestOutcome::Complete { manifest, waiters } => {
                self.peers[p].stats.manifests_resolved += 1;
                self.rt(p).transfers.counters_mut(vault).manifests_resolved += 1;
                let root = manifest.root_hash.clone();
                if let Err(err) = self
                    .store(p)
                    .stage_manifest(vault.to_string(), None, manifest)
                    .await
                {
                    self.violation(format!("verified manifest refused: {err:#}"));
                    return;
                }
                for waiter in waiters {
                    let complete =
                        self.rt(p)
                            .pending_refs
                            .get_mut(&waiter)
                            .is_some_and(|pending| {
                                pending.unknown.remove(&root);
                                pending.unknown.is_empty()
                            });
                    if complete {
                        self.finish_pending(p, &waiter).await;
                    }
                    if !self.online(p) {
                        return;
                    }
                }
            }
            ManifestOutcome::Fallback { waiters, .. } => {
                self.rt(p).transfers.counters_mut(vault).manifests_failed += 1;
                for waiter in waiters {
                    self.manifest_fallback(p, &waiter).await;
                }
            }
        }
    }

    /// Applies a compact op once every manifest it references is staged.
    async fn finish_pending(&mut self, p: usize, id: &JobId) {
        let Some(pending) = self.rt(p).pending_refs.get(id) else {
            return;
        };
        let roots: Vec<String> = pending
            .pending
            .files
            .iter()
            .map(|f| f.root_hash.clone())
            .collect();
        let from = pending.from;
        let Ok((found, unknown)) = self
            .store(p)
            .resolve_manifests(id.vault_id.clone(), roots)
            .await
        else {
            return;
        };
        if !unknown.is_empty() {
            return;
        }
        let pending = self.rt(p).pending_refs.remove(id).expect("checked above");
        match pending.pending.canonical(&found) {
            Ok(op) => self.ingest(p, from, op).await,
            Err(err) => self.violation(format!("compact op did not rebuild: {err:#}")),
        }
    }

    /// A manifest could not be fetched: ask the announcer for the canonical op instead.
    async fn manifest_fallback(&mut self, p: usize, id: &JobId) {
        let Some(pending) = self.rt(p).pending_refs.get(id) else {
            return;
        };
        let (from, session) = (pending.from, pending.session);
        self.peers[p].stats.manifest_fallbacks += 1;
        if self.session_id(p, from) != Some(session) {
            self.rt(p).pending_refs.remove(id);
            return;
        }
        self.peers[p].stats.op_requests += 1;
        self.send_control(
            p,
            from,
            &Msg::OpRequest {
                vault_id: id.vault_id.clone(),
                origin_node: id.origin_node.clone(),
                origin_seq: id.origin_seq,
            },
        );
    }

    /// A page arrived from `r`. It is verified, written to the real block store and reported to
    /// the scheduler; a job it completes is committed.
    async fn recv_block(
        &mut self,
        p: usize,
        r: usize,
        request_id: u64,
        vault: &str,
        hash: &str,
        data: Vec<u8>,
    ) {
        let now = self.now_ms;
        let Some(key) = self.peer_key(p, r) else {
            return;
        };
        if !self.rt(p).transfers.accepts_block(vault, hash) {
            self.peers[p].stats.unsolicited += 1;
            return;
        }
        let counters = self.rt(p).transfers.counters_mut(vault);
        counters.pages_received += 1;
        counters.bytes_received += data.len() as u64;
        if hash_hex(&data) != hash {
            self.rt(p)
                .transfers
                .on_block_failed(&key, request_id, hash, BlockError::Corrupt, now);
            return;
        }
        let store = self.store(p);
        // A page that was asked for although a file exists is one that failed verification:
        // it is replaced, not trusted.
        let existed = store.blocks().has_block(vault, hash);
        let written = if existed {
            store.blocks().put_block_replacing(vault, hash, &data)
        } else {
            store.blocks().put_block_typed(vault, hash, &data)
        };
        if let Err(err) = written {
            self.peers[p].stats.write_failures += 1;
            self.rt(p)
                .transfers
                .on_local_write_failed(&key, request_id, hash, now);
            let reason = if err.is_storage_full() {
                "storage_full"
            } else {
                "storage_error"
            };
            for id in self.rt(p).transfers.job_ids(vault) {
                let _ = store
                    .mark_transfer_job_blocked(
                        id.vault_id,
                        id.origin_node,
                        id.origin_seq,
                        reason.to_string(),
                    )
                    .await;
            }
            return;
        }
        if existed {
            self.peers[p].stats.pages_repaired += 1;
        } else {
            self.peers[p].torn_candidate = Some((vault.to_string(), hash.to_string()));
        }
        self.peers[p].stats.pages_stored += 1;
        self.rt(p).progressed.insert(vault.to_string());
        if self.checkpoint(p, KillPoint::AfterFirstPage) {
            return;
        }
        let ready = self
            .rt(p)
            .transfers
            .on_block_stored(vault, hash, data.len(), now);
        if ready.is_empty() && self.checkpoint(p, KillPoint::MidBlockWindow) {
            return;
        }
        for id in ready {
            if self.checkpoint(p, KillPoint::AllPagesPreCommit) {
                return;
            }
            self.complete_job(p, &id).await;
            if !self.online(p) {
                return;
            }
        }
    }

    /// Records progress of the vault's jobs in the store, which also extends their pins and
    /// clears a blocked state. A reply that stored nothing is not progress.
    async fn checkpoint_progress(&mut self, p: usize, vault: &str) {
        if !self.rt(p).progressed.contains(vault) {
            return;
        }
        let now = self.now_ms;
        let interval = self.cfg.progress_interval_ms;
        let store = self.store(p);
        for id in self.rt(p).transfers.job_ids(vault) {
            let last = self.rt(p).progress_at.get(&id).copied();
            if last.is_some_and(|at| at + interval > now) {
                continue;
            }
            self.rt(p).progress_at.insert(id.clone(), now);
            self.rt(p).progressed.remove(vault);
            let _ = store
                .mark_transfer_job_progress(id.vault_id, id.origin_node, id.origin_seq)
                .await;
        }
    }

    // -- Jobs -------------------------------------------------------------------------------------

    /// Reconciles the scheduler with the store. The store's `transfer_jobs` are the truth about
    /// what to fetch: every `target` is scheduled with each session that shares its vault as a
    /// source, a `newest` waits for its target, and anything else leaves the scheduler.
    async fn sync_jobs(&mut self, p: usize) {
        let now = self.now_ms;
        self.rt(p).jobs_dirty = false;
        let store = self.store(p);
        let jobs = match store.list_active_transfer_jobs(None).await {
            Ok(jobs) => jobs,
            Err(err) => {
                self.violation(format!("{} cannot list jobs: {err:#}", NODES[p]));
                return;
            }
        };
        let mut per_site: BTreeMap<(String, String), usize> = BTreeMap::new();
        for job in &jobs {
            *per_site
                .entry((job.vault_id.clone(), job.site_key.clone()))
                .or_default() += 1;
        }
        let most = per_site.values().copied().max().unwrap_or(0);
        self.peers[p].stats.max_site_jobs = self.peers[p].stats.max_site_jobs.max(most);

        // A job delivered by a peer that lost its grant is dropped without committing.
        for job in &jobs {
            let Some(via) = job
                .via_peer
                .as_ref()
                .and_then(|via| NODES.iter().position(|n| n == via))
            else {
                continue;
            };
            let granted = self.peers[p]
                .grants
                .get(&via)
                .is_some_and(|g| g.contains(&job.vault_id));
            if !granted {
                let id = JobId {
                    vault_id: job.vault_id.clone(),
                    origin_node: job.origin_node.clone(),
                    origin_seq: job.origin_seq,
                };
                self.complete_job(p, &id).await;
                if !self.online(p) {
                    return;
                }
            }
        }
        if self.rt(p).jobs_dirty {
            return;
        }

        let targets: BTreeMap<JobId, &squishy::sync::TransferJobInfo> = jobs
            .iter()
            .filter(|job| job.role == JobRole::Target)
            .map(|job| {
                (
                    JobId {
                        vault_id: job.vault_id.clone(),
                        origin_node: job.origin_node.clone(),
                        origin_seq: job.origin_seq,
                    },
                    job,
                )
            })
            .collect();
        let scheduled: Vec<JobId> = {
            let rt = self.rt(p);
            rt.transfers
                .vaults()
                .iter()
                .flat_map(|vault| rt.transfers.job_ids(vault))
                .collect()
        };
        for id in scheduled {
            if !targets.contains_key(&id) {
                let cancels = self.rt(p).transfers.cancel_job(&id);
                self.rt(p).job_sources.remove(&id);
                self.send_block_cancels(p, cancels);
            }
        }
        for (id, job) in targets {
            if self.rt(p).abandoned.contains(&id) {
                continue;
            }
            // Pages are asked of the peers that announced the op. A job that outlived its
            // announcers (a restart, a dropped session) asks every peer sharing the vault.
            let rt = self.rt(p);
            let sharing: Vec<(usize, u64)> = rt
                .sessions
                .iter()
                .filter(|(_, s)| s.shared.contains(&id.vault_id))
                .map(|(r, s)| (*r, s.id))
                .collect();
            let announced: Vec<(usize, u64)> = sharing
                .iter()
                .filter(|(_, session)| {
                    rt.announcers
                        .get(&id)
                        .is_some_and(|sessions| sessions.contains(session))
                })
                .copied()
                .collect();
            let sources = if announced.is_empty() {
                sharing
            } else {
                announced
            };
            if sources.is_empty() {
                continue;
            }
            let known = self.rt(p).transfers.job_state(&id) != JobState::Unknown;
            let mut missing = Vec::new();
            let pending = if known {
                self.rt(p).transfers.pending(&id).cloned()
            } else {
                missing = store.blocks().missing_blocks(&id.vault_id, &job.blocks);
                if missing.is_empty() {
                    // Every page is already here (shared with other files, or fetched before
                    // a restart): commit, or learn which pages fail verification.
                    match self.complete_job(p, &id).await {
                        Some(still) => missing = still,
                        None => continue,
                    }
                    if !self.online(p) {
                        return;
                    }
                }
                // The scheduler only reads the op's identity, site and epoch; the store keeps
                // the op itself in the job row and commits from there.
                Some(PendingOp {
                    op: SyncOp {
                        vault_id: id.vault_id.clone(),
                        origin_node: id.origin_node.clone(),
                        origin_seq: id.origin_seq,
                        hlc: 0,
                        kind: OP_SITE_BUNDLE.to_string(),
                        item_key: job.site_key.clone(),
                        payload: json!({ "epoch": job.epoch }),
                        tombstone: false,
                    },
                    files: vec![],
                })
            };
            let Some(pending) = pending else {
                continue;
            };
            for (r, session) in sources {
                let fresh = self
                    .rt(p)
                    .job_sources
                    .entry(id.clone())
                    .or_default()
                    .insert(session);
                if !fresh {
                    continue;
                }
                self.rt(p).progress_at.entry(id.clone()).or_insert(now);
                let key: PeerKey = (NODES[r].to_string(), session);
                let added = self.rt(p).transfers.add_job(
                    id.clone(),
                    pending.clone(),
                    missing.clone(),
                    &key,
                    now,
                );
                self.send_block_cancels(p, added.cancels);
                // A job the scheduler set aside for a newer one of the same site stays a
                // target in the store and is scheduled again once that one is done.
                for (dropped, _) in &added.superseded {
                    self.rt(p).job_sources.remove(dropped);
                }
                match added.state {
                    JobState::Superseded => break,
                    JobState::Ready => {
                        self.complete_job(p, &id).await;
                        if !self.online(p) {
                            return;
                        }
                        break;
                    }
                    _ => {}
                }
            }
        }
    }

    /// Commits a job whose pages are all here. Returns the pages the store still wants when
    /// the job is not in the scheduler to take them.
    async fn complete_job(&mut self, p: usize, id: &JobId) -> Option<Vec<String>> {
        let now = self.now_ms;
        let result = self
            .store(p)
            .complete_transfer_job(id.vault_id.clone(), id.origin_node.clone(), id.origin_seq)
            .await;
        match result {
            Ok(JobCompletion::Applied) => {
                let rt = self.rt(p);
                rt.transfers.finish_job(id);
                rt.job_sources.remove(id);
                rt.announcers.remove(id);
                rt.progress_at.remove(id);
                rt.bad_commits.remove(id);
                rt.heads_dirty = true;
                rt.jobs_dirty = true;
                self.peers[p].torn_candidate = None;
                self.peers[p].stats.jobs_completed += 1;
                self.trace(format!(
                    "{} committed {}:{} ({})",
                    NODES[p], id.origin_node, id.origin_seq, id.vault_id
                ));
                if self.checkpoint(p, KillPoint::PostCommitPreAck) {
                    return None;
                }
                let remotes: Vec<usize> = self
                    .rt(p)
                    .sessions
                    .iter()
                    .filter(|(_, s)| s.shared.contains(&id.vault_id))
                    .map(|(r, _)| *r)
                    .collect();
                for r in remotes {
                    self.send_ack(p, r).await;
                }
                None
            }
            Ok(JobCompletion::NeedsBlocks(missing)) => {
                self.peers[p].stats.rechecks += 1;
                // A page that still fails after being fetched again and again will never
                // commit: report it instead of fetching it for ever.
                let tries = self.rt(p).bad_commits.entry(id.clone()).or_default();
                *tries += 1;
                if *tries > 24 {
                    let cancels = self.rt(p).transfers.cancel_job(id);
                    self.send_block_cancels(p, cancels);
                    if self.rt(p).abandoned.insert(id.clone()) {
                        self.violation(format!(
                            "{} cannot commit {}:{}: {} pages keep failing verification",
                            NODES[p],
                            id.origin_node,
                            id.origin_seq,
                            missing.len()
                        ));
                    }
                    return None;
                }
                let recheck = self.rt(p).transfers.on_recheck(id, missing.clone(), now);
                self.send_block_cancels(p, recheck.cancels);
                (recheck.state == JobState::Unknown).then_some(missing)
            }
            Ok(JobCompletion::Revoked) => {
                let cancels = self.rt(p).transfers.cancel_job(id);
                self.rt(p).job_sources.remove(id);
                self.send_block_cancels(p, cancels);
                self.peers[p].stats.jobs_revoked += 1;
                self.rt(p).jobs_dirty = true;
                self.trace(format!(
                    "{} dropped revoked job {}:{}",
                    NODES[p], id.origin_node, id.origin_seq
                ));
                // The cursor went back, and only a handshake tells the other peers.
                let remotes: Vec<usize> = self
                    .rt(p)
                    .sessions
                    .iter()
                    .filter(|(_, s)| s.shared.contains(&id.vault_id))
                    .map(|(r, _)| *r)
                    .collect();
                for r in remotes {
                    self.close_session(p, r, "cursor went back", true);
                }
                None
            }
            Ok(JobCompletion::Gone) => {
                let cancels = self.rt(p).transfers.cancel_job(id);
                self.rt(p).job_sources.remove(id);
                self.send_block_cancels(p, cancels);
                self.rt(p).jobs_dirty = true;
                None
            }
            Err(err) => {
                self.violation(format!("{} could not complete a job: {err:#}", NODES[p]));
                None
            }
        }
    }

    /// A job whose pages ran out of attempts. The store may hold a newer version to fetch
    /// instead; otherwise the announcer is asked whether it replaced the op, and the pages get
    /// fresh attempts later.
    async fn check_stalled(&mut self, p: usize) {
        let store = self.store(p);
        let stalled: Vec<JobId> = {
            let rt = self.rt(p);
            rt.transfers
                .vaults()
                .iter()
                .flat_map(|vault| rt.transfers.stalled_jobs(vault))
                .filter(|id| !rt.stall_handled.contains(id))
                .collect()
        };
        for id in stalled {
            self.rt(p).stall_handled.insert(id.clone());
            let (vault, origin, seq) = (id.vault_id.clone(), id.origin_node.clone(), id.origin_seq);
            let _ = store
                .mark_transfer_job_blocked(
                    vault.clone(),
                    origin.clone(),
                    seq,
                    "source_missing".into(),
                )
                .await;
            if store
                .switch_target_to_newest(vault.clone(), origin.clone(), seq, true)
                .await
                .unwrap_or(false)
            {
                self.peers[p].stats.target_switches += 1;
                let rt = self.rt(p);
                rt.jobs_dirty = true;
                rt.heads_dirty = true;
                continue;
            }
            let sources: Vec<(usize, bool)> = self
                .rt(p)
                .sessions
                .iter()
                .filter(|(_, s)| s.shared.contains(&vault))
                .map(|(r, s)| (*r, s.caps.blocks2))
                .collect();
            for (r, blocks2) in sources {
                if blocks2 {
                    self.peers[p].stats.op_requests += 1;
                    self.send_control(
                        p,
                        r,
                        &Msg::OpRequest {
                            vault_id: vault.clone(),
                            origin_node: origin.clone(),
                            origin_seq: seq,
                        },
                    );
                } else {
                    // A legacy peer cannot be asked for one op: report a cursor just below
                    // it at a fresh handshake, and it announces the op (or its stub) again.
                    self.peers[p].stats.cursor_regressions += 1;
                    self.peers[p]
                        .cursor_regress
                        .insert((vault.clone(), origin.clone()), seq - 1);
                    self.close_session(p, r, "ask for an op again", true);
                }
            }
            self.schedule_revive(p, &vault);
        }
        if self.online(p) && self.rt(p).jobs_dirty {
            for _ in 0..4 {
                if !self.online(p) || !self.rt(p).jobs_dirty {
                    break;
                }
                self.sync_jobs(p).await;
            }
        }
    }

    fn schedule_revive(&mut self, p: usize, vault: &str) {
        if !self.rt(p).revive_pending.insert(vault.to_string()) {
            return;
        }
        let life = self.peers[p].life;
        self.push_event(
            self.now_ms + REVIVE_MS,
            Ev::Revive {
                peer: p,
                life,
                vault: vault.to_string(),
            },
        );
    }

    /// Reads `p`'s heads. A head only ever moves to a larger stamp: anything else is old state
    /// coming back.
    async fn observe_heads(&mut self, p: usize) {
        self.rt(p).heads_dirty = false;
        let store = self.store(p);
        for vault in VAULTS {
            if !store.vault_exists(vault) {
                continue;
            }
            let Ok(heads) = store.site_heads(vault.to_string()).await else {
                continue;
            };
            for head in heads {
                let stamp = Stamp {
                    epoch: head.epoch,
                    node_id: head.node_id,
                };
                let key = (vault.to_string(), head.site_key.clone());
                if let Some(last) = self.peers[p].last_heads.get(&key)
                    && stamp < *last
                {
                    self.violation(format!(
                        "{} head of {vault}/{} went back from {last:?} to {stamp:?}",
                        NODES[p], head.site_key
                    ));
                }
                self.peers[p]
                    .first_seen
                    .entry((vault.to_string(), head.site_key, stamp.clone()))
                    .or_insert(self.now_ms);
                self.peers[p].last_heads.insert(key, stamp);
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Actions: edits, grants, faults, garbage collection
// ---------------------------------------------------------------------------------------------

/// A sweep stopped between fixing its keep set and unlinking anything.
struct PausedGc {
    release: std::sync::mpsc::Sender<()>,
    task: tokio::task::JoinHandle<anyhow::Result<usize>>,
}

impl SimCluster {
    /// The head `p` holds for a site, with the content the ground truth has for that stamp.
    async fn head_of(&mut self, p: usize, vault: &str, site: &str) -> (Stamp, Arc<SiteContent>) {
        let view = self
            .store(p)
            .bundle_view(vault.to_string(), site.to_string())
            .await
            .expect("bundle view");
        let Some(view) = view else {
            return (Stamp::root(), Arc::default());
        };
        let stamp = Stamp {
            epoch: view.epoch,
            node_id: view.node_id,
        };
        match self.truth.content(group_of(p, vault), site, &stamp) {
            Some(content) => (stamp, content),
            None => {
                self.violation(format!(
                    "{} holds {vault}/{site} at {stamp:?}, which nobody authored",
                    NODES[p]
                ));
                (stamp, Arc::default())
            }
        }
    }

    /// Edits a site as a browser would: read the head, change it, push the result built on it.
    async fn edit(
        &mut self,
        p: usize,
        vault: &str,
        site: &str,
        change: impl FnOnce(&mut SiteContent),
    ) -> Edited {
        if !self.online(p) {
            return Edited::Offline;
        }
        let (base, current) = self.head_of(p, vault, site).await;
        let mut next = (*current).clone();
        change(&mut next);
        if next == *current {
            return Edited::Unchanged;
        }
        self.push_version(p, vault, site, base, next).await
    }

    /// Pushes `content` as a version built on `base`, whatever `p`'s head is.
    async fn push_version(
        &mut self,
        p: usize,
        vault: &str,
        site: &str,
        base: Stamp,
        content: SiteContent,
    ) -> Edited {
        if !self.online(p) {
            return Edited::Offline;
        }
        let store = self.store(p);
        let group = group_of(p, vault);
        let faults_before = self.write_faults_hit(p);
        // As a client does, upload every file the site's head does not already hold. A push
        // may only reference content of that head or content uploaded for it.
        let (_, held) = self.head_of(p, vault, site).await;
        let mut failure = None;
        for (path, file) in &content.files {
            if held.files.values().any(|known| known.root == file.root) {
                continue;
            }
            if let Err(err) = self.upload(p, vault, site, path, file).await {
                failure = Some(err);
                break;
            }
        }
        let pushed = match failure {
            Some(err) => Err(err),
            None => store
                .push_client_bundle(
                    vault.to_string(),
                    site.to_string(),
                    base,
                    content.client_bundle(site),
                    DEVICE.to_string(),
                    Source::Local,
                )
                .await
                .map_err(|e| format!("{e:#}")),
        };
        let outcome = match pushed {
            Ok(outcome) => outcome,
            Err(err) => {
                // A full or failing disk refuses the write and leaves the last state whole.
                self.peers[p].stats.edits_rejected += 1;
                if self.write_faults_hit(p) == faults_before {
                    self.violation(format!("{} refused an edit: {err}", NODES[p]));
                }
                self.trace(format!("{} edit of {vault}/{site} refused", NODES[p]));
                return Edited::Rejected;
            }
        };
        let stamp = Stamp {
            epoch: outcome.epoch,
            node_id: outcome.node_id,
        };
        if self.truth.content(group, site, &stamp).is_some() {
            return Edited::Unchanged;
        }
        let lineage = store
            .lineage_entries(vault.to_string(), site.to_string(), vec![stamp.clone()])
            .await
            .ok()
            .and_then(|mut entries| entries.pop());
        let Some(lineage) = lineage else {
            self.violation(format!("no lineage for the new version {stamp:?}"));
            return Edited::Rejected;
        };
        self.truth.record(
            group,
            site,
            stamp.clone(),
            Stamp {
                epoch: lineage.parent_epoch,
                node_id: lineage.parent_node_id,
            },
            lineage.resolves,
            Arc::new(content),
        );
        self.peers[p].stats.edits += 1;
        self.rt(p).heads_dirty = true;
        self.trace(format!(
            "{} authored {vault}/{site} {}@{} applied={}",
            NODES[p], stamp.epoch, stamp.node_id, outcome.applied
        ));
        self.settle(p).await;
        Edited::Version {
            stamp,
            applied: outcome.applied,
        }
    }

    fn write_faults_hit(&self, p: usize) -> u64 {
        self.peers[p]
            .faults
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .writes_failed
    }

    /// Stores a file's pages and its manifest on `p`, ready for a bundle to reference.
    async fn upload(
        &mut self,
        p: usize,
        vault: &str,
        site: &str,
        path: &str,
        file: &FileEntry,
    ) -> Result<(), String> {
        let store = self.store(p);
        let chunk = self.cfg.upload_chunk.max(1);
        if let FileSpec::Pooled { pool, .. } = &file.spec
            && *pool > 0
        {
            // A pooled file repeats few pages: write each once and stage the manifest, which
            // is what the chunked upload ends up doing without hashing every repeat.
            let mut written = BTreeSet::new();
            for (i, hash) in file.blocks.iter().enumerate() {
                if written.insert(hash.clone()) && !store.blocks().has_block(vault, hash) {
                    store
                        .blocks()
                        .put_block(vault, hash, &file.spec.page(i as u32))
                        .map_err(|e| format!("{e:#}"))?;
                }
            }
            return store
                .stage_manifest(vault.to_string(), None, file.manifest())
                .await
                .map_err(|e| format!("{e:#}"));
        }
        let pages_per_chunk = (chunk / BLOCK_SIZE).max(1) as u32;
        let mut offset = 0u64;
        let mut page = 0u32;
        loop {
            let bytes: Vec<u8> = match &file.spec {
                FileSpec::Bytes(all) => {
                    let end = (offset as usize + chunk).min(all.len());
                    all[offset as usize..end].to_vec()
                }
                spec => {
                    let end = (page + pages_per_chunk).min(spec.pages());
                    let bytes = (page..end).flat_map(|i| spec.page(i)).collect();
                    page = end;
                    bytes
                }
            };
            let len = bytes.len() as u64;
            let receipt = store
                .write_opfs_chunk(
                    vault.to_string(),
                    DEVICE.to_string(),
                    origin_of(site),
                    path.to_string(),
                    offset,
                    file.size,
                    1,
                    bytes,
                )
                .await
                .map_err(|e| format!("{e:#}"))?;
            offset += len;
            if receipt.complete {
                return match receipt.root_hash {
                    Some(root) if root == file.root => Ok(()),
                    other => Err(format!("upload of {path} produced root {other:?}")),
                };
            }
            if len == 0 {
                return Err(format!("upload of {path} did not complete"));
            }
        }
    }

    /// Makes the smallest open conflict of a site the head again.
    async fn restore_conflict(&mut self, p: usize, vault: &str, site: &str) -> Edited {
        if !self.online(p) {
            return Edited::Offline;
        }
        let store = self.store(p);
        let group = group_of(p, vault);
        let conflict = store
            .list_conflicts(Some(vault.to_string()), false)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|c| c.site_key == site)
            .min_by(|a, b| (a.epoch, &a.node_id).cmp(&(b.epoch, &b.node_id)));
        let Some(conflict) = conflict else {
            return Edited::Unchanged;
        };
        let loser = Stamp {
            epoch: conflict.epoch,
            node_id: conflict.node_id.clone(),
        };
        let Some(content) = self.truth.content(group, site, &loser) else {
            self.violation(format!("conflict {loser:?} was never authored"));
            return Edited::Rejected;
        };
        let outcome = match store
            .restore_conflict(conflict.conflict_id, Principal::Control, None)
            .await
        {
            Ok(outcome) => outcome,
            Err(err) => {
                self.violation(format!("restore failed: {err:#}"));
                return Edited::Rejected;
            }
        };
        let stamp = Stamp {
            epoch: outcome.epoch,
            node_id: outcome.node_id,
        };
        let lineage = store
            .lineage_entries(vault.to_string(), site.to_string(), vec![stamp.clone()])
            .await
            .ok()
            .and_then(|mut entries| entries.pop());
        let Some(lineage) = lineage else {
            self.violation(format!("no lineage for the restored version {stamp:?}"));
            return Edited::Rejected;
        };
        self.truth.record(
            group,
            site,
            stamp.clone(),
            Stamp {
                epoch: lineage.parent_epoch,
                node_id: lineage.parent_node_id,
            },
            lineage.resolves,
            content,
        );
        self.rt(p).heads_dirty = true;
        self.trace(format!(
            "{} restored {vault}/{site} {loser:?} as {stamp:?}",
            NODES[p]
        ));
        self.settle(p).await;
        Edited::Version {
            stamp,
            applied: outcome.applied,
        }
    }

    /// Writes (`Some(title)`) or deletes (`None`) a bookmark.
    async fn bookmark(&mut self, p: usize, vault: &str, id: &str, title: Option<&str>) {
        self.bookmarks(p, vault, &[(id.to_string(), title.map(String::from))])
            .await;
    }

    /// Writes and deletes bookmarks in one transaction: one op each.
    async fn bookmarks(&mut self, p: usize, vault: &str, changes: &[(String, Option<String>)]) {
        if !self.online(p) {
            return;
        }
        let group = group_of(p, vault);
        let (mut upserts, mut deletes) = (Vec::new(), Vec::new());
        for (id, title) in changes {
            match title {
                Some(title) => {
                    let item: BookmarkItem = serde_json::from_value(json!({
                        "id": id,
                        "title": title,
                        "url": format!("https://docs.example.com/{id}"),
                    }))
                    .expect("bookmark json");
                    self.truth
                        .bookmark_titles
                        .entry((group, id.clone()))
                        .or_default()
                        .insert(title.clone());
                    upserts.push(item);
                }
                None => {
                    self.truth.bookmark_deleted.insert((group, id.clone()));
                    deletes.push(id.clone());
                }
            }
        }
        if let Err(err) = self
            .store(p)
            .apply_bookmarks_delta(vault.to_string(), DEVICE.to_string(), upserts, deletes)
            .await
        {
            self.violation(format!("bookmark write failed: {err:#}"));
        }
        self.settle(p).await;
    }

    /// Grants or revokes `vault` for `r` on `p`. As in the real node, a session whose grants
    /// changed ends at once, and a transfer the revoked peer was delivering is dropped.
    async fn set_grant(&mut self, p: usize, r: usize, vault: &str, granted: bool) {
        if !self.online(p) {
            return;
        }
        let has = self.peers[p]
            .grants
            .get(&r)
            .is_some_and(|g| g.contains(vault));
        if has == granted {
            return;
        }
        if let Err(err) = self
            .store(p)
            .set_peer_vault(NODES[r].to_string(), vault.to_string(), granted)
            .await
        {
            self.violation(format!("set_peer_vault failed: {err:#}"));
            return;
        }
        let grants = self.peers[p].grants.entry(r).or_default();
        if granted {
            grants.insert(vault.to_string());
            self.revoked_at.remove(&(p, r, vault.to_string()));
        } else {
            grants.remove(vault);
            self.revoked_at
                .insert((p, r, vault.to_string()), self.now_ms);
        }
        self.trace(format!(
            "{} {} {vault} for {}",
            NODES[p],
            if granted { "granted" } else { "revoked" },
            NODES[r]
        ));
        self.close_session(p, r, "grants changed", true);
        let now = self.now_ms;
        let rt = self.rt(p);
        rt.transfers.on_state_change(vault, now);
        rt.jobs_dirty = true;
        self.settle(p).await;
        if self.online(r) {
            self.settle(r).await;
        }
    }

    fn fail_writes(&mut self, p: usize, count: u32, errno: i32) {
        let mut faults = self.peers[p]
            .faults
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        faults.write_fail = count;
        faults.write_errno = errno;
    }

    fn fail_serving(&mut self, p: usize, count: u32, kind: ReadFault) {
        let mut faults = self.peers[p]
            .faults
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        faults.serve_fail = count;
        faults.serve_kind = Some(kind);
    }

    fn clear_faults(&mut self, p: usize) {
        let mut faults = self.peers[p]
            .faults
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        faults.write_fail = 0;
        faults.serve_fail = 0;
        faults.retain_fail = false;
    }

    /// Sweeps unreferenced blocks of `vault` on `p`.
    async fn gc(&mut self, p: usize, vault: &str) -> usize {
        if !self.online(p) {
            return 0;
        }
        match self
            .store(p)
            .collect_garbage_blocks(vault.to_string())
            .await
        {
            Ok(removed) => {
                self.peers[p].stats.gc_runs += 1;
                self.peers[p].stats.gc_removed += removed as u64;
                if removed > 0 {
                    self.trace(format!("{} swept {removed} blocks of {vault}", NODES[p]));
                }
                removed
            }
            Err(err) => {
                self.violation(format!("{} sweep failed: {err:#}", NODES[p]));
                0
            }
        }
    }

    /// Starts a sweep and returns once it has fixed its keep set and is about to unlink. The
    /// cluster keeps running while the sweep waits.
    async fn begin_paused_gc(&mut self, p: usize, vault: &str) -> PausedGc {
        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::unbounded_channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        self.peers[p]
            .faults
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain_gate = Some(RetainGate {
            entered: entered_tx,
            release: release_rx,
        });
        let store = self.store(p);
        let vault = vault.to_string();
        let task = tokio::spawn(async move { store.collect_garbage_blocks(vault).await });
        entered_rx.recv().await.expect("the sweep reached its gate");
        self.trace(format!("{} sweep paused", NODES[p]));
        PausedGc {
            release: release_tx,
            task,
        }
    }

    /// Lets a paused sweep unlink what its keep set and the fence allow.
    async fn finish_paused_gc(&mut self, p: usize, paused: PausedGc) -> usize {
        let _ = paused.release.send(());
        let removed = paused
            .task
            .await
            .expect("sweep task")
            .expect("sweep finished");
        self.peers[p].stats.gc_runs += 1;
        self.peers[p].stats.gc_removed += removed as u64;
        self.trace(format!("{} paused sweep removed {removed}", NODES[p]));
        removed
    }

    fn set_foreground(&mut self, p: usize, target: Option<ForegroundTarget>) {
        self.peers[p].foreground = target.clone();
        if self.online(p) {
            self.rt(p).transfers.set_foreground("ui", target);
        }
    }

    /// Ends every fault, heals every link, restores the reference grants, restarts whoever is
    /// down and runs until nothing is left to do. Returns whether the cluster went quiet.
    async fn quiesce(&mut self) -> bool {
        self.plan += 1;
        self.kill_arm.clear();
        self.gates.clear();
        for p in 0..NODES.len() {
            self.clear_faults(p);
        }
        for (a, b) in PAIRS {
            self.heal(a, b);
        }
        for p in 0..NODES.len() {
            self.restart(p).await;
        }
        for p in 0..NODES.len() {
            let parked = self.parked_ops.remove(&p).unwrap_or_default();
            for (from, wire) in parked {
                self.deliver_op(p, from, wire).await;
            }
        }
        for from in 0..NODES.len() {
            for to in 0..NODES.len() {
                if from == to {
                    continue;
                }
                for vault in topology_grants(from, to) {
                    self.set_grant(from, to, vault, true).await;
                }
            }
        }
        let now = self.now_ms;
        for p in 0..NODES.len() {
            let rt = self.rt(p);
            for vault in VAULTS {
                rt.transfers.on_state_change(vault, now);
            }
            rt.stall_handled.clear();
            rt.jobs_dirty = true;
            self.settle(p).await;
        }
        for (a, b) in PAIRS {
            self.schedule_connect(a, b);
        }
        let quiet = self.run_until_idle(6 * 3_600_000).await;
        if !quiet {
            self.violation("the cluster did not go quiet");
        }
        quiet
    }

    /// [`Self::quiesce`], then the full oracle.
    async fn converge(&mut self) {
        self.quiesce().await;
        self.assert_converged().await;
    }
}

// ---------------------------------------------------------------------------------------------
// Convergence oracle
// ---------------------------------------------------------------------------------------------

/// Everything two members of a replica group must agree on for one vault.
#[derive(Debug, PartialEq, Eq)]
struct VaultSnapshot {
    /// `site -> (head, its parent)`.
    heads: BTreeMap<String, (Stamp, Stamp)>,
    /// Open conflicts as listed: `(site, version, its parent)`.
    conflicts: BTreeSet<(String, Stamp, Stamp)>,
    /// Every unresolved conflict row, listed or hidden as a duplicate.
    open: BTreeSet<(String, Stamp)>,
    cursors: BTreeMap<String, i64>,
    bookmarks: BTreeMap<String, String>,
    tombstones: BTreeSet<String>,
}

/// A stashed conflict bundle read straight from the store.
struct Stash {
    site: String,
    stamp: Stamp,
    bundle: SiteBundle,
}

fn disk_blocks(dir: &std::path::Path, vault: &str) -> BTreeSet<String> {
    let Ok(entries) = std::fs::read_dir(dir.join("blocks").join(vault)) else {
        return BTreeSet::new();
    };
    entries
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|name| name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit()))
        .collect()
}

impl SimCluster {
    async fn snapshot(&self, p: usize, vault: &str) -> Result<VaultSnapshot, String> {
        let store = self.store(p);
        let err = |e: anyhow::Error| format!("{} {vault}: {e:#}", NODES[p]);
        let heads = store
            .site_heads(vault.to_string())
            .await
            .map_err(err)?
            .into_iter()
            .map(|h| {
                (
                    h.site_key,
                    (
                        Stamp {
                            epoch: h.epoch,
                            node_id: h.node_id,
                        },
                        Stamp {
                            epoch: h.parent_epoch,
                            node_id: h.parent_node_id,
                        },
                    ),
                )
            })
            .collect();
        let conflicts = store
            .list_conflicts(Some(vault.to_string()), false)
            .await
            .map_err(err)?
            .into_iter()
            .map(|c| {
                (
                    c.site_key,
                    Stamp {
                        epoch: c.epoch,
                        node_id: c.node_id,
                    },
                    Stamp {
                        epoch: c.parent_epoch,
                        node_id: c.parent_node_id,
                    },
                )
            })
            .collect();
        let open = self
            .stashes(p, vault)
            .await?
            .into_iter()
            .map(|s| (s.site, s.stamp))
            .collect();
        let cursors = store
            .my_cursors(vec![vault.to_string()])
            .await
            .map_err(err)?
            .remove(vault)
            .unwrap_or_default()
            .into_iter()
            .collect();
        let page = store
            .items_since(vault.to_string(), ItemKind::Bookmarks, 0, None, 5000)
            .await
            .map_err(err)?;
        let bookmarks = page
            .items
            .iter()
            .map(|item| {
                (
                    item["id"].as_str().unwrap_or_default().to_string(),
                    item["title"].as_str().unwrap_or_default().to_string(),
                )
            })
            .collect();
        let tombstones = page.deletes.into_iter().map(|d| d.id).collect();
        Ok(VaultSnapshot {
            heads,
            conflicts,
            open,
            cursors,
            bookmarks,
            tombstones,
        })
    }

    /// Every unresolved conflict of `vault` on `p`, decrypted from the row it is stashed in.
    async fn stashes(&self, p: usize, vault: &str) -> Result<Vec<Stash>, String> {
        let vault = vault.to_string();
        self.store(p)
            .read(move |db, ctx| {
                let keys = ctx.keys(&vault)?;
                let mut stmt = db.prepare(
                    "SELECT conflict_id, site_key, epoch, node_id, bundle_enc FROM site_conflicts
                     WHERE vault_id = ?1 AND resolved_at IS NULL
                     ORDER BY site_key, epoch, node_id",
                )?;
                let rows = stmt
                    .query_map([&vault], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, u64>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Vec<u8>>(4)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                rows.into_iter()
                    .map(|(id, site, epoch, node_id, sealed)| {
                        Ok(Stash {
                            site,
                            stamp: Stamp { epoch, node_id },
                            bundle: keys.open_json(&format!("conflict:{id}"), &sealed)?,
                        })
                    })
                    .collect()
            })
            .await
            .map_err(|e| format!("{} cannot read its conflicts: {e:#}", NODES[p]))
    }

    async fn count(&self, p: usize, sql: &'static str) -> i64 {
        self.store(p)
            .read(move |db, _| Ok(db.query_row(sql, [], |r| r.get(0))?))
            .await
            .unwrap_or(-1)
    }

    /// Peers that hold the same copy of `vault` and can still reach each other through grants
    /// both ends keep.
    fn components(&self, vault: &str) -> Vec<Vec<usize>> {
        let shares = |a: usize, b: usize| {
            let grants = |x: usize, y: usize| {
                self.peers[x]
                    .grants
                    .get(&y)
                    .is_some_and(|g| g.contains(vault))
            };
            group_of(a, vault) == group_of(b, vault) && grants(a, b) && grants(b, a)
        };
        let mut component: Vec<usize> = (0..NODES.len()).collect();
        for _ in 0..NODES.len() {
            for a in 0..NODES.len() {
                for b in 0..NODES.len() {
                    if shares(a, b) {
                        let low = component[a].min(component[b]);
                        component[a] = low;
                        component[b] = low;
                    }
                }
            }
        }
        let mut out: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for (p, c) in component.into_iter().enumerate() {
            out.entry(c).or_default().push(p);
        }
        out.into_values().collect()
    }

    /// Checks one bundle (a head view or a stash) against the content its version must have,
    /// reading every file back through `read`.
    fn compare_bundle(
        what: &str,
        want: &SiteContent,
        cookies: &[SyncedCookie],
        origins: &[OriginState],
        files: &BTreeMap<String, (String, u64)>,
        problems: &mut Vec<String>,
    ) {
        let sessions: BTreeSet<_> = cookies
            .iter()
            .filter(|c| c.session)
            .map(|c| c.name.clone())
            .collect();
        let embedded: BTreeMap<_, _> = cookies
            .iter()
            .filter_map(|c| {
                let key = c.partition_key.as_ref()?;
                (c.name == "embedded" && key.has_cross_site_ancestor == Some(true))
                    .then(|| (key.top_level_site.clone().unwrap(), c.value.clone()))
            })
            .collect();
        if sessions != want.session_cookies
            || embedded != want.embedded
            || cookies.len() != want.cookies.len() + want.embedded.len()
        {
            problems.push(format!("{what}: session or partitioned cookies changed"));
        }
        let records: Vec<_> = origins
            .iter()
            .flat_map(|o| o.indexed_db.as_array().into_iter().flatten().cloned())
            .collect();
        if records != want.indexed_db {
            problems.push(format!("{what}: IndexedDB changed"));
        }
        let got_cookies: BTreeMap<String, String> = cookies
            .iter()
            .filter(|c| c.partition_key.is_none())
            .map(|c| (c.name.clone(), c.value.clone()))
            .collect();
        if got_cookies != want.cookies {
            problems.push(format!(
                "{what}: cookies {got_cookies:?}, want {:?}",
                want.cookies
            ));
        }
        let got_storage: BTreeMap<String, String> = origins
            .iter()
            .flat_map(|o| o.local_storage.as_object().into_iter().flatten())
            .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string()))
            .collect();
        if got_storage != want.local_storage {
            problems.push(format!(
                "{what}: localStorage {got_storage:?}, want {:?}",
                want.local_storage
            ));
        }
        let want_files: BTreeMap<String, (String, u64)> = want
            .files
            .iter()
            .map(|(path, f)| (path.clone(), (f.root.clone(), f.size)))
            .collect();
        if *files != want_files {
            problems.push(format!(
                "{what}: files {:?}, want {:?}",
                files.keys().collect::<Vec<_>>(),
                want_files.keys().collect::<Vec<_>>()
            ));
        }
    }

    /// Compares the bytes of a file as stored with the bytes it must have. `verified` holds the
    /// pages already proven on this peer, so a page shared by many files is read once.
    fn compare_file(
        store: &SyncStore,
        vault: &str,
        what: &str,
        file: &FileEntry,
        verified: &mut BTreeSet<String>,
        problems: &mut Vec<String>,
    ) {
        let small = file.blocks.len() <= 64;
        if matches!(file.spec, FileSpec::Bytes(_)) || small {
            match store.blocks().read_file(vault, &file.manifest()) {
                Ok(got) if got == file.materialize() => {}
                Ok(got) => problems.push(format!(
                    "{what}: read {} bytes that are not the {} expected",
                    got.len(),
                    file.size
                )),
                Err(err) => problems.push(format!("{what}: unreadable: {err:#}")),
            }
            return;
        }
        // The root hash fixes every page hash and the size, and a verified page is its hash,
        // so verifying each distinct page proves the bytes without reading a huge file whole.
        let unseen: Vec<String> = file
            .blocks
            .iter()
            .filter(|hash| !verified.contains(*hash))
            .cloned()
            .collect();
        let bad = store.blocks().verify_blocks(vault, &unseen);
        if !bad.is_empty() {
            problems.push(format!("{what}: {} pages do not verify", bad.len()));
        }
        verified.extend(unseen);
    }

    /// The full oracle. Returns every problem found; an empty list is convergence.
    async fn check_converged(&mut self) -> Vec<String> {
        let mut problems = self.violations.clone();
        for p in 0..NODES.len() {
            if !self.online(p) {
                problems.push(format!("{} is down", NODES[p]));
            }
        }
        if !problems.is_empty() {
            return problems;
        }
        if !self.events.is_empty() {
            problems.push(format!("{} events are still pending", self.events.len()));
        }

        // Terminal transfer hygiene.
        for p in 0..NODES.len() {
            let store = self.store(p);
            let rt = self.rt(p);
            let mut dirty = Vec::new();
            for vault in VAULTS {
                let inflight = rt.transfers.inflight_hashes(vault);
                let needed = rt.transfers.needed_hashes(vault);
                let jobs = rt.transfers.job_ids(vault);
                if !inflight.is_empty() || !needed.is_empty() || !jobs.is_empty() {
                    dirty.push(format!(
                        "{vault}: {} inflight, {} needed, {} jobs",
                        inflight.len(),
                        needed.len(),
                        jobs.len()
                    ));
                }
            }
            if !rt.manifests.is_idle() {
                dirty.push("manifest fetches pending".into());
            }
            if !rt.pending_refs.is_empty() {
                dirty.push(format!("{} compact ops waiting", rt.pending_refs.len()));
            }
            for (r, s) in &rt.sessions {
                if !s.outbox.is_empty() || !s.serve.is_empty() || !s.backlog.is_empty() {
                    dirty.push(format!("session to {} still has work queued", NODES[*r]));
                }
            }
            if let Err(broken) = rt.transfers.check_invariants() {
                dirty.push(format!("scheduler invariant: {broken}"));
            }
            match store.list_active_transfer_jobs(None).await {
                Ok(jobs) if jobs.is_empty() => {}
                Ok(jobs) => dirty.push(format!("{} transfer jobs left", jobs.len())),
                Err(err) => dirty.push(format!("cannot list jobs: {err:#}")),
            }
            let rows = self.count(p, "SELECT COUNT(*) FROM transfer_jobs").await;
            if rows != 0 {
                dirty.push(format!("{rows} transfer_jobs rows"));
            }
            for d in dirty {
                problems.push(format!("{} transfer state: {d}", NODES[p]));
            }
        }

        // Garbage collection must leave exactly the referenced blocks, all of them readable.
        for p in 0..NODES.len() {
            for vault in VAULTS {
                if self.store(p).vault_exists(vault) {
                    self.check_blocks(p, vault, &mut problems).await;
                }
            }
        }

        // Members of a replica group hold the same state, and it is the expected one.
        for vault in VAULTS {
            for members in self.components(vault) {
                let group = group_of(members[0], vault);
                let full = members.len()
                    == (0..NODES.len())
                        .filter(|p| group_of(*p, vault) == group)
                        .count();
                let mut snapshots = Vec::new();
                for &p in &members {
                    match self.snapshot(p, vault).await {
                        Ok(snapshot) => snapshots.push((p, snapshot)),
                        Err(err) => problems.push(err),
                    }
                }
                for (p, snapshot) in snapshots.iter().skip(1) {
                    let (first, reference) = &snapshots[0];
                    if snapshot != reference {
                        problems.push(format!(
                            "{vault}: {} and {} differ\n    {}: {reference:?}\n    {}: {snapshot:?}",
                            NODES[*first], NODES[*p], NODES[*first], NODES[*p]
                        ));
                    }
                }
                for (p, snapshot) in &snapshots {
                    self.check_state(*p, vault, group, full, snapshot, &mut problems)
                        .await;
                }
            }
        }

        self.check_isolation(&mut problems).await;
        problems
    }

    /// Ages staged manifests out, sweeps, and compares the block files left with what the
    /// store's own state references.
    async fn check_blocks(&mut self, p: usize, vault: &str, problems: &mut Vec<String>) {
        let store = self.store(p);
        let who = format!("{} {vault}", NODES[p]);
        let v = vault.to_string();
        // Staged manifests pin their pages for a day. A day later:
        let aged = store
            .write(move |tx, _, _| {
                tx.execute(
                    "UPDATE opfs_manifests SET created_at = 0 WHERE vault_id = ?1",
                    [&v],
                )?;
                Ok(())
            })
            .await;
        if let Err(err) = aged {
            problems.push(format!("{who}: cannot age manifests: {err:#}"));
        }
        // A sweep that removed something is followed by one that must find nothing more.
        if self.gc(p, vault).await != 0 {
            let again = self.gc(p, vault).await;
            if again != 0 {
                problems.push(format!("{who}: a second sweep removed {again} more blocks"));
            }
        }
        let mut referenced: BTreeSet<String> = BTreeSet::new();
        let group = group_of(p, vault);
        match store.site_heads(vault.to_string()).await {
            Ok(heads) => {
                for head in heads {
                    let stamp = Stamp {
                        epoch: head.epoch,
                        node_id: head.node_id,
                    };
                    if let Some(content) = self.truth.content(group, &head.site_key, &stamp) {
                        for file in content.files.values() {
                            referenced.extend(file.blocks.iter().cloned());
                        }
                    }
                }
            }
            Err(err) => problems.push(format!("{who}: {err:#}")),
        }
        match self.stashes(p, vault).await {
            Ok(stashes) => {
                for stash in stashes {
                    for file in stash.bundle.opfs_manifests {
                        referenced.extend(file.manifest.blocks);
                    }
                }
            }
            Err(err) => problems.push(err),
        }
        // An upload that a disk fault interrupted keeps the pages it got to.
        let v = vault.to_string();
        let uploads = store
            .read(move |db, ctx| {
                let keys = ctx.keys(&v)?;
                let mut stmt = db.prepare(
                    "SELECT origin, path, state_enc FROM opfs_uploads WHERE vault_id = ?1",
                )?;
                let rows = stmt
                    .query_map([&v], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Vec<u8>>(2)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let mut blocks = Vec::new();
                for (origin, path, sealed) in rows {
                    let state: serde_json::Value =
                        keys.open_json(&format!("upload:{origin}\0{path}"), &sealed)?;
                    for hash in state["blocks"].as_array().into_iter().flatten() {
                        blocks.extend(hash.as_str().map(String::from));
                    }
                }
                Ok(blocks)
            })
            .await;
        match uploads {
            Ok(blocks) => referenced.extend(blocks),
            Err(err) => problems.push(format!("{who}: {err:#}")),
        }

        let on_disk = disk_blocks(&self.peers[p].dir, vault);
        // Heads, conflicts and uploads must all be on disk. Anything else on disk has to belong
        // to a version the op log still holds whole, kept for peers that are catching up.
        let lost = referenced.difference(&on_disk).count();
        if !on_disk.is_subset(&referenced) {
            match store
                .ops_since(vec![vault.to_string()], Cursors::new(), 10_000_000)
                .await
            {
                Ok(ops) => {
                    for op in ops.iter().filter(|op| op.kind == OP_SITE_BUNDLE) {
                        referenced.extend(bundle_op_blocks(op).unwrap_or_default());
                    }
                }
                Err(err) => problems.push(format!("{who}: {err:#}")),
            }
        }
        let orphans = on_disk.difference(&referenced).count();
        if orphans != 0 {
            problems.push(format!(
                "{who}: {orphans} orphaned blocks survive garbage collection"
            ));
        }
        if lost != 0 {
            problems.push(format!("{who}: {lost} referenced blocks are gone"));
        }
        let wanted: Vec<String> = referenced.intersection(&on_disk).cloned().collect();
        let bad = store.blocks().verify_blocks(vault, &wanted);
        if lost == 0 && !bad.is_empty() {
            problems.push(format!(
                "{who}: {} referenced blocks do not verify",
                bad.len()
            ));
        }
    }

    /// Checks what `p` holds for `vault` against the ground truth: every head and every stashed
    /// conflict byte for byte, and, for a fully connected group, exactly the expected heads and
    /// conflicts.
    async fn check_state(
        &mut self,
        p: usize,
        vault: &str,
        group: usize,
        full: bool,
        snapshot: &VaultSnapshot,
        problems: &mut Vec<String>,
    ) {
        let store = self.store(p);
        let who = format!("{} {vault}", NODES[p]);
        let mut sites: BTreeSet<String> = snapshot.heads.keys().cloned().collect();
        sites.extend(self.truth.sites(group));
        let mut verified = BTreeSet::new();

        for site in &sites {
            let head = snapshot.heads.get(site).map(|(stamp, _)| stamp.clone());
            let open: BTreeSet<Stamp> = snapshot
                .open
                .iter()
                .filter(|(s, _)| s == site)
                .map(|(_, stamp)| stamp.clone())
                .collect();
            let listed: BTreeSet<Stamp> = snapshot
                .conflicts
                .iter()
                .filter(|(s, _, _)| s == site)
                .map(|(_, stamp, _)| stamp.clone())
                .collect();
            if full && self.model_checks {
                match self.truth.expected(group, site) {
                    Some(want) => {
                        if head.as_ref() != Some(&want.head) {
                            problems
                                .push(format!("{who}/{site}: head {head:?}, want {:?}", want.head));
                        }
                        if open != want.open {
                            problems.push(format!(
                                "{who}/{site}: open conflicts {open:?}, want {:?}",
                                want.open
                            ));
                        }
                        if listed != want.visible {
                            problems.push(format!(
                                "{who}/{site}: listed conflicts {listed:?}, want {:?}",
                                want.visible
                            ));
                        }
                    }
                    None => problems.push(format!("{who}/{site}: a head nobody authored")),
                }
            }
            // No open conflict is an ancestor of the head or of another open conflict.
            let members: Vec<Stamp> = head.iter().cloned().chain(open.iter().cloned()).collect();
            for member in &members {
                let ancestors = self.truth.ancestors(group, site, member);
                for stale in open.iter().filter(|c| ancestors.contains(*c)) {
                    problems.push(format!(
                        "{who}/{site}: open conflict {stale:?} is an ancestor of {member:?}"
                    ));
                }
            }
            let Some(head) = head else {
                continue;
            };
            let Some(content) = self.truth.content(group, site, &head) else {
                problems.push(format!("{who}/{site}: head {head:?} was never authored"));
                continue;
            };
            let view = match store.bundle_view(vault.to_string(), site.clone()).await {
                Ok(Some(view)) => view,
                other => {
                    problems.push(format!("{who}/{site}: no bundle view ({:?})", other.err()));
                    continue;
                }
            };
            let files: BTreeMap<String, (String, u64)> = view
                .opfs_manifests
                .iter()
                .map(|f| (f.path.clone(), (f.root_hash.clone(), f.size)))
                .collect();
            Self::compare_bundle(
                &format!("{who}/{site} head"),
                &content,
                &view.cookies,
                &view.origins,
                &files,
                problems,
            );
            // The materialized files are the head's, with nothing deleted left behind.
            match store.list_opfs(vault.to_string(), &origin_of(site)).await {
                Ok(listed) => {
                    let listed: BTreeMap<String, (String, u64)> = listed
                        .into_iter()
                        .map(|f| (f.path, (f.root_hash, f.size)))
                        .collect();
                    if listed != files {
                        problems.push(format!(
                            "{who}/{site}: OPFS files on disk are {:?}",
                            listed.keys().collect::<Vec<_>>()
                        ));
                    }
                }
                Err(err) => problems.push(format!("{who}/{site}: {err:#}")),
            }
            for (path, file) in &content.files {
                Self::compare_file(
                    &store,
                    vault,
                    &format!("{who}/{site}/{path}"),
                    file,
                    &mut verified,
                    problems,
                );
            }
        }

        // Every stashed conflict is the version it claims to be, readable in full.
        match self.stashes(p, vault).await {
            Ok(stashes) => {
                for stash in stashes {
                    let what = format!("{who}/{} conflict {:?}", stash.site, stash.stamp);
                    let Some(content) = self.truth.content(group, &stash.site, &stash.stamp) else {
                        problems.push(format!("{what}: never authored"));
                        continue;
                    };
                    let files: BTreeMap<String, (String, u64)> = stash
                        .bundle
                        .opfs_manifests
                        .iter()
                        .map(|f| {
                            (
                                f.path.clone(),
                                (f.manifest.root_hash.clone(), f.manifest.total_size),
                            )
                        })
                        .collect();
                    Self::compare_bundle(
                        &what,
                        &content,
                        &stash.bundle.cookies,
                        &stash.bundle.origins,
                        &files,
                        problems,
                    );
                    for (path, file) in &content.files {
                        Self::compare_file(
                            &store,
                            vault,
                            &format!("{what}/{path}"),
                            file,
                            &mut verified,
                            problems,
                        );
                    }
                }
            }
            Err(err) => problems.push(err),
        }

        // Every origin stream is whole, and bookmarks only hold what somebody wrote.
        let v = vault.to_string();
        let streams = store
            .read(move |db, _| {
                let mut stmt = db.prepare(
                    "SELECT origin_node, COUNT(*), MIN(origin_seq), MAX(origin_seq) FROM sync_ops
                     WHERE vault_id = ?1 GROUP BY origin_node ORDER BY origin_node",
                )?;
                Ok(stmt
                    .query_map([&v], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?)
            })
            .await
            .unwrap_or_default();
        for (origin, count, min, max) in streams {
            if min != 1 || count != max {
                problems.push(format!(
                    "{who}: the op stream of {origin} has gaps ({count} ops, {min}..={max})"
                ));
            }
        }
        for (id, title) in &snapshot.bookmarks {
            let written = self.truth.bookmark_titles.get(&(group, id.clone()));
            if !written.is_some_and(|titles| titles.contains(title)) {
                problems.push(format!(
                    "{who}: bookmark {id} holds {title:?}, never written"
                ));
            }
        }
        for id in &snapshot.tombstones {
            if snapshot.bookmarks.contains_key(id) {
                problems.push(format!("{who}: bookmark {id} is both live and deleted"));
            }
            if !self.truth.bookmark_deleted.contains(&(group, id.clone())) {
                problems.push(format!("{who}: bookmark {id} deleted by nobody"));
            }
        }
    }

    /// `minisforum` holds nothing of the `personal` vault of `mac` and `iphone`, they hold
    /// nothing of its own, and the keys say the same.
    async fn check_isolation(&mut self, problems: &mut Vec<String>) {
        let leaks = [
            (
                MINI,
                "SELECT COUNT(*) FROM sync_ops WHERE vault_id = 'personal' AND origin_node != 'minisforum'",
                "personal ops of other devices",
            ),
            (
                MINI,
                "SELECT COUNT(*) FROM site_bundle_lineage WHERE vault_id = 'personal' AND node_id != 'minisforum'",
                "personal versions of other devices",
            ),
            (
                MINI,
                "SELECT COUNT(*) FROM site_bundles WHERE vault_id = 'personal' AND node_id != 'minisforum'",
                "personal sites of other devices",
            ),
            (
                MINI,
                "SELECT COUNT(*) FROM site_conflicts WHERE vault_id = 'personal' AND node_id != 'minisforum'",
                "personal conflicts of other devices",
            ),
            (
                MINI,
                "SELECT COUNT(*) FROM transfer_jobs WHERE vault_id = 'personal'",
                "personal transfers",
            ),
            (
                MINI,
                "SELECT COUNT(*) FROM peer_vaults WHERE vault_id = 'personal'",
                "grants of its personal vault",
            ),
            (
                MAC,
                "SELECT COUNT(*) FROM sync_ops WHERE vault_id = 'personal' AND origin_node = 'minisforum'",
                "personal ops of minisforum",
            ),
            (
                IPHONE,
                "SELECT COUNT(*) FROM sync_ops WHERE vault_id = 'personal' AND origin_node = 'minisforum'",
                "personal ops of minisforum",
            ),
        ];
        for (p, sql, what) in leaks {
            let n = self.count(p, sql).await;
            if n != 0 {
                problems.push(format!("isolation: {} holds {n} {what}", NODES[p]));
            }
        }
        let shared: BTreeSet<&String> = self.truth.blocks[GROUP_PERSONAL]
            .difference(&self.truth.blocks[GROUP_MINI_PERSONAL])
            .collect();
        let own: BTreeSet<&String> = self.truth.blocks[GROUP_MINI_PERSONAL]
            .difference(&self.truth.blocks[GROUP_PERSONAL])
            .collect();
        let on_mini = disk_blocks(&self.peers[MINI].dir, PERSONAL);
        let leaked = on_mini.iter().filter(|h| shared.contains(h)).count();
        if leaked != 0 {
            problems.push(format!(
                "isolation: minisforum stores {leaked} personal blocks of other devices"
            ));
        }
        for p in [MAC, IPHONE] {
            let on_disk = disk_blocks(&self.peers[p].dir, PERSONAL);
            let leaked = on_disk.iter().filter(|h| own.contains(h)).count();
            if leaked != 0 {
                problems.push(format!(
                    "isolation: {} stores {leaked} blocks of minisforum's personal vault",
                    NODES[p]
                ));
            }
        }
        let key = |p: usize, vault: &str| {
            self.store(p)
                .keyring()
                .get(vault)
                .map(|keys| keys.primary_key_id())
                .unwrap_or_default()
        };
        if key(MINI, PERSONAL) == key(MAC, PERSONAL) {
            problems.push("isolation: minisforum holds the personal key of mac".into());
        }
        if key(MAC, PERSONAL) != key(IPHONE, PERSONAL) {
            problems.push("mac and iphone hold different personal keys".into());
        }
        if key(MAC, WORK) != key(IPHONE, WORK) || key(MAC, WORK) != key(MINI, WORK) {
            problems.push("the work key differs between devices".into());
        }
    }

    // -- Diagnostics ------------------------------------------------------------------------------

    /// The failure report: what was done, what is wrong and what every peer holds.
    async fn report(&mut self, problems: &[String]) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "\n===== sync simulation failed =====");
        let _ = writeln!(
            out,
            "seed {} | virtual time {} ms | {} events | modes {:?}",
            self.cfg.seed, self.now_ms, self.events_run, self.cfg.modes
        );
        for (i, (a, b)) in PAIRS.iter().enumerate() {
            let _ = writeln!(
                out,
                "link {}<->{}: {:?}",
                NODES[*a], NODES[*b], self.cfg.links[i]
            );
        }
        let _ = writeln!(out, "\n-- problems ({})", problems.len());
        for problem in problems {
            let _ = writeln!(out, "  * {problem}");
        }
        let _ = writeln!(out, "\n-- schedule ({} actions)", self.schedule.len());
        for action in &self.schedule {
            let _ = writeln!(out, "  {action}");
        }
        let _ = writeln!(out, "\n-- kills");
        for (at, p, point) in &self.kill_log {
            let _ = writeln!(out, "  t={at} {} at {point:?}", NODES[*p]);
        }
        for p in 0..NODES.len() {
            let _ = writeln!(
                out,
                "\n-- {} ({:?}, {})",
                NODES[p],
                self.peers[p].mode,
                if self.online(p) { "up" } else { "down" }
            );
            let _ = writeln!(out, "  stats: {:?}", self.peers[p].stats);
            let _ = writeln!(out, "  grants: {:?}", self.peers[p].grants);
            if !self.online(p) {
                continue;
            }
            for vault in VAULTS {
                if !self.store(p).vault_exists(vault) {
                    continue;
                }
                match self.snapshot(p, vault).await {
                    Ok(s) => {
                        let _ = writeln!(out, "  {vault} heads: {:?}", s.heads);
                        let _ = writeln!(out, "  {vault} conflicts: {:?}", s.conflicts);
                        let _ = writeln!(out, "  {vault} open rows: {:?}", s.open);
                        let _ = writeln!(out, "  {vault} cursors: {:?}", s.cursors);
                        let _ = writeln!(
                            out,
                            "  {vault} bookmarks: {:?} deleted: {:?}",
                            s.bookmarks, s.tombstones
                        );
                    }
                    Err(err) => {
                        let _ = writeln!(out, "  {vault}: {err}");
                    }
                }
                let counters = self.counters(p, vault);
                let rt = self.rt(p);
                let _ = writeln!(
                    out,
                    "  {vault} scheduler: {:?} blocking={:?} jobs={:?}",
                    rt.transfers.depths(vault, 0),
                    rt.transfers.blocking(vault),
                    rt.transfers.job_ids(vault)
                );
                let _ = writeln!(out, "  {vault} counters: {counters:?}");
            }
            if let Ok(jobs) = self.store(p).list_active_transfer_jobs(None).await {
                for job in jobs {
                    let _ = writeln!(
                        out,
                        "  job {}/{}:{} {:?} {:?} {}/{} blocks via {:?} blocked={:?}",
                        job.vault_id,
                        job.origin_node,
                        job.origin_seq,
                        job.role,
                        job.state,
                        job.blocks_present,
                        job.blocks_total,
                        job.via_peer,
                        job.blocked_reason
                    );
                }
            }
            let rt = self.rt(p);
            let _ = writeln!(
                out,
                "  manifests: {:?} pending compact ops: {}",
                rt.manifests.counters(),
                rt.pending_refs.len()
            );
            for (r, s) in &rt.sessions {
                let _ = writeln!(
                    out,
                    "  session {} to {}: caps={:?} shared={:?} outbox={:?} serving={} backlog={}",
                    s.id,
                    NODES[*r],
                    s.caps.names(),
                    s.shared,
                    s.outbox.depths(),
                    s.serve.len(),
                    s.backlog.len()
                );
            }
        }
        let _ = writeln!(out, "\n-- blocked directions: {:?}", self.blocked);
        let _ = writeln!(out, "-- links");
        for ((from, to), stats) in &self.link_stats {
            let _ = writeln!(
                out,
                "  {}->{}: lanes={:?} frames={:?} sessions={}",
                NODES[*from], NODES[*to], stats.lane_bytes, stats.frames, stats.sessions
            );
        }
        let _ = writeln!(out, "\n-- last events");
        for line in &self.trace {
            let _ = writeln!(out, "  {line}");
        }
        out
    }

    async fn assert_converged(&mut self) {
        let problems = self.check_converged().await;
        if !problems.is_empty() {
            let report = self.report(&problems).await;
            panic!("{report}");
        }
    }

    /// Fails the test with the full report.
    async fn fail(&mut self, what: String) -> ! {
        let report = self.report(&[what]).await;
        panic!("{report}");
    }
}

/// Asserts a scenario condition, failing with the simulation's full report.
macro_rules! sim_assert {
    ($sim:expr, $cond:expr, $($arg:tt)+) => {
        if !$cond {
            $sim.fail(format!($($arg)+)).await;
        }
    };
}

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------

fn run_sim<F: std::future::Future<Output = ()>>(scenario: F) {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
        .block_on(scenario);
}

impl SimCluster {
    /// A cluster whose sessions are up.
    async fn started(cfg: SimConfig) -> Self {
        let mut sim = Self::new(cfg).await;
        sim.run_for(2_000).await;
        sim
    }

    /// The head `p` was last seen at.
    fn head(&self, p: usize, vault: &str, site: &str) -> Option<Stamp> {
        self.peers[p]
            .last_heads
            .get(&(vault.to_string(), site.to_string()))
            .cloned()
    }

    async fn run_until_head(
        &mut self,
        p: usize,
        vault: &str,
        site: &str,
        stamp: &Stamp,
        cap_ms: u64,
    ) -> bool {
        self.run_until(cap_ms, |s| s.head(p, vault, site).as_ref() == Some(stamp))
            .await
    }

    async fn file_bytes(&self, p: usize, vault: &str, site: &str, path: &str) -> Option<Vec<u8>> {
        self.store(p)
            .read_opfs_file(vault.to_string(), &origin_of(site), path)
            .await
            .ok()
    }

    fn frames(&self, from: usize, to: usize, name: &str) -> u64 {
        self.link_stats
            .get(&(from, to))
            .and_then(|stats| stats.frames.get(name))
            .copied()
            .unwrap_or(0)
    }

    fn blocks_tx(&self, from: usize, to: usize) -> u64 {
        self.link_stats
            .get(&(from, to))
            .map_or(0, |stats| stats.blocks_tx)
    }

    fn blocks_tx_total(&self) -> u64 {
        self.link_stats.values().map(|stats| stats.blocks_tx).sum()
    }

    /// Own ops `p` has authored in `vault`.
    async fn own_seq(&self, p: usize, vault: &str) -> i64 {
        self.store(p)
            .my_cursors(vec![vault.to_string()])
            .await
            .ok()
            .and_then(|c| c.get(vault)?.get(NODES[p]).copied())
            .unwrap_or(0)
    }

    async fn op_kind(&self, p: usize, vault: &str, origin: usize, seq: i64) -> Option<String> {
        self.store(p)
            .op_at(vault.to_string(), NODES[origin].to_string(), seq)
            .await
            .ok()
            .flatten()
            .map(|op| op.kind)
    }
}

fn config(seed: u64) -> SimConfig {
    SimConfig {
        seed,
        ..SimConfig::default()
    }
}

fn foreground(vault: &str, site: &str) -> ForegroundTarget {
    ForegroundTarget {
        vault_id: vault.to_string(),
        site_key: site.to_string(),
        origin: Some(origin_of(site)),
    }
}

fn random_file(seed: u64, len: usize) -> FileEntry {
    FileEntry::bytes(random_bytes(seed, len))
}

fn unique_blocks<'a>(files: impl IntoIterator<Item = &'a FileEntry>) -> BTreeSet<String> {
    files
        .into_iter()
        .flat_map(|f| f.blocks.iter().cloned())
        .collect()
}

// -- 354 files --------------------------------------------------------------------------------

/// The 354 file site: 78,283 pages, one of the files an 11,072 page database whose manifest
/// travels in 22 segments.
fn site_354_files(pool: u32) -> BTreeMap<String, FileEntry> {
    let mut pages: Vec<u32> = (0..353u32).map(|i| 190 + u32::from(i < 141)).collect();
    pages.insert(17, 11_072);
    pages
        .iter()
        .enumerate()
        .map(|(i, n)| {
            (
                format!("databases/store-{i:03}.sqlite"),
                FileEntry::new(FileSpec::Pooled {
                    seed: 0x0354_0000 + i as u64,
                    pages: *n,
                    tail: (BLOCK_SIZE - 100) as u32,
                    pool,
                }),
            )
        })
        .collect()
}

async fn distribute_354_files(pool: u32) {
    let mut sim = SimCluster::started(SimConfig {
        progress_interval_ms: 60_000,
        upload_chunk: 1024 * 1024,
        max_events: 5_000_000,
        ..config(354)
    })
    .await;
    let files = site_354_files(pool);
    assert_eq!(files.len(), 354);
    let page_hashes: usize = files.values().map(|f| f.blocks.len()).sum();
    assert_eq!(page_hashes, 78_283);
    let unique = unique_blocks(files.values()).len() as u64;
    let content = files.clone();
    let stamp = sim
        .edit(MAC, PERSONAL, SITES[0], move |c| {
            c.cookies.insert("sid".into(), "354".into());
            c.files = content;
        })
        .await
        .stamp();
    sim.converge().await;

    sim_assert!(
        sim,
        sim.head(IPHONE, PERSONAL, SITES[0]) == Some(stamp.clone()),
        "iphone did not reach {stamp:?}"
    );
    let link = sim.stats(MAC, IPHONE).clone();
    sim_assert!(
        sim,
        link.compact_ops >= 1 && link.max_op_frame < 100_000,
        "the 354 file op travelled as {} bytes ({} compact ops)",
        link.max_op_frame,
        link.compact_ops
    );
    let stats = sim.peers[IPHONE].stats.clone();
    sim_assert!(
        sim,
        stats.manifests_resolved == 354 && stats.manifest_segments == 353 + 22,
        "manifests: {} resolved in {} segments",
        stats.manifests_resolved,
        stats.manifest_segments
    );
    let counters = sim.counters(IPHONE, PERSONAL);
    sim_assert!(
        sim,
        counters.pages_requested == unique
            && counters.pages_verified == unique
            && counters.retries == 0
            && counters.request_timeouts == 0
            && counters.protocol_violations == 0,
        "{unique} distinct pages, but {counters:?}"
    );
    let listed = sim
        .store(IPHONE)
        .list_opfs(PERSONAL.into(), &origin_of(SITES[0]))
        .await
        .unwrap();
    sim_assert!(sim, listed.len() == 354, "{} files on iphone", listed.len());
    // The work-only relay saw none of it.
    let mini = sim.peers[MINI].stats.clone();
    sim_assert!(
        sim,
        mini.pages_stored == 0 && sim.blocks_tx(MAC, MINI) + sim.blocks_tx(IPHONE, MINI) == 0,
        "minisforum received pages of a personal site"
    );
}

#[test]
fn sim_354_file_distribution_compact_and_converge() {
    // 78,283 page hashes backed by a pool of 96 distinct pages, so CI moves few bytes.
    run_sim(distribute_354_files(96));
}

#[test]
#[ignore = "moves 320 MB of unique pages; run with --ignored"]
fn sim_354_file_distribution_full_320mb_unique_stress() {
    run_sim(distribute_354_files(0));
}

// -- Page level deltas -------------------------------------------------------------------------

#[test]
fn sim_4kib_single_page_overwrite_transfers_one_page() {
    run_sim(async {
        let mut sim = SimCluster::started(config(4)).await;
        let bytes = random_bytes(40, 64 * BLOCK_SIZE);
        let file = FileEntry::bytes(bytes.clone());
        sim.edit(MAC, WORK, SITES[0], |c| {
            c.files.insert("db/main.sqlite".into(), file);
        })
        .await
        .stamp();
        sim.converge().await;
        let before: Vec<SyncCounters> = [IPHONE, MINI]
            .iter()
            .map(|p| sim.counters(*p, WORK))
            .collect();
        let sent = sim.blocks_tx_total();

        let mut changed = bytes;
        changed[37 * BLOCK_SIZE..38 * BLOCK_SIZE].copy_from_slice(&page_bytes(4096, BLOCK_SIZE));
        let file = FileEntry::bytes(changed);
        sim.edit(MAC, WORK, SITES[0], |c| {
            c.files.insert("db/main.sqlite".into(), file);
        })
        .await
        .stamp();
        sim.converge().await;

        for (i, p) in [IPHONE, MINI].into_iter().enumerate() {
            let now = sim.counters(p, WORK);
            sim_assert!(
                sim,
                now.pages_requested - before[i].pages_requested == 1
                    && now.pages_verified - before[i].pages_verified == 1
                    && now.bytes_received - before[i].bytes_received == BLOCK_SIZE as u64,
                "{} fetched {} pages ({} bytes) for a one page overwrite",
                NODES[p],
                now.pages_requested - before[i].pages_requested,
                now.bytes_received - before[i].bytes_received
            );
        }
        let moved = sim.blocks_tx_total() - sent;
        sim_assert!(sim, moved == 2, "{moved} pages crossed the wire, want 2");
    });
}

#[test]
fn sim_prefix_insertion_converges_byte_exact() {
    run_sim(async {
        let mut sim = SimCluster::started(config(5)).await;
        let original = random_bytes(50, 40 * BLOCK_SIZE + 123);
        let file = FileEntry::bytes(original.clone());
        sim.edit(MAC, WORK, SITES[0], |c| {
            c.files.insert("log.bin".into(), file);
        })
        .await
        .stamp();
        sim.converge().await;

        // 100 bytes in front shift every page boundary: every page is new.
        let mut shifted = page_bytes(51, 100);
        shifted.extend_from_slice(&original);
        let file = FileEntry::bytes(shifted.clone());
        let pages = file.blocks.len() as u64;
        let before = sim.counters(IPHONE, WORK);
        sim.edit(MAC, WORK, SITES[0], |c| {
            c.files.insert("log.bin".into(), file);
        })
        .await
        .stamp();
        sim.converge().await;
        let fetched = sim.counters(IPHONE, WORK).pages_verified - before.pages_verified;
        sim_assert!(
            sim,
            fetched == pages,
            "an unaligned prefix moved {fetched} of {pages} pages"
        );
        let got = sim.file_bytes(MINI, WORK, SITES[0], "log.bin").await;
        sim_assert!(
            sim,
            got.as_ref() == Some(&shifted),
            "minisforum bytes differ"
        );

        // One whole page in front keeps every old page: only the new one travels.
        let mut aligned = page_bytes(52, BLOCK_SIZE);
        aligned.extend_from_slice(&shifted);
        let file = FileEntry::bytes(aligned.clone());
        let before = sim.counters(IPHONE, WORK);
        sim.edit(IPHONE, WORK, SITES[0], |c| {
            c.files.insert("log.bin".into(), file);
        })
        .await
        .stamp();
        sim.converge().await;
        let fetched = sim.counters(MAC, WORK).pages_verified;
        sim_assert!(
            sim,
            fetched == 1 && sim.counters(IPHONE, WORK).pages_requested == before.pages_requested,
            "a page aligned prefix moved {fetched} pages to mac"
        );
        for p in [MAC, MINI] {
            let got = sim.file_bytes(p, WORK, SITES[0], "log.bin").await;
            sim_assert!(
                sim,
                got.as_ref() == Some(&aligned),
                "{} bytes differ",
                NODES[p]
            );
        }
    });
}

// -- Conflicts ---------------------------------------------------------------------------------

#[test]
fn sim_simultaneous_offline_edits_and_gc_preserve_conflicts() {
    run_sim(async {
        let mut sim = SimCluster::started(config(6)).await;
        let base = random_file(60, 8 * BLOCK_SIZE);
        for vault in VAULTS {
            let base = base.clone();
            sim.edit(MAC, vault, SITES[0], |c| {
                c.cookies.insert("sid".into(), "base".into());
                c.files.insert("state.db".into(), base);
            })
            .await
            .stamp();
        }
        sim.converge().await;

        // Everyone goes offline and edits the same site.
        for (a, b) in PAIRS {
            sim.partition(a, b);
        }
        let mut versions = BTreeMap::new();
        for vault in VAULTS {
            let (from_mac, from_iphone) = (
                random_file(mix(61, vault.len() as u64), 10 * BLOCK_SIZE + 7),
                random_file(mix(62, vault.len() as u64), 12 * BLOCK_SIZE),
            );
            let extra = random_file(mix(63, vault.len() as u64), 3 * BLOCK_SIZE);
            let mac = sim
                .edit(MAC, vault, SITES[0], |c| {
                    c.cookies.insert("sid".into(), "mac".into());
                    c.files.insert("state.db".into(), from_mac);
                })
                .await
                .stamp();
            let iphone = sim
                .edit(IPHONE, vault, SITES[0], |c| {
                    c.cookies.insert("sid".into(), "iphone".into());
                    c.local_storage.insert("draft".into(), "kept".into());
                    c.files.insert("state.db".into(), from_iphone);
                    c.files.insert("extra.db".into(), extra);
                })
                .await
                .stamp();
            versions.insert(vault, (mac, iphone));
        }
        sim.run_for(20_000).await;
        for p in 0..NODES.len() {
            for vault in VAULTS {
                if sim.store(p).vault_exists(vault) {
                    sim.gc(p, vault).await;
                }
            }
        }
        for (a, b) in PAIRS {
            sim.heal(a, b);
        }
        // The oracle sweeps every vault before it reads each stashed conflict byte for byte.
        sim.converge().await;

        for vault in VAULTS {
            let (mac, iphone) = versions[vault].clone();
            let (winner, loser) = if mac > iphone {
                (mac, iphone)
            } else {
                (iphone, mac)
            };
            let holders: &[usize] = if vault == WORK {
                &[MAC, IPHONE, MINI]
            } else {
                &[MAC, IPHONE]
            };
            for &p in holders {
                let snapshot = sim.snapshot(p, vault).await.unwrap();
                let conflicts: Vec<Stamp> =
                    snapshot.conflicts.iter().map(|c| c.1.clone()).collect();
                sim_assert!(
                    sim,
                    snapshot.heads[SITES[0]].0 == winner && conflicts == vec![loser.clone()],
                    "{} {vault}: head {:?}, conflicts {conflicts:?}",
                    NODES[p],
                    snapshot.heads[SITES[0]].0
                );
            }
        }

        // Restoring the loser on one device retires the conflict on all of them.
        let restored = sim.restore_conflict(IPHONE, WORK, SITES[0]).await.stamp();
        sim.converge().await;
        for p in 0..NODES.len() {
            let snapshot = sim.snapshot(p, WORK).await.unwrap();
            sim_assert!(
                sim,
                snapshot.heads[SITES[0]].0 == restored && snapshot.open.is_empty(),
                "{} still holds {:?}",
                NODES[p],
                snapshot.open
            );
        }
    });
}

/// `A1 <- root`, `B2 <- A1`, `Z1 <- root`, authored offline on three devices. Each device then
/// receives the other two in a forced order, so across the two orders every permutation of the
/// three is some device's history. With `a_as_stub`, the device that wrote `Z1` only ever learns
/// `A1` as the lineage-only stub the writer of `B2` relays.
async fn deliver_in_order(roles: [usize; 3], reversed: bool, a_as_stub: bool) -> Vec<String> {
    let [a, b, z] = roles;
    let mut sim = SimCluster::started(config(7)).await;
    for (x, y) in PAIRS {
        sim.partition(x, y);
    }
    let site = SITES[0];
    let content = |tag: &str, seed: u64| {
        let mut content = SiteContent::default();
        content.cookies.insert("sid".into(), tag.into());
        content
            .files
            .insert("data.bin".into(), random_file(seed, 3 * BLOCK_SIZE + 11));
        content
    };
    let a1 = sim
        .push_version(a, WORK, site, Stamp::root(), content("a1", 71))
        .await
        .stamp();
    let b2 = sim
        .push_version(b, WORK, site, a1.clone(), content("b2", 72))
        .await
        .stamp();
    let z1 = sim
        .push_version(z, WORK, site, Stamp::root(), content("z1", 73))
        .await
        .stamp();
    sim_assert!(
        sim,
        (a1.epoch, b2.epoch, z1.epoch) == (1, 2, 1) && a1 < z1 && z1 < b2,
        "stamps {a1:?} {b2:?} {z1:?}"
    );
    let mut ids = Vec::new();
    for p in roles {
        ids.push(JobId {
            vault_id: WORK.to_string(),
            origin_node: NODES[p].to_string(),
            origin_seq: sim.own_seq(p, WORK).await,
        });
    }
    let (op_a, op_b, op_z) = (ids[0].clone(), ids[1].clone(), ids[2].clone());
    let order = |first: &JobId, second: &JobId| {
        if reversed {
            vec![second.clone(), first.clone()]
        } else {
            vec![first.clone(), second.clone()]
        }
    };
    sim.gates.insert(a, order(&op_b, &op_z));
    sim.gates.insert(b, order(&op_a, &op_z));
    sim.gates.insert(z, order(&op_a, &op_b));
    sim.run_for(IDLE_TIMEOUT_MS + 1_000).await;

    // The writer of Z1 hears of A1 either from its author or only through the writer of B2.
    let withheld = if a_as_stub { (a, z) } else { (b, z) };
    for (x, y) in PAIRS {
        if pair_key(x, y) != pair_key(withheld.0, withheld.1) {
            sim.heal(x, y);
        }
    }
    let wanted: Vec<(usize, JobId)> = [
        (a, op_b.clone()),
        (a, op_z.clone()),
        (b, op_a.clone()),
        (b, op_z.clone()),
        (z, op_a.clone()),
        (z, op_b.clone()),
    ]
    .to_vec();
    let all = sim
        .run_until(600_000, |s| {
            wanted.iter().all(|entry| s.delivered.contains(entry))
        })
        .await;
    sim_assert!(
        sim,
        all,
        "not every op was delivered under the forced order"
    );
    if a_as_stub {
        let kind = sim.op_kind(z, WORK, a, op_a.origin_seq).await;
        sim_assert!(
            sim,
            kind.as_deref() == Some(OP_COMPACTED),
            "{} holds A1 as {kind:?}, not as a stub",
            NODES[z]
        );
    }
    sim.converge().await;

    let mut seen = Vec::new();
    for (p, own) in [(a, 'A'), (b, 'B'), (z, 'Z')] {
        let snapshot = sim.snapshot(p, WORK).await.unwrap();
        let conflicts: Vec<Stamp> = snapshot.conflicts.iter().map(|c| c.1.clone()).collect();
        sim_assert!(
            sim,
            snapshot.heads[site].0 == b2 && conflicts == vec![z1.clone()],
            "{}: head {:?}, conflicts {conflicts:?}",
            NODES[p],
            snapshot.heads[site].0
        );
        let mut history = String::from(own);
        for (at, id) in &sim.delivery_log {
            if *at != p {
                continue;
            }
            history.extend(
                [(&op_a, 'A'), (&op_b, 'B'), (&op_z, 'Z')]
                    .iter()
                    .filter_map(|(op, letter)| (*op == id).then_some(*letter)),
            );
        }
        seen.push(history);
    }
    seen
}

#[test]
fn sim_all_six_delivery_permutations_and_stubs_converge() {
    run_sim(async {
        // B2 must be the largest stamp and A1 the smallest, whichever devices write them.
        let assignments = [
            [IPHONE, MINI, MAC],
            [IPHONE, MAC, MINI],
            [MAC, IPHONE, MINI],
        ];
        let mut seen = BTreeSet::new();
        let mut seen_with_stub = BTreeSet::new();
        for roles in assignments {
            for reversed in [false, true] {
                for a_as_stub in [false, true] {
                    let histories = deliver_in_order(roles, reversed, a_as_stub).await;
                    for history in histories {
                        if a_as_stub {
                            seen_with_stub.insert(history.clone());
                        }
                        seen.insert(history);
                    }
                }
            }
        }
        let all: BTreeSet<String> = ["ABZ", "AZB", "BAZ", "BZA", "ZAB", "ZBA"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(seen, all, "every delivery order of A1, B2 and Z1");
        assert_eq!(
            seen_with_stub, all,
            "every delivery order, with A1 relayed as a stub"
        );
    });
}

// -- Deletions ---------------------------------------------------------------------------------

#[test]
fn sim_delete_and_recreate_never_resurrects_old_state() {
    run_sim(async {
        let mut sim = SimCluster::started(config(8)).await;
        let site = SITES[0];
        let old = random_file(80, 6 * BLOCK_SIZE);
        let old_blocks = unique_blocks([&old]);
        let first = {
            let old = old.clone();
            sim.edit(MAC, WORK, site, |c| {
                c.cookies.insert("session".into(), "one".into());
                c.local_storage.insert("draft".into(), "one".into());
                c.files.insert("notes.db".into(), old);
            })
            .await
            .stamp()
        };
        sim.bookmark(MAC, WORK, "bm-1", Some("first")).await;
        sim.converge().await;
        let seq = sim.own_seq(MAC, WORK).await;
        // The ops as first authored, to replay later against devices that moved on.
        let old_ops = sim
            .store(MAC)
            .ops_since(vec![WORK.into()], Cursors::new(), 100)
            .await
            .unwrap();
        sim_assert!(
            sim,
            seq >= 2 && old_ops.len() as i64 == seq,
            "{seq} ops on mac"
        );

        // iphone is away while the site is emptied and filled again.
        sim.kill(IPHONE, false, KillPoint::ForegroundWindowExpiry);
        let deleted = sim
            .edit(MAC, WORK, site, |c| {
                c.cookies.clear();
                c.local_storage.clear();
                c.files.clear();
            })
            .await
            .stamp();
        sim.bookmark(MAC, WORK, "bm-1", None).await;
        let reached = sim.run_until_head(MINI, WORK, site, &deleted, 60_000).await;
        sim_assert!(sim, reached, "minisforum never saw the deletion");
        let gone = sim.file_bytes(MINI, WORK, site, "notes.db").await;
        sim_assert!(sim, gone.is_none(), "a deleted file is still readable");

        let fresh = random_file(81, 4 * BLOCK_SIZE + 9);
        let recreated = {
            let fresh = fresh.clone();
            sim.edit(MAC, WORK, site, |c| {
                c.cookies.insert("session".into(), "two".into());
                c.files.insert("notes.db".into(), fresh);
            })
            .await
            .stamp()
        };
        sim.bookmark(MAC, WORK, "bm-2", Some("second")).await;
        sim.run_until_head(MINI, WORK, site, &recreated, 60_000)
            .await;

        // Restarts and replays of the old ops must not bring anything back.
        sim.kill_for(MINI, 2_000, false, KillPoint::PostCommitPreAck);
        sim.run_for(3_000).await;
        sim.restart(IPHONE).await;
        sim.run_for(5_000).await;
        for p in [IPHONE, MINI] {
            for op in &old_ops {
                let replayed = sim.store(p).apply_peer_op(NODES[MAC], op.clone()).await;
                sim_assert!(
                    sim,
                    matches!(replayed, Ok(ApplyResult::Duplicate | ApplyResult::Applied)),
                    "{} answered a replayed op with {replayed:?}",
                    NODES[p]
                );
                sim.rt(p).heads_dirty = true;
                sim.settle(p).await;
            }
        }
        sim.converge().await;
        for p in 0..NODES.len() {
            sim.kill_for(p, 1_000, false, KillPoint::PostCommitPreAck);
        }
        sim.converge().await;

        for p in 0..NODES.len() {
            let snapshot = sim.snapshot(p, WORK).await.unwrap();
            let bytes = sim.file_bytes(p, WORK, site, "notes.db").await;
            sim_assert!(
                sim,
                snapshot.heads[site].0 == recreated && bytes == Some(fresh.materialize()),
                "{} does not hold the recreated file",
                NODES[p]
            );
            sim_assert!(
                sim,
                snapshot.tombstones.contains("bm-1")
                    && !snapshot.bookmarks.contains_key("bm-1")
                    && snapshot.bookmarks.get("bm-2").map(String::as_str) == Some("second"),
                "{} bookmarks {:?}, deleted {:?}",
                NODES[p],
                snapshot.bookmarks,
                snapshot.tombstones
            );
            let cookies = sim.store(p).all_cookies(WORK.into()).await.unwrap();
            sim_assert!(
                sim,
                cookies.len() == 1 && cookies[0].value == "two",
                "{} cookies {cookies:?}",
                NODES[p]
            );
            // Nothing of the old file is left on disk.
            let left = disk_blocks(&sim.peers[p].dir, WORK);
            let stale = left.intersection(&old_blocks).count();
            sim_assert!(sim, stale == 0, "{} keeps {stale} old pages", NODES[p]);
            // Each device went through the versions in order, never back.
            let seen = |stamp: &Stamp| {
                sim.peers[p]
                    .first_seen
                    .get(&(WORK.to_string(), site.to_string(), stamp.clone()))
                    .copied()
            };
            if let (Some(a), Some(b)) = (seen(&first), seen(&recreated)) {
                sim_assert!(sim, a < b, "{} saw the old version last", NODES[p]);
            }
        }
        sim_assert!(
            sim,
            sim.peers[MINI].first_seen.contains_key(&(
                WORK.to_string(),
                site.to_string(),
                deleted.clone()
            )),
            "minisforum skipped the deleted state"
        );
    });
}

// -- Shared pages and garbage collection -------------------------------------------------------

#[test]
fn sim_incompressible_and_repetitive_shared_pages_gc_safe() {
    run_sim(async {
        let mut sim = SimCluster::started(config(9)).await;
        let random = random_bytes(90, 24 * BLOCK_SIZE);
        let zeros = vec![0u8; 40 * BLOCK_SIZE];
        let mut pattern = Vec::new();
        for _ in 0..30 {
            pattern.extend_from_slice(&page_bytes(91, BLOCK_SIZE));
        }
        pattern.extend_from_slice(&[7u8; 1000]);
        // Zero pages between random ones, the first eight of them shared with `rand.bin`.
        let mut mixed = Vec::new();
        for i in 0..12 {
            mixed.extend_from_slice(&[0u8; BLOCK_SIZE]);
            if i < 8 {
                mixed.extend_from_slice(&random[i * BLOCK_SIZE..(i + 1) * BLOCK_SIZE]);
            } else {
                mixed.extend_from_slice(&page_bytes(mix(92, i as u64), BLOCK_SIZE));
            }
        }
        let files = [
            (SITES[0], "rand.bin", FileEntry::bytes(random.clone())),
            (SITES[0], "zeros.bin", FileEntry::bytes(zeros)),
            (SITES[0], "pattern.bin", FileEntry::bytes(pattern)),
            (SITES[0], "mixed.bin", FileEntry::bytes(mixed)),
            (SITES[1], "copy.bin", FileEntry::bytes(random.clone())),
            (
                SITES[1],
                "zeros2.bin",
                FileEntry::bytes(vec![0u8; 10 * BLOCK_SIZE]),
            ),
        ];
        let page_refs: usize = files.iter().map(|(_, _, f)| f.blocks.len()).sum();
        let unique = unique_blocks(files.iter().map(|(_, _, f)| f));
        // 153 page references are 24 + 1 + 2 + 4 distinct pages.
        assert_eq!((page_refs, unique.len()), (153, 31));
        for site in [SITES[0], SITES[1]] {
            let mine: Vec<(String, FileEntry)> = files
                .iter()
                .filter(|(s, _, _)| *s == site)
                .map(|(_, path, f)| (path.to_string(), f.clone()))
                .collect();
            sim.edit(MAC, WORK, site, |c| c.files.extend(mine))
                .await
                .stamp();
        }
        sim.converge().await;
        for p in [IPHONE, MINI] {
            let counters = sim.counters(p, WORK);
            sim_assert!(
                sim,
                counters.pages_requested == unique.len() as u64
                    && counters.pages_verified == unique.len() as u64,
                "{} asked for {} pages to hold {} distinct ones",
                NODES[p],
                counters.pages_requested,
                unique.len()
            );
        }

        // Deleting two files leaves every page another file still uses.
        sim.edit(MAC, WORK, SITES[0], |c| {
            c.files.remove("rand.bin");
            c.files.remove("zeros.bin");
        })
        .await
        .stamp();
        sim.converge().await;
        let random_pages = unique_blocks([&files[0].2]);
        for p in 0..NODES.len() {
            let left = disk_blocks(&sim.peers[p].dir, WORK);
            sim_assert!(
                sim,
                random_pages.is_subset(&left),
                "{} lost pages `copy.bin` still uses",
                NODES[p]
            );
        }

        // Now nothing uses the random pages: on iphone they are garbage waiting for a sweep.
        sim.edit(MAC, WORK, SITES[0], |c| {
            c.files.remove("mixed.bin");
        })
        .await
        .stamp();
        let dropped = sim
            .edit(MAC, WORK, SITES[1], |c| {
                c.files.remove("copy.bin");
            })
            .await
            .stamp();
        let reached = sim
            .run_until_head(IPHONE, WORK, SITES[1], &dropped, 60_000)
            .await;
        sim_assert!(sim, reached, "iphone never applied the deletion");
        sim.run_for(2_000).await;
        // The op log still held the old versions whole until now; a sweep that fixes its keep
        // set here no longer keeps the random pages.
        let paused = sim.begin_paused_gc(IPHONE, WORK).await;
        let before = sim.counters(IPHONE, WORK);
        let reused = {
            let again = FileEntry::bytes(random.clone());
            sim.edit(MAC, WORK, SITES[1], |c| {
                c.files.insert("again.bin".into(), again);
            })
            .await
            .stamp()
        };
        // The op that uses the pages again arrives while the sweep is between its keep set
        // and its unlinks. The pages it finds present must survive that sweep.
        let reached = sim
            .run_until_head(IPHONE, WORK, SITES[1], &reused, 60_000)
            .await;
        sim_assert!(sim, reached, "iphone never applied the reuse");
        let fetched = sim.counters(IPHONE, WORK).pages_requested - before.pages_requested;
        sim.finish_paused_gc(IPHONE, paused).await;
        let got = sim.file_bytes(IPHONE, WORK, SITES[1], "again.bin").await;
        sim_assert!(
            sim,
            got.as_ref() == Some(&random),
            "a sweep deleted pages an op had just reused"
        );
        sim_assert!(
            sim,
            fetched == 0,
            "{fetched} reused pages were fetched again"
        );
        sim.converge().await;
    });
}

// -- Hot producer and short mobile windows ----------------------------------------------------

#[test]
fn sim_hot_producer_iphone_10s_windows_strictly_shrinks_missing() {
    run_sim(async {
        let mut cfg = config(10);
        // About 80 pages fit through this link in one 10 s window.
        cfg.links[0] = LinkModel::lan().with_bandwidth(400_000);
        let mut sim = SimCluster::started(cfg).await;
        let site = SITES[0];
        const PAGES: usize = 260;
        // Every version rewrites the same hot region, so a newer version shares most pages
        // with the one being fetched.
        let version = |n: u64| {
            let mut bytes = random_bytes(100, PAGES * BLOCK_SIZE);
            bytes[..20 * BLOCK_SIZE].copy_from_slice(&random_bytes(mix(101, n), 20 * BLOCK_SIZE));
            FileEntry::bytes(bytes)
        };
        sim.kill(IPHONE, false, KillPoint::ForegroundWindowExpiry);
        let mut produced = 0u64;
        let mut latest = Stamp::root();
        let produce = async |sim: &mut SimCluster, produced: &mut u64| {
            *produced += 1;
            let file = version(*produced);
            sim.edit(MAC, PERSONAL, site, |c| {
                c.files.insert("hot.db".into(), file);
            })
            .await
            .stamp()
        };
        latest = produce(&mut sim, &mut produced).await.max(latest);

        // (target job, pages present, pages in total) at the end of each window, and what the
        // next restart found before it talked to anyone.
        let mut at_expiry: Vec<Option<(JobId, usize, usize)>> = Vec::new();
        let mut commits_seen = Vec::new();
        for window in 0..14 {
            sim.restart(IPHONE).await;
            let found = sim.restart_log.last().expect("restart observed");
            if let Some(Some((id, present, _))) = at_expiry.last() {
                let kept = found.jobs.iter().find(|(job, _, _)| job == id).map(|j| j.1);
                sim_assert!(
                    sim,
                    kept.is_none_or(|kept| kept >= *present),
                    "window {window}: {present} pages before the kill, {kept:?} after restart"
                );
            }
            // A 10 s foreground window, with the producer writing twice inside it at first.
            for _ in 0..2 {
                sim.run_for(5_000).await;
                if produced < 9 {
                    latest = produce(&mut sim, &mut produced).await.max(latest);
                }
            }
            let jobs = sim.job_progress(IPHONE).await;
            sim_assert!(
                sim,
                jobs.len() <= 2,
                "window {window}: {} jobs for one site",
                jobs.len()
            );
            let active = sim
                .store(IPHONE)
                .list_active_transfer_jobs(None)
                .await
                .unwrap();
            let target = active
                .iter()
                .find(|job| job.role == JobRole::Target)
                .and_then(|job| {
                    jobs.iter()
                        .find(|(id, _, _)| id.origin_seq == job.origin_seq)
                        .cloned()
                });
            at_expiry.push(target);
            commits_seen.push(sim.head(IPHONE, PERSONAL, site));
            sim.kill(IPHONE, false, KillPoint::ForegroundWindowExpiry);
            // 20 s in the background, with the producer still writing.
            sim.run_for(10_000).await;
            if produced < 9 {
                latest = produce(&mut sim, &mut produced).await.max(latest);
            }
            sim.run_for(10_000).await;
            if sim.head(IPHONE, PERSONAL, site).as_ref() == Some(&latest) {
                break;
            }
        }

        // Across windows the target only ever gains pages: it never starts over.
        let mut shrank = 0;
        for pair in at_expiry.windows(2) {
            let (Some((before, had, _)), Some((after, has, total))) = (&pair[0], &pair[1]) else {
                continue;
            };
            if before == after {
                sim_assert!(
                    sim,
                    has > had,
                    "target {before:?} went from {had} to {has} of {total} pages in a window"
                );
                shrank += 1;
            }
        }
        sim_assert!(
            sim,
            shrank >= 2,
            "the transfer never spanned three windows: {at_expiry:?}"
        );
        // The job that replaced the first target started from the pages they share.
        let first = at_expiry.iter().flatten().next().map(|t| t.0.clone());
        let next = at_expiry
            .iter()
            .flatten()
            .find(|t| Some(&t.0) != first.as_ref());
        if let Some((id, present, total)) = next {
            sim_assert!(
                sim,
                *present >= PAGES - 20 && *total == PAGES,
                "the promoted job {id:?} had {present} of {total} pages"
            );
        }
        sim_assert!(
            sim,
            sim.peers[IPHONE].stats.max_site_jobs <= 2,
            "more than a target and a newest were kept"
        );
        sim.restart(IPHONE).await;
        sim.converge().await;
        sim_assert!(
            sim,
            sim.head(IPHONE, PERSONAL, site) == Some(latest.clone()),
            "iphone did not reach the last version"
        );
        // Versions the producer replaced before they were fetched arrived as stubs only.
        let seq = sim.own_seq(MAC, PERSONAL).await;
        let mut whole = 0;
        for n in 1..=seq {
            if sim.op_kind(IPHONE, PERSONAL, MAC, n).await.as_deref() == Some(OP_SITE_BUNDLE) {
                whole += 1;
            }
        }
        sim_assert!(
            sim,
            whole == 1,
            "{whole} of {seq} versions are held whole on iphone"
        );
        // Every page was fetched once, however many windows it took.
        let stored = sim.peers[IPHONE].stats.pages_stored;
        sim_assert!(
            sim,
            stored <= (PAGES + 20 * produced as usize) as u64,
            "{stored} pages stored for {produced} versions"
        );
    });
}

// -- Kills at every state boundary -------------------------------------------------------------

#[test]
fn sim_kill_restart_at_every_state_boundary() {
    run_sim(async {
        let mut cfg = config(11);
        // Slow enough that a transfer is a few hundred events, with manifests in three parts.
        cfg.links = [LinkModel::lan().with_bandwidth(8_000_000); 3];
        cfg.segment_blocks = 64;
        let mut sim = SimCluster::started(cfg).await;
        let site = SITES[0];
        const PAGES: usize = 96;
        let points = [
            (KillPoint::AfterAnnounced, false),
            (KillPoint::MidManifestFetch, false),
            (KillPoint::AfterFirstPage, false),
            (KillPoint::MidBlockWindow, false),
            (KillPoint::AllPagesPreCommit, false),
            (KillPoint::PostCommitPreAck, false),
            (KillPoint::MidGcSweep, false),
            (KillPoint::ForegroundWindowExpiry, false),
            // The same boundary with a power loss: the last page written is torn.
            (KillPoint::MidBlockWindow, true),
        ];
        for (round, (point, torn)) in points.into_iter().enumerate() {
            // The interactive phone and the headless relay take turns as the victim.
            let victim = if round % 3 == 2 { MINI } else { IPHONE };
            let file = random_file(mix(110, round as u64), PAGES * BLOCK_SIZE - 17);
            let kills = sim.kill_log.len();
            let restarts = sim.restart_log.len();
            let stored = sim.peers[victim].stats.pages_stored;
            let requested = sim.counters(victim, WORK).pages_requested;
            let repaired = sim.peers[victim].stats.pages_repaired;
            let expected = file.clone();
            let author = async |sim: &mut SimCluster| {
                let file = file.clone();
                sim.edit(MAC, WORK, site, |c| {
                    c.files.clear();
                    c.files.insert(format!("round-{round}.db"), file);
                })
                .await
                .stamp()
            };
            let stamp = match point {
                KillPoint::MidGcSweep => {
                    let stamp = author(&mut sim).await;
                    let landing = sim
                        .run_until(60_000, |s| {
                            s.peers[victim].stats.pages_stored >= stored + 10
                        })
                        .await;
                    sim_assert!(sim, landing, "no pages landed before the sweep");
                    // The sweep fixes its keep set, more pages land, and the peer dies before
                    // the sweep unlinks anything. What it unlinks afterwards must spare them.
                    let paused = sim.begin_paused_gc(victim, WORK).await;
                    sim.run_for(40).await;
                    sim.kill(victim, false, KillPoint::MidGcSweep);
                    sim.finish_paused_gc(victim, paused).await;
                    sim.run_for(2_000).await;
                    sim.restart(victim).await;
                    stamp
                }
                KillPoint::ForegroundWindowExpiry => {
                    // About 80 of the 96 pages fit through this link in a 10 s window.
                    let other = if victim == IPHONE { MINI } else { IPHONE };
                    sim.partition(victim, other);
                    sim.set_link(MAC, victim, LinkModel::lan().with_bandwidth(400_000));
                    sim.kill(victim, false, KillPoint::ForegroundWindowExpiry);
                    let stamp = author(&mut sim).await;
                    sim.restart(victim).await;
                    sim.schedule_foreground_windows(victim, 10_000, 4_000, 1);
                    sim.run_for(16_000).await;
                    sim.set_link(MAC, victim, LinkModel::lan().with_bandwidth(8_000_000));
                    stamp
                }
                _ => {
                    let skip = if point == KillPoint::MidBlockWindow {
                        40
                    } else {
                        0
                    };
                    sim.arm_kill(victim, point, skip, 3_000, torn);
                    author(&mut sim).await
                }
            };
            let killed = sim
                .run_until(120_000, |s| {
                    s.kill_log.len() > kills && s.restart_log.len() > restarts
                })
                .await;
            let at = sim
                .kill_log
                .iter()
                .skip(kills)
                .find(|k| k.1 == victim)
                .cloned();
            sim_assert!(
                sim,
                killed && at.is_some_and(|(_, _, hit)| hit == point),
                "round {round}: {} was not killed at {point:?} ({at:?})",
                NODES[victim]
            );
            let found = sim
                .restart_log
                .iter()
                .skip(restarts)
                .rfind(|obs| obs.peer == victim)
                .map(|obs| (obs.jobs.clone(), obs.heads.clone()))
                .expect("the victim restarted");
            let head_at_restart = found.1.get(&(WORK.to_string(), site.to_string())).cloned();
            sim.converge().await;

            let got = sim
                .file_bytes(victim, WORK, site, &format!("round-{round}.db"))
                .await;
            sim_assert!(
                sim,
                sim.head(victim, WORK, site) == Some(stamp.clone())
                    && got == Some(expected.materialize()),
                "round {round}: {} does not hold the file after {point:?}",
                NODES[victim]
            );
            // What the restart found on disk, before it talked to anyone.
            match point {
                KillPoint::MidManifestFetch => sim_assert!(
                    sim,
                    found.0.is_empty() && head_at_restart != Some(stamp.clone()),
                    "round {round}: an op still waiting for manifests left state behind"
                ),
                KillPoint::PostCommitPreAck => sim_assert!(
                    sim,
                    found.0.is_empty() && head_at_restart == Some(stamp.clone()),
                    "round {round}: the commit did not survive the kill"
                ),
                _ => {
                    sim_assert!(
                        sim,
                        found.0.len() == 1 && head_at_restart != Some(stamp.clone()),
                        "round {round}: {} jobs survived the kill at {point:?}",
                        found.0.len()
                    );
                    let (_, present, total) = found.0[0].clone();
                    let want = match point {
                        KillPoint::AfterAnnounced => present == 0,
                        KillPoint::AfterFirstPage => present == 1,
                        KillPoint::AllPagesPreCommit => present == total,
                        _ => present > 0 && present < total,
                    };
                    sim_assert!(
                        sim,
                        want && total == PAGES,
                        "round {round}: {present} of {total} pages on disk after {point:?}"
                    );
                }
            }
            // No page that reached the disk was fetched again, and a torn one was repaired.
            let fetched = sim.peers[victim].stats.pages_stored - stored;
            let fixed = sim.peers[victim].stats.pages_repaired - repaired;
            sim_assert!(
                sim,
                fetched == PAGES as u64 + u64::from(torn) && fixed == u64::from(torn),
                "round {round}: {fetched} pages stored and {fixed} repaired after {point:?}"
            );
            if point == KillPoint::AllPagesPreCommit {
                let asked = sim.counters(victim, WORK).pages_requested - requested;
                sim_assert!(
                    sim,
                    asked == PAGES as u64,
                    "round {round}: {asked} pages requested, though all were on disk"
                );
            }
        }
        let hit: BTreeSet<KillPoint> = sim.kill_log.iter().map(|k| k.2).collect();
        sim_assert!(sim, hit.len() == 8, "boundaries hit: {hit:?}");
    });
}

// -- Grants and isolation ----------------------------------------------------------------------

#[test]
fn sim_mid_transfer_revocation_and_work_only_isolation() {
    run_sim(async {
        let mut cfg = config(12);
        cfg.links[1] = LinkModel::lan().with_bandwidth(4_000_000);
        cfg.links[2] = LinkModel::lan().with_bandwidth(4_000_000);
        cfg.segment_blocks = 64;
        let mut sim = SimCluster::started(cfg).await;
        let site = SITES[0];
        // Personal data on both sides of the wall: mac's, and minisforum's own.
        let secret = random_file(120, 9 * BLOCK_SIZE);
        sim.edit(MAC, PERSONAL, site, |c| {
            c.cookies.insert("sid".into(), "mac-personal".into());
            c.files.insert("private.db".into(), secret);
        })
        .await
        .stamp();
        let own = random_file(121, 5 * BLOCK_SIZE);
        sim.edit(MINI, PERSONAL, site, |c| {
            c.cookies.insert("sid".into(), "mini-personal".into());
            c.files.insert("local.db".into(), own);
        })
        .await
        .stamp();
        sim.edit(MAC, WORK, site, |c| {
            c.cookies.insert("sid".into(), "work".into());
        })
        .await
        .stamp();
        sim.converge().await;

        // The store itself refuses a personal op from either device, whatever a session does.
        let personal_ops = sim
            .store(MAC)
            .ops_since(vec![PERSONAL.into()], Cursors::new(), 10)
            .await
            .unwrap();
        for sender in [MAC, IPHONE] {
            for op in &personal_ops {
                let refused = sim
                    .store(MINI)
                    .apply_peer_op(NODES[sender], op.clone())
                    .await;
                sim_assert!(
                    sim,
                    refused.is_err(),
                    "minisforum took a personal op from {}: {refused:?}",
                    NODES[sender]
                );
            }
        }

        // 1. The receiver revokes while pages are in flight.
        sim.kill(IPHONE, false, KillPoint::ForegroundWindowExpiry);
        let before = sim.head(MINI, WORK, site);
        let first = random_file(122, 160 * BLOCK_SIZE);
        let v1 = {
            let first = first.clone();
            sim.edit(MAC, WORK, site, |c| {
                c.files.insert("shared.db".into(), first);
            })
            .await
            .stamp()
        };
        let seq = sim.own_seq(MAC, WORK).await;
        let stored = sim.peers[MINI].stats.pages_stored;
        let flowing = sim
            .run_until(60_000, |s| s.peers[MINI].stats.pages_stored >= stored + 40)
            .await;
        sim_assert!(sim, flowing, "no pages were in flight");
        sim.set_grant(MINI, MAC, WORK, false).await;
        let revoked_at = sim.now_ms;
        let landed = sim.peers[MINI].stats.pages_stored;
        let jobs = sim.job_progress(MINI).await;
        let cursor = sim
            .store(MINI)
            .my_cursors(vec![WORK.into()])
            .await
            .unwrap()
            .get(WORK)
            .and_then(|c| c.get("mac").copied())
            .unwrap_or(0);
        sim_assert!(
            sim,
            jobs.is_empty() && sim.peers[MINI].stats.jobs_revoked == 1 && cursor < seq,
            "the revoked transfer left {} jobs and cursor {cursor} of {seq}",
            jobs.len()
        );
        sim.run_for(40_000).await;
        let served_until = sim.stats(MAC, MINI).last_block_tx_ms.get(WORK).copied();
        sim_assert!(
            sim,
            sim.peers[MINI].stats.pages_stored == landed
                && sim.head(MINI, WORK, site) == before
                && served_until.is_none_or(|at| at <= revoked_at),
            "pages moved after the revocation (last served at {served_until:?}, revoked at {revoked_at})"
        );

        // 2. With the grant back the op is announced again and only the missing pages move.
        //    A compact op still waiting for its manifests is dropped by a revocation too.
        sim.set_grant(MINI, MAC, WORK, true).await;
        let reached = sim.run_until_head(MINI, WORK, site, &v1, 120_000).await;
        let fetched = sim.peers[MINI].stats.pages_stored - stored;
        sim_assert!(
            sim,
            reached && fetched == 160,
            "after the grant came back minisforum stored {fetched} pages for a 160 page file"
        );
        let wide = FileEntry::new(FileSpec::Pooled {
            seed: 123,
            pages: 500,
            tail: 77,
            pool: 40,
        });
        let v2 = sim
            .edit(MAC, WORK, site, |c| {
                c.files.insert("wide.db".into(), wide);
            })
            .await
            .stamp();
        let waiting = sim
            .run_until(60_000, |s| {
                s.peers[MINI]
                    .rt
                    .as_ref()
                    .is_some_and(|rt| !rt.pending_refs.is_empty())
            })
            .await;
        sim_assert!(sim, waiting, "no compact op was waiting for manifests");
        sim.set_grant(MINI, MAC, WORK, false).await;
        sim.run_for(20_000).await;
        sim_assert!(
            sim,
            sim.rt(MINI).pending_refs.is_empty() && sim.head(MINI, WORK, site) == Some(v1.clone()),
            "a buffered op survived the revocation"
        );

        // 3. minisforum no longer accepts mac, yet iphone still relays mac's work to it.
        let direct = sim.blocks_tx(MAC, MINI);
        sim.restart(IPHONE).await;
        let relayed = sim.run_until_head(MINI, WORK, site, &v2, 240_000).await;
        sim_assert!(
            sim,
            relayed && sim.blocks_tx(MAC, MINI) == direct,
            "minisforum did not get the version through iphone alone"
        );
        sim.set_grant(MINI, MAC, WORK, true).await;
        sim.converge().await;

        // 4. The sender revokes mid-transfer: it serves nothing more. With the grant back the
        //    transfer resumes, and iphone, never online together with mac, gets the version
        //    from the relay alone.
        sim.kill(IPHONE, false, KillPoint::ForegroundWindowExpiry);
        let second = random_file(124, 160 * BLOCK_SIZE);
        let v3 = {
            let second = second.clone();
            sim.edit(MAC, WORK, site, |c| {
                c.files.insert("shared.db".into(), second);
            })
            .await
            .stamp()
        };
        let stored = sim.peers[MINI].stats.pages_stored;
        sim.run_until(60_000, |s| s.peers[MINI].stats.pages_stored >= stored + 40)
            .await;
        sim.set_grant(MAC, MINI, WORK, false).await;
        let revoked_at = sim.now_ms;
        let landed = sim.peers[MINI].stats.pages_stored;
        sim.run_for(60_000).await;
        let served_until = sim.stats(MAC, MINI).last_block_tx_ms.get(WORK).copied();
        let kept = sim.job_progress(MINI).await;
        sim_assert!(
            sim,
            served_until.is_none_or(|at| at <= revoked_at)
                && sim.peers[MINI].stats.pages_stored == landed
                && sim.head(MINI, WORK, site) == Some(v2.clone())
                && kept.len() == 1,
            "mac kept serving after it revoked (last page at {served_until:?}, revoked at {revoked_at})"
        );
        sim.set_grant(MAC, MINI, WORK, true).await;
        let resumed = sim.run_until_head(MINI, WORK, site, &v3, 240_000).await;
        let fetched = sim.peers[MINI].stats.pages_stored - stored;
        sim_assert!(
            sim,
            resumed && fetched == 160,
            "after the grant came back minisforum stored {fetched} pages for a 160 page file"
        );
        sim.kill(MAC, false, KillPoint::ForegroundWindowExpiry);
        let direct = sim.blocks_tx(MAC, IPHONE);
        sim.restart(IPHONE).await;
        let relayed = sim.run_until_head(IPHONE, WORK, site, &v3, 240_000).await;
        let bytes = sim.file_bytes(IPHONE, WORK, site, "shared.db").await;
        sim_assert!(
            sim,
            relayed && bytes == Some(second.materialize()) && sim.blocks_tx(MAC, IPHONE) == direct,
            "iphone did not get the version from the relay"
        );
        let personal_on_iphone = sim.head(IPHONE, PERSONAL, site);
        sim.restart(MAC).await;
        sim.converge().await;
        sim_assert!(
            sim,
            sim.head(IPHONE, PERSONAL, site) == personal_on_iphone,
            "the relay phase changed personal state"
        );

        // 5. Both devices revoke minisforum: it stays where it was and gets nothing new.
        sim.set_grant(MAC, MINI, WORK, false).await;
        sim.set_grant(IPHONE, MINI, WORK, false).await;
        let frames: u64 = [MAC, IPHONE]
            .iter()
            .map(|p| sim.frames(*p, MINI, "ops") + sim.frames(*p, MINI, "block"))
            .sum();
        let third = random_file(125, 20 * BLOCK_SIZE);
        let hidden = unique_blocks([&third]);
        let v4 = sim
            .edit(MAC, WORK, site, |c| {
                c.cookies.insert("sid".into(), "after-revocation".into());
                c.files.insert("later.db".into(), third);
            })
            .await
            .stamp();
        sim.run_for(90_000).await;
        let quiet = sim.run_until_idle(600_000).await;
        let now: u64 = [MAC, IPHONE]
            .iter()
            .map(|p| sim.frames(*p, MINI, "ops") + sim.frames(*p, MINI, "block"))
            .sum();
        let leaked = disk_blocks(&sim.peers[MINI].dir, WORK)
            .intersection(&hidden)
            .count();
        sim_assert!(
            sim,
            quiet
                && now == frames
                && leaked == 0
                && sim.head(MINI, WORK, site) == Some(v3.clone())
                && sim.head(IPHONE, WORK, site) == Some(v4.clone()),
            "minisforum received work data after both devices revoked it"
        );
        // The oracle holds for the groups as they now are: mac with iphone, minisforum alone.
        sim.assert_converged().await;
        // With the grants back, everything converges again.
        sim.converge().await;
        sim_assert!(
            sim,
            sim.head(MINI, WORK, site) == Some(v4),
            "minisforum did not catch up after the grants came back"
        );
    });
}

// -- Protocol modes ----------------------------------------------------------------------------

#[test]
fn sim_mixed_v1_v2_three_peer_relay_and_downgrade() {
    run_sim(async {
        let mut cfg = config(13);
        cfg.modes = [
            ProtoMode::V2Negotiated,
            ProtoMode::V2RecvOnly,
            ProtoMode::V1Legacy,
        ];
        cfg.links = [LinkModel::lan().with_bandwidth(8_000_000); 3];
        let mut sim = SimCluster::started(cfg).await;
        let site = SITES[0];

        // 1. mac and iphone are never online together: the legacy relay carries `work`.
        sim.kill(IPHONE, false, KillPoint::ForegroundWindowExpiry);
        let file = random_file(130, 60 * BLOCK_SIZE + 5);
        let work = {
            let file = file.clone();
            sim.edit(MAC, WORK, site, |c| {
                c.cookies.insert("sid".into(), "relayed".into());
                c.files.insert("relay.db".into(), file);
            })
            .await
            .stamp()
        };
        let personal = sim
            .edit(MAC, PERSONAL, site, |c| {
                c.cookies.insert("sid".into(), "personal".into());
                c.files
                    .insert("mine.db".into(), random_file(131, 30 * BLOCK_SIZE));
            })
            .await
            .stamp();
        let at_relay = sim.run_until_head(MINI, WORK, site, &work, 120_000).await;
        sim_assert!(sim, at_relay, "the relay never received the work version");
        sim_assert!(
            sim,
            sim.frames(MAC, MINI, "sync_ops") > 0
                && sim.frames(MINI, MAC, "want_blocks") > 0
                && sim.frames(MAC, MINI, "block_batch") > 0
                && sim.frames(MAC, MINI, "ops") + sim.frames(MINI, MAC, "block_request") == 0,
            "mac and the legacy relay did not speak the legacy dialect"
        );
        sim.kill(MAC, false, KillPoint::ForegroundWindowExpiry);
        sim.restart(IPHONE).await;
        let relayed = sim.run_until_head(IPHONE, WORK, site, &work, 120_000).await;
        let bytes = sim.file_bytes(IPHONE, WORK, site, "relay.db").await;
        sim_assert!(
            sim,
            relayed
                && bytes == Some(file.materialize())
                && sim.head(IPHONE, PERSONAL, site).is_none()
                && sim.blocks_tx(MAC, IPHONE) == 0,
            "iphone did not get work, and only work, through the relay"
        );

        // 2. Back together, mac sends compact ops; the receive-only iphone answers with
        //    canonical ones.
        sim.restart(MAC).await;
        let caught_up = sim
            .run_until_head(IPHONE, PERSONAL, site, &personal, 120_000)
            .await;
        sim_assert!(sim, caught_up, "iphone did not catch up on personal");
        sim.edit(IPHONE, WORK, site, |c| {
            c.local_storage.insert("theme".into(), "dark".into());
            c.files
                .insert("phone.db".into(), random_file(132, 20 * BLOCK_SIZE));
        })
        .await
        .stamp();
        sim.converge().await;
        let (to_iphone, to_mac) = (
            sim.stats(MAC, IPHONE).clone(),
            sim.stats(IPHONE, MAC).clone(),
        );
        sim_assert!(
            sim,
            to_iphone.compact_ops > 0 && to_mac.compact_ops == 0 && to_mac.canonical_ops > 0,
            "mac sent {} compact ops, iphone {} compact and {} canonical",
            to_iphone.compact_ops,
            to_mac.compact_ops,
            to_mac.canonical_ops
        );

        // 3. mac is downgraded to the legacy protocol in the middle of a transfer.
        let big = random_file(133, 200 * BLOCK_SIZE);
        let stored = sim.peers[IPHONE].stats.pages_stored;
        let downgraded = {
            let big = big.clone();
            sim.edit(MAC, PERSONAL, site, |c| {
                c.files.insert("big.db".into(), big);
            })
            .await
            .stamp()
        };
        let midway = sim
            .run_until(60_000, |s| {
                s.peers[IPHONE].stats.pages_stored >= stored + 50
            })
            .await;
        sim_assert!(sim, midway, "the transfer did not start");
        sim.peers[MAC].mode = ProtoMode::V1Legacy;
        sim.kill_for(MAC, 2_000, false, KillPoint::MidBlockWindow);
        let done = sim
            .run_until_head(IPHONE, PERSONAL, site, &downgraded, 240_000)
            .await;
        let fetched = sim.peers[IPHONE].stats.pages_stored - stored;
        let negotiated: BTreeSet<Vec<String>> = sim
            .stats(MAC, IPHONE)
            .negotiated
            .iter()
            .map(|caps| caps.names())
            .collect();
        sim_assert!(
            sim,
            done && fetched == 200 && negotiated.len() == 2 && negotiated.contains(&vec![]),
            "after the downgrade iphone stored {fetched} pages over sessions {negotiated:?}"
        );
        sim_assert!(
            sim,
            sim.frames(IPHONE, MAC, "want_blocks") > 0
                && sim.frames(MAC, IPHONE, "block_batch") > 0,
            "the transfer did not finish over the legacy dialect"
        );
        sim.converge().await;

        // 4. The relay is upgraded: it and iphone now negotiate everything.
        sim.peers[MINI].mode = ProtoMode::V2Negotiated;
        sim.kill_for(MINI, 1_000, false, KillPoint::ForegroundWindowExpiry);
        sim.run_for(3_000).await;
        let compact = sim.stats(MINI, IPHONE).compact_ops;
        sim.edit(MINI, WORK, site, |c| {
            c.files
                .insert("relay-note.db".into(), random_file(134, 12 * BLOCK_SIZE));
        })
        .await
        .stamp();
        sim.converge().await;
        sim_assert!(
            sim,
            sim.stats(MINI, IPHONE).compact_ops > compact && sim.frames(MINI, MAC, "sync_ops") > 0,
            "the upgraded relay did not send compact ops to iphone and canonical ones to mac"
        );
    });
}

// -- Outbound fairness -------------------------------------------------------------------------

#[test]
fn sim_drr_bandwidth_floor_and_foreground_priority() {
    run_sim(async {
        let mut cfg = config(14);
        cfg.links[0] = LinkModel {
            bandwidth_bps: 1_600_000,
            rtt_ms: 40,
            ..LinkModel::lan()
        };
        let mut sim = SimCluster::started(cfg).await;
        let (looked_at, other, bulky) = (SITES[0], SITES[1], SITES[2]);
        for site in [looked_at, other] {
            sim.edit(MAC, PERSONAL, site, |c| {
                c.files
                    .insert("note.txt".into(), random_file(140, 2 * 1024));
            })
            .await
            .stamp();
        }
        sim.converge().await;
        sim.set_foreground(IPHONE, Some(foreground(PERSONAL, looked_at)));
        sim.settle(IPHONE).await;
        sim.run_for(1_000).await;

        // mac gets busy: 2 MB of pages for one site, then 3 MB of metadata churn in 750 ops.
        // Together they keep the 200 KB/s link full for half a minute.
        let before = sim.stats(MAC, IPHONE).contended_bytes;
        sim.edit(MAC, PERSONAL, bulky, |c| {
            c.files
                .insert("bulk.bin".into(), random_file(141, 500 * BLOCK_SIZE));
        })
        .await
        .stamp();
        sim.run_for(2_000).await;
        let churn: Vec<(String, Option<String>)> = (0..750)
            .map(|n| {
                (
                    format!("churn-{n}"),
                    Some(format!("{n}-{}", "x".repeat(4_000))),
                )
            })
            .collect();
        sim.bookmarks(MAC, PERSONAL, &churn).await;
        // Two 2 KiB edits at the same moment: one of a background site, written first, and
        // one of the site iphone is looking at.
        let authored_at = sim.now_ms;
        let background = sim
            .edit(MAC, PERSONAL, other, |c| {
                c.files
                    .insert("note.txt".into(), random_file(142, 2 * 1024));
            })
            .await
            .stamp();
        let urgent = sim
            .edit(MAC, PERSONAL, looked_at, |c| {
                c.files
                    .insert("note.txt".into(), random_file(143, 2 * 1024));
            })
            .await
            .stamp();
        let arrived = sim
            .run_until_head(IPHONE, PERSONAL, looked_at, &urgent, 600_000)
            .await;
        let latency = sim.now_ms - authored_at;
        sim_assert!(sim, arrived, "the foreground edit never arrived");
        let arrived = sim
            .run_until_head(IPHONE, PERSONAL, other, &background, 600_000)
            .await;
        let baseline = sim.now_ms - authored_at;
        sim_assert!(sim, arrived, "the background edit never arrived");
        sim.converge().await;

        let contended = sim.stats(MAC, IPHONE).contended_bytes;
        let (meta, data) = (contended[0] - before[0], contended[1] - before[1]);
        let share = data as f64 / (meta + data) as f64;
        println!(
            "2 KiB edit: {latency} ms in the foreground, {baseline} ms in the background; \
             data lane share {share:.3} of {} contended bytes",
            meta + data
        );
        // Pages keep a quarter of the link under metadata churn (3:1 by weight).
        sim_assert!(
            sim,
            meta + data > 2_000_000 && share >= 0.25,
            "the data lane got {share:.3} of {} contended bytes",
            meta + data
        );
        // The foreground edit overtakes megabytes of queued churn.
        sim_assert!(
            sim,
            latency <= 6_000 && baseline >= 3 * latency,
            "foreground edit took {latency} ms, the background one {baseline} ms"
        );
    });
}

// -- Disk faults -------------------------------------------------------------------------------

#[test]
fn sim_disk_faults_block_cleanly_and_corrupt_pages_are_repaired() {
    run_sim(async {
        let mut cfg = config(15);
        cfg.links = [LinkModel::lan().with_bandwidth(8_000_000); 3];
        let mut sim = SimCluster::started(cfg).await;
        let site = SITES[0];
        let good = random_file(150, 30 * BLOCK_SIZE);
        let base = {
            let good = good.clone();
            sim.edit(MAC, WORK, site, |c| {
                c.cookies.insert("sid".into(), "complete".into());
                c.files.insert("state.db".into(), good);
            })
            .await
            .stamp()
        };
        sim.converge().await;

        // A full disk on the receiver: the transfer blocks, the last complete state stays.
        sim.fail_writes(IPHONE, 10_000, ENOSPC);
        let next = random_file(151, 60 * BLOCK_SIZE);
        let v2 = {
            let next = next.clone();
            sim.edit(MAC, WORK, site, |c| {
                c.cookies.insert("sid".into(), "newer".into());
                c.files.insert("state.db".into(), next);
            })
            .await
            .stamp()
        };
        sim.run_for(45_000).await;
        let held = sim.file_bytes(IPHONE, WORK, site, "state.db").await;
        let jobs = sim
            .store(IPHONE)
            .list_active_transfer_jobs(None)
            .await
            .unwrap();
        sim_assert!(
            sim,
            sim.head(IPHONE, WORK, site) == Some(base.clone())
                && held == Some(good.materialize())
                && jobs.len() == 1
                && jobs[0].blocked_reason.as_deref() == Some("storage_full")
                && sim.peers[IPHONE].stats.write_failures > 0,
            "a full disk did not leave the last complete state in place: {:?}",
            jobs.iter().map(|j| &j.blocked_reason).collect::<Vec<_>>()
        );
        // The author's own disk filling up refuses the edit and changes nothing.
        sim.fail_writes(MAC, 1, EIO);
        let refused = sim
            .edit(MAC, WORK, site, |c| {
                c.files
                    .insert("more.db".into(), random_file(152, 4 * BLOCK_SIZE));
            })
            .await;
        sim_assert!(
            sim,
            refused == Edited::Rejected && sim.head(MAC, WORK, site) == Some(v2.clone()),
            "a failing disk let an edit through: {refused:?}"
        );
        sim.clear_faults(IPHONE);
        let done = sim.run_until_head(IPHONE, WORK, site, &v2, 120_000).await;
        sim_assert!(
            sim,
            done,
            "the transfer did not resume once the disk had room"
        );

        // The sender cannot read pages: missing, corrupt and failing reads are reported page
        // by page, and the receiver gets them from the other device or on a later try.
        for (round, kind) in [ReadFault::Missing, ReadFault::Corrupt, ReadFault::Eio]
            .into_iter()
            .enumerate()
        {
            sim.fail_serving(MAC, 25, kind);
            let file = random_file(mix(153, round as u64), 50 * BLOCK_SIZE);
            let expected = file.clone();
            let stamp = sim
                .edit(MAC, WORK, site, |c| {
                    c.files.insert("state.db".into(), file);
                })
                .await
                .stamp();
            let before = sim.counters(IPHONE, WORK);
            sim.run_for(30_000).await;
            sim.converge().await;
            let after = sim.counters(IPHONE, WORK);
            let bytes = sim.file_bytes(IPHONE, WORK, site, "state.db").await;
            sim_assert!(
                sim,
                sim.head(IPHONE, WORK, site) == Some(stamp)
                    && bytes == Some(expected.materialize()),
                "{kind:?} reads on the sender broke the transfer"
            );
            let failed = [
                after.pages_failed_missing - before.pages_failed_missing,
                after.pages_failed_corrupt - before.pages_failed_corrupt,
                after.pages_failed_other - before.pages_failed_other,
            ];
            let mini = sim.counters(MINI, WORK);
            sim_assert!(
                sim,
                sim.counters(MAC, WORK).sender_reads_failed >= 25 * (round as u64 + 1)
                    && failed[round] + mini.retries > 0,
                "{kind:?}: failures {failed:?} on iphone"
            );
        }

        // A page torn on the receiver's disk is caught when the transfer commits and replaced.
        sim.set_link(MAC, IPHONE, LinkModel::lan().with_bandwidth(2_000_000));
        sim.partition(IPHONE, MINI);
        let file = random_file(156, 80 * BLOCK_SIZE);
        let expected = file.clone();
        let stored = sim.peers[IPHONE].stats.pages_stored;
        let stamp = sim
            .edit(MAC, WORK, site, |c| {
                c.files.insert("state.db".into(), file);
            })
            .await
            .stamp();
        sim.run_until(60_000, |s| {
            s.peers[IPHONE].stats.pages_stored >= stored + 20
        })
        .await;
        let (vault, hash) = sim.peers[IPHONE]
            .torn_candidate
            .clone()
            .expect("a page was just written");
        let path = sim.peers[IPHONE]
            .dir
            .join("blocks")
            .join(&vault)
            .join(&hash);
        let len = std::fs::metadata(&path).unwrap().len() as usize;
        std::fs::write(&path, vec![0u8; len]).unwrap();
        let repaired = sim.peers[IPHONE].stats.pages_repaired;
        let done = sim
            .run_until_head(IPHONE, WORK, site, &stamp, 240_000)
            .await;
        let bytes = sim.file_bytes(IPHONE, WORK, site, "state.db").await;
        sim_assert!(
            sim,
            done && bytes == Some(expected.materialize())
                && sim.peers[IPHONE].stats.pages_repaired == repaired + 1
                && sim.peers[IPHONE].stats.rechecks >= 1,
            "the torn page was not caught and replaced"
        );
        sim.converge().await;
    });
}

// ---------------------------------------------------------------------------------------------
// Randomized fault schedules
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Arbitrary)]
enum EditKind {
    #[arbitrary(weight = 3)]
    Cookie {
        #[arbitrary(with = gens::u8_range(0..=1))]
        name: u8,
        #[arbitrary(with = gens::u8_range(0..=2))]
        value: u8,
    },
    CookieDelete {
        #[arbitrary(with = gens::u8_range(0..=1))]
        name: u8,
    },
    #[arbitrary(weight = 2)]
    LocalStorage {
        #[arbitrary(with = gens::u8_range(0..=1))]
        key: u8,
        #[arbitrary(with = gens::u8_range(0..=2))]
        value: u8,
    },
    LocalStorageDelete {
        #[arbitrary(with = gens::u8_range(0..=1))]
        key: u8,
    },
    /// Replaces a whole OPFS file. Zero pages is an empty file.
    #[arbitrary(weight = 8)]
    FileWrite {
        #[arbitrary(with = gens::u8_range(0..=1))]
        path: u8,
        #[arbitrary(with = gens::u8_range(0..=9))]
        pages: u8,
        ragged: bool,
        #[arbitrary(with = gens::u8_range(0..=3))]
        salt: u8,
    },
    /// Overwrites one 4 KiB page of a file in place.
    #[arbitrary(weight = 4)]
    FileOverwritePage {
        #[arbitrary(with = gens::u8_range(0..=1))]
        path: u8,
        #[arbitrary(with = gens::u8_range(0..=9))]
        page: u8,
        #[arbitrary(with = gens::u8_range(0..=3))]
        salt: u8,
    },
    /// Inserts bytes in front of a file: a whole page, or 100 bytes.
    #[arbitrary(weight = 2)]
    FilePrefix {
        #[arbitrary(with = gens::u8_range(0..=1))]
        path: u8,
        aligned: bool,
    },
    #[arbitrary(weight = 2)]
    FileDelete {
        #[arbitrary(with = gens::u8_range(0..=1))]
        path: u8,
    },
    Bookmark {
        #[arbitrary(with = gens::u8_range(0..=1))]
        id: u8,
        #[arbitrary(with = gens::u8_range(0..=2))]
        title: u8,
    },
    BookmarkDelete {
        #[arbitrary(with = gens::u8_range(0..=1))]
        id: u8,
    },
    /// Makes an open conflict of the site the head again.
    #[arbitrary(weight = 2)]
    RestoreConflict,
}

#[derive(Clone, Debug, Arbitrary)]
enum Action {
    #[arbitrary(weight = 20)]
    Edit {
        #[arbitrary(with = gens::u8_range(0..=2))]
        peer: u8,
        work: bool,
        #[arbitrary(with = gens::u8_range(0..=1))]
        site: u8,
        kind: EditKind,
    },
    /// Cuts a pair: both directions (0) or only one (1, 2).
    #[arbitrary(weight = 4)]
    Partition {
        #[arbitrary(with = gens::u8_range(0..=2))]
        pair: u8,
        #[arbitrary(with = gens::u8_range(0..=2))]
        direction: u8,
    },
    #[arbitrary(weight = 3)]
    Heal {
        #[arbitrary(with = gens::u8_range(0..=2))]
        pair: u8,
    },
    /// The next block writes fail: disk full, or an I/O error.
    #[arbitrary(weight = 2)]
    DiskFault {
        #[arbitrary(with = gens::u8_range(0..=2))]
        peer: u8,
        #[arbitrary(with = gens::u8_range(1..=8))]
        writes: u8,
        io_error: bool,
    },
    /// The next pages read for a peer are missing, corrupt or unreadable.
    #[arbitrary(weight = 2)]
    SenderFault {
        #[arbitrary(with = gens::u8_range(0..=2))]
        peer: u8,
        #[arbitrary(with = gens::u8_range(1..=12))]
        reads: u8,
        kind: ReadFault,
    },
    #[arbitrary(weight = 2)]
    Gc {
        #[arbitrary(with = gens::u8_range(0..=2))]
        peer: u8,
        work: bool,
    },
    /// Kills a peer where it stands and restarts it later, perhaps in another protocol mode.
    #[arbitrary(weight = 3)]
    Kill {
        #[arbitrary(with = gens::u8_range(0..=2))]
        peer: u8,
        #[arbitrary(with = gens::u8_range(0..=12))]
        down_s: u8,
        torn: bool,
        #[arbitrary(with = gens::option(ProtoMode::arbitrary()))]
        mode: Option<ProtoMode>,
    },
    /// Kills a peer at the next state boundary of a transfer it reaches.
    #[arbitrary(weight = 5)]
    KillAt {
        #[arbitrary(with = gens::u8_range(0..=2))]
        peer: u8,
        #[arbitrary(with = gens::u8_range(0..=5))]
        boundary: u8,
        #[arbitrary(with = gens::u8_range(0..=6))]
        skip: u8,
    },
    /// Short iOS foreground windows: up 10 s, killed, down for a while, three times.
    ForegroundWindows {
        #[arbitrary(with = gens::u8_range(1..=8))]
        down_s: u8,
    },
    #[arbitrary(weight = 2)]
    Revoke {
        #[arbitrary(with = gens::u8_range(0..=2))]
        by: u8,
        #[arbitrary(with = gens::u8_range(0..=2))]
        of: u8,
        work: bool,
    },
    Regrant {
        #[arbitrary(with = gens::u8_range(0..=2))]
        by: u8,
        #[arbitrary(with = gens::u8_range(0..=2))]
        of: u8,
        work: bool,
    },
    /// What a peer has in the foreground.
    Foreground {
        #[arbitrary(with = gens::u8_range(0..=2))]
        peer: u8,
        #[arbitrary(with = gens::option(gens::u8_range(0..=1)))]
        site: Option<u8>,
    },
}

#[derive(Clone, Debug, Arbitrary)]
struct Step {
    action: Action,
    /// Virtual milliseconds to run after the action: usually a moment, so the next action
    /// lands in the middle of what this one started, and sometimes long enough for request
    /// deadlines and idle timeouts to pass.
    #[arbitrary(with = gens::one_of(vec![
        gens::u16_range(0..=30),
        gens::u16_range(0..=300),
        gens::u16_range(0..=3000),
        gens::u16_range(0..=25000),
    ]))]
    run_ms: u16,
}

#[derive(Clone, Debug, Arbitrary)]
struct Schedule {
    #[arbitrary(with = gens::u32_range(0..=u32::MAX))]
    seed: u32,
    modes: (ProtoMode, ProtoMode, ProtoMode),
    /// Link profile of each pair: LAN, Wi-Fi, mobile, lossy.
    #[arbitrary(with = gens::vec(gens::u8_range(0..=3), 3..=3))]
    links: Vec<u8>,
    #[arbitrary(with = gens::vec(Step::arbitrary(), 4..=40))]
    steps: Vec<Step>,
}

const BOUNDARIES: [KillPoint; 6] = [
    KillPoint::AfterAnnounced,
    KillPoint::MidManifestFetch,
    KillPoint::AfterFirstPage,
    KillPoint::MidBlockWindow,
    KillPoint::AllPagesPreCommit,
    KillPoint::PostCommitPreAck,
];

fn link_profile(index: u8) -> LinkModel {
    match index {
        0 => LinkModel::lan(),
        1 => LinkModel::wifi(),
        2 => LinkModel::mobile(),
        _ => LinkModel::lossy(),
    }
}

impl SimCluster {
    async fn apply_edit(&mut self, p: usize, vault: &str, site: &str, kind: &EditKind) {
        // File bytes depend on who writes them, so a page written here is never one that is
        // arriving from another device at the same moment.
        let group = group_of(p, vault) as u64;
        let seed = |a: u64, b: u64| mix(mix(0xF11E, group * 8 + p as u64), mix(a, b));
        let path = |n: u8| format!("db/file-{n}.sqlite");
        match kind {
            EditKind::Cookie { name, value } => {
                self.edit(p, vault, site, |c| {
                    c.cookies.insert(format!("c{name}"), format!("v{value}"));
                })
                .await;
            }
            EditKind::CookieDelete { name } => {
                self.edit(p, vault, site, |c| {
                    c.cookies.remove(&format!("c{name}"));
                })
                .await;
            }
            EditKind::LocalStorage { key, value } => {
                self.edit(p, vault, site, |c| {
                    c.local_storage
                        .insert(format!("k{key}"), format!("v{value}"));
                })
                .await;
            }
            EditKind::LocalStorageDelete { key } => {
                self.edit(p, vault, site, |c| {
                    c.local_storage.remove(&format!("k{key}"));
                })
                .await;
            }
            EditKind::FileWrite {
                path: n,
                pages,
                ragged,
                salt,
            } => {
                let len =
                    (*pages as usize * BLOCK_SIZE).saturating_sub(if *ragged { 1_234 } else { 0 });
                let file = random_file(seed(u64::from(*n), u64::from(*salt)), len);
                self.edit(p, vault, site, |c| {
                    c.files.insert(path(*n), file);
                })
                .await;
            }
            EditKind::FileOverwritePage {
                path: n,
                page,
                salt,
            } => {
                let fresh = page_bytes(seed(100 + u64::from(*page), u64::from(*salt)), BLOCK_SIZE);
                self.edit(p, vault, site, |c| {
                    let Some(file) = c.files.get(&path(*n)) else {
                        return;
                    };
                    let mut bytes = file.materialize();
                    let start = *page as usize * BLOCK_SIZE;
                    if start >= bytes.len() {
                        return;
                    }
                    let end = (start + BLOCK_SIZE).min(bytes.len());
                    bytes[start..end].copy_from_slice(&fresh[..end - start]);
                    c.files.insert(path(*n), FileEntry::bytes(bytes));
                })
                .await;
            }
            EditKind::FilePrefix { path: n, aligned } => {
                let len = if *aligned { BLOCK_SIZE } else { 100 };
                self.edit(p, vault, site, |c| {
                    let Some(file) = c.files.get(&path(*n)) else {
                        return;
                    };
                    if file.size > 16 * BLOCK_SIZE as u64 {
                        return;
                    }
                    let mut bytes = page_bytes(seed(200 + file.size, len as u64), len);
                    bytes.extend_from_slice(&file.materialize());
                    c.files.insert(path(*n), FileEntry::bytes(bytes));
                })
                .await;
            }
            EditKind::FileDelete { path: n } => {
                self.edit(p, vault, site, |c| {
                    c.files.remove(&path(*n));
                })
                .await;
            }
            EditKind::Bookmark { id, title } => {
                self.bookmark(
                    p,
                    vault,
                    &format!("bm-{id}"),
                    Some(&format!("title-{title}")),
                )
                .await;
            }
            EditKind::BookmarkDelete { id } => {
                self.bookmark(p, vault, &format!("bm-{id}"), None).await;
            }
            EditKind::RestoreConflict => {
                self.restore_conflict(p, vault, site).await;
            }
        }
    }

    async fn apply_action(&mut self, action: &Action) {
        let vault_of = |work: bool| if work { WORK } else { PERSONAL };
        match action {
            Action::Edit {
                peer,
                work,
                site,
                kind,
            } => {
                let p = *peer as usize;
                if self.online(p) {
                    self.apply_edit(p, vault_of(*work), SITES[*site as usize], kind)
                        .await;
                }
            }
            Action::Partition { pair, direction } => {
                let (a, b) = PAIRS[*pair as usize];
                match direction {
                    0 => self.partition(a, b),
                    1 => self.partition_dir(a, b),
                    _ => self.partition_dir(b, a),
                }
            }
            Action::Heal { pair } => {
                let (a, b) = PAIRS[*pair as usize];
                self.heal(a, b);
            }
            Action::DiskFault {
                peer,
                writes,
                io_error,
            } => {
                let errno = if *io_error { EIO } else { ENOSPC };
                self.fail_writes(*peer as usize, u32::from(*writes), errno);
            }
            Action::SenderFault { peer, reads, kind } => {
                self.fail_serving(*peer as usize, u32::from(*reads), *kind);
            }
            Action::Gc { peer, work } => {
                let (p, vault) = (*peer as usize, vault_of(*work));
                if self.online(p) && self.store(p).vault_exists(vault) {
                    self.gc(p, vault).await;
                }
            }
            Action::Kill {
                peer,
                down_s,
                torn,
                mode,
            } => {
                let p = *peer as usize;
                if let Some(mode) = mode {
                    self.peers[p].mode = *mode;
                }
                self.kill_for(
                    p,
                    200 + u64::from(*down_s) * 1_000,
                    *torn,
                    KillPoint::ForegroundWindowExpiry,
                );
            }
            Action::KillAt {
                peer,
                boundary,
                skip,
            } => {
                self.arm_kill(
                    *peer as usize,
                    BOUNDARIES[*boundary as usize],
                    u32::from(*skip),
                    2_500,
                    false,
                );
            }
            Action::ForegroundWindows { down_s } => {
                self.schedule_foreground_windows(IPHONE, 10_000, u64::from(*down_s) * 1_000, 3);
            }
            Action::Revoke { by, of, work } | Action::Regrant { by, of, work } => {
                let (by, of, vault) = (*by as usize, *of as usize, vault_of(*work));
                let granted = matches!(action, Action::Regrant { .. });
                // Only a vault the pair shares in the reference topology can be revoked.
                if by != of && topology_grants(by, of).contains(&vault) {
                    self.set_grant(by, of, vault, granted).await;
                }
            }
            Action::Foreground { peer, site } => {
                let target = site.map(|site| foreground(WORK, SITES[site as usize]));
                self.set_foreground(*peer as usize, target);
            }
        }
    }
}

impl SimCluster {
    /// What a run exercised, for the property's statistics (`PBT_STATS=1`).
    async fn coverage(&mut self) -> Vec<&'static str> {
        let mut seen = Vec::new();
        let mut total = PeerStats::default();
        let mut counters = SyncCounters::default();
        let mut faults_hit = (0, 0);
        for p in 0..NODES.len() {
            let stats = &self.peers[p].stats;
            total.kills += stats.kills;
            total.torn_pages += stats.torn_pages;
            total.jobs_completed += stats.jobs_completed;
            total.jobs_revoked += stats.jobs_revoked;
            total.rechecks += stats.rechecks;
            total.pages_repaired += stats.pages_repaired;
            total.write_failures += stats.write_failures;
            total.edits_rejected += stats.edits_rejected;
            total.gc_removed += stats.gc_removed;
            total.op_requests += stats.op_requests;
            total.lineage_requests += stats.lineage_requests;
            total.cursor_regressions += stats.cursor_regressions;
            total.target_switches += stats.target_switches;
            total.manifest_fallbacks += stats.manifest_fallbacks;
            total.forbidden += stats.forbidden;
            total.unsolicited += stats.unsolicited;
            for vault in VAULTS {
                counters.add(&self.counters(p, vault));
            }
            let faults = self.peers[p]
                .faults
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            faults_hit.0 += faults.writes_failed;
            faults_hit.1 += faults.reads_failed;
        }
        let mut conflicts = 0;
        for p in 0..NODES.len() {
            for vault in VAULTS {
                if self.store(p).vault_exists(vault) {
                    conflicts += self.snapshot(p, vault).await.map_or(0, |s| s.open.len());
                }
            }
        }
        let boundary = self
            .kill_log
            .iter()
            .any(|(_, _, point)| BOUNDARIES.contains(point));
        let legacy = self
            .link_stats
            .values()
            .any(|stats| stats.frames.contains_key("block_batch"));
        let compact = self.link_stats.values().any(|stats| stats.compact_ops > 0);
        for (hit, label) in [
            (total.jobs_completed > 0, "transfer committed"),
            (total.kills > 0, "kill"),
            (boundary, "kill at a transfer boundary"),
            (total.torn_pages > 0, "torn page"),
            (total.pages_repaired > 0, "page repaired"),
            (total.rechecks > 0, "commit found bad pages"),
            (total.jobs_revoked > 0, "transfer dropped by a revocation"),
            (total.forbidden > 0, "op refused after a revocation"),
            (faults_hit.0 > 0, "disk write fault hit"),
            (total.edits_rejected > 0, "edit refused by a disk fault"),
            (faults_hit.1 > 0, "sender read fault hit"),
            (total.gc_removed > 0, "sweep removed blocks"),
            (total.target_switches > 0, "target switched to newest"),
            (total.op_requests > 0, "op requested again"),
            (total.manifest_fallbacks > 0, "manifest fell back to the op"),
            (total.cursor_regressions > 0, "legacy cursor regression"),
            (total.lineage_requests > 0, "lineage requested"),
            (counters.request_timeouts > 0, "request timed out"),
            (
                counters.jobs_superseded > 0,
                "job superseded in the scheduler",
            ),
            (counters.retries > 0, "page retried"),
            (conflicts > 0, "ends with an open conflict"),
            (legacy, "legacy dialect used"),
            (compact, "compact ops used"),
        ] {
            if hit {
                seen.push(label);
            }
        }
        seen
    }
}

/// Runs a schedule against a fresh cluster, then heals everything, waits for quiet and checks
/// the full oracle. Returns what the run exercised.
fn run_schedule(schedule: &Schedule) -> Vec<&'static str> {
    let mut seen = Vec::new();
    run_sim(async {
        let mut sim = SimCluster::new(SimConfig {
            seed: u64::from(schedule.seed),
            modes: [schedule.modes.0, schedule.modes.1, schedule.modes.2],
            links: [
                link_profile(schedule.links[0]),
                link_profile(schedule.links[1]),
                link_profile(schedule.links[2]),
            ],
            // Small limits, so files of a few pages park jobs and split manifests.
            needed_cap: 12,
            segment_blocks: 3,
            ..SimConfig::default()
        })
        .await;
        sim.run_for(1_500).await;
        for step in &schedule.steps {
            sim.note(format!("{:?} then run {} ms", step.action, step.run_ms));
            sim.apply_action(&step.action).await;
            sim.run_for(u64::from(step.run_ms)).await;
        }
        sim.note("heal everything and wait for quiet");
        sim.converge().await;
        seen = sim.coverage().await;
    });
    seen
}

/// Any sequence of edits, partitions, heals, disk faults, sender faults, sweeps, kills, restarts
/// and revocations, over any mix of links and protocol modes, ends converged once the faults
/// stop. A failure shrinks to a minimal schedule and prints its `tpbt2_` replay token.
#[tear_pbt::test(runs = 40, max_shrink_trials = 600)]
fn sim_random_fault_schedules_converge(cx: &mut PropCx, schedule: Schedule) {
    for label in run_schedule(&schedule) {
        cx.collect(label);
    }
}

/// The same with nothing going wrong but timing: every interleaving of edits across the three
/// devices converges, and no page is ever reported failed, retried or timed out.
#[tear_pbt::test(runs = 30, max_shrink_trials = 600)]
fn sim_random_edit_interleavings_converge_cleanly(
    #[arbitrary(with = gens::u32_range(0..=u32::MAX))] seed: u32,
    #[arbitrary(with = gens::vec(Step::arbitrary(), 1..=30))] steps: Vec<Step>,
) {
    run_sim(async {
        let mut sim = SimCluster::new(SimConfig {
            seed: u64::from(seed),
            needed_cap: 12,
            segment_blocks: 3,
            ..SimConfig::default()
        })
        .await;
        sim.run_for(1_500).await;
        for step in &steps {
            if let Action::Edit { .. } = &step.action {
                sim.note(format!("{:?} then run {} ms", step.action, step.run_ms));
                sim.apply_action(&step.action).await;
                // Edits land a few milliseconds apart: before, during and after transfers.
                sim.run_for(u64::from(step.run_ms) % 40).await;
            }
        }
        sim.converge().await;
        for p in 0..NODES.len() {
            for vault in VAULTS {
                let counters = sim.counters(p, vault);
                sim_assert!(
                    sim,
                    counters.retries == 0
                        && counters.request_timeouts == 0
                        && counters.protocol_violations == 0
                        && counters.pages_write_failed == 0
                        && counters.sender_reads_failed == 0
                        && counters.pages_failed_missing
                            + counters.pages_failed_corrupt
                            + counters.pages_failed_unauthorized
                            + counters.pages_failed_other
                            == 0,
                    "{} {vault} without faults: {counters:?}",
                    NODES[p]
                );
            }
        }
    });
}

/// The same schedule replays to the same history: same events, same virtual time, same frames
/// on every link and the same last 160 trace lines, whatever the wall clock did.
#[test]
fn sim_same_schedule_replays_identically() {
    let step = |action: Action, run_ms: u16| Step { action, run_ms };
    let edit = |peer: u8, work: bool, site: u8, kind: EditKind| Action::Edit {
        peer,
        work,
        site,
        kind,
    };
    let write = |path: u8, pages: u8, salt: u8| EditKind::FileWrite {
        path,
        pages,
        ragged: salt % 2 == 1,
        salt,
    };
    let schedule = Schedule {
        seed: 0x5EED,
        modes: (
            ProtoMode::V2Negotiated,
            ProtoMode::V2RecvOnly,
            ProtoMode::V1Legacy,
        ),
        links: vec![3, 2, 1],
        steps: vec![
            step(edit(0, true, 0, write(0, 9, 1)), 40),
            step(edit(1, true, 0, write(1, 7, 2)), 5),
            step(
                edit(2, true, 1, EditKind::Cookie { name: 0, value: 1 }),
                300,
            ),
            step(
                Action::KillAt {
                    peer: 1,
                    boundary: 3,
                    skip: 2,
                },
                0,
            ),
            step(edit(0, false, 0, write(0, 8, 3)), 900),
            step(
                Action::Partition {
                    pair: 0,
                    direction: 1,
                },
                2_000,
            ),
            step(edit(1, false, 0, write(0, 6, 0)), 10),
            step(
                edit(0, false, 0, EditKind::Cookie { name: 1, value: 2 }),
                16_000,
            ),
            step(
                Action::SenderFault {
                    peer: 0,
                    reads: 6,
                    kind: ReadFault::Corrupt,
                },
                0,
            ),
            step(
                Action::DiskFault {
                    peer: 2,
                    writes: 3,
                    io_error: false,
                },
                0,
            ),
            step(edit(0, true, 1, write(1, 9, 2)), 700),
            step(edit(2, true, 0, EditKind::Bookmark { id: 0, title: 1 }), 0),
            step(
                edit(1, true, 0, EditKind::Bookmark { id: 0, title: 2 }),
                400,
            ),
            step(
                Action::Revoke {
                    by: 2,
                    of: 0,
                    work: true,
                },
                1_500,
            ),
            step(
                Action::Kill {
                    peer: 2,
                    down_s: 3,
                    torn: true,
                    mode: Some(ProtoMode::V2Negotiated),
                },
                200,
            ),
            step(
                edit(
                    0,
                    true,
                    0,
                    EditKind::FileOverwritePage {
                        path: 0,
                        page: 4,
                        salt: 1,
                    },
                ),
                50,
            ),
            step(
                Action::Gc {
                    peer: 1,
                    work: true,
                },
                4_000,
            ),
            step(edit(1, false, 0, EditKind::RestoreConflict), 6_000),
        ],
    };
    let history = |schedule: &Schedule| {
        let mut out = Vec::new();
        run_sim(async {
            let mut sim = SimCluster::new(SimConfig {
                seed: u64::from(schedule.seed),
                modes: [schedule.modes.0, schedule.modes.1, schedule.modes.2],
                links: [
                    link_profile(schedule.links[0]),
                    link_profile(schedule.links[1]),
                    link_profile(schedule.links[2]),
                ],
                needed_cap: 12,
                segment_blocks: 3,
                ..SimConfig::default()
            })
            .await;
            sim.run_for(1_500).await;
            for step in &schedule.steps {
                sim.note(format!("{:?}", step.action));
                sim.apply_action(&step.action).await;
                sim.run_for(u64::from(step.run_ms)).await;
            }
            sim.converge().await;
            out.push(format!("events {} at {} ms", sim.events_run, sim.now_ms));
            out.push(format!("kills {:?}", sim.kill_log));
            for ((from, to), stats) in &sim.link_stats {
                out.push(format!(
                    "{from}->{to} {:?} {:?} {}",
                    stats.lane_bytes, stats.frames, stats.blocks_tx
                ));
            }
            for p in 0..NODES.len() {
                out.push(format!("{:?}", sim.peers[p].stats));
                out.push(format!("{:?}", sim.peers[p].last_heads));
            }
            out.extend(sim.trace.iter().cloned());
        });
        out
    };
    let first = history(&schedule);
    let second = history(&schedule);
    assert!(first.len() > 100, "the schedule did little: {first:#?}");
    for (line, (a, b)) in first.iter().zip(&second).enumerate() {
        assert_eq!(a, b, "the two runs differ at line {line}");
    }
    assert_eq!(first.len(), second.len());
}

// ---------------------------------------------------------------------------------------------
// Website, browser profiles and peer sync are three independent state machines. Only a cookie
// crosses the website/browser boundary. Only a client bundle crosses the browser/store boundary.
// ---------------------------------------------------------------------------------------------

mod website {
    use super::*;
    use sha2::{Digest, Sha256};
    use squishy::{browser::BrowserManager, bundles::SiteBundleView, items::HistoryItem};

    const STRICT: &str = "rotate.test";
    const GRACE: &str = "grace.test";
    const APP: &str = "drafts.test";
    const BOUND: &str = "bound.test";
    const LOGIN: &str = "signin.test";
    const FILES: &str = "files.test";
    const DAY: u64 = 86_400;
    const TTL: u64 = 6;
    const BOOKMARK: &str = "offline-bookmark";
    const VISIT: &str = "https://app.drafts.test/offline";
    type Profile = (usize, &'static str, &'static str);

    #[derive(Clone, Copy, Debug)]
    enum AuthPolicy {
        StrictRotation,
        GraceRotation { grace_ticks: u64 },
        MultiSession,
        DeviceBound { ttl_ticks: u64 },
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    struct Token {
        id: usize,
        generation: u64,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Denied {
        FamilyRevoked,
        ReplacedByLogin,
        SignedOut,
        Stale,
        ProofRequired,
        WrongAccount,
    }

    // A handle to a device's key store. Neither cloneable nor serializable with a cookie.
    struct DeviceKey(usize);

    struct ServerSession {
        account: usize,
        site: &'static str,
        generation: u64,
        issued: u64,
        bound_to: Option<usize>,
        ended: Option<Denied>,
    }

    #[derive(Debug, PartialEq, Eq)]
    enum WebEvent {
        Login,
        Renewal,
        Refused(Denied),
        Saved(String),
        Logout,
    }

    struct WebsiteActor {
        now: u64,
        // The website has its own account directory, independent of store keys and grants.
        accounts: BTreeMap<(usize, &'static str), usize>,
        policies: BTreeMap<&'static str, AuthPolicy>,
        sessions: Vec<ServerSession>,
        // A server save is deliberately separate from a draft in localStorage.
        saved: BTreeMap<(usize, &'static str), String>,
        log: Vec<(u64, usize, usize, Token, WebEvent)>,
    }

    impl WebsiteActor {
        fn new() -> Self {
            use AuthPolicy::*;
            Self {
                now: 0,
                accounts: [
                    ((MAC, WORK), GROUP_WORK),
                    ((IPHONE, WORK), GROUP_WORK),
                    ((MINI, WORK), GROUP_WORK),
                    ((MAC, PERSONAL), GROUP_PERSONAL),
                    ((IPHONE, PERSONAL), GROUP_PERSONAL),
                    ((MINI, PERSONAL), GROUP_MINI_PERSONAL),
                ]
                .into(),
                policies: [
                    (STRICT, StrictRotation),
                    (GRACE, GraceRotation { grace_ticks: 3 }),
                    (APP, MultiSession),
                    (LOGIN, MultiSession),
                    (BOUND, DeviceBound { ttl_ticks: TTL }),
                ]
                .into(),
                sessions: vec![],
                saved: BTreeMap::new(),
                log: vec![],
            }
        }

        fn advance(&mut self, ticks: u64) {
            self.now = self.now.checked_add(ticks).unwrap();
        }

        fn login(&mut self, (p, vault, site): Profile, key: &DeviceKey) -> Token {
            let account = self.accounts[&(p, vault)];
            if matches!(self.policies[site], AuthPolicy::StrictRotation) {
                for s in &mut self.sessions {
                    if s.account == account && s.site == site && s.ended.is_none() {
                        s.ended = Some(Denied::ReplacedByLogin);
                    }
                }
            }
            let token = Token {
                id: self.sessions.len(),
                generation: 0,
            };
            self.sessions.push(ServerSession {
                account,
                site,
                generation: 0,
                issued: self.now,
                bound_to: matches!(self.policies[site], AuthPolicy::DeviceBound { .. })
                    .then_some(key.0),
                ended: None,
            });
            self.log
                .push((self.now, p, account, token, WebEvent::Login));
            token
        }

        fn authorize(
            &self,
            (p, vault, site): Profile,
            token: Token,
            key: &DeviceKey,
        ) -> Result<usize, Denied> {
            let s = &self.sessions[token.id];
            if s.account != self.accounts[&(p, vault)] || s.site != site {
                return Err(Denied::WrongAccount);
            }
            if let Some(why) = s.ended {
                return Err(why);
            }
            assert!(token.generation <= s.generation, "unissued generation");
            let age = self.now - s.issued;
            match self.policies[site] {
                AuthPolicy::StrictRotation if token.generation < s.generation => {
                    Err(Denied::FamilyRevoked)
                }
                AuthPolicy::GraceRotation { grace_ticks }
                    if token.generation < s.generation
                        && (age > grace_ticks || token.generation + 1 != s.generation) =>
                {
                    Err(Denied::Stale)
                }
                AuthPolicy::DeviceBound { ttl_ticks }
                    if (age >= ttl_ticks || token.generation < s.generation)
                        && s.bound_to != Some(key.0) =>
                {
                    Err(Denied::ProofRequired)
                }
                _ => Ok(s.account),
            }
        }

        fn renew(
            &mut self,
            profile: Profile,
            token: Token,
            key: &DeviceKey,
        ) -> Result<Token, Denied> {
            let (p, _, site) = profile;
            let result = self.authorize(profile, token, key);
            let s = &mut self.sessions[token.id];
            // Even a still-valid copied cookie cannot mint a new bound credential.
            let result = result.and_then(|_| {
                if s.bound_to.is_some_and(|id| id != key.0) {
                    return Err(Denied::ProofRequired);
                }
                // A grace retry returns the winning generation without extending its window.
                if !matches!(self.policies[site], AuthPolicy::GraceRotation { .. })
                    || token.generation == s.generation
                {
                    s.generation += 1;
                    s.issued = self.now;
                }
                Ok(Token {
                    id: token.id,
                    generation: s.generation,
                })
            });
            if let Err(Denied::FamilyRevoked) = result {
                s.ended = Some(Denied::FamilyRevoked);
            }
            self.log.push((
                self.now,
                p,
                s.account,
                result.unwrap_or(token),
                result.map_or_else(WebEvent::Refused, |_| WebEvent::Renewal),
            ));
            result
        }

        fn save(&mut self, profile: Profile, token: Token, key: &DeviceKey, text: String) {
            let account = self.authorize(profile, token, key).unwrap();
            self.saved.insert((account, profile.2), text.clone());
            self.log
                .push((self.now, profile.0, account, token, WebEvent::Saved(text)));
        }

        fn logout(&mut self, profile: Profile, token: Token, key: &DeviceKey) {
            let account = self.authorize(profile, token, key).unwrap();
            self.sessions[token.id].ended = Some(Denied::SignedOut);
            self.log
                .push((self.now, profile.0, account, token, WebEvent::Logout));
        }
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    struct Page {
        applied: Stamp,
        token: Option<Token>,
        draft_cookie: Option<String>,
        storage: BTreeMap<String, String>,
    }

    impl Default for Page {
        fn default() -> Self {
            Self {
                applied: Stamp::root(),
                token: None,
                draft_cookie: None,
                storage: BTreeMap::new(),
            }
        }
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Restore {
        Complete,
        Protected,
        Rejected,
    }

    impl Page {
        fn apply(
            &mut self,
            profile: Profile,
            view: &SiteBundleView,
            protected_by_device: bool,
            reject_storage: bool,
        ) -> Restore {
            let (p, vault, site) = profile;
            let storage = view
                .origins
                .iter()
                .find(|o| o.origin == origin_of(site))
                .map(|o| {
                    serde_json::from_value::<BTreeMap<String, String>>(o.local_storage.clone())
                        .unwrap()
                })
                .unwrap_or_default();
            if view.vault_id != vault
                || view.site_key != site
                || protected_by_device
                || storage.get("account") != Some(&group_of(p, vault).to_string())
            {
                return Restore::Protected;
            }
            let incoming: Option<Token> = view
                .cookies
                .iter()
                .find(|c| c.name == "sid" && c.partition_key.is_none())
                .map(|c| serde_json::from_str(&c.value).unwrap());
            let mut staged = self.clone();
            // Unprotected sites apply the bundle's cookies just like the real extension and native browser.
            staged.token = incoming;
            staged.draft_cookie = view
                .cookies
                .iter()
                .find(|c| c.name == "revision")
                .map(|c| c.value.clone());
            if reject_storage {
                return Restore::Rejected;
            }
            staged.storage = storage;
            staged.applied = Stamp {
                epoch: view.epoch,
                node_id: view.node_id.clone(),
            };
            *self = staged;
            Restore::Complete
        }
    }

    struct Lab {
        sim: SimCluster,
        _profile_dirs: Vec<tempfile::TempDir>,
        browsers: Vec<BrowserManager>,
        web: WebsiteActor,
        keys: [DeviceKey; 3],
        pages: BTreeMap<Profile, Page>,
        // Independent oracle for device-bound logins protected by BrowserManager's local-sites store.
        protected: BTreeMap<Profile, usize>,
        // Every draft seen on each peer must remain in its head or an intact conflict.
        seen: BTreeMap<(usize, &'static str), BTreeSet<String>>,
        deleted: BTreeSet<(usize, &'static str)>,
        signed_out: BTreeSet<usize>,
        stale_items: Option<(BookmarkItem, HistoryItem)>,
        stale_ops: Vec<SyncOp>,
        next_edit: usize,
        active_tab: Option<usize>,
        hits: Vec<&'static str>,
    }

    impl Lab {
        async fn new(seed: u64) -> Self {
            let sim = SimCluster::started(config(seed)).await;
            let mut profile_dirs = Vec::with_capacity(NODES.len());
            let mut browsers = Vec::with_capacity(NODES.len());
            for p in 0..NODES.len() {
                let dir = tempfile::tempdir().unwrap();
                let mgr = BrowserManager::new(dir.path(), sim.store(p), false);
                profile_dirs.push(dir);
                browsers.push(mgr);
            }
            Self {
                sim,
                _profile_dirs: profile_dirs,
                browsers,
                web: WebsiteActor::new(),
                keys: std::array::from_fn(DeviceKey),
                pages: BTreeMap::new(),
                protected: BTreeMap::new(),
                seen: BTreeMap::new(),
                deleted: BTreeSet::new(),
                signed_out: BTreeSet::new(),
                stale_items: None,
                stale_ops: vec![],
                next_edit: 0,
                active_tab: None,
                hits: vec![],
            }
        }

        fn login(&mut self, profile: Profile) -> Token {
            let (p, vault, site) = profile;
            let token = self.web.login(profile, &self.keys[p]);
            let page = self.pages.entry(profile).or_default();
            page.token = Some(token);
            page.storage
                .insert("account".into(), group_of(p, vault).to_string());
            if site == BOUND {
                self.browsers[p]
                    .vault(vault)
                    .protect_site(
                        site,
                        "dbsc",
                        "registrationObserved",
                        Some(format!("sid-{}", token.id)),
                    )
                    .expect("persist device-local DBSC protection");
                self.protected.insert(profile, token.id);
            }
            token
        }

        fn token(&self, profile: Profile) -> Token {
            self.pages[&profile].token.expect("unexpected sign-out")
        }

        // The browser writes its own applied base, never a newer head it has not restored.
        async fn publish(&mut self, profile: Profile) -> Stamp {
            let (p, vault, site) = profile;
            assert!(!self.browsers[p].vault(vault).is_site_protected(site));
            let page = &self.pages[&profile];
            let mut content = SiteContent {
                local_storage: page.storage.clone(),
                ..Default::default()
            };
            if let Some(t) = page.token {
                content
                    .cookies
                    .insert("sid".into(), serde_json::to_string(&t).unwrap());
                content.session_cookies.insert("sid".into());
            }
            if let Some(revision) = &page.draft_cookie {
                content.cookies.insert("revision".into(), revision.clone());
            }
            if site == APP {
                for host in ["https://portal.test", "https://embed.test"] {
                    content
                        .embedded
                        .insert(host.into(), format!("{}:{host}", group_of(p, vault)));
                }
            }
            let base = page.applied.clone();
            let edit = self
                .sim
                .push_version(p, vault, site, base.clone(), content)
                .await;
            match edit {
                Edited::Version { stamp, applied } => {
                    if applied {
                        self.pages.get_mut(&profile).unwrap().applied = stamp.clone();
                    }
                    stamp
                }
                Edited::Unchanged => base,
                other => panic!("browser publication failed: {other:?}"),
            }
        }

        async fn renew(&mut self, profile: Profile) -> Result<Token, Denied> {
            let t = self
                .web
                .renew(profile, self.token(profile), &self.keys[profile.0])?;
            self.pages.get_mut(&profile).unwrap().token = Some(t);
            if profile.2 != BOUND {
                self.publish(profile).await;
            }
            Ok(t)
        }

        async fn draft(&mut self, p: usize, vault: &'static str) -> Stamp {
            let profile = (p, vault, APP);
            self.sim.set_foreground(p, Some(foreground(vault, APP)));
            self.next_edit += 1;
            let label = format!("draft-{}-{p}-{}", group_of(p, vault), self.next_edit);
            self.web.save(
                profile,
                self.token(profile),
                &self.keys[p],
                format!("server-{}", self.next_edit),
            );
            let page = self.pages.get_mut(&profile).unwrap();
            page.draft_cookie = Some(label.clone());
            page.storage.insert("draft".into(), label.clone());
            page.storage.insert(label.clone(), label.clone());
            self.seen.entry((p, vault)).or_default().insert(label);
            self.publish(profile).await
        }

        async fn view(&self, (p, vault, site): Profile) -> SiteBundleView {
            self.sim
                .store(p)
                .bundle_view(vault.into(), site.into())
                .await
                .unwrap()
                .unwrap()
        }

        fn restore(&mut self, profile: Profile, view: SiteBundleView, reject: bool) {
            let (p, vault, site) = profile;
            let is_protected = self.browsers[p].vault(vault).is_site_protected(site);
            let page = self.pages.entry(profile).or_default();
            let before = page.clone();
            let result = page.apply(profile, &view, is_protected, reject);
            if is_protected || reject {
                assert_eq!(
                    result,
                    if is_protected {
                        Restore::Protected
                    } else {
                        Restore::Rejected
                    }
                );
                assert_eq!(
                    page, &before,
                    "partial apply exposed cookies, data or a new version"
                );
                if reject {
                    self.hits.push("browser write rejected");
                }
            } else {
                assert_eq!(result, Restore::Complete);
                assert_eq!(
                    page.applied,
                    Stamp {
                        epoch: view.epoch,
                        node_id: view.node_id
                    }
                );
                assert_eq!(json!(page.storage), view.origins[0].local_storage);
            }
        }

        async fn seed(&mut self, already_signed_in: usize, rotation: bool) {
            // One fresh destination and one with a real, separate login in the same run.
            for p in [MAC, already_signed_in] {
                for site in [APP, BOUND] {
                    self.login((p, WORK, site));
                }
            }
            for (p, vault) in [(MAC, PERSONAL), (MINI, PERSONAL), (MAC, WORK)] {
                if vault == PERSONAL {
                    self.login((p, vault, APP));
                }
                self.draft(p, vault).await;
            }
            let sites: &[_] = if rotation {
                &[LOGIN, STRICT, GRACE]
            } else {
                &[LOGIN]
            };
            for &site in sites {
                self.login((MAC, WORK, site));
                self.publish((MAC, WORK, site)).await;
            }
            self.sim.bookmark(MAC, WORK, BOOKMARK, Some("work")).await;
            let store = self.sim.store(MAC);
            store
                .apply_history_delta(
                    WORK.into(),
                    DEVICE.into(),
                    vec![HistoryItem {
                        url: VISIT.into(),
                        title: "work".into(),
                        visit_count: 1,
                        ..Default::default()
                    }],
                    vec![],
                )
                .await
                .unwrap();
            self.sim.settle(MAC).await;
            let mut items = Vec::new();
            for kind in [ItemKind::Bookmarks, ItemKind::History] {
                let page = store
                    .items_since(WORK.into(), kind, 0, None, 10)
                    .await
                    .unwrap();
                items.push(page.items.into_iter().next().unwrap());
            }
            self.stale_items = Some((
                serde_json::from_value(items.remove(0)).unwrap(),
                serde_json::from_value(items.remove(0)).unwrap(),
            ));
            self.stale_ops = store
                .ops_since(vec![WORK.into()], Cursors::new(), 20)
                .await
                .unwrap()
                .into_iter()
                .filter(|op| matches!(op.item_key.as_str(), LOGIN | BOOKMARK | VISIT))
                .collect();
            assert_eq!(self.stale_ops.len(), 3);
            assert!(self.sim.run_until_idle(60_000).await);
            self.check(None).await;
            for p in [IPHONE, MINI] {
                let independent = p == already_signed_in;
                // Ordinary unprotected sites converge to the synced session across devices.
                assert_eq!(self.token((p, WORK, APP)), self.token((MAC, WORK, APP)));
                // Device-bound sites protected via BrowserManager stay independent per device.
                assert_eq!(self.pages.contains_key(&(p, WORK, BOUND)), independent);
                if independent {
                    assert_ne!(
                        self.token((p, WORK, BOUND)).id,
                        self.token((MAC, WORK, BOUND)).id
                    );
                }
                assert_eq!(self.token((p, WORK, LOGIN)), self.token((MAC, WORK, LOGIN)));
                assert_eq!(
                    self.pages[&(p, WORK, APP)].storage,
                    self.pages[&(MAC, WORK, APP)].storage
                );
            }
        }

        async fn check_items(&mut self, p: usize) {
            if self.stale_items.is_none() {
                return;
            }
            for (kind, id, field) in [
                (ItemKind::Bookmarks, BOOKMARK, "id"),
                (ItemKind::History, VISIT, "url"),
            ] {
                let page = self
                    .sim
                    .store(p)
                    .items_since(WORK.into(), kind, 0, None, 10)
                    .await
                    .unwrap();
                let deleted = page.deletes.iter().any(|d| d.id == id);
                let live = page
                    .items
                    .iter()
                    .any(|i| i[field] == id && i["title"] == "work");
                assert_ne!(
                    live, deleted,
                    "{id} lost or both live and deleted on {}",
                    NODES[p]
                );
                if deleted {
                    self.deleted.insert((p, id));
                }
                assert_eq!(
                    self.deleted.contains(&(p, id)),
                    deleted,
                    "{id} resurrected on {}",
                    NODES[p]
                );
            }
        }

        // Run after each scheduled change, including while other peers are partitioned.
        // A disconnected copy can lag a deletion, but a peer that observed it can never regress.
        async fn check(&mut self, reject: Option<usize>) {
            assert!(self.sim.violations.is_empty(), "{:?}", self.sim.violations);
            for p in 0..NODES.len() {
                if !self.sim.online(p) {
                    continue;
                }
                self.check_items(p).await;
                for vault in VAULTS {
                    let group = group_of(p, vault);
                    let mut drafts = BTreeSet::new();
                    let mut inspect =
                        |site: &str,
                         stamp: &Stamp,
                         cookies: &[SyncedCookie],
                         origins: &[OriginState]| {
                            if site == BOUND {
                                // A legacy writer can publish an unrelated bundle, never a bound token.
                                assert!(cookies.iter().all(|c| c.name != "sid"));
                                return;
                            }
                            if site == FILES {
                                return;
                            }
                            let want = self
                                .sim
                                .truth
                                .content(group, site, stamp)
                                .expect("foreign version");
                            let mut errors = Vec::new();
                            SimCluster::compare_bundle(
                                site,
                                &want,
                                cookies,
                                origins,
                                &BTreeMap::new(),
                                &mut errors,
                            );
                            assert!(errors.is_empty(), "{errors:?}");
                            assert_eq!(origins.len(), 1);
                            assert_eq!(origins[0].origin, origin_of(site));
                            let storage = origins[0].local_storage.as_object().unwrap();
                            assert_eq!(storage["account"], group.to_string());
                            for c in cookies {
                                if c.name == "sid" {
                                    let t: Token = serde_json::from_str(&c.value).unwrap();
                                    let s = &self.web.sessions[t.id];
                                    assert_eq!((s.account, s.site), (group, site));
                                } else if c.name == "revision" {
                                    assert_eq!(storage["draft"], c.value);
                                } else {
                                    let host = c
                                        .partition_key
                                        .as_ref()
                                        .unwrap()
                                        .top_level_site
                                        .as_ref()
                                        .unwrap();
                                    assert_eq!(c.value, format!("{group}:{host}"));
                                }
                            }
                            if site == APP {
                                for (name, val) in storage {
                                    if name.starts_with("draft-") {
                                        assert!(name.starts_with(&format!("draft-{group}-")));
                                        assert_eq!(val, name);
                                        drafts.insert(name.clone());
                                    }
                                }
                            }
                        };
                    let heads = self.sim.store(p).site_heads(vault.into()).await.unwrap();
                    let mut pending = vec![];
                    for h in heads {
                        let site = [APP, STRICT, GRACE, LOGIN, BOUND, FILES]
                            .into_iter()
                            .find(|s| *s == h.site_key)
                            .unwrap();
                        let profile = (p, vault, site);
                        let stamp = Stamp {
                            epoch: h.epoch,
                            node_id: h.node_id,
                        };
                        assert_eq!(self.sim.head(p, vault, site), Some(stamp.clone()));
                        if site == FILES {
                            continue;
                        }
                        let view = self.view(profile).await;
                        inspect(site, &stamp, &view.cookies, &view.origins);
                        if site == LOGIN {
                            if !view.cookies.iter().any(|c| c.name == "sid") {
                                self.signed_out.insert(p);
                            }
                            assert_eq!(
                                self.signed_out.contains(&p),
                                view.cookies.is_empty(),
                                "logout resurrected"
                            );
                        }
                        if self
                            .pages
                            .get(&profile)
                            .is_none_or(|page| page.applied != stamp)
                        {
                            pending.push((profile, view));
                        }
                    }
                    for stash in self.sim.stashes(p, vault).await.unwrap() {
                        inspect(
                            &stash.site,
                            &stash.stamp,
                            &stash.bundle.cookies,
                            &stash.bundle.origins,
                        );
                    }
                    let seen = self.seen.entry((p, vault)).or_default();
                    assert!(
                        seen.is_subset(&drafts),
                        "lost {:?} on {p}/{vault}",
                        seen.difference(&drafts)
                    );
                    *seen = drafts;
                    for (profile, view) in pending {
                        self.restore(profile, view, reject == Some(p) && profile.2 == APP);
                    }
                }
            }
            for (&profile, page) in &self.pages {
                let (p, vault, site) = profile;
                if site == APP {
                    assert!(page.token.is_some(), "lost an imported login");
                    assert_eq!(
                        page.draft_cookie.as_ref(),
                        page.storage.get("draft"),
                        "torn restore"
                    );
                }
                if let Some(&family) = self.protected.get(&profile) {
                    let t = page.token.expect("sync logged out a protected site");
                    assert_eq!(t.id, family, "sync replaced an independent login");
                    assert_eq!(
                        self.web.authorize(profile, t, &self.keys[p]),
                        Ok(group_of(p, vault))
                    );
                }
                if let Some(t) = page.token {
                    let s = &self.web.sessions[t.id];
                    assert_eq!((s.site, s.account), (site, group_of(p, vault)));
                    if site == APP {
                        assert_eq!(self.web.authorize(profile, t, &self.keys[p]), Ok(s.account));
                    } else if site == LOGIN && !self.signed_out.is_empty() {
                        assert_eq!(
                            self.web.authorize(profile, t, &self.keys[p]),
                            Err(Denied::SignedOut)
                        );
                    }
                }
                if site == LOGIN && self.signed_out.contains(&p) {
                    assert!(page.token.is_none(), "browser restored an ended session");
                }
            }
        }

        async fn restart(&mut self, p: usize) {
            let profile = (p, WORK, LOGIN);
            let before = self.view(profile).await;
            let log_len = self.web.log.len();
            self.pages.get_mut(&profile).unwrap().token = None;
            self.sim.kill(p, false, KillPoint::ForegroundWindowExpiry);
            self.sim.restart(p).await;
            // No session restoration. The browser reports a missing session cookie with
            // its last known scope, as distinct from an explicit removal by the website.
            let mut bundle = ClientBundle {
                preserve_origins: true,
                ..Default::default()
            };
            for c in &before.cookies {
                assert!(c.session);
                let scope = format!(
                    "{}\n{}\n{}\n\n{}",
                    c.domain_bare(),
                    c.path,
                    c.name,
                    c.host_only
                );
                bundle
                    .preserve_session_cookies
                    .push(hex::encode(Sha256::digest(
                        serde_json::to_vec(&scope).unwrap(),
                    )));
            }
            let stamp = Stamp {
                epoch: before.epoch,
                node_id: before.node_id,
            };
            let seq = self.sim.own_seq(p, WORK).await;
            let outcome = self
                .sim
                .store(p)
                .push_client_bundle(
                    WORK.into(),
                    LOGIN.into(),
                    stamp.clone(),
                    bundle,
                    DEVICE.into(),
                    Source::Local,
                )
                .await
                .unwrap();
            assert_eq!(
                Stamp {
                    epoch: outcome.epoch,
                    node_id: outcome.node_id
                },
                stamp
            );
            assert_eq!(
                self.sim.own_seq(p, WORK).await,
                seq,
                "restart authored a logout"
            );
            let view = self.view(profile).await;
            assert_eq!(view.cookies, before.cookies);
            self.restore(profile, view, false);
            assert_eq!(
                self.pages[&profile].token.is_some(),
                !before.cookies.is_empty()
            );
            assert_eq!(self.web.log.len(), log_len);
            self.hits.push("restart without session restoration");
        }

        async fn delete_and_logout(&mut self, p: usize) {
            let profile = (p, WORK, LOGIN);
            let t = self.token(profile);
            self.web.logout(profile, t, &self.keys[p]);
            self.pages.get_mut(&profile).unwrap().token = None;
            self.publish(profile).await;
            self.signed_out.insert(p);
            self.sim.bookmark(p, WORK, BOOKMARK, None).await;
            let receipt = self
                .sim
                .store(p)
                .apply_history_delta(WORK.into(), DEVICE.into(), vec![], vec![VISIT.into()])
                .await
                .unwrap();
            assert_eq!(receipt.deleted, 1);
            self.sim.settle(p).await;
            self.deleted.extend([(p, BOOKMARK), (p, VISIT)]);
            self.hits.push("offline deletions and logout");
        }

        async fn recover(&mut self) {
            for (a, b) in PAIRS {
                self.sim.set_link(a, b, LinkModel::lan());
            }
            self.sim.converge().await;
            self.check(None).await;
            if !self.signed_out.is_empty() {
                assert_eq!(self.signed_out.len(), NODES.len());
                assert_eq!(self.deleted.len(), 2 * NODES.len());
                let (b, h) = self.stale_items.clone().unwrap();
                for p in 0..NODES.len() {
                    let store = self.sim.store(p);
                    assert_eq!(
                        store
                            .apply_bookmarks_delta(
                                WORK.into(),
                                DEVICE.into(),
                                vec![b.clone()],
                                vec![]
                            )
                            .await
                            .unwrap()
                            .upserted,
                        0
                    );
                    assert_eq!(
                        store
                            .apply_history_delta(
                                WORK.into(),
                                DEVICE.into(),
                                vec![h.clone()],
                                vec![]
                            )
                            .await
                            .unwrap()
                            .upserted,
                        0
                    );
                    let from = NODES[(p + 1) % NODES.len()];
                    for op in self
                        .stale_ops
                        .iter()
                        .rev()
                        .filter(|op| op.origin_node != NODES[p])
                    {
                        assert!(matches!(
                            store.apply_peer_op(from, op.clone()).await.unwrap(),
                            ApplyResult::Duplicate
                        ));
                        self.hits.push("stale op replayed");
                    }
                }
                for p in 0..NODES.len() {
                    self.check_items(p).await;
                    assert!(self.view((p, WORK, LOGIN)).await.cookies.is_empty());
                }
            }
            for (&(p, vault, site), page) in &self.pages {
                if site == BOUND {
                    continue;
                }
                assert_eq!(
                    Some(page.applied.clone()),
                    self.sim.head(p, vault, site),
                    "unapplied browser version"
                );
                let want = self
                    .sim
                    .truth
                    .content(group_of(p, vault), site, &page.applied)
                    .unwrap();
                assert_eq!(page.storage, want.local_storage);
                if site != APP {
                    assert_eq!(
                        page.token,
                        want.cookies
                            .get("sid")
                            .map(|s| serde_json::from_str(s).unwrap())
                    );
                }
            }
            for p in 0..NODES.len() {
                if let Some(owner) = self.active_tab {
                    let store = self.sim.store(p);
                    let tabs = store
                        .synced_tabs(WORK.into(), None, Default::default())
                        .await
                        .unwrap();
                    assert!(
                        tabs.iter()
                            .any(|t| t["url"] == VISIT && t["device"] == NODES[owner])
                    );
                    for kind in [ItemKind::Bookmarks, ItemKind::History] {
                        let items = store.list_items(WORK.into(), kind, None, 10).await.unwrap();
                        assert!(items.iter().any(|i| i["title"] == "active"));
                    }
                }
                assert_eq!(self.seen[&(p, WORK)], self.seen[&(MAC, WORK)]);
            }
            assert_eq!(self.seen[&(IPHONE, PERSONAL)], self.seen[&(MAC, PERSONAL)]);
        }

        async fn handoff(&mut self, cut: Cut, from: usize, to: usize) {
            let third = 3 - from - to;
            self.sim
                .kill(third, false, KillPoint::ForegroundWindowExpiry);
            let link = LinkModel::wifi().with_bandwidth(2_000_000);
            self.sim.set_link(from, to, link);
            let file = random_file(self.sim.cfg.seed, 12 * BLOCK_SIZE);
            let stamp = self
                .sim
                .edit(from, WORK, FILES, |c| {
                    c.files.insert("work.db".into(), file.clone());
                    c.indexed_db
                        .push(json!({"name":"inbox","payload":"x".repeat(32 * 1024)}));
                })
                .await
                .stamp();
            let seq = self.sim.own_seq(from, WORK).await;
            let acked = |s: &SimCluster| {
                s.link_stats[&(from, to)]
                    .applied_ack
                    .get(WORK)
                    .copied()
                    .unwrap_or(0)
                    >= seq
            };
            let committed = matches!(cut, Cut::BeforeAck | Cut::AfterAck);
            match cut {
                Cut::BeforeTransfer => self.hits.push("sleep before transfer"),
                Cut::MidTransfer | Cut::BeforeAck => {
                    let point = if committed {
                        KillPoint::PostCommitPreAck
                    } else {
                        KillPoint::MidBlockWindow
                    };
                    self.sim.arm_kill(to, point, 0, 60_000, false);
                    assert!(self.sim.run_until(30_000, |s| !s.online(to)).await);
                    assert_eq!(self.sim.kill_log.last().unwrap().2, point);
                    self.hits.push(if committed {
                        "sleep before ack"
                    } else {
                        "sleep mid-transfer"
                    });
                }
                Cut::AfterAck => {
                    assert!(self.sim.run_until(30_000, acked).await, "no committed ack");
                    self.hits.push("sleep after ack");
                }
                Cut::Revoke | Cut::Pressure => {
                    let pages = self.sim.peers[to].stats.pages_stored;
                    assert!(
                        self.sim
                            .run_until(30_000, |s| s.peers[to].stats.pages_stored > pages)
                            .await
                    );
                    assert!(self.sim.head(to, WORK, FILES).is_none());
                    assert!(!acked(&self.sim), "advertised an incomplete job as applied");
                    if cut == Cut::Revoke {
                        let revoked = self.sim.peers[to].stats.jobs_revoked;
                        self.sim.set_grant(to, from, WORK, false).await;
                        assert_eq!(self.sim.peers[to].stats.jobs_revoked, revoked + 1);
                        let op = self
                            .sim
                            .store(from)
                            .op_at(WORK.into(), NODES[from].into(), seq)
                            .await
                            .unwrap()
                            .unwrap();
                        let err = self
                            .sim
                            .store(to)
                            .apply_peer_op(NODES[from], op)
                            .await
                            .unwrap_err();
                        assert!(err.to_string().contains("no longer shared"));
                        let stored = self.sim.peers[to].stats.pages_stored;
                        self.sim.run_for(2_000).await;
                        assert_eq!(self.sim.peers[to].stats.pages_stored, stored);
                        assert!(self.sim.head(to, WORK, FILES).is_none());
                        self.hits.push("revoked in flight");
                        self.sim.set_grant(to, from, WORK, true).await;
                    } else {
                        self.active_tab = Some(from);
                        self.sim.fail_writes(to, 2, ENOSPC);
                        let start = self.sim.now_ms;
                        let draft = self.draft(from, WORK).await;
                        let store = self.sim.store(from);
                        store
                            .write_client_tabs(
                                WORK.into(),
                                NODES[from].into(),
                                vec![json!({"url":VISIT,"title":"active"})],
                            )
                            .await
                            .unwrap();
                        self.sim
                            .bookmark(from, WORK, "active", Some("active"))
                            .await;
                        store
                            .apply_history_delta(
                                WORK.into(),
                                DEVICE.into(),
                                vec![HistoryItem {
                                    url: "https://app.drafts.test/live".into(),
                                    title: "active".into(),
                                    ..Default::default()
                                }],
                                vec![],
                            )
                            .await
                            .unwrap();
                        self.sim.settle(from).await;
                        assert!(self.sim.run_until_head(to, WORK, APP, &draft, 2_000).await);
                        self.check(Some(to)).await;
                        assert_ne!(self.pages[&(to, WORK, APP)].applied, draft);
                        self.check(None).await;
                        assert_eq!(self.pages[&(to, WORK, APP)].applied, draft);
                        assert!(
                            self.sim.now_ms - start < 2_000
                                && self.sim.head(to, WORK, FILES).is_none()
                        );
                        assert!(
                            self.sim
                                .run_until(5_000, |s| s.write_faults_hit(to) == 2)
                                .await
                        );
                        self.hits.push("disk pressure during foreground edit");
                    }
                    self.sim.restart(third).await;
                    return;
                }
            }
            assert_eq!(acked(&self.sim), cut == Cut::AfterAck);
            self.sim
                .kill(from, false, KillPoint::ForegroundWindowExpiry);
            self.sim.kill(to, false, KillPoint::ForegroundWindowExpiry);
            self.web.advance(DAY);
            // Wake the destination alone and inspect durable storage before any retry.
            self.sim.restart(to).await;
            let applied = self
                .sim
                .store(to)
                .applied_cursors(vec![WORK.into()])
                .await
                .unwrap();
            assert_eq!(
                applied[WORK].get(NODES[from]).copied().unwrap_or(0) >= seq,
                committed
            );
            assert_eq!(
                self.sim.head(to, WORK, FILES),
                committed.then_some(stamp.clone())
            );
            if committed {
                assert_eq!(
                    self.sim
                        .file_bytes(to, WORK, FILES, "work.db")
                        .await
                        .unwrap(),
                    file.materialize()
                );
            }
            let reverse = self.draft(to, WORK).await;
            self.check(None).await;
            self.sim.restart(from).await;
            assert!(
                self.sim
                    .run_until_head(from, WORK, APP, &reverse, 20_000)
                    .await
            );
            assert!(
                self.sim
                    .run_until_head(to, WORK, FILES, &stamp, 20_000)
                    .await
            );
            self.sim.restart(third).await;
            assert!(self.sim.run_until_idle(120_000).await);
            assert_eq!(self.sim.head(third, WORK, FILES), Some(stamp));
            assert_eq!(
                self.sim
                    .count(
                        to,
                        "SELECT COUNT(*) FROM site_conflicts WHERE site_key='files.test'"
                    )
                    .await,
                0
            );
        }

        async fn race(&mut self, a: usize, b: usize, delay: u64) {
            for (x, y) in PAIRS {
                self.sim.partition(x, y);
            }
            let first = (a, WORK, STRICT);
            let second = (b, WORK, STRICT);
            assert_eq!(self.token(first), self.token(second));
            self.sim.set_foreground(a, Some(foreground(WORK, STRICT)));
            self.renew(first).await.unwrap();
            self.web.advance(delay);
            assert_eq!(self.renew(second).await, Err(Denied::FamilyRevoked));
            assert_eq!(self.renew(first).await, Err(Denied::FamilyRevoked));
            self.hits.push("strict replay revoked family");

            let winner = self.renew((a, WORK, GRACE)).await.unwrap();
            self.web.advance(delay);
            let retry = self.renew((b, WORK, GRACE)).await;
            if delay <= 3 {
                assert_eq!(retry, Ok(winner));
                self.hits.push("grace retry accepted");
            } else {
                assert_eq!(retry, Err(Denied::Stale));
                self.hits.push("grace retry stale");
            }
            self.renew((a, WORK, GRACE)).await.unwrap();
            let t = self.token((b, WORK, APP));
            self.renew((a, WORK, APP)).await.unwrap();
            assert_eq!(self.token((b, WORK, APP)), t);
            self.renew((b, WORK, APP)).await.unwrap();
        }
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Arbitrary)]
    enum Cut {
        BeforeTransfer,
        MidTransfer,
        BeforeAck,
        AfterAck,
        Revoke,
        Pressure,
    }

    #[test]
    fn jun_strict_rotation_race_vs_independent_sessions() {
        run_sim(async {
            for ticks in [3, 4] {
                let mut lab = Lab::new(ticks).await;
                lab.seed(IPHONE, true).await;
                lab.race(MAC, IPHONE, ticks).await;
                lab.check(None).await;
                let first = (MAC, WORK, STRICT);
                let second = (IPHONE, WORK, STRICT);
                lab.recover().await;
                let replaced = lab.login(first);
                lab.publish(first).await;
                lab.recover().await;
                lab.login(second);
                assert_eq!(
                    lab.web.renew(first, replaced, &lab.keys[MAC]),
                    Err(Denied::ReplacedByLogin)
                );
                lab.publish(second).await;
                lab.recover().await;
                lab.renew((IPHONE, WORK, APP)).await.unwrap();
                lab.renew((MAC, WORK, APP)).await.unwrap();
                lab.recover().await;
            }
        });
    }

    #[test]
    fn sudden_lid_close_and_reverse_wake_catch_up() {
        run_sim(async {
            for cut in [
                Cut::BeforeTransfer,
                Cut::MidTransfer,
                Cut::BeforeAck,
                Cut::AfterAck,
                Cut::Revoke,
                Cut::Pressure,
            ] {
                let mut lab = Lab::new(101).await;
                lab.seed(IPHONE, false).await;
                lab.handoff(cut, MAC, IPHONE).await;
                lab.recover().await;
            }
        });
    }

    #[test]
    fn one_zero_one_sleep_dbsc_vs_ordinary_sessions() {
        run_sim(async {
            let mut lab = Lab::new(102).await;
            lab.seed(MINI, false).await;
            let original = (MAC, WORK, BOUND);
            let other = (IPHONE, WORK, BOUND);
            let independent = (MINI, WORK, BOUND);
            let copied = lab.token(original);
            assert_eq!(
                lab.web.authorize(other, copied, &lab.keys[IPHONE]),
                Ok(GROUP_WORK)
            );
            let logins = lab.web.sessions.len();
            lab.sim.kill(MINI, false, KillPoint::ForegroundWindowExpiry);
            lab.sim
                .kill(IPHONE, false, KillPoint::ForegroundWindowExpiry);
            lab.draft(MAC, WORK).await;
            lab.sim.kill(MAC, false, KillPoint::ForegroundWindowExpiry);
            assert!((0..3).all(|p| !lab.sim.online(p)));
            lab.web.advance(TTL);
            lab.sim.restart(IPHONE).await;
            assert!(lab.sim.head(IPHONE, WORK, BOUND).is_none());
            assert_eq!(
                lab.web.authorize(other, copied, &lab.keys[IPHONE]),
                Err(Denied::ProofRequired)
            );
            assert_eq!(
                lab.web.renew(other, copied, &lab.keys[IPHONE]),
                Err(Denied::ProofRequired)
            );
            lab.renew((IPHONE, WORK, LOGIN)).await.unwrap();
            lab.sim
                .edit(IPHONE, WORK, BOUND, |c| {
                    c.cookies.insert("foreign".into(), "unbound".into());
                    c.local_storage
                        .insert("account".into(), GROUP_WORK.to_string());
                    c.local_storage
                        .insert("draft".into(), "do not import".into());
                })
                .await
                .stamp();
            lab.sim
                .kill(IPHONE, false, KillPoint::ForegroundWindowExpiry);
            lab.sim.restart(MAC).await;
            assert_eq!(lab.renew(original).await.unwrap().generation, 1);
            lab.recover().await;
            assert_eq!(lab.renew(independent).await.unwrap().generation, 1);
            assert_eq!(lab.web.sessions.len(), logins);
            assert!(!lab.pages[&original].storage.contains_key("draft"));
            assert_ne!(lab.token(original).id, lab.token(independent).id);
            assert_eq!(
                lab.web.authorize(
                    (MAC, PERSONAL, APP),
                    lab.token((MAC, WORK, APP)),
                    &lab.keys[MAC]
                ),
                Err(Denied::WrongAccount)
            );
        });
    }

    #[test]
    fn account_boundaries_and_partial_browser_restore() {
        run_sim(async {
            let mut lab = Lab::new(104).await;
            lab.seed(IPHONE, false).await;
            let profile = (IPHONE, WORK, APP);
            let before = lab.view(profile).await;
            let draft = lab.draft(MAC, WORK).await;
            assert!(
                lab.sim
                    .run_until_head(IPHONE, WORK, APP, &draft, 2_000)
                    .await
            );
            let incoming = lab.view(profile).await;
            assert_ne!(before.cookies, incoming.cookies);
            lab.check(Some(IPHONE)).await;
            assert_eq!(
                lab.pages[&profile].draft_cookie.as_ref().unwrap(),
                &before.origins[0].local_storage["draft"]
            );

            // An unsupported client can only report cookies. A stale comparison or a
            // sign-in cookie for a different registrable site must fail atomically.
            let store = lab.sim.store(IPHONE);
            let stale = store
                .apply_cookie_delta(
                    WORK.into(),
                    DEVICE.into(),
                    before.cookies.clone(),
                    vec![],
                    before.cookies,
                    Source::Local,
                )
                .await
                .unwrap_err();
            assert!(stale.to_string().contains("Cookies changed"));
            let mut mixed = incoming.cookies.clone();
            mixed.extend(lab.view((IPHONE, WORK, LOGIN)).await.cookies);
            let invalid = ClientBundle {
                preserve_origins: true,
                cookies: mixed,
                ..Default::default()
            };
            let err = store
                .push_client_bundle(
                    WORK.into(),
                    APP.into(),
                    draft.clone(),
                    invalid,
                    DEVICE.into(),
                    Source::Local,
                )
                .await
                .unwrap_err();
            assert!(err.to_string().contains("not part of site"));
            let limited = ClientBundle {
                preserve_origins: true,
                cookies: incoming.cookies.clone(),
                ..Default::default()
            };
            let receipt = store
                .push_client_bundle(
                    WORK.into(),
                    APP.into(),
                    draft.clone(),
                    limited,
                    DEVICE.into(),
                    Source::Local,
                )
                .await
                .unwrap();
            assert_eq!(
                Stamp {
                    epoch: receipt.epoch,
                    node_id: receipt.node_id
                },
                draft
            );
            assert_eq!(lab.view(profile).await.origins, incoming.origins);
            lab.step(
                &BrowserStep {
                    action: BrowserAction::SwitchAccount,
                    peer: IPHONE as u8,
                    work: false,
                    website_ticks: 1,
                    peer_ms: 0,
                },
                IPHONE,
            )
            .await;
            assert_eq!(lab.pages[&profile].applied, draft);
            lab.recover().await;
        });
    }

    #[test]
    fn browser_restart_vs_deliberate_sign_out() {
        run_sim(async {
            for first in [MAC, IPHONE] {
                let mut lab = Lab::new(103).await;
                lab.seed(IPHONE, false).await;
                for (a, b) in PAIRS {
                    lab.sim.partition(a, b);
                }
                lab.restart(first).await;
                lab.check(None).await;
                let stale = lab.token((MINI, WORK, LOGIN));
                lab.web.advance(14 * DAY);
                lab.delete_and_logout(first).await;
                lab.check(None).await;
                lab.restart(MINI).await;
                assert_eq!(
                    lab.web.renew((MINI, WORK, LOGIN), stale, &lab.keys[MINI]),
                    Err(Denied::SignedOut)
                );
                lab.sim.heal(first, MINI);
                lab.sim.run_for(5_000).await;
                lab.check(None).await;
                lab.recover().await;
                lab.restart(first).await;
                lab.check(None).await;
                assert_eq!(
                    lab.web
                        .log
                        .iter()
                        .filter(|e| e.4 == WebEvent::Logout)
                        .count(),
                    1
                );
            }
        });
    }

    #[derive(Clone, Debug, Arbitrary)]
    enum Fault {
        #[arbitrary(weight = 3)]
        Handoff(Cut),
        #[arbitrary(weight = 2)]
        Rotation,
        #[arbitrary(weight = 3)]
        Offline,
    }

    #[derive(Clone, Debug, Arbitrary)]
    enum BrowserAction {
        #[arbitrary(weight = 3)]
        Draft,
        #[arbitrary(weight = 2)]
        Renew,
        BoundRenewal,
        Restart,
        Sleep,
        DelayPeers,
        Reconnect,
        DropConnection,
        RejectWrite,
        Delete,
        SwitchAccount,
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct BrowserStep {
        action: BrowserAction,
        #[arbitrary(with = gens::u8_range(0..=2))]
        peer: u8,
        work: bool,
        #[arbitrary(with = gens::u8_range(1..=8))]
        website_ticks: u8,
        #[arbitrary(with = gens::u16_range(0..=450))]
        peer_ms: u16,
    }

    impl Lab {
        async fn step(&mut self, step: &BrowserStep, independent: usize) {
            let p = usize::from(step.peer);
            let r = (p + 1) % 3;
            let vault = if step.work { WORK } else { PERSONAL };
            let mut reject = None;
            self.sim.note(format!("{step:?}"));
            self.web.advance(u64::from(step.website_ticks));
            if !self.sim.online(p) {
                self.sim.restart(p).await;
                self.check(None).await;
            }
            match step.action {
                BrowserAction::Draft => {
                    self.draft(p, vault).await;
                    self.hits.push("foreground draft");
                }
                BrowserAction::Renew => {
                    self.renew((p, vault, APP)).await.unwrap();
                    self.hits.push("background renewal");
                }
                BrowserAction::BoundRenewal => {
                    let owner = if step.work { independent } else { MAC };
                    self.sim.restart(owner).await;
                    self.web.advance(TTL);
                    let t = self.token((owner, WORK, BOUND));
                    let visitor = 3 - MAC - independent;
                    assert_eq!(
                        self.web
                            .renew((visitor, WORK, BOUND), t, &self.keys[visitor]),
                        Err(Denied::ProofRequired)
                    );
                    assert_eq!(
                        self.renew((owner, WORK, BOUND)).await.unwrap().generation,
                        t.generation + 1
                    );
                    self.hits.push("expired DBSC copy refused");
                }
                BrowserAction::Restart => self.restart(p).await,
                BrowserAction::Sleep => {
                    self.draft(p, vault).await;
                    self.sim.kill(p, false, KillPoint::ForegroundWindowExpiry);
                    self.hits.push("lid closed immediately after edit");
                }
                BrowserAction::DelayPeers => {
                    self.sim.partition(p, r);
                    self.hits.push("partition");
                }
                BrowserAction::Reconnect => {
                    self.sim.restart(r).await;
                    self.sim.heal(p, r);
                }
                BrowserAction::DropConnection => {
                    if self.sim.session_id(p, r).is_some() {
                        self.sim.close_session(p, r, "link dropped", true);
                        self.hits.push("connection dropped");
                    }
                }
                BrowserAction::RejectWrite => reject = Some(p),
                BrowserAction::Delete if self.signed_out.is_empty() => {
                    self.sim.partition(p, r);
                    self.sim.partition(p, (p + 2) % 3);
                    self.delete_and_logout(p).await;
                }
                BrowserAction::Delete => self.restart(p).await,
                BrowserAction::SwitchAccount => {
                    // A work read completes after the user switched to Personal. A client
                    // with incomplete identity information must also leave its profile alone.
                    let mut view = self.view((p, WORK, APP)).await;
                    let profile = (p, PERSONAL, APP);
                    let page = self.pages.get_mut(&profile).unwrap();
                    let before = page.clone();
                    let protected = self.browsers[p].vault(PERSONAL).is_site_protected(APP);
                    assert_eq!(
                        page.apply(profile, &view, protected, false),
                        Restore::Protected
                    );
                    view.vault_id = PERSONAL.into();
                    assert_eq!(
                        page.apply(profile, &view, protected, false),
                        Restore::Protected
                    );
                    view.origins[0]
                        .local_storage
                        .as_object_mut()
                        .unwrap()
                        .remove("account");
                    assert_eq!(
                        page.apply(profile, &view, protected, false),
                        Restore::Protected
                    );
                    assert_eq!(*page, before);
                    self.hits.push("wrong or unknown account refused");
                }
            }
            self.sim.run_for(u64::from(step.peer_ms)).await;
            self.check(reject).await;
        }
    }

    #[tear_pbt::test(runs = 30, max_shrink_trials = 300)]
    fn tear_website_rotation_and_dbsc_fault_schedules(
        cx: &mut PropCx,
        #[arbitrary(with = gens::u32_range(0..=u32::MAX))] seed: u32,
        fault: Fault,
        reverse: bool,
        #[arbitrary(with = gens::u8_range(1..=8))] delay: u8,
        #[arbitrary(with = gens::vec(gens::u8_range(0..=3), 3..=3))] links: Vec<u8>,
        #[arbitrary(with = gens::vec(BrowserStep::arbitrary(), 3..=12))] steps: Vec<BrowserStep>,
    ) {
        run_sim(async {
            let mut lab = Lab::new(seed.into()).await;
            let independent = if reverse { MINI } else { IPHONE };
            lab.seed(independent, matches!(fault, Fault::Rotation))
                .await;
            for ((a, b), profile) in PAIRS.into_iter().zip(links) {
                lab.sim.set_link(a, b, link_profile(profile));
            }
            let (a, b) = if reverse {
                (independent, MAC)
            } else {
                (MAC, independent)
            };
            match fault {
                Fault::Handoff(cut) => lab.handoff(cut, a, b).await,
                Fault::Rotation => lab.race(a, b, delay.into()).await,
                Fault::Offline => {
                    for (p, r) in PAIRS {
                        lab.sim.partition(p, r);
                    }
                    lab.draft(a, WORK).await;
                    lab.check(None).await;
                    let days = 2 * u64::from(delay);
                    lab.web.advance(days * DAY);
                    lab.sim.run_for(days * DAY * 1000).await;
                    lab.draft(b, WORK).await;
                    lab.check(None).await;
                    lab.delete_and_logout(a).await;
                    lab.restart(b).await;
                    lab.sim.heal(b, 3 - a - b);
                    lab.hits.push(if days >= 7 {
                        "week offline"
                    } else {
                        "days offline"
                    });
                }
            }
            lab.check(None).await;
            for step in &steps {
                lab.step(step, independent).await;
            }
            lab.recover().await;
            if matches!(fault, Fault::Offline) {
                for p in 0..3 {
                    assert!(
                        lab.sim
                            .stashes(p, WORK)
                            .await
                            .unwrap()
                            .iter()
                            .any(|s| s.site == APP),
                        "divergent offline drafts must survive in site_conflicts"
                    );
                }
                lab.hits.push("offline conflicts preserved");
            }
            for stats in lab.sim.link_stats.values() {
                for (count, label) in [
                    (stats.retransmits, "frame retransmitted"),
                    (stats.delayed_blocks, "block delayed for reordering"),
                    (stats.dropped_blocks, "block dropped"),
                ] {
                    for _ in 0..count {
                        cx.collect(label);
                    }
                }
            }
            for event in lab.hits {
                cx.collect(event);
            }
        });
    }
}
