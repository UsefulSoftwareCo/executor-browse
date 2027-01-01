//! Pure transfer engine for peer sync: no network, no disk, no clock.
//!
//! Every type here is a deterministic state machine. Callers pass a monotonic millisecond
//! timestamp (`now_ms`, see [`now_ms_from`]) into each event, so the same event sequence always
//! produces the same decisions. `p2p` owns the sockets and the block store and feeds events in;
//! the property tests and the fault simulation drive the same code directly.
//!
//! - Wire types and capability negotiation for `blocks2`, `refs1`, `prio1` and `lineage1`.
//! - [`compact_site_op`], [`reconstruct_site_op`] and [`ManifestAssembler`] for compact manifest
//!   references.
//! - [`Transfers`], the node-level per-Space block scheduler.
//! - [`DrrScheduler`] and its async wrapper [`Outbox`] for outbound frames.
//! - Telemetry and progress structs. None of them carries a site, origin, path or hash, except
//!   [`SiteSyncSnapshot`], which only the caller can fill.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Instant,
};

use anyhow::{Context, Result, anyhow, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Notify;

use crate::{
    blocks::{BLOCK_SIZE, FileManifest, compute_root_hash, validate_hash},
    bundles::{OpfsEntry, OpfsRef},
    sync::{OP_SITE_BUNDLE, SyncOp},
};

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

/// Most hashes in one block request (256 KiB of pages).
pub const BLOCK_REQUEST_MAX_HASHES: usize = 64;
/// Most page bytes outstanding to one peer.
pub const REQUEST_WINDOW_BYTES: usize = 1_048_576;
/// Smallest per-peer window after repeated deadline expiries on a slow link.
pub const REQUEST_WINDOW_MIN_BYTES: usize = 32 * 1024;
pub const BLOCK_REQUEST_DEADLINE_MS: u64 = 20_000;
pub const RETRY_BASE_MS: u64 = 500;
pub const RETRY_CAP_MS: u64 = 30_000;
pub const RETRY_MAX_ATTEMPTS: u32 = 6;
/// Most hashes tracked in `needed` and `inflight` per Space before later jobs park.
pub const NEEDED_MAX_PER_SPACE: usize = 65_536;
/// Most block requests a responder queues per peer before answering `Busy`.
pub const SERVE_QUEUE_MAX: usize = 16;
/// How long a Space stops requesting after a local write failure.
pub const LOCAL_STORAGE_PAUSE_MS: u64 = RETRY_CAP_MS;

pub const MANIFEST_SEGMENT_BLOCKS: usize = 512;
pub const MAX_MANIFEST_BLOCKS: usize = 1 << 22;
/// A manifest request expires this long after its last valid segment.
pub const MANIFEST_REQUEST_DEADLINE_MS: u64 = 20_000;
pub const MANIFEST_REQUEST_MAX_WANTS: usize = 32;
/// How long a manifest fetch whose every source disconnected keeps its assembled blocks, so a
/// session that comes back can resume it, before [`ManifestAssembler::on_deadline`] drops it.
pub const MANIFEST_ORPHAN_GRACE_MS: u64 = RETRY_CAP_MS;

pub const DRR_QUANTUM: usize = 65_536;
pub const META_WEIGHT: usize = 3;
pub const DATA_WEIGHT: usize = 1;
pub const FOREGROUND_FLOW_WEIGHT: usize = 4;
pub const CONTROL_BURST_BYTES: usize = 64 * 1024;
pub const CONTROL_QUEUE_MAX_BYTES: usize = 256 * 1024;
pub const META_QUEUE_MAX_BYTES: usize = 2 * 1024 * 1024;
pub const DATA_QUEUE_MAX_BYTES: usize = 1024 * 1024;

const MANIFESTS_KEY: &str = "opfsManifests";

/// Monotonic milliseconds since `start`, the clock every `now_ms` parameter expects.
pub fn now_ms_from(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Backoff before retry number `attempts` (1-based): doubling from [`RETRY_BASE_MS`], spread by
/// up to 25% with `salt`, never more than [`RETRY_CAP_MS`].
pub fn retry_delay_ms(attempts: u32, salt: u64) -> u64 {
    let shift = attempts.saturating_sub(1).min(16);
    let base = RETRY_BASE_MS.saturating_mul(1 << shift).min(RETRY_CAP_MS);
    (base + base * (salt % 64) / 256).min(RETRY_CAP_MS)
}

fn salt_of(text: &str) -> u64 {
    text.bytes()
        .take(8)
        .fold(0, |acc, b| acc.wrapping_mul(31).wrapping_add(u64::from(b)))
}

// ---------------------------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------------------------

pub const CAP_BLOCKS2: &str = "blocks2";
pub const CAP_REFS1: &str = "refs1";
pub const CAP_PRIO1: &str = "prio1";
pub const CAP_LINEAGE1: &str = "lineage1";

const ALL_CAPS: [&str; 4] = [CAP_BLOCKS2, CAP_REFS1, CAP_PRIO1, CAP_LINEAGE1];

/// What both ends of a link agreed to speak.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkCaps {
    pub blocks2: bool,
    pub refs1: bool,
    pub prio1: bool,
    pub lineage1: bool,
}

impl LinkCaps {
    /// The capabilities both sides advertised. `refs1` needs `blocks2`, because a compact op is
    /// only useful when missing manifests and pages fail explicitly.
    pub fn negotiate(local: &[String], remote: &[String]) -> Self {
        let both = |cap: &str| local.iter().any(|c| c == cap) && remote.iter().any(|c| c == cap);
        let blocks2 = both(CAP_BLOCKS2);
        Self {
            blocks2,
            refs1: blocks2 && both(CAP_REFS1),
            prio1: both(CAP_PRIO1),
            lineage1: both(CAP_LINEAGE1),
        }
    }

    /// Everything this build can speak, in advertisement order.
    pub fn all_caps() -> Vec<String> {
        ALL_CAPS.iter().map(|c| c.to_string()).collect()
    }

    /// Parses a `SQUISHY_P2P_CAPS` override: a comma or space separated list. Unknown names are
    /// dropped, `all` means everything, and an empty value advertises nothing.
    pub fn parse_override(env_val: &str) -> Vec<String> {
        let wanted: Vec<&str> = env_val
            .split(|c: char| c == ',' || c.is_whitespace())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if wanted.iter().any(|w| w.eq_ignore_ascii_case("all")) {
            return Self::all_caps();
        }
        ALL_CAPS
            .iter()
            .filter(|cap| wanted.iter().any(|w| w.eq_ignore_ascii_case(cap)))
            .map(|c| c.to_string())
            .collect()
    }

    /// The negotiated capability names.
    pub fn names(&self) -> Vec<String> {
        [
            (self.blocks2, CAP_BLOCKS2),
            (self.refs1, CAP_REFS1),
            (self.prio1, CAP_PRIO1),
            (self.lineage1, CAP_LINEAGE1),
        ]
        .into_iter()
        .filter(|(on, _)| *on)
        .map(|(_, name)| name.to_string())
        .collect()
    }
}

// ---------------------------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------------------------

/// Why a peer could not deliver a page or a manifest. Unknown names from newer peers parse as
/// [`BlockError::Unknown`] instead of killing the session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockError {
    Missing,
    Unauthorized,
    Corrupt,
    Cancelled,
    StorageError,
    Expired,
    Busy,
    Invalid,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockFailure {
    pub hash: String,
    pub error: BlockError,
}

/// Asks for a file manifest from block index `offset` onwards.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestWant {
    pub root_hash: String,
    #[serde(default)]
    pub offset: u32,
}

/// A run of a manifest's block hashes starting at block index `offset`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestSegment {
    pub root_hash: String,
    pub total_size: u64,
    pub block_size: u32,
    pub offset: u32,
    pub blocks: Vec<String>,
    pub last: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestFailure {
    pub root_hash: String,
    pub error: BlockError,
}

/// An op as it travels on a `refs1` link.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "form", rename_all = "snake_case")]
pub enum WireOp {
    /// The canonical op.
    Full { op: SyncOp },
    /// A `site_bundle` op with `/bundle/opfsManifests` replaced by `files`.
    Refs { op: SyncOp, files: Vec<OpfsRef> },
}

impl WireOp {
    pub fn op(&self) -> &SyncOp {
        match self {
            WireOp::Full { op } | WireOp::Refs { op, .. } => op,
        }
    }
}

/// An op waiting for manifests or pages, kept in its compact form.
#[derive(Clone, Debug)]
pub struct PendingOp {
    pub op: SyncOp,
    /// Files whose manifests were stripped from `op`. Empty for a canonical op.
    pub files: Vec<OpfsRef>,
}

impl PendingOp {
    pub fn job_id(&self) -> JobId {
        JobId::of(&self.op)
    }

    /// The site a `site_bundle` op belongs to.
    pub fn site_key(&self) -> Option<&str> {
        (self.op.kind == OP_SITE_BUNDLE).then_some(self.op.item_key.as_str())
    }

    /// The bundle epoch, or 0 for any other op.
    pub fn epoch(&self) -> u64 {
        self.op
            .payload
            .get("epoch")
            .and_then(Value::as_u64)
            .unwrap_or(0)
    }

    /// The canonical op, once every referenced manifest is in `manifests`.
    pub fn canonical(&self, manifests: &HashMap<String, FileManifest>) -> Result<SyncOp> {
        if self.files.is_empty() {
            return Ok(self.op.clone());
        }
        reconstruct_site_op(&self.op, &self.files, manifests)
    }
}

impl From<WireOp> for PendingOp {
    fn from(wire: WireOp) -> Self {
        match wire {
            WireOp::Full { op } => Self { op, files: vec![] },
            WireOp::Refs { op, files } => Self { op, files },
        }
    }
}

/// Checks a manifest's layout and root hash, which together fix every page of the file.
pub fn validate_manifest(manifest: &FileManifest) -> Result<()> {
    ensure!(
        manifest.block_size == BLOCK_SIZE,
        "Manifest block size must be {BLOCK_SIZE}"
    );
    ensure!(
        manifest.blocks.len() <= MAX_MANIFEST_BLOCKS,
        "Manifest has too many blocks"
    );
    ensure!(
        manifest.total_size.div_ceil(BLOCK_SIZE as u64) == manifest.blocks.len() as u64,
        "Manifest block count does not match its size"
    );
    for hash in &manifest.blocks {
        validate_hash(hash)?;
    }
    validate_hash(&manifest.root_hash)?;
    ensure!(
        compute_root_hash(&manifest.blocks, manifest.total_size) == manifest.root_hash,
        "Manifest root hash mismatch"
    );
    Ok(())
}

/// The compact form of `op` for a `refs1` link. Only a `site_bundle` op whose manifests are all
/// well formed is compacted, so the receiver can always rebuild and verify it; every other op
/// travels whole.
pub fn compact_site_op(op: &SyncOp) -> WireOp {
    match compact_parts(op) {
        Some((op, files)) => WireOp::Refs { op, files },
        None => WireOp::Full { op: op.clone() },
    }
}

/// The live sender already owns the op. Validate before stripping anything so a
/// malformed manifest still falls back to the full, unmodified payload.
pub(crate) fn into_wire_op(mut op: SyncOp) -> WireOp {
    let Some(files) = manifest_refs(&op) else {
        return WireOp::Full { op };
    };
    op.payload["bundle"]
        .as_object_mut()
        .expect("validated bundle")
        .remove(MANIFESTS_KEY);
    WireOp::Refs { op, files }
}

fn manifest_refs(op: &SyncOp) -> Option<Vec<OpfsRef>> {
    if op.kind != OP_SITE_BUNDLE {
        return None;
    }
    let root = op.payload.as_object()?;
    let bundle = root.get("bundle")?.as_object()?;
    let entries = bundle.get(MANIFESTS_KEY)?.as_array()?;
    if entries.is_empty() {
        return None;
    }
    let mut files = Vec::with_capacity(entries.len());
    for entry in entries {
        let entry = OpfsEntry::deserialize(entry).ok()?;
        validate_manifest(&entry.manifest).ok()?;
        files.push(OpfsRef {
            origin: entry.origin,
            path: entry.path,
            last_modified: entry.last_modified,
            root_hash: entry.manifest.root_hash,
            size: entry.manifest.total_size,
        });
    }
    Some(files)
}

fn compact_parts(op: &SyncOp) -> Option<(SyncOp, Vec<OpfsRef>)> {
    let files = manifest_refs(op)?;
    let root = op.payload.as_object()?;
    let bundle = root.get("bundle")?.as_object()?;
    // Copy everything except the manifests, which are most of a large op.
    let mut payload = serde_json::Map::new();
    for (key, value) in root {
        if key == "bundle" {
            let stripped = bundle
                .iter()
                .filter(|(k, _)| *k != MANIFESTS_KEY)
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            payload.insert(key.clone(), Value::Object(stripped));
        } else {
            payload.insert(key.clone(), value.clone());
        }
    }
    let compact = SyncOp {
        vault_id: op.vault_id.clone(),
        origin_node: op.origin_node.clone(),
        origin_seq: op.origin_seq,
        hlc: op.hlc,
        kind: op.kind.clone(),
        item_key: op.item_key.clone(),
        payload: Value::Object(payload),
        tombstone: op.tombstone,
    };
    Some((compact, files))
}

/// Rebuilds the canonical `site_bundle` op from its compact form. Every reference must match a
/// verified manifest's root hash and size.
pub fn reconstruct_site_op(
    op: &SyncOp,
    files: &[OpfsRef],
    manifests: &HashMap<String, FileManifest>,
) -> Result<SyncOp> {
    ensure!(
        op.kind == OP_SITE_BUNDLE,
        "Only site_bundle ops carry file references"
    );
    let mut entries = Vec::with_capacity(files.len());
    for file in files {
        let manifest = manifests
            .get(&file.root_hash)
            .ok_or_else(|| anyhow!("Missing manifest for a referenced file"))?;
        ensure!(
            manifest.root_hash == file.root_hash,
            "Manifest root hash does not match its reference"
        );
        ensure!(
            manifest.total_size == file.size,
            "Manifest size does not match its reference"
        );
        validate_manifest(manifest)?;
        entries.push(OpfsEntry {
            origin: file.origin.clone(),
            path: file.path.clone(),
            last_modified: file.last_modified,
            manifest: manifest.clone(),
        });
    }
    let mut out = op.clone();
    let bundle = out
        .payload
        .get_mut("bundle")
        .and_then(Value::as_object_mut)
        .context("site_bundle op has no bundle")?;
    ensure!(
        bundle
            .get(MANIFESTS_KEY)
            .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty)),
        "Compact site_bundle op already carries manifests"
    );
    bundle.insert(MANIFESTS_KEY.to_string(), serde_json::to_value(entries)?);
    Ok(out)
}

/// Splits `manifest` into wire segments from block index `start_offset`. A `segment_blocks` of 0
/// means [`MANIFEST_SEGMENT_BLOCKS`]. An offset past the end yields nothing; an offset at the end
/// yields one empty final segment so a resumed request still completes.
pub fn segment_manifest(
    manifest: &FileManifest,
    start_offset: u32,
    segment_blocks: usize,
) -> Vec<ManifestSegment> {
    let per_segment = if segment_blocks == 0 {
        MANIFEST_SEGMENT_BLOCKS
    } else {
        segment_blocks
    };
    let start = start_offset as usize;
    let total = manifest.blocks.len();
    if start > total {
        return vec![];
    }
    let segment = |offset: usize, blocks: &[String], last: bool| ManifestSegment {
        root_hash: manifest.root_hash.clone(),
        total_size: manifest.total_size,
        block_size: BLOCK_SIZE as u32,
        offset: offset as u32,
        blocks: blocks.to_vec(),
        last,
    };
    if start == total {
        return vec![segment(start, &[], true)];
    }
    manifest.blocks[start..]
        .chunks(per_segment)
        .enumerate()
        .map(|(i, chunk)| {
            let offset = start + i * per_segment;
            segment(offset, chunk, offset + chunk.len() == total)
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------
// Manifest assembler
// ---------------------------------------------------------------------------------------------

/// Identifies one replicated op: the unit of transfer work.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobId {
    pub vault_id: String,
    pub origin_node: String,
    pub origin_seq: i64,
}

impl JobId {
    pub fn of(op: &SyncOp) -> Self {
        Self {
            vault_id: op.vault_id.clone(),
            origin_node: op.origin_node.clone(),
            origin_seq: op.origin_seq,
        }
    }
}

/// A connected peer session: `(node_id, session_id)`.
pub type PeerKey = (String, u64);

/// One `ManifestRequest` to send.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManifestRequestPlan {
    pub request_id: u64,
    pub vault_id: String,
    pub wants: Vec<ManifestWant>,
    pub deadline_ms: u64,
}

/// What a manifest event did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ManifestOutcome {
    /// Not something this assembler asked this peer for. Nothing changed.
    Ignored,
    /// A valid segment was appended.
    Progress,
    /// The manifest is complete and verified. `waiters` can now use it.
    Complete {
        manifest: FileManifest,
        waiters: Vec<JobId>,
    },
    /// The fetch failed and will be asked for again at `retry_at_ms`, from another source when
    /// there is one.
    Retry { error: BlockError, retry_at_ms: u64 },
    /// The fetch is over: every source failed it. Send an `OpRequest` for each waiter to get
    /// its canonical op.
    Fallback {
        error: BlockError,
        waiters: Vec<JobId>,
    },
}

/// Requests cancelled by a deadline, and the jobs that now need an `OpRequest`: their fetch ran
/// out of attempts, or lost every source for [`MANIFEST_ORPHAN_GRACE_MS`]. Each job is listed
/// once.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ManifestTimeouts {
    pub cancels: Vec<(PeerKey, u64)>,
    pub fallbacks: Vec<JobId>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestCounters {
    pub requested: u64,
    pub resolved: u64,
    pub failed: u64,
    pub segments: u64,
    pub unsolicited: u64,
    pub timeouts: u64,
    pub retries: u64,
    pub protocol_violations: u64,
}

struct Fetch {
    expected_size: u64,
    expected_blocks: usize,
    blocks: Vec<String>,
    waiters: BTreeSet<JobId>,
    sources: BTreeSet<PeerKey>,
    attempts: u32,
    not_before_ms: u64,
    active: Option<(PeerKey, u64)>,
    /// The peer whose request last failed. It is not asked again while another source exists.
    last_peer: Option<PeerKey>,
    /// Set while no connected peer can serve the fetch: when [`ManifestAssembler::on_deadline`]
    /// gives up on it.
    orphaned_until_ms: Option<u64>,
}

impl Fetch {
    /// Whether `peer` just failed this fetch and another source can take the retry.
    fn avoids(&self, peer: &PeerKey) -> bool {
        self.sources.len() > 1 && self.last_peer.as_ref() == Some(peer)
    }
}

struct ManifestRequest {
    vault_id: String,
    roots: BTreeSet<String>,
    deadline_ms: u64,
}

/// Fetches each `(vault, root_hash)` manifest once, however many ops reference it, and accepts a
/// manifest only when its segments are contiguous, well formed and hash to the requested root.
#[derive(Default)]
pub struct ManifestAssembler {
    fetches: BTreeMap<(String, String), Fetch>,
    requests: BTreeMap<(PeerKey, u64), ManifestRequest>,
    next_request_id: u64,
    counters: ManifestCounters,
}

impl ManifestAssembler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers `waiter`'s need for the manifest `root_hash` of a `size` byte file that `from`
    /// referenced. Fails on a malformed reference, or on one that contradicts an earlier
    /// reference to the same root.
    pub fn want(
        &mut self,
        vault_id: &str,
        root_hash: &str,
        size: u64,
        waiter: JobId,
        from: &PeerKey,
    ) -> Result<()> {
        validate_hash(root_hash)?;
        let expected_blocks = size.div_ceil(BLOCK_SIZE as u64);
        ensure!(
            expected_blocks <= MAX_MANIFEST_BLOCKS as u64,
            "Referenced file has too many blocks"
        );
        let fetch = self
            .fetches
            .entry((vault_id.to_string(), root_hash.to_string()))
            .or_insert_with(|| Fetch {
                expected_size: size,
                expected_blocks: expected_blocks as usize,
                blocks: Vec::new(),
                waiters: BTreeSet::new(),
                sources: BTreeSet::new(),
                attempts: 0,
                not_before_ms: 0,
                active: None,
                last_peer: None,
                orphaned_until_ms: None,
            });
        // The root hash commits to the size, so one of two differing references is wrong.
        ensure!(
            fetch.expected_size == size,
            "Conflicting sizes for the same manifest"
        );
        fetch.waiters.insert(waiter);
        fetch.sources.insert(from.clone());
        fetch.orphaned_until_ms = None;
        Ok(())
    }

    /// The next manifest request for `peer`: idle fetches it can serve, for one vault, resuming
    /// each at the blocks already assembled. A fetch `peer` just failed goes to another source
    /// while one exists.
    pub fn next_request(&mut self, peer: &PeerKey, now_ms: u64) -> Option<ManifestRequestPlan> {
        let mut vault: Option<String> = None;
        let mut wants = Vec::new();
        for ((fetch_vault, root), fetch) in &self.fetches {
            if vault.as_ref().is_some_and(|v| v != fetch_vault) {
                break;
            }
            if fetch.active.is_some()
                || fetch.not_before_ms > now_ms
                || !fetch.sources.contains(peer)
                || fetch.avoids(peer)
            {
                continue;
            }
            vault = Some(fetch_vault.clone());
            wants.push(ManifestWant {
                root_hash: root.clone(),
                offset: fetch.blocks.len() as u32,
            });
            if wants.len() == MANIFEST_REQUEST_MAX_WANTS {
                break;
            }
        }
        let vault_id = vault?;
        self.next_request_id += 1;
        let request_id = self.next_request_id;
        let key = (peer.clone(), request_id);
        for want in &wants {
            if let Some(fetch) = self
                .fetches
                .get_mut(&(vault_id.clone(), want.root_hash.clone()))
            {
                fetch.active = Some(key.clone());
            }
        }
        let deadline_ms = now_ms + MANIFEST_REQUEST_DEADLINE_MS;
        self.requests.insert(
            key,
            ManifestRequest {
                vault_id: vault_id.clone(),
                roots: wants.iter().map(|w| w.root_hash.clone()).collect(),
                deadline_ms,
            },
        );
        self.counters.requested += wants.len() as u64;
        Some(ManifestRequestPlan {
            request_id,
            vault_id,
            wants,
            deadline_ms,
        })
    }

    /// Feeds one segment of a `ManifestResponse`.
    pub fn on_segment(
        &mut self,
        peer: &PeerKey,
        request_id: u64,
        vault_id: &str,
        segment: ManifestSegment,
        now_ms: u64,
    ) -> ManifestOutcome {
        let key = (vault_id.to_string(), segment.root_hash.clone());
        let request = (peer.clone(), request_id);
        let Some(fetch) = self
            .fetches
            .get_mut(&key)
            .filter(|f| f.active.as_ref() == Some(&request))
        else {
            self.counters.unsolicited += 1;
            return ManifestOutcome::Ignored;
        };
        if let Err(error) = check_segment(fetch, &segment) {
            self.counters.protocol_violations += 1;
            return self.fail(&key, error, now_ms);
        }
        fetch.blocks.extend(segment.blocks);
        self.counters.segments += 1;
        if !segment.last {
            if let Some(req) = self.requests.get_mut(&request) {
                req.deadline_ms = now_ms + MANIFEST_REQUEST_DEADLINE_MS;
            }
            return ManifestOutcome::Progress;
        }
        if fetch.blocks.len() != fetch.expected_blocks {
            self.counters.protocol_violations += 1;
            return self.fail(&key, BlockError::Invalid, now_ms);
        }
        if compute_root_hash(&fetch.blocks, fetch.expected_size) != key.1 {
            self.counters.protocol_violations += 1;
            return self.fail(&key, BlockError::Corrupt, now_ms);
        }
        let fetch = self.fetches.remove(&key).expect("fetch checked above");
        self.release(&request, &key.1);
        self.counters.resolved += 1;
        ManifestOutcome::Complete {
            manifest: FileManifest {
                total_size: fetch.expected_size,
                block_size: BLOCK_SIZE,
                blocks: fetch.blocks,
                root_hash: key.1,
            },
            waiters: fetch.waiters.into_iter().collect(),
        }
    }

    /// Feeds one entry of a `ManifestResponse`'s `failed` list.
    pub fn on_failure(
        &mut self,
        peer: &PeerKey,
        request_id: u64,
        vault_id: &str,
        failure: &ManifestFailure,
        now_ms: u64,
    ) -> ManifestOutcome {
        let key = (vault_id.to_string(), failure.root_hash.clone());
        let request = (peer.clone(), request_id);
        if self
            .fetches
            .get(&key)
            .is_none_or(|f| f.active.as_ref() != Some(&request))
        {
            self.counters.unsolicited += 1;
            return ManifestOutcome::Ignored;
        }
        self.fail(&key, failure.error, now_ms)
    }

    /// The peer finished the response. A manifest it neither completed nor failed counts as
    /// missing, and is a protocol violation.
    pub fn on_request_done(
        &mut self,
        peer: &PeerKey,
        request_id: u64,
        now_ms: u64,
    ) -> Vec<ManifestOutcome> {
        let Some(request) = self.requests.remove(&(peer.clone(), request_id)) else {
            return vec![];
        };
        if !request.roots.is_empty() {
            self.counters.protocol_violations += 1;
        }
        request
            .roots
            .into_iter()
            .map(|root| {
                self.fail(
                    &(request.vault_id.clone(), root),
                    BlockError::Missing,
                    now_ms,
                )
            })
            .collect()
    }

    /// Expires requests whose deadline passed; assembled blocks are kept for the retry. Also
    /// drops fetches that have had no source for [`MANIFEST_ORPHAN_GRACE_MS`], so the partial
    /// manifests of sessions that never return are not held for ever.
    pub fn on_deadline(&mut self, now_ms: u64) -> ManifestTimeouts {
        let expired: Vec<(PeerKey, u64)> = self
            .requests
            .iter()
            .filter(|(_, r)| r.deadline_ms <= now_ms)
            .map(|(k, _)| k.clone())
            .collect();
        let mut out = ManifestTimeouts::default();
        for key in expired {
            let Some(request) = self.requests.remove(&key) else {
                continue;
            };
            self.counters.timeouts += 1;
            for root in request.roots {
                let fetch = (request.vault_id.clone(), root);
                if let ManifestOutcome::Fallback { waiters, .. } =
                    self.fail(&fetch, BlockError::Expired, now_ms)
                {
                    out.fallbacks.extend(waiters);
                }
            }
            out.cancels.push(key);
        }
        let orphaned: Vec<(String, String)> = self
            .fetches
            .iter()
            .filter(|(_, f)| f.orphaned_until_ms.is_some_and(|at| at <= now_ms))
            .map(|(key, _)| key.clone())
            .collect();
        for key in orphaned {
            let Some(fetch) = self.fetches.remove(&key) else {
                continue;
            };
            self.counters.failed += 1;
            out.fallbacks.extend(fetch.waiters);
        }
        // A job waiting on several manifests needs one `OpRequest`.
        out.fallbacks.sort();
        out.fallbacks.dedup();
        out
    }

    /// The session ended: its requests are over and it can no longer serve anything. Fetches
    /// it was serving become idle at once, with their assembled blocks. A fetch left with no
    /// source waits [`MANIFEST_ORPHAN_GRACE_MS`] for a session to reference it again
    /// ([`Self::want`]); after that [`Self::on_deadline`] drops it and reports its waiters.
    pub fn on_peer_gone(&mut self, peer: &PeerKey, now_ms: u64) {
        self.requests.retain(|(p, _), _| p != peer);
        for fetch in self.fetches.values_mut() {
            fetch.sources.remove(peer);
            if fetch.active.as_ref().is_some_and(|(p, _)| p == peer) {
                fetch.active = None;
                fetch.not_before_ms = now_ms;
            }
            if fetch.sources.is_empty() && fetch.orphaned_until_ms.is_none() {
                fetch.orphaned_until_ms = Some(now_ms + MANIFEST_ORPHAN_GRACE_MS);
            }
        }
    }

    /// `job` no longer needs manifests. Returns the requests nothing waits for any more.
    pub fn cancel_waiter(&mut self, job: &JobId) -> Vec<(PeerKey, u64)> {
        let orphaned: Vec<(String, String)> = self
            .fetches
            .iter_mut()
            .filter(|((vault, _), _)| *vault == job.vault_id)
            .filter_map(|(key, fetch)| {
                (fetch.waiters.remove(job) && fetch.waiters.is_empty()).then(|| key.clone())
            })
            .collect();
        let mut cancels = Vec::new();
        for key in orphaned {
            let Some(fetch) = self.fetches.remove(&key) else {
                continue;
            };
            if let Some(request) = fetch.active
                && self.release(&request, &key.1)
            {
                cancels.push(request);
            }
        }
        cancels
    }

    /// Manifests still wanted for `vault_id`.
    pub fn pending(&self, vault_id: &str) -> usize {
        self.fetches
            .keys()
            .filter(|(vault, _)| vault == vault_id)
            .count()
    }

    pub fn is_idle(&self) -> bool {
        self.fetches.is_empty() && self.requests.is_empty()
    }

    /// When [`Self::on_deadline`] or [`Self::next_request`] next has something to do.
    pub fn next_deadline_ms(&self) -> Option<u64> {
        let requests = self.requests.values().map(|r| r.deadline_ms);
        let retries = self
            .fetches
            .values()
            .filter(|f| f.active.is_none() && !f.sources.is_empty())
            .map(|f| f.not_before_ms);
        let orphans = self.fetches.values().filter_map(|f| f.orphaned_until_ms);
        requests.chain(retries).chain(orphans).min()
    }

    pub fn counters(&self) -> &ManifestCounters {
        &self.counters
    }

    /// Detaches `root` from `request`. Returns whether the request is now finished.
    fn release(&mut self, request: &(PeerKey, u64), root: &str) -> bool {
        let Some(req) = self.requests.get_mut(request) else {
            return false;
        };
        req.roots.remove(root);
        if req.roots.is_empty() {
            self.requests.remove(request);
            return true;
        }
        false
    }

    /// Fails the fetch's active request. `Missing` and `Unauthorized` are about the peer that
    /// answered: it stops being a source, and the fetch ends only when no source is left. Any
    /// other error costs an attempt and a backoff, and the retry prefers another peer.
    fn fail(&mut self, key: &(String, String), error: BlockError, now_ms: u64) -> ManifestOutcome {
        let Some(fetch) = self.fetches.get_mut(key) else {
            return ManifestOutcome::Ignored;
        };
        // Blocks from a response that broke the rules cannot be trusted as a resume point.
        if matches!(error, BlockError::Invalid | BlockError::Corrupt) {
            fetch.blocks.clear();
        }
        let active = fetch.active.take();
        let peer = active.as_ref().map(|(peer, _)| peer);
        let refused = matches!(error, BlockError::Missing | BlockError::Unauthorized);
        let terminal = if refused {
            if let Some(peer) = peer {
                fetch.sources.remove(peer);
            }
            // With no request to blame, no source can be ruled out: end the fetch.
            peer.is_none() || fetch.sources.is_empty()
        } else {
            fetch.attempts += 1;
            fetch.attempts >= RETRY_MAX_ATTEMPTS
        };
        let outcome = if terminal {
            let fetch = self.fetches.remove(key).expect("fetch checked above");
            self.counters.failed += 1;
            ManifestOutcome::Fallback {
                error,
                waiters: fetch.waiters.into_iter().collect(),
            }
        } else {
            fetch.not_before_ms = if refused {
                // The sources left are not to blame: ask one of them at once.
                now_ms
            } else {
                fetch.last_peer = peer.cloned();
                now_ms + retry_delay_ms(fetch.attempts, salt_of(&key.1))
            };
            self.counters.retries += 1;
            ManifestOutcome::Retry {
                error,
                retry_at_ms: fetch.not_before_ms,
            }
        };
        if let Some(request) = active {
            self.release(&request, &key.1);
        }
        outcome
    }
}

fn check_segment(fetch: &Fetch, segment: &ManifestSegment) -> Result<(), BlockError> {
    let have = fetch.blocks.len();
    let total = have + segment.blocks.len();
    let well_formed = segment.block_size == BLOCK_SIZE as u32
        && segment.total_size == fetch.expected_size
        && segment.offset as usize == have
        && total <= fetch.expected_blocks
        && total <= MAX_MANIFEST_BLOCKS
        && segment.blocks.iter().all(|h| validate_hash(h).is_ok())
        // A segment that is not the last must bring blocks and leave some for later.
        && (segment.last || (!segment.blocks.is_empty() && total < fetch.expected_blocks));
    if well_formed {
        Ok(())
    } else {
        Err(BlockError::Invalid)
    }
}

// ---------------------------------------------------------------------------------------------
// Block transfer scheduler
// ---------------------------------------------------------------------------------------------

/// The site a client is looking at. Its pages are fetched before anything else.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundTarget {
    pub vault_id: String,
    pub site_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

/// One `BlockRequest` to send.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestPlan {
    pub request_id: u64,
    pub vault_id: String,
    pub hashes: Vec<String>,
    /// Page bytes this request may return, counted against the peer's window.
    pub max_bytes: u32,
    /// When [`Transfers::on_deadline`] gives up on the request.
    pub deadline_ms: u64,
    /// The same deadline relative to now, for the wire.
    pub timeout_ms: u32,
    /// 1 when every hash belongs to a foreground site, else 0.
    pub priority: u8,
}

/// Where a job stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    /// Waiting for room in the Space's `needed` set.
    Parked,
    /// Its missing pages are being requested.
    Fetching,
    /// Every page is stored. Apply the op, then call [`Transfers::finish_job`], or
    /// [`Transfers::on_recheck`] if the apply still reports missing pages.
    Ready,
    /// Replaced by an op the caller proved to descend from it. [`Transfers`] never reports
    /// this for a job it holds: a job removed by [`Transfers::supersede_job`] is `Unknown`
    /// afterwards. Kept for the callers that record the verdict.
    Superseded,
    Unknown,
}

/// Result of [`Transfers::add_job`].
#[derive(Debug)]
pub struct AddJob {
    pub state: JobState,
    /// Always empty. [`Transfers::add_job`] never replaces a job with another `origin_seq`:
    /// sequence order within an origin is not causal order, so only the caller can tell a
    /// replaced op from a concurrent branch. See [`Transfers::supersede_job`].
    pub superseded: Vec<(JobId, PendingOp)>,
    /// Always empty, for the same reason: adding a job ends no request.
    pub cancels: Vec<(PeerKey, u64)>,
}

/// Result of [`Transfers::on_recheck`].
#[derive(Debug, PartialEq, Eq)]
pub struct Recheck {
    pub state: JobState,
    pub cancels: Vec<(PeerKey, u64)>,
}

/// A request that has not ended, as [`Transfers::outstanding_requests`] reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutstandingRequest {
    pub peer: PeerKey,
    pub request_id: u64,
    pub vault_id: String,
    /// Hashes neither stored nor failed yet.
    pub hashes: Vec<String>,
    pub deadline_ms: u64,
}

/// A job taken out of the scheduler.
#[derive(Debug)]
pub struct RemovedJob {
    pub pending: PendingOp,
    pub cancels: Vec<(PeerKey, u64)>,
}

type Hash = Arc<str>;
type PeerIx = u32;
type JobSeq = u64;

/// Request order within a Space: foreground first, then older jobs, then file order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    background: bool,
    job: JobSeq,
    pos: u32,
}

#[derive(Clone, Debug)]
struct Need {
    rank: Rank,
    attempts: u32,
    not_before_ms: u64,
    last_error: Option<BlockError>,
    last_peer: Option<PeerIx>,
    /// Out of attempts. Waits for a new announcement or [`Transfers::on_state_change`].
    exhausted: bool,
}

impl Need {
    fn fresh() -> Self {
        Self {
            rank: Rank {
                background: true,
                job: 0,
                pos: 0,
            },
            attempts: 0,
            not_before_ms: 0,
            last_error: None,
            last_peer: None,
            exhausted: false,
        }
    }

    fn revive(&mut self, now_ms: u64) {
        self.attempts = 0;
        self.exhausted = false;
        self.not_before_ms = now_ms;
    }
}

struct Flight {
    peer: PeerIx,
    request_id: u64,
    need: Need,
}

struct Outstanding {
    /// Hashes neither stored nor failed yet.
    pending: BTreeSet<Hash>,
    bytes: usize,
    deadline_ms: u64,
    /// No hash of this request has failed.
    clean: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Parked,
    Fetching,
    Ready { since_ms: u64 },
}

struct Job {
    id: JobId,
    pending: PendingOp,
    /// Pages still missing, with their position in the op's file order.
    missing: BTreeMap<Hash, u32>,
    blocks_verified: u64,
    bytes_verified: u64,
    foreground: bool,
    /// Peers that announced this op, so can serve its pages.
    sources: BTreeSet<PeerIx>,
    phase: Phase,
}

impl Job {
    fn state(&self) -> JobState {
        match self.phase {
            Phase::Parked => JobState::Parked,
            Phase::Fetching => JobState::Fetching,
            Phase::Ready { .. } => JobState::Ready,
        }
    }

    fn bytes_needed(&self) -> u64 {
        self.bytes_verified + self.missing.len() as u64 * BLOCK_SIZE as u64
    }
}

#[derive(Default)]
struct SpaceTransfers {
    needed_cap: usize,
    jobs: BTreeMap<JobSeq, Job>,
    ids: BTreeMap<JobId, JobSeq>,
    /// Jobs not yet expanded into `needed`, oldest first.
    parked: VecDeque<JobSeq>,
    /// Wanted and not requested.
    needed: BTreeMap<Hash, Need>,
    /// Requested and not yet stored or failed.
    inflight: BTreeMap<Hash, Flight>,
    /// Fetching jobs waiting for each hash. Its keys are exactly `needed ∪ inflight`.
    waiters: BTreeMap<Hash, Vec<JobSeq>>,
    requests: BTreeMap<(PeerIx, u64), Outstanding>,
    /// Requestable hashes per peer, best first.
    ready: BTreeMap<PeerIx, BTreeSet<(Rank, Hash)>>,
    /// Hashes backing off, by the time they become requestable.
    delayed: BTreeSet<(u64, Hash)>,
    /// Hashes that ran out of attempts.
    stalled: BTreeSet<Hash>,
    blocked: Option<BlockingReason>,
    blocked_until_ms: Option<u64>,
    counters: SyncCounters,
    last_progress_ms: u64,
    last_served: u64,
}

impl SpaceTransfers {
    fn tracked(&self) -> usize {
        self.needed.len() + self.inflight.len()
    }

    fn fits(&self, hashes: usize) -> bool {
        self.tracked() == 0 || self.tracked() + hashes <= self.needed_cap
    }

    /// A page arrived or an op applied, so some source is serving the Space: a block that only
    /// said none could (`Unauthorized`, `SourceMissing`) is over. Pauses the caller or the disk
    /// imposed are not.
    fn clear_source_block(&mut self) {
        if matches!(
            self.blocked,
            Some(BlockingReason::Unauthorized | BlockingReason::SourceMissing)
        ) {
            self.blocked = None;
            self.blocked_until_ms = None;
        }
    }

    fn pauses_requests(&self) -> bool {
        matches!(
            self.blocked,
            Some(BlockingReason::LocalStorage | BlockingReason::GrantRevoked)
        )
    }

    fn sources_of(&self, hash: &str) -> BTreeSet<PeerIx> {
        self.waiters
            .get(hash)
            .into_iter()
            .flatten()
            .filter_map(|seq| self.jobs.get(seq))
            .flat_map(|job| job.sources.iter().copied())
            .collect()
    }

    fn rank_of(&self, hash: &str) -> Option<Rank> {
        self.waiters
            .get(hash)?
            .iter()
            .filter_map(|seq| {
                let job = self.jobs.get(seq)?;
                Some(Rank {
                    background: !job.foreground,
                    job: *seq,
                    pos: *job.missing.get(hash)?,
                })
            })
            .min()
    }

    /// Peers `hash` may be requested from. The peer that last failed it is skipped while
    /// another source exists.
    fn eligible(sources: &BTreeSet<PeerIx>, need: &Need) -> Vec<PeerIx> {
        let avoid = need
            .last_peer
            .filter(|p| sources.len() > 1 && sources.contains(p));
        sources
            .iter()
            .copied()
            .filter(|p| Some(*p) != avoid)
            .collect()
    }

    /// Takes a needed hash out of `ready` and `delayed`. Call before changing its need.
    fn unindex(&mut self, hash: &Hash) {
        let Some(need) = self.needed.get(hash) else {
            return;
        };
        let key = (need.rank, hash.clone());
        for set in self.ready.values_mut() {
            set.remove(&key);
        }
        self.delayed.remove(&(need.not_before_ms, hash.clone()));
    }

    /// Files a needed hash under `delayed` or under every peer that may serve it.
    fn index(&mut self, hash: &Hash, now_ms: u64) {
        let Some(rank) = self.rank_of(hash) else {
            return;
        };
        let sources = self.sources_of(hash);
        let Some(need) = self.needed.get_mut(hash) else {
            return;
        };
        need.rank = rank;
        if need.exhausted {
            return;
        }
        if need.not_before_ms > now_ms {
            self.delayed.insert((need.not_before_ms, hash.clone()));
            return;
        }
        for peer in Self::eligible(&sources, need) {
            self.ready
                .entry(peer)
                .or_default()
                .insert((rank, hash.clone()));
        }
    }

    fn reindex(&mut self, hash: &Hash, now_ms: u64) {
        self.unindex(hash);
        self.index(hash, now_ms);
    }

    fn reindex_job(&mut self, seq: JobSeq, now_ms: u64) {
        let Some(job) = self.jobs.get(&seq) else {
            return;
        };
        let hashes: Vec<Hash> = job.missing.keys().cloned().collect();
        for hash in hashes {
            self.reindex(&hash, now_ms);
        }
    }

    /// Moves hashes whose backoff ended into `ready`, and ends a local storage pause.
    fn promote(&mut self, now_ms: u64) {
        if self.blocked_until_ms.is_some_and(|until| until <= now_ms) {
            self.blocked = None;
            self.blocked_until_ms = None;
        }
        while self.delayed.first().is_some_and(|(at, _)| *at <= now_ms) {
            let (_, hash) = self.delayed.pop_first().expect("checked above");
            self.index(&hash, now_ms);
        }
    }

    /// Registers `seq` as a waiter for `hashes` and makes each one wanted.
    fn attach(&mut self, seq: JobSeq, hashes: &[Hash], now_ms: u64) {
        for hash in hashes {
            let list = self.waiters.entry(hash.clone()).or_default();
            if let Err(at) = list.binary_search(&seq) {
                list.insert(at, seq);
            }
            if self.inflight.contains_key(hash) {
                continue;
            }
            self.unindex(hash);
            let need = self.needed.entry(hash.clone()).or_insert_with(Need::fresh);
            // A new announcement brings sources an exhausted page has not tried.
            if need.exhausted {
                need.revive(now_ms);
                self.stalled.remove(hash);
            }
            self.index(hash, now_ms);
        }
    }

    /// Removes `seq` as a waiter for `hashes`. A hash nothing waits for stops being wanted;
    /// requests left with nothing pending are returned for cancellation.
    fn detach(&mut self, seq: JobSeq, hashes: &[Hash], now_ms: u64) -> Vec<(PeerIx, u64)> {
        let mut cancels = Vec::new();
        for hash in hashes {
            let Some(list) = self.waiters.get_mut(hash) else {
                continue;
            };
            list.retain(|s| *s != seq);
            if !list.is_empty() {
                self.reindex(hash, now_ms);
                continue;
            }
            self.waiters.remove(hash);
            self.unindex(hash);
            self.stalled.remove(hash);
            if self.needed.remove(hash).is_some() {
                continue;
            }
            let Some(flight) = self.inflight.remove(hash) else {
                continue;
            };
            let key = (flight.peer, flight.request_id);
            if let Some(request) = self.requests.get_mut(&key) {
                request.pending.remove(hash);
                if request.pending.is_empty() {
                    self.requests.remove(&key);
                    self.counters.requests_cancelled += 1;
                    cancels.push(key);
                }
            }
        }
        cancels
    }

    /// Puts a hash that was in flight back into `needed`. A `failure` costs an attempt and a
    /// backoff; a hash out of attempts stalls.
    fn requeue(
        &mut self,
        hash: Hash,
        mut need: Need,
        failure: Option<(PeerIx, BlockError)>,
        now_ms: u64,
    ) {
        if !self.waiters.contains_key(&hash) {
            return;
        }
        need.not_before_ms = now_ms;
        if let Some((peer, error)) = failure {
            need.attempts += 1;
            need.last_error = Some(error);
            need.last_peer = Some(peer);
            self.counters.retries += 1;
            if need.attempts >= RETRY_MAX_ATTEMPTS {
                need.exhausted = true;
                self.stalled.insert(hash.clone());
            } else {
                need.not_before_ms = now_ms + retry_delay_ms(need.attempts, salt_of(&hash));
            }
        }
        self.needed.insert(hash.clone(), need);
        self.index(&hash, now_ms);
    }

    /// Fails `hash` if it is in flight on exactly this request.
    fn fail(&mut self, peer: PeerIx, request_id: u64, hash: &Hash, error: BlockError, now_ms: u64) {
        if self
            .inflight
            .get(hash)
            .is_none_or(|f| f.peer != peer || f.request_id != request_id)
        {
            return;
        }
        let flight = self.inflight.remove(hash).expect("checked above");
        match error {
            BlockError::Missing => self.counters.pages_failed_missing += 1,
            BlockError::Corrupt => self.counters.pages_failed_corrupt += 1,
            BlockError::Unauthorized => self.counters.pages_failed_unauthorized += 1,
            _ => self.counters.pages_failed_other += 1,
        }
        self.requeue(hash.clone(), flight.need, Some((peer, error)), now_ms);
    }

    /// Ends every request to `peer` without blaming the pages.
    fn drop_requests(&mut self, peer: PeerIx, now_ms: u64) {
        let keys: Vec<(PeerIx, u64)> = self
            .requests
            .range((peer, 0)..=(peer, u64::MAX))
            .map(|(k, _)| *k)
            .collect();
        for key in keys {
            let Some(request) = self.requests.remove(&key) else {
                continue;
            };
            for hash in request.pending {
                if let Some(flight) = self.inflight.remove(&hash) {
                    self.requeue(hash, flight.need, None, now_ms);
                }
            }
        }
    }

    /// `peer` can no longer serve this Space. With `cancel_orphans`, jobs no other peer
    /// announced are dropped.
    fn drop_source(&mut self, peer: PeerIx, cancel_orphans: bool, now_ms: u64) {
        self.drop_requests(peer, now_ms);
        self.ready.remove(&peer);
        let affected: Vec<JobSeq> = self
            .jobs
            .iter_mut()
            .filter_map(|(seq, job)| job.sources.remove(&peer).then_some(*seq))
            .collect();
        for seq in affected {
            if cancel_orphans && self.jobs.get(&seq).is_some_and(|j| j.sources.is_empty()) {
                self.remove(seq, now_ms);
                self.counters.jobs_cancelled += 1;
            } else {
                self.reindex_job(seq, now_ms);
            }
        }
    }

    fn remove(&mut self, seq: JobSeq, now_ms: u64) -> Option<(Job, Vec<(PeerIx, u64)>)> {
        let job = self.jobs.remove(&seq)?;
        self.ids.remove(&job.id);
        let cancels = match job.phase {
            Phase::Parked => {
                self.parked.retain(|s| *s != seq);
                vec![]
            }
            Phase::Fetching => {
                let hashes: Vec<Hash> = job.missing.keys().cloned().collect();
                self.detach(seq, &hashes, now_ms)
            }
            Phase::Ready { .. } => vec![],
        };
        self.expand_parked(now_ms);
        Some((job, cancels))
    }

    /// Expands parked jobs while there is room: foreground jobs first, then the oldest.
    fn expand_parked(&mut self, now_ms: u64) {
        loop {
            let foreground = self
                .parked
                .iter()
                .position(|seq| self.jobs.get(seq).is_some_and(|j| j.foreground));
            let Some(at) = foreground.or((!self.parked.is_empty()).then_some(0)) else {
                return;
            };
            let seq = self.parked[at];
            let Some(job) = self.jobs.get(&seq) else {
                self.parked.remove(at);
                continue;
            };
            if !job.foreground && !self.fits(job.missing.len()) {
                return;
            }
            self.parked.remove(at);
            self.start_fetching(seq, now_ms);
        }
    }

    fn start_fetching(&mut self, seq: JobSeq, now_ms: u64) {
        let Some(job) = self.jobs.get_mut(&seq) else {
            return;
        };
        job.phase = Phase::Fetching;
        let hashes: Vec<Hash> = job.missing.keys().cloned().collect();
        self.attach(seq, &hashes, now_ms);
    }

    /// A verified page reached the store. Returns the jobs it completed, and the peer whose
    /// request it finished without any failure.
    fn stored(&mut self, hash: &str, bytes: usize, now_ms: u64) -> (Vec<JobId>, Option<PeerIx>) {
        let mut ready = Vec::new();
        // A parked job must not ask for this page again when it expands.
        let mut unparked = Vec::new();
        for seq in &self.parked {
            let Some(job) = self.jobs.get_mut(seq) else {
                continue;
            };
            if job.missing.remove(hash).is_none() {
                continue;
            }
            job.blocks_verified += 1;
            job.bytes_verified += bytes as u64;
            if job.missing.is_empty() {
                job.phase = Phase::Ready { since_ms: now_ms };
                ready.push(job.id.clone());
                unparked.push(*seq);
            }
        }
        self.parked.retain(|seq| !unparked.contains(seq));
        let Some((hash, seqs)) = self.waiters.remove_entry(hash) else {
            return (ready, None);
        };
        self.clear_source_block();
        let mut finished = None;
        if let Some(flight) = self.inflight.remove(&hash) {
            let key = (flight.peer, flight.request_id);
            if let Some(request) = self.requests.get_mut(&key) {
                request.pending.remove(&hash);
                if request.pending.is_empty() {
                    let clean = request.clean;
                    self.requests.remove(&key);
                    self.counters.requests_completed += 1;
                    finished = clean.then_some(flight.peer);
                }
            }
        } else {
            self.unindex(&hash);
            self.needed.remove(&hash);
            self.stalled.remove(&hash);
        }
        for seq in seqs {
            let Some(job) = self.jobs.get_mut(&seq) else {
                continue;
            };
            job.missing.remove(&hash);
            job.blocks_verified += 1;
            job.bytes_verified += bytes as u64;
            if job.missing.is_empty() {
                job.phase = Phase::Ready { since_ms: now_ms };
                ready.push(job.id.clone());
            }
        }
        self.counters.pages_verified += 1;
        self.counters.bytes_verified += bytes as u64;
        self.last_progress_ms = now_ms;
        self.expand_parked(now_ms);
        (ready, finished)
    }

    fn outstanding_bytes(&self, peer: PeerIx) -> usize {
        self.requests
            .range((peer, 0)..=(peer, u64::MAX))
            .map(|(_, r)| r.pending.len() * BLOCK_SIZE)
            .sum()
    }

    fn blocking(&self) -> Option<BlockingReason> {
        if self.blocked.is_some() {
            return self.blocked;
        }
        let last_error = |hash: &Hash| self.needed.get(hash).and_then(|need| need.last_error);
        if let Some(hash) = self.stalled.first() {
            return Some(match last_error(hash) {
                Some(BlockError::Corrupt) => BlockingReason::CorruptData,
                _ => BlockingReason::SourceMissing,
            });
        }
        if self.needed.is_empty() || !self.inflight.is_empty() {
            return None;
        }
        if self.ready.values().any(|set| !set.is_empty()) {
            return None;
        }
        if let Some((_, hash)) = self.delayed.first() {
            return Some(match last_error(hash) {
                Some(BlockError::Busy) => BlockingReason::PeerBusy,
                _ => BlockingReason::RetryBackoff,
            });
        }
        Some(BlockingReason::PeerOffline)
    }

    fn action(&self) -> SyncAction {
        if self.pauses_requests() {
            return SyncAction::Blocked;
        }
        if !self.inflight.is_empty() || self.ready.values().any(|set| !set.is_empty()) {
            return SyncAction::FetchingPages;
        }
        if self
            .jobs
            .values()
            .any(|j| matches!(j.phase, Phase::Ready { .. }))
        {
            return SyncAction::Applying;
        }
        if self.needed.is_empty() {
            return SyncAction::Idle;
        }
        if !self.delayed.is_empty() {
            return SyncAction::Backoff;
        }
        SyncAction::Blocked
    }
}

struct PeerState {
    key: PeerKey,
    /// Page bytes this peer may have outstanding. Shrinks when its requests expire and grows
    /// back as they complete, so a slow link is asked for what it can deliver in time.
    window: usize,
}

/// Node-level block scheduler. One instance serves every session, so an op announced by several
/// peers has each page requested once.
///
/// A job is one replicated op that needs pages. Its hashes are either `needed` (wanted, not
/// requested) or `inflight` (on exactly one outstanding request). Every way a request can end
/// removes its hashes from `inflight`: stored, failed, peer done, deadline, cancel, peer gone.
pub struct Transfers {
    needed_cap: usize,
    spaces: BTreeMap<String, SpaceTransfers>,
    peers: BTreeMap<PeerIx, PeerState>,
    peer_ix: BTreeMap<PeerKey, PeerIx>,
    foreground: BTreeMap<String, (ForegroundTarget, Option<u64>)>,
    next_peer_ix: PeerIx,
    next_request_id: u64,
    next_job_seq: JobSeq,
    serve_clock: u64,
    /// Latest `now_ms` seen, for the calls that take none.
    clock_ms: u64,
}

impl Default for Transfers {
    fn default() -> Self {
        Self::with_needed_cap(NEEDED_MAX_PER_SPACE)
    }
}

impl Transfers {
    pub fn new() -> Self {
        Self::default()
    }

    /// A scheduler that parks jobs beyond `needed_cap` tracked hashes per Space instead of
    /// [`NEEDED_MAX_PER_SPACE`], so tests and the simulation reach parking with small jobs.
    pub fn with_needed_cap(needed_cap: usize) -> Self {
        Self {
            needed_cap,
            spaces: BTreeMap::new(),
            peers: BTreeMap::new(),
            peer_ix: BTreeMap::new(),
            foreground: BTreeMap::new(),
            next_peer_ix: 0,
            next_request_id: 0,
            next_job_seq: 0,
            serve_clock: 0,
            clock_ms: 0,
        }
    }

    fn space_mut(&mut self, vault_id: &str) -> &mut SpaceTransfers {
        let needed_cap = self.needed_cap;
        self.spaces
            .entry(vault_id.to_string())
            .or_insert_with(|| SpaceTransfers {
                needed_cap,
                ..SpaceTransfers::default()
            })
    }

    fn tick(&mut self, now_ms: u64) -> u64 {
        self.clock_ms = self.clock_ms.max(now_ms);
        self.clock_ms
    }

    fn intern(&mut self, peer: &PeerKey) -> PeerIx {
        if let Some(ix) = self.peer_ix.get(peer) {
            return *ix;
        }
        self.next_peer_ix += 1;
        let ix = self.next_peer_ix;
        self.peer_ix.insert(peer.clone(), ix);
        self.peers.insert(
            ix,
            PeerState {
                key: peer.clone(),
                window: REQUEST_WINDOW_BYTES,
            },
        );
        ix
    }

    fn peer_keys(&self, targets: Vec<(PeerIx, u64)>) -> Vec<(PeerKey, u64)> {
        targets
            .into_iter()
            .filter_map(|(ix, id)| Some((self.peers.get(&ix)?.key.clone(), id)))
            .collect()
    }

    /// Registers op `id`, announced by `from`, as needing the pages in `missing` (in file
    /// order). Announcing a known job again only adds `from` as a source.
    ///
    /// Jobs never replace each other here, whatever their `origin_seq`: an author that
    /// switches branches writes a higher seq that does not descend from its lower one, and the
    /// store keeps both a `target` and its `newest` descendant pending for one item. Two jobs
    /// for the same item from the same origin therefore coexist until the caller, which knows
    /// the lineage, retires one with [`Self::supersede_job`].
    pub fn add_job(
        &mut self,
        id: JobId,
        pending: PendingOp,
        missing: Vec<String>,
        from: &PeerKey,
        now_ms: u64,
    ) -> AddJob {
        let now_ms = self.tick(now_ms);
        let peer = self.intern(from);
        let foreground = pending
            .site_key()
            .is_some_and(|site| self.is_foreground_site(&id.vault_id, site));
        self.next_job_seq += 1;
        let seq = self.next_job_seq;
        let space = self.space_mut(&id.vault_id);
        if let Some(&seq) = space.ids.get(&id) {
            let job = space.jobs.get_mut(&seq).expect("indexed job");
            let state = job.state();
            if job.sources.insert(peer) && state == JobState::Fetching {
                // The new source may have pages every earlier source lacked.
                let stalled: Vec<Hash> = job
                    .missing
                    .keys()
                    .filter(|h| space.stalled.contains(*h))
                    .cloned()
                    .collect();
                for hash in stalled {
                    space.unindex(&hash);
                    if let Some(need) = space.needed.get_mut(&hash) {
                        need.revive(now_ms);
                    }
                    space.stalled.remove(&hash);
                }
                space.reindex_job(seq, now_ms);
            }
            return AddJob {
                state,
                superseded: vec![],
                cancels: vec![],
            };
        }

        let mut order: BTreeMap<Hash, u32> = BTreeMap::new();
        for hash in missing {
            let next = order.len() as u32;
            order.entry(Hash::from(hash)).or_insert(next);
        }
        let empty = order.is_empty();
        let expand = foreground || (space.parked.is_empty() && space.fits(order.len()));
        space.ids.insert(id.clone(), seq);
        space.jobs.insert(
            seq,
            Job {
                id,
                pending,
                missing: order,
                blocks_verified: 0,
                bytes_verified: 0,
                foreground,
                sources: BTreeSet::from([peer]),
                phase: Phase::Parked,
            },
        );
        space.counters.announcements_accepted += 1;
        let state = if empty {
            if let Some(job) = space.jobs.get_mut(&seq) {
                job.phase = Phase::Ready { since_ms: now_ms };
            }
            JobState::Ready
        } else if expand {
            space.start_fetching(seq, now_ms);
            JobState::Fetching
        } else {
            space.parked.push_back(seq);
            JobState::Parked
        };
        AddJob {
            state,
            superseded: vec![],
            cancels: vec![],
        }
    }

    /// Drops job `old` because the caller has proven, from the store's lineage, that an op it
    /// already holds or is fetching descends from it. Returns `BlockCancel` targets: the
    /// requests nothing waits for any more. An unknown job changes nothing.
    ///
    /// Add the descendant's job first: pages both need then stay in flight instead of being
    /// cancelled and requested again. Apply `old` as its lineage-only stub so cursors still
    /// advance; [`Self::pending`] has its op until this call.
    pub fn supersede_job(&mut self, old: &JobId) -> Vec<(PeerKey, u64)> {
        let Some(removed) = self.take_job(old) else {
            return vec![];
        };
        if let Some(space) = self.spaces.get_mut(&old.vault_id) {
            space.counters.jobs_superseded += 1;
        }
        removed.cancels
    }

    /// Takes job `id` out, whatever its state. Returns its op and the requests to cancel.
    pub fn take_job(&mut self, id: &JobId) -> Option<RemovedJob> {
        let now_ms = self.clock_ms;
        let space = self.spaces.get_mut(&id.vault_id)?;
        let seq = *space.ids.get(id)?;
        let (job, cancels) = space.remove(seq, now_ms)?;
        Some(RemovedJob {
            pending: job.pending,
            cancels: self.peer_keys(cancels),
        })
    }

    /// Drops job `id` (superseded, dead, or its vault is gone). Returns `BlockCancel` targets:
    /// the requests nothing waits for any more.
    pub fn cancel_job(&mut self, id: &JobId) -> Vec<(PeerKey, u64)> {
        let Some(removed) = self.take_job(id) else {
            return vec![];
        };
        if let Some(space) = self.spaces.get_mut(&id.vault_id) {
            space.counters.jobs_cancelled += 1;
        }
        removed.cancels
    }

    /// Drops every job of `vault_id`.
    pub fn cancel_vault(&mut self, vault_id: &str) -> Vec<(PeerKey, u64)> {
        let ids: Vec<JobId> = self
            .spaces
            .get(vault_id)
            .map(|s| s.ids.keys().cloned().collect())
            .unwrap_or_default();
        ids.iter().flat_map(|id| self.cancel_job(id)).collect()
    }

    /// The op was applied: forget job `id` and return its op. An apply is progress, so it also
    /// ends an `Unauthorized` or `SourceMissing` block on the Space.
    pub fn finish_job(&mut self, id: &JobId) -> Option<PendingOp> {
        let removed = self.take_job(id)?;
        if let Some(space) = self.spaces.get_mut(&id.vault_id) {
            space.counters.applies_completed += 1;
            space.clear_source_block();
        }
        Some(removed.pending)
    }

    /// The op of job `id`, for building the canonical op once the job is ready.
    pub fn pending(&self, id: &JobId) -> Option<&PendingOp> {
        let space = self.spaces.get(&id.vault_id)?;
        Some(&space.jobs.get(space.ids.get(id)?)?.pending)
    }

    pub fn job_state(&self, id: &JobId) -> JobState {
        self.spaces
            .get(&id.vault_id)
            .and_then(|space| Some(space.jobs.get(space.ids.get(id)?)?.state()))
            .unwrap_or(JobState::Unknown)
    }

    /// The next block request for `peer`, or `None` when it has nothing to serve or no window.
    /// `window_left` is the caller's own byte limit; the peer's request window applies as well.
    /// Foreground pages go first, in requests of their own marked `priority: 1`.
    pub fn next_request(
        &mut self,
        peer: &PeerKey,
        window_left: usize,
        now_ms: u64,
    ) -> Option<RequestPlan> {
        let now_ms = self.tick(now_ms);
        let ix = *self.peer_ix.get(peer)?;
        let window = self.peers.get(&ix)?.window;
        let outstanding: usize = self.spaces.values().map(|s| s.outstanding_bytes(ix)).sum();
        let budget = window.saturating_sub(outstanding).min(window_left);
        let max_hashes = (budget / BLOCK_SIZE).min(BLOCK_REQUEST_MAX_HASHES);
        if max_hashes == 0 {
            return None;
        }
        let mut best: Option<(bool, u64, &String)> = None;
        for (vault, space) in &mut self.spaces {
            space.promote(now_ms);
            if space.pauses_requests() {
                continue;
            }
            let Some((rank, _)) = space.ready.get(&ix).and_then(|set| set.first()) else {
                continue;
            };
            let candidate = (rank.background, space.last_served, vault);
            if best.is_none_or(|b| candidate < b) {
                best = Some(candidate);
            }
        }
        let (background, _, vault) = best?;
        let vault_id = vault.clone();
        let space = self.spaces.get_mut(&vault_id)?;
        self.next_request_id += 1;
        let request_id = self.next_request_id;
        let mut hashes = Vec::new();
        while hashes.len() < max_hashes {
            let Some((rank, hash)) = space.ready.get(&ix).and_then(|set| set.first()).cloned()
            else {
                break;
            };
            if rank.background != background {
                break;
            }
            space.unindex(&hash);
            let Some(need) = space.needed.remove(&hash) else {
                continue;
            };
            space.inflight.insert(
                hash.clone(),
                Flight {
                    peer: ix,
                    request_id,
                    need,
                },
            );
            hashes.push(hash);
        }
        if hashes.is_empty() {
            return None;
        }
        let bytes = hashes.len() * BLOCK_SIZE;
        let deadline_ms = now_ms + BLOCK_REQUEST_DEADLINE_MS;
        space.requests.insert(
            (ix, request_id),
            Outstanding {
                pending: hashes.iter().cloned().collect(),
                bytes,
                deadline_ms,
                clean: true,
            },
        );
        self.serve_clock += 1;
        space.last_served = self.serve_clock;
        space.counters.requests_sent += 1;
        space.counters.pages_requested += hashes.len() as u64;
        Some(RequestPlan {
            request_id,
            vault_id,
            hashes: hashes.iter().map(|h| h.to_string()).collect(),
            max_bytes: bytes as u32,
            deadline_ms,
            timeout_ms: BLOCK_REQUEST_DEADLINE_MS as u32,
            priority: u8::from(!background),
        })
    }

    /// Page bytes `peer` may still be asked for.
    pub fn window_left(&self, peer: &PeerKey) -> usize {
        let Some(ix) = self.peer_ix.get(peer) else {
            return 0;
        };
        let window = self.peers.get(ix).map_or(0, |p| p.window);
        let outstanding: usize = self.spaces.values().map(|s| s.outstanding_bytes(*ix)).sum();
        window.saturating_sub(outstanding)
    }

    /// Whether a received page is wanted. Anything else is unsolicited: drop it without
    /// writing it.
    pub fn accepts_block(&mut self, vault_id: &str, hash: &str) -> bool {
        let Some(space) = self.spaces.get_mut(vault_id) else {
            return false;
        };
        let wanted = space.waiters.contains_key(hash);
        if !wanted {
            space.counters.pages_unsolicited += 1;
        }
        wanted
    }

    /// A verified page is in the store. Returns the jobs that now have every page. Reporting
    /// a page nothing waits for (a duplicate) does nothing.
    pub fn on_block_stored(
        &mut self,
        vault_id: &str,
        hash: &str,
        bytes: usize,
        now_ms: u64,
    ) -> Vec<JobId> {
        let now_ms = self.tick(now_ms);
        let Some(space) = self.spaces.get_mut(vault_id) else {
            return vec![];
        };
        let (ready, finished) = space.stored(hash, bytes, now_ms);
        if let Some(peer) = finished.and_then(|ix| self.peers.get_mut(&ix)) {
            peer.window = (peer.window + DRR_QUANTUM).min(REQUEST_WINDOW_BYTES);
        }
        ready
    }

    fn request_space(&mut self, peer: PeerIx, request_id: u64) -> Option<&mut SpaceTransfers> {
        self.spaces
            .values_mut()
            .find(|s| s.requests.contains_key(&(peer, request_id)))
    }

    /// `peer` reported that it cannot deliver `hash` on this request, or the delivered bytes
    /// failed verification. The page goes back to `needed` with a backoff; `Unauthorized`
    /// instead stops using the peer for that Space. The Space is blocked as
    /// [`BlockingReason::Unauthorized`] only when that leaves it no source at all: while
    /// another peer still serves one of its jobs, the transfer simply continues there. The
    /// block ends with the next stored page or applied op, or [`Self::on_state_change`].
    pub fn on_block_failed(
        &mut self,
        peer: &PeerKey,
        request_id: u64,
        hash: &str,
        error: BlockError,
        now_ms: u64,
    ) {
        let now_ms = self.tick(now_ms);
        let Some(&ix) = self.peer_ix.get(peer) else {
            return;
        };
        let Some(space) = self.request_space(ix, request_id) else {
            return;
        };
        let key = (ix, request_id);
        if !space
            .requests
            .get(&key)
            .is_some_and(|r| r.pending.contains(hash))
        {
            return;
        }
        if error == BlockError::Unauthorized {
            space.counters.pages_failed_unauthorized += 1;
            space.drop_source(ix, true, now_ms);
            if space.jobs.values().all(|job| job.sources.is_empty()) {
                space.blocked = Some(BlockingReason::Unauthorized);
                space.blocked_until_ms = None;
            }
            return;
        }
        let Some(request) = space.requests.get_mut(&key) else {
            return;
        };
        let Some(hash) = request.pending.take(hash) else {
            return;
        };
        request.clean = false;
        if request.pending.is_empty() {
            space.requests.remove(&key);
            space.counters.requests_completed += 1;
        }
        space.fail(ix, request_id, &hash, error, now_ms);
    }

    /// A page arrived intact but could not be written locally. The Space stops requesting for
    /// [`LOCAL_STORAGE_PAUSE_MS`]; the page is not blamed.
    pub fn on_local_write_failed(
        &mut self,
        peer: &PeerKey,
        request_id: u64,
        hash: &str,
        now_ms: u64,
    ) {
        let now_ms = self.tick(now_ms);
        let Some(&ix) = self.peer_ix.get(peer) else {
            return;
        };
        let Some(space) = self.request_space(ix, request_id) else {
            return;
        };
        let key = (ix, request_id);
        let Some(hash) = space
            .requests
            .get_mut(&key)
            .and_then(|r| r.pending.take(hash))
        else {
            return;
        };
        if space
            .requests
            .get(&key)
            .is_some_and(|r| r.pending.is_empty())
        {
            space.requests.remove(&key);
            space.counters.requests_completed += 1;
        }
        space.counters.pages_write_failed += 1;
        if let Some(flight) = space.inflight.remove(&hash) {
            space.requeue(hash, flight.need, None, now_ms);
        }
        space.blocked = Some(BlockingReason::LocalStorage);
        space.blocked_until_ms = Some(now_ms + LOCAL_STORAGE_PAUSE_MS);
    }

    /// `peer` finished answering the request. Hashes it neither delivered nor failed count as
    /// missing, and as a protocol violation. Call only after every page of the reply has been
    /// reported.
    pub fn on_request_done(&mut self, peer: &PeerKey, request_id: u64, now_ms: u64) {
        let now_ms = self.tick(now_ms);
        let Some(&ix) = self.peer_ix.get(peer) else {
            return;
        };
        let Some(space) = self.request_space(ix, request_id) else {
            return;
        };
        let Some(request) = space.requests.remove(&(ix, request_id)) else {
            return;
        };
        space.counters.requests_completed += 1;
        if !request.pending.is_empty() {
            space.counters.protocol_violations += 1;
        }
        for hash in request.pending {
            space.fail(ix, request_id, &hash, BlockError::Missing, now_ms);
        }
    }

    /// Expires overdue requests and returns them as `BlockCancel` targets. Also ends backoffs,
    /// storage pauses and foreground leases that are due.
    pub fn on_deadline(&mut self, now_ms: u64) -> Vec<(PeerKey, u64)> {
        let now_ms = self.tick(now_ms);
        let lapsed: Vec<String> = self
            .foreground
            .iter()
            .filter(|(_, (_, until))| until.is_some_and(|at| at <= now_ms))
            .map(|(holder, _)| holder.clone())
            .collect();
        for holder in lapsed {
            self.set_foreground(&holder, None);
        }
        let mut expired = Vec::new();
        for space in self.spaces.values_mut() {
            let keys: Vec<(PeerIx, u64)> = space
                .requests
                .iter()
                .filter(|(_, r)| r.deadline_ms <= now_ms)
                .map(|(k, _)| *k)
                .collect();
            for key in keys {
                let Some(request) = space.requests.remove(&key) else {
                    continue;
                };
                space.counters.request_timeouts += 1;
                for hash in request.pending {
                    space.fail(key.0, key.1, &hash, BlockError::Expired, now_ms);
                }
                expired.push(key);
            }
            space.promote(now_ms);
            space.expand_parked(now_ms);
        }
        let slow: BTreeSet<PeerIx> = expired.iter().map(|(ix, _)| *ix).collect();
        for ix in slow {
            if let Some(peer) = self.peers.get_mut(&ix) {
                peer.window = (peer.window / 2).max(REQUEST_WINDOW_MIN_BYTES);
            }
        }
        self.peer_keys(expired)
    }

    /// When [`Self::on_deadline`] next has something to do.
    pub fn next_deadline_ms(&self) -> Option<u64> {
        let leases = self.foreground.values().filter_map(|(_, until)| *until);
        let spaces = self.spaces.values().flat_map(|space| {
            let requests = space.requests.values().map(|r| r.deadline_ms);
            let retry = space.delayed.first().map(|(at, _)| *at);
            requests.chain(retry).chain(space.blocked_until_ms)
        });
        leases.chain(spaces).min()
    }

    /// The op's apply was re-evaluated against the store: `still_missing` is everything it
    /// needs now. An empty list makes the job ready; anything else is requested again. A page
    /// that goes back to missing stops counting as verified, so storing it a second time does
    /// not push the job's progress past its size.
    pub fn on_recheck(&mut self, id: &JobId, still_missing: Vec<String>, now_ms: u64) -> Recheck {
        let now_ms = self.tick(now_ms);
        let unknown = Recheck {
            state: JobState::Unknown,
            cancels: vec![],
        };
        let Some(space) = self.spaces.get_mut(&id.vault_id) else {
            return unknown;
        };
        let Some(&seq) = space.ids.get(id) else {
            return unknown;
        };
        let Some(job) = space.jobs.get_mut(&seq) else {
            return unknown;
        };
        let mut order: BTreeMap<Hash, u32> = BTreeMap::new();
        for hash in still_missing {
            let next = order.len() as u32;
            let hash = match job.missing.get_key_value(hash.as_str()) {
                Some((known, _)) => known.clone(),
                None => Hash::from(hash),
            };
            order.entry(hash).or_insert(next);
        }
        let gone: Vec<Hash> = job
            .missing
            .keys()
            .filter(|h| !order.contains_key(*h))
            .cloned()
            .collect();
        let added: Vec<Hash> = order
            .keys()
            .filter(|h| !job.missing.contains_key(*h))
            .cloned()
            .collect();
        let was = job.phase;
        job.missing = order;
        let requeued = added.len() as u64;
        job.blocks_verified = job.blocks_verified.saturating_sub(requeued);
        job.bytes_verified = job
            .bytes_verified
            .saturating_sub(requeued * BLOCK_SIZE as u64);
        let mut cancels = Vec::new();
        if job.missing.is_empty() {
            if !matches!(was, Phase::Ready { .. }) {
                job.phase = Phase::Ready { since_ms: now_ms };
            }
            match was {
                Phase::Parked => space.parked.retain(|s| *s != seq),
                Phase::Fetching => cancels = space.detach(seq, &gone, now_ms),
                Phase::Ready { .. } => {}
            }
        } else if was != Phase::Parked {
            job.phase = Phase::Fetching;
            cancels = space.detach(seq, &gone, now_ms);
            space.attach(seq, &added, now_ms);
            space.reindex_job(seq, now_ms);
        }
        space.expand_parked(now_ms);
        let state = space.jobs.get(&seq).map_or(JobState::Unknown, Job::state);
        Recheck {
            state,
            cancels: self.peer_keys(cancels),
        }
    }

    /// The session ended, for any reason. Everything it had in flight is wanted again at
    /// once, and it stops being a source.
    pub fn on_peer_gone(&mut self, peer: &PeerKey, now_ms: u64) {
        let now_ms = self.tick(now_ms);
        let Some(ix) = self.peer_ix.remove(peer) else {
            return;
        };
        for space in self.spaces.values_mut() {
            space.drop_source(ix, false, now_ms);
        }
        self.peers.remove(&ix);
    }

    /// Something that could unblock `vault_id` happened: a new session, a new announcement or
    /// a grant change. Clears the blocking reason and gives stalled pages a fresh set of
    /// attempts.
    pub fn on_state_change(&mut self, vault_id: &str, now_ms: u64) {
        let now_ms = self.tick(now_ms);
        let Some(space) = self.spaces.get_mut(vault_id) else {
            return;
        };
        space.blocked = None;
        space.blocked_until_ms = None;
        for hash in std::mem::take(&mut space.stalled) {
            space.unindex(&hash);
            if let Some(need) = space.needed.get_mut(&hash) {
                need.revive(now_ms);
            }
            space.index(&hash, now_ms);
        }
        space.promote(now_ms);
        space.expand_parked(now_ms);
    }

    /// Sets or clears why `vault_id` is blocked. `LocalStorage` and `GrantRevoked` stop new
    /// requests until cleared here or by [`Self::on_state_change`].
    pub fn set_blocked(&mut self, vault_id: &str, reason: Option<BlockingReason>) {
        let space = self.space_mut(vault_id);
        space.blocked = reason;
        space.blocked_until_ms = None;
    }

    /// Sets or clears what `holder` (a client connection or lease) is looking at.
    pub fn set_foreground(&mut self, holder: &str, target: Option<ForegroundTarget>) {
        self.set_foreground_until(holder, target, None);
    }

    /// As [`Self::set_foreground`], with a lease that [`Self::on_deadline`] ends at
    /// `expires_at_ms` unless renewed.
    pub fn set_foreground_until(
        &mut self,
        holder: &str,
        target: Option<ForegroundTarget>,
        expires_at_ms: Option<u64>,
    ) {
        let now_ms = self.clock_ms;
        let old = match target.clone() {
            Some(target) => self
                .foreground
                .insert(holder.to_string(), (target, expires_at_ms)),
            None => self.foreground.remove(holder),
        };
        for changed in old.map(|(t, _)| t).into_iter().chain(target) {
            let foreground = self.is_foreground_site(&changed.vault_id, &changed.site_key);
            let Some(space) = self.spaces.get_mut(&changed.vault_id) else {
                continue;
            };
            let flipped: Vec<JobSeq> = space
                .jobs
                .iter_mut()
                .filter(|(_, job)| {
                    job.pending.site_key() == Some(changed.site_key.as_str())
                        && job.foreground != foreground
                })
                .map(|(seq, job)| {
                    job.foreground = foreground;
                    *seq
                })
                .collect();
            for seq in flipped {
                space.reindex_job(seq, now_ms);
            }
            space.expand_parked(now_ms);
        }
    }

    pub fn is_foreground_site(&self, vault_id: &str, site_key: &str) -> bool {
        self.foreground
            .values()
            .any(|(t, _)| t.vault_id == vault_id && t.site_key == site_key)
    }

    /// The foreground targets currently held, for `Priority` messages to `prio1` peers.
    pub fn foreground_targets(&self) -> Vec<ForegroundTarget> {
        self.foreground.values().map(|(t, _)| t.clone()).collect()
    }

    /// Jobs of `vault_id` waiting on a page that ran out of attempts. An `OpRequest` tells
    /// whether the source has since replaced the op.
    pub fn stalled_jobs(&self, vault_id: &str) -> Vec<JobId> {
        let Some(space) = self.spaces.get(vault_id) else {
            return vec![];
        };
        let seqs: BTreeSet<JobSeq> = space
            .stalled
            .iter()
            .filter_map(|hash| space.waiters.get(hash))
            .flatten()
            .copied()
            .collect();
        seqs.iter()
            .filter_map(|seq| Some(space.jobs.get(seq)?.id.clone()))
            .collect()
    }

    pub fn vaults(&self) -> Vec<String> {
        self.spaces.keys().cloned().collect()
    }

    pub fn counters(&self, vault_id: &str) -> SyncCounters {
        self.spaces
            .get(vault_id)
            .map(|s| s.counters.clone())
            .unwrap_or_default()
    }

    /// The Space's counters, for the ones only the caller can count (bytes sent, acks,
    /// pages served).
    pub fn counters_mut(&mut self, vault_id: &str) -> &mut SyncCounters {
        &mut self.space_mut(vault_id).counters
    }

    /// Queue depths for `vault_id`. The outbox byte depths are the caller's to fill.
    pub fn depths(&self, vault_id: &str, now_ms: u64) -> QueueDepths {
        let Some(space) = self.spaces.get(vault_id) else {
            return QueueDepths::default();
        };
        let oldest_ready = space
            .jobs
            .values()
            .filter_map(|job| match job.phase {
                Phase::Ready { since_ms } => Some(now_ms.saturating_sub(since_ms)),
                _ => None,
            })
            .max();
        QueueDepths {
            control_bytes: 0,
            meta_bytes: 0,
            data_bytes: 0,
            needed_pages: space.needed.len(),
            inflight_pages: space.inflight.len(),
            pending_jobs: space.jobs.len() - space.parked.len(),
            parked_jobs: space.parked.len(),
            oldest_ready_job_age_ms: oldest_ready.unwrap_or(0),
        }
    }

    /// Why `vault_id` is not making progress, if it is not.
    pub fn blocking(&self, vault_id: &str) -> Option<BlockingReason> {
        self.spaces.get(vault_id)?.blocking()
    }

    /// Progress of `vault_id`, combined with what only the session knows (`input`).
    pub fn space_progress(
        &self,
        vault_id: &str,
        input: &ProgressInput,
        now_ms: u64,
    ) -> SpaceProgress {
        let mut queues = self.depths(vault_id, now_ms);
        [queues.control_bytes, queues.meta_bytes, queues.data_bytes] = input.outbox;
        let space = self.spaces.get(vault_id);
        let mut action = space.map_or(SyncAction::Idle, SpaceTransfers::action);
        let mut blocking = space.and_then(SpaceTransfers::blocking);
        if action == SyncAction::Idle && input.manifests_pending > 0 {
            action = SyncAction::ResolvingManifests;
            blocking = blocking.or(Some(BlockingReason::AwaitingManifest));
        } else if action == SyncAction::Idle && input.ops_behind > 0 {
            action = SyncAction::CatchingUp;
        }
        let jobs = || space.into_iter().flat_map(|s| s.jobs.values());
        let last_progress_ms = space.map_or(0, |s| s.last_progress_ms);
        SpaceProgress {
            vault_id: vault_id.to_string(),
            confirmed: input.confirmed.clone(),
            confirmed_at: input.confirmed_at,
            ops_behind: input.ops_behind,
            bytes_verified: jobs().map(|j| j.bytes_verified).sum(),
            bytes_needed: jobs().map(Job::bytes_needed).sum(),
            blocks_verified: jobs().map(|j| j.blocks_verified).sum(),
            blocks_needed: jobs()
                .map(|j| j.blocks_verified + j.missing.len() as u64)
                .sum(),
            action,
            last_progress_at: (last_progress_ms > 0)
                .then(|| input.wall_ms - now_ms.saturating_sub(last_progress_ms) as i64),
            blocking,
            counters: space.map(|s| s.counters.clone()).unwrap_or_default(),
            queues,
        }
    }

    fn progress_of(space: &SpaceTransfers, job: &Job) -> JobProgress {
        let stalled = job.missing.keys().any(|h| space.stalled.contains(h));
        let (action, blocking) = match job.phase {
            Phase::Ready { .. } => (SyncAction::Applying, None),
            _ if space.pauses_requests() => (SyncAction::Blocked, space.blocked),
            Phase::Fetching if stalled => {
                (SyncAction::Blocked, Some(BlockingReason::SourceMissing))
            }
            _ if job.sources.is_empty() => (SyncAction::Blocked, Some(BlockingReason::PeerOffline)),
            // A parked job still has every one of its pages to fetch: it is queued behind
            // the Space's other jobs, not idle.
            Phase::Parked | Phase::Fetching => (SyncAction::FetchingPages, None),
        };
        JobProgress {
            epoch: job.pending.epoch(),
            bytes_verified: job.bytes_verified,
            bytes_needed: job.bytes_needed(),
            blocks_verified: job.blocks_verified,
            blocks_needed: job.blocks_verified + job.missing.len() as u64,
            foreground: job.foreground,
            action,
            blocking,
        }
    }

    pub fn job_progress(&self, id: &JobId) -> Option<JobProgress> {
        let space = self.spaces.get(&id.vault_id)?;
        let job = space.jobs.get(space.ids.get(id)?)?;
        Some(Self::progress_of(space, job))
    }

    /// Progress of the newest job for a site. The caller names the site; it is not in the
    /// result.
    pub fn site_progress(&self, vault_id: &str, site_key: &str) -> Option<JobProgress> {
        let space = self.spaces.get(vault_id)?;
        let job = space
            .jobs
            .values()
            .rev()
            .find(|job| job.pending.site_key() == Some(site_key))?;
        Some(Self::progress_of(space, job))
    }

    /// The one-word state of a job in a site row. A job is an op not applied yet, so it is
    /// never `Synced`; and a job that still needs pages is `Offline` once no connected peer
    /// can serve it, whatever else holds it back.
    fn job_sync_state(job: &Job, progress: &JobProgress) -> SyncState {
        let connected = matches!(job.phase, Phase::Ready { .. }) || !job.sources.is_empty();
        SyncState::of(progress.action, progress.blocking, connected, 1)
    }

    /// Per-site rows for `/v1/sync/progress`. These name sites: give them only to a client
    /// allowed to see the vault, never to a peer or a log.
    ///
    /// A site can have several jobs at once (concurrent branches, or a target and its newest
    /// descendant). Its row adds up their pages and shows the busiest one: transferring, then
    /// applying, then blocked, then offline.
    pub fn site_snapshots(&self, vault_id: &str) -> Vec<SiteSyncSnapshot> {
        let Some(space) = self.spaces.get(vault_id) else {
            return vec![];
        };
        let mut sites: BTreeMap<&str, Vec<(SyncState, JobProgress)>> = BTreeMap::new();
        for job in space.jobs.values() {
            if let Some(site) = job.pending.site_key() {
                let progress = Self::progress_of(space, job);
                sites
                    .entry(site)
                    .or_default()
                    .push((Self::job_sync_state(job, &progress), progress));
            }
        }
        sites
            .into_iter()
            .filter_map(|(site, jobs)| {
                let (state, lead) = [
                    SyncState::Transferring,
                    SyncState::Applying,
                    SyncState::Blocked,
                    SyncState::Offline,
                    SyncState::Connected,
                ]
                .into_iter()
                .find_map(|state| jobs.iter().find(|(s, _)| *s == state))?;
                Some(SiteSyncSnapshot {
                    site_key: site.to_string(),
                    state: *state,
                    bytes_verified: jobs.iter().map(|(_, p)| p.bytes_verified).sum(),
                    bytes_needed: jobs.iter().map(|(_, p)| p.bytes_needed).sum(),
                    blocks_verified: jobs.iter().map(|(_, p)| p.blocks_verified).sum(),
                    blocks_needed: jobs.iter().map(|(_, p)| p.blocks_needed).sum(),
                    foreground: jobs.iter().any(|(_, p)| p.foreground),
                    current_action: action_label(lead.action),
                    blocking_reason: lead.blocking.map(|reason| reason.label().to_string()),
                })
            })
            .collect()
    }

    /// Hashes wanted and not requested, for tests and the simulation.
    pub fn needed_hashes(&self, vault_id: &str) -> BTreeSet<String> {
        self.spaces
            .get(vault_id)
            .map(|s| s.needed.keys().map(|h| h.to_string()).collect())
            .unwrap_or_default()
    }

    /// Hashes on an outstanding request, for tests and the simulation.
    pub fn inflight_hashes(&self, vault_id: &str) -> BTreeSet<String> {
        self.spaces
            .get(vault_id)
            .map(|s| s.inflight.keys().map(|h| h.to_string()).collect())
            .unwrap_or_default()
    }

    /// Pages job `id` still misses.
    pub fn job_missing(&self, id: &JobId) -> Option<BTreeSet<String>> {
        let space = self.spaces.get(&id.vault_id)?;
        let job = space.jobs.get(space.ids.get(id)?)?;
        Some(job.missing.keys().map(|h| h.to_string()).collect())
    }

    /// Every outstanding request with the hashes it still waits for.
    pub fn outstanding_requests(&self) -> Vec<OutstandingRequest> {
        let mut out = Vec::new();
        for (vault_id, space) in &self.spaces {
            for ((ix, request_id), request) in &space.requests {
                let Some(peer) = self.peers.get(ix) else {
                    continue;
                };
                out.push(OutstandingRequest {
                    peer: peer.key.clone(),
                    request_id: *request_id,
                    vault_id: vault_id.clone(),
                    hashes: request.pending.iter().map(|h| h.to_string()).collect(),
                    deadline_ms: request.deadline_ms,
                });
            }
        }
        out
    }

    pub fn job_ids(&self, vault_id: &str) -> Vec<JobId> {
        self.spaces
            .get(vault_id)
            .map(|s| s.ids.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Checks every structural invariant. The property tests and the simulation call this
    /// after each event.
    pub fn check_invariants(&self) -> Result<(), String> {
        for (vault, space) in &self.spaces {
            self.check_space(space)
                .map_err(|e| format!("space {vault}: {e}"))?;
        }
        Ok(())
    }

    fn check_space(&self, space: &SpaceTransfers) -> Result<(), String> {
        let check = |ok: bool, what: &str| if ok { Ok(()) } else { Err(what.to_string()) };

        let mut wanted: BTreeMap<&Hash, Vec<JobSeq>> = BTreeMap::new();
        let mut parked = BTreeSet::new();
        for (seq, job) in &space.jobs {
            check(space.ids.get(&job.id) == Some(seq), "job id index")?;
            let foreground = job
                .pending
                .site_key()
                .is_some_and(|site| self.is_foreground_site(&job.id.vault_id, site));
            check(job.foreground == foreground, "job foreground flag")?;
            match job.phase {
                Phase::Parked => {
                    check(!job.missing.is_empty(), "parked job misses nothing")?;
                    parked.insert(*seq);
                }
                Phase::Fetching => {
                    check(!job.missing.is_empty(), "fetching job misses nothing")?;
                    for hash in job.missing.keys() {
                        wanted.entry(hash).or_default().push(*seq);
                    }
                }
                Phase::Ready { .. } => check(job.missing.is_empty(), "ready job misses pages")?,
            }
            check(
                job.sources.iter().all(|p| self.peers.contains_key(p)),
                "job source is not a live peer",
            )?;
        }
        check(space.ids.len() == space.jobs.len(), "stale job id")?;
        check(
            space.parked.iter().copied().collect::<BTreeSet<_>>() == parked
                && space.parked.len() == parked.len(),
            "parked queue does not match parked jobs",
        )?;

        // needed ∪ inflight is exactly what fetching jobs miss, and the two are disjoint.
        check(
            space.needed.keys().all(|h| !space.inflight.contains_key(h)),
            "hash both needed and in flight",
        )?;
        let tracked: BTreeSet<&Hash> = space.needed.keys().chain(space.inflight.keys()).collect();
        check(
            tracked == wanted.keys().copied().collect::<BTreeSet<_>>(),
            "needed ∪ inflight differs from the jobs' missing pages",
        )?;
        check(
            space.waiters.len() == wanted.len()
                && wanted
                    .iter()
                    .all(|(hash, seqs)| space.waiters.get(*hash) == Some(seqs)),
            "waiters index differs from the jobs' missing pages",
        )?;

        // Every in-flight hash is pending on exactly its request, and nothing else is.
        for (hash, flight) in &space.inflight {
            let request = space.requests.get(&(flight.peer, flight.request_id));
            check(
                request.is_some_and(|r| r.pending.contains(hash)),
                "in-flight hash without a pending request",
            )?;
        }
        for ((peer, id), request) in &space.requests {
            check(self.peers.contains_key(peer), "request to a gone peer")?;
            check(!request.pending.is_empty(), "request with nothing pending")?;
            check(
                request.pending.len() * BLOCK_SIZE <= request.bytes,
                "request pending exceeds its bytes",
            )?;
            for hash in &request.pending {
                check(
                    space
                        .inflight
                        .get(hash)
                        .is_some_and(|f| f.peer == *peer && f.request_id == *id),
                    "pending hash is not in flight on its request",
                )?;
            }
        }
        for (ix, peer) in &self.peers {
            check(
                space.outstanding_bytes(*ix) <= REQUEST_WINDOW_BYTES
                    && peer.window >= REQUEST_WINDOW_MIN_BYTES
                    && peer.window <= REQUEST_WINDOW_BYTES,
                "peer window out of bounds",
            )?;
        }

        // Each needed hash is stalled, backing off for a bounded time, or requestable from
        // exactly the peers that may serve it.
        let mut ready: BTreeSet<(PeerIx, Rank, &Hash)> = BTreeSet::new();
        let mut delayed: BTreeSet<(u64, &Hash)> = BTreeSet::new();
        for (hash, need) in &space.needed {
            check(
                need.exhausted == space.stalled.contains(hash),
                "stalled set differs from exhausted needs",
            )?;
            check(
                need.exhausted == (need.attempts >= RETRY_MAX_ATTEMPTS),
                "attempts past the limit without stalling",
            )?;
            check(
                need.not_before_ms <= self.clock_ms + RETRY_CAP_MS,
                "retry backoff beyond the cap",
            )?;
            if need.exhausted {
                continue;
            }
            if space.delayed.contains(&(need.not_before_ms, hash.clone())) {
                delayed.insert((need.not_before_ms, hash));
                continue;
            }
            check(
                need.not_before_ms <= self.clock_ms,
                "backing-off hash is not scheduled",
            )?;
            check(
                space.rank_of(hash) == Some(need.rank),
                "need rank is out of date",
            )?;
            for peer in SpaceTransfers::eligible(&space.sources_of(hash), need) {
                ready.insert((peer, need.rank, hash));
            }
        }
        check(
            space.stalled.iter().all(|h| space.needed.contains_key(h)),
            "stalled hash is not needed",
        )?;
        check(delayed.len() == space.delayed.len(), "stale delayed entry")?;
        let indexed: BTreeSet<(PeerIx, Rank, &Hash)> = space
            .ready
            .iter()
            .flat_map(|(peer, set)| set.iter().map(|(rank, hash)| (*peer, *rank, hash)))
            .collect();
        check(
            indexed == ready,
            "ready index differs from the needed pages",
        )
    }
}

// ---------------------------------------------------------------------------------------------
// Telemetry and progress
// ---------------------------------------------------------------------------------------------

macro_rules! sync_counters {
    ($($name:ident),* $(,)?) => {
        /// Event counts for one Space. [`Transfers`] maintains the announcement, request, page
        /// and retry counters; the session adds the ones only it can see.
        #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        pub struct SyncCounters {
            $(pub $name: u64,)*
        }

        impl SyncCounters {
            /// Adds `other` into `self`, for totals across Spaces.
            pub fn add(&mut self, other: &Self) {
                $(self.$name += other.$name;)*
            }
        }
    };
}

sync_counters!(
    announcements_accepted,
    announcements_rejected,
    jobs_superseded,
    jobs_cancelled,
    manifests_requested,
    manifests_resolved,
    manifests_failed,
    requests_sent,
    requests_completed,
    requests_cancelled,
    request_timeouts,
    pages_requested,
    pages_received,
    pages_verified,
    pages_failed_missing,
    pages_failed_corrupt,
    pages_failed_unauthorized,
    pages_failed_other,
    pages_write_failed,
    pages_unsolicited,
    sender_reads_failed,
    replies_sent,
    pages_served,
    bytes_received,
    bytes_verified,
    bytes_sent,
    retries,
    applies_completed,
    applies_failed,
    acks_sent,
    acks_received,
    protocol_violations,
);

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueDepths {
    pub control_bytes: usize,
    pub meta_bytes: usize,
    pub data_bytes: usize,
    pub needed_pages: usize,
    pub inflight_pages: usize,
    pub pending_jobs: usize,
    pub parked_jobs: usize,
    pub oldest_ready_job_age_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncAction {
    Idle,
    CatchingUp,
    ResolvingManifests,
    FetchingPages,
    Applying,
    Serving,
    Backoff,
    Blocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockingReason {
    PeerOffline,
    AwaitingManifest,
    SourceMissing,
    Unauthorized,
    CorruptData,
    LocalStorage,
    GrantRevoked,
    RetryBackoff,
    PeerBusy,
}

impl SyncAction {
    /// The words clients show for this action in `/v1/sync/progress`.
    pub fn label(self) -> &'static str {
        match self {
            Self::Idle => "Idle",
            Self::CatchingUp => "Reconciling",
            Self::ResolvingManifests => "Resolving",
            Self::FetchingPages => "Fetching blocks",
            Self::Applying => "Applying changes",
            Self::Serving => "Sending blocks",
            Self::Backoff => "Retrying",
            Self::Blocked => "Blocked",
        }
    }
}

impl BlockingReason {
    /// The words clients show for this reason in `/v1/sync/progress`.
    pub fn label(self) -> &'static str {
        match self {
            Self::PeerOffline => "Peer offline",
            Self::AwaitingManifest => "Waiting for manifest",
            Self::SourceMissing => "Missing blocks",
            Self::Unauthorized => "Permission denied",
            Self::CorruptData => "Corrupt data",
            Self::LocalStorage => "Storage error",
            Self::GrantRevoked => "Access revoked",
            Self::RetryBackoff => "Retrying",
            Self::PeerBusy => "Waiting for peer",
        }
    }

    /// Whether the transfer resolves on its own, so the Space is not shown as blocked.
    pub fn is_transient(self) -> bool {
        matches!(
            self,
            Self::AwaitingManifest | Self::RetryBackoff | Self::PeerBusy
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloseReason {
    PeerClosed,
    ReadError,
    WriteError,
    DecodeError,
    GrantsChanged,
    Superseded,
    Duplicate,
    HostingDisabled,
    Paused,
    Shutdown,
    CatchupFailed,
    ControlOverflow,
    ProtocolViolation,
}

/// What only the session knows about a Space, for [`Transfers::space_progress`].
#[derive(Clone, Debug, Default)]
pub struct ProgressInput {
    /// Peer-acked contiguous seq per origin node.
    pub confirmed: BTreeMap<String, i64>,
    /// Wall-clock ms of the latest ack.
    pub confirmed_at: Option<i64>,
    /// Local ops the peer has not acked.
    pub ops_behind: u64,
    /// Outbox bytes queued as `[control, meta, data]`.
    pub outbox: [usize; 3],
    /// Manifests still being fetched for this Space.
    pub manifests_pending: usize,
    /// Wall-clock ms matching the call's `now_ms`.
    pub wall_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceProgress {
    pub vault_id: String,
    pub confirmed: BTreeMap<String, i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_at: Option<i64>,
    pub ops_behind: u64,
    pub bytes_verified: u64,
    /// Bytes the current jobs need in total, verified ones included. Missing pages count as
    /// full pages until they arrive.
    pub bytes_needed: u64,
    pub blocks_verified: u64,
    pub blocks_needed: u64,
    pub action: SyncAction,
    /// Wall-clock ms of the last verified page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_progress_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocking: Option<BlockingReason>,
    pub counters: SyncCounters,
    pub queues: QueueDepths,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerProgress {
    pub session_id: u64,
    pub caps: Vec<String>,
    pub connected_since: i64,
    pub spaces: Vec<SpaceProgress>,
    pub close_reasons: BTreeMap<CloseReason, u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_close: Option<CloseReason>,
}

impl PeerProgress {
    pub fn record_close(&mut self, reason: CloseReason) {
        *self.close_reasons.entry(reason).or_default() += 1;
        self.last_close = Some(reason);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgress {
    pub epoch: u64,
    pub bytes_verified: u64,
    pub bytes_needed: u64,
    pub blocks_verified: u64,
    pub blocks_needed: u64,
    pub foreground: bool,
    pub action: SyncAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocking: Option<BlockingReason>,
}

/// The one-word state clients show for a Space, device or site.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncState {
    Connected,
    Transferring,
    Applying,
    Synced,
    Blocked,
    Offline,
}

impl SyncState {
    pub fn of(
        action: SyncAction,
        blocking: Option<BlockingReason>,
        connected: bool,
        ops_behind: u64,
    ) -> Self {
        if !connected {
            return Self::Offline;
        }
        if blocking.is_some_and(|reason| !reason.is_transient()) {
            return Self::Blocked;
        }
        match action {
            SyncAction::Applying => Self::Applying,
            SyncAction::Blocked => Self::Blocked,
            SyncAction::Idle if ops_behind == 0 => Self::Synced,
            SyncAction::Idle => Self::Connected,
            _ => Self::Transferring,
        }
    }
}

fn action_label(action: SyncAction) -> Option<String> {
    (action != SyncAction::Idle).then(|| action.label().to_string())
}

/// A site's row in `/v1/sync/progress`. The only struct here that names a site.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteSyncSnapshot {
    pub site_key: String,
    pub state: SyncState,
    pub bytes_verified: u64,
    pub bytes_needed: u64,
    pub blocks_verified: u64,
    pub blocks_needed: u64,
    pub foreground: bool,
    /// [`SyncAction::label`], absent when idle.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    /// [`BlockingReason::label`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocking_reason: Option<String>,
}

/// A Space's row in `/v1/sync/progress`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceSyncSnapshot {
    pub vault_id: String,
    pub state: SyncState,
    pub bytes_verified: u64,
    pub bytes_needed: u64,
    pub blocks_verified: u64,
    pub blocks_needed: u64,
    /// Ops the peer has confirmed: the sum of its acked seqs across origins.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_confirmed_revision: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_at: Option<i64>,
    /// [`SyncAction::label`], absent when idle.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    /// [`BlockingReason::label`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocking_reason: Option<String>,
    /// Empty unless the caller adds [`Transfers::site_snapshots`] for an allowed client.
    pub sites: Vec<SiteSyncSnapshot>,
}

impl SpaceSyncSnapshot {
    pub fn from_progress(progress: &SpaceProgress, connected: bool) -> Self {
        Self {
            vault_id: progress.vault_id.clone(),
            state: SyncState::of(
                progress.action,
                progress.blocking,
                connected,
                progress.ops_behind,
            ),
            bytes_verified: progress.bytes_verified,
            bytes_needed: progress.bytes_needed,
            blocks_verified: progress.blocks_verified,
            blocks_needed: progress.blocks_needed,
            last_confirmed_revision: (!progress.confirmed.is_empty())
                .then(|| progress.confirmed.values().sum()),
            confirmed_at: progress.confirmed_at,
            current_action: action_label(progress.action),
            blocking_reason: progress.blocking.map(|reason| reason.label().to_string()),
            sites: vec![],
        }
    }
}

/// A device's row in `/v1/sync/progress`: its Spaces, and their totals.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerSyncSnapshot {
    pub device_id: String,
    pub name: String,
    pub state: SyncState,
    pub bytes_verified: u64,
    pub bytes_needed: u64,
    pub blocks_verified: u64,
    pub blocks_needed: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_confirmed_revision: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_at: Option<i64>,
    /// [`SyncAction::label`], absent when idle.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    /// [`BlockingReason::label`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocking_reason: Option<String>,
    pub spaces: Vec<SpaceSyncSnapshot>,
}

impl PeerSyncSnapshot {
    /// Summarises a device from its per-Space rows. The device shows its busiest Space:
    /// transferring, then applying, then blocked.
    pub fn new(
        device_id: String,
        name: String,
        connected: bool,
        spaces: Vec<SpaceSyncSnapshot>,
    ) -> Self {
        let lead = [
            SyncState::Transferring,
            SyncState::Applying,
            SyncState::Blocked,
            SyncState::Connected,
        ]
        .into_iter()
        .find_map(|state| spaces.iter().find(|s| s.state == state));
        let state = match lead {
            _ if !connected => SyncState::Offline,
            Some(space) => space.state,
            None if spaces.is_empty() => SyncState::Connected,
            None => SyncState::Synced,
        };
        let revisions: Vec<i64> = spaces
            .iter()
            .filter_map(|s| s.last_confirmed_revision)
            .collect();
        Self {
            device_id,
            name,
            state,
            bytes_verified: spaces.iter().map(|s| s.bytes_verified).sum(),
            bytes_needed: spaces.iter().map(|s| s.bytes_needed).sum(),
            blocks_verified: spaces.iter().map(|s| s.blocks_verified).sum(),
            blocks_needed: spaces.iter().map(|s| s.blocks_needed).sum(),
            last_confirmed_revision: (!revisions.is_empty()).then(|| revisions.iter().sum()),
            confirmed_at: spaces.iter().filter_map(|s| s.confirmed_at).max(),
            current_action: lead.and_then(|s| s.current_action.clone()),
            blocking_reason: lead.and_then(|s| s.blocking_reason.clone()),
            spaces,
        }
    }
}

/// The body of `/v1/sync/progress` and of the `SyncProgress` client event.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgressSnapshot {
    /// Wall-clock ms.
    pub generated_at: i64,
    pub spaces: Vec<SpaceSyncSnapshot>,
    pub peers: Vec<PeerSyncSnapshot>,
}

// ---------------------------------------------------------------------------------------------
// Outbound scheduling
// ---------------------------------------------------------------------------------------------

/// Outbound frame classes. Control is small and urgent, Meta carries ops and manifests, Data
/// carries pages.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Lane {
    Control,
    Meta,
    Data,
}

impl Lane {
    fn index(self) -> usize {
        self as usize
    }
}

/// Frames of one flow leave in the order they were pushed. Flows share their lane by weight.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct FlowKey {
    /// Interned vault.
    pub vault: u32,
    pub job: u64,
    pub foreground: bool,
}

impl FlowKey {
    fn weight(&self) -> usize {
        if self.foreground {
            FOREGROUND_FLOW_WEIGHT
        } else {
            1
        }
    }
}

/// A serialized frame, length prefix included, so byte accounting is exact.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    pub bytes: Vec<u8>,
    pub flow: FlowKey,
    pub enqueued_ms: u64,
}

impl Frame {
    pub fn new(bytes: Vec<u8>, flow: FlowKey, enqueued_ms: u64) -> Self {
        Self {
            bytes,
            flow,
            enqueued_ms,
        }
    }

    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }
}

/// The control queue is full. The session cannot keep up: close it with
/// [`CloseReason::ControlOverflow`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ControlFull;

impl std::fmt::Display for ControlFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("control queue is full")
    }
}

impl std::error::Error for ControlFull {}

#[derive(Default)]
struct FlowQueue {
    frames: VecDeque<Frame>,
    deficit: usize,
}

/// What sending `frame` costs its flow and its lane. An empty frame still takes a turn on the
/// wire, so it costs one byte: free frames would never use up a deficit, and a stream of them
/// would hold every other flow and lane back for ever.
fn frame_cost(frame: &Frame) -> usize {
    frame.len().max(1)
}

/// Deficit round robin across the flows of one lane.
#[derive(Default)]
struct FlowLane {
    flows: BTreeMap<FlowKey, FlowQueue>,
    /// Backlogged flows in service order. The front flow is being served.
    ring: VecDeque<FlowKey>,
    /// The front flow already got its quantum for this visit.
    credited: bool,
    bytes: usize,
}

impl FlowLane {
    fn push(&mut self, frame: Frame) {
        self.bytes += frame.len();
        let key = frame.flow;
        let flow = self.flows.entry(key).or_default();
        if flow.frames.is_empty() {
            self.ring.push_back(key);
        }
        flow.frames.push_back(frame);
    }

    /// Cost of the frame this lane sends next. Rotates past flows whose deficit cannot cover
    /// their head frame, crediting each as it comes to the front.
    fn head_cost(&mut self) -> Option<usize> {
        loop {
            let key = *self.ring.front()?;
            let flow = self.flows.get_mut(&key)?;
            if !self.credited {
                flow.deficit += key.weight() * DRR_QUANTUM;
                self.credited = true;
            }
            let cost = frame_cost(flow.frames.front()?);
            if cost <= flow.deficit {
                return Some(cost);
            }
            self.ring.rotate_left(1);
            self.credited = false;
        }
    }

    fn pop(&mut self) -> Option<Frame> {
        let cost = self.head_cost()?;
        let key = *self.ring.front()?;
        let flow = self.flows.get_mut(&key)?;
        let frame = flow.frames.pop_front()?;
        flow.deficit -= cost;
        self.bytes -= frame.len();
        if flow.frames.is_empty() {
            // An idle flow keeps no credit.
            self.flows.remove(&key);
            self.ring.pop_front();
            self.credited = false;
        }
        Some(frame)
    }
}

/// Decides which queued frame is written next. Pure and synchronous: [`Outbox`] adds the
/// waiting.
///
/// - Control goes first, but after [`CONTROL_BURST_BYTES`] in a row one Meta or Data frame
///   goes out before more Control.
/// - Meta and Data share the rest by deficit round robin at 3:1, so Data gets at least a
///   quarter of the non-control bytes whenever it is backlogged, and either lane uses the
///   other's share when that one is idle. A frame larger than its lane's credit waits until
///   the credit covers it, so huge Meta frames cannot outrun Data.
/// - Within a lane, flows share by deficit round robin with foreground flows at weight 4.
#[derive(Default)]
pub struct DrrScheduler {
    control: VecDeque<Frame>,
    control_bytes: usize,
    control_burst: usize,
    /// Meta, then Data.
    lanes: [FlowLane; 2],
    deficit: [usize; 2],
    current: usize,
    credited: bool,
}

const LANE_WEIGHTS: [usize; 2] = [META_WEIGHT, DATA_WEIGHT];

impl DrrScheduler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Queues a control frame unless that would exceed [`CONTROL_QUEUE_MAX_BYTES`].
    pub fn try_push_control(&mut self, frame: Frame) -> Result<(), ControlFull> {
        if !self.has_room(Lane::Control, frame.len()) {
            return Err(ControlFull);
        }
        self.control_bytes += frame.len();
        self.control.push_back(frame);
        Ok(())
    }

    /// Queues a frame without checking the lane's cap. Producers check [`Self::has_room`]
    /// first, or reserve through [`Outbox::reserve`].
    pub fn push(&mut self, lane: Lane, frame: Frame) {
        match lane {
            Lane::Control => {
                self.control_bytes += frame.len();
                self.control.push_back(frame);
            }
            Lane::Meta => self.lanes[0].push(frame),
            Lane::Data => self.lanes[1].push(frame),
        }
    }

    /// Whether `bytes` more fit in `lane`. An empty Meta or Data lane takes one frame of any
    /// size.
    pub fn has_room(&self, lane: Lane, bytes: usize) -> bool {
        let queued = self.depths()[lane.index()];
        lane_has_room(lane, queued, bytes)
    }

    /// Bytes queued as `[control, meta, data]`.
    pub fn depths(&self) -> [usize; 3] {
        [self.control_bytes, self.lanes[0].bytes, self.lanes[1].bytes]
    }

    pub fn is_empty(&self) -> bool {
        self.depths() == [0, 0, 0] && self.control.is_empty() && self.bulk_is_empty()
    }

    fn bulk_is_empty(&self) -> bool {
        self.lanes.iter().all(|lane| lane.ring.is_empty())
    }

    /// The next frame to write, with its lane.
    pub fn pop(&mut self) -> Option<(Lane, Frame)> {
        let control_turn = self.control_burst < CONTROL_BURST_BYTES || self.bulk_is_empty();
        if control_turn && let Some(frame) = self.control.pop_front() {
            self.control_bytes -= frame.len();
            // An empty frame still takes a turn, or a stream of them would never yield.
            self.control_burst = self.control_burst.saturating_add(frame.len().max(1));
            return Some((Lane::Control, frame));
        }
        let out = self.pop_bulk()?;
        self.control_burst = 0;
        Some(out)
    }

    fn pop_bulk(&mut self) -> Option<(Lane, Frame)> {
        if self.bulk_is_empty() {
            return None;
        }
        loop {
            let at = self.current;
            let Some(cost) = self.lanes[at].head_cost() else {
                // An idle lane holds no credit, so the other lane takes its share.
                self.current = 1 - at;
                continue;
            };
            if !self.credited {
                self.deficit[at] += LANE_WEIGHTS[at] * DRR_QUANTUM;
                self.credited = true;
            }
            if cost > self.deficit[at] {
                self.current = 1 - at;
                self.credited = false;
                continue;
            }
            self.deficit[at] -= cost;
            let frame = self.lanes[at].pop()?;
            if self.lanes[at].ring.is_empty() {
                // A lane that empties gives up its credit and its turn.
                self.deficit[at] = 0;
                self.current = 1 - at;
                self.credited = false;
            }
            let lane = if at == 0 { Lane::Meta } else { Lane::Data };
            return Some((lane, frame));
        }
    }
}

/// Whether `bytes` more fit in `lane` on top of `queued`. Only Meta and Data take one frame of
/// any size when empty: Control is capped outright.
fn lane_has_room(lane: Lane, queued: usize, bytes: usize) -> bool {
    let total = queued.saturating_add(bytes);
    match lane {
        Lane::Control => total <= CONTROL_QUEUE_MAX_BYTES,
        Lane::Meta => queued == 0 || total <= META_QUEUE_MAX_BYTES,
        Lane::Data => queued == 0 || total <= DATA_QUEUE_MAX_BYTES,
    }
}

/// The outbox was closed: the session is ending.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OutboxClosed;

impl std::fmt::Display for OutboxClosed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("outbox is closed")
    }
}

impl std::error::Error for OutboxClosed {}

struct OutboxState {
    drr: DrrScheduler,
    reserved: [usize; 3],
    closed: bool,
}

struct OutboxShared {
    state: Mutex<OutboxState>,
    /// Wakes the writer.
    readable: Notify,
    /// Wakes producers waiting for room.
    writable: Notify,
}

impl OutboxShared {
    fn release(&self, lane: Lane, bytes: usize) {
        let mut state = self.state.lock().expect("outbox state");
        state.reserved[lane.index()] -= bytes;
        drop(state);
        self.writable.notify_waiters();
    }
}

/// Room held in a lane for one frame. Dropping it unused gives the room back.
pub struct Permit {
    shared: Arc<OutboxShared>,
    lane: Lane,
    bytes: usize,
}

impl Permit {
    pub fn lane(&self) -> Lane {
        self.lane
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.shared.release(self.lane, self.bytes);
        }
    }
}

/// A session's outbound queue: [`DrrScheduler`] shared between the producers and the one
/// writer task. The reader never waits here: it uses [`Outbox::try_push_control`].
#[derive(Clone)]
pub struct Outbox {
    shared: Arc<OutboxShared>,
}

impl Default for Outbox {
    fn default() -> Self {
        Self::new()
    }
}

impl Outbox {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(OutboxShared {
                state: Mutex::new(OutboxState {
                    drr: DrrScheduler::new(),
                    reserved: [0; 3],
                    closed: false,
                }),
                readable: Notify::new(),
                writable: Notify::new(),
            }),
        }
    }

    /// Queues a control frame without waiting. Frames pushed after [`Self::close`] are dropped.
    pub fn try_push_control(&self, frame: Frame) -> Result<(), ControlFull> {
        let mut state = self.shared.state.lock().expect("outbox state");
        if state.closed {
            return Ok(());
        }
        if !lane_has_room(
            Lane::Control,
            state.drr.depths()[0].saturating_add(state.reserved[0]),
            frame.len(),
        ) {
            return Err(ControlFull);
        }
        state.drr.push(Lane::Control, frame);
        drop(state);
        self.shared.readable.notify_one();
        Ok(())
    }

    /// Waits until `lane` has room for `bytes` and holds it. This is the producers'
    /// backpressure: reserve before reading a page or building a frame. An empty Meta or Data
    /// lane takes any one frame, so a reservation larger than the lane's cap waits for the
    /// lane to drain.
    ///
    /// Control has no such allowance. A Control reservation larger than
    /// [`CONTROL_QUEUE_MAX_BYTES`] can never be granted, so it is a control overflow like
    /// [`ControlFull`]: the outbox closes and the call fails, instead of waiting for ever.
    pub async fn reserve(&self, lane: Lane, bytes: usize) -> Result<Permit, OutboxClosed> {
        if lane == Lane::Control && bytes > CONTROL_QUEUE_MAX_BYTES {
            self.close();
            return Err(OutboxClosed);
        }
        loop {
            let notified = self.shared.writable.notified();
            tokio::pin!(notified);
            // Register before checking, so a wakeup between the check and the await is kept.
            notified.as_mut().enable();
            {
                let mut state = self.shared.state.lock().expect("outbox state");
                if state.closed {
                    return Err(OutboxClosed);
                }
                let at = lane.index();
                let held = state.drr.depths()[at].saturating_add(state.reserved[at]);
                if lane_has_room(lane, held, bytes) {
                    state.reserved[at] += bytes;
                    return Ok(Permit {
                        shared: self.shared.clone(),
                        lane,
                        bytes,
                    });
                }
            }
            notified.await;
        }
    }

    /// Queues `frame` in the lane `permit` reserved.
    pub fn push(&self, mut permit: Permit, frame: Frame) {
        let mut state = self.shared.state.lock().expect("outbox state");
        state.reserved[permit.lane.index()] -= permit.bytes;
        permit.bytes = 0;
        if !state.closed {
            state.drr.push(permit.lane, frame);
        }
        drop(state);
        self.shared.readable.notify_one();
        self.shared.writable.notify_waiters();
    }

    /// The next frame to write. `None` once the outbox is closed. Only one task may call this.
    pub async fn next(&self) -> Option<(Lane, Frame)> {
        loop {
            {
                let mut state = self.shared.state.lock().expect("outbox state");
                if state.closed {
                    return None;
                }
                if let Some(out) = state.drr.pop() {
                    drop(state);
                    self.shared.writable.notify_waiters();
                    return Some(out);
                }
            }
            self.shared.readable.notified().await;
        }
    }

    /// Ends the session's output: the writer stops and waiting producers fail.
    pub fn close(&self) {
        self.shared.state.lock().expect("outbox state").closed = true;
        self.shared.readable.notify_one();
        self.shared.writable.notify_waiters();
    }

    pub fn is_closed(&self) -> bool {
        self.shared.state.lock().expect("outbox state").closed
    }

    /// Bytes queued as `[control, meta, data]`.
    pub fn depths(&self) -> [usize; 3] {
        self.shared.state.lock().expect("outbox state").drr.depths()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tear_pbt::prelude::*;

    const Q: usize = DRR_QUANTUM;

    fn hash(n: u64) -> String {
        format!("{n:064x}")
    }

    fn peer(n: u8) -> PeerKey {
        (format!("node-{n}"), u64::from(n) + 1)
    }

    fn job(vault: &str, origin: &str, seq: i64) -> JobId {
        JobId {
            vault_id: vault.into(),
            origin_node: origin.into(),
            origin_seq: seq,
        }
    }

    fn site_op(id: &JobId, site: &str) -> PendingOp {
        PendingOp {
            op: SyncOp {
                vault_id: id.vault_id.clone(),
                origin_node: id.origin_node.clone(),
                origin_seq: id.origin_seq,
                hlc: id.origin_seq,
                kind: OP_SITE_BUNDLE.into(),
                item_key: site.into(),
                payload: json!({"siteKey": site, "epoch": id.origin_seq, "bundle": {}}),
                tombstone: false,
            },
            files: vec![],
        }
    }

    fn hashes(range: std::ops::Range<u64>) -> Vec<String> {
        range.map(hash).collect()
    }

    /// Adds a job for `site` announced by `from` and returns its id.
    fn add(t: &mut Transfers, seq: i64, site: &str, missing: Vec<String>, from: u8) -> JobId {
        let id = job("personal", "node-a", seq);
        t.add_job(id.clone(), site_op(&id, site), missing, &peer(from), 0);
        t.check_invariants().unwrap();
        id
    }

    fn store_all(t: &mut Transfers, plan: &RequestPlan, now_ms: u64) -> Vec<JobId> {
        let mut ready = Vec::new();
        for h in &plan.hashes {
            assert!(t.accepts_block(&plan.vault_id, h));
            ready.extend(t.on_block_stored(&plan.vault_id, h, BLOCK_SIZE, now_ms));
        }
        t.check_invariants().unwrap();
        ready
    }

    // -----------------------------------------------------------------------------------------
    // Capabilities and wire types
    // -----------------------------------------------------------------------------------------

    #[test]
    fn caps_are_the_intersection_and_refs_need_blocks2() {
        let all = LinkCaps::all_caps();
        assert_eq!(all, ["blocks2", "refs1", "prio1", "lineage1"]);
        let both = LinkCaps::negotiate(&all, &all);
        assert!(both.blocks2 && both.refs1 && both.prio1 && both.lineage1);
        assert_eq!(both.names(), all);

        assert_eq!(LinkCaps::negotiate(&all, &[]), LinkCaps::default());
        let no_blocks: Vec<String> = vec!["refs1".into(), "prio1".into()];
        let caps = LinkCaps::negotiate(&all, &no_blocks);
        assert!(!caps.refs1, "refs1 is off without blocks2");
        assert!(caps.prio1 && !caps.blocks2 && !caps.lineage1);
        let unknown: Vec<String> = vec!["blocks2".into(), "blocks9".into()];
        assert_eq!(LinkCaps::negotiate(&all, &unknown).names(), ["blocks2"]);
    }

    #[test]
    fn the_caps_override_keeps_only_known_names() {
        assert!(LinkCaps::parse_override("").is_empty());
        assert!(LinkCaps::parse_override("  ,").is_empty());
        assert_eq!(LinkCaps::parse_override("all"), LinkCaps::all_caps());
        assert_eq!(
            LinkCaps::parse_override("prio1, bogus BLOCKS2"),
            ["blocks2", "prio1"]
        );
    }

    #[test]
    fn wire_types_keep_their_json_shape() {
        let failure: BlockFailure =
            serde_json::from_value(json!({"hash": hash(1), "error": "storage_error"})).unwrap();
        assert_eq!(failure.error, BlockError::StorageError);
        let newer: BlockFailure =
            serde_json::from_value(json!({"hash": hash(1), "error": "quota_exceeded"})).unwrap();
        assert_eq!(newer.error, BlockError::Unknown);
        assert_eq!(
            serde_json::to_value(BlockError::Missing).unwrap(),
            "missing"
        );

        let want: ManifestWant = serde_json::from_value(json!({"root_hash": hash(2)})).unwrap();
        assert_eq!(want.offset, 0);

        let id = job("personal", "node-a", 3);
        let full = serde_json::to_value(WireOp::Full {
            op: site_op(&id, "example.com").op,
        })
        .unwrap();
        assert_eq!(full["form"], "full");
        assert_eq!(full["op"]["originSeq"], 3);
        let refs = serde_json::to_value(WireOp::Refs {
            op: site_op(&id, "example.com").op,
            files: vec![],
        })
        .unwrap();
        assert_eq!(refs["form"], "refs");
        assert!(refs["files"].as_array().unwrap().is_empty());
    }

    #[test]
    fn retry_delays_double_and_stay_under_the_cap() {
        assert_eq!(retry_delay_ms(1, 0), RETRY_BASE_MS);
        assert_eq!(retry_delay_ms(2, 0), 2 * RETRY_BASE_MS);
        for attempt in 0..40 {
            for salt in [0, 1, 63, 64, u64::MAX] {
                let delay = retry_delay_ms(attempt, salt);
                assert!((RETRY_BASE_MS..=RETRY_CAP_MS).contains(&delay));
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Compact ops and manifests
    // -----------------------------------------------------------------------------------------

    fn manifest_of(seed: u64, total_size: u64) -> FileManifest {
        let blocks: Vec<String> = (0..total_size.div_ceil(BLOCK_SIZE as u64))
            .map(|i| {
                blake3::hash(&[seed.to_le_bytes(), i.to_le_bytes()].concat())
                    .to_hex()
                    .to_string()
            })
            .collect();
        FileManifest {
            root_hash: compute_root_hash(&blocks, total_size),
            total_size,
            block_size: BLOCK_SIZE,
            blocks,
        }
    }

    fn bundle_op(manifests: &[FileManifest]) -> SyncOp {
        let files: Vec<Value> = manifests
            .iter()
            .enumerate()
            .map(|(i, m)| {
                json!({
                    "origin": "https://app.example.com",
                    "path": format!("databases/store-{i:03}.sqlite"),
                    "lastModified": 1_765_957_200_000i64 + i as i64,
                    "manifest": m,
                })
            })
            .collect();
        SyncOp {
            vault_id: "personal".into(),
            origin_node: "node-a".into(),
            origin_seq: 7,
            hlc: 99,
            kind: OP_SITE_BUNDLE.into(),
            item_key: "example.com".into(),
            payload: json!({
                "siteKey": "example.com",
                "epoch": 4,
                "nodeId": "node-a",
                "parentEpoch": 3,
                "parentNodeId": "node-a",
                "device": "laptop",
                "bundle": {
                    "cookies": [],
                    "origins": [{"origin": "https://app.example.com", "opfsFileCount": files.len()}],
                    "opfsManifests": files,
                },
            }),
            tombstone: false,
        }
    }

    fn refs_of(op: &SyncOp) -> (SyncOp, Vec<OpfsRef>) {
        match compact_site_op(op) {
            WireOp::Refs { op, files } => (op, files),
            WireOp::Full { .. } => panic!("expected a compact op"),
        }
    }

    /// Serves every manifest request `asm` has for `from` out of `source`, in `segment` block
    /// segments, and returns the completed manifests.
    fn serve_manifests(
        asm: &mut ManifestAssembler,
        from: &PeerKey,
        source: &HashMap<String, FileManifest>,
        segment: usize,
        now_ms: u64,
    ) -> HashMap<String, FileManifest> {
        let mut done = HashMap::new();
        while let Some(plan) = asm.next_request(from, now_ms) {
            assert!(plan.wants.len() <= MANIFEST_REQUEST_MAX_WANTS);
            for want in &plan.wants {
                for seg in segment_manifest(&source[&want.root_hash], want.offset, segment) {
                    let last = seg.last;
                    match asm.on_segment(from, plan.request_id, &plan.vault_id, seg, now_ms) {
                        ManifestOutcome::Progress => assert!(!last),
                        ManifestOutcome::Complete { manifest, waiters } => {
                            assert!(last && !waiters.is_empty());
                            done.insert(manifest.root_hash.clone(), manifest);
                        }
                        other => panic!("unexpected outcome {other:?}"),
                    }
                }
            }
            assert!(
                asm.on_request_done(from, plan.request_id, now_ms)
                    .is_empty()
            );
        }
        done
    }

    #[test]
    fn only_well_formed_site_bundles_are_compacted() {
        let manifest = manifest_of(1, 3 * BLOCK_SIZE as u64 + 5);
        let op = bundle_op(std::slice::from_ref(&manifest));
        let (compact, files) = refs_of(&op);
        assert!(compact.payload.pointer("/bundle/opfsManifests").is_none());
        assert_eq!(
            compact.payload["bundle"]["origins"],
            op.payload["bundle"]["origins"]
        );
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].root_hash, manifest.root_hash);
        assert_eq!(files[0].size, manifest.total_size);

        let mut other = op.clone();
        other.kind = "tabs_snapshot".into();
        assert!(matches!(compact_site_op(&other), WireOp::Full { .. }));
        let empty = bundle_op(&[]);
        assert!(matches!(compact_site_op(&empty), WireOp::Full { .. }));
        // A manifest the receiver could not verify travels whole.
        let mut lying = manifest.clone();
        lying.blocks.reverse();
        assert!(matches!(
            compact_site_op(&bundle_op(&[lying])),
            WireOp::Full { .. }
        ));
    }

    #[test]
    fn owned_wire_ops_reuse_origin_storage_and_preserve_wire_format() {
        let manifest = manifest_of(1, 3 * BLOCK_SIZE as u64 + 5);
        let mut invalid = manifest.clone();
        invalid.blocks.reverse();
        for op in [
            bundle_op(&[]),
            bundle_op(&[manifest]),
            bundle_op(&[invalid]),
        ] {
            let expected = serde_json::to_vec(&compact_site_op(&op)).unwrap();
            let origins = op.payload["bundle"]["origins"].as_array().unwrap().as_ptr();
            let wire = into_wire_op(op);
            assert_eq!(serde_json::to_vec(&wire).unwrap(), expected);
            assert_eq!(
                wire.op().payload["bundle"]["origins"]
                    .as_array()
                    .unwrap()
                    .as_ptr(),
                origins
            );
        }
    }

    #[test]
    fn reconstruction_needs_matching_verified_manifests() {
        let manifest = manifest_of(1, 2 * BLOCK_SIZE as u64);
        let op = bundle_op(std::slice::from_ref(&manifest));
        let (compact, files) = refs_of(&op);
        let known = HashMap::from([(manifest.root_hash.clone(), manifest.clone())]);
        let rebuilt = reconstruct_site_op(&compact, &files, &known).unwrap();
        assert_eq!(rebuilt.payload, op.payload);
        assert_eq!(
            PendingOp::from(compact_site_op(&op))
                .canonical(&known)
                .unwrap()
                .payload,
            op.payload
        );

        assert!(reconstruct_site_op(&compact, &files, &HashMap::new()).is_err());
        let mut wrong_size = files.clone();
        wrong_size[0].size += 1;
        assert!(reconstruct_site_op(&compact, &wrong_size, &known).is_err());
        // A manifest filed under another file's root.
        let impostor = manifest_of(2, 2 * BLOCK_SIZE as u64);
        let swapped = HashMap::from([(manifest.root_hash.clone(), impostor)]);
        assert!(reconstruct_site_op(&compact, &files, &swapped).is_err());
        let mut reordered = manifest.clone();
        reordered.blocks.reverse();
        let tampered = HashMap::from([(manifest.root_hash.clone(), reordered)]);
        assert!(reconstruct_site_op(&compact, &files, &tampered).is_err());
        // The canonical op is not a valid compact op.
        assert!(reconstruct_site_op(&op, &files, &known).is_err());
    }

    #[test]
    fn segments_cover_the_manifest_from_any_offset() {
        let manifest = manifest_of(3, 10 * BLOCK_SIZE as u64);
        let all = segment_manifest(&manifest, 0, 4);
        assert_eq!(
            all.iter().map(|s| s.blocks.len()).collect::<Vec<_>>(),
            [4, 4, 2]
        );
        assert_eq!(all.iter().map(|s| s.offset).collect::<Vec<_>>(), [0, 4, 8]);
        assert_eq!(
            all.iter().map(|s| s.last).collect::<Vec<_>>(),
            [false, false, true]
        );
        assert_eq!(segment_manifest(&manifest, 0, 0).len(), 1);
        let tail = segment_manifest(&manifest, 7, 4);
        assert_eq!(tail[0].offset, 7);
        assert_eq!(tail[0].blocks, manifest.blocks[7..]);
        let at_end = segment_manifest(&manifest, 10, 4);
        assert!(at_end.len() == 1 && at_end[0].last && at_end[0].blocks.is_empty());
        assert!(segment_manifest(&manifest, 11, 4).is_empty());
        let empty = segment_manifest(&manifest_of(4, 0), 0, 4);
        assert!(empty.len() == 1 && empty[0].last && empty[0].blocks.is_empty());
    }

    #[test]
    fn a_354_file_site_compacts_under_100_kb_and_reassembles() {
        // 354 files and 78,283 pages, one of them an 11,072 page database.
        let mut pages: Vec<u64> = (0..353u64).map(|i| 190 + u64::from(i < 141)).collect();
        pages.insert(17, 11_072);
        assert_eq!(pages.len(), 354);
        assert_eq!(pages.iter().sum::<u64>(), 78_283);
        let manifests: Vec<FileManifest> = pages
            .iter()
            .enumerate()
            .map(|(i, n)| manifest_of(i as u64, n * BLOCK_SIZE as u64 - 100))
            .collect();
        let op = bundle_op(&manifests);
        let canonical = serde_json::to_vec(&WireOp::Full { op: op.clone() }).unwrap();
        assert!(canonical.len() > 5_000_000, "the canonical op is megabytes");

        let wire = compact_site_op(&op);
        let compact = serde_json::to_vec(&wire).unwrap();
        assert!(
            compact.len() < 100_000,
            "compact op is {} bytes",
            compact.len()
        );
        let pending = PendingOp::from(serde_json::from_slice::<WireOp>(&compact).unwrap());
        assert_eq!(pending.files.len(), 354);
        assert_eq!(pending.site_key(), Some("example.com"));
        assert_eq!(pending.epoch(), 4);

        let source: HashMap<String, FileManifest> = manifests
            .iter()
            .map(|m| (m.root_hash.clone(), m.clone()))
            .collect();
        let big = &manifests[17];
        let segments = segment_manifest(big, 0, MANIFEST_SEGMENT_BLOCKS);
        assert_eq!(segments.len(), 22);
        let largest = segments
            .iter()
            .map(|s| serde_json::to_vec(s).unwrap().len())
            .max()
            .unwrap();
        assert!(largest < 40_000, "a segment is {largest} bytes");

        let mut asm = ManifestAssembler::new();
        let from = peer(1);
        for file in &pending.files {
            asm.want(
                "personal",
                &file.root_hash,
                file.size,
                pending.job_id(),
                &from,
            )
            .unwrap();
        }
        assert_eq!(asm.pending("personal"), 354);
        let assembled = serve_manifests(&mut asm, &from, &source, MANIFEST_SEGMENT_BLOCKS, 0);
        assert!(asm.is_idle());
        assert_eq!(asm.counters().resolved, 354);
        assert_eq!(assembled[&big.root_hash].blocks.len(), 11_072);
        assert_eq!(assembled, source);

        let rebuilt = pending.canonical(&assembled).unwrap();
        assert_eq!(rebuilt.payload, op.payload);
        assert_eq!(
            crate::bundles::bundle_op_blocks(&rebuilt).unwrap().len(),
            78_283
        );
    }

    fn wanted(asm: &mut ManifestAssembler, manifest: &FileManifest, waiter: i64, from: u8) {
        asm.want(
            "personal",
            &manifest.root_hash,
            manifest.total_size,
            job("personal", "node-a", waiter),
            &peer(from),
        )
        .unwrap();
    }

    #[test]
    fn one_fetch_serves_every_op_that_references_the_manifest() {
        let manifest = manifest_of(5, 6 * BLOCK_SIZE as u64);
        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &manifest, 1, 1);
        wanted(&mut asm, &manifest, 2, 1);
        let plan = asm.next_request(&peer(1), 0).unwrap();
        assert_eq!(plan.wants.len(), 1);
        assert!(asm.next_request(&peer(1), 0).is_none(), "already in flight");
        let mut outcome = ManifestOutcome::Ignored;
        for seg in segment_manifest(&manifest, 0, 4) {
            outcome = asm.on_segment(&peer(1), plan.request_id, "personal", seg, 0);
        }
        let ManifestOutcome::Complete {
            manifest: got,
            waiters,
        } = outcome
        else {
            panic!("expected completion, got {outcome:?}");
        };
        assert_eq!(got, manifest);
        assert_eq!(
            waiters,
            [job("personal", "node-a", 1), job("personal", "node-a", 2)]
        );
        assert!(asm.is_idle());
        // A root's size is fixed by its hash.
        wanted(&mut asm, &manifest, 3, 1);
        let conflict = asm.want(
            "personal",
            &manifest.root_hash,
            manifest.total_size + 1,
            job("personal", "node-a", 4),
            &peer(1),
        );
        assert!(conflict.is_err());
        assert!(
            asm.want(
                "personal",
                "nope",
                1,
                job("personal", "node-a", 5),
                &peer(1)
            )
            .is_err()
        );
        let huge = (MAX_MANIFEST_BLOCKS as u64 + 1) * BLOCK_SIZE as u64;
        assert!(
            asm.want(
                "personal",
                &hash(9),
                huge,
                job("personal", "node-a", 6),
                &peer(1)
            )
            .is_err()
        );
    }

    #[test]
    fn a_missing_manifest_falls_back_to_the_canonical_op() {
        let manifest = manifest_of(6, 3 * BLOCK_SIZE as u64);
        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &manifest, 1, 1);
        let plan = asm.next_request(&peer(1), 0).unwrap();
        let failure = ManifestFailure {
            root_hash: manifest.root_hash.clone(),
            error: BlockError::Missing,
        };
        // Another peer's reply, or another request's, changes nothing.
        assert_eq!(
            asm.on_failure(&peer(2), plan.request_id, "personal", &failure, 0),
            ManifestOutcome::Ignored
        );
        assert_eq!(
            asm.on_failure(&peer(1), plan.request_id + 1, "personal", &failure, 0),
            ManifestOutcome::Ignored
        );
        assert_eq!(
            asm.on_failure(&peer(1), plan.request_id, "personal", &failure, 0),
            ManifestOutcome::Fallback {
                error: BlockError::Missing,
                waiters: vec![job("personal", "node-a", 1)],
            }
        );
        assert!(asm.is_idle());

        // A response that ends without mentioning a manifest means the same.
        wanted(&mut asm, &manifest, 2, 1);
        let plan = asm.next_request(&peer(1), 0).unwrap();
        let outcomes = asm.on_request_done(&peer(1), plan.request_id, 0);
        assert!(matches!(
            outcomes.as_slice(),
            [ManifestOutcome::Fallback {
                error: BlockError::Missing,
                ..
            }]
        ));
        assert_eq!(asm.counters().protocol_violations, 1);
        assert!(asm.is_idle());
    }

    #[test]
    fn a_stalled_manifest_times_out_and_resumes_where_it_stopped() {
        let manifest = manifest_of(7, 10 * BLOCK_SIZE as u64);
        let segments = segment_manifest(&manifest, 0, 4);
        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &manifest, 1, 1);
        wanted(&mut asm, &manifest, 1, 2);
        let plan = asm.next_request(&peer(1), 0).unwrap();
        assert_eq!(plan.deadline_ms, MANIFEST_REQUEST_DEADLINE_MS);
        let first = asm.on_segment(
            &peer(1),
            plan.request_id,
            "personal",
            segments[0].clone(),
            5_000,
        );
        assert_eq!(first, ManifestOutcome::Progress);
        // Progress moved the deadline.
        assert_eq!(
            asm.next_deadline_ms(),
            Some(5_000 + MANIFEST_REQUEST_DEADLINE_MS)
        );
        assert_eq!(asm.on_deadline(24_999), ManifestTimeouts::default());
        let timeouts = asm.on_deadline(25_000);
        assert_eq!(timeouts.cancels, [(peer(1), plan.request_id)]);
        assert!(timeouts.fallbacks.is_empty());
        // The late rest of the old response is ignored.
        let late = asm.on_segment(
            &peer(1),
            plan.request_id,
            "personal",
            segments[1].clone(),
            25_001,
        );
        assert_eq!(late, ManifestOutcome::Ignored);
        assert!(
            asm.next_request(&peer(2), 25_001).is_none(),
            "still backing off"
        );
        let retry_at = asm.next_deadline_ms().unwrap();
        assert!(retry_at > 25_000 && retry_at <= 25_000 + RETRY_CAP_MS);
        let retry = asm.next_request(&peer(2), retry_at).unwrap();
        assert_eq!(
            retry.wants[0].offset, 4,
            "resumes after the assembled blocks"
        );

        // The session ends mid-response: the other source continues at once.
        let second = asm.on_segment(
            &peer(2),
            retry.request_id,
            "personal",
            segments[1].clone(),
            retry_at,
        );
        assert_eq!(second, ManifestOutcome::Progress);
        asm.on_peer_gone(&peer(2), retry_at);
        let resumed = asm.next_request(&peer(1), retry_at).unwrap();
        assert_eq!(resumed.wants[0].offset, 8);
        let done = asm.on_segment(
            &peer(1),
            resumed.request_id,
            "personal",
            segments[2].clone(),
            retry_at,
        );
        assert!(matches!(done, ManifestOutcome::Complete { manifest: m, .. } if m == manifest));
    }

    #[test]
    fn a_manifest_that_keeps_failing_ends_in_a_fallback() {
        let manifest = manifest_of(8, 2 * BLOCK_SIZE as u64);
        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &manifest, 1, 1);
        let busy = ManifestFailure {
            root_hash: manifest.root_hash.clone(),
            error: BlockError::Busy,
        };
        let mut now = 0;
        for attempt in 1..=RETRY_MAX_ATTEMPTS {
            let plan = asm.next_request(&peer(1), now).unwrap();
            match asm.on_failure(&peer(1), plan.request_id, "personal", &busy, now) {
                ManifestOutcome::Retry { retry_at_ms, .. } => {
                    assert!(attempt < RETRY_MAX_ATTEMPTS);
                    assert!(retry_at_ms > now && retry_at_ms <= now + RETRY_CAP_MS);
                    assert!(asm.next_request(&peer(1), retry_at_ms - 1).is_none());
                    now = retry_at_ms;
                }
                ManifestOutcome::Fallback { error, waiters } => {
                    assert_eq!(attempt, RETRY_MAX_ATTEMPTS);
                    assert_eq!(error, BlockError::Busy);
                    assert_eq!(waiters, [job("personal", "node-a", 1)]);
                }
                other => panic!("unexpected outcome {other:?}"),
            }
        }
        assert!(asm.is_idle());
    }

    /// Before the fix one peer answering `Missing` or `Unauthorized` ended the fetch and sent
    /// every waiter to an `OpRequest`, though another connected peer had the manifest.
    #[test]
    fn a_manifest_one_peer_lacks_is_fetched_from_the_next_source() {
        let manifest = manifest_of(12, 6 * BLOCK_SIZE as u64);
        let segments = segment_manifest(&manifest, 0, 4);
        let failure = |error| ManifestFailure {
            root_hash: manifest.root_hash.clone(),
            error,
        };
        let mut asm = ManifestAssembler::new();
        for from in [1, 2, 3] {
            wanted(&mut asm, &manifest, 1, from);
        }
        let first = asm.next_request(&peer(1), 0).unwrap();
        let partial = asm.on_segment(
            &peer(1),
            first.request_id,
            "personal",
            segments[0].clone(),
            10,
        );
        assert_eq!(partial, ManifestOutcome::Progress);
        assert_eq!(
            asm.on_failure(
                &peer(1),
                first.request_id,
                "personal",
                &failure(BlockError::Missing),
                20
            ),
            ManifestOutcome::Retry {
                error: BlockError::Missing,
                retry_at_ms: 20,
            },
            "another source can be asked at once"
        );
        assert_eq!(asm.pending("personal"), 1);
        assert_eq!(asm.next_deadline_ms(), Some(20));
        assert!(
            asm.next_request(&peer(1), 20).is_none(),
            "the peer that lacks it is no longer a source"
        );

        // The second source refuses too; the third still has it.
        let second = asm.next_request(&peer(2), 20).unwrap();
        assert_eq!(second.wants[0].offset, 4, "the assembled blocks are kept");
        assert!(matches!(
            asm.on_failure(
                &peer(2),
                second.request_id,
                "personal",
                &failure(BlockError::Unauthorized),
                30
            ),
            ManifestOutcome::Retry {
                error: BlockError::Unauthorized,
                retry_at_ms: 30,
            }
        ));
        let third = asm.next_request(&peer(3), 30).unwrap();
        let done = asm.on_segment(
            &peer(3),
            third.request_id,
            "personal",
            segments[1].clone(),
            40,
        );
        assert!(matches!(done, ManifestOutcome::Complete { manifest: m, .. } if m == manifest));
        assert!(asm.is_idle());
        assert_eq!(
            (asm.counters().failed, asm.counters().resolved),
            (0, 1),
            "no fallback while a source remained"
        );

        // Only when every source has refused does the fetch fall back.
        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &manifest, 1, 1);
        wanted(&mut asm, &manifest, 2, 2);
        let first = asm.next_request(&peer(1), 0).unwrap();
        assert!(matches!(
            asm.on_request_done(&peer(1), first.request_id, 0)
                .as_slice(),
            [ManifestOutcome::Retry {
                error: BlockError::Missing,
                ..
            }]
        ));
        let second = asm.next_request(&peer(2), 0).unwrap();
        assert_eq!(
            asm.on_failure(
                &peer(2),
                second.request_id,
                "personal",
                &failure(BlockError::Missing),
                0
            ),
            ManifestOutcome::Fallback {
                error: BlockError::Missing,
                waiters: vec![job("personal", "node-a", 1), job("personal", "node-a", 2)],
            }
        );
        assert!(asm.is_idle());
        assert_eq!(asm.counters().failed, 1);
    }

    /// Before the fix a retry could go straight back to the peer that had just answered
    /// `Busy`, sent a corrupt manifest or timed out, while an idle source stood by.
    #[test]
    fn a_manifest_retry_prefers_a_peer_other_than_the_one_that_failed() {
        let manifest = manifest_of(13, 2 * BLOCK_SIZE as u64);
        let busy = ManifestFailure {
            root_hash: manifest.root_hash.clone(),
            error: BlockError::Busy,
        };
        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &manifest, 1, 1);
        wanted(&mut asm, &manifest, 1, 2);
        let first = asm.next_request(&peer(1), 0).unwrap();
        let ManifestOutcome::Retry { retry_at_ms, .. } =
            asm.on_failure(&peer(1), first.request_id, "personal", &busy, 0)
        else {
            panic!("expected a retry");
        };
        assert!(retry_at_ms > 0, "a busy peer costs a backoff");
        assert!(
            asm.next_request(&peer(2), retry_at_ms - 1).is_none(),
            "still backing off"
        );
        assert!(
            asm.next_request(&peer(1), retry_at_ms).is_none(),
            "the busy peer is skipped while another source exists"
        );
        let second = asm.next_request(&peer(2), retry_at_ms).unwrap();

        // Now peer 2 is the one that failed: the retry goes back to peer 1.
        let mut bad = segment_manifest(&manifest, 0, 0).remove(0);
        bad.blocks.swap(0, 1);
        let ManifestOutcome::Retry {
            error,
            retry_at_ms: again_at,
        } = asm.on_segment(&peer(2), second.request_id, "personal", bad, retry_at_ms)
        else {
            panic!("expected a retry");
        };
        assert_eq!(error, BlockError::Corrupt);
        assert!(asm.next_request(&peer(2), again_at).is_none());
        let third = asm.next_request(&peer(1), again_at).unwrap();

        // A deadline counts against the peer that missed it, too.
        let timeouts = asm.on_deadline(third.deadline_ms);
        assert_eq!(timeouts.cancels, [(peer(1), third.request_id)]);
        let after = asm.next_deadline_ms().unwrap();
        assert!(asm.next_request(&peer(1), after).is_none());
        // With the other source gone, the peer that failed last is the only choice left.
        asm.on_peer_gone(&peer(2), after);
        let fourth = asm.next_request(&peer(1), after).unwrap();
        let done = asm.on_segment(
            &peer(1),
            fourth.request_id,
            "personal",
            segment_manifest(&manifest, 0, 0).remove(0),
            after,
        );
        assert!(matches!(done, ManifestOutcome::Complete { .. }));
        assert!(asm.is_idle());
    }

    /// Before the fix a fetch whose every source had disconnected stayed in the assembler for
    /// ever, partial blocks and all: nothing could request it and no deadline covered it.
    #[test]
    fn a_manifest_with_no_source_left_is_dropped_after_a_grace_period() {
        let manifest = manifest_of(14, 10 * BLOCK_SIZE as u64);
        let other = manifest_of(15, BLOCK_SIZE as u64);
        let segments = segment_manifest(&manifest, 0, 4);
        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &manifest, 1, 1);
        wanted(&mut asm, &manifest, 2, 1);
        wanted(&mut asm, &other, 1, 1);
        let plan = asm.next_request(&peer(1), 0).unwrap();
        assert_eq!(plan.wants.len(), 2);
        let root = manifest.root_hash.clone();
        let partial = asm.on_segment(
            &peer(1),
            plan.request_id,
            "personal",
            segments[0].clone(),
            100,
        );
        assert_eq!(partial, ManifestOutcome::Progress);

        asm.on_peer_gone(&peer(1), 1_000);
        assert_eq!(asm.pending("personal"), 2);
        let expires = 1_000 + MANIFEST_ORPHAN_GRACE_MS;
        assert_eq!(asm.next_deadline_ms(), Some(expires));
        assert_eq!(asm.on_deadline(expires - 1), ManifestTimeouts::default());

        // The peer reconnects in time and references one manifest again: that fetch resumes
        // where it stopped, the other one is dropped when its grace ends.
        let back: PeerKey = (peer(1).0, 50);
        asm.want(
            "personal",
            &root,
            manifest.total_size,
            job("personal", "node-a", 1),
            &back,
        )
        .unwrap();
        let timeouts = asm.on_deadline(expires);
        assert!(timeouts.cancels.is_empty());
        assert_eq!(timeouts.fallbacks, [job("personal", "node-a", 1)]);
        assert_eq!(asm.pending("personal"), 1);
        assert_eq!(asm.counters().failed, 1);
        let resumed = asm.next_request(&back, expires).unwrap();
        assert_eq!(
            resumed.wants,
            [ManifestWant {
                root_hash: root,
                offset: 4
            }]
        );

        // It disconnects again and never returns: every waiter is reported once, and nothing
        // is left behind.
        asm.on_peer_gone(&back, expires + 5);
        let gone_at = expires + 5 + MANIFEST_ORPHAN_GRACE_MS;
        assert_eq!(asm.next_deadline_ms(), Some(gone_at));
        let timeouts = asm.on_deadline(gone_at);
        assert_eq!(
            timeouts.fallbacks,
            [job("personal", "node-a", 1), job("personal", "node-a", 2)]
        );
        assert!(asm.is_idle());
        assert_eq!(asm.next_deadline_ms(), None);
        assert_eq!(asm.counters().failed, 2);
    }

    #[test]
    fn cancelling_the_last_waiter_cancels_the_request() {
        let a = manifest_of(9, BLOCK_SIZE as u64);
        let b = manifest_of(10, BLOCK_SIZE as u64);
        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &a, 1, 1);
        wanted(&mut asm, &b, 1, 1);
        wanted(&mut asm, &b, 2, 1);
        let plan = asm.next_request(&peer(1), 0).unwrap();
        assert_eq!(plan.wants.len(), 2);
        assert!(asm.cancel_waiter(&job("personal", "node-a", 1)).is_empty());
        assert_eq!(asm.pending("personal"), 1, "job 2 still wants b");
        assert_eq!(
            asm.cancel_waiter(&job("personal", "node-a", 2)),
            [(peer(1), plan.request_id)]
        );
        assert!(asm.is_idle());
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct FileCase {
        #[arbitrary(with = gens::u64_range(0..=9 * BLOCK_SIZE as u64))]
        size: u64,
        #[arbitrary(with = gens::u64_range(0..=2))]
        content: u64,
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct RoundTrip {
        #[arbitrary(with = gens::vec(FileCase::arbitrary(), 1..=6))]
        files: Vec<FileCase>,
        #[arbitrary(with = gens::usize_range(1..=5))]
        segment: usize,
        /// Segments the first peer delivers before its session ends.
        #[arbitrary(with = gens::usize_range(0..=12))]
        cut: usize,
    }

    /// Any site bundle survives compaction, a manifest fetch interrupted at any segment and
    /// resumed from another peer, and reconstruction.
    #[tear_pbt::test(runs = 150)]
    fn compact_ops_round_trip_through_the_assembler(case: RoundTrip) {
        let manifests: Vec<FileManifest> = case
            .files
            .iter()
            .map(|f| manifest_of(f.content, f.size))
            .collect();
        let op = bundle_op(&manifests);
        let (compact, files) = refs_of(&op);
        prop_assert!(compact.payload.pointer("/bundle/opfsManifests").is_none());
        let source: HashMap<String, FileManifest> = manifests
            .iter()
            .map(|m| (m.root_hash.clone(), m.clone()))
            .collect();

        let mut asm = ManifestAssembler::new();
        let id = JobId::of(&compact);
        for file in &files {
            for from in [1, 2] {
                asm.want(
                    "personal",
                    &file.root_hash,
                    file.size,
                    id.clone(),
                    &peer(from),
                )
                .unwrap();
            }
        }
        prop_assert_eq!(asm.pending("personal"), source.len());

        // The first peer's session ends after `cut` segments.
        let mut assembled = HashMap::new();
        let mut budget = case.cut;
        'first: while let Some(plan) = asm.next_request(&peer(1), 0) {
            for want in &plan.wants {
                for seg in segment_manifest(&source[&want.root_hash], want.offset, case.segment) {
                    if budget == 0 {
                        break 'first;
                    }
                    budget -= 1;
                    if let ManifestOutcome::Complete { manifest, .. } =
                        asm.on_segment(&peer(1), plan.request_id, "personal", seg, 0)
                    {
                        assembled.insert(manifest.root_hash.clone(), manifest);
                    }
                }
            }
            asm.on_request_done(&peer(1), plan.request_id, 0);
        }
        asm.on_peer_gone(&peer(1), 0);
        assembled.extend(serve_manifests(
            &mut asm,
            &peer(2),
            &source,
            case.segment,
            0,
        ));
        prop_assert!(asm.is_idle());
        prop_assert_eq!(&assembled, &source);

        let rebuilt = reconstruct_site_op(&compact, &files, &assembled).unwrap();
        prop_assert_eq!(&rebuilt.payload, &op.payload);
        prop_assert_eq!(
            crate::bundles::bundle_op_blocks(&rebuilt).unwrap(),
            crate::bundles::bundle_op_blocks(&op).unwrap()
        );
    }

    #[derive(Clone, Copy, Debug, Arbitrary)]
    enum Tamper {
        FlipHash,
        DropBlock,
        ExtraBlock,
        SwapBlocks,
        SwapSegments,
        WrongTotalSize,
        WrongBlockSize,
        WrongOffset,
        UppercaseHash,
        ShortHash,
        EarlyLast,
        NeverLast,
        DropLastSegment,
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct TamperCase {
        #[arbitrary(with = gens::u64_range(1..=12 * BLOCK_SIZE as u64))]
        size: u64,
        #[arbitrary(with = gens::usize_range(1..=4))]
        segment: usize,
        tamper: Tamper,
        at: usize,
        index: usize,
    }

    /// Applies `tamper` to one segment. Returns false when it changed nothing.
    fn tamper_with(segments: &mut Vec<ManifestSegment>, case: &TamperCase) -> bool {
        let before = segments.clone();
        let at = case.at % segments.len();
        let seg = &mut segments[at];
        let index = case.index % seg.blocks.len().max(1);
        match case.tamper {
            Tamper::FlipHash if !seg.blocks.is_empty() => seg.blocks[index] = hash(u64::MAX),
            Tamper::DropBlock if !seg.blocks.is_empty() => {
                seg.blocks.remove(index);
            }
            Tamper::ExtraBlock => seg.blocks.insert(index, hash(7)),
            Tamper::SwapBlocks if seg.blocks.len() > 1 => {
                let other = (index + 1) % seg.blocks.len();
                seg.blocks.swap(index, other)
            }
            Tamper::SwapSegments if before.len() > 1 => segments.swap(at, (at + 1) % before.len()),
            Tamper::WrongTotalSize => seg.total_size += 1,
            Tamper::WrongBlockSize => seg.block_size *= 2,
            Tamper::WrongOffset => seg.offset += 1,
            Tamper::UppercaseHash if !seg.blocks.is_empty() => {
                seg.blocks[index] = seg.blocks[index].to_uppercase()
            }
            Tamper::ShortHash if !seg.blocks.is_empty() => {
                seg.blocks[index].pop();
            }
            Tamper::EarlyLast => seg.last = true,
            Tamper::NeverLast => segments.last_mut().expect("segments").last = false,
            Tamper::DropLastSegment => {
                segments.pop();
            }
            _ => {}
        }
        *segments != before
    }

    /// A tampered manifest response is never accepted, the fetch stays recoverable, and an
    /// honest retry still completes with the right manifest.
    #[tear_pbt::test(runs = 400)]
    fn a_tampered_manifest_response_is_never_accepted(case: TamperCase) {
        let manifest = manifest_of(11, case.size);
        let mut segments = segment_manifest(&manifest, 0, case.segment);
        tear_pbt::assume!(tamper_with(&mut segments, &case));

        let mut asm = ManifestAssembler::new();
        wanted(&mut asm, &manifest, 1, 1);
        let plan = asm.next_request(&peer(1), 0).unwrap();
        let mut outcomes: Vec<ManifestOutcome> = segments
            .into_iter()
            .map(|seg| asm.on_segment(&peer(1), plan.request_id, "personal", seg, 0))
            .collect();
        outcomes.extend(asm.on_request_done(&peer(1), plan.request_id, 0));
        prop_assert!(
            !outcomes
                .iter()
                .any(|o| matches!(o, ManifestOutcome::Complete { .. })),
            "accepted a tampered response: {outcomes:?}"
        );
        let rejection = outcomes
            .iter()
            .find(|o| !matches!(o, ManifestOutcome::Progress | ManifestOutcome::Ignored));
        match rejection {
            // The response ended without the manifest: ask for the canonical op.
            Some(ManifestOutcome::Fallback { error, waiters }) => {
                prop_assert_eq!(*error, BlockError::Missing);
                prop_assert_eq!(waiters.len(), 1);
                prop_assert!(asm.is_idle());
            }
            Some(ManifestOutcome::Retry { error, retry_at_ms }) => {
                prop_assert!(matches!(error, BlockError::Invalid | BlockError::Corrupt));
                prop_assert!(*retry_at_ms <= RETRY_CAP_MS);
                let retry = asm.next_request(&peer(1), *retry_at_ms).unwrap();
                prop_assert_eq!(
                    retry.wants[0].offset,
                    0,
                    "nothing from a bad response is kept"
                );
                // An honest response to the retry completes.
                let mut done = None;
                for seg in segment_manifest(&manifest, 0, case.segment) {
                    if let ManifestOutcome::Complete { manifest, .. } =
                        asm.on_segment(&peer(1), retry.request_id, "personal", seg, *retry_at_ms)
                    {
                        done = Some(manifest);
                    }
                }
                prop_assert_eq!(done.as_ref(), Some(&manifest));
                prop_assert!(asm.is_idle());
            }
            other => prop_assert!(false, "tampering went unnoticed: {other:?}"),
        }
    }

    // -----------------------------------------------------------------------------------------
    // Block scheduler
    // -----------------------------------------------------------------------------------------

    #[test]
    fn each_page_is_requested_once_however_many_peers_announce_it() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..3), 1);
        let again = t.add_job(
            id.clone(),
            site_op(&id, "example.com"),
            hashes(0..3),
            &peer(2),
            0,
        );
        assert_eq!(again.state, JobState::Fetching);
        assert!(again.superseded.is_empty());

        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(plan.vault_id, "personal");
        assert_eq!(plan.hashes, hashes(0..3));
        assert_eq!(plan.priority, 0);
        assert_eq!(plan.deadline_ms, BLOCK_REQUEST_DEADLINE_MS);
        assert_eq!(plan.max_bytes as usize, 3 * BLOCK_SIZE);
        assert!(t.next_request(&peer(2), usize::MAX, 0).is_none());
        assert_eq!(t.inflight_hashes("personal").len(), 3);
        assert!(t.needed_hashes("personal").is_empty());

        assert!(
            t.on_block_stored("personal", &hash(0), BLOCK_SIZE, 1)
                .is_empty()
        );
        assert!(
            t.on_block_stored("personal", &hash(1), BLOCK_SIZE, 2)
                .is_empty()
        );
        assert_eq!(
            t.on_block_stored("personal", &hash(2), 100, 3),
            std::slice::from_ref(&id)
        );
        t.check_invariants().unwrap();
        assert_eq!(t.job_state(&id), JobState::Ready);
        assert!(t.outstanding_requests().is_empty());
        t.on_request_done(&peer(1), plan.request_id, 4);

        let progress = t.job_progress(&id).unwrap();
        assert_eq!(progress.action, SyncAction::Applying);
        assert_eq!(progress.bytes_verified, 2 * BLOCK_SIZE as u64 + 100);
        assert_eq!(progress.bytes_needed, progress.bytes_verified);
        assert_eq!(t.depths("personal", 10).oldest_ready_job_age_ms, 7);
        assert_eq!(t.pending(&id).unwrap().site_key(), Some("example.com"));
        assert!(t.finish_job(&id).is_some());
        assert_eq!(t.job_state(&id), JobState::Unknown);
        let counters = t.counters("personal");
        assert_eq!(counters.pages_requested, 3);
        assert_eq!(counters.pages_verified, 3);
        assert_eq!(counters.applies_completed, 1);
        assert_eq!(counters.protocol_violations, 0);
        t.check_invariants().unwrap();
    }

    #[test]
    fn requests_respect_the_hash_limit_and_the_peer_window() {
        let mut t = Transfers::new();
        add(&mut t, 1, "example.com", hashes(0..300), 1);
        assert_eq!(t.window_left(&peer(1)), REQUEST_WINDOW_BYTES);
        let small = t.next_request(&peer(1), 10 * BLOCK_SIZE + 5, 0).unwrap();
        assert_eq!(small.hashes, hashes(0..10), "the caller's limit applies");
        assert!(t.next_request(&peer(1), BLOCK_SIZE - 1, 0).is_none());
        let mut requested = small.hashes.len();
        while let Some(plan) = t.next_request(&peer(1), usize::MAX, 0) {
            assert!(plan.hashes.len() <= BLOCK_REQUEST_MAX_HASHES);
            requested += plan.hashes.len();
        }
        assert_eq!(requested * BLOCK_SIZE, REQUEST_WINDOW_BYTES);
        assert_eq!(t.window_left(&peer(1)), 0);
        assert!(
            t.next_request(&peer(9), usize::MAX, 0).is_none(),
            "unknown peer"
        );
        t.check_invariants().unwrap();
    }

    #[test]
    fn unsolicited_pages_are_rejected_and_duplicates_change_nothing() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..2), 1);
        assert!(
            t.accepts_block("personal", &hash(0)),
            "wanted before it is requested"
        );
        assert!(!t.accepts_block("personal", &hash(5)));
        assert!(
            !t.accepts_block("work", &hash(0)),
            "pages never cross vaults"
        );
        assert_eq!(t.counters("personal").pages_unsolicited, 1);

        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert!(
            t.on_block_stored("personal", &hash(0), BLOCK_SIZE, 1)
                .is_empty()
        );
        let before = t.counters("personal");
        assert!(
            t.on_block_stored("personal", &hash(0), BLOCK_SIZE, 2)
                .is_empty()
        );
        assert!(
            t.on_block_stored("personal", &hash(5), BLOCK_SIZE, 2)
                .is_empty()
        );
        assert!(
            t.on_block_stored("work", &hash(1), BLOCK_SIZE, 2)
                .is_empty()
        );
        assert_eq!(t.counters("personal"), before);
        assert!(!t.accepts_block("personal", &hash(0)), "no longer wanted");
        assert_eq!(
            t.outstanding_requests(),
            [OutstandingRequest {
                peer: peer(1),
                request_id: plan.request_id,
                vault_id: "personal".into(),
                hashes: vec![hash(1)],
                deadline_ms: plan.deadline_ms,
            }]
        );
        assert_eq!(t.on_block_stored("personal", &hash(1), BLOCK_SIZE, 3), [id]);
        t.check_invariants().unwrap();
    }

    /// The page a peer never sends is asked for again: the old reader kept it "in flight"
    /// for ever.
    #[test]
    fn a_page_that_never_arrives_is_requested_again() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..3), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        t.on_block_stored("personal", &hash(0), BLOCK_SIZE, 10);
        t.on_block_stored("personal", &hash(2), BLOCK_SIZE, 10);
        assert_eq!(t.next_deadline_ms(), Some(BLOCK_REQUEST_DEADLINE_MS));
        assert!(t.on_deadline(BLOCK_REQUEST_DEADLINE_MS - 1).is_empty());
        assert_eq!(
            t.on_deadline(BLOCK_REQUEST_DEADLINE_MS),
            [(peer(1), plan.request_id)]
        );
        t.check_invariants().unwrap();
        assert!(t.inflight_hashes("personal").is_empty());
        assert_eq!(t.needed_hashes("personal"), BTreeSet::from([hash(1)]));
        assert_eq!(t.blocking("personal"), Some(BlockingReason::RetryBackoff));
        assert_eq!(t.counters("personal").request_timeouts, 1);

        let now = BLOCK_REQUEST_DEADLINE_MS;
        assert!(
            t.next_request(&peer(1), usize::MAX, now).is_none(),
            "backing off"
        );
        let retry_at = t.next_deadline_ms().unwrap();
        assert!(retry_at > now && retry_at <= now + RETRY_CAP_MS);
        let retry = t.next_request(&peer(1), usize::MAX, retry_at).unwrap();
        assert_eq!(retry.hashes, [hash(1)]);
        assert_eq!(
            t.on_block_stored("personal", &hash(1), BLOCK_SIZE, retry_at),
            [id]
        );
        t.check_invariants().unwrap();
    }

    #[test]
    fn a_reply_that_ends_early_counts_its_missing_pages() {
        let mut t = Transfers::new();
        add(&mut t, 1, "example.com", hashes(0..3), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        t.on_block_stored("personal", &hash(0), BLOCK_SIZE, 1);
        t.on_request_done(&peer(1), plan.request_id, 2);
        t.check_invariants().unwrap();
        let counters = t.counters("personal");
        assert_eq!(counters.protocol_violations, 1);
        assert_eq!(counters.pages_failed_missing, 2);
        assert!(t.inflight_hashes("personal").is_empty());
        assert_eq!(t.needed_hashes("personal").len(), 2);
        // Late events for the finished request are ignored.
        t.on_block_failed(&peer(1), plan.request_id, &hash(1), BlockError::Missing, 3);
        t.on_request_done(&peer(1), plan.request_id, 3);
        assert_eq!(t.counters("personal"), counters);
        let retry = t
            .next_request(&peer(1), usize::MAX, 2 + RETRY_CAP_MS)
            .unwrap();
        assert_eq!(retry.hashes, hashes(1..3));
    }

    #[test]
    fn a_failed_page_is_retried_from_another_source() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..1), 1);
        t.add_job(
            id.clone(),
            site_op(&id, "example.com"),
            hashes(0..1),
            &peer(2),
            0,
        );
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        t.on_block_failed(&peer(1), plan.request_id, &hash(0), BlockError::Missing, 0);
        t.check_invariants().unwrap();
        assert!(t.outstanding_requests().is_empty());
        assert!(
            t.next_request(&peer(2), usize::MAX, 0).is_none(),
            "backing off"
        );
        let later = RETRY_CAP_MS;
        assert!(
            t.next_request(&peer(1), usize::MAX, later).is_none(),
            "it just failed there"
        );
        let retry = t.next_request(&peer(2), usize::MAX, later).unwrap();
        assert_eq!(retry.hashes, [hash(0)]);
        // Once peer 2 is gone, peer 1 is the only source left.
        t.on_peer_gone(&peer(2), later);
        t.check_invariants().unwrap();
        assert_eq!(
            t.next_request(&peer(1), usize::MAX, later).unwrap().hashes,
            [hash(0)]
        );
    }

    #[test]
    fn a_page_out_of_attempts_stalls_until_something_changes() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..2), 1);
        let mut now = 0;
        for attempt in 1..=RETRY_MAX_ATTEMPTS {
            let plan = t.next_request(&peer(1), usize::MAX, now).unwrap();
            assert!(t.stalled_jobs("personal").is_empty());
            t.on_block_failed(
                &peer(1),
                plan.request_id,
                &hash(0),
                BlockError::Missing,
                now,
            );
            if plan.hashes.contains(&hash(1)) {
                t.on_block_stored("personal", &hash(1), BLOCK_SIZE, now);
            }
            t.check_invariants().unwrap();
            assert_eq!(t.counters("personal").retries, u64::from(attempt));
            now += RETRY_CAP_MS;
        }
        assert_eq!(t.blocking("personal"), Some(BlockingReason::SourceMissing));
        assert_eq!(t.stalled_jobs("personal"), std::slice::from_ref(&id));
        let progress = t.job_progress(&id).unwrap();
        assert_eq!(progress.action, SyncAction::Blocked);
        assert_eq!(progress.blocking, Some(BlockingReason::SourceMissing));
        assert!(
            t.next_request(&peer(1), usize::MAX, now + 3_600_000)
                .is_none()
        );
        assert!(
            t.next_deadline_ms().is_none(),
            "nothing is scheduled for a stalled page"
        );

        t.on_state_change("personal", now);
        t.check_invariants().unwrap();
        assert_eq!(t.blocking("personal"), None);
        assert_eq!(
            t.next_request(&peer(1), usize::MAX, now).unwrap().hashes,
            [hash(0)]
        );

        // A new announcement of the job revives it too.
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..1), 1);
        for round in 0..u64::from(RETRY_MAX_ATTEMPTS) {
            let now = round * RETRY_CAP_MS;
            let plan = t.next_request(&peer(1), usize::MAX, now).unwrap();
            t.on_block_failed(
                &peer(1),
                plan.request_id,
                &hash(0),
                BlockError::Corrupt,
                now,
            );
        }
        assert_eq!(t.blocking("personal"), Some(BlockingReason::CorruptData));
        t.add_job(
            id.clone(),
            site_op(&id, "example.com"),
            hashes(0..1),
            &peer(2),
            0,
        );
        t.check_invariants().unwrap();
        assert!(t.stalled_jobs("personal").is_empty());
        let now = 10 * RETRY_CAP_MS;
        assert_eq!(
            t.next_request(&peer(2), usize::MAX, now).unwrap().hashes,
            [hash(0)]
        );
    }

    #[test]
    fn foreground_pages_are_requested_first_and_marked() {
        let mut t = Transfers::new();
        add(&mut t, 1, "background.example", hashes(0..100), 1);
        let front = add(&mut t, 2, "front.example", hashes(200..210), 1);
        let target = ForegroundTarget {
            vault_id: "personal".into(),
            site_key: "front.example".into(),
            origin: None,
        };
        t.set_foreground("client-1", Some(target.clone()));
        t.check_invariants().unwrap();
        assert!(t.is_foreground_site("personal", "front.example"));
        assert!(!t.is_foreground_site("work", "front.example"));
        assert_eq!(t.foreground_targets(), std::slice::from_ref(&target));
        assert!(t.job_progress(&front).unwrap().foreground);

        let first = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(
            first.hashes,
            hashes(200..210),
            "only foreground pages share a request"
        );
        assert_eq!(first.priority, 1);
        let second = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(second.hashes, hashes(0..64));
        assert_eq!(second.priority, 0);

        // A job announced for the foreground site starts in the foreground, beside the one
        // already fetching.
        let newer = add(&mut t, 3, "front.example", hashes(300..303), 1);
        assert_eq!(t.job_state(&front), JobState::Fetching);
        let third = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!((third.hashes, third.priority), (hashes(300..303), 1));
        assert!(t.job_progress(&newer).unwrap().foreground);

        // Two holders: the site stays in the foreground until both let go.
        t.set_foreground("client-2", Some(target));
        t.set_foreground("client-1", None);
        assert!(t.is_foreground_site("personal", "front.example"));
        t.set_foreground("client-2", None);
        t.check_invariants().unwrap();
        assert!(!t.is_foreground_site("personal", "front.example"));
        assert!(!t.job_progress(&newer).unwrap().foreground);
    }

    #[test]
    fn a_foreground_lease_ends_unless_it_is_renewed() {
        let mut t = Transfers::new();
        add(&mut t, 1, "background.example", hashes(0..5), 1);
        add(&mut t, 2, "front.example", hashes(10..15), 1);
        let target = ForegroundTarget {
            vault_id: "personal".into(),
            site_key: "front.example".into(),
            origin: Some("https://front.example".into()),
        };
        t.set_foreground_until("ios", Some(target.clone()), Some(15_000));
        assert_eq!(t.next_deadline_ms(), Some(15_000));
        t.on_deadline(10_000);
        assert!(t.is_foreground_site("personal", "front.example"));
        t.set_foreground_until("ios", Some(target), Some(25_000));
        t.on_deadline(15_000);
        assert!(t.is_foreground_site("personal", "front.example"), "renewed");
        t.on_deadline(25_000);
        t.check_invariants().unwrap();
        assert!(!t.is_foreground_site("personal", "front.example"));
        let plan = t.next_request(&peer(1), usize::MAX, 25_000).unwrap();
        assert_eq!(plan.priority, 0);
        assert_eq!(
            plan.hashes,
            hashes(0..5)
                .into_iter()
                .chain(hashes(10..15))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn jobs_beyond_the_cap_park_and_foreground_jobs_jump_the_queue() {
        let mut t = Transfers::new();
        let big = add(&mut t, 1, "big.example", hashes(0..60_000), 1);
        let second = add(&mut t, 2, "second.example", hashes(100_000..110_000), 1);
        let third = add(&mut t, 3, "third.example", hashes(200_000..200_005), 1);
        assert_eq!(t.job_state(&big), JobState::Fetching);
        assert_eq!(
            t.job_state(&second),
            JobState::Parked,
            "70,000 pages exceed the cap"
        );
        assert_eq!(
            t.job_state(&third),
            JobState::Parked,
            "queued behind the parked job"
        );
        let depths = t.depths("personal", 0);
        assert_eq!((depths.pending_jobs, depths.parked_jobs), (1, 2));
        assert_eq!(depths.needed_pages, 60_000);
        assert!(
            !t.accepts_block("personal", &hash(200_000)),
            "a parked job wants nothing yet"
        );

        t.set_foreground(
            "client",
            Some(ForegroundTarget {
                vault_id: "personal".into(),
                site_key: "third.example".into(),
                origin: None,
            }),
        );
        assert_eq!(t.job_state(&third), JobState::Fetching);
        assert_eq!(t.job_state(&second), JobState::Parked);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(
            (plan.hashes.clone(), plan.priority),
            (hashes(200_000..200_005), 1)
        );

        let cancels = t.cancel_job(&big);
        assert!(cancels.is_empty(), "nothing of the big job was in flight");
        assert_eq!(t.job_state(&second), JobState::Fetching, "room freed");
        t.check_invariants().unwrap();
        assert_eq!(store_all(&mut t, &plan, 1), [third]);

        // One job larger than the cap still runs when the Space is otherwise empty.
        let mut t = Transfers::with_needed_cap(4);
        let huge = add(&mut t, 1, "huge.example", hashes(0..10), 1);
        let next = add(&mut t, 2, "next.example", hashes(20..21), 1);
        assert_eq!(t.job_state(&huge), JobState::Fetching);
        assert_eq!(t.job_state(&next), JobState::Parked);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(store_all(&mut t, &plan, 1), std::slice::from_ref(&huge));
        assert_eq!(
            t.job_state(&next),
            JobState::Fetching,
            "expanded as pages arrived"
        );
        assert!(t.finish_job(&huge).is_some());
    }

    /// The 78,283 page site: larger than the cap, so it is the one job allowed past it. Every
    /// request stays within the hash limit and the window, and the job parked behind it joins
    /// as soon as there is room.
    #[test]
    fn a_78k_page_site_transfers_in_window_sized_requests() {
        let mut t = Transfers::new();
        let pages = 78_283;
        let id = add(&mut t, 1, "big.example", hashes(0..pages), 1);
        let queued = add(&mut t, 2, "small.example", hashes(pages..pages + 3), 1);
        assert_eq!(t.job_state(&id), JobState::Fetching);
        assert_eq!(t.job_state(&queued), JobState::Parked);
        let (mut requests, mut now, mut expected) = (0, 0, 0);
        let mut ready = Vec::new();
        while ready.is_empty() {
            let mut plans = Vec::new();
            while let Some(plan) = t.next_request(&peer(1), usize::MAX, now) {
                plans.push(plan);
            }
            assert!(
                !plans.is_empty() && plans.len() <= 4,
                "one window of requests"
            );
            for plan in plans {
                assert_eq!(
                    plan.hashes[0],
                    hash(expected),
                    "pages are asked for in file order"
                );
                expected += plan.hashes.len() as u64;
                requests += 1;
                now += 5;
                for page in &plan.hashes {
                    ready.extend(t.on_block_stored("personal", page, BLOCK_SIZE, now));
                }
                t.on_request_done(&peer(1), plan.request_id, now);
            }
        }
        assert_eq!(
            ready,
            [id, queued],
            "the parked job rode along in the last window"
        );
        let total = pages + 3;
        assert_eq!(requests, total.div_ceil(BLOCK_REQUEST_MAX_HASHES as u64));
        let counters = t.counters("personal");
        assert_eq!(counters.pages_verified, total);
        assert_eq!(counters.bytes_verified, total * BLOCK_SIZE as u64);
        assert_eq!((counters.retries, counters.protocol_violations), (0, 0));
        t.check_invariants().unwrap();
    }

    /// An author that switches branches writes a higher seq that does not descend from its
    /// lower one, and the store keeps a target and its newest descendant pending together.
    /// Before the fix `add_job` dropped whichever job had the lower seq, in either arrival
    /// order, so one branch was lost and the store's pinned target was cancelled under it.
    #[test]
    fn jobs_from_one_origin_for_one_item_coexist_whatever_their_seq() {
        let mut t = Transfers::new();
        let target = add(&mut t, 2, "example.com", hashes(0..4), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(plan.hashes, hashes(0..4));

        // A higher seq for the same item, sharing two pages.
        let newest = job("personal", "node-a", 5);
        let out = t.add_job(
            newest.clone(),
            site_op(&newest, "example.com"),
            hashes(2..6),
            &peer(1),
            1,
        );
        t.check_invariants().unwrap();
        assert_eq!(out.state, JobState::Fetching);
        assert!(out.superseded.is_empty() && out.cancels.is_empty());
        // A lower seq arriving late is a job like any other, not dead on arrival.
        let branch = job("personal", "node-a", 1);
        let out = t.add_job(
            branch.clone(),
            site_op(&branch, "example.com"),
            hashes(10..12),
            &peer(1),
            2,
        );
        t.check_invariants().unwrap();
        assert_eq!(out.state, JobState::Fetching);
        assert!(out.superseded.is_empty() && out.cancels.is_empty());

        for id in [&target, &newest, &branch] {
            assert_eq!(t.job_state(id), JobState::Fetching);
        }
        assert_eq!(t.job_ids("personal").len(), 3);
        assert_eq!(
            t.outstanding_requests().len(),
            1,
            "the target's request is untouched"
        );
        let counters = t.counters("personal");
        assert_eq!(
            (
                counters.announcements_accepted,
                counters.announcements_rejected,
                counters.jobs_superseded,
                counters.requests_cancelled
            ),
            (3, 0, 0, 0)
        );

        // Every job completes on its own; shared pages are fetched once.
        assert_eq!(store_all(&mut t, &plan, 3), std::slice::from_ref(&target));
        let rest = t.next_request(&peer(1), usize::MAX, 3).unwrap();
        assert_eq!(
            rest.hashes,
            [hash(4), hash(5), hash(10), hash(11)],
            "pages 2 and 3 arrived with the target"
        );
        let mut ready = store_all(&mut t, &rest, 4);
        ready.sort();
        assert_eq!(ready, [branch.clone(), newest.clone()]);
        for id in [&target, &newest, &branch] {
            assert_eq!(t.finish_job(id).unwrap().op.origin_seq, id.origin_seq);
        }
        assert_eq!(t.counters("personal").applies_completed, 3);
        t.check_invariants().unwrap();
    }

    /// Only the caller, which has the store's lineage, retires a job in favour of a proven
    /// descendant.
    #[test]
    fn a_proven_ancestor_is_superseded_only_when_the_caller_says_so() {
        let mut t = Transfers::new();
        let old = add(&mut t, 1, "example.com", hashes(0..4), 1);
        let other = add(&mut t, 2, "other.example", hashes(2..6), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(plan.hashes, hashes(0..6));
        t.on_block_stored("personal", &hash(2), BLOCK_SIZE, 1);
        t.on_block_stored("personal", &hash(3), BLOCK_SIZE, 1);
        t.on_block_stored("personal", &hash(4), BLOCK_SIZE, 1);
        t.on_block_stored("personal", &hash(5), BLOCK_SIZE, 1);
        assert_eq!(t.job_state(&other), JobState::Ready);

        // The descendant goes in first, so a page both need stays in flight.
        let new = job("personal", "node-a", 3);
        let out = t.add_job(
            new.clone(),
            site_op(&new, "example.com"),
            vec![hash(1), hash(10), hash(11)],
            &peer(1),
            2,
        );
        assert_eq!(out.state, JobState::Fetching);
        assert!(out.superseded.is_empty() && out.cancels.is_empty());
        assert_eq!(t.job_state(&old), JobState::Fetching);
        assert_eq!(t.pending(&old).unwrap().op.origin_seq, 1);

        assert!(
            t.supersede_job(&old).is_empty(),
            "page 1 is still wanted, so the request stays"
        );
        t.check_invariants().unwrap();
        assert_eq!(t.job_state(&old), JobState::Unknown);
        assert_eq!(t.job_state(&new), JobState::Fetching);
        assert!(!t.accepts_block("personal", &hash(0)));
        assert!(t.accepts_block("personal", &hash(1)));
        assert_eq!(t.inflight_hashes("personal"), BTreeSet::from([hash(1)]));
        assert_eq!(t.counters("personal").jobs_superseded, 1);

        // Superseding the last job that wants a page cancels its request.
        assert_eq!(t.supersede_job(&new), [(peer(1), plan.request_id)]);
        t.check_invariants().unwrap();
        assert!(t.outstanding_requests().is_empty());
        assert!(t.needed_hashes("personal").is_empty());
        assert_eq!(t.counters("personal").jobs_superseded, 2);

        // An unknown job changes nothing, and other jobs are never touched.
        assert!(t.supersede_job(&old).is_empty());
        assert!(t.supersede_job(&job("work", "node-a", 1)).is_empty());
        assert_eq!(t.counters("personal").jobs_superseded, 2);
        assert_eq!(t.job_state(&other), JobState::Ready);
        // Another origin's op for the same site is its own job too.
        let peer_op = job("personal", "node-b", 1);
        let out = t.add_job(
            peer_op.clone(),
            site_op(&peer_op, "other.example"),
            hashes(20..21),
            &peer(1),
            3,
        );
        assert!(out.superseded.is_empty());
        assert_eq!(t.job_state(&other), JobState::Ready);
        t.check_invariants().unwrap();
    }

    /// An apply that still reports missing pages gets them requested: the old reader put the
    /// op back with no new request.
    #[test]
    fn recheck_requests_what_the_apply_still_misses() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..2), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(store_all(&mut t, &plan, 1), std::slice::from_ref(&id));

        let recheck = t.on_recheck(&id, hashes(5..7), 2);
        t.check_invariants().unwrap();
        assert_eq!(recheck.state, JobState::Fetching);
        let plan = t.next_request(&peer(1), usize::MAX, 2).unwrap();
        assert_eq!(plan.hashes, hashes(5..7));

        // A recheck mid-transfer keeps what is in flight and drops what is no longer needed.
        let recheck = t.on_recheck(&id, vec![hash(6), hash(8)], 3);
        t.check_invariants().unwrap();
        assert_eq!(
            recheck,
            Recheck {
                state: JobState::Fetching,
                cancels: vec![]
            }
        );
        assert_eq!(t.inflight_hashes("personal"), BTreeSet::from([hash(6)]));
        assert_eq!(t.needed_hashes("personal"), BTreeSet::from([hash(8)]));
        let recheck = t.on_recheck(&id, vec![hash(8)], 4);
        assert_eq!(recheck.cancels, [(peer(1), plan.request_id)]);

        assert_eq!(t.on_recheck(&id, vec![], 5).state, JobState::Ready);
        t.check_invariants().unwrap();
        assert!(t.needed_hashes("personal").is_empty());
        assert!(t.finish_job(&id).is_some());
        assert_eq!(t.on_recheck(&id, hashes(0..1), 6).state, JobState::Unknown);
    }

    /// Before the fix a page that went back to missing kept counting as verified, so storing
    /// it again showed four of four pages for a three page op.
    #[test]
    fn a_rechecked_page_stops_counting_as_verified() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..3), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(store_all(&mut t, &plan, 1), std::slice::from_ref(&id));
        let counts = |t: &Transfers| {
            let p = t.job_progress(&id).unwrap();
            (
                p.blocks_verified,
                p.blocks_needed,
                p.bytes_verified,
                p.bytes_needed,
            )
        };
        let page = BLOCK_SIZE as u64;
        assert_eq!(counts(&t), (3, 3, 3 * page, 3 * page));

        // The apply found page 1 corrupt on disk.
        assert_eq!(
            t.on_recheck(&id, vec![hash(1)], 2).state,
            JobState::Fetching
        );
        t.check_invariants().unwrap();
        assert_eq!(counts(&t), (2, 3, 2 * page, 3 * page));
        // Reporting the same page again takes nothing more away.
        t.on_recheck(&id, vec![hash(1)], 3);
        assert_eq!(counts(&t), (2, 3, 2 * page, 3 * page));
        let plan = t.next_request(&peer(1), usize::MAX, 3).unwrap();
        assert_eq!(store_all(&mut t, &plan, 4), std::slice::from_ref(&id));
        assert_eq!(counts(&t), (3, 3, 3 * page, 3 * page), "never past 100%");
        let space = t.space_progress("personal", &ProgressInput::default(), 4);
        assert_eq!((space.blocks_verified, space.blocks_needed), (3, 3));

        // More pages reported missing than were ever verified: the count stops at zero.
        t.on_recheck(&id, hashes(0..5), 5);
        assert_eq!(counts(&t), (0, 5, 0, 5 * page));
        t.check_invariants().unwrap();
    }

    #[test]
    fn a_closed_session_returns_its_pages_at_once() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..100), 1);
        t.add_job(
            id.clone(),
            site_op(&id, "example.com"),
            hashes(0..100),
            &peer(2),
            0,
        );
        let first = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        let second = t.next_request(&peer(2), usize::MAX, 0).unwrap();
        assert_eq!(second.hashes, hashes(64..100));
        t.on_peer_gone(&peer(1), 5);
        t.check_invariants().unwrap();
        assert_eq!(t.inflight_hashes("personal").len(), 36);
        assert_eq!(
            t.counters("personal").retries,
            0,
            "the pages are not to blame"
        );
        let again = t.next_request(&peer(2), usize::MAX, 5).unwrap();
        assert_eq!(again.hashes, first.hashes);
        assert!(t.next_request(&peer(1), usize::MAX, 5).is_none());

        t.on_peer_gone(&peer(2), 6);
        t.check_invariants().unwrap();
        assert!(t.outstanding_requests().is_empty());
        assert!(t.inflight_hashes("personal").is_empty());
        assert_eq!(t.needed_hashes("personal").len(), 100);
        assert_eq!(t.blocking("personal"), Some(BlockingReason::PeerOffline));
        let row = SpaceSyncSnapshot::from_progress(
            &t.space_progress("personal", &ProgressInput::default(), 6),
            true,
        );
        assert_eq!(row.state, SyncState::Blocked);
        assert_eq!(row.current_action.as_deref(), Some("Blocked"));
        assert_eq!(row.blocking_reason.as_deref(), Some("Peer offline"));
        assert_eq!(
            t.job_progress(&id).unwrap().blocking,
            Some(BlockingReason::PeerOffline)
        );
        // The job resumes when a session announces it again.
        t.add_job(
            id.clone(),
            site_op(&id, "example.com"),
            hashes(0..100),
            &(peer(1).0, 77),
            7,
        );
        assert_eq!(t.blocking("personal"), None);
        assert!(t.next_request(&(peer(1).0, 77), usize::MAX, 7).is_some());
    }

    #[test]
    fn an_unauthorized_reply_stops_using_that_peer_for_the_space() {
        let mut t = Transfers::new();
        let only = add(&mut t, 1, "one.example", hashes(0..3), 1);
        let shared = add(&mut t, 2, "two.example", hashes(10..13), 1);
        t.add_job(
            shared.clone(),
            site_op(&shared, "two.example"),
            hashes(10..13),
            &peer(2),
            0,
        );
        let work = job("work", "node-a", 1);
        t.add_job(
            work.clone(),
            site_op(&work, "work.example"),
            hashes(20..21),
            &peer(1),
            0,
        );

        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(plan.vault_id, "personal");
        t.on_block_failed(
            &peer(1),
            plan.request_id,
            &hash(0),
            BlockError::Unauthorized,
            1,
        );
        t.check_invariants().unwrap();
        assert_eq!(
            t.job_state(&only),
            JobState::Unknown,
            "nobody else announced it"
        );
        assert_eq!(t.job_state(&shared), JobState::Fetching);
        assert_eq!(
            t.blocking("personal"),
            None,
            "another peer still serves the Space"
        );
        assert!(t.inflight_hashes("personal").is_empty());
        assert_eq!(t.counters("personal").retries, 0);

        let other = t.next_request(&peer(1), usize::MAX, 1).unwrap();
        assert_eq!(
            other.vault_id, "work",
            "the peer still serves its other Space"
        );
        assert!(t.next_request(&peer(1), usize::MAX, 1).is_none());
        let plan = t.next_request(&peer(2), usize::MAX, 1).unwrap();
        assert_eq!(plan.hashes, hashes(10..13));

        // The last source refusing blocks the Space until something changes.
        t.on_block_failed(
            &peer(2),
            plan.request_id,
            &hash(10),
            BlockError::Unauthorized,
            2,
        );
        t.check_invariants().unwrap();
        assert_eq!(t.job_state(&shared), JobState::Unknown);
        assert_eq!(t.blocking("personal"), Some(BlockingReason::Unauthorized));
        t.on_state_change("personal", 3);
        assert_eq!(t.blocking("personal"), None);
    }

    /// Before the fix one peer answering `Unauthorized` marked the whole Space "Permission
    /// denied" while a second peer was serving it, and nothing but a state change cleared it.
    #[test]
    fn one_unauthorized_peer_does_not_block_a_space_another_peer_serves() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..6), 1);
        t.add_job(
            id.clone(),
            site_op(&id, "example.com"),
            hashes(0..6),
            &peer(2),
            0,
        );
        let denied = t.next_request(&peer(1), 3 * BLOCK_SIZE, 0).unwrap();
        let served = t.next_request(&peer(2), usize::MAX, 0).unwrap();
        assert_eq!(
            (&denied.hashes, &served.hashes),
            (&hashes(0..3), &hashes(3..6))
        );
        t.on_block_failed(
            &peer(1),
            denied.request_id,
            &hash(0),
            BlockError::Unauthorized,
            1,
        );
        t.check_invariants().unwrap();
        assert_eq!(t.job_state(&id), JobState::Fetching);
        assert_eq!(t.blocking("personal"), None);
        let row = SpaceSyncSnapshot::from_progress(
            &t.space_progress("personal", &ProgressInput::default(), 1),
            true,
        );
        assert_eq!(row.state, SyncState::Transferring);
        assert_eq!(row.blocking_reason, None);
        assert_eq!(
            t.site_snapshots("personal")[0].state,
            SyncState::Transferring
        );
        assert!(
            t.next_request(&peer(1), usize::MAX, 1).is_none(),
            "the peer that refused is not asked again"
        );

        // Peer 2 delivers its own pages and the ones peer 1 refused.
        assert!(store_all(&mut t, &served, 2).is_empty());
        let rest = t.next_request(&peer(2), usize::MAX, 2).unwrap();
        assert_eq!(rest.hashes, hashes(0..3));
        assert_eq!(store_all(&mut t, &rest, 3), std::slice::from_ref(&id));
        assert_eq!(t.blocking("personal"), None);
        assert!(t.finish_job(&id).is_some());
        let counters = t.counters("personal");
        assert_eq!(
            (counters.pages_failed_unauthorized, counters.pages_verified),
            (1, 6)
        );
    }

    #[test]
    fn progress_from_a_healthy_peer_ends_an_unauthorized_or_missing_block() {
        let mut t = Transfers::new();
        let lost = add(&mut t, 1, "example.com", hashes(0..2), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        t.on_block_failed(
            &peer(1),
            plan.request_id,
            &hash(0),
            BlockError::Unauthorized,
            1,
        );
        assert_eq!(t.job_state(&lost), JobState::Unknown);
        assert_eq!(t.blocking("personal"), Some(BlockingReason::Unauthorized));

        // Another peer announces the op: the block lifts with its first page.
        let id = add(&mut t, 1, "example.com", hashes(0..2), 2);
        assert_eq!(
            t.blocking("personal"),
            Some(BlockingReason::Unauthorized),
            "nothing has arrived yet"
        );
        let plan = t.next_request(&peer(2), usize::MAX, 2).unwrap();
        t.on_block_stored("personal", &hash(0), BLOCK_SIZE, 3);
        assert_eq!(t.blocking("personal"), None);

        // A `SourceMissing` the caller set ends the same way, on a page or on an apply.
        t.set_blocked("personal", Some(BlockingReason::SourceMissing));
        // A page nothing waits for is not progress.
        t.on_block_stored("personal", &hash(99), BLOCK_SIZE, 4);
        assert_eq!(t.blocking("personal"), Some(BlockingReason::SourceMissing));
        t.on_block_stored("personal", &hash(1), BLOCK_SIZE, 4);
        assert_eq!(t.blocking("personal"), None);
        t.on_request_done(&peer(2), plan.request_id, 4);
        t.set_blocked("personal", Some(BlockingReason::Unauthorized));
        assert!(t.finish_job(&id).is_some());
        assert_eq!(t.blocking("personal"), None);

        // Pauses the caller or the disk imposed are not lifted by progress.
        let next = add(&mut t, 2, "example.com", hashes(5..7), 2);
        let plan = t.next_request(&peer(2), usize::MAX, 5).unwrap();
        t.set_blocked("personal", Some(BlockingReason::GrantRevoked));
        assert_eq!(store_all(&mut t, &plan, 6), std::slice::from_ref(&next));
        assert!(t.finish_job(&next).is_some());
        assert_eq!(t.blocking("personal"), Some(BlockingReason::GrantRevoked));
        t.check_invariants().unwrap();
    }

    /// Before the fix a parked site was reported `synced` with pages still to fetch, and a
    /// site whose every source had disconnected was `blocked` (or `synced` when parked).
    #[test]
    fn site_rows_show_parked_sites_as_transferring_and_sourceless_ones_as_offline() {
        let mut t = Transfers::with_needed_cap(4);
        let huge = add(&mut t, 1, "huge.example", hashes(0..10), 1);
        let parked = add(&mut t, 2, "parked.example", hashes(20..23), 1);
        assert_eq!(t.job_state(&parked), JobState::Parked);
        let row = |t: &Transfers, site: &str| {
            t.site_snapshots("personal")
                .into_iter()
                .find(|row| row.site_key == site)
                .unwrap()
        };
        let waiting = row(&t, "parked.example");
        assert_eq!(waiting.state, SyncState::Transferring);
        assert_eq!(waiting.current_action.as_deref(), Some("Fetching blocks"));
        assert_eq!(waiting.blocking_reason, None);
        assert_eq!(
            (
                waiting.blocks_verified,
                waiting.blocks_needed,
                waiting.bytes_needed
            ),
            (0, 3, 3 * BLOCK_SIZE as u64)
        );
        let progress = t.job_progress(&parked).unwrap();
        assert_eq!(progress.action, SyncAction::FetchingPages);
        assert_eq!(
            t.site_progress("personal", "parked.example").unwrap(),
            progress
        );
        assert_eq!(row(&t, "huge.example").state, SyncState::Transferring);

        // Every source disconnects: both sites are offline, parked or not.
        t.on_peer_gone(&peer(1), 1);
        t.check_invariants().unwrap();
        for site in ["huge.example", "parked.example"] {
            let offline = row(&t, site);
            assert_eq!(offline.state, SyncState::Offline, "{site}");
            assert_eq!(offline.blocking_reason.as_deref(), Some("Peer offline"));
        }
        assert_eq!(
            t.job_progress(&parked).unwrap().blocking,
            Some(BlockingReason::PeerOffline)
        );

        // One site's source comes back: only that site transfers again.
        t.add_job(
            parked.clone(),
            site_op(&parked, "parked.example"),
            hashes(20..23),
            &peer(2),
            2,
        );
        assert_eq!(row(&t, "parked.example").state, SyncState::Transferring);
        assert_eq!(row(&t, "huge.example").state, SyncState::Offline);

        // A paused Space shows as blocked while a source is connected.
        t.set_blocked("personal", Some(BlockingReason::GrantRevoked));
        let blocked = row(&t, "parked.example");
        assert_eq!(blocked.state, SyncState::Blocked);
        assert_eq!(blocked.blocking_reason.as_deref(), Some("Access revoked"));
        assert_eq!(row(&t, "huge.example").state, SyncState::Offline);
        t.set_blocked("personal", None);

        // A job with every page stored is applying, with or without a source.
        assert!(t.cancel_job(&huge).is_empty());
        assert_eq!(t.job_state(&parked), JobState::Fetching);
        let plan = t.next_request(&peer(2), usize::MAX, 3).unwrap();
        assert_eq!(store_all(&mut t, &plan, 4), std::slice::from_ref(&parked));
        t.on_peer_gone(&peer(2), 5);
        let applying = row(&t, "parked.example");
        assert_eq!(applying.state, SyncState::Applying);
        assert_eq!((applying.blocks_verified, applying.blocks_needed), (3, 3));
    }

    /// A site with several jobs (a target and a concurrent branch) is one row: their pages
    /// added up, in the state of the busiest job.
    #[test]
    fn a_site_row_adds_up_every_job_of_the_site() {
        let mut t = Transfers::new();
        let done = add(&mut t, 1, "example.com", hashes(0..2), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        assert_eq!(store_all(&mut t, &plan, 1), std::slice::from_ref(&done));
        add(&mut t, 2, "example.com", hashes(10..13), 1);
        add(&mut t, 3, "other.example", hashes(20..21), 1);
        let rows = t.site_snapshots("personal");
        assert_eq!(rows.len(), 2);
        let site = &rows[0];
        assert_eq!(site.site_key, "example.com");
        assert_eq!(
            site.state,
            SyncState::Transferring,
            "the fetching job leads, not the one being applied"
        );
        assert_eq!(site.current_action.as_deref(), Some("Fetching blocks"));
        assert_eq!((site.blocks_verified, site.blocks_needed), (2, 5));
        assert_eq!(
            (site.bytes_verified, site.bytes_needed),
            (2 * BLOCK_SIZE as u64, 5 * BLOCK_SIZE as u64)
        );
        assert_eq!(rows[1].site_key, "other.example");
        assert!(rows.iter().all(|row| row.state != SyncState::Synced));
    }

    #[test]
    fn a_slow_link_gets_a_smaller_window_that_grows_back() {
        let mut t = Transfers::new();
        add(&mut t, 1, "example.com", hashes(0..2_000), 1);
        let mut now = 0;
        let mut window = REQUEST_WINDOW_BYTES;
        // Every round the whole window expires, and the next one is half the size.
        for _ in 0..5 {
            while t.next_request(&peer(1), usize::MAX, now).is_some() {}
            assert_eq!(t.inflight_hashes("personal").len() * BLOCK_SIZE, window);
            now += BLOCK_REQUEST_DEADLINE_MS;
            assert!(!t.on_deadline(now).is_empty());
            window /= 2;
            assert_eq!(t.window_left(&peer(1)), window);
            t.check_invariants().unwrap();
        }
        assert_eq!(window, REQUEST_WINDOW_MIN_BYTES);
        while t.next_request(&peer(1), usize::MAX, now).is_some() {}
        now += BLOCK_REQUEST_DEADLINE_MS;
        assert!(!t.on_deadline(now).is_empty());
        assert_eq!(t.window_left(&peer(1)), window, "the window has a floor");
        // Requests that complete cleanly open it again.
        let mut completed = 0;
        while t.window_left(&peer(1)) < REQUEST_WINDOW_BYTES {
            let plan = t.next_request(&peer(1), usize::MAX, now).unwrap();
            store_all(&mut t, &plan, now);
            completed += 1;
        }
        assert_eq!(completed, 16, "one quantum back per clean request");
    }

    #[test]
    fn a_local_write_failure_pauses_the_space_without_blaming_the_page() {
        let mut t = Transfers::new();
        let id = add(&mut t, 1, "example.com", hashes(0..2), 1);
        let plan = t.next_request(&peer(1), usize::MAX, 0).unwrap();
        t.on_local_write_failed(&peer(1), plan.request_id, &hash(0), 10);
        t.check_invariants().unwrap();
        assert_eq!(t.blocking("personal"), Some(BlockingReason::LocalStorage));
        assert_eq!(t.job_progress(&id).unwrap().action, SyncAction::Blocked);
        let counters = t.counters("personal");
        assert_eq!((counters.pages_write_failed, counters.retries), (1, 0));
        // The page still in flight is accepted; nothing new is asked for.
        assert!(t.next_request(&peer(1), usize::MAX, 11).is_none());
        assert!(t.accepts_block("personal", &hash(1)));
        t.on_block_stored("personal", &hash(1), BLOCK_SIZE, 12);
        assert_eq!(t.next_deadline_ms(), Some(10 + LOCAL_STORAGE_PAUSE_MS));
        assert!(
            t.next_request(&peer(1), usize::MAX, 9 + LOCAL_STORAGE_PAUSE_MS)
                .is_none()
        );
        let plan = t
            .next_request(&peer(1), usize::MAX, 10 + LOCAL_STORAGE_PAUSE_MS)
            .unwrap();
        assert_eq!(plan.hashes, [hash(0)]);
        assert_eq!(t.blocking("personal"), None);

        t.set_blocked("personal", Some(BlockingReason::GrantRevoked));
        add(&mut t, 2, "later.example", hashes(5..6), 1);
        assert!(
            t.next_request(&peer(1), usize::MAX, 10 * LOCAL_STORAGE_PAUSE_MS)
                .is_none()
        );
        t.set_blocked("personal", None);
        assert!(
            t.next_request(&peer(1), usize::MAX, 10 * LOCAL_STORAGE_PAUSE_MS)
                .is_some()
        );
    }

    #[test]
    fn spaces_take_turns_and_a_removed_vault_cancels_everything() {
        let mut t = Transfers::new();
        for (vault, base) in [("personal", 0), ("work", 1_000)] {
            let id = job(vault, "node-a", 1);
            t.add_job(
                id.clone(),
                site_op(&id, "example.com"),
                hashes(base..base + 200),
                &peer(1),
                0,
            );
        }
        let order: Vec<String> = (0..4)
            .map(|_| t.next_request(&peer(1), usize::MAX, 0).unwrap().vault_id)
            .collect();
        assert_eq!(order, ["personal", "work", "personal", "work"]);
        assert_eq!(t.vaults(), ["personal", "work"]);
        let cancels = t.cancel_vault("work");
        assert_eq!(cancels.len(), 2);
        assert!(t.job_ids("work").is_empty());
        assert_eq!(t.job_ids("personal").len(), 1);
        t.check_invariants().unwrap();
        assert_eq!(
            t.window_left(&peer(1)),
            REQUEST_WINDOW_BYTES - 128 * BLOCK_SIZE
        );
    }

    #[test]
    fn telemetry_never_names_sites_pages_or_files() {
        let mut t = Transfers::new();
        let secret_site = "secret-site.example";
        let id = job("personal", "node-a", 1);
        let mut pending = site_op(&id, secret_site);
        pending.files = vec![OpfsRef {
            origin: "https://secret-origin.example".into(),
            path: "private/path.sqlite".into(),
            last_modified: 1,
            root_hash: hash(77),
            size: 10,
        }];
        t.add_job(id.clone(), pending, hashes(0..40), &peer(1), 0);
        t.set_foreground(
            "client",
            Some(ForegroundTarget {
                vault_id: "personal".into(),
                site_key: secret_site.into(),
                origin: Some("https://secret-origin.example".into()),
            }),
        );
        let plan = t.next_request(&peer(1), 8 * BLOCK_SIZE, 0).unwrap();
        t.on_block_stored("personal", &plan.hashes[0], BLOCK_SIZE, 50);
        t.on_block_failed(
            &peer(1),
            plan.request_id,
            &plan.hashes[1],
            BlockError::Missing,
            60,
        );

        let input = ProgressInput {
            confirmed: BTreeMap::from([("node-a".to_string(), 12), ("node-b".to_string(), 30)]),
            confirmed_at: Some(1_765_957_200_000),
            ops_behind: 2,
            outbox: [1, 2, 3],
            manifests_pending: 1,
            wall_ms: 1_765_957_260_000,
        };
        let space = t.space_progress("personal", &input, 100);
        assert_eq!(space.action, SyncAction::FetchingPages);
        assert_eq!(space.last_progress_at, Some(1_765_957_260_000 - 50));
        assert_eq!((space.blocks_verified, space.blocks_needed), (1, 40));
        assert_eq!(space.bytes_needed, 40 * BLOCK_SIZE as u64);
        assert_eq!(
            (
                space.queues.control_bytes,
                space.queues.meta_bytes,
                space.queues.data_bytes
            ),
            (1, 2, 3)
        );
        let mut peer_progress = PeerProgress {
            session_id: 4,
            caps: LinkCaps::all_caps(),
            connected_since: 1_765_957_000_000,
            spaces: vec![space.clone()],
            ..PeerProgress::default()
        };
        peer_progress.record_close(CloseReason::ControlOverflow);
        let row = SpaceSyncSnapshot::from_progress(&space, true);
        let snapshot = SyncProgressSnapshot {
            generated_at: input.wall_ms,
            spaces: vec![row.clone()],
            peers: vec![PeerSyncSnapshot::new(
                "node-b".into(),
                "Phone".into(),
                true,
                vec![row],
            )],
        };
        let mut total = SyncCounters::default();
        total.add(&t.counters("personal"));
        total.add(&t.counters("personal"));
        assert_eq!(total.pages_requested, 16);

        let telemetry = json!({
            "space": space,
            "peer": peer_progress,
            "job": t.job_progress(&id),
            "site": t.site_progress("personal", secret_site),
            "depths": t.depths("personal", 100),
            "counters": total,
            "snapshot": snapshot,
            "states": [JobState::Fetching, JobState::Parked],
        });
        let text = telemetry.to_string();
        for private in ["secret", "private", "path.sqlite", &hash(77)] {
            assert!(!text.contains(private), "telemetry leaks {private}");
        }
        for page in hashes(0..40) {
            assert!(!text.contains(&page), "telemetry leaks a page hash");
        }
        assert!(!text.contains('_'), "telemetry is camelCase: {text}");

        // The shapes clients decode.
        let wire = &telemetry["snapshot"];
        assert_eq!(wire["generatedAt"], 1_765_957_260_000i64);
        let row = &wire["spaces"][0];
        assert_eq!(row["vaultId"], "personal");
        assert_eq!(row["state"], "transferring");
        assert_eq!(row["bytesVerified"], BLOCK_SIZE);
        assert_eq!(row["bytesNeeded"], 40 * BLOCK_SIZE);
        assert_eq!(row["blocksVerified"], 1);
        assert_eq!(row["blocksNeeded"], 40);
        assert_eq!(row["lastConfirmedRevision"], 42);
        assert_eq!(row["confirmedAt"], 1_765_957_200_000i64);
        assert_eq!(row["currentAction"], "Fetching blocks");
        assert_eq!(telemetry["space"]["action"], "fetchingPages");
        assert!(row.get("blockingReason").is_none());
        assert_eq!(row["sites"], json!([]));
        let device = &wire["peers"][0];
        assert_eq!(device["deviceId"], "node-b");
        assert_eq!(device["name"], "Phone");
        assert_eq!(device["state"], "transferring");
        assert_eq!(device["spaces"][0]["vaultId"], "personal");
        assert_eq!(telemetry["peer"]["closeReasons"]["controlOverflow"], 1);
        assert_eq!(telemetry["peer"]["lastClose"], "controlOverflow");
        assert_eq!(telemetry["depths"]["inflightPages"], 6);
        assert_eq!(telemetry["job"]["epoch"], 1);

        // Only the per-site rows name a site, and only on request.
        let sites = serde_json::to_value(t.site_snapshots("personal")).unwrap();
        assert_eq!(sites[0]["siteKey"], secret_site);
        assert_eq!(sites[0]["foreground"], true);
        assert_eq!(sites[0]["state"], "transferring");
    }

    #[test]
    fn sync_states_summarise_action_and_blocking() {
        use BlockingReason as B;
        use SyncAction as A;
        assert_eq!(SyncState::of(A::Idle, None, true, 0), SyncState::Synced);
        assert_eq!(SyncState::of(A::Idle, None, true, 3), SyncState::Connected);
        assert_eq!(SyncState::of(A::Idle, None, false, 0), SyncState::Offline);
        assert_eq!(
            SyncState::of(A::Applying, None, true, 0),
            SyncState::Applying
        );
        assert_eq!(
            SyncState::of(A::FetchingPages, None, true, 0),
            SyncState::Transferring
        );
        assert_eq!(
            SyncState::of(A::Backoff, Some(B::RetryBackoff), true, 0),
            SyncState::Transferring
        );
        assert_eq!(
            SyncState::of(A::FetchingPages, Some(B::SourceMissing), true, 0),
            SyncState::Blocked
        );
        assert_eq!(serde_json::to_value(SyncState::Offline).unwrap(), "offline");
        assert_eq!(
            serde_json::to_value(B::LocalStorage).unwrap(),
            "localStorage"
        );

        let space = |state| SpaceSyncSnapshot {
            vault_id: "v".into(),
            state,
            bytes_verified: 1,
            bytes_needed: 2,
            blocks_verified: 1,
            blocks_needed: 2,
            last_confirmed_revision: Some(5),
            confirmed_at: Some(9),
            current_action: None,
            blocking_reason: None,
            sites: vec![],
        };
        let device = |connected, spaces| {
            PeerSyncSnapshot::new("d".into(), "n".into(), connected, spaces).state
        };
        assert_eq!(device(true, vec![]), SyncState::Connected);
        assert_eq!(
            device(false, vec![space(SyncState::Synced)]),
            SyncState::Offline
        );
        assert_eq!(
            device(true, vec![space(SyncState::Synced)]),
            SyncState::Synced
        );
        assert_eq!(
            device(
                true,
                vec![space(SyncState::Blocked), space(SyncState::Transferring)]
            ),
            SyncState::Transferring
        );
        assert_eq!(
            device(
                true,
                vec![space(SyncState::Synced), space(SyncState::Blocked)]
            ),
            SyncState::Blocked
        );
        let both = PeerSyncSnapshot::new(
            "d".into(),
            "n".into(),
            true,
            vec![space(SyncState::Synced), space(SyncState::Synced)],
        );
        assert_eq!(
            (both.bytes_needed, both.last_confirmed_revision),
            (4, Some(10))
        );
    }

    // -----------------------------------------------------------------------------------------
    // Block scheduler: property test
    // -----------------------------------------------------------------------------------------

    const POOL: u64 = 24;
    const PEERS: u8 = 3;
    const SITES: [&str; 3] = ["a.example", "b.example", "c.example"];
    const VAULTS: [&str; 2] = ["personal", "work"];
    const ERRORS: [BlockError; 9] = [
        BlockError::Missing,
        BlockError::Corrupt,
        BlockError::Cancelled,
        BlockError::StorageError,
        BlockError::Expired,
        BlockError::Busy,
        BlockError::Invalid,
        BlockError::Unknown,
        BlockError::Unauthorized,
    ];

    #[derive(Clone, Debug, Arbitrary)]
    enum Act {
        #[arbitrary(weight = 5)]
        AddJob {
            vault: u8,
            origin: u8,
            #[arbitrary(with = gens::u8_range(1..=6))]
            seq: u8,
            site: u8,
            #[arbitrary(with = gens::vec(gens::u64_range(0..=POOL - 1), 0..=8))]
            pages: Vec<u64>,
            peer: u8,
        },
        #[arbitrary(weight = 8)]
        NextRequest {
            peer: u8,
            #[arbitrary(with = gens::usize_range(0..=70))]
            window_pages: usize,
        },
        /// Stores the first pending page of an outstanding request.
        #[arbitrary(weight = 8)]
        Store {
            pick: u8,
        },
        /// Offers any page of the pool, wanted or not.
        #[arbitrary(weight = 2)]
        Offer {
            vault: u8,
            #[arbitrary(with = gens::u64_range(0..=POOL - 1))]
            page: u64,
        },
        #[arbitrary(weight = 4)]
        Fail {
            pick: u8,
            error: u8,
        },
        #[arbitrary(weight = 2)]
        WriteFailed {
            pick: u8,
        },
        #[arbitrary(weight = 3)]
        Done {
            pick: u8,
        },
        /// A failure or a done for a request or page that does not exist.
        Stray {
            peer: u8,
            request: u8,
            page: u8,
        },
        #[arbitrary(weight = 4)]
        Advance {
            #[arbitrary(with = gens::u64_range(0..=40_000))]
            ms: u64,
        },
        #[arbitrary(weight = 2)]
        Recheck {
            pick: u8,
            #[arbitrary(with = gens::vec(gens::u64_range(0..=POOL - 1), 0..=6))]
            pages: Vec<u64>,
        },
        PeerGone {
            peer: u8,
        },
        Cancel {
            pick: u8,
        },
        /// The caller proved a job is an ancestor of another and retires it.
        Supersede {
            pick: u8,
        },
        #[arbitrary(weight = 2)]
        Finish {
            pick: u8,
        },
        #[arbitrary(weight = 2)]
        Foreground {
            holder: u8,
            vault: u8,
            site: u8,
            clear: bool,
        },
        StateChange {
            vault: u8,
        },
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct Script {
        #[arbitrary(with = gens::vec(Act::arbitrary(), 0..=120))]
        acts: Vec<Act>,
        /// A small cap, so jobs park.
        #[arbitrary(with = gens::usize_range(3..=40))]
        needed_cap: usize,
    }

    struct Sim {
        t: Transfers,
        now: u64,
    }

    impl Sim {
        fn check(&self) {
            if let Err(broken) = self.t.check_invariants() {
                panic!("invariant broken: {broken}");
            }
        }

        fn all_jobs(&self) -> Vec<JobId> {
            VAULTS.iter().flat_map(|v| self.t.job_ids(v)).collect()
        }

        fn states(&self) -> BTreeMap<JobId, JobState> {
            self.all_jobs()
                .into_iter()
                .map(|id| (id.clone(), self.t.job_state(&id)))
                .collect()
        }

        /// Stores a page and checks that exactly the jobs it completed are reported ready.
        fn store(&mut self, vault: &str, page: &str) {
            let before = self.states();
            let wanted = self.t.needed_hashes(vault).contains(page)
                || self.t.inflight_hashes(vault).contains(page);
            assert_eq!(self.t.accepts_block(vault, page), wanted, "accepts_block");
            if !wanted {
                return;
            }
            let ready = self.t.on_block_stored(vault, page, BLOCK_SIZE, self.now);
            assert!(
                !self.t.accepts_block(vault, page),
                "a stored page is no longer wanted"
            );
            let turned: Vec<JobId> = self
                .states()
                .into_iter()
                .filter(|(id, state)| {
                    *state == JobState::Ready && before.get(id) != Some(&JobState::Ready)
                })
                .map(|(id, _)| id)
                .collect();
            let mut reported = ready.clone();
            reported.sort();
            assert_eq!(reported, turned, "jobs reported ready");
        }

        fn apply(&mut self, act: &Act) {
            let requests = self.t.outstanding_requests();
            let picked = |pick: u8| {
                let request = requests.get(pick as usize % requests.len().max(1))?.clone();
                Some((
                    request.peer,
                    request.request_id,
                    request.hashes,
                    request.vault_id,
                ))
            };
            let jobs = self.all_jobs();
            let picked_job =
                |pick: u8| (!jobs.is_empty()).then(|| jobs[pick as usize % jobs.len()].clone());
            match act {
                Act::AddJob {
                    vault,
                    origin,
                    seq,
                    site,
                    pages,
                    peer: from,
                } => {
                    let id = job(
                        VAULTS[*vault as usize % 2],
                        &format!("node-{}", origin % 2),
                        i64::from(*seq),
                    );
                    let site = SITES[*site as usize % 3];
                    let missing = pages.iter().map(|p| hash(*p)).collect();
                    let known = self.t.job_state(&id);
                    let before = self.states();
                    let requests_before = self.t.outstanding_requests();
                    let out = self.t.add_job(
                        id.clone(),
                        site_op(&id, site),
                        missing,
                        &peer(from % PEERS),
                        self.now,
                    );
                    // Adding a job never replaces, cancels or disturbs another, whatever
                    // their origins, seqs and sites.
                    assert!(out.superseded.is_empty(), "add_job superseded a job");
                    assert!(out.cancels.is_empty(), "add_job cancelled a request");
                    assert_ne!(out.state, JobState::Superseded);
                    assert_eq!(self.t.job_state(&id), out.state);
                    let after = self.states();
                    for (other, state) in &before {
                        if *other != id {
                            assert_eq!(after.get(other), Some(state), "another job changed");
                        }
                    }
                    assert_eq!(self.t.outstanding_requests(), requests_before);
                    if known != JobState::Unknown {
                        assert_eq!(out.state, known, "announcing a known job again");
                    } else if pages.is_empty() {
                        assert_eq!(out.state, JobState::Ready);
                    }
                }
                Act::NextRequest {
                    peer: to,
                    window_pages,
                } => {
                    let to = peer(to % PEERS);
                    let before = self.t.window_left(&to);
                    let limit = window_pages * BLOCK_SIZE;
                    if let Some(plan) = self.t.next_request(&to, limit, self.now) {
                        assert!(!plan.hashes.is_empty());
                        assert!(plan.hashes.len() <= BLOCK_REQUEST_MAX_HASHES);
                        assert!(plan.hashes.len() * BLOCK_SIZE <= limit.min(before));
                        assert_eq!(plan.deadline_ms, self.now + BLOCK_REQUEST_DEADLINE_MS);
                        let inflight = self.t.inflight_hashes(&plan.vault_id);
                        assert!(plan.hashes.iter().all(|h| inflight.contains(h)));
                        let unique: BTreeSet<&String> = plan.hashes.iter().collect();
                        assert_eq!(unique.len(), plan.hashes.len());
                    }
                }
                Act::Store { pick } => {
                    if let Some((_, _, pages, vault)) = picked(*pick) {
                        self.store(&vault, &pages[0]);
                    }
                }
                Act::Offer { vault, page } => {
                    self.store(VAULTS[*vault as usize % 2], &hash(*page));
                }
                Act::Fail { pick, error } => {
                    if let Some((from, id, pages, _)) = picked(*pick) {
                        let error = ERRORS[*error as usize % ERRORS.len()];
                        self.t
                            .on_block_failed(&from, id, &pages[0], error, self.now);
                        let still = self.t.outstanding_requests().into_iter().any(|o| {
                            o.peer == from && o.request_id == id && o.hashes.contains(&pages[0])
                        });
                        assert!(!still, "a failed page left its request");
                    }
                }
                Act::WriteFailed { pick } => {
                    if let Some((from, id, pages, vault)) = picked(*pick) {
                        self.t.on_local_write_failed(&from, id, &pages[0], self.now);
                        assert_eq!(self.t.blocking(&vault), Some(BlockingReason::LocalStorage));
                        assert!(
                            self.t
                                .next_request(&from, BLOCK_SIZE, self.now)
                                .is_none_or(|p| p.vault_id != vault)
                        );
                    }
                }
                Act::Done { pick } => {
                    if let Some((from, id, _, _)) = picked(*pick) {
                        self.t.on_request_done(&from, id, self.now);
                        let still = self
                            .t
                            .outstanding_requests()
                            .into_iter()
                            .any(|o| o.peer == from && o.request_id == id);
                        assert!(!still, "a done request is still outstanding");
                    }
                }
                Act::Stray {
                    peer: from,
                    request,
                    page,
                } => {
                    let from = peer(from % (PEERS + 1));
                    let request = 10_000 + u64::from(*request);
                    let needed: Vec<_> = VAULTS.iter().map(|v| self.t.needed_hashes(v)).collect();
                    let inflight: Vec<_> =
                        VAULTS.iter().map(|v| self.t.inflight_hashes(v)).collect();
                    self.t.on_block_failed(
                        &from,
                        request,
                        &hash(u64::from(*page)),
                        BlockError::Missing,
                        self.now,
                    );
                    self.t
                        .on_local_write_failed(&from, request, &hash(u64::from(*page)), self.now);
                    self.t.on_request_done(&from, request, self.now);
                    // A real request, but a page it does not hold.
                    if let Some((owner, id, _, _)) = picked(*page) {
                        self.t.on_block_failed(
                            &owner,
                            id,
                            &hash(POOL + 1),
                            BlockError::Missing,
                            self.now,
                        );
                    }
                    let needed_after: Vec<_> =
                        VAULTS.iter().map(|v| self.t.needed_hashes(v)).collect();
                    let inflight_after: Vec<_> =
                        VAULTS.iter().map(|v| self.t.inflight_hashes(v)).collect();
                    assert_eq!(
                        (needed, inflight),
                        (needed_after, inflight_after),
                        "stray events"
                    );
                }
                Act::Advance { ms } => {
                    self.now += ms;
                    let before = self.t.outstanding_requests();
                    let expired = self.t.on_deadline(self.now);
                    let after = self.t.outstanding_requests();
                    for (from, id) in &expired {
                        let same = |o: &OutstandingRequest| o.peer == *from && o.request_id == *id;
                        assert!(before.iter().any(same));
                        assert!(!after.iter().any(same));
                    }
                    assert!(
                        self.t.next_deadline_ms().is_none_or(|at| at > self.now),
                        "on_deadline left something due"
                    );
                }
                Act::Recheck { pick, pages } => {
                    if let Some(id) = picked_job(*pick) {
                        let missing: Vec<String> = pages.iter().map(|p| hash(*p)).collect();
                        let was = self.t.job_state(&id);
                        let out = self.t.on_recheck(&id, missing.clone(), self.now);
                        let now_missing = self.t.job_missing(&id).expect("rechecked job");
                        assert_eq!(now_missing, missing.iter().cloned().collect());
                        match (was, missing.is_empty()) {
                            (_, true) => assert_eq!(out.state, JobState::Ready),
                            // A parked job that shrank may now fit.
                            (JobState::Parked, false) => {
                                assert!(matches!(out.state, JobState::Parked | JobState::Fetching))
                            }
                            (_, false) => assert_eq!(out.state, JobState::Fetching),
                        }
                    }
                }
                Act::PeerGone { peer: gone } => {
                    let gone = peer(gone % PEERS);
                    self.t.on_peer_gone(&gone, self.now);
                    assert!(self.t.outstanding_requests().iter().all(|o| o.peer != gone));
                    assert_eq!(self.t.window_left(&gone), 0);
                    assert!(self.t.next_request(&gone, usize::MAX, self.now).is_none());
                }
                Act::Cancel { pick } => {
                    if let Some(id) = picked_job(*pick) {
                        let before = self.t.outstanding_requests();
                        let cancels = self.t.cancel_job(&id);
                        let after = self.t.outstanding_requests();
                        for (from, request) in &cancels {
                            let same = |o: &OutstandingRequest| {
                                o.peer == *from && o.request_id == *request
                            };
                            assert!(before.iter().any(same));
                            assert!(!after.iter().any(same));
                        }
                        assert_eq!(self.t.job_state(&id), JobState::Unknown);
                    }
                }
                Act::Supersede { pick } => {
                    if let Some(id) = picked_job(*pick) {
                        let before = self.t.outstanding_requests();
                        let jobs_before = self.all_jobs();
                        let superseded = self.t.counters(&id.vault_id).jobs_superseded;
                        let cancels = self.t.supersede_job(&id);
                        let after = self.t.outstanding_requests();
                        for (from, request) in &cancels {
                            let same = |o: &OutstandingRequest| {
                                o.peer == *from && o.request_id == *request
                            };
                            assert!(before.iter().any(same));
                            assert!(!after.iter().any(same));
                        }
                        assert_eq!(self.t.job_state(&id), JobState::Unknown);
                        let left: Vec<JobId> =
                            jobs_before.into_iter().filter(|j| *j != id).collect();
                        assert_eq!(self.all_jobs(), left, "only the named job goes");
                        assert_eq!(
                            self.t.counters(&id.vault_id).jobs_superseded,
                            superseded + 1
                        );
                        assert!(self.t.supersede_job(&id).is_empty(), "already gone");
                    }
                }
                Act::Finish { pick } => {
                    let ready: Vec<JobId> = jobs
                        .iter()
                        .filter(|id| self.t.job_state(id) == JobState::Ready)
                        .cloned()
                        .collect();
                    if !ready.is_empty() {
                        let id = &ready[*pick as usize % ready.len()];
                        assert!(self.t.finish_job(id).is_some());
                        assert_eq!(self.t.job_state(id), JobState::Unknown);
                    }
                }
                Act::Foreground {
                    holder,
                    vault,
                    site,
                    clear,
                } => {
                    let target = ForegroundTarget {
                        vault_id: VAULTS[*vault as usize % 2].into(),
                        site_key: SITES[*site as usize % 3].into(),
                        origin: None,
                    };
                    let holder = format!("client-{}", holder % 2);
                    self.t.set_foreground(&holder, (!clear).then_some(target));
                }
                Act::StateChange { vault } => {
                    let vault = VAULTS[*vault as usize % 2];
                    self.t.on_state_change(vault, self.now);
                    assert!(self.t.stalled_jobs(vault).is_empty());
                    assert!(!matches!(
                        self.t.blocking(vault),
                        Some(BlockingReason::SourceMissing | BlockingReason::LocalStorage)
                    ));
                }
            }
            self.check();
        }

        /// Ends every outstanding request, each in a different way.
        fn terminate_requests(&mut self) {
            for (n, request) in self.t.outstanding_requests().into_iter().enumerate() {
                let (from, id, pages) = (request.peer, request.request_id, request.hashes);
                match n % 5 {
                    0 => self.t.on_request_done(&from, id, self.now),
                    1 => {
                        for page in &pages {
                            self.t
                                .on_block_failed(&from, id, page, ERRORS[n % 8], self.now);
                        }
                    }
                    2 => {
                        for page in &pages {
                            self.store(&request.vault_id, page);
                        }
                    }
                    3 => {
                        self.now += BLOCK_REQUEST_DEADLINE_MS;
                        self.t.on_deadline(self.now);
                    }
                    _ => self.t.on_peer_gone(&from, self.now),
                }
                self.check();
            }
        }
    }

    /// Any sequence of scheduler events keeps every invariant ([`Transfers::check_invariants`]:
    /// `needed ∪ inflight` is exactly what the fetching jobs miss, each in-flight page is on
    /// one request, backoffs are bounded). Once every request has ended nothing is in flight,
    /// and a healthy source then completes every job: no page is ever stuck.
    #[tear_pbt::test(runs = 400)]
    fn the_scheduler_never_loses_or_strands_a_page(script: Script) {
        let mut sim = Sim {
            t: Transfers::with_needed_cap(script.needed_cap),
            now: 0,
        };
        for act in &script.acts {
            sim.apply(act);
        }

        sim.terminate_requests();
        assert!(sim.t.outstanding_requests().is_empty());
        for vault in VAULTS {
            assert!(
                sim.t.inflight_hashes(vault).is_empty(),
                "in flight with no request"
            );
        }

        // A healthy session announces every job and serves whatever is asked.
        let healthy: PeerKey = ("node-healthy".into(), 99);
        for id in sim.all_jobs() {
            let missing = sim.t.job_missing(&id).unwrap().into_iter().collect();
            let op = sim.t.pending(&id).unwrap().clone();
            sim.t.add_job(id, op, missing, &healthy, sim.now);
        }
        for vault in VAULTS {
            sim.t.on_state_change(vault, sim.now);
        }
        sim.check();
        for _round in 0..200 {
            sim.now += RETRY_CAP_MS + 1;
            assert!(sim.t.on_deadline(sim.now).is_empty());
            while let Some(plan) = sim.t.next_request(&healthy, usize::MAX, sim.now) {
                for page in &plan.hashes {
                    sim.store(&plan.vault_id, page);
                }
                sim.t.on_request_done(&healthy, plan.request_id, sim.now);
                sim.check();
            }
            let ready: Vec<JobId> = sim
                .all_jobs()
                .into_iter()
                .filter(|id| sim.t.job_state(id) == JobState::Ready)
                .collect();
            if ready.is_empty() {
                break;
            }
            for id in ready {
                assert!(sim.t.finish_job(&id).is_some());
            }
            sim.check();
        }
        assert_eq!(
            sim.all_jobs(),
            vec![],
            "jobs a healthy source could not finish"
        );
        for vault in VAULTS {
            assert!(sim.t.needed_hashes(vault).is_empty());
            assert!(sim.t.inflight_hashes(vault).is_empty());
            assert_eq!(sim.t.depths(vault, sim.now), QueueDepths::default());
        }
    }

    // -----------------------------------------------------------------------------------------
    // Outbound scheduling
    // -----------------------------------------------------------------------------------------

    fn flow(job: u64, foreground: bool) -> FlowKey {
        FlowKey {
            vault: 0,
            job,
            foreground,
        }
    }

    /// A frame of `size` bytes whose `enqueued_ms` carries its identity.
    fn frame(size: usize, flow: FlowKey, id: u64) -> Frame {
        Frame::new(vec![0; size], flow, id)
    }

    fn pop_lanes(drr: &mut DrrScheduler, count: usize) -> Vec<Lane> {
        (0..count)
            .filter_map(|_| drr.pop())
            .map(|(lane, _)| lane)
            .collect()
    }

    #[test]
    fn control_goes_first_but_cannot_starve_the_other_lanes() {
        let mut drr = DrrScheduler::new();
        assert!(drr.pop().is_none());
        for id in 0..64 {
            drr.try_push_control(frame(4096, FlowKey::default(), id))
                .unwrap();
        }
        assert_eq!(drr.depths(), [CONTROL_QUEUE_MAX_BYTES, 0, 0]);
        assert_eq!(
            drr.try_push_control(frame(1, FlowKey::default(), 99)),
            Err(ControlFull)
        );
        assert!(
            drr.try_push_control(frame(0, FlowKey::default(), 99))
                .is_ok()
        );
        for id in 0..8 {
            drr.push(Lane::Data, frame(1024, flow(1, false), id));
        }
        // 64 KiB of control, one data frame, 64 KiB of control, and so on.
        let lanes = pop_lanes(&mut drr, 34);
        let mut expected = vec![Lane::Control; 16];
        expected.push(Lane::Data);
        expected.extend(vec![Lane::Control; 16]);
        expected.push(Lane::Data);
        assert_eq!(lanes, expected);
        // With nothing else queued, control is not held back.
        let mut alone = DrrScheduler::new();
        for id in 0..40 {
            alone
                .try_push_control(frame(4096, FlowKey::default(), id))
                .unwrap();
        }
        assert_eq!(pop_lanes(&mut alone, 40), vec![Lane::Control; 40]);
        assert!(alone.is_empty());
    }

    /// Found by the property tests: frames that add nothing to the burst would hold the other
    /// lanes back for ever.
    #[test]
    fn empty_control_frames_still_yield_to_the_other_lanes() {
        let mut drr = DrrScheduler::new();
        drr.push(Lane::Data, frame(10, flow(1, false), 0));
        for id in 0..2 * CONTROL_BURST_BYTES as u64 {
            drr.try_push_control(frame(0, FlowKey::default(), id))
                .unwrap();
        }
        let lanes = pop_lanes(&mut drr, CONTROL_BURST_BYTES + 1);
        assert_eq!(lanes.last(), Some(&Lane::Data));
        assert!(
            lanes[..CONTROL_BURST_BYTES]
                .iter()
                .all(|l| *l == Lane::Control)
        );
    }

    /// Before the fix an empty frame cost its flow and its lane nothing, so a stream of them
    /// never used up a deficit and the flow or lane beside it waited for ever.
    #[test]
    fn empty_frames_cannot_starve_a_sibling_flow_or_lane() {
        // Two flows in one lane: the empty frames of one use up its quantum.
        let mut drr = DrrScheduler::new();
        for id in 0..2 * Q as u64 {
            drr.push(Lane::Data, frame(0, flow(1, false), id));
        }
        drr.push(Lane::Data, frame(10, flow(2, false), 0));
        assert_eq!(drr.depths(), [0, 0, 10]);
        let mut sibling_at = None;
        for n in 0..=Q {
            let (lane, out) = drr.pop().unwrap();
            assert_eq!(lane, Lane::Data);
            if out.flow == flow(2, false) {
                sibling_at = Some(n);
                break;
            }
        }
        assert_eq!(sibling_at, Some(Q), "after one quantum of empty frames");
        assert_eq!(drr.depths(), [0, 0, 0], "empty frames add no bytes");
        assert!(!drr.is_empty(), "but they are still queued");

        // Two lanes: Meta's empty frames use up its three quanta, then Data goes.
        let mut drr = DrrScheduler::new();
        for id in 0..4 * Q as u64 {
            drr.push(Lane::Meta, frame(0, flow(1, false), id));
        }
        drr.push(Lane::Data, frame(10, flow(1, false), 0));
        let lanes = pop_lanes(&mut drr, META_WEIGHT * Q + 1);
        assert_eq!(lanes.last(), Some(&Lane::Data));
        assert!(lanes[..META_WEIGHT * Q].iter().all(|l| *l == Lane::Meta));
        // Everything still drains, in order.
        let rest = pop_lanes(&mut drr, 2 * Q);
        assert_eq!(rest.len(), Q);
        assert!(drr.is_empty() && drr.pop().is_none());
    }

    #[test]
    fn room_checks_do_not_overflow_on_huge_sizes() {
        let mut drr = DrrScheduler::new();
        for lane in LANES {
            drr.push(lane, frame(1, flow(1, false), 0));
            assert!(!drr.has_room(lane, usize::MAX), "{lane:?}");
            assert!(!drr.has_room(lane, usize::MAX - 1), "{lane:?}");
            assert!(drr.has_room(lane, 1), "{lane:?}");
        }
        assert_eq!(
            drr.try_push_control(Frame {
                bytes: Vec::new(),
                flow: FlowKey::default(),
                enqueued_ms: 0,
            }),
            Ok(())
        );
        assert!(!lane_has_room(Lane::Control, usize::MAX, usize::MAX));
        assert!(!lane_has_room(Lane::Meta, usize::MAX, 1));
        assert!(!lane_has_room(Lane::Data, 1, usize::MAX));
    }

    #[test]
    fn meta_and_data_share_three_to_one_and_borrow_idle_share() {
        let mut drr = DrrScheduler::new();
        for id in 0..400 {
            drr.push(Lane::Meta, frame(16 * 1024, flow(1, false), id));
            drr.push(Lane::Data, frame(16 * 1024, flow(1, false), id));
        }
        let lanes = pop_lanes(&mut drr, 160);
        let data = lanes.iter().filter(|l| **l == Lane::Data).count();
        assert_eq!(data, 40, "a quarter of the frames");
        // Each round is 192 KiB of Meta, then 64 KiB of Data.
        assert_eq!(lanes[..12], [Lane::Meta; 12]);
        assert_eq!(lanes[12..16], [Lane::Data; 4]);

        // Data alone gets everything, at once.
        let mut drr = DrrScheduler::new();
        for id in 0..20 {
            drr.push(Lane::Data, frame(60_000, flow(1, false), id));
        }
        assert_eq!(pop_lanes(&mut drr, 20), vec![Lane::Data; 20]);
        assert!(drr.is_empty() && drr.pop().is_none());
    }

    #[test]
    fn a_five_megabyte_meta_frame_waits_for_its_credit() {
        let mut drr = DrrScheduler::new();
        let big = 5 * 1024 * 1024;
        drr.push(Lane::Meta, frame(big, flow(1, false), 0));
        drr.push(Lane::Meta, frame(big, flow(1, false), 1));
        for id in 0..200 {
            drr.push(Lane::Data, frame(32 * 1024, flow(1, false), id));
        }
        let mut data_before_first_meta = 0;
        let mut data_between = 0;
        let mut metas = 0;
        while metas < 2 {
            match drr.pop().unwrap().0 {
                Lane::Meta => metas += 1,
                Lane::Data if metas == 0 => data_before_first_meta += 32 * 1024,
                _ => data_between += 32 * 1024,
            }
        }
        // Each 5 MiB of Meta is paid for with a third as much Data, less one quantum of slack.
        assert!(
            data_before_first_meta + Q >= big / 3,
            "{data_before_first_meta}"
        );
        assert!(data_between + Q >= big / 3, "{data_between}");
        assert!(data_between <= big / 3 + Q);

        // Alone, the same frame goes out immediately.
        let mut drr = DrrScheduler::new();
        drr.push(Lane::Meta, frame(big, flow(1, false), 0));
        assert_eq!(drr.pop().unwrap().0, Lane::Meta);
    }

    #[test]
    fn lane_caps_admit_one_oversized_frame_when_empty() {
        let mut drr = DrrScheduler::new();
        assert!(drr.has_room(Lane::Meta, 5 * 1024 * 1024));
        assert!(drr.has_room(Lane::Data, 5 * 1024 * 1024));
        assert!(!drr.has_room(Lane::Control, CONTROL_QUEUE_MAX_BYTES + 1));
        drr.push(
            Lane::Meta,
            frame(META_QUEUE_MAX_BYTES - 10, flow(1, false), 0),
        );
        assert!(drr.has_room(Lane::Meta, 10));
        assert!(!drr.has_room(Lane::Meta, 11));
        drr.push(Lane::Data, frame(DATA_QUEUE_MAX_BYTES, flow(1, false), 0));
        assert!(!drr.has_room(Lane::Data, 1));
        assert!(drr.has_room(Lane::Data, 0));
        assert_eq!(
            drr.depths(),
            [0, META_QUEUE_MAX_BYTES - 10, DATA_QUEUE_MAX_BYTES]
        );
    }

    #[test]
    fn foreground_flows_get_four_times_the_share_and_stay_in_order() {
        let mut drr = DrrScheduler::new();
        for id in 0..400 {
            drr.push(Lane::Data, frame(16 * 1024, flow(1, false), id));
            drr.push(Lane::Data, frame(16 * 1024, flow(2, true), id));
        }
        let mut next = [0u64; 2];
        let mut foreground = 0;
        for _ in 0..200 {
            let (_, out) = drr.pop().unwrap();
            let at = usize::from(out.flow.foreground);
            assert_eq!(out.enqueued_ms, next[at], "frames of a flow stay in order");
            next[at] += 1;
            foreground += at;
        }
        assert_eq!(foreground, 160, "four fifths of the frames");
    }

    #[derive(Clone, Debug, Arbitrary)]
    enum QueueAct {
        #[arbitrary(weight = 4)]
        Push {
            #[arbitrary(with = gens::usize_range(0..=2))]
            lane: usize,
            #[arbitrary(with = gens::u32_range(0..=1))]
            vault: u32,
            #[arbitrary(with = gens::u64_range(0..=2))]
            job: u64,
            foreground: bool,
            #[arbitrary(with = gens::frequency([
                (6, gens::usize_range(0..=70_000)),
                (2, gens::usize_range(70_000..=600_000)),
                (1, gens::usize_range(4_000_000..=5_242_880)),
            ]))]
            size: usize,
        },
        #[arbitrary(weight = 3)]
        Pop,
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct QueueScript {
        #[arbitrary(with = gens::vec(QueueAct::arbitrary(), 0..=150))]
        acts: Vec<QueueAct>,
    }

    const LANES: [Lane; 3] = [Lane::Control, Lane::Meta, Lane::Data];

    /// Under any mix of arrivals and sizes: every frame leaves exactly once, frames of one
    /// flow leave in order, the scheduler never idles with work queued, the caps hold, and
    /// Control never sends more than its burst while Meta or Data waits.
    #[tear_pbt::test(runs = 400)]
    fn the_outbox_never_loses_reorders_or_starves_frames(script: QueueScript) {
        let mut drr = DrrScheduler::new();
        let mut queued: BTreeMap<(Lane, FlowKey), VecDeque<(u64, usize)>> = BTreeMap::new();
        let mut depths = [0usize; 3];
        let mut next_id = 0;
        let mut control_run = 0;
        let mut popped = 0;
        let mut pushed = 0;
        let pops = script.acts.len() + 200;
        let drain = std::iter::repeat_n(&QueueAct::Pop, pops);
        for act in script.acts.iter().chain(drain) {
            match act {
                QueueAct::Push {
                    lane,
                    vault,
                    job,
                    foreground,
                    size,
                } => {
                    let lane = LANES[*lane];
                    let key = FlowKey {
                        vault: *vault,
                        job: *job,
                        foreground: *foreground,
                    };
                    let at = lane.index();
                    let room = match lane {
                        Lane::Control => depths[0] + size <= CONTROL_QUEUE_MAX_BYTES,
                        Lane::Meta => depths[1] == 0 || depths[1] + size <= META_QUEUE_MAX_BYTES,
                        Lane::Data => depths[2] == 0 || depths[2] + size <= DATA_QUEUE_MAX_BYTES,
                    };
                    prop_assert_eq!(drr.has_room(lane, *size), room);
                    let frame = frame(*size, key, next_id);
                    if lane == Lane::Control {
                        prop_assert_eq!(drr.try_push_control(frame).is_ok(), room);
                    } else if room {
                        drr.push(lane, frame);
                    }
                    if room {
                        if depths[1] + depths[2] == 0 && lane != Lane::Control {
                            // Meta or Data starts waiting now.
                            control_run = 0;
                        }
                        queued
                            .entry((lane, key))
                            .or_default()
                            .push_back((next_id, *size));
                        depths[at] += size;
                        next_id += 1;
                        pushed += 1;
                    }
                }
                QueueAct::Pop => {
                    let waiting = depths[1] + depths[2] > 0
                        || queued.keys().any(|(lane, _)| *lane != Lane::Control);
                    let Some((lane, out)) = drr.pop() else {
                        prop_assert!(queued.is_empty(), "idle with frames queued");
                        continue;
                    };
                    let flow_queue = queued.get_mut(&(lane, out.flow));
                    let expected = flow_queue.and_then(VecDeque::pop_front);
                    prop_assert_eq!(expected, Some((out.enqueued_ms, out.len())), "flow order");
                    if queued
                        .get(&(lane, out.flow))
                        .is_some_and(VecDeque::is_empty)
                    {
                        queued.remove(&(lane, out.flow));
                    }
                    depths[lane.index()] -= out.len();
                    popped += 1;
                    if lane == Lane::Control {
                        if waiting {
                            prop_assert!(
                                control_run < CONTROL_BURST_BYTES,
                                "control sent {control_run} bytes while other lanes waited"
                            );
                        }
                        control_run += out.len();
                    } else {
                        control_run = 0;
                    }
                }
            }
            prop_assert_eq!(drr.depths(), depths);
        }
        prop_assert!(queued.is_empty() && drr.is_empty(), "frames left behind");
        prop_assert_eq!(popped, pushed);
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct ShareCase {
        /// Meta frames up to 5 MiB, cycled.
        #[arbitrary(with = gens::vec(gens::frequency([
            (3, gens::usize_range(1..=200_000)),
            (2, gens::usize_range(1_000_000..=5_242_880)),
        ]), 1..=8))]
        meta: Vec<usize>,
        #[arbitrary(with = gens::vec(gens::usize_range(1..=65_536), 1..=8))]
        data: Vec<usize>,
        #[arbitrary(with = gens::vec(gens::usize_range(64..=30_000), 1..=8))]
        control: Vec<usize>,
        #[arbitrary(with = gens::usize_range(1..=400))]
        pops: usize,
    }

    /// With Meta and Data both always backlogged, and Control arriving as fast as its queue
    /// takes it, Data gets at least a quarter of the non-control bytes at every point in the
    /// run, whatever the frame sizes, even with 5 MiB Meta frames. Meta gets its three
    /// quarters, and Control never holds the others back for more than its burst.
    #[tear_pbt::test(runs = 300)]
    fn data_always_gets_a_quarter_of_the_non_control_bytes(case: ShareCase) {
        let mut drr = DrrScheduler::new();
        let any = flow(1, false);
        let largest_data = *case.data.iter().max().unwrap();
        let largest_meta = *case.meta.iter().max().unwrap();
        let largest_control = *case.control.iter().max().unwrap();
        let mut sent = [0usize; 3];
        let mut backlog = [0usize; 3];
        let mut pushed = [0usize; 3];
        let mut control_run = 0;
        let mut step = 0;
        while step < case.pops {
            // Keep both lanes backlogged, as a busy session would.
            while backlog[1] < 2 {
                drr.push(
                    Lane::Meta,
                    frame(case.meta[pushed[1] % case.meta.len()], any, 0),
                );
                pushed[1] += 1;
                backlog[1] += 1;
            }
            while backlog[2] < 2 {
                drr.push(
                    Lane::Data,
                    frame(case.data[pushed[2] % case.data.len()], any, 0),
                );
                pushed[2] += 1;
                backlog[2] += 1;
            }
            let size = case.control[pushed[0] % case.control.len()];
            if drr
                .try_push_control(frame(size, FlowKey::default(), 0))
                .is_ok()
            {
                pushed[0] += 1;
            }
            let (lane, out) = drr.pop().expect("backlogged");
            sent[lane.index()] += out.len();
            if lane == Lane::Control {
                control_run += out.len();
                prop_assert!(
                    control_run < CONTROL_BURST_BYTES + largest_control,
                    "control ran for {control_run} bytes"
                );
                continue;
            }
            control_run = 0;
            backlog[lane.index()] -= 1;
            step += 1;
            let (meta, data) = (sent[1], sent[2]);
            prop_assert!(
                meta <= 3 * data + 3 * largest_data + 6 * Q,
                "data starved: meta {meta}, data {data}"
            );
            prop_assert!(
                3 * data <= meta + largest_meta + 6 * Q,
                "meta starved: meta {meta}, data {data}"
            );
        }
        // Over a long enough run the floor is the plain ratio.
        let (meta, data) = (sent[1], sent[2]);
        let slack = 3 * largest_data + 6 * Q;
        if meta + data >= 40 * slack {
            prop_assert!(
                data * 100 >= (meta + data) * 24,
                "data share: meta {meta}, data {data}"
            );
        }
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct FlowCase {
        #[arbitrary(with = gens::vec(gens::usize_range(1..=65_536), 1..=8))]
        foreground: Vec<usize>,
        #[arbitrary(with = gens::vec(gens::vec(gens::usize_range(1..=65_536), 1..=6), 1..=3))]
        background: Vec<Vec<usize>>,
        data_lane: bool,
        #[arbitrary(with = gens::usize_range(1..=600))]
        pops: usize,
    }

    /// A foreground flow competing with background flows in its lane gets four times the
    /// bytes of each (so at least three times, once the slack is covered), at every point in
    /// the run and for any frame sizes.
    #[tear_pbt::test(runs = 300)]
    fn a_foreground_flow_gets_at_least_three_times_a_background_flow(case: FlowCase) {
        let lane = if case.data_lane {
            Lane::Data
        } else {
            Lane::Meta
        };
        let mut drr = DrrScheduler::new();
        let mut sizes = vec![case.foreground.clone()];
        sizes.extend(case.background.iter().cloned());
        let flows: Vec<FlowKey> = (0..sizes.len()).map(|i| flow(i as u64, i == 0)).collect();
        let largest_foreground = *case.foreground.iter().max().unwrap();
        let mut pushed = vec![0usize; flows.len()];
        let mut backlog = vec![0usize; flows.len()];
        let mut sent = vec![0usize; flows.len()];
        let slack = 8 * Q + largest_foreground;
        for _ in 0..case.pops {
            for (i, key) in flows.iter().enumerate() {
                while backlog[i] < 2 {
                    let size = sizes[i][pushed[i] % sizes[i].len()];
                    drr.push(lane, frame(size, *key, pushed[i] as u64));
                    pushed[i] += 1;
                    backlog[i] += 1;
                }
            }
            let (from, out) = drr.pop().expect("backlogged");
            prop_assert_eq!(from, lane);
            let i = out.flow.job as usize;
            prop_assert_eq!(
                out.enqueued_ms as usize,
                pushed[i] - backlog[i],
                "flow order"
            );
            backlog[i] -= 1;
            sent[i] += out.len();
            for background in &sent[1..] {
                prop_assert!(
                    4 * background <= sent[0] + slack,
                    "foreground {} vs background {background}",
                    sent[0]
                );
            }
        }
        for background in &sent[1..] {
            if *background >= slack {
                prop_assert!(sent[0] >= 3 * background);
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Async outbox
    // -----------------------------------------------------------------------------------------

    async fn pending<F: std::future::Future>(future: F) -> bool {
        tokio::time::timeout(std::time::Duration::from_millis(50), future)
            .await
            .is_err()
    }

    #[tokio::test]
    async fn reserve_holds_producers_back_until_the_writer_makes_room() {
        let outbox = Outbox::new();
        let any = flow(1, false);
        for id in 0..4 {
            let permit = outbox.reserve(Lane::Data, 256 * 1024).await.unwrap();
            assert_eq!(permit.lane(), Lane::Data);
            outbox.push(permit, frame(256 * 1024, any, id));
        }
        assert_eq!(outbox.depths(), [0, 0, DATA_QUEUE_MAX_BYTES]);
        assert!(
            pending(outbox.reserve(Lane::Data, 1)).await,
            "the lane is full"
        );
        // Other lanes are unaffected.
        let meta = outbox.reserve(Lane::Meta, 5 * 1024 * 1024).await.unwrap();
        assert!(
            pending(outbox.reserve(Lane::Meta, 1)).await,
            "reserved room counts"
        );
        drop(meta);
        let meta = outbox.reserve(Lane::Meta, 1).await.unwrap();
        outbox.push(meta, frame(1, any, 9));
        // The control lane takes exactly its cap, and room held there counts as well.
        let control = outbox
            .reserve(Lane::Control, CONTROL_QUEUE_MAX_BYTES)
            .await
            .unwrap();
        assert!(pending(outbox.reserve(Lane::Control, 1)).await);
        assert_eq!(
            outbox.try_push_control(frame(1, FlowKey::default(), 0)),
            Err(ControlFull)
        );
        drop(control);

        let producer = tokio::spawn({
            let outbox = outbox.clone();
            async move {
                let permit = outbox.reserve(Lane::Data, 1024).await.unwrap();
                outbox.push(permit, frame(1024, any, 4));
            }
        });
        tokio::task::yield_now().await;
        assert!(!producer.is_finished());
        let (lane, _) = outbox.next().await.unwrap();
        assert_eq!(lane, Lane::Meta);
        let (lane, first) = outbox.next().await.unwrap();
        assert_eq!((lane, first.enqueued_ms), (Lane::Data, 0));
        producer.await.unwrap();
        assert_eq!(outbox.depths()[2], 3 * 256 * 1024 + 1024);
    }

    /// Before the fix an empty control lane granted a reservation of any size, so one
    /// producer could queue a control frame far past the cap that `try_push_control` enforces.
    #[tokio::test]
    async fn an_oversized_control_reservation_is_refused_even_when_the_lane_is_empty() {
        let outbox = Outbox::new();
        assert_eq!(outbox.depths(), [0, 0, 0]);
        let waiting = tokio::spawn({
            let outbox = outbox.clone();
            async move {
                let permit = outbox.reserve(Lane::Data, DATA_QUEUE_MAX_BYTES).await;
                let held = permit.is_ok();
                (held, outbox.reserve(Lane::Data, 1).await.err())
            }
        });
        tokio::task::yield_now().await;
        let refused = outbox.reserve(Lane::Control, CONTROL_QUEUE_MAX_BYTES + 1);
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), refused)
                .await
                .expect("an impossible reservation must not wait")
                .err(),
            Some(OutboxClosed)
        );
        // It is a control overflow: the session's output ends, as for `ControlFull`.
        assert!(outbox.is_closed());
        assert!(outbox.next().await.is_none());
        assert_eq!(waiting.await.unwrap(), (true, Some(OutboxClosed)));
        assert_eq!(
            outbox.reserve(Lane::Control, usize::MAX).await.err(),
            Some(OutboxClosed)
        );
    }

    #[tokio::test]
    async fn the_writer_wakes_for_new_frames_and_stops_on_close() {
        let outbox = Outbox::new();
        let writer = tokio::spawn({
            let outbox = outbox.clone();
            async move {
                let mut lanes = Vec::new();
                while let Some((lane, _)) = outbox.next().await {
                    lanes.push(lane);
                }
                lanes
            }
        });
        tokio::task::yield_now().await;
        outbox
            .try_push_control(frame(10, FlowKey::default(), 0))
            .unwrap();
        let permit = outbox.reserve(Lane::Data, 10).await.unwrap();
        outbox.push(permit, frame(10, flow(1, false), 1));
        while outbox.depths() != [0, 0, 0] {
            tokio::task::yield_now().await;
        }
        outbox.close();
        assert_eq!(writer.await.unwrap(), [Lane::Control, Lane::Data]);
        assert!(outbox.is_closed());
        assert!(outbox.next().await.is_none());
        assert_eq!(
            outbox.reserve(Lane::Meta, 1).await.err(),
            Some(OutboxClosed)
        );
        assert!(
            outbox
                .try_push_control(frame(1, FlowKey::default(), 2))
                .is_ok()
        );
        assert_eq!(
            outbox.depths(),
            [0, 0, 0],
            "frames pushed after close are dropped"
        );
    }

    #[tokio::test]
    async fn closing_fails_a_waiting_producer_and_control_overflow_is_reported() {
        let outbox = Outbox::new();
        let permit = outbox
            .reserve(Lane::Data, DATA_QUEUE_MAX_BYTES)
            .await
            .unwrap();
        let waiting = tokio::spawn({
            let outbox = outbox.clone();
            async move { outbox.reserve(Lane::Data, 1).await.err() }
        });
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        for id in 0..4 {
            outbox
                .try_push_control(frame(64 * 1024, FlowKey::default(), id))
                .unwrap();
        }
        assert_eq!(
            outbox.try_push_control(frame(1, FlowKey::default(), 5)),
            Err(ControlFull)
        );
        outbox.close();
        assert_eq!(waiting.await.unwrap(), Some(OutboxClosed));
        outbox.push(permit, frame(10, flow(1, false), 0));
        assert_eq!(outbox.depths()[2], 0);
    }
}
