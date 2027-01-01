//! Encrypted multi-vault sync store.
//!
//! Every user-content column is sealed with its vault's DEK (see `crypto`). The store is the
//! single source of truth for vaults, the vault-scoped causal op log replicated over iroh, peers
//! and their per-vault grants. Domain logic lives in sibling modules that extend [`SyncStore`]:
//! `bundles` (per-site auth+storage bundles and conflicts), `items` (bookmarks, history, tabs,
//! Space metadata) and `agents` (scoped agent tokens).

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
};

use anyhow::{Context, Result, anyhow, ensure};
use axum::http::StatusCode;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, broadcast};
use url::Url;
use uuid::Uuid;

use crate::{
    agents::Principal,
    blocks::BlockStore,
    crypto::{
        Keyring, MasterKey, RawKey, VaultKeys, dek_purpose, index_purpose, key_id_hex, random_key,
    },
    items::ItemKind,
    local_sites::{LocalSites, stays_here},
};

pub type ApiError = (StatusCode, String);

/// An error carrying the HTTP status it should surface as.
#[derive(Debug)]
pub struct HttpError(pub StatusCode, pub String);

impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.1)
    }
}

impl std::error::Error for HttpError {}

pub fn http_err(status: StatusCode, msg: impl Into<String>) -> anyhow::Error {
    HttpError(status, msg.into()).into()
}

pub fn bad_request(msg: impl Into<String>) -> anyhow::Error {
    http_err(StatusCode::BAD_REQUEST, msg)
}

pub fn not_found(msg: impl Into<String>) -> anyhow::Error {
    http_err(StatusCode::NOT_FOUND, msg)
}

pub fn conflict(msg: impl Into<String>) -> anyhow::Error {
    http_err(StatusCode::CONFLICT, msg)
}

pub fn forbidden(msg: impl Into<String>) -> anyhow::Error {
    http_err(StatusCode::FORBIDDEN, msg)
}

/// Maps a store error to an HTTP status + message.
pub fn api_err(err: anyhow::Error) -> ApiError {
    match err.downcast_ref::<HttpError>() {
        Some(HttpError(status, msg)) => (*status, msg.clone()),
        None if err.is::<crate::browser::PageDialog>() => (StatusCode::CONFLICT, format!("{err}")),
        None => (StatusCode::INTERNAL_SERVER_ERROR, format!("{err:#}")),
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------------------------
// Validation and normalization
// ---------------------------------------------------------------------------------------------

pub fn validate_vault_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    if ok {
        Ok(())
    } else {
        Err(bad_request(format!(
            "Invalid vault id '{id}' (expected 1-64 chars of a-z, 0-9, '-', '_')"
        )))
    }
}

/// Client ids announced on `/v1/client/ws`.
pub fn validate_client_id(id: &str) -> Result<String> {
    let id = id.trim();
    ensure!(
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')),
        bad_request("clientId must be 1-128 chars of [A-Za-z0-9._:-]")
    );
    Ok(id.to_string())
}

pub fn bare_domain(domain: &str) -> String {
    domain
        .trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

pub fn normalize_origin(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    match parsed.port() {
        Some(port) => Some(format!("{}://{host}:{port}", parsed.scheme())),
        None => Some(format!("{}://{host}", parsed.scheme())),
    }
}

pub fn valid_http_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(char::is_control) {
        return false;
    }
    Url::parse(trimmed).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

/// Normalized registrable site (`eTLD+1`) for a host. IP literals and single-label hosts such as
/// `localhost` are their own site; a host that is itself a public suffix is kept whole.
pub fn site_key_for_host(host: &str) -> Option<String> {
    let host = host
        .trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host.is_empty() || host.contains(['/', ' ', '@']) {
        return None;
    }
    if host.parse::<std::net::IpAddr>().is_ok() || !host.contains('.') {
        return Some(host);
    }
    Some(psl::domain_str(&host).unwrap_or(&host).to_string())
}

/// Site key for a URL, origin, cookie domain or bare host.
pub fn site_key(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.contains("://") {
        let url = Url::parse(trimmed).ok()?;
        return site_key_for_host(url.host_str()?);
    }
    site_key_for_host(trimmed)
}

// ---------------------------------------------------------------------------------------------
// Shared cookie / entry types
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PartitionKey {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_level_site: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_cross_site_ancestor: Option<bool>,
}

impl PartitionKey {
    pub fn canonical(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncedCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    #[serde(default = "default_path")]
    pub path: String,
    #[serde(default)]
    pub secure: bool,
    #[serde(default)]
    pub http_only: bool,
    #[serde(default)]
    pub host_only: bool,
    #[serde(default = "default_same_site")]
    pub same_site: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiration_date: Option<f64>,
    #[serde(default)]
    pub session: bool,
    #[serde(default = "default_store_id")]
    pub store_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partition_key: Option<PartitionKey>,
}

/// Identity of a cookie inside a jar: `(domain, path, name, partition, domain_scoped)`.
pub type CookieKey = (String, String, String, String, bool);

// Chromium treats Domain on an IP literal as host-only.
pub fn domain_scoped(domain: &str, host_only: bool) -> bool {
    !host_only
        && domain
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_err()
}

impl SyncedCookie {
    pub fn domain_bare(&self) -> String {
        bare_domain(&self.domain)
    }

    pub fn partition_key_str(&self) -> String {
        self.partition_key
            .as_ref()
            .filter(|pk| pk.top_level_site.is_some())
            .map(PartitionKey::canonical)
            .unwrap_or_default()
    }

    pub fn key(&self) -> CookieKey {
        let domain = self.domain_bare();
        let scoped = domain_scoped(&domain, self.host_only);
        (
            domain,
            self.path.clone(),
            self.name.clone(),
            self.partition_key_str(),
            scoped,
        )
    }

    /// Normalizes path/expiry; a nameless cookie must have a value.
    pub fn normalized(mut self) -> Option<Self> {
        if self.domain_bare().is_empty() || (self.name.is_empty() && self.value.is_empty()) {
            return None;
        }
        if self.path.is_empty() {
            self.path = "/".to_string();
        }
        self.expiration_date = self.expiration_date.filter(|v| v.is_finite());
        if self
            .partition_key
            .as_ref()
            .is_some_and(|pk| pk.top_level_site.is_none())
        {
            self.partition_key = None;
        }
        Some(self)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CookieDelete {
    #[serde(default)]
    pub host_only: bool,
    pub name: String,
    pub domain: String,
    #[serde(default = "default_path")]
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partition_key: Option<PartitionKey>,
}

impl CookieDelete {
    pub fn domain_bare(&self) -> String {
        bare_domain(&self.domain)
    }

    pub fn key(&self) -> CookieKey {
        let path = if self.path.is_empty() {
            "/".to_string()
        } else {
            self.path.clone()
        };
        let pk = self
            .partition_key
            .as_ref()
            .filter(|pk| pk.top_level_site.is_some())
            .map(PartitionKey::canonical)
            .unwrap_or_default();
        let domain = self.domain_bare();
        let scoped = domain_scoped(&domain, self.host_only);
        (domain, path, self.name.clone(), pk, scoped)
    }

    pub fn from_cookie(c: &SyncedCookie) -> Self {
        Self {
            name: c.name.clone(),
            domain: c.domain.clone(),
            host_only: c.host_only,
            path: c.path.clone(),
            partition_key: c.partition_key.clone(),
        }
    }
}

fn default_path() -> String {
    "/".to_string()
}

fn default_same_site() -> String {
    "unspecified".to_string()
}

fn default_store_id() -> String {
    "0".to_string()
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub device: String,
    pub name: String,
    pub browser: String,
    pub last_seen_at: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CollectionStat {
    pub count: usize,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieStat {
    pub count: usize,
    pub domains: usize,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginAggregateStat {
    pub count: usize,
    pub local_storage_keys: usize,
    pub indexed_db_dbs: usize,
    pub indexed_db_records: usize,
    pub opfs_files: usize,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncOverview {
    pub vault_id: String,
    pub cookies: CookieStat,
    pub origins: OriginAggregateStat,
    pub tabs: CollectionStat,
    pub bookmarks: CollectionStat,
    pub history: CollectionStat,
    pub sites: usize,
    pub open_conflicts: usize,
    pub devices: Vec<DeviceInfo>,
}

// ---------------------------------------------------------------------------------------------
// Ops, events and sources
// ---------------------------------------------------------------------------------------------

pub const OP_SITE_BUNDLE: &str = "site_bundle";
pub const OP_BOOKMARK: &str = "bookmark_item";
pub const OP_HISTORY: &str = "history_item";
pub const OP_TABS: &str = "tabs_snapshot";
pub const OP_SPACE: &str = "space_metadata";

/// One causal operation in a vault's replicated log. On the wire (inside the authenticated iroh
/// TLS stream) payloads are plaintext; at rest they are sealed with the vault DEK.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncOp {
    pub vault_id: String,
    pub origin_node: String,
    pub origin_seq: i64,
    pub hlc: i64,
    pub kind: String,
    pub item_key: String,
    pub payload: Value,
    #[serde(default)]
    pub tombstone: bool,
}

/// Who caused a store mutation; used to route fan-out and echo guards.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    /// Replicated from a paired peer.
    Remote { origin_node: String },
    /// A `/v1/client/ws` client connection.
    Client { conn_id: u64 },
    /// Changes read back from the daemon's own headless Chromium.
    Headless,
    /// CLI / HTTP control actions (restore, migrations).
    Local,
}

#[derive(Clone, Debug)]
pub enum StoreEvent {
    BundleApplied {
        vault_id: String,
        site_key: String,
        source: Source,
        cookie_upserts: Vec<SyncedCookie>,
        cookie_deletes: Vec<CookieDelete>,
    },
    ConflictDetected {
        conflict_id: String,
        vault_id: String,
        site_key: String,
        winner_epoch: u64,
        winner_node_id: String,
        loser_epoch: u64,
        loser_node_id: String,
    },
    ItemsChanged {
        vault_id: String,
        kind: ItemKind,
    },
    SpacesChanged {
        vault_id: String,
    },
    VaultsChanged,
    PeersChanged,
    /// The sites this device keeps to itself changed; the ones that may sync again.
    LocalSitesChanged {
        released: Vec<String>,
    },
    AgentAccessChanged {
        review_request_id: Option<String>,
    },
}

#[derive(Clone, Debug)]
pub enum ApplyResult {
    Applied,
    Duplicate,
    NeedsBlocks(Vec<String>),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerRecord {
    pub node_id: String,
    pub name: String,
    pub addr_json: String,
    pub role: String,
    pub paired_at: i64,
    pub last_seen_at: i64,
    pub revoked: bool,
    pub paused: bool,
    pub vault_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub vault_id: String,
    pub instance_id: String,
    pub name: String,
    pub color: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub is_default: bool,
    pub key_id: String,
    pub context_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBinding {
    pub context_id: String,
    pub vault_id: String,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireVaultKey {
    pub vault_id: String,
    pub name: String,
    pub color: String,
    /// DEK sealed with a key derived from the pairing ticket secret.
    pub dek: String,
}

pub struct PairingPeer {
    pub node_id: String,
    pub name: String,
    pub addr_json: String,
    pub role: String,
}

/// Cursor map exchanged with peers: `vault -> origin_node -> highest contiguous origin_seq`.
pub type Cursors = HashMap<String, HashMap<String, i64>>;

// ---------------------------------------------------------------------------------------------
// Store internals
// ---------------------------------------------------------------------------------------------

#[derive(Clone)]
pub struct Hlc(Arc<AtomicI64>);

impl Hlc {
    pub fn next(&self) -> i64 {
        let wall = now_ms();
        loop {
            let cur = self.0.load(Ordering::Relaxed);
            let next = wall.max(cur + 1);
            if self
                .0
                .compare_exchange(cur, next, Ordering::SeqCst, Ordering::Relaxed)
                .is_ok()
            {
                return next;
            }
        }
    }

    pub fn observe(&self, remote: i64) {
        // Never let a peer push our clock more than a day into the future.
        let target = remote.min(now_ms() + 86_400_000);
        self.0.fetch_max(target, Ordering::SeqCst);
    }
}

/// Shared context handed to every transaction-level store function.
pub struct Ctx {
    pub keyring: Keyring,
    pub master: MasterKey,
    pub node_id: String,
    pub hlc: Hlc,
    pub blocks: BlockStore,
    /// In-memory contiguous cursors, so that reading them costs what arrived since and not the
    /// whole log. They hold as long as no row goes: see [`Ctx::forget_cursors`].
    cursors: std::sync::Mutex<KnownCursors>,
    /// In-memory block pins of in-flight transfers: `vault -> job key -> hashes`.
    pins: std::sync::Mutex<HashMap<String, HashMap<String, HashSet<String>>>>,
    /// In-memory BLAKE3 digests of immutable open conflict bundles: `(conflict_id, epoch, node_id) -> digest`.
    conflict_digests: std::sync::Mutex<HashMap<(String, u64, String), [u8; 32]>>,
    /// Sites this store keeps no copy of. Changes only with the database lock held.
    local_sites: std::sync::RwLock<Arc<LocalSites>>,
}

impl Ctx {
    pub(crate) fn local_sites(&self) -> Arc<LocalSites> {
        self.local_sites
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(crate) fn cached_conflict_digest(
        &self,
        id: &str,
        epoch: u64,
        node_id: &str,
    ) -> Option<[u8; 32]> {
        self.conflict_digests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&(id.to_string(), epoch, node_id.to_string()))
            .copied()
    }

    pub(crate) fn cache_conflict_digest(
        &self,
        id: &str,
        epoch: u64,
        node_id: &str,
        digest: [u8; 32],
    ) {
        let mut map = self
            .conflict_digests
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if map.len() >= 16_384 {
            map.clear();
        }
        map.insert((id.to_string(), epoch, node_id.to_string()), digest);
    }

    fn lock_pins(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, HashMap<String, HashSet<String>>>> {
        self.pins.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Every hash pinned in memory for `vault`.
    pub(crate) fn pinned_blocks(&self, vault: &str) -> HashSet<String> {
        self.lock_pins()
            .get(vault)
            .map(|jobs| jobs.values().flatten().cloned().collect())
            .unwrap_or_default()
    }

    pub fn keys(&self, vault_id: &str) -> Result<Arc<VaultKeys>> {
        self.keyring
            .get(vault_id)
            .map_err(|_| not_found(format!("Unknown vault '{vault_id}'")))
    }
}

/// Side effects of a committed transaction, published after commit.
#[derive(Default)]
pub struct Effects {
    pub ops: Vec<SyncOp>,
    pub events: Vec<StoreEvent>,
    installed_keys: Vec<VaultKeys>,
    removed_keys: Vec<String>,
    pub(crate) local_sites: Option<LocalSites>,
}

#[derive(Clone)]
pub struct SyncStore {
    db: Arc<Mutex<Connection>>,
    ctx: Arc<Ctx>,
    data_dir: PathBuf,
    ops_tx: broadcast::Sender<SyncOp>,
    events_tx: broadcast::Sender<StoreEvent>,
    peer_revision: Arc<AtomicU64>,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS vaults (
    vault_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    wrapped_dek_b64 TEXT,
    wrapped_index_key_b64 TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS vault_keys (
    vault_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    wrapped_dek_b64 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, key_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS context_bindings (
    context_id TEXT PRIMARY KEY NOT NULL,
    vault_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS space_metadata (
    space_id TEXT PRIMARY KEY NOT NULL,
    context_id TEXT NOT NULL,
    vault_id TEXT NOT NULL,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    hlc INTEGER NOT NULL,
    origin_node TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS devices (
    device TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL DEFAULT 'Browser',
    browser TEXT NOT NULL DEFAULT 'Chrome',
    last_seen_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cookies (
    vault_id TEXT NOT NULL,
    site_key TEXT NOT NULL,
    cookies_enc BLOB NOT NULL,
    cookie_count INTEGER NOT NULL,
    domain_count INTEGER NOT NULL,
    http_only_count INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, site_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS origin_storage (
    vault_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    site_key TEXT NOT NULL,
    device TEXT NOT NULL,
    data_enc BLOB NOT NULL,
    local_storage_count INTEGER NOT NULL,
    indexed_db_count INTEGER NOT NULL,
    indexed_db_records INTEGER NOT NULL,
    opfs_files INTEGER NOT NULL DEFAULT 0,
    skipped_records INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    hydrated_at INTEGER,
    PRIMARY KEY(vault_id, origin)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_origin_storage_site ON origin_storage(vault_id, site_key);

CREATE TABLE IF NOT EXISTS origin_opfs (
    vault_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    path TEXT NOT NULL,
    site_key TEXT NOT NULL,
    device TEXT NOT NULL,
    size INTEGER NOT NULL,
    last_modified INTEGER NOT NULL DEFAULT 0,
    root_hash TEXT NOT NULL,
    manifest_enc BLOB NOT NULL,
    updated_at INTEGER NOT NULL,
    hydrated_at INTEGER,
    PRIMARY KEY(vault_id, origin, path)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_origin_opfs_site ON origin_opfs(vault_id, site_key);

CREATE TABLE IF NOT EXISTS opfs_uploads (
    vault_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    path TEXT NOT NULL,
    device TEXT NOT NULL,
    total INTEGER NOT NULL,
    received INTEGER NOT NULL,
    last_modified INTEGER NOT NULL,
    state_enc BLOB NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, origin, path)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS opfs_manifests (
    vault_id TEXT NOT NULL,
    root_hash TEXT NOT NULL,
    manifest_enc BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    site_key TEXT,
    PRIMARY KEY(vault_id, root_hash)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS site_bundles (
    vault_id TEXT NOT NULL,
    site_key TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    parent_epoch INTEGER NOT NULL,
    parent_node_id TEXT NOT NULL,
    bundle_enc BLOB NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, site_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS site_bundle_lineage (
    vault_id TEXT NOT NULL,
    site_key TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    parent_epoch INTEGER NOT NULL,
    parent_node_id TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, site_key, epoch, node_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS site_conflicts (
    conflict_id TEXT PRIMARY KEY NOT NULL,
    vault_id TEXT NOT NULL,
    site_key TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    parent_epoch INTEGER NOT NULL,
    parent_node_id TEXT NOT NULL,
    bundle_enc BLOB,
    winner_epoch INTEGER NOT NULL,
    winner_node_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolution TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_site_conflicts_site ON site_conflicts(vault_id, site_key);

CREATE TABLE IF NOT EXISTS site_bundle_resolves (
    vault_id TEXT NOT NULL,
    site_key TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    resolved_epoch INTEGER NOT NULL,
    resolved_node_id TEXT NOT NULL,
    PRIMARY KEY(vault_id, site_key, epoch, node_id, resolved_epoch, resolved_node_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS transfer_jobs (
    vault_id TEXT NOT NULL,
    origin_node TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    site_key TEXT NOT NULL,
    hlc INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    parent_epoch INTEGER NOT NULL,
    parent_node_id TEXT NOT NULL,
    role TEXT NOT NULL,
    anchor_origin_node TEXT,
    anchor_origin_seq INTEGER,
    state TEXT NOT NULL,
    blocked_reason TEXT,
    op_enc BLOB NOT NULL,
    blocks_total INTEGER NOT NULL,
    bytes_total INTEGER NOT NULL,
    blocks_present INTEGER NOT NULL DEFAULT 0,
    bytes_present INTEGER NOT NULL DEFAULT 0,
    via_peer TEXT,
    created_at INTEGER NOT NULL,
    progress_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, origin_node, origin_seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_transfer_jobs_site ON transfer_jobs(vault_id, site_key);

CREATE TABLE IF NOT EXISTS sync_ops (
    local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    vault_id TEXT NOT NULL,
    origin_node TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    hlc INTEGER NOT NULL,
    kind TEXT NOT NULL,
    item_key TEXT NOT NULL,
    payload_json BLOB NOT NULL,
    tombstone INTEGER NOT NULL DEFAULT 0,
    UNIQUE(vault_id, origin_node, origin_seq)
);
CREATE INDEX IF NOT EXISTS idx_sync_ops_item ON sync_ops(vault_id, origin_node, kind, item_key, origin_seq);

CREATE TABLE IF NOT EXISTS bookmarks_items (
    vault_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    item_enc BLOB NOT NULL,
    device TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    has_url INTEGER NOT NULL DEFAULT 1,
    hlc INTEGER NOT NULL,
    origin_node TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, item_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS history_items (
    vault_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    item_enc BLOB NOT NULL,
    device TEXT NOT NULL,
    last_visit_time REAL NOT NULL DEFAULT 0,
    hlc INTEGER NOT NULL,
    origin_node TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, item_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS item_tombstones (
    vault_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    key_enc BLOB NOT NULL,
    device TEXT NOT NULL,
    hlc INTEGER NOT NULL,
    origin_node TEXT NOT NULL,
    PRIMARY KEY(vault_id, kind, item_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS tabs_snapshots (
    vault_id TEXT NOT NULL,
    device TEXT NOT NULL,
    tabs_enc BLOB NOT NULL,
    tab_count INTEGER NOT NULL,
    hlc INTEGER NOT NULL,
    origin_node TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(vault_id, device)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS peers (
    node_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    addr_json TEXT NOT NULL,
    paired_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS peer_vaults (
    peer_node_id TEXT NOT NULL,
    vault_id TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    revoked_at INTEGER,
    PRIMARY KEY(peer_node_id, vault_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS pair_tickets (
    ticket_id TEXT PRIMARY KEY NOT NULL,
    secret_hash TEXT NOT NULL UNIQUE,
    vault_ids_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS agent_clients (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    vault_ids_json TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'full',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    expires_at INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS agent_requests (
    request_id TEXT PRIMARY KEY NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT,
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    poll_secret_hash TEXT NOT NULL,
    vault_ids_json TEXT NOT NULL,
    client_id TEXT,
    token_enc BLOB
) WITHOUT ROWID;
";

fn table_exists(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![name],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n > 0)
}

fn columns(db: &Connection, table: &str) -> rusqlite::Result<HashSet<String>> {
    let mut stmt = db.prepare(&format!("PRAGMA table_info({table})"))?;
    let cols = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    Ok(cols)
}

fn open_connection(path: &Path) -> Result<Connection> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
        {
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                crate::crypto::tighten_private_file(path)?;
            }
            Err(e) => return Err(e.into()),
        }
    }
    let db =
        Connection::open_with_flags(path, OpenFlags::default() | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    db.busy_timeout(std::time::Duration::from_secs(15))?;
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA secure_delete = ON;",
    )?;
    Ok(db)
}

/// Drops pre-v1 unencrypted prototype tables if present (unreleased software; fresh v1 schema).
fn drop_unreleased_v0_tables(db: &mut Connection) -> Result<()> {
    let is_v0 = table_exists(db, "cookies")? && columns(db, "cookies")?.contains("value");
    if !is_v0 {
        return Ok(());
    }
    let tx = db.transaction()?;
    for table in [
        "cookies",
        "origin_storage",
        "origin_opfs",
        "snapshots",
        "entries",
        "sync_ops",
        "pair_tickets",
        "cookie_tombstones",
        "opfs_conflicts",
    ] {
        tx.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))?;
    }
    tx.execute_batch(
        "DROP INDEX IF EXISTS idx_cookies_device;
         DROP INDEX IF EXISTS idx_sync_ops_origin;",
    )?;
    tx.commit()?;
    db.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")?;
    Ok(())
}

fn migrate_columns(db: &Connection) -> Result<()> {
    let peer_cols = columns(db, "peers")?;
    if !peer_cols.contains("role") {
        db.execute_batch("ALTER TABLE peers ADD COLUMN role TEXT NOT NULL DEFAULT 'headless';")?;
    }
    if !peer_cols.contains("paused") {
        db.execute_batch("ALTER TABLE peers ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;")?;
    }
    if !columns(db, "opfs_manifests")?.contains("site_key") {
        db.execute_batch("ALTER TABLE opfs_manifests ADD COLUMN site_key TEXT;")?;
    }
    Ok(())
}

pub const DEFAULT_COLORS: [&str; 6] = [
    "#4f46e5", "#0891b2", "#16a34a", "#d97706", "#db2777", "#7c3aed",
];

pub fn get_setting(db: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![key],
        |r| r.get(0),
    )
    .optional()
}

pub fn set_setting(db: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn load_keyring(db: &Connection, master: &MasterKey, keyring: &Keyring) -> Result<()> {
    let mut stmt = db.prepare(
        "SELECT vault_id, wrapped_dek_b64, wrapped_index_key_b64 FROM vaults WHERE deleted_at IS NULL",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (vault_id, dek_b64, index_b64) in rows {
        let primary = master
            .unwrap_key(&dek_purpose(&vault_id), &dek_b64)
            .with_context(|| {
                format!("Cannot unwrap DEK for vault '{vault_id}' (wrong master key?)")
            })?;
        let index_key = master.unwrap_key(&index_purpose(&vault_id), &index_b64)?;
        let primary_id = key_id_hex(&primary);
        let mut keys = VaultKeys::new(&vault_id, primary, index_key);
        let mut kstmt =
            db.prepare("SELECT key_id, wrapped_dek_b64 FROM vault_keys WHERE vault_id = ?1")?;
        let extra = kstmt
            .query_map(params![vault_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (key_id, wrapped) in extra {
            if key_id != primary_id {
                keys = keys.with_dek(master.unwrap_key(&dek_purpose(&vault_id), &wrapped)?);
            }
        }
        keyring.insert(keys);
    }
    Ok(())
}

/// Grants and invitations refer to vault IDs, which can be reused with new keys.
/// A replacement must be shared afresh, even with a previously paired peer.
fn remove_vault_access(tx: &Transaction<'_>, id: &str, now: i64) -> Result<()> {
    crate::agents::remove_identity_access(tx, id, now)?;
    let peers = tx.execute("DELETE FROM peer_vaults WHERE vault_id = ?1", [id])?;
    let tickets = tx.execute(
        "UPDATE pair_tickets SET expires_at = ?2
         WHERE used_at IS NULL AND expires_at > ?2 AND ?1 IN (SELECT value FROM json_each(vault_ids_json))",
        params![id, now],
    )?;
    if peers + tickets > 0 {
        bump_pairing_revision(tx)?;
    }
    Ok(())
}

/// Inserts a vault row + key material (transaction-level).
pub(crate) fn insert_vault(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    vault_id: &str,
    name: &str,
    color: &str,
    dek: Option<RawKey>,
) -> Result<VaultKeys> {
    validate_vault_id(vault_id)?;
    let existing: Option<Option<i64>> = tx
        .query_row(
            "SELECT deleted_at FROM vaults WHERE vault_id = ?1",
            params![vault_id],
            |r| r.get(0),
        )
        .optional()?;
    if matches!(existing, Some(None)) {
        return Err(conflict(format!("Vault '{vault_id}' already exists")));
    }
    if existing.is_some() {
        // Older builds left grants attached to deleted IDs.
        remove_vault_access(tx, vault_id, now_ms())?;
    }
    let dek = dek.unwrap_or_else(random_key);
    let index_key = random_key();
    let dek_b64 = ctx.master.wrap_key(&dek_purpose(vault_id), &dek);
    let index_b64 = ctx.master.wrap_key(&index_purpose(vault_id), &index_key);
    let ts = now_ms();
    tx.execute(
        "INSERT INTO vaults (vault_id, name, color, wrapped_dek_b64, wrapped_index_key_b64, created_at, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, NULL)
         ON CONFLICT(vault_id) DO UPDATE SET name = excluded.name, color = excluded.color,
             wrapped_dek_b64 = excluded.wrapped_dek_b64, wrapped_index_key_b64 = excluded.wrapped_index_key_b64,
             created_at = excluded.created_at, updated_at = excluded.updated_at, deleted_at = NULL",
        params![vault_id, name, color, dek_b64, index_b64, ts],
    )?;
    tx.execute(
        "DELETE FROM vault_keys WHERE vault_id = ?1",
        params![vault_id],
    )?;
    tx.execute(
        "INSERT INTO vault_keys (vault_id, key_id, wrapped_dek_b64, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![vault_id, key_id_hex(&dek), dek_b64, ts],
    )?;
    Ok(VaultKeys::new(vault_id, dek, index_key))
}

pub(crate) fn default_vault_id(db: &Connection) -> Result<String> {
    get_setting(db, "default_vault")?.ok_or_else(|| anyhow!("No default vault configured"))
}

/// Appends a locally authored op to the vault log (transaction-level).
#[allow(clippy::too_many_arguments)]
pub(crate) fn append_op(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault_id: &str,
    kind: &str,
    item_key: &str,
    payload: Value,
    tombstone: bool,
    hlc: i64,
) -> Result<SyncOp> {
    append_op_with(
        tx, ctx, fx, vault_id, kind, item_key, payload, tombstone, hlc, true,
    )
}

/// [`append_op`] that leaves compaction to the caller when `compact` is false (bundle commits
/// compact only after the new version is integrated, since coverage decides what is dead).
#[allow(clippy::too_many_arguments)]
pub(crate) fn append_op_with(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault_id: &str,
    kind: &str,
    item_key: &str,
    payload: Value,
    tombstone: bool,
    hlc: i64,
    compact: bool,
) -> Result<SyncOp> {
    let seq: i64 = tx.query_row(
        "SELECT COALESCE(MAX(origin_seq), 0) + 1 FROM sync_ops WHERE vault_id = ?1 AND origin_node = ?2",
        params![vault_id, ctx.node_id],
        |r| r.get(0),
    )?;
    let op = SyncOp {
        vault_id: vault_id.to_string(),
        origin_node: ctx.node_id.clone(),
        origin_seq: seq,
        hlc,
        kind: kind.to_string(),
        item_key: item_key.to_string(),
        payload,
        tombstone,
    };
    store_op(tx, ctx, &op)?;
    if compact {
        compact_superseded_by(tx, ctx, &op)?;
    }
    fx.ops.push(op.clone());
    Ok(op)
}

fn op_purpose(op_node: &str, seq: i64) -> String {
    format!("op:{op_node}:{seq}")
}

fn op_key_hash(keys: &VaultKeys, kind: &str, item_key: &str) -> String {
    keys.index("op", &format!("{kind}\0{item_key}"))
}

// ---------------------------------------------------------------------------------------------
// Op-log compaction
// ---------------------------------------------------------------------------------------------
//
// Every compactable op carries the full state of its `(vault_id, kind, item_key)`, and a newer op
// from the same origin node always dominates an older one (same-origin HLCs, bundle epochs and
// Space versions only grow). So once `(vault, origin, kind, item_key)` has a newer op, the older
// payloads are dead weight: they are rewritten in place as `compacted` stubs. Rows are never
// deleted, so every `(vault_id, origin_node, origin_seq)` stream stays contiguous and peer
// cursors keep advancing through stubs. Stubs are sealed like every op and carry no user data,
// except that a `site_bundle` stub keeps its version stamps (site key, epoch, parent) so peers
// catching up still learn the bundle lineage and tell fast-forwards from true divergence.

/// Kind of a superseded op. Its wire payload is [`CompactedStub`]; applying it only records
/// bundle lineage, never state.
pub const OP_COMPACTED: &str = "compacted";

const COMPACTABLE_KINDS: [&str; 5] = [OP_SITE_BUNDLE, OP_TABS, OP_BOOKMARK, OP_HISTORY, OP_SPACE];

const STARTUP_VACUUM_MIN_ROWS: usize = 50;
const STARTUP_VACUUM_MIN_PAYLOAD_BYTES: i64 = 10 * 1024 * 1024;
const STARTUP_VACUUM_MIN_FREELIST_BYTES: i64 = 32 * 1024 * 1024;

pub(crate) fn is_compactable(kind: &str) -> bool {
    COMPACTABLE_KINDS.contains(&kind)
}

/// Payload of a `compacted` op.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompactedStub {
    /// Kind of the op this stub replaced.
    pub of: String,
    /// Version stamps of a superseded `site_bundle` op.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage: Option<crate::bundles::BundleLineage>,
}

/// The stub replacing `op`: same `(vault, origin, seq, hlc, tombstone)`, no user payload.
pub(crate) fn stub_of(op: &SyncOp) -> Result<SyncOp> {
    let lineage = if op.kind == OP_SITE_BUNDLE {
        Some(crate::bundles::bundle_op_lineage(op)?)
    } else {
        None
    };
    // Only a bundle stub keeps its key (the site), which its lineage needs anyway.
    let item_key = lineage
        .as_ref()
        .map(|l| l.site_key.clone())
        .unwrap_or_default();
    Ok(SyncOp {
        kind: OP_COMPACTED.to_string(),
        item_key,
        payload: serde_json::to_value(CompactedStub {
            of: op.kind.clone(),
            lineage,
        })?,
        ..op.clone()
    })
}

/// Whether `op` is already superseded by a newer op from its origin in this store.
fn has_newer_op(db: &Connection, ctx: &Ctx, op: &SyncOp) -> Result<bool> {
    if !is_compactable(&op.kind) {
        return Ok(false);
    }
    let keys = ctx.keys(&op.vault_id)?;
    Ok(db.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM sync_ops
             WHERE vault_id = ?1 AND origin_node = ?2 AND kind = ?3 AND item_key = ?4
               AND origin_seq > ?5 AND hlc >= ?6
         )",
        params![
            op.vault_id,
            op.origin_node,
            op.kind,
            op_key_hash(&keys, &op.kind, &op.item_key),
            op.origin_seq,
            op.hlc
        ],
        |r| r.get(0),
    )?)
}

/// Rewrites one stored op as its stub. Returns the payload bytes cleared.
fn compact_row(
    tx: &Transaction<'_>,
    keys: &VaultKeys,
    local_seq: i64,
    vault_id: &str,
    origin_node: &str,
    origin_seq: i64,
    kind: &str,
) -> Result<i64> {
    let (cleared, hlc, tombstone): (i64, i64, bool) = tx.query_row(
        "SELECT length(payload_json), hlc, tombstone FROM sync_ops WHERE local_seq = ?1",
        params![local_seq],
        |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, i32>(2)? != 0)),
    )?;
    let purpose = op_purpose(origin_node, origin_seq);
    // Only bundle stubs need the old payload (for its lineage stamps).
    let (item_key, payload) = if kind == OP_SITE_BUNDLE {
        let sealed: Vec<u8> = tx.query_row(
            "SELECT payload_json FROM sync_ops WHERE local_seq = ?1",
            params![local_seq],
            |r| r.get(0),
        )?;
        let body: Value = keys.open_json(&purpose, &sealed)?;
        (
            body["itemKey"].as_str().unwrap_or_default().to_string(),
            body.get("payload").cloned().unwrap_or(Value::Null),
        )
    } else {
        (String::new(), Value::Null)
    };
    let stub = stub_of(&SyncOp {
        vault_id: vault_id.to_string(),
        origin_node: origin_node.to_string(),
        origin_seq,
        hlc,
        kind: kind.to_string(),
        item_key,
        payload,
        tombstone,
    })?;
    // `item_key` keeps the original keyed hash so later supersession checks still match it.
    tx.execute(
        "UPDATE sync_ops SET kind = ?2, payload_json = ?3 WHERE local_seq = ?1",
        params![
            local_seq,
            OP_COMPACTED,
            keys.seal_json(
                &purpose,
                &json!({ "itemKey": stub.item_key, "payload": stub.payload })
            )?
        ],
    )?;
    Ok(cleared)
}

fn site_op_rows(
    db: &Connection,
    ctx: &Ctx,
    vault: &str,
    site: &str,
) -> Result<Vec<(i64, String, i64)>> {
    let keys = ctx.keys(vault)?;
    Ok(db
        .prepare(
            "SELECT local_seq, origin_node, origin_seq FROM sync_ops
             WHERE vault_id = ?1 AND kind = ?2 AND item_key = ?3",
        )?
        .query_map(
            params![
                vault,
                OP_SITE_BUNDLE,
                op_key_hash(&keys, OP_SITE_BUNDLE, site)
            ],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?
        .collect::<rusqlite::Result<_>>()?)
}

/// Payloads of every version of `site` in the log or still in transfer.
pub(crate) fn site_bundle_payloads(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    vault: &str,
    site: &str,
) -> Result<Vec<Value>> {
    let keys = ctx.keys(vault)?;
    let mut out = Vec::new();
    for (local_seq, _, _) in site_op_rows(tx, ctx, vault, site)? {
        out.push(stored_op(tx, &keys, local_seq)?.payload);
    }
    for (_, op) in load_jobs(tx, ctx, "vault_id = ?1 AND site_key = ?2", &[&vault, &site])? {
        out.push(op.payload);
    }
    Ok(out)
}

/// Turns every version of `site` in the log or in transfer into its stub. Returns whether there
/// was one.
pub(crate) fn stub_site_ops(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    site: &str,
) -> Result<bool> {
    let keys = ctx.keys(vault)?;
    let rows = site_op_rows(tx, ctx, vault, site)?;
    let mut changed = !rows.is_empty();
    let relayed = fx.ops.len();
    for (local_seq, origin_node, origin_seq) in rows {
        record_stored_lineage(tx, &keys, local_seq)?;
        compact_row(
            tx,
            &keys,
            local_seq,
            vault,
            &origin_node,
            origin_seq,
            OP_SITE_BUNDLE,
        )?;
    }
    // Deleting a transfer can promote the one waiting on it, so ask again each time.
    while let Some((_, op)) =
        load_jobs(tx, ctx, "vault_id = ?1 AND site_key = ?2", &[&vault, &site])?
            .into_iter()
            .next()
    {
        changed = true;
        delete_job(tx, ctx, vault, &op.origin_node, op.origin_seq)?;
        apply_stub(tx, ctx, fx, stub_of(&op)?)?;
    }
    fx.ops.truncate(relayed);
    Ok(changed)
}

/// The stored op at `local_seq`, decrypted.
fn stored_op(db: &Connection, keys: &VaultKeys, local_seq: i64) -> Result<SyncOp> {
    let (vault_id, origin_node, origin_seq, hlc, kind, sealed, tombstone): (
        String,
        String,
        i64,
        i64,
        String,
        Vec<u8>,
        bool,
    ) = db.query_row(
        "SELECT vault_id, origin_node, origin_seq, hlc, kind, payload_json, tombstone FROM sync_ops WHERE local_seq = ?1",
        params![local_seq],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get::<_, i32>(6)? != 0,
            ))
        },
    )?;
    let body: Value = keys.open_json(&op_purpose(&origin_node, origin_seq), &sealed)?;
    Ok(SyncOp {
        vault_id,
        origin_node,
        origin_seq,
        hlc,
        kind,
        item_key: body["itemKey"].as_str().unwrap_or_default().to_string(),
        payload: body.get("payload").cloned().unwrap_or(Value::Null),
        tombstone,
    })
}

/// Whether a stored op superseded by a newer same-origin op may lose its payload. A bundle
/// version may only once it is covered (a proven ancestor of a candidate or a resolved
/// conflict): a device that switched branches must not erase the branch it left.
fn may_compact(tx: &Transaction<'_>, keys: &VaultKeys, local_seq: i64, kind: &str) -> Result<bool> {
    if kind != OP_SITE_BUNDLE {
        return Ok(true);
    }
    let Some((vault, site, version)) = record_stored_lineage(tx, keys, local_seq)? else {
        return Ok(false);
    };
    crate::bundles::version_covered(tx, &vault, &site, &version.stamp, false)
}

/// Records the lineage of a stored full `site_bundle` op (its stamps are facts; logs written by
/// older builds may predate the lineage row) and returns `(vault, site, version)`.
fn record_stored_lineage(
    tx: &Transaction<'_>,
    keys: &VaultKeys,
    local_seq: i64,
) -> Result<Option<(String, String, crate::bundles::Version)>> {
    let op = stored_op(tx, keys, local_seq)?;
    let Ok((site, version, resolves)) = crate::bundles::validated_bundle_version(&op) else {
        return Ok(None);
    };
    crate::bundles::record_version(tx, &op.vault_id, &site, &version, &resolves)?;
    Ok(Some((op.vault_id, site, version)))
}

/// Compacts every op of `op`'s `(vault, origin, kind, item_key)` that `op` supersedes.
pub(crate) fn compact_superseded_by(tx: &Transaction<'_>, ctx: &Ctx, op: &SyncOp) -> Result<usize> {
    if !is_compactable(&op.kind) {
        return Ok(0);
    }
    let keys = ctx.keys(&op.vault_id)?;
    let older: Vec<(i64, i64)> = {
        let mut stmt = tx.prepare(
            "SELECT local_seq, origin_seq FROM sync_ops
             WHERE vault_id = ?1 AND origin_node = ?2 AND kind = ?3 AND item_key = ?4
               AND origin_seq < ?5 AND hlc <= ?6",
        )?;
        stmt.query_map(
            params![
                op.vault_id,
                op.origin_node,
                op.kind,
                op_key_hash(&keys, &op.kind, &op.item_key),
                op.origin_seq,
                op.hlc
            ],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?
        .collect::<rusqlite::Result<_>>()?
    };
    let mut compacted = 0;
    for (local_seq, origin_seq) in &older {
        if !may_compact(tx, &keys, *local_seq, &op.kind)? {
            continue;
        }
        compact_row(
            tx,
            &keys,
            *local_seq,
            &op.vault_id,
            &op.origin_node,
            *origin_seq,
            &op.kind,
        )?;
        compacted += 1;
    }
    Ok(compacted)
}

/// Compacts every superseded op in the whole log, vault by vault (ops of vaults without keys on
/// this node are left alone). Returns `(rows, payload bytes cleared)`.
pub(crate) fn compact_superseded_ops(tx: &Transaction<'_>, ctx: &Ctx) -> Result<(usize, i64)> {
    let kinds = COMPACTABLE_KINDS
        .iter()
        .map(|k| format!("'{k}'"))
        .collect::<Vec<_>>()
        .join(",");
    let candidates: Vec<(i64, String, String, i64, String)> = {
        let mut stmt = tx.prepare(&format!(
            "SELECT old.local_seq, old.vault_id, old.origin_node, old.origin_seq, old.kind
             FROM sync_ops AS old
             WHERE old.kind IN ({kinds})
               AND EXISTS (
                   SELECT 1 FROM sync_ops AS newer
                   WHERE newer.vault_id = old.vault_id
                     AND newer.origin_node = old.origin_node
                     AND newer.kind = old.kind
                     AND newer.item_key = old.item_key
                     AND newer.origin_seq > old.origin_seq
                     AND newer.hlc >= old.hlc
               )"
        ))?;
        stmt.query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?
    };
    // Record every candidate version's lineage first: coverage of an old version may run
    // through versions stored after it.
    for (local_seq, vault, _, _, kind) in &candidates {
        if kind == OP_SITE_BUNDLE
            && let Ok(keys) = ctx.keys(vault)
        {
            record_stored_lineage(tx, &keys, *local_seq)?;
        }
    }
    let (mut rows, mut bytes) = (0, 0);
    for (local_seq, vault, node, seq, kind) in candidates {
        let Ok(keys) = ctx.keys(&vault) else { continue };
        if !may_compact(tx, &keys, local_seq, &kind)? {
            continue;
        }
        bytes += compact_row(tx, &keys, local_seq, &vault, &node, seq, &kind)?;
        rows += 1;
    }
    Ok((rows, bytes))
}

/// Compacts superseded ops left by builds that did not compact (or a crash), reclaims block
/// files only those ops referenced, and `VACUUM`s when it cleared a meaningful amount.
fn compact_on_startup(db: &mut Connection, ctx: &Ctx) -> Result<()> {
    let tx = db.transaction()?;
    let (rows, bytes) = compact_superseded_ops(&tx, ctx)?;
    tx.commit()?;
    if rows > 0 {
        eprintln!(
            "[Executor Browse] compacted {rows} superseded sync ops ({:.1} MB of payload)",
            bytes as f64 / (1024.0 * 1024.0)
        );
        for vault in ctx.keyring.vault_ids() {
            // No other writer exists yet; the fence still keeps the lock order explicit.
            let Some(ticket) = ctx.blocks.begin_sweep(&vault) else {
                continue;
            };
            let keep = crate::bundles::referenced_blocks(db, ctx, &vault)?;
            ctx.blocks.sweep(ticket, &keep)?;
        }
    }
    let page_size: i64 = db.query_row("PRAGMA page_size", [], |r| r.get(0))?;
    let freelist: i64 = db.query_row("PRAGMA freelist_count", [], |r| r.get(0))?;
    if rows >= STARTUP_VACUUM_MIN_ROWS
        || bytes > STARTUP_VACUUM_MIN_PAYLOAD_BYTES
        || page_size.saturating_mul(freelist) > STARTUP_VACUUM_MIN_FREELIST_BYTES
    {
        // A failed VACUUM (e.g. low disk space) must not block startup: the compaction is
        // committed and SQLite reuses the free pages.
        match db.execute_batch("VACUUM;") {
            Ok(()) => {
                db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
            }
            Err(err) => eprintln!("[Executor Browse] sync.sqlite3 VACUUM failed: {err}"),
        }
    }
    Ok(())
}

/// Persists an op sealed with the vault DEK. Returns false if it was already present.
fn store_op(tx: &Transaction<'_>, ctx: &Ctx, op: &SyncOp) -> Result<bool> {
    let keys = ctx.keys(&op.vault_id)?;
    let key_hash = op_key_hash(&keys, &op.kind, &op.item_key);
    let sealed = keys.seal_json(
        &op_purpose(&op.origin_node, op.origin_seq),
        &json!({ "itemKey": op.item_key, "payload": op.payload }),
    )?;
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO sync_ops (vault_id, origin_node, origin_seq, hlc, kind, item_key, payload_json, tombstone)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            op.vault_id,
            op.origin_node,
            op.origin_seq,
            op.hlc,
            op.kind,
            key_hash,
            sealed,
            op.tombstone as i32
        ],
    )?;
    Ok(inserted > 0)
}

// ---------------------------------------------------------------------------------------------
// Persistent transfer jobs
// ---------------------------------------------------------------------------------------------
//
// A replicated `site_bundle` op whose OPFS blocks are not all present is persisted as a
// `transfer_jobs` row inside the same write that discovers the gap, before `NeedsBlocks` is
// returned. The row pins the op's blocks against garbage collection, counts toward `my_cursors`
// (so a restart never re-downloads the op) and survives restarts. A job is a `target` (actively
// fetched, one per concurrent branch) or the `newest` proven descendant anchored to a target;
// a newer descendant replaces the previous `newest`, which is stored as a stub.

/// A job stops pinning (but keeps its op) after this long without progress.
pub const JOB_PIN_TTL_MS: i64 = 7 * 24 * 3_600_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobRole {
    /// Actively fetched.
    Target,
    /// Newest proven descendant of a target; fetched once promoted.
    Newest,
}

impl JobRole {
    fn as_str(self) -> &'static str {
        match self {
            Self::Target => "target",
            Self::Newest => "newest",
        }
    }

    fn parse(s: &str) -> Self {
        if s == "newest" {
            Self::Newest
        } else {
            Self::Target
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Fetching,
    /// Reserved for planners that verify pages in stages; this store verifies at completion.
    Verifying,
    /// Waiting on something other than the network (`blocked_reason`: `storage_full`,
    /// `source_missing`, ...); re-armed by progress or replanning.
    Blocked,
    /// No longer pins its blocks; replanned on the next session.
    Expired,
}

impl JobState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Fetching => "fetching",
            Self::Verifying => "verifying",
            Self::Blocked => "blocked",
            Self::Expired => "expired",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "verifying" => Self::Verifying,
            "blocked" => Self::Blocked,
            "expired" => Self::Expired,
            _ => Self::Fetching,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferJobInfo {
    pub vault_id: String,
    pub origin_node: String,
    pub origin_seq: i64,
    pub site_key: String,
    pub epoch: u64,
    pub node_id: String,
    pub parent_epoch: u64,
    pub parent_node_id: String,
    pub role: JobRole,
    /// `(origin_node, origin_seq)` of the target a `newest` job is anchored to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor: Option<(String, i64)>,
    pub state: JobState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    pub blocks_total: u64,
    pub bytes_total: u64,
    pub blocks_present: u64,
    pub bytes_present: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via_peer: Option<String>,
    pub created_at: i64,
    pub progress_at: i64,
    pub expires_at: i64,
    /// Unique block hashes the op needs (present or not).
    #[serde(skip)]
    pub blocks: Vec<String>,
}

/// Outcome of [`SyncStore::complete_transfer_job`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JobCompletion {
    /// The op was committed (or stored as a stub when already superseded) and the job removed.
    Applied,
    /// These blocks are still missing or failed verification.
    NeedsBlocks(Vec<String>),
    /// The delivering peer lost its grant: the job was deleted without committing the op.
    Revoked,
    /// No such job.
    Gone,
}

fn job_purpose(origin_node: &str, seq: i64) -> String {
    format!("job:{origin_node}:{seq}")
}

pub(crate) fn op_stored(db: &Connection, op: &SyncOp) -> Result<bool> {
    seq_stored(db, &op.vault_id, &op.origin_node, op.origin_seq)
}

fn seq_stored(db: &Connection, vault: &str, origin: &str, seq: i64) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS (SELECT 1 FROM sync_ops WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3)",
        params![vault, origin, seq],
        |r| r.get(0),
    )?)
}

fn job_exists(db: &Connection, vault: &str, origin: &str, seq: i64) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS (SELECT 1 FROM transfer_jobs WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3)",
        params![vault, origin, seq],
        |r| r.get(0),
    )?)
}

fn peer_shares_vault(db: &Connection, peer: &str, vault: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM peers p JOIN peer_vaults v ON v.peer_node_id = p.node_id
         WHERE p.node_id = ?1 AND p.revoked = 0 AND p.paused = 0
         AND v.vault_id = ?2 AND v.revoked_at IS NULL)",
        params![peer, vault],
        |row| row.get(0),
    )?)
}

const JOB_COLUMNS: &str =
    "vault_id, origin_node, origin_seq, site_key, epoch, node_id, parent_epoch,
    parent_node_id, role, anchor_origin_node, anchor_origin_seq, state, blocked_reason, op_enc,
    blocks_total, bytes_total, blocks_present, bytes_present, via_peer, created_at, progress_at,
    expires_at, hlc";

fn read_job_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(TransferJobInfo, Vec<u8>, i64)> {
    let anchor_node: Option<String> = r.get(9)?;
    let anchor_seq: Option<i64> = r.get(10)?;
    Ok((
        TransferJobInfo {
            vault_id: r.get(0)?,
            origin_node: r.get(1)?,
            origin_seq: r.get(2)?,
            site_key: r.get(3)?,
            epoch: r.get(4)?,
            node_id: r.get(5)?,
            parent_epoch: r.get(6)?,
            parent_node_id: r.get(7)?,
            role: JobRole::parse(&r.get::<_, String>(8)?),
            anchor: anchor_node.zip(anchor_seq),
            state: JobState::parse(&r.get::<_, String>(11)?),
            blocked_reason: r.get(12)?,
            blocks_total: r.get(14)?,
            bytes_total: r.get(15)?,
            blocks_present: r.get(16)?,
            bytes_present: r.get(17)?,
            via_peer: r.get(18)?,
            created_at: r.get(19)?,
            progress_at: r.get(20)?,
            expires_at: r.get(21)?,
            blocks: Vec::new(),
        },
        r.get(13)?,
        r.get(22)?,
    ))
}

fn open_job(
    ctx: &Ctx,
    (mut info, sealed, hlc): (TransferJobInfo, Vec<u8>, i64),
) -> Result<(TransferJobInfo, SyncOp)> {
    let keys = ctx.keys(&info.vault_id)?;
    let body: Value = keys.open_json(&job_purpose(&info.origin_node, info.origin_seq), &sealed)?;
    let op = SyncOp {
        vault_id: info.vault_id.clone(),
        origin_node: info.origin_node.clone(),
        origin_seq: info.origin_seq,
        hlc,
        kind: OP_SITE_BUNDLE.to_string(),
        item_key: body["itemKey"].as_str().unwrap_or_default().to_string(),
        payload: body.get("payload").cloned().unwrap_or(Value::Null),
        tombstone: body["tombstone"].as_bool().unwrap_or(false),
    };
    info.blocks = crate::bundles::bundle_op_block_sizes(&op)?
        .into_iter()
        .map(|(h, _)| h)
        .collect();
    Ok((info, op))
}

fn load_job(
    db: &Connection,
    ctx: &Ctx,
    vault: &str,
    origin: &str,
    seq: i64,
) -> Result<Option<(TransferJobInfo, SyncOp)>> {
    let row = db
        .query_row(
            &format!(
                "SELECT {JOB_COLUMNS} FROM transfer_jobs WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3"
            ),
            params![vault, origin, seq],
            read_job_row,
        )
        .optional()?;
    row.map(|r| open_job(ctx, r)).transpose()
}

fn load_jobs(
    db: &Connection,
    ctx: &Ctx,
    filter: &str,
    args: &[&dyn rusqlite::ToSql],
) -> Result<Vec<(TransferJobInfo, SyncOp)>> {
    let mut stmt = db.prepare(&format!(
        "SELECT {JOB_COLUMNS} FROM transfer_jobs WHERE {filter} ORDER BY vault_id, origin_node, origin_seq"
    ))?;
    let rows = stmt
        .query_map(args, read_job_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .filter(|(info, _, _)| ctx.keyring.contains(&info.vault_id))
        .map(|r| open_job(ctx, r))
        .collect()
}

/// `(present blocks, present bytes)` of a job given its missing set.
fn present_counts(op: &SyncOp, missing: &[String]) -> Result<(u64, u64, u64, u64)> {
    let sizes = crate::bundles::bundle_op_block_sizes(op)?;
    let missing: HashSet<&str> = missing.iter().map(String::as_str).collect();
    let blocks_total = sizes.len() as u64;
    let bytes_total: u64 = sizes.iter().map(|(_, n)| n).sum();
    let (mut blocks_present, mut bytes_present) = (0, 0);
    for (h, n) in &sizes {
        if !missing.contains(h.as_str()) {
            blocks_present += 1;
            bytes_present += n;
        }
    }
    Ok((blocks_total, bytes_total, blocks_present, bytes_present))
}

/// Bytes of `op`'s blocks that are missing (touching presence check).
fn missing_bytes(ctx: &Ctx, op: &SyncOp) -> Result<u64> {
    let needed = crate::bundles::bundle_op_blocks(op)?;
    let missing = ctx.blocks.missing_blocks(&op.vault_id, &needed);
    let (_, total, _, present) = present_counts(op, &missing)?;
    Ok(total - present)
}

/// Rewrites a job's progress counters from a fresh (touching) presence check and re-arms its
/// pin. Returns the missing hashes.
fn refresh_job(tx: &Transaction<'_>, ctx: &Ctx, op: &SyncOp) -> Result<Vec<String>> {
    let needed = crate::bundles::bundle_op_blocks(op)?;
    let missing = ctx.blocks.missing_blocks(&op.vault_id, &needed);
    let (_, _, blocks_present, bytes_present) = present_counts(op, &missing)?;
    let ts = now_ms();
    tx.execute(
        "UPDATE transfer_jobs SET blocks_present = ?4, bytes_present = ?5, progress_at = ?6, expires_at = ?7,
             state = CASE WHEN state IN ('expired', 'blocked') THEN 'fetching' ELSE state END,
             blocked_reason = CASE WHEN state IN ('expired', 'blocked') THEN NULL ELSE blocked_reason END
         WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3",
        params![
            op.vault_id,
            op.origin_node,
            op.origin_seq,
            blocks_present,
            bytes_present,
            ts,
            ts + JOB_PIN_TTL_MS
        ],
    )?;
    Ok(missing)
}

/// Deletes a job. If it was a target, its `newest` (if any) becomes the target.
fn delete_job(tx: &Transaction<'_>, ctx: &Ctx, vault: &str, origin: &str, seq: i64) -> Result<()> {
    let role: Option<String> = tx
        .query_row(
            "SELECT role FROM transfer_jobs WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3",
            params![vault, origin, seq],
            |r| r.get(0),
        )
        .optional()?;
    let Some(role) = role else { return Ok(()) };
    tx.execute(
        "DELETE FROM transfer_jobs WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3",
        params![vault, origin, seq],
    )?;
    if !seq_stored(tx, vault, origin, seq)?
        && let Some(cursor) = (ctx.lock_cursors().by_vault)
            .get_mut(vault)
            .and_then(|c| c.get_mut(origin))
    {
        // Given up, not applied: the op has to come again.
        cursor.received = 0;
    }
    if JobRole::parse(&role) == JobRole::Target {
        let promoted = load_jobs(
            tx,
            ctx,
            "vault_id = ?1 AND role = 'newest' AND anchor_origin_node = ?2 AND anchor_origin_seq = ?3",
            &[&vault, &origin, &seq],
        )?;
        for (info, op) in promoted {
            tx.execute(
                "UPDATE transfer_jobs SET role = 'target', anchor_origin_node = NULL, anchor_origin_seq = NULL
                 WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3",
                params![info.vault_id, info.origin_node, info.origin_seq],
            )?;
            refresh_job(tx, ctx, &op)?;
        }
    }
    Ok(())
}

/// Stores a stub (replicated or derived from a superseded op): it advances the cursor, records
/// bundle lineage and retires a job waiting at the same position.
fn apply_stub(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    stub: SyncOp,
) -> Result<ApplyResult> {
    if !store_op(tx, ctx, &stub)? {
        return Ok(ApplyResult::Duplicate);
    }
    delete_job(tx, ctx, &stub.vault_id, &stub.origin_node, stub.origin_seq)?;
    crate::bundles::apply_compacted_op(tx, ctx, fx, &stub)?;
    // Another device may still get the full version from its author, and whichever arrives first
    // stays. Catch-up delivers this stub to a device that has no other way to learn of it.
    if !stays_here(ctx, OP_SITE_BUNDLE, &stub.item_key) {
        fx.ops.push(stub);
    }
    Ok(ApplyResult::Applied)
}

/// Commits a `site_bundle` op whose blocks are all present (transaction-level). A version that
/// became covered while it was fetching is stored as a stub instead of being applied.
fn finish_bundle_op(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    op: &SyncOp,
    source: Source,
) -> Result<ApplyResult> {
    if crate::bundles::bundle_settled(tx, op)? {
        return apply_stub(tx, ctx, fx, stub_of(op)?);
    }
    if !store_op(tx, ctx, op)? {
        return Ok(ApplyResult::Duplicate);
    }
    delete_job(tx, ctx, &op.vault_id, &op.origin_node, op.origin_seq)?;
    crate::bundles::apply_bundle_op(tx, ctx, fx, op, source)?;
    compact_superseded_by(tx, ctx, op)?;
    // Relayed only once complete, so a relay only advertises what it can serve.
    fx.ops.push(op.clone());
    Ok(ApplyResult::Applied)
}

/// Persists (or refreshes) the transfer job of a `site_bundle` op that is missing `missing`
/// (transaction-level). Runs inside the write that found the gap, so the pin always precedes
/// the block puts. Coalesces a hot producer: a proven descendant of a target becomes its
/// `newest`, replacing (as a stub) a previous `newest` it descends from.
pub(crate) fn plan_incoming_job(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    op: &SyncOp,
    via_peer: Option<&str>,
    missing: Vec<String>,
) -> Result<ApplyResult> {
    let (site, version, resolves) = crate::bundles::validated_bundle_version(op)?;
    if job_exists(tx, &op.vault_id, &op.origin_node, op.origin_seq)? {
        refresh_job(tx, ctx, op)?;
        return Ok(ApplyResult::NeedsBlocks(missing));
    }
    crate::bundles::validate_bundle_payload(op, &site)?;
    // Lineage edges are facts: record them now so coverage sees the pending version.
    crate::bundles::record_version(tx, &op.vault_id, &site, &version, &resolves)?;

    let targets = load_jobs(
        tx,
        ctx,
        "vault_id = ?1 AND site_key = ?2 AND role = 'target'",
        &[&op.vault_id, &site],
    )?;
    let mut role = JobRole::Target;
    let mut anchor: Option<(String, i64)> = None;
    for (t, _) in &targets {
        let t_stamp = crate::bundles::Stamp {
            epoch: t.epoch,
            node_id: t.node_id.clone(),
        };
        if !crate::bundles::is_ancestor(tx, &op.vault_id, &site, &t_stamp, &version.stamp)? {
            continue;
        }
        let newest = load_jobs(
            tx,
            ctx,
            "vault_id = ?1 AND role = 'newest' AND anchor_origin_node = ?2 AND anchor_origin_seq = ?3",
            &[&op.vault_id, &t.origin_node, &t.origin_seq],
        )?;
        let mut replaces = None;
        let mut concurrent = false;
        for (n, n_op) in newest {
            let n_stamp = crate::bundles::Stamp {
                epoch: n.epoch,
                node_id: n.node_id.clone(),
            };
            if crate::bundles::is_ancestor(tx, &op.vault_id, &site, &n_stamp, &version.stamp)? {
                replaces = Some(n_op);
            } else {
                concurrent = true;
            }
        }
        if concurrent && replaces.is_none() {
            // A branch beside the current newest: fetch it as its own target.
            break;
        }
        if let Some(n_op) = replaces {
            // Only proven ancestors are stubbed, never a branch.
            delete_job(tx, ctx, &n_op.vault_id, &n_op.origin_node, n_op.origin_seq)?;
            apply_stub(tx, ctx, fx, stub_of(&n_op)?)?;
        }
        role = JobRole::Newest;
        anchor = Some((t.origin_node.clone(), t.origin_seq));
        break;
    }

    let keys = ctx.keys(&op.vault_id)?;
    let (blocks_total, bytes_total, blocks_present, bytes_present) = present_counts(op, &missing)?;
    let ts = now_ms();
    tx.execute(
        "INSERT INTO transfer_jobs (vault_id, origin_node, origin_seq, site_key, hlc, epoch, node_id,
             parent_epoch, parent_node_id, role, anchor_origin_node, anchor_origin_seq, state, blocked_reason,
             op_enc, blocks_total, bytes_total, blocks_present, bytes_present, via_peer, created_at,
             progress_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'fetching', NULL, ?13, ?14, ?15, ?16, ?17,
             ?18, ?19, ?19, ?20)",
        params![
            op.vault_id,
            op.origin_node,
            op.origin_seq,
            site,
            op.hlc,
            version.stamp.epoch,
            version.stamp.node_id,
            version.parent.epoch,
            version.parent.node_id,
            role.as_str(),
            anchor.as_ref().map(|a| a.0.clone()),
            anchor.as_ref().map(|a| a.1),
            keys.seal_json(
                &job_purpose(&op.origin_node, op.origin_seq),
                &json!({ "itemKey": op.item_key, "payload": op.payload, "tombstone": op.tombstone }),
            )?,
            blocks_total,
            bytes_total,
            blocks_present,
            bytes_present,
            via_peer,
            ts,
            ts + JOB_PIN_TTL_MS
        ],
    )?;
    Ok(ApplyResult::NeedsBlocks(missing))
}

/// Blocks pinned by active (unexpired) transfer jobs of `vault`.
pub(crate) fn active_job_blocks(db: &Connection, ctx: &Ctx, vault: &str) -> Result<Vec<String>> {
    let now = now_ms();
    Ok(load_jobs(
        db,
        ctx,
        "vault_id = ?1 AND state != 'expired' AND expires_at > ?2",
        &[&vault, &now],
    )?
    .into_iter()
    .flat_map(|(info, _)| info.blocks)
    .collect())
}

/// The cursors of one origin as last read.
#[derive(Clone, Copy, Debug, Default)]
struct KnownCursor {
    /// Over `sync_ops`.
    applied: i64,
    /// Over `sync_ops` and `transfer_jobs`.
    received: i64,
}

#[derive(Debug, Default)]
struct KnownCursors {
    /// `PRAGMA data_version` when they were read: it moves when another connection commits.
    data_version: i64,
    by_vault: HashMap<String, HashMap<String, KnownCursor>>,
}

impl Ctx {
    fn lock_cursors(&self) -> std::sync::MutexGuard<'_, KnownCursors> {
        self.cursors.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Call in every write that deletes ops. The write holds the connection until it is
    /// committed, so no reader can remember the old cursors again in between.
    fn forget_cursors(&self) {
        self.lock_cursors().by_vault.clear();
    }
}

/// Every origin with a row of `vault` in `table`, in order. Seeks from one to the next: `DISTINCT`
/// would read the whole index.
fn origins_of(db: &Connection, table: &str, vault: &str) -> Result<Vec<String>> {
    let sql = format!("SELECT MIN(origin_node) FROM {table} WHERE vault_id = ?1");
    let mut node: Option<String> = (db.prepare_cached(&sql)?).query_row([vault], |r| r.get(0))?;
    let mut next = db.prepare_cached(&(sql + " AND origin_node > ?2"))?;
    let mut out = Vec::new();
    while let Some(last) = node {
        node = next.query_row(params![vault, last], |r| r.get(0))?;
        out.push(last);
    }
    Ok(out)
}

/// Highest contiguous `origin_seq` per origin of each vault, over `sync_ops` and, with
/// `with_jobs`, the ops pending in `transfer_jobs`. Every vault gets an entry.
fn contiguous_cursors(
    db: &Connection,
    ctx: &Ctx,
    vaults: &[String],
    with_jobs: bool,
) -> Result<Cursors> {
    // One snapshot for the version and the rows.
    let db = &*db.unchecked_transaction()?;
    let data_version = db.query_row("PRAGMA data_version", [], |r| r.get(0))?;
    let mut known = ctx.lock_cursors();
    if known.data_version != data_version {
        // Another program uses this database too and may have deleted ops.
        *known = KnownCursors {
            data_version,
            ..Default::default()
        };
    }
    let mut stored = db.prepare_cached(
        "SELECT origin_seq FROM sync_ops
         WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq > ?3 ORDER BY origin_seq",
    )?;
    let mut out: Cursors = HashMap::new();
    for vault in vaults {
        let mut origins = origins_of(db, "sync_ops", vault)?;
        if with_jobs {
            origins.extend(origins_of(db, "transfer_jobs", vault)?);
        }
        let map = out.entry(vault.clone()).or_default();
        for node in origins {
            if map.contains_key(&node) {
                continue;
            }
            let cursor = known
                .by_vault
                .entry(vault.clone())
                .or_default()
                .entry(node.clone())
                .or_default();
            let mut at = match with_jobs {
                true => cursor.received.max(cursor.applied),
                false => cursor.applied,
            };
            loop {
                for seq in stored.query_map(params![vault, node, at], |r| r.get::<_, i64>(0))? {
                    if seq? != at + 1 {
                        break;
                    }
                    at += 1;
                }
                if !(with_jobs && job_exists(db, vault, &node, at + 1)?) {
                    break;
                }
                at += 1;
            }
            match with_jobs {
                true => cursor.received = at,
                false => cursor.applied = at,
            }
            map.insert(node, at);
        }
    }
    Ok(out)
}

/// Selects which op kinds [`SyncStore::ops_since_filtered`] returns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpKindFilter {
    /// Every op kind in `origin_seq` order.
    All,
    /// High-priority sync state (spaces, site bundles/logins, bookmarks, tabs, lineage stubs).
    Priority,
    /// Bulk browsing history, replicated at lower priority behind sign-ins and tabs.
    History,
}

impl SyncStore {
    /// Active transfer jobs (not expired), optionally for one vault.
    pub async fn list_active_transfer_jobs(
        &self,
        vault: Option<String>,
    ) -> Result<Vec<TransferJobInfo>> {
        self.read(move |db, ctx| {
            let now = now_ms();
            let jobs = load_jobs(
                db,
                ctx,
                "(?1 IS NULL OR vault_id = ?1) AND state != 'expired' AND expires_at > ?2",
                &[&vault, &now],
            )?;
            Ok(jobs.into_iter().map(|(info, _)| info).collect())
        })
        .await
    }

    /// Records that blocks arrived for a job: recomputes its counters from disk (touching) and
    /// extends its pin. Returns the still-missing hashes (`None` if the job is gone).
    pub async fn mark_transfer_job_progress(
        &self,
        vault: String,
        origin_node: String,
        origin_seq: i64,
    ) -> Result<Option<Vec<String>>> {
        self.write(move |tx, ctx, _| {
            let Some((_, op)) = load_job(tx, ctx, &vault, &origin_node, origin_seq)? else {
                return Ok(None);
            };
            Ok(Some(refresh_job(tx, ctx, &op)?))
        })
        .await
    }

    /// Marks a job blocked (`storage_full`, `source_missing`, ...). Its pin is kept.
    pub async fn mark_transfer_job_blocked(
        &self,
        vault: String,
        origin_node: String,
        origin_seq: i64,
        reason: String,
    ) -> Result<bool> {
        self.write(move |tx, _, _| {
            Ok(tx.execute(
                "UPDATE transfer_jobs SET state = ?5, blocked_reason = ?4
                 WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3",
                params![
                    vault,
                    origin_node,
                    origin_seq,
                    reason,
                    JobState::Blocked.as_str()
                ],
            )? > 0)
        })
        .await
    }

    /// Commits a job whose blocks have all arrived: verifies every page (unseal + hash) and
    /// fsyncs them once outside the lock, then in one transaction re-checks the delivering
    /// peer's grant and block presence, stores the op, reconciles the site, deletes the job and
    /// promotes its `newest`.
    pub async fn complete_transfer_job(
        &self,
        vault: String,
        origin_node: String,
        origin_seq: i64,
    ) -> Result<JobCompletion> {
        let (v, o) = (vault.clone(), origin_node.clone());
        let Some((_, op)) = self
            .read(move |db, ctx| load_job(db, ctx, &v, &o, origin_seq))
            .await?
        else {
            return Ok(JobCompletion::Gone);
        };
        let needed = crate::bundles::bundle_op_blocks(&op)?;
        let blocks = self.ctx.blocks.clone();
        let (v, n) = (vault.clone(), needed.clone());
        let bad = tokio::task::spawn_blocking(move || -> Result<Vec<String>> {
            let bad = blocks.verify_blocks(&v, &n);
            if bad.is_empty() {
                blocks.sync_blocks(&v, &n)?;
            }
            Ok(bad)
        })
        .await
        .map_err(|e| anyhow!("Block verify task failed: {e}"))??;
        self.write(move |tx, ctx, fx| {
            let Some((info, op)) = load_job(tx, ctx, &vault, &origin_node, origin_seq)? else {
                return Ok(JobCompletion::Gone);
            };
            if let Some(peer) = &info.via_peer
                && !peer_shares_vault(tx, peer, &vault)?
            {
                // The cursor regresses and another peer re-delivers the op.
                delete_job(tx, ctx, &vault, &origin_node, origin_seq)?;
                return Ok(JobCompletion::Revoked);
            }
            let mut missing = ctx.blocks.missing_blocks(&vault, &needed);
            for h in bad {
                if !missing.contains(&h) {
                    missing.push(h);
                }
            }
            if !missing.is_empty() {
                refresh_job(tx, ctx, &op)?;
                return Ok(JobCompletion::NeedsBlocks(missing));
            }
            let source = Source::Remote {
                origin_node: op.origin_node.clone(),
            };
            match finish_bundle_op(tx, ctx, fx, &op, source)? {
                ApplyResult::NeedsBlocks(m) => Ok(JobCompletion::NeedsBlocks(m)),
                ApplyResult::Applied | ApplyResult::Duplicate => Ok(JobCompletion::Applied),
            }
        })
        .await
    }

    /// Switches a target to its `newest` when the target cannot be served (blocked on
    /// `source_missing`, or `force_unservable`: the scheduler ran out of attempts for one of its
    /// pages) or the newest needs no more bytes than the target. The target is stored as a stub
    /// (it is a proven ancestor of the newest) and the newest becomes the target. Returns
    /// whether it switched.
    pub async fn switch_target_to_newest(
        &self,
        vault: String,
        origin_node: String,
        origin_seq: i64,
        force_unservable: bool,
    ) -> Result<bool> {
        self.write(move |tx, ctx, fx| {
            let Some((t, t_op)) = load_job(tx, ctx, &vault, &origin_node, origin_seq)? else {
                return Ok(false);
            };
            if t.role != JobRole::Target {
                return Ok(false);
            }
            let newest = load_jobs(
                tx,
                ctx,
                "vault_id = ?1 AND role = 'newest' AND anchor_origin_node = ?2 AND anchor_origin_seq = ?3",
                &[&vault, &origin_node, &origin_seq],
            )?;
            let Some((_, n_op)) = newest.into_iter().next() else {
                return Ok(false);
            };
            let unservable = force_unservable
                || (t.state == JobState::Blocked
                    && t.blocked_reason.as_deref() == Some("source_missing"));
            if !unservable && missing_bytes(ctx, &n_op)? > missing_bytes(ctx, &t_op)? {
                return Ok(false);
            }
            // Deleting the target promotes its newest; the stub keeps the stream contiguous.
            delete_job(tx, ctx, &vault, &origin_node, origin_seq)?;
            apply_stub(tx, ctx, fx, stub_of(&t_op)?)?;
            Ok(true)
        })
        .await
    }

    /// Re-arms expired (or timed-out) jobs: a fresh touching presence check restores their pin.
    /// Returns the replanned jobs.
    pub async fn replan_expired_jobs(&self, vault: Option<String>) -> Result<Vec<TransferJobInfo>> {
        self.write(move |tx, ctx, _| {
            let now = now_ms();
            let jobs = load_jobs(
                tx,
                ctx,
                "(?1 IS NULL OR vault_id = ?1) AND (state = 'expired' OR expires_at <= ?2)",
                &[&vault, &now],
            )?;
            let mut out = Vec::with_capacity(jobs.len());
            for (_, op) in jobs {
                refresh_job(tx, ctx, &op)?;
                if let Some((info, _)) =
                    load_job(tx, ctx, &op.vault_id, &op.origin_node, op.origin_seq)?
                {
                    out.push(info);
                }
            }
            Ok(out)
        })
        .await
    }

    /// The op a job is fetching blocks for.
    pub async fn transfer_job_op(
        &self,
        vault: String,
        origin_node: String,
        origin_seq: i64,
    ) -> Result<Option<SyncOp>> {
        self.read(move |db, ctx| {
            Ok(load_job(db, ctx, &vault, &origin_node, origin_seq)?.map(|(_, op)| op))
        })
        .await
    }

    /// The target a `newest` job is anchored to, without decrypting its op. `None` for a
    /// target or an unknown job.
    pub async fn transfer_job_anchor(
        &self,
        vault: String,
        origin_node: String,
        origin_seq: i64,
    ) -> Result<Option<(String, i64)>> {
        self.read(move |db, _| {
            Ok(db
                .query_row(
                    "SELECT anchor_origin_node, anchor_origin_seq FROM transfer_jobs
                     WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3 AND role = 'newest'",
                    params![vault, origin_node, origin_seq],
                    |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?)),
                )
                .optional()?
                .and_then(|(node, seq)| node.zip(seq)))
        })
        .await
    }

    /// The role of a job, without decrypting its op. Only targets are fetched; a `newest`
    /// waits until its target completes and promotes it.
    pub async fn transfer_job_role(
        &self,
        vault: String,
        origin_node: String,
        origin_seq: i64,
    ) -> Result<Option<JobRole>> {
        self.read(move |db, _| {
            Ok(db
                .query_row(
                    "SELECT role FROM transfer_jobs WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3",
                    params![vault, origin_node, origin_seq],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
                .map(|role| JobRole::parse(&role)))
        })
        .await
    }
}

impl SyncStore {
    pub fn open(dir: &Path, node_id: String) -> Result<Self> {
        std::fs::create_dir_all(dir)?;
        let mut db = open_connection(&dir.join("sync.sqlite3"))?;
        drop_unreleased_v0_tables(&mut db)?;
        db.execute_batch(SCHEMA)?;
        migrate_columns(&db)?;

        let master = MasterKey::load_or_create(dir)?;
        let keyring = Keyring::default();
        load_keyring(&db, &master, &keyring)?;
        let blocks = BlockStore::open(dir, keyring.clone())?;
        let max_hlc: i64 = db.query_row("SELECT COALESCE(MAX(hlc), 0) FROM sync_ops", [], |r| {
            r.get(0)
        })?;
        let ctx = Arc::new(Ctx {
            keyring,
            cursors: Default::default(),
            master,
            node_id,
            hlc: Hlc(Arc::new(AtomicI64::new(max_hlc.max(now_ms())))),
            blocks,
            pins: Default::default(),
            conflict_digests: Default::default(),
            local_sites: Default::default(),
        });

        {
            let tx = db.transaction()?;
            if get_setting(&tx, "default_vault")?.is_none() {
                let (id, name) = ("personal", "Personal");
                let live: Option<String> = tx
                    .query_row(
                        "SELECT vault_id FROM vaults WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1",
                        [],
                        |r| r.get(0),
                    )
                    .optional()?;
                let chosen = match live {
                    Some(v) => v,
                    None => {
                        ctx.keyring.insert(insert_vault(
                            &tx,
                            &ctx,
                            id,
                            name,
                            DEFAULT_COLORS[0],
                            None,
                        )?);
                        id.to_string()
                    }
                };
                set_setting(&tx, "default_vault", &chosen)?;
            }
            tx.commit()?;
        }

        // Maintenance only: a failure (e.g. a full disk) is reported and retried next start,
        // while appends keep compacting inline.
        if let Err(err) = compact_on_startup(&mut db, &ctx) {
            eprintln!("[Executor Browse] startup sync_ops compaction failed: {err:#}");
        }

        let (ops_tx, _) = broadcast::channel(4096);
        let (events_tx, _) = broadcast::channel(1024);
        let store = Self {
            db: Arc::new(Mutex::new(db)),
            ctx,
            data_dir: dir.to_path_buf(),
            ops_tx,
            events_tx,
            peer_revision: Arc::new(AtomicU64::new(0)),
        };
        Ok(store)
    }

    pub fn node_id(&self) -> &str {
        &self.ctx.node_id
    }

    fn validate_blob_hash(hash: &str) -> Result<()> {
        ensure!(
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            bad_request("Blob hash must be 64 hex characters")
        );
        Ok(())
    }

    pub async fn missing_idb_blobs(&self, hashes: Vec<String>) -> Result<Vec<String>> {
        let dir = self.data_dir.join("idb_blobs");
        tokio::task::spawn_blocking(move || {
            let mut missing = Vec::new();
            for h in hashes {
                let lower = h.to_ascii_lowercase();
                Self::validate_blob_hash(&lower)?;
                if !dir.join(&lower).is_file() {
                    missing.push(lower);
                }
            }
            Ok(missing)
        })
        .await?
    }

    /// Removes the blobs no saved site uses. A blob outside `erased` may belong to an upload whose
    /// site is about to be saved, so it goes only once it is ten minutes old.
    pub(crate) async fn sweep_idb_blobs(
        &self,
        erased: HashSet<String>,
        used: HashSet<String>,
    ) -> Result<()> {
        let dir = self.data_dir.join("idb_blobs");
        tokio::task::spawn_blocking(move || {
            let entries = match std::fs::read_dir(&dir) {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                entries => entries?,
            };
            for entry in entries {
                let entry = entry?;
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                let old = || {
                    entry
                        .metadata()
                        .and_then(|m| m.modified())
                        .is_ok_and(|t| t.elapsed().is_ok_and(|age| age.as_secs() > 600))
                };
                if Self::validate_blob_hash(&name).is_ok()
                    && !used.contains(&name)
                    && (erased.contains(&name) || old())
                {
                    std::fs::remove_file(entry.path())?;
                }
            }
            Ok(())
        })
        .await?
    }

    pub(crate) fn ctx_local_sites(&self) -> LocalSites {
        (*self.ctx.local_sites()).clone()
    }

    pub async fn put_idb_blob(&self, hash: String, data: Vec<u8>) -> Result<()> {
        let lower = hash.to_ascii_lowercase();
        Self::validate_blob_hash(&lower)?;
        let dir = self.data_dir.join("idb_blobs");
        let ctx = self.ctx.clone();
        tokio::task::spawn_blocking(move || {
            std::fs::create_dir_all(&dir)?;
            let sealed = ctx.master.seal(&format!("idb_blob:{lower}"), &data);
            crate::crypto::write_private_file(&dir.join(&lower), &sealed)?;
            Ok(())
        })
        .await?
    }

    pub async fn get_idb_blob(&self, hash: String) -> Result<Vec<u8>> {
        let lower = hash.to_ascii_lowercase();
        Self::validate_blob_hash(&lower)?;
        let path = self.data_dir.join("idb_blobs").join(&lower);
        let ctx = self.ctx.clone();
        tokio::task::spawn_blocking(move || {
            let sealed = std::fs::read(&path)
                .map_err(|_| not_found(format!("IndexedDB blob {lower} not found")))?;
            ctx.master.open(&format!("idb_blob:{lower}"), &sealed)
        })
        .await?
    }

    pub fn blocks(&self) -> &BlockStore {
        &self.ctx.blocks
    }

    pub fn keyring(&self) -> &Keyring {
        &self.ctx.keyring
    }

    pub fn subscribe_ops(&self) -> broadcast::Receiver<SyncOp> {
        self.ops_tx.subscribe()
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<StoreEvent> {
        self.events_tx.subscribe()
    }

    pub fn peer_revision(&self) -> u64 {
        self.peer_revision.load(Ordering::Acquire)
    }

    fn publish(&self, fx: Effects) {
        // Invalidate live grants under the database lock, before any subsequent
        // writes can enter the peer queues. Session cleanup runs asynchronously.
        if fx
            .events
            .iter()
            .any(|ev| matches!(ev, StoreEvent::PeersChanged))
        {
            self.peer_revision.fetch_add(1, Ordering::Release);
        }
        for op in fx.ops {
            let _ = self.ops_tx.send(op);
        }
        for ev in fx.events {
            let _ = self.events_tx.send(ev);
        }
    }

    /// Runs `f` inside one write transaction, then publishes its ops and events.
    pub async fn write<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Transaction<'_>, &Ctx, &mut Effects) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let mut conn = self.db.clone().lock_owned().await;
        let store = self.clone();
        tokio::task::spawn_blocking(move || -> Result<T> {
            let tx = conn.transaction()?;
            let mut fx = Effects::default();
            let value = f(&tx, &store.ctx, &mut fx)?;
            tx.commit()?;
            // Make the keyring visible only after the whole transaction succeeds,
            // while the connection is still locked against the next writer.
            for keys in fx.installed_keys.drain(..) {
                store.ctx.keyring.insert(keys);
            }
            for vault in fx.removed_keys.drain(..) {
                store.ctx.keyring.remove(&vault);
            }
            if let Some(sites) = fx.local_sites.take() {
                *store
                    .ctx
                    .local_sites
                    .write()
                    .unwrap_or_else(|e| e.into_inner()) = Arc::new(sites);
            }
            // An HTTP disconnect can cancel the waiter, but cannot cancel a
            // running SQLite transaction or suppress its grant-change events.
            store.publish(fx);
            Ok(value)
        })
        .await
        .map_err(|e| anyhow!("Database task failed: {e}"))?
    }

    pub async fn read<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Connection, &Ctx) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let conn = self.db.clone().lock_owned().await;
        let ctx = self.ctx.clone();
        tokio::task::spawn_blocking(move || f(&conn, &ctx))
            .await
            .map_err(|e| anyhow!("Database task failed: {e}"))?
    }

    // -----------------------------------------------------------------------------------------
    // Settings
    // -----------------------------------------------------------------------------------------

    pub async fn setting(&self, key: &'static str) -> Result<Option<String>> {
        self.read(move |db, _| Ok(get_setting(db, key)?)).await
    }

    pub async fn hosting_enabled(&self, sidecar: bool) -> Result<bool> {
        Ok(self
            .setting("hosting_enabled")
            .await?
            .map_or(!sidecar, |value| value == "true"))
    }

    pub async fn set_setting(&self, key: &'static str, value: String) -> Result<()> {
        self.write(move |tx, _, _| Ok(set_setting(tx, key, &value)?))
            .await
    }

    // -----------------------------------------------------------------------------------------
    // Vaults & context bindings
    // -----------------------------------------------------------------------------------------

    pub async fn default_vault(&self) -> Result<String> {
        self.read(|db, _| default_vault_id(db)).await
    }

    /// Resolves an optional vault argument to an existing vault id.
    pub async fn resolve_vault(&self, vault: Option<&str>) -> Result<String> {
        match vault.map(str::trim).filter(|v| !v.is_empty()) {
            Some(v) => {
                validate_vault_id(v)?;
                ensure!(
                    self.ctx.keyring.contains(v),
                    not_found(format!("Unknown vault '{v}'"))
                );
                Ok(v.to_string())
            }
            None => self.default_vault().await,
        }
    }

    pub fn vault_exists(&self, vault_id: &str) -> bool {
        self.ctx.keyring.contains(vault_id)
    }

    pub async fn list_vaults(&self) -> Result<Vec<VaultInfo>> {
        self.read(|db, ctx| {
            let default = default_vault_id(db)?;
            let mut bindings: HashMap<String, Vec<String>> = HashMap::new();
            let mut bstmt = db
                .prepare("SELECT context_id, vault_id FROM context_bindings ORDER BY context_id")?;
            for row in
                bstmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            {
                let (c, v) = row?;
                bindings.entry(v).or_default().push(c);
            }
            let mut stmt = db.prepare(
                "SELECT vault_id, name, color, created_at, updated_at FROM vaults
                 WHERE deleted_at IS NULL ORDER BY created_at, vault_id",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows.into_iter()
                .map(|(vault_id, name, color, created_at, updated_at)| {
                    let keys = ctx.keys(&vault_id)?;
                    Ok(VaultInfo {
                        key_id: keys.primary_key_id(),
                        instance_id: keys.instance_id(),
                        is_default: vault_id == default,
                        context_ids: bindings.remove(&vault_id).unwrap_or_default(),
                        vault_id,
                        name,
                        color,
                        created_at,
                        updated_at,
                    })
                })
                .collect()
        })
        .await
    }

    pub async fn create_vault(
        &self,
        vault_id: Option<String>,
        name: String,
        color: Option<String>,
    ) -> Result<VaultInfo> {
        let name = name.trim().to_string();
        ensure!(
            !name.is_empty() && name.len() <= 80,
            bad_request("Vault name must be 1-80 chars")
        );
        let vault_id = match vault_id
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        {
            Some(v) => v,
            None => slugify(&name),
        };
        validate_vault_id(&vault_id)?;
        let color = validate_color(color)?;
        let id = vault_id.clone();
        self.write(move |tx, ctx, fx| {
            let count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM vaults WHERE deleted_at IS NULL",
                [],
                |r| r.get(0),
            )?;
            let color = color.unwrap_or_else(|| {
                DEFAULT_COLORS[count as usize % DEFAULT_COLORS.len()].to_string()
            });
            fx.installed_keys
                .push(insert_vault(tx, ctx, &id, &name, &color, None)?);
            fx.events.push(StoreEvent::VaultsChanged);
            Ok(())
        })
        .await?;
        self.vault_info(&vault_id).await
    }

    pub async fn vault_info(&self, vault_id: &str) -> Result<VaultInfo> {
        let id = vault_id.to_string();
        self.list_vaults()
            .await?
            .into_iter()
            .find(|v| v.vault_id == id)
            .ok_or_else(|| not_found(format!("Unknown vault '{id}'")))
    }

    pub async fn update_vault(
        &self,
        vault_id: String,
        name: Option<String>,
        color: Option<String>,
        make_default: bool,
    ) -> Result<VaultInfo> {
        validate_vault_id(&vault_id)?;
        let color = validate_color(color)?;
        let name = name.map(|n| n.trim().to_string());
        if let Some(n) = &name {
            ensure!(
                !n.is_empty() && n.len() <= 80,
                bad_request("Vault name must be 1-80 chars")
            );
        }
        let id = vault_id.clone();
        self.write(move |tx, ctx, fx| {
            ctx.keys(&id)?;
            let ts = now_ms();
            tx.execute(
                "UPDATE vaults SET name = COALESCE(?2, name), color = COALESCE(?3, color), updated_at = ?4
                 WHERE vault_id = ?1 AND deleted_at IS NULL",
                params![id, name, color, ts],
            )?;
            if make_default {
                set_setting(tx, "default_vault", &id)?;
            }
            fx.events.push(StoreEvent::VaultsChanged);
            Ok(())
        })
        .await?;
        self.vault_info(&vault_id).await
    }

    /// Deletes a vault and scrubs all of its data, keys, grants and block files.
    pub async fn delete_vault(&self, vault_id: String) -> Result<()> {
        validate_vault_id(&vault_id)?;
        let id = vault_id.clone();
        self.write(move |tx, ctx, fx| {
            ctx.keys(&id)?;
            let default = default_vault_id(tx)?;
            ensure!(
                default != id,
                conflict("Cannot delete the default vault; make another vault the default first")
            );
            ctx.forget_cursors();
            for table in [
                "cookies",
                "origin_storage",
                "origin_opfs",
                "opfs_uploads",
                "opfs_manifests",
                "site_bundles",
                "site_bundle_lineage",
                "site_conflicts",
                "site_bundle_resolves",
                "transfer_jobs",
                "sync_ops",
                "bookmarks_items",
                "history_items",
                "item_tombstones",
                "tabs_snapshots",
                "space_metadata",
                "context_bindings",
                "vault_keys",
            ] {
                tx.execute(&format!("DELETE FROM {table} WHERE vault_id = ?1"), params![id])?;
            }
            let ts = now_ms();
            remove_vault_access(tx, &id, ts)?;
            fx.events.push(StoreEvent::AgentAccessChanged { review_request_id: None });
            tx.execute(
                "UPDATE vaults SET deleted_at = ?2, updated_at = ?2, wrapped_dek_b64 = NULL, wrapped_index_key_b64 = NULL
                 WHERE vault_id = ?1",
                params![id, ts],
            )?;
            fx.removed_keys.push(id);
            fx.events.push(StoreEvent::VaultsChanged);
            fx.events.push(StoreEvent::PeersChanged);
            Ok(())
        })
        .await?;
        self.ctx.lock_pins().remove(&vault_id);
        self.ctx.blocks.delete_vault(&vault_id)?;
        Ok(())
    }

    pub async fn list_bindings(&self) -> Result<Vec<ContextBinding>> {
        self.read(|db, _| {
            let mut stmt = db.prepare(
                "SELECT context_id, vault_id, updated_at FROM context_bindings ORDER BY context_id",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ContextBinding {
                        context_id: r.get(0)?,
                        vault_id: r.get(1)?,
                        updated_at: r.get(2)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .await
    }

    // Check the current owner in the transaction that changes the binding.
    fn check_binding_owner(
        tx: &Transaction<'_>,
        context_id: &str,
        principal: &Principal,
    ) -> Result<()> {
        if !principal.is_admin() {
            let owner: Option<String> = tx
                .query_row(
                    "SELECT vault_id FROM context_bindings WHERE context_id = ?1",
                    [context_id],
                    |row| row.get(0),
                )
                .optional()?;
            ensure!(
                owner.is_none_or(|id| principal.allows(&id)),
                forbidden("Not authorized for that context's identity")
            );
        }
        Ok(())
    }

    pub async fn bind_context(
        &self,
        context_id: String,
        vault_id: String,
        principal: Principal,
    ) -> Result<ContextBinding> {
        let context_id = context_id.trim().to_string();
        ensure!(
            !context_id.is_empty() && context_id.len() <= 200,
            bad_request("contextId must be 1-200 chars")
        );
        validate_vault_id(&vault_id)?;
        self.write(move |tx, ctx, fx| {
            ensure!(principal.allows(&vault_id), forbidden("Not authorized for the new identity"));
            Self::check_binding_owner(tx, &context_id, &principal)?;
            ctx.keys(&vault_id)?;
            let ts = now_ms();
            tx.execute(
                "INSERT INTO context_bindings (context_id, vault_id, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(context_id) DO UPDATE SET vault_id = excluded.vault_id, updated_at = excluded.updated_at",
                params![context_id, vault_id, ts],
            )?;
            fx.events.push(StoreEvent::VaultsChanged);
            Ok(ContextBinding {
                context_id,
                vault_id,
                updated_at: ts,
            })
        })
        .await
    }

    pub async fn unbind_context(&self, context_id: String, principal: Principal) -> Result<bool> {
        self.write(move |tx, _, fx| {
            Self::check_binding_owner(tx, &context_id, &principal)?;
            let n = tx.execute(
                "DELETE FROM context_bindings WHERE context_id = ?1",
                params![context_id],
            )?;
            fx.events.push(StoreEvent::VaultsChanged);
            Ok(n > 0)
        })
        .await
    }

    /// Adopts a vault key received from a pairing peer: creates the vault if missing, otherwise
    /// makes the peer's DEK primary while keeping prior DEKs to read existing ciphertexts.
    fn adopt_vault(
        tx: &Transaction<'_>,
        ctx: &Ctx,
        fx: &mut Effects,
        vault_id: String,
        name: String,
        color: String,
        dek: RawKey,
    ) -> Result<()> {
        validate_vault_id(&vault_id)?;
        if !ctx.keyring.contains(&vault_id) {
            fx.installed_keys
                .push(insert_vault(tx, ctx, &vault_id, &name, &color, Some(dek))?);
            fx.events.push(StoreEvent::VaultsChanged);
            return Ok(());
        }
        let current = ctx.keys(&vault_id)?;
        if current.primary_dek() == &*dek {
            return Ok(());
        }
        let wrapped = ctx.master.wrap_key(&dek_purpose(&vault_id), &dek);
        let ts = now_ms();
        tx.execute(
            "INSERT OR IGNORE INTO vault_keys (vault_id, key_id, wrapped_dek_b64, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![vault_id, key_id_hex(&dek), wrapped, ts],
        )?;
        tx.execute(
            "UPDATE vaults SET wrapped_dek_b64 = ?2, updated_at = ?3 WHERE vault_id = ?1",
            params![vault_id, wrapped, ts],
        )?;
        let index_b64: String = tx.query_row(
            "SELECT wrapped_index_key_b64 FROM vaults WHERE vault_id = ?1",
            params![vault_id],
            |r| r.get(0),
        )?;
        let index_key = ctx
            .master
            .unwrap_key(&index_purpose(&vault_id), &index_b64)?;
        let mut keys = VaultKeys::new(&vault_id, dek, index_key);
        let mut stmt =
            tx.prepare("SELECT key_id, wrapped_dek_b64 FROM vault_keys WHERE vault_id = ?1")?;
        let all = stmt
            .query_map(params![vault_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let primary_id = keys.primary_key_id();
        for (kid, w) in all {
            if kid != primary_id {
                keys = keys.with_dek(ctx.master.unwrap_key(&dek_purpose(&vault_id), &w)?);
            }
        }
        fx.installed_keys.push(keys);
        fx.events.push(StoreEvent::VaultsChanged);
        Ok(())
    }

    // -----------------------------------------------------------------------------------------
    // Op log
    // -----------------------------------------------------------------------------------------

    /// Highest contiguous `origin_seq` per `(vault, origin_node)` for the given vaults, over
    /// stored ops and persisted transfer jobs: what this node has *received*. Using the
    /// contiguous prefix (not MAX) makes reconnect catch-up replay any op not yet received;
    /// counting jobs means a restart does not resend an op whose blocks are already being
    /// fetched. Only for replay suppression: an op with a job is not applied yet (see
    /// [`Self::applied_cursors`]).
    pub async fn my_cursors(&self, vaults: Vec<String>) -> Result<Cursors> {
        self.read(move |db, ctx| contiguous_cursors(db, ctx, &vaults, true))
            .await
    }

    /// As [`Self::my_cursors`], over stored ops only: what this node has *applied*. A
    /// `site_bundle` op still waiting for pages in `transfer_jobs` is not counted, so a peer
    /// never takes it for synced. Every requested vault has an entry, possibly empty.
    pub async fn applied_cursors(&self, vaults: Vec<String>) -> Result<Cursors> {
        self.read(move |db, ctx| contiguous_cursors(db, ctx, &vaults, false))
            .await
    }

    /// Ops in `vaults` the remote has not seen. Each origin stream is returned as an in-order
    /// prefix so the sender's cursor bookkeeping never skips an op.
    pub async fn ops_since(
        &self,
        vaults: Vec<String>,
        cursors: Cursors,
        limit: usize,
    ) -> Result<Vec<SyncOp>> {
        self.ops_since_filtered(vaults, cursors, limit, OpKindFilter::All)
            .await
    }

    /// As [`Self::ops_since`], filtered by [`OpKindFilter`] so catch-up can deliver spaces,
    /// site logins/cookies, tabs and bookmarks ahead of bulk history backlogs.
    pub async fn ops_since_filtered(
        &self,
        vaults: Vec<String>,
        cursors: Cursors,
        limit: usize,
        filter: OpKindFilter,
    ) -> Result<Vec<SyncOp>> {
        self.read(move |db, ctx| {
            let mut out = Vec::new();
            let sql = match filter {
                OpKindFilter::All => {
                    "SELECT origin_seq, hlc, kind, payload_json, tombstone FROM sync_ops
                     WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq > ?3
                     ORDER BY origin_seq LIMIT ?4"
                }
                OpKindFilter::Priority => {
                    "SELECT origin_seq, hlc, kind, payload_json, tombstone FROM sync_ops
                     WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq > ?3 AND kind != 'history_item'
                     ORDER BY origin_seq LIMIT ?4"
                }
                OpKindFilter::History => {
                    "SELECT origin_seq, hlc, kind, payload_json, tombstone FROM sync_ops
                     WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq > ?3 AND kind = 'history_item'
                     ORDER BY origin_seq LIMIT ?4"
                }
            };
            let mut stmt = db.prepare(sql)?;
            'vaults: for vault in vaults {
                let Ok(keys) = ctx.keys(&vault) else { continue };
                for node in origins_of(db, "sync_ops", &vault)? {
                    let seen = cursors
                        .get(&vault)
                        .and_then(|m| m.get(&node))
                        .copied()
                        .unwrap_or(0);
                    let remaining = limit.saturating_sub(out.len());
                    if remaining == 0 {
                        break 'vaults;
                    }
                    let rows = stmt
                        .query_map(params![vault, node, seen, remaining as i64], |r| {
                            Ok((
                                r.get::<_, i64>(0)?,
                                r.get::<_, i64>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, Vec<u8>>(3)?,
                                r.get::<_, i32>(4)? != 0,
                            ))
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    for (seq, hlc, kind, sealed, tombstone) in rows {
                        let body: Value = keys.open_json(&op_purpose(&node, seq), &sealed)?;
                        out.push(SyncOp {
                            vault_id: vault.clone(),
                            origin_node: node.clone(),
                            origin_seq: seq,
                            hlc,
                            kind,
                            item_key: body["itemKey"].as_str().unwrap_or_default().to_string(),
                            payload: body.get("payload").cloned().unwrap_or(Value::Null),
                            tombstone,
                        });
                    }
                }
            }
            Ok(out)
        })
        .await
    }

    #[cfg(test)]
    pub async fn apply_remote_op(&self, op: SyncOp) -> Result<ApplyResult> {
        self.apply_op(None, op).await
    }

    /// Authorize the sending device, which can differ from the original author.
    pub async fn apply_peer_op(&self, peer: &str, op: SyncOp) -> Result<ApplyResult> {
        self.apply_op(Some(peer.to_owned()), op).await
    }

    async fn apply_op(&self, peer: Option<String>, op: SyncOp) -> Result<ApplyResult> {
        ensure!(
            self.vault_exists(&op.vault_id),
            forbidden(format!("Vault '{}' is not on this device", op.vault_id))
        );
        ensure!(
            op.origin_node != self.ctx.node_id,
            bad_request("Refusing to apply our own op from a peer")
        );
        // Seqs start at 1 and cursors at 0: an op at or below 0 could never be acked or served
        // again, and would sit under every cursor as a row no peer can ask for.
        ensure!(
            op.origin_seq >= 1,
            bad_request("Op originSeq must be at least 1")
        );
        self.ctx.hlc.observe(op.hlc);
        // A sweep that starts after this point is detected inside the write below.
        let generation = self.ctx.blocks.sweep_generation();
        // Unlocked pre-check: which blocks a live bundle op still needs, and whether a resumed
        // transfer's pages verify (once, before committing it).
        let mut pre: Option<(Vec<String>, Vec<String>)> = None;
        if op.kind == OP_SITE_BUNDLE && !stays_here(&self.ctx, &op.kind, &op.item_key) {
            let probe = op.clone();
            let (dead, has_job) = self
                .read(move |db, _| {
                    let dead =
                        op_stored(db, &probe)? || crate::bundles::bundle_superseded(db, &probe)?;
                    Ok((
                        dead,
                        job_exists(db, &probe.vault_id, &probe.origin_node, probe.origin_seq)?,
                    ))
                })
                .await?;
            if !dead {
                let needed = crate::bundles::bundle_op_blocks(&op)?;
                let blocks = self.ctx.blocks.clone();
                let vault = op.vault_id.clone();
                pre = Some(
                    tokio::task::spawn_blocking(move || -> Result<_> {
                        let missing = blocks.missing_blocks(&vault, &needed);
                        let mut bad = Vec::new();
                        if missing.is_empty() && has_job {
                            bad = blocks.verify_blocks(&vault, &needed);
                            if bad.is_empty() {
                                blocks.sync_blocks(&vault, &needed)?;
                            }
                        }
                        Ok((missing, bad))
                    })
                    .await
                    .map_err(|e| anyhow!("Block check task failed: {e}"))??,
                );
            }
        }
        self.write(move |tx, ctx, fx| {
            // A frame can contain many ops, and a bundle can be deferred while
            // waiting for files. Recheck the grant at the point of each write.
            if let Some(peer) = &peer {
                ensure!(
                    peer_shares_vault(tx, peer, &op.vault_id)?,
                    forbidden("Identity is no longer shared with this device")
                );
            }
            let source = Source::Remote {
                origin_node: op.origin_node.clone(),
            };
            if op.kind == OP_COMPACTED {
                return apply_stub(tx, ctx, fx, op);
            }
            if op.kind == OP_SITE_BUNDLE {
                if op_stored(tx, &op)? {
                    return Ok(ApplyResult::Duplicate);
                }
                let (site, _, _) = crate::bundles::validated_bundle_version(&op)?;
                if stays_here(ctx, &op.kind, &site) {
                    return apply_stub(tx, ctx, fx, stub_of(&op)?);
                }
                let has_job = job_exists(tx, &op.vault_id, &op.origin_node, op.origin_seq)?;
                if !has_job && crate::bundles::bundle_superseded(tx, &op)? {
                    // Already stored, superseded or covered by a pending transfer: it only
                    // advances the cursor and never waits on (possibly collected) blocks.
                    return apply_stub(tx, ctx, fx, stub_of(&op)?);
                }
                let needed = crate::bundles::bundle_op_blocks(&op)?;
                let (mut missing, bad) = match pre {
                    // A sweep began after the unlocked check: re-check (touching) under the lock.
                    Some((_, bad)) if generation != ctx.blocks.sweep_generation() => {
                        (ctx.blocks.missing_blocks(&op.vault_id, &needed), bad)
                    }
                    Some(pre) => pre,
                    None => (ctx.blocks.missing_blocks(&op.vault_id, &needed), Vec::new()),
                };
                for h in bad {
                    if !missing.contains(&h) {
                        missing.push(h);
                    }
                }
                if !missing.is_empty() {
                    // Persist the job (and so its pin) before any of its blocks are fetched.
                    return plan_incoming_job(tx, ctx, fx, &op, peer.as_deref(), missing);
                }
                return finish_bundle_op(tx, ctx, fx, &op, source);
            }
            if !has_newer_op(tx, ctx, &op)? {
                if !store_op(tx, ctx, &op)? {
                    return Ok(ApplyResult::Duplicate);
                }
                match op.kind.as_str() {
                    OP_BOOKMARK | OP_HISTORY => crate::items::apply_item_op(tx, ctx, fx, &op)?,
                    OP_TABS => crate::items::apply_tabs_op(tx, ctx, &op)?,
                    OP_SPACE => crate::items::apply_space_op(tx, fx, &op)?,
                    // Unknown kinds from newer peers are stored (and relayed) but not interpreted.
                    _ => {}
                }
                compact_superseded_by(tx, ctx, &op)?;
                // Relay to other peers (transitive mesh).
                fx.ops.push(op);
                return Ok(ApplyResult::Applied);
            }
            // An op that arrives after a newer one from its origin only advances the cursor: it
            // is stored payload-free and never resurrects dead state.
            apply_stub(tx, ctx, fx, stub_of(&op)?)
        })
        .await
    }

    /// Whether a replicated `site_bundle` op is already stored, or superseded (its version is
    /// known or covered, including by a transfer still in flight), so it must not wait on blocks.
    pub async fn bundle_op_is_dead(&self, op: &SyncOp) -> Result<bool> {
        let probe = op.clone();
        self.read(move |db, ctx| {
            Ok(stays_here(ctx, &probe.kind, &probe.item_key)
                || op_stored(db, &probe)?
                || crate::bundles::bundle_superseded(db, &probe)?)
        })
        .await
    }

    /// The stored op (full or stub) at `(vault, origin, seq)`.
    pub async fn op_at(
        &self,
        vault: String,
        origin_node: String,
        origin_seq: i64,
    ) -> Result<Option<SyncOp>> {
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let local: Option<i64> = db
                .query_row(
                    "SELECT local_seq FROM sync_ops WHERE vault_id = ?1 AND origin_node = ?2 AND origin_seq = ?3",
                    params![vault, origin_node, origin_seq],
                    |r| r.get(0),
                )
                .optional()?;
            local.map(|l| stored_op(db, &keys, l)).transpose()
        })
        .await
    }

    /// Pins `hashes` of `vault` in memory under `job_key` (e.g. an in-flight transfer not yet
    /// backed by a `transfer_jobs` row). Pin before writing the blocks, then check presence with
    /// a touching call; pins are not persisted.
    pub fn pin_blocks(&self, vault: &str, job_key: &str, hashes: impl IntoIterator<Item = String>) {
        self.ctx
            .lock_pins()
            .entry(vault.to_string())
            .or_default()
            .entry(job_key.to_string())
            .or_default()
            .extend(hashes);
    }

    pub fn unpin_blocks(&self, vault: &str, job_key: &str) {
        let mut pins = self.ctx.lock_pins();
        if let Some(jobs) = pins.get_mut(vault) {
            jobs.remove(job_key);
            if jobs.is_empty() {
                pins.remove(vault);
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Devices (browser clients)
    // -----------------------------------------------------------------------------------------

    pub async fn touch_device(
        &self,
        device: String,
        name: Option<String>,
        browser: Option<String>,
    ) -> Result<()> {
        let ts = now_ms();
        self.write(move |tx, _, _| {
            tx.execute(
                "INSERT INTO devices (device, name, browser, last_seen_at)
                 VALUES (?1, COALESCE(?2, 'Browser'), COALESCE(?3, 'Chrome'), ?4)
                 ON CONFLICT(device) DO UPDATE SET
                   name = COALESCE(?2, devices.name),
                   browser = COALESCE(?3, devices.browser),
                   last_seen_at = ?4",
                params![device, name, browser, ts],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn summary(&self, vault_id: String) -> Result<SyncOverview> {
        self.read(move |db, ctx| {
            ctx.keys(&vault_id)?;
            let (cookie_count, cookie_domains, cookie_updated): (i64, i64, i64) = db.query_row(
                "SELECT COALESCE(SUM(cookie_count), 0), COALESCE(SUM(domain_count), 0), COALESCE(MAX(updated_at), 0)
                 FROM cookies WHERE vault_id = ?1 AND cookie_count > 0",
                params![vault_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            let (origin_count, ls, dbs, recs, origin_updated): (i64, i64, i64, i64, i64) = db.query_row(
                "SELECT COUNT(*), COALESCE(SUM(local_storage_count), 0), COALESCE(SUM(indexed_db_count), 0),
                        COALESCE(SUM(indexed_db_records), 0), COALESCE(MAX(updated_at), 0)
                 FROM origin_storage WHERE vault_id = ?1",
                params![vault_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?;
            let opfs_files: i64 =
                db.query_row("SELECT COUNT(*) FROM origin_opfs WHERE vault_id = ?1", params![vault_id], |r| r.get(0))?;
            let stat = |sql: &str| -> rusqlite::Result<CollectionStat> {
                db.query_row(sql, params![vault_id], |r| {
                    Ok(CollectionStat {
                        count: r.get::<_, i64>(0)?.max(0) as usize,
                        updated_at: r.get(1)?,
                    })
                })
            };
            let tabs = stat("SELECT COALESCE(SUM(tab_count), 0), COALESCE(MAX(updated_at), 0) FROM tabs_snapshots WHERE vault_id = ?1")?;
            let bookmarks = stat(
                "SELECT COUNT(*), COALESCE(MAX(updated_at), 0) FROM bookmarks_items WHERE vault_id = ?1 AND has_url = 1",
            )?;
            let history = stat("SELECT COUNT(*), COALESCE(MAX(updated_at), 0) FROM history_items WHERE vault_id = ?1")?;
            let sites: i64 =
                db.query_row("SELECT COUNT(*) FROM site_bundles WHERE vault_id = ?1", params![vault_id], |r| r.get(0))?;
            let open_conflicts = crate::bundles::visible_open_conflicts(db, ctx, &vault_id)?;
            let devices = {
                let mut stmt = db.prepare("SELECT device, name, browser, last_seen_at FROM devices ORDER BY last_seen_at DESC")?;
                stmt.query_map([], |r| {
                    Ok(DeviceInfo {
                        device: r.get(0)?,
                        name: r.get(1)?,
                        browser: r.get(2)?,
                        last_seen_at: r.get(3)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?
            };
            Ok(SyncOverview {
                vault_id,
                cookies: CookieStat {
                    count: cookie_count.max(0) as usize,
                    domains: cookie_domains.max(0) as usize,
                    updated_at: cookie_updated,
                },
                origins: OriginAggregateStat {
                    count: origin_count.max(0) as usize,
                    local_storage_keys: ls.max(0) as usize,
                    indexed_db_dbs: dbs.max(0) as usize,
                    indexed_db_records: recs.max(0) as usize,
                    opfs_files: opfs_files.max(0) as usize,
                    updated_at: origin_updated,
                },
                tabs,
                bookmarks,
                history,
                sites: sites.max(0) as usize,
                open_conflicts,
                devices,
            })
        })
        .await
    }

    // -----------------------------------------------------------------------------------------
    // Peers, grants and pairing tickets
    // -----------------------------------------------------------------------------------------

    /// A new pairing replaces the previous sharing decision on each device.
    /// Keep the existing vault contents and revoke every omitted grant.
    fn replace_pairing(
        tx: &Transaction<'_>,
        fx: &mut Effects,
        peer: PairingPeer,
        vaults: &[String],
    ) -> Result<()> {
        let ts = now_ms();
        let PairingPeer {
            node_id: id,
            name,
            addr_json,
            role,
        } = peer;
        tx.execute(
            "INSERT INTO peers (node_id, name, addr_json, role, paired_at, last_seen_at, revoked, paused)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0, 0)
             ON CONFLICT(node_id) DO UPDATE SET
                 name = excluded.name,
                 addr_json = CASE WHEN excluded.addr_json != '' THEN excluded.addr_json ELSE peers.addr_json END,
                 role = excluded.role,
                 last_seen_at = excluded.last_seen_at,
                 revoked = 0,
                 paused = 0",
            params![id, name, addr_json, role, ts],
        )?;
        tx.execute("DELETE FROM peer_vaults WHERE peer_node_id = ?1", [&id])?;
        for vault in vaults {
            tx.execute(
                "INSERT INTO peer_vaults (peer_node_id, vault_id, granted_at, revoked_at) VALUES (?1, ?2, ?3, NULL)",
                params![id, vault, ts],
            )?;
        }
        bump_pairing_revision(tx)?;
        fx.events.push(StoreEvent::PeersChanged);
        Ok(())
    }

    pub async fn join_pairing(
        &self,
        peer: PairingPeer,
        secret: String,
        vaults: Vec<WireVaultKey>,
    ) -> Result<()> {
        self.write(move |tx, ctx, fx| {
            let mut granted = Vec::new();
            for vault in vaults {
                let dek =
                    crate::crypto::unwrap_from_transfer(&secret, &vault.vault_id, &vault.dek)?;
                granted.push(vault.vault_id.clone());
                Self::adopt_vault(tx, ctx, fx, vault.vault_id, vault.name, vault.color, dek)?;
            }
            Self::replace_pairing(tx, fx, peer, &granted)?;
            // Joining is explicit consent to sync. Never enable it for a partial grant.
            set_setting(tx, "hosting_enabled", "true")?;
            Ok(())
        })
        .await
    }

    pub async fn touch_peer(
        &self,
        node_id: String,
        addr_json: Option<String>,
        role: Option<String>,
    ) -> Result<()> {
        let ts = now_ms();
        self.write(move |tx, _, _| {
            tx.execute(
                "UPDATE peers SET last_seen_at = ?2, addr_json = COALESCE(?3, addr_json), role = COALESCE(?4, role)
                 WHERE node_id = ?1",
                params![node_id, ts, addr_json, role],
            )?;
            Ok(())
        })
        .await
    }

    /// A peer may open sync sessions when paired, not revoked and not paused.
    pub async fn is_peer_allowed(&self, node_id: &str) -> Result<bool> {
        let id = node_id.to_string();
        self.read(move |db, _| {
            let row: Option<(i32, i32)> = db
                .query_row(
                    "SELECT revoked, paused FROM peers WHERE node_id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            Ok(matches!(row, Some((0, 0))))
        })
        .await
    }

    pub async fn peer(&self, node_id: &str) -> Result<Option<PeerRecord>> {
        let id = node_id.to_string();
        Ok(self
            .list_peers()
            .await?
            .into_iter()
            .find(|p| p.node_id == id))
    }

    pub async fn list_peers(&self) -> Result<Vec<PeerRecord>> {
        self.read(|db, _| {
            let mut grants: HashMap<String, Vec<String>> = HashMap::new();
            let mut gstmt = db.prepare(
                "SELECT pv.peer_node_id, pv.vault_id FROM peer_vaults pv
                 JOIN vaults v ON v.vault_id = pv.vault_id AND v.deleted_at IS NULL
                 WHERE pv.revoked_at IS NULL ORDER BY pv.vault_id",
            )?;
            for row in
                gstmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            {
                let (p, v) = row?;
                grants.entry(p).or_default().push(v);
            }
            let mut stmt = db.prepare(
                "SELECT node_id, name, addr_json, role, paired_at, last_seen_at, revoked, paused
                 FROM peers ORDER BY revoked ASC, last_seen_at DESC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    let node_id: String = r.get(0)?;
                    Ok(PeerRecord {
                        vault_ids: grants.get(&node_id).cloned().unwrap_or_default(),
                        node_id,
                        name: r.get(1)?,
                        addr_json: r.get(2)?,
                        role: r.get(3)?,
                        paired_at: r.get(4)?,
                        last_seen_at: r.get(5)?,
                        revoked: r.get::<_, i32>(6)? != 0,
                        paused: r.get::<_, i32>(7)? != 0,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .await
    }

    /// Vaults this device currently shares with `node_id`.
    pub async fn granted_vaults(&self, node_id: &str) -> Result<Vec<String>> {
        Ok(self
            .peer(node_id)
            .await?
            .filter(|p| !p.revoked)
            .map(|p| p.vault_ids)
            .unwrap_or_default())
    }

    /// Re-grants a vault previously shared with a peer, or revokes it. Sharing a new vault needs a
    /// fresh pairing ticket so its DEK can be transferred.
    pub async fn set_peer_vault(
        &self,
        node_id: String,
        vault_id: String,
        granted: bool,
    ) -> Result<()> {
        self.write(move |tx, ctx, fx| {
            ctx.keys(&vault_id)?;
            let exists: Option<i64> = tx
                .query_row(
                    "SELECT granted_at FROM peer_vaults WHERE peer_node_id = ?1 AND vault_id = ?2",
                    params![node_id, vault_id],
                    |r| r.get(0),
                )
                .optional()?;
            ensure!(
                exists.is_some(),
                conflict(format!(
                    "Vault '{vault_id}' was never shared with this peer; create a pairing ticket for it instead"
                ))
            );
            let ts = now_ms();
            if granted {
                tx.execute(
                    "UPDATE peer_vaults SET revoked_at = NULL, granted_at = ?3 WHERE peer_node_id = ?1 AND vault_id = ?2",
                    params![node_id, vault_id, ts],
                )?;
            } else {
                tx.execute(
                    "UPDATE peer_vaults SET revoked_at = ?3 WHERE peer_node_id = ?1 AND vault_id = ?2",
                    params![node_id, vault_id, ts],
                )?;
            }
            bump_pairing_revision(tx)?;
            fx.events.push(StoreEvent::PeersChanged);
            Ok(())
        })
        .await
    }

    pub async fn revoke_peer(&self, node_id: &str) -> Result<bool> {
        let id = node_id.to_string();
        self.write(move |tx, _, fx| {
            let n = tx.execute("UPDATE peers SET revoked = 1 WHERE node_id = ?1", params![id])?;
            tx.execute(
                "UPDATE peer_vaults SET revoked_at = ?2 WHERE peer_node_id = ?1 AND revoked_at IS NULL",
                params![id, now_ms()],
            )?;
            bump_pairing_revision(tx)?;
            fx.events.push(StoreEvent::PeersChanged);
            Ok(n > 0)
        })
        .await
    }

    pub async fn set_peers_paused(&self, paused: bool) -> Result<()> {
        self.write(move |tx, _, fx| {
            tx.execute(
                "UPDATE peers SET paused = ?1 WHERE revoked = 0",
                params![paused as i32],
            )?;
            bump_pairing_revision(tx)?;
            fx.events.push(StoreEvent::PeersChanged);
            Ok(())
        })
        .await
    }

    /// Forgets a peer: scrubs every op, tombstone and stashed conflict it authored, re-authors
    /// current state it last wrote (so the data stays replicable without it), then drops blocks
    /// no longer referenced.
    pub async fn forget_peer(&self, node_id: String) -> Result<()> {
        let vaults = self
            .write(move |tx, ctx, fx| {
                // A fresh pairing can finish while the old session is closing.
                let revoked: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM peers WHERE node_id = ?1 AND revoked = 1)",
                    [&node_id],
                    |row| row.get(0),
                )?;
                if !revoked {
                    return Ok(Vec::new());
                }
                let vaults: Vec<String> = ctx.keyring.vault_ids();
                for vault in &vaults {
                    crate::bundles::reauthor_bundles_from(tx, ctx, fx, vault, &node_id)?;
                    crate::items::reauthor_items_from(tx, ctx, fx, vault, &node_id)?;
                }
                tx.execute(
                    "DELETE FROM sync_ops WHERE origin_node = ?1",
                    params![node_id],
                )?;
                ctx.forget_cursors();
                // Its pending transfers, and those it was delivering (another peer re-delivers
                // them once the cursor regresses). Each goes through `delete_job`, so a `newest`
                // from another peer that was anchored to one of them becomes a target instead
                // of waiting for ever on an anchor that no longer exists. A `newest` goes
                // first, so one that is itself being deleted is not promoted on the way.
                let doomed: Vec<(String, String, i64)> = tx
                    .prepare(
                        "SELECT vault_id, origin_node, origin_seq FROM transfer_jobs
                         WHERE origin_node = ?1 OR via_peer = ?1
                         ORDER BY role = 'target', vault_id, origin_node, origin_seq",
                    )?
                    .query_map(params![node_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                for (vault, origin, seq) in doomed {
                    delete_job(tx, ctx, &vault, &origin, seq)?;
                }
                tx.execute(
                    "DELETE FROM item_tombstones WHERE origin_node = ?1",
                    params![node_id],
                )?;
                tx.execute(
                    "DELETE FROM site_conflicts WHERE node_id = ?1",
                    params![node_id],
                )?;
                tx.execute(
                    "DELETE FROM peer_vaults WHERE peer_node_id = ?1",
                    params![node_id],
                )?;
                bump_pairing_revision(tx)?;
                fx.events.push(StoreEvent::PeersChanged);
                Ok(vaults)
            })
            .await?;
        for vault in vaults {
            self.collect_garbage_blocks(vault).await?;
        }
        Ok(())
    }

    /// Deletes vault blocks not referenced by current OPFS state, conflicts, pending uploads,
    /// unapplied manifests, transfer jobs or pins. The keep set is computed in the same database
    /// lock hold that starts the sweep, so writers either reference their blocks first or touch
    /// them during the sweep. Returns `Ok(0)` if the vault is already being swept.
    pub async fn collect_garbage_blocks(&self, vault_id: String) -> Result<usize> {
        Ok(self.try_collect_garbage_blocks(vault_id).await?.unwrap_or(0))
    }

    /// Like [`Self::collect_garbage_blocks`], but waits for a sweep that is already running and
    /// then sweeps again: that one may have started before the blocks became garbage.
    pub(crate) async fn collect_garbage_blocks_now(&self, vault_id: String) -> Result<usize> {
        loop {
            if let Some(removed) = self.try_collect_garbage_blocks(vault_id.clone()).await? {
                return Ok(removed);
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    /// `None` if the vault is already being swept.
    async fn try_collect_garbage_blocks(&self, vault_id: String) -> Result<Option<usize>> {
        let vault = vault_id.clone();
        let plan = self
            .write(move |tx, ctx, _| {
                let Some(ticket) = ctx.blocks.begin_sweep(&vault) else {
                    return Ok(None);
                };
                let keep = crate::bundles::referenced_blocks(tx, ctx, &vault)?;
                Ok(Some((ticket, keep)))
            })
            .await?;
        let Some((ticket, keep)) = plan else {
            return Ok(None);
        };
        let blocks = self.ctx.blocks.clone();
        tokio::task::spawn_blocking(move || blocks.sweep(ticket, &keep))
            .await
            .map_err(|e| anyhow!("Block sweep task failed: {e}"))?
            .map(Some)
    }

    pub async fn create_pair_ticket(
        &self,
        vault_ids: Vec<String>,
        ttl_ms: i64,
    ) -> Result<(String, String)> {
        let mut unique = HashSet::new();
        let vault_ids: Vec<_> = vault_ids
            .into_iter()
            .filter(|v| unique.insert(v.clone()))
            .collect();
        ensure!(
            !vault_ids.is_empty(),
            bad_request("Choose at least one Identity to share")
        );
        let secret = crate::crypto::random_token("");
        let ticket_id = Uuid::new_v4().to_string();
        let (s, t) = (secret.clone(), ticket_id.clone());
        self.write(move |tx, ctx, fx| {
            for v in &vault_ids {
                ctx.keys(v)?;
            }
            let ts = now_ms();
            tx.execute(
                "INSERT INTO pair_tickets (ticket_id, secret_hash, vault_ids_json, created_at, expires_at, used_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, NULL)",
                params![t, crate::crypto::secret_hash(&s), serde_json::to_string(&vault_ids)?, ts, ts + ttl_ms],
            )?;
            fx.events.push(StoreEvent::PeersChanged);
            Ok(())
        })
        .await?;
        Ok((ticket_id, secret))
    }

    /// Resolve the invitation, wrap its current keys and grant exactly those
    /// Identities under one lock, so deletion cannot substitute a new key.
    pub async fn accept_pairing(
        &self,
        peer: PairingPeer,
        secret: String,
    ) -> Result<Option<Vec<WireVaultKey>>> {
        let hash = crate::crypto::secret_hash(&secret);
        self.write(move |tx, ctx, fx| {
            let now = now_ms();
            let row: Option<(String, String)> = tx
                .query_row(
                    "SELECT ticket_id, vault_ids_json FROM pair_tickets
                     WHERE secret_hash = ?1 AND used_at IS NULL AND expires_at > ?2",
                    params![hash, now],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((ticket_id, vaults_json)) = row else {
                return Ok(None);
            };
            tx.execute(
                "UPDATE pair_tickets SET used_at = ?2 WHERE ticket_id = ?1",
                params![ticket_id, now],
            )?;
            let ids: Vec<String> = serde_json::from_str(&vaults_json)?;
            let mut vaults = Vec::with_capacity(ids.len());
            for id in &ids {
                let keys = ctx.keys(id)?;
                let (name, color) = tx.query_row(
                    "SELECT name, color FROM vaults WHERE vault_id = ?1 AND deleted_at IS NULL",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                vaults.push(WireVaultKey {
                    vault_id: id.clone(),
                    name,
                    color,
                    dek: crate::crypto::wrap_for_transfer(&secret, id, keys.primary_dek()),
                });
            }
            Self::replace_pairing(tx, fx, peer, &ids)?;
            Ok(Some(vaults))
        })
        .await
    }

    /// `(active, latest ticket id)` for unexpired, unused pairing tickets.
    pub async fn pairing_state(&self) -> Result<(bool, Option<String>, String)> {
        self.read(|db, _| {
            let latest: Option<String> = db
                .query_row(
                    "SELECT ticket_id FROM pair_tickets WHERE used_at IS NULL AND expires_at > ?1
                     ORDER BY created_at DESC LIMIT 1",
                    params![now_ms()],
                    |r| r.get(0),
                )
                .optional()?;
            let revision = get_setting(db, "pairing_revision")?.unwrap_or_else(|| "0".to_string());
            Ok((latest.is_some(), latest, revision))
        })
        .await
    }
}

pub(crate) fn bump_pairing_revision(tx: &Transaction<'_>) -> Result<()> {
    let cur: i64 = get_setting(tx, "pairing_revision")?
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    set_setting(tx, "pairing_revision", &(cur + 1).to_string())?;
    Ok(())
}

pub fn slugify(name: &str) -> String {
    let mut slug = String::new();
    for c in name.trim().to_ascii_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let slug = slug
        .trim_end_matches('-')
        .chars()
        .take(48)
        .collect::<String>();
    if slug.is_empty() {
        format!("vault-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        slug
    }
}

fn validate_color(color: Option<String>) -> Result<Option<String>> {
    match color
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
    {
        None => Ok(None),
        Some(c) => {
            ensure!(
                c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit()),
                bad_request("color must be #rrggbb")
            );
            Ok(Some(c.to_ascii_lowercase()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn site_keys_are_registrable_domains() {
        assert_eq!(
            site_key("https://chat.example.test/inbox").as_deref(),
            Some("example.test")
        );
        assert_eq!(site_key(".github.com").as_deref(), Some("github.com"));
        assert_eq!(site_key("a.b.co.uk").as_deref(), Some("b.co.uk"));
        assert_eq!(
            site_key("http://127.0.0.1:8080").as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(site_key("localhost").as_deref(), Some("localhost"));
        assert_eq!(site_key("foo.github.io").as_deref(), Some("foo.github.io"));
        assert_eq!(site_key("http://[::1]:7543").as_deref(), Some("::1"));
        assert_eq!(site_key("WWW.X.COM").as_deref(), Some("x.com"));
        assert_eq!(site_key(""), None);
    }

    #[test]
    fn vault_ids_and_slugs_validate() {
        assert!(validate_vault_id("personal").is_ok());
        assert!(validate_vault_id("work-2").is_ok());
        assert!(validate_vault_id("Work").is_err());
        assert!(validate_vault_id("../etc").is_err());
        assert!(validate_vault_id("").is_err());
        assert_eq!(slugify("My Work Vault!"), "my-work-vault");
    }

    #[tokio::test]
    async fn operations_from_an_earlier_frame_stop_at_revocation() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "local".into())?;
        let (_, ticket) = store
            .create_pair_ticket(vec!["personal".into()], 60_000)
            .await?;
        store
            .accept_pairing(
                PairingPeer {
                    node_id: "sender".into(),
                    name: "Sender".into(),
                    addr_json: String::new(),
                    role: "headless".into(),
                },
                ticket,
            )
            .await?
            .unwrap();
        let op = |seq| SyncOp {
            vault_id: "personal".into(),
            origin_node: "original-author".into(),
            origin_seq: seq,
            hlc: seq,
            kind: "fixture".into(),
            item_key: format!("record-{seq}"),
            payload: json!({"record": seq}),
            tombstone: false,
        };
        let second = op(2);
        assert!(matches!(
            store.apply_peer_op("sender", op(1)).await?,
            ApplyResult::Applied
        ));
        store
            .set_peer_vault("sender".into(), "personal".into(), false)
            .await?;
        assert!(store.apply_peer_op("sender", second.clone()).await.is_err());
        let ids = vec!["personal".to_string()];
        assert_eq!(
            store.my_cursors(ids.clone()).await?["personal"]["original-author"],
            1
        );
        store
            .set_peer_vault("sender".into(), "personal".into(), true)
            .await?;
        assert!(matches!(
            store.apply_peer_op("sender", second).await?,
            ApplyResult::Applied
        ));
        store.revoke_peer("sender").await?;
        assert!(store.apply_peer_op("sender", op(3)).await.is_err());
        assert_eq!(
            store.my_cursors(ids).await?["personal"]["original-author"],
            2
        );
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_caller_still_publishes_committed_grant_changes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        let mut events = store.subscribe_events();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (finish, resume) = std::sync::mpsc::channel();
        let writer = store.clone();
        let task = tokio::spawn(async move {
            writer
                .write(move |tx, _, fx| {
                    set_setting(tx, "test", "committed")?;
                    fx.events.push(StoreEvent::PeersChanged);
                    started.send(()).unwrap();
                    resume.recv()?;
                    Ok(())
                })
                .await
        });
        ready.await?;
        task.abort();
        let cancelled = task.await.unwrap_err().is_cancelled();
        finish.send(())?;
        assert!(cancelled);
        assert_eq!(store.setting("test").await?.as_deref(), Some("committed"));
        assert!(matches!(events.try_recv(), Ok(StoreEvent::PeersChanged)));
        Ok(())
    }

    #[tokio::test]
    async fn access_requests_queued_behind_deletion_cannot_grant_the_old_identity() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        store
            .create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        let ids = vec!["work".to_owned()];
        let (_, invite) = store.create_pair_ticket(ids.clone(), 60_000).await?;
        let lock = store.db.lock().await;
        // Queue these calls in FIFO order while the vault still exists. Checking
        // scope outside the transaction would allow the last two to succeed.
        let mut delete = Box::pin(store.delete_vault("work".into()));
        let mut token =
            Box::pin(store.create_agent_token("agent".into(), Some(ids.clone()), "headless"));
        let mut request = Box::pin(store.create_agent_request("agent".into(), None, Some(ids)));
        assert!(futures_util::poll!(&mut delete).is_pending());
        assert!(futures_util::poll!(&mut token).is_pending());
        assert!(futures_util::poll!(&mut request).is_pending());
        drop(lock);
        let (deleted, issued, pending) = tokio::join!(delete, token, request);
        deleted?;
        assert!(issued.is_err() && pending.is_err());
        store
            .create_vault(Some("work".into()), "Replacement".into(), None)
            .await?;
        assert!(store.list_agent_access(0, true).await?.clients.is_empty());
        assert!(store.list_agent_access(0, true).await?.pending.is_empty());
        let peer = PairingPeer {
            node_id: "peer".into(),
            name: "peer".into(),
            addr_json: String::new(),
            role: "headless".into(),
        };
        assert!(store.accept_pairing(peer, invite).await?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn failed_pairing_keeps_prior_grants_and_keys_in_memory_and_on_disk() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        let peer = || PairingPeer {
            node_id: "peer".into(),
            name: "Device".into(),
            addr_json: String::new(),
            role: "headless".into(),
        };
        let (_, invite) = store
            .create_pair_ticket(vec!["personal".into()], 60_000)
            .await?;
        assert!(
            store
                .accept_pairing(peer(), invite.clone())
                .await?
                .is_some()
        );
        assert!(store.accept_pairing(peer(), invite).await?.is_none());
        let original = store.vault_info("personal").await?.key_id;
        let make = |id: &str| WireVaultKey {
            vault_id: id.into(),
            name: id.into(),
            color: "#abcdef".into(),
            dek: crate::crypto::wrap_for_transfer("ticket", id, &random_key()),
        };
        let mut broken = make("other");
        broken.dek.clear();
        let grants = vec![make("personal"), make("work"), broken];
        assert!(
            store
                .join_pairing(peer(), "ticket".into(), grants)
                .await
                .is_err()
        );
        assert_eq!(store.setting("hosting_enabled").await?, None);
        let check = |s: &SyncStore| {
            assert_eq!(
                s.keyring().get("personal").unwrap().primary_key_id(),
                original
            );
            assert!(!s.vault_exists("work"));
        };
        check(&store);
        drop(store);
        let reopened = SyncStore::open(dir.path(), "node".into())?;
        check(&reopened);
        assert_eq!(reopened.granted_vaults("peer").await?, ["personal"]);
        Ok(())
    }

    #[tokio::test]
    async fn deleting_a_vault_scrubs_rows_keys_and_blocks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node-a".into())?;
        store
            .create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        let uploaded = store
            .write_opfs_chunk(
                "work".into(),
                "client-1".into(),
                "https://a.example.com".into(),
                "f.bin".into(),
                0,
                5000,
                0,
                vec![7; 5000],
            )
            .await?;
        store
            .push_client_bundle(
                "work".into(),
                "example.com".into(),
                crate::bundles::Stamp::root(),
                crate::bundles::ClientBundle {
                    opfs_manifests: vec![crate::bundles::OpfsRef {
                        origin: "https://a.example.com".into(),
                        path: "f.bin".into(),
                        last_modified: 0,
                        root_hash: uploaded.root_hash.expect("upload complete"),
                        size: 5000,
                    }],
                    ..Default::default()
                },
                "client-1".into(),
                Source::Local,
            )
            .await?;
        assert!(dir.path().join("blocks/work").read_dir()?.count() > 0);
        store.delete_vault("work".into()).await?;
        assert!(!dir.path().join("blocks/work").exists());
        assert!(!store.vault_exists("work"));
        let rows: i64 = store
            .read(|db, _| {
                Ok(db.query_row(
                    "SELECT (SELECT COUNT(*) FROM sync_ops WHERE vault_id = 'work') + (SELECT COUNT(*) FROM origin_opfs WHERE vault_id = 'work')
                       + (SELECT COUNT(*) FROM site_bundles WHERE vault_id = 'work') + (SELECT COUNT(*) FROM vault_keys WHERE vault_id = 'work')",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await?;
        assert_eq!(rows, 0);
        assert!(
            store.delete_vault("personal".into()).await.is_err(),
            "default vault is protected"
        );
        // A deleted vault id can be created again with fresh keys.
        store
            .create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        Ok(())
    }

    #[tokio::test]
    async fn forgetting_a_peer_scrubs_its_ops_but_keeps_current_state_replicable() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        b.push_client_bundle(
            "personal".into(),
            "example.com".into(),
            crate::bundles::Stamp::root(),
            crate::bundles::ClientBundle {
                cookies: vec![serde_json::from_value(
                    json!({ "name": "s", "value": "from-b", "domain": "x.example.com" }),
                )?],
                ..Default::default()
            },
            "client-1".into(),
            Source::Local,
        )
        .await?;
        for op in b
            .ops_since(vec!["personal".into()], Default::default(), 100)
            .await?
        {
            a.apply_remote_op(op).await?;
        }
        let (_, secret) = a
            .create_pair_ticket(vec!["personal".into()], 60_000)
            .await?;
        a.accept_pairing(
            PairingPeer {
                node_id: "node-b".into(),
                name: "B".into(),
                addr_json: String::new(),
                role: "headless".into(),
            },
            secret,
        )
        .await?
        .unwrap();
        a.revoke_peer("node-b").await?;
        a.forget_peer("node-b".into()).await?;
        let ops = a
            .ops_since(vec!["personal".into()], Default::default(), 100)
            .await?;
        assert!(
            ops.iter().all(|o| o.origin_node == "node-a"),
            "peer ops scrubbed"
        );
        assert!(
            ops.iter().any(|o| o.kind == OP_SITE_BUNDLE),
            "state re-authored locally"
        );
        assert_eq!(a.all_cookies("personal".into()).await?[0].value, "from-b");
        // A fresh device still receives the state from A alone.
        let c = SyncStore::open(&dir.path().join("c"), "node-c".into())?;
        for op in ops {
            c.apply_remote_op(op).await?;
        }
        assert_eq!(c.all_cookies("personal".into()).await?[0].value, "from-b");
        Ok(())
    }

    #[tokio::test]
    async fn fresh_store_creates_personal_vault_and_survives_reopen() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node-a".into())?;
        assert_eq!(store.default_vault().await?, "personal");
        let work = store.create_vault(None, "Work Stuff".into(), None).await?;
        assert_eq!(work.vault_id, "work-stuff");
        drop(store);
        let store = SyncStore::open(dir.path(), "node-a".into())?;
        let vaults = store.list_vaults().await?;
        assert_eq!(
            vaults
                .iter()
                .map(|v| v.vault_id.as_str())
                .collect::<Vec<_>>(),
            vec!["personal", "work-stuff"]
        );
        assert!(vaults[0].is_default);
        Ok(())
    }
}

#[cfg(test)]
mod compaction_tests {
    use super::*;
    use crate::bundles::{BundleOutcome, ClientBundle, OpfsRef, OriginState, Stamp};
    use crate::items::BookmarkItem;

    const SITE: &str = "example.com";
    const PAD: usize = 64 * 1024;

    /// `(origin_node, origin_seq, kind, payload bytes)` of every op in `vault`.
    type Row = (String, i64, String, i64);

    async fn rows(s: &SyncStore, vault: &str) -> Result<Vec<Row>> {
        let vault = vault.to_string();
        s.read(move |db, _| {
            let mut stmt = db.prepare(
                "SELECT origin_node, origin_seq, kind, length(payload_json) FROM sync_ops
                 WHERE vault_id = ?1 ORDER BY origin_node, origin_seq",
            )?;
            Ok(stmt
                .query_map(params![vault], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                })?
                .collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    fn stream<'a>(rows: &'a [Row], node: &str) -> Vec<&'a Row> {
        rows.iter().filter(|r| r.0 == node).collect()
    }

    /// The origin stream is `1..=n` with every row but the last compacted to a tiny stub.
    fn assert_compacted_except_last(rows: &[Row], node: &str, kind: &str, n: i64) {
        let s = stream(rows, node);
        assert_eq!(
            s.iter().map(|r| r.1).collect::<Vec<_>>(),
            (1..=n).collect::<Vec<_>>(),
            "{node} stream must stay contiguous"
        );
        for r in &s[..s.len() - 1] {
            assert_eq!(
                r.2, OP_COMPACTED,
                "superseded {node} op {} not compacted",
                r.1
            );
            assert!(r.3 < 512, "stub {} of {node} is {} bytes", r.1, r.3);
        }
        let last = s.last().unwrap();
        assert_eq!(last.2, kind);
        assert!(last.3 > 512, "latest {node} op must keep its full payload");
    }

    fn big_bundle(tag: &str) -> ClientBundle {
        ClientBundle {
            preserve_origins: false,
            preserve_session_cookies: vec![],
            cookies: vec![
                serde_json::from_value(json!({
                    "name": "sid",
                    "value": format!("cookie-secret-{tag}"),
                    "domain": "app.example.com",
                    "httpOnly": true,
                }))
                .unwrap(),
            ],
            origins: vec![OriginState {
                origin: "https://app.example.com".into(),
                local_storage: json!({
                    "blob": format!("storage-secret-{tag}-{}", "x".repeat(PAD)),
                }),
                ..Default::default()
            }],
            opfs_manifests: vec![],
        }
    }

    async fn push(s: &SyncStore, base: Stamp, tag: &str) -> Result<Stamp> {
        push_to(s, "personal", base, tag).await
    }

    async fn push_to(s: &SyncStore, vault: &str, base: Stamp, tag: &str) -> Result<Stamp> {
        let out: BundleOutcome = s
            .push_client_bundle(
                vault.into(),
                SITE.into(),
                base,
                big_bundle(tag),
                "client-1".into(),
                Source::Local,
            )
            .await?;
        assert!(out.applied, "push {tag} must apply");
        Ok(Stamp {
            epoch: out.epoch,
            node_id: out.node_id,
        })
    }

    async fn sid(s: &SyncStore) -> Result<Option<String>> {
        Ok(s.all_cookies("personal".into())
            .await?
            .into_iter()
            .find(|c| c.name == "sid")
            .map(|c| c.value))
    }

    async fn relay(from: &SyncStore, to: &SyncStore) -> Result<()> {
        let cursors = to.my_cursors(vec!["personal".into()]).await?;
        for op in from
            .ops_since(vec!["personal".into()], cursors, 100_000)
            .await?
        {
            if op.origin_node == to.node_id() {
                continue;
            }
            let res = to.apply_remote_op(op).await?;
            assert!(!matches!(res, ApplyResult::NeedsBlocks(_)), "{res:?}");
        }
        Ok(())
    }

    fn scan_for_plaintext(dir: &Path, needles: &[&str]) -> Result<()> {
        let mut files = vec![dir.join("sync.sqlite3"), dir.join("sync.sqlite3-wal")];
        let blocks = dir.join("blocks");
        if blocks.exists() {
            for vault in std::fs::read_dir(blocks)? {
                for f in std::fs::read_dir(vault?.path())? {
                    files.push(f?.path());
                }
            }
        }
        for f in files {
            let raw = std::fs::read(&f).unwrap_or_default();
            for n in needles {
                assert!(
                    !raw.windows(n.len()).any(|w| w == n.as_bytes()),
                    "plaintext {n:?} at rest in {}",
                    f.display()
                );
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn identical_bundle_pushes_do_not_grow_the_log() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(dir.path(), "node-a".into())?;
        let v1 = push(&a, Stamp::root(), "same").await?;
        assert_eq!(rows(&a, "personal").await?.len(), 1);
        let mut ops = a.subscribe_ops();
        for base in [Stamp::root(), v1.clone(), v1.clone()] {
            let again = push(&a, base, "same").await?;
            assert_eq!(again, v1, "unchanged content keeps the current head");
        }
        assert_eq!(rows(&a, "personal").await?.len(), 1, "no redundant ops");
        assert!(
            ops.try_recv().is_err(),
            "unchanged pushes must not broadcast"
        );
        Ok(())
    }

    #[tokio::test]
    async fn mutated_pushes_compact_to_stubs_and_catch_up_keeps_lineage_and_conflicts() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let mut head = push(&a, Stamp::root(), "a1").await?;
        relay(&a, &b).await?;
        // B edits offline on top of a1 while A keeps editing.
        push(&b, head.clone(), "b1").await?;
        for i in 2..=10 {
            head = push(&a, head, &format!("a{i}")).await?;
        }
        let a_rows = rows(&a, "personal").await?;
        assert_compacted_except_last(&a_rows, "node-a", OP_SITE_BUNDLE, 10);
        assert_eq!(
            a.my_cursors(vec!["personal".into()]).await?["personal"]["node-a"],
            10
        );
        // Catch-up across stubs: B learns a2..a9 only as lineage, so it still sees that a10
        // diverged from its own b1 (instead of blindly overwriting it) and stashes b1.
        let catch_up = a
            .ops_since(
                vec!["personal".into()],
                b.my_cursors(vec!["personal".into()]).await?,
                100,
            )
            .await?;
        assert_eq!(catch_up.len(), 9);
        for op in &catch_up[..8] {
            assert_eq!(op.kind, OP_COMPACTED);
            let stub: CompactedStub = serde_json::from_value(op.payload.clone())?;
            assert_eq!(stub.of, OP_SITE_BUNDLE);
            let lineage = stub.lineage.expect("bundle stubs keep lineage");
            assert_eq!(lineage.site_key, SITE);
            assert_eq!(lineage.epoch as i64, op.origin_seq);
            assert!(!op.payload.to_string().contains("secret"));
        }
        relay(&a, &b).await?;
        assert_eq!(sid(&b).await?.as_deref(), Some("cookie-secret-a10"));
        let conflicts = b.list_conflicts(None, false).await?;
        assert_eq!(
            conflicts.len(),
            1,
            "b1 must be stashed, not silently dropped"
        );
        assert_eq!(conflicts[0].node_id, "node-b");
        let b_rows = rows(&b, "personal").await?;
        assert_compacted_except_last(&b_rows, "node-a", OP_SITE_BUNDLE, 10);
        assert_eq!(
            b.my_cursors(vec!["personal".into()]).await?["personal"]["node-a"],
            10
        );

        // A learns b1, stashes it too, then keeps editing: stashed losers stay intact.
        relay(&b, &a).await?;
        assert_eq!(a.list_conflicts(None, false).await?.len(), 1);
        head = push(&a, head, "a11").await?;
        assert_eq!(head.epoch, 11);
        let a_rows = rows(&a, "personal").await?;
        assert_compacted_except_last(&a_rows, "node-a", OP_SITE_BUNDLE, 11);
        let stashed = a.list_conflicts(None, false).await?;
        assert_eq!(stashed.len(), 1);
        a.restore_conflict(stashed[0].conflict_id.clone(), Principal::Control, None)
            .await?;
        assert_eq!(sid(&a).await?.as_deref(), Some("cookie-secret-b1"));
        assert_compacted_except_last(&rows(&a, "personal").await?, "node-a", OP_SITE_BUNDLE, 12);

        // A fresh device converges on the same head from A's compacted log alone.
        let c = SyncStore::open(&dir.path().join("c"), "node-c".into())?;
        relay(&a, &c).await?;
        assert_eq!(sid(&c).await?.as_deref(), Some("cookie-secret-b1"));
        assert_eq!(
            c.my_cursors(vec!["personal".into()]).await?,
            a.my_cursors(vec!["personal".into()]).await?
        );
        assert_eq!(c.site_heads("personal".into()).await?[0].epoch, 12);
        // a12 restored b1 and records it in `resolves`, so the branch is retired on every
        // device instead of reopening as a conflict where the restore is replayed.
        assert!(c.list_conflicts(None, false).await?.is_empty());
        let resolved: Vec<(u64, String)> = c
            .read(|db, _| {
                let mut stmt = db.prepare(
                    "SELECT resolved_epoch, resolved_node_id FROM site_bundle_resolves WHERE epoch = 12",
                )?;
                Ok(stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .await?;
        assert_eq!(resolved, vec![(2, "node-b".to_string())]);

        drop((a, b, c));
        for node in ["a", "b", "c"] {
            scan_for_plaintext(
                &dir.path().join(node),
                &["cookie-secret", "storage-secret", "xxxxxxxxxxxxxxxx"],
            )?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn late_superseded_bundle_is_stored_as_stub_without_fetching_blocks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let mut live = a.subscribe_ops();
        let mut base = Stamp::root();
        for fill in [1u8, 2] {
            let uploaded = a
                .write_opfs_chunk(
                    "personal".into(),
                    "client-1".into(),
                    "https://app.example.com".into(),
                    "data.bin".into(),
                    0,
                    9000,
                    0,
                    vec![fill; 9000],
                )
                .await?;
            let out = a
                .push_client_bundle(
                    "personal".into(),
                    SITE.into(),
                    base,
                    ClientBundle {
                        opfs_manifests: vec![OpfsRef {
                            origin: "https://app.example.com".into(),
                            path: "data.bin".into(),
                            last_modified: 0,
                            root_hash: uploaded.root_hash.expect("upload complete"),
                            size: 9000,
                        }],
                        ..Default::default()
                    },
                    "client-1".into(),
                    Source::Local,
                )
                .await?;
            assert!(out.applied);
            base = Stamp {
                epoch: out.epoch,
                node_id: out.node_id,
            };
        }
        let (v1, v2) = (live.try_recv()?, live.try_recv()?);
        assert_eq!((v1.origin_seq, v2.origin_seq), (1, 2));
        // B only has v2's blocks: v1 arrives late (e.g. it waited on blocks) and is dead.
        for h in crate::bundles::bundle_op_blocks(&v2)? {
            let raw = a.blocks().get_block("personal", &h)?;
            b.blocks().put_block("personal", &h, &raw)?;
        }
        assert!(matches!(b.apply_remote_op(v2).await?, ApplyResult::Applied));
        assert!(
            !b.blocks()
                .missing_blocks("personal", &crate::bundles::bundle_op_blocks(&v1)?)
                .is_empty()
        );
        assert!(matches!(
            b.apply_remote_op(v1.clone()).await?,
            ApplyResult::Applied
        ));
        assert!(matches!(
            b.apply_remote_op(v1).await?,
            ApplyResult::Duplicate
        ));
        let b_rows = rows(&b, "personal").await?;
        assert_compacted_except_last(&b_rows, "node-a", OP_SITE_BUNDLE, 2);
        assert_eq!(
            b.my_cursors(vec!["personal".into()]).await?["personal"]["node-a"],
            2
        );
        let file = b
            .read_opfs_file("personal".into(), "https://app.example.com", "data.bin")
            .await?;
        assert_eq!(file, vec![2u8; 9000]);
        Ok(())
    }

    #[tokio::test]
    async fn item_ops_compact_per_vault_and_keep_tombstones() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        a.create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        let mark = |title: &str| -> BookmarkItem {
            serde_json::from_value(json!({
                "id": "bm-1",
                "title": title,
                "url": "https://docs.example.com/private-page",
            }))
            .unwrap()
        };
        for vault in ["personal", "work"] {
            for t in ["one", "two", "three"] {
                a.apply_bookmarks_delta(vault.into(), "client-1".into(), vec![mark(t)], vec![])
                    .await?;
            }
        }
        a.apply_bookmarks_delta(
            "personal".into(),
            "client-1".into(),
            vec![],
            vec!["bm-1".into()],
        )
        .await?;
        let personal = rows(&a, "personal").await?;
        assert_eq!(
            personal.iter().map(|r| r.2.as_str()).collect::<Vec<_>>(),
            [OP_COMPACTED, OP_COMPACTED, OP_COMPACTED, OP_BOOKMARK]
        );
        // Each vault compacts only its own log.
        let work = rows(&a, "work").await?;
        assert_eq!(
            work.iter().map(|r| r.2.as_str()).collect::<Vec<_>>(),
            [OP_COMPACTED, OP_COMPACTED, OP_BOOKMARK]
        );

        // A fresh peer replays stubs as no-ops and still applies the delete.
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let ops = a
            .ops_since(vec!["personal".into()], Default::default(), 100)
            .await?;
        assert!(ops[..3].iter().all(|o| o.kind == OP_COMPACTED
            && o.item_key.is_empty()
            && o.payload == json!({ "of": OP_BOOKMARK })));
        assert!(ops[3].tombstone);
        for op in ops {
            b.apply_remote_op(op).await?;
        }
        let tombstones: i64 = b
            .read(|db, _| {
                Ok(db.query_row(
                    "SELECT COUNT(*) FROM item_tombstones WHERE vault_id = 'personal'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await?;
        assert_eq!(tombstones, 1);
        let items: i64 = b
            .read(|db, _| {
                Ok(db.query_row("SELECT COUNT(*) FROM bookmarks_items", [], |r| r.get(0))?)
            })
            .await?;
        assert_eq!(items, 0);
        Ok(())
    }

    #[tokio::test]
    async fn startup_compacts_a_legacy_log_vacuums_and_stays_encrypted() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(dir.path(), "node-a".into())?;
        // Simulate a log written by a build that never compacted: 60 full bundle versions.
        a.write(|tx, ctx, fx| {
            for i in 1..=60u64 {
                let b = big_bundle(&format!("v{i}"));
                let op = SyncOp {
                    vault_id: "personal".into(),
                    origin_node: ctx.node_id.clone(),
                    origin_seq: i as i64,
                    hlc: ctx.hlc.next(),
                    kind: OP_SITE_BUNDLE.into(),
                    item_key: SITE.into(),
                    payload: json!({
                        "siteKey": SITE,
                        "epoch": i,
                        "nodeId": ctx.node_id,
                        "parentEpoch": i - 1,
                        "parentNodeId": if i == 1 { String::new() } else { ctx.node_id.clone() },
                        "device": "client-1",
                        "bundle": {
                            "cookies": b.cookies,
                            "origins": b.origins,
                            "opfsManifests": [],
                        },
                    }),
                    tombstone: false,
                };
                assert!(store_op(tx, ctx, &op)?);
                if i == 60 {
                    crate::bundles::apply_bundle_op(tx, ctx, fx, &op, Source::Local)?;
                }
            }
            Ok(())
        })
        .await?;
        assert!(
            rows(&a, "personal")
                .await?
                .iter()
                .all(|r| r.2 == OP_SITE_BUNDLE)
        );
        drop(a);
        let size = || -> u64 {
            ["sync.sqlite3", "sync.sqlite3-wal"]
                .iter()
                .map(|f| std::fs::metadata(dir.path().join(f)).map_or(0, |m| m.len()))
                .sum()
        };
        let before = size();
        assert!(before > 60 * PAD as u64, "legacy log is {before} bytes");

        let a = SyncStore::open(dir.path(), "node-a".into())?;
        assert_compacted_except_last(&rows(&a, "personal").await?, "node-a", OP_SITE_BUNDLE, 60);
        assert_eq!(
            a.my_cursors(vec!["personal".into()]).await?["personal"]["node-a"],
            60
        );
        assert_eq!(sid(&a).await?.as_deref(), Some("cookie-secret-v60"));
        let freelist: i64 = a
            .read(|db, _| Ok(db.query_row("PRAGMA freelist_count", [], |r| r.get(0))?))
            .await?;
        assert_eq!(freelist, 0, "VACUUM reclaims freed pages");
        // The next version still builds on the compacted lineage.
        let next = push(
            &a,
            Stamp {
                epoch: 60,
                node_id: "node-a".into(),
            },
            "v61",
        )
        .await?;
        assert_eq!(next.epoch, 61);
        assert!(a.list_conflicts(None, false).await?.is_empty());
        drop(a);
        let after = size();
        assert!(
            after * 8 < before,
            "startup compaction should shrink {before} -> {after}"
        );
        scan_for_plaintext(
            dir.path(),
            &["cookie-secret", "storage-secret", "xxxxxxxxxxxxxxxx"],
        )?;

        // Reopening an already compacted store is a no-op.
        let a = SyncStore::open(dir.path(), "node-a".into())?;
        assert_compacted_except_last(&rows(&a, "personal").await?, "node-a", OP_SITE_BUNDLE, 61);
        Ok(())
    }
}

#[cfg(test)]
mod cursor_tests {
    use rand::{Rng, SeedableRng, rngs::StdRng};

    use super::*;

    const VAULT: &str = "personal";

    async fn add_op(s: &SyncStore, origin: &'static str, seq: i64) -> Result<()> {
        s.write(move |tx, ctx, _| {
            tx.execute(
                "INSERT INTO sync_ops (vault_id, origin_node, origin_seq, hlc, kind, item_key, payload_json)
                 VALUES (?1, ?2, ?3, 1, 'compacted', '', '')",
                params![VAULT, origin, seq],
            )?;
            delete_job(tx, ctx, VAULT, origin, seq)
        })
        .await
    }

    async fn add_job(s: &SyncStore, origin: &'static str, seq: i64) -> Result<()> {
        s.write(move |tx, _, _| {
            tx.execute(
                "INSERT INTO transfer_jobs (vault_id, origin_node, origin_seq, site_key, hlc, epoch,
                     node_id, parent_epoch, parent_node_id, role, state, op_enc, blocks_total,
                     bytes_total, created_at, progress_at, expires_at)
                 VALUES (?1, ?2, ?3, '', 1, 1, '', 0, '', 'target', 'fetching', '', 0, 0, 0, 0, 0)",
                params![VAULT, origin, seq],
            )?;
            Ok(())
        })
        .await
    }

    async fn drop_job(s: &SyncStore, origin: &'static str, seq: i64) -> Result<()> {
        s.write(move |tx, ctx, _| delete_job(tx, ctx, VAULT, origin, seq))
            .await
    }

    /// The cursors by definition, from every row.
    async fn counted(s: &SyncStore, with_jobs: bool) -> Result<HashMap<String, i64>> {
        s.read(move |db, _| {
            let mut sql =
                "SELECT origin_node, origin_seq FROM sync_ops WHERE vault_id = ?1".to_string();
            if with_jobs {
                sql +=
                    " UNION SELECT origin_node, origin_seq FROM transfer_jobs WHERE vault_id = ?1";
            }
            let mut out: HashMap<String, i64> = HashMap::new();
            for row in db
                .prepare(&(sql + " ORDER BY 1, 2"))?
                .query_map([VAULT], |r| Ok((r.get(0)?, r.get(1)?)))?
            {
                let (origin, seq): (String, i64) = row?;
                let at = out.entry(origin).or_default();
                if seq == *at + 1 {
                    *at = seq;
                }
            }
            Ok(out)
        })
        .await
    }

    async fn check(s: &SyncStore) -> Result<()> {
        let vaults = || vec![VAULT.to_string()];
        assert_eq!(
            s.my_cursors(vaults()).await?[VAULT],
            counted(s, true).await?
        );
        assert_eq!(
            s.applied_cursors(vaults()).await?[VAULT],
            counted(s, false).await?
        );
        Ok(())
    }

    async fn forget(s: &SyncStore, peer: &'static str) -> Result<()> {
        s.write(move |tx, _, _| {
            tx.execute(
                "INSERT INTO peers (node_id, name, addr_json, paired_at, last_seen_at, revoked)
                 VALUES (?1, '', '', 0, 0, 1)
                 ON CONFLICT(node_id) DO UPDATE SET revoked = 1",
                [peer],
            )?;
            Ok(())
        })
        .await?;
        s.forget_peer(peer.into()).await
    }

    #[tokio::test]
    async fn remembered_cursors_always_match_the_log() -> Result<()> {
        for seed in 0..30 {
            let dir = tempfile::tempdir()?;
            let s = SyncStore::open(dir.path(), "node".into())?;
            let mut rng = StdRng::seed_from_u64(seed);
            for _ in 0..120 {
                let origin = ["a", "b"][rng.random_range(0..2)];
                let seq = rng.random_range(1..25);
                let have = s
                    .read(move |db, _| seq_stored(db, VAULT, origin, seq))
                    .await?;
                let waits = s
                    .read(move |db, _| job_exists(db, VAULT, origin, seq))
                    .await?;
                match rng.random_range(0..40) {
                    0 => forget(&s, origin).await?,
                    1..=8 if waits => drop_job(&s, origin, seq).await?,
                    9..=18 if !have && !waits => add_job(&s, origin, seq).await?,
                    19.. if !have => add_op(&s, origin, seq).await?,
                    _ => {}
                }
                if rng.random_bool(0.6) {
                    check(&s).await?;
                }
            }
            check(&s).await?;
        }
        Ok(())
    }

    /// Two programs on one database: what the one deletes, the other must not go on remembering.
    #[tokio::test]
    async fn remembered_cursors_follow_another_program() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let one = SyncStore::open(dir.path(), "node".into())?;
        let other = SyncStore::open(dir.path(), "node".into())?;
        add_op(&one, "a", 1).await?;
        add_job(&one, "a", 2).await?;
        add_op(&one, "a", 3).await?;
        check(&one).await?;
        check(&other).await?;
        drop_job(&other, "a", 2).await?;
        check(&one).await?;
        assert_eq!(one.my_cursors(vec![VAULT.into()]).await?[VAULT]["a"], 1);

        add_op(&one, "a", 2).await?;
        check(&other).await?;
        forget(&one, "a").await?;
        add_op(&one, "a", 1).await?;
        check(&other).await?;
        Ok(())
    }

    #[tokio::test]
    async fn every_origin_is_listed_once() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let s = SyncStore::open(dir.path(), "node".into())?;
        assert!(
            s.read(|db, _| origins_of(db, "sync_ops", VAULT))
                .await?
                .is_empty()
        );
        for (origin, seq) in [("b", 1), ("", 1), ("b", 2), ("a", 1)] {
            add_op(&s, origin, seq).await?;
        }
        assert_eq!(
            s.read(|db, _| origins_of(db, "sync_ops", VAULT)).await?,
            ["", "a", "b"]
        );
        check(&s).await
    }

    #[tokio::test]
    async fn reading_cursors_again_does_not_read_the_log_again() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let s = SyncStore::open(dir.path(), "node".into())?;
        for seq in 1..=20 {
            add_op(&s, "a", seq).await?;
        }
        check(&s).await?;
        // Nothing in the app takes a single op out. A full read would notice.
        s.write(|tx, _, _| Ok(tx.execute("DELETE FROM sync_ops WHERE origin_seq = 5", [])?))
            .await?;
        add_op(&s, "a", 21).await?;
        for cursors in [
            s.my_cursors(vec![VAULT.into()]).await?,
            s.applied_cursors(vec![VAULT.into()]).await?,
        ] {
            assert_eq!(cursors[VAULT]["a"], 21);
        }
        Ok(())
    }
}

#[cfg(test)]
mod transfer_tests {
    use super::*;
    use crate::{
        blocks::{BLOCK_SIZE, BlockFaultOp},
        bundles::{ClientBundle, OpfsRef, Stamp},
    };

    const ORIGIN: &str = "https://app.example.com";
    const SITE: &str = "example.com";
    const PATH: &str = "db/chat.sqlite";

    fn vaults() -> Vec<String> {
        vec!["personal".into()]
    }

    /// `pages` distinct 4 KiB pages; pages below `shared` are identical across versions.
    fn file(version: u32, pages: usize, shared: usize) -> Vec<u8> {
        let mut out = vec![0u8; pages * BLOCK_SIZE];
        for (i, page) in out.chunks_mut(BLOCK_SIZE).enumerate() {
            let tag = if i < shared { 0 } else { version };
            page[..4].copy_from_slice(&(i as u32).to_le_bytes());
            page[4..8].copy_from_slice(&tag.to_le_bytes());
        }
        out
    }

    fn page_hashes(bytes: &[u8]) -> Vec<String> {
        bytes
            .chunks(BLOCK_SIZE)
            .map(|p| blake3::hash(p).to_hex().to_string())
            .collect()
    }

    /// Uploads `bytes` as the site's only OPFS file on top of `base` and returns the full op
    /// as authored (before any later compaction turns it into a stub).
    async fn push_file(s: &SyncStore, base: Stamp, bytes: &[u8]) -> Result<(Stamp, SyncOp)> {
        let mut live = s.subscribe_ops();
        let receipt = s
            .write_opfs_chunk(
                "personal".into(),
                "client".into(),
                ORIGIN.into(),
                PATH.into(),
                0,
                bytes.len() as u64,
                1,
                bytes.to_vec(),
            )
            .await?;
        let out = s
            .push_client_bundle(
                "personal".into(),
                SITE.into(),
                base,
                ClientBundle {
                    opfs_manifests: vec![OpfsRef {
                        origin: ORIGIN.into(),
                        path: PATH.into(),
                        last_modified: 1,
                        root_hash: receipt.root_hash.expect("complete upload"),
                        size: bytes.len() as u64,
                    }],
                    ..Default::default()
                },
                "client".into(),
                Source::Local,
            )
            .await?;
        assert!(out.applied);
        let op = live.try_recv()?;
        assert_eq!(op.kind, OP_SITE_BUNDLE);
        Ok((
            Stamp {
                epoch: out.epoch,
                node_id: out.node_id,
            },
            op,
        ))
    }

    /// Copies blocks from `from` to `to` (as a peer's `BlockBatch` would).
    fn copy_blocks(from: &SyncStore, to: &SyncStore, hashes: &[String]) -> Result<()> {
        for h in hashes {
            to.blocks()
                .put_block("personal", h, &from.blocks().get_block("personal", h)?)?;
        }
        Ok(())
    }

    fn needs(res: ApplyResult) -> Vec<String> {
        match res {
            ApplyResult::NeedsBlocks(m) => m,
            other => panic!("expected NeedsBlocks, got {other:?}"),
        }
    }

    async fn read_file(s: &SyncStore) -> Result<Vec<u8>> {
        s.read_opfs_file("personal".into(), ORIGIN, PATH).await
    }

    async fn jobs(s: &SyncStore) -> Result<Vec<(i64, JobRole)>> {
        Ok(s.list_active_transfer_jobs(None)
            .await?
            .into_iter()
            .map(|j| (j.origin_seq, j.role))
            .collect())
    }

    async fn stored_kind(s: &SyncStore, seq: i64) -> Result<Option<String>> {
        Ok(s.op_at("personal".into(), "node-a".into(), seq)
            .await?
            .map(|op| op.kind))
    }

    /// Before the fix, the first page of an op still waiting on its second page was not
    /// referenced anywhere, so GC deleted it (`swept == 1`) and the transfer never completed.
    #[tokio::test]
    async fn deferred_cleanup_probe_keeps_pages_of_an_incoming_job() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let bytes = file(1, 2, 0);
        let (_, op) = push_file(&a, Stamp::root(), &bytes).await?;
        let wants = needs(b.apply_remote_op(op.clone()).await?);
        assert_eq!(wants, page_hashes(&bytes));
        assert_eq!(jobs(&b).await?, vec![(1, JobRole::Target)]);

        copy_blocks(&a, &b, &wants[..1])?;
        let swept = b.collect_garbage_blocks("personal".into()).await?;
        assert_eq!(swept, 0, "the incoming job pins its first page");
        assert!(b.blocks().has_block("personal", &wants[0]));

        copy_blocks(&a, &b, &wants[1..])?;
        assert!(matches!(b.apply_remote_op(op).await?, ApplyResult::Applied));
        assert_eq!(read_file(&b).await?, bytes);
        assert!(jobs(&b).await?.is_empty());
        // Once committed the pages are referenced by state; unreferenced garbage still goes.
        let (h, d) = {
            let d = vec![9u8; 100];
            (blake3::hash(&d).to_hex().to_string(), d)
        };
        b.blocks().put_block("personal", &h, &d)?;
        assert_eq!(b.collect_garbage_blocks("personal".into()).await?, 1);
        assert_eq!(read_file(&b).await?, bytes);
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn racing_sweeps_never_strand_a_transfer_or_delete_a_put_page() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sweeper = {
            let (b, stop) = (b.clone(), stop.clone());
            tokio::spawn(async move {
                let mut sweeps = 0u32;
                while !stop.load(Ordering::Relaxed) {
                    b.collect_garbage_blocks("personal".into()).await.unwrap();
                    sweeps += 1;
                    tokio::task::yield_now().await;
                }
                sweeps
            })
        };
        let mut base = Stamp::root();
        for version in 1..=15u32 {
            let bytes = file(version, 6, 2);
            let (stamp, op) = push_file(&a, base, &bytes).await?;
            base = stamp;
            // Unreferenced garbage keeps every sweep busy while pages land.
            for g in 0..8u32 {
                let d = file(10_000 + version * 10 + g, 1, 0);
                b.blocks().put_block("personal", &page_hashes(&d)[0], &d)?;
            }
            let missing = needs(b.apply_remote_op(op.clone()).await?);
            let (from, to) = (a.clone(), b.clone());
            tokio::task::spawn_blocking(move || -> Result<()> {
                for h in &missing {
                    copy_blocks(&from, &to, std::slice::from_ref(h))?;
                    std::thread::yield_now();
                }
                Ok(())
            })
            .await??;
            // Every page landed while sweeps ran; the job pinned them, so nothing is missing.
            let res = b.apply_remote_op(op.clone()).await?;
            assert!(matches!(res, ApplyResult::Applied), "{res:?}");
            assert_eq!(read_file(&b).await?, bytes, "version {version}");
        }
        stop.store(true, Ordering::Relaxed);
        assert!(sweeper.await? > 0);
        assert!(jobs(&b).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn transfer_jobs_survive_restart_and_count_toward_cursors() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b_dir = dir.path().join("b");
        let b = SyncStore::open(&b_dir, "node-b".into())?;
        let bytes = file(1, 3, 0);
        let (_, op) = push_file(&a, Stamp::root(), &bytes).await?;
        let wants = needs(b.apply_remote_op(op.clone()).await?);
        copy_blocks(&a, &b, &wants[..1])?;
        assert_eq!(b.my_cursors(vaults()).await?["personal"]["node-a"], 1);
        // Received, not applied: a peer must not count the pending op as synced.
        assert_eq!(
            b.applied_cursors(vaults()).await?["personal"].get("node-a"),
            None
        );
        drop(b);

        // Kill + restart: the job, its verified page and the cursor are all still there.
        let b = SyncStore::open(&b_dir, "node-b".into())?;
        assert_eq!(b.collect_garbage_blocks("personal".into()).await?, 0);
        assert!(b.blocks().has_block("personal", &wants[0]));
        assert_eq!(
            b.my_cursors(vaults()).await?["personal"]["node-a"],
            1,
            "a restart must not resend the op"
        );
        assert!(
            a.ops_since(vaults(), b.my_cursors(vaults()).await?, 10)
                .await?
                .is_empty()
        );
        let job = b.list_active_transfer_jobs(None).await?.remove(0);
        assert_eq!(
            (job.role, job.state, job.blocks_total),
            (JobRole::Target, JobState::Fetching, 3)
        );
        assert_eq!(job.bytes_total, bytes.len() as u64);
        assert_eq!(job.blocks.len(), 3);
        let still = b
            .mark_transfer_job_progress("personal".into(), "node-a".into(), 1)
            .await?
            .unwrap();
        assert_eq!(still, wants[1..].to_vec());
        let job = b.list_active_transfer_jobs(None).await?.remove(0);
        assert_eq!(
            (job.blocks_present, job.bytes_present),
            (1, BLOCK_SIZE as u64)
        );
        assert_eq!(
            b.transfer_job_op("personal".into(), "node-a".into(), 1)
                .await?
                .unwrap()
                .payload,
            op.payload
        );
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 1)
                .await?,
            JobCompletion::NeedsBlocks(wants[1..].to_vec())
        );
        copy_blocks(&a, &b, &wants[1..])?;
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 1)
                .await?,
            JobCompletion::Applied
        );
        assert_eq!(read_file(&b).await?, bytes);
        assert!(jobs(&b).await?.is_empty());
        assert_eq!(stored_kind(&b, 1).await?.as_deref(), Some(OP_SITE_BUNDLE));
        assert_eq!(b.my_cursors(vaults()).await?["personal"]["node-a"], 1);
        assert_eq!(b.applied_cursors(vaults()).await?["personal"]["node-a"], 1);
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 1)
                .await?,
            JobCompletion::Gone
        );
        Ok(())
    }

    /// A hot producer: v1, v2, v3 arrive while v1 is still fetching. v2 becomes v1's `newest`,
    /// then v3 replaces it (v2 stored as a stub), and completing v1 promotes v3.
    #[tokio::test]
    async fn hot_producer_coalesces_newest_and_promotes_it() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let files: Vec<_> = (1..=3).map(|v| file(v, 4, 2)).collect();
        let mut base = Stamp::root();
        let mut ops = Vec::new();
        for f in &files {
            let (stamp, op) = push_file(&a, base, f).await?;
            base = stamp;
            ops.push(op);
        }
        needs(b.apply_remote_op(ops[0].clone()).await?);
        needs(b.apply_remote_op(ops[1].clone()).await?);
        assert_eq!(
            jobs(&b).await?,
            vec![(1, JobRole::Target), (2, JobRole::Newest)]
        );
        let mut live = b.subscribe_ops();
        needs(b.apply_remote_op(ops[2].clone()).await?);
        assert_eq!(
            jobs(&b).await?,
            vec![(1, JobRole::Target), (3, JobRole::Newest)]
        );
        assert_eq!(stored_kind(&b, 2).await?.as_deref(), Some(OP_COMPACTED));
        assert_eq!(
            live.try_recv()?.kind,
            OP_COMPACTED,
            "the coalesced stub is relayed"
        );
        assert_eq!(b.my_cursors(vaults()).await?["personal"]["node-a"], 3);
        // A late v2 delivery is a duplicate, and an ancestor of a pending job is a stub.
        assert!(matches!(
            b.apply_remote_op(ops[1].clone()).await?,
            ApplyResult::Duplicate
        ));

        copy_blocks(&a, &b, &page_hashes(&files[0]))?;
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 1)
                .await?,
            JobCompletion::Applied
        );
        assert_eq!(read_file(&b).await?, files[0]);
        assert_eq!(jobs(&b).await?, vec![(3, JobRole::Target)]);
        let promoted = b.list_active_transfer_jobs(None).await?.remove(0);
        assert_eq!(
            promoted.blocks_present, 2,
            "shared pages already count as present"
        );
        copy_blocks(&a, &b, &page_hashes(&files[2]))?;
        assert!(matches!(
            b.apply_remote_op(ops[2].clone()).await?,
            ApplyResult::Applied
        ));
        assert_eq!(read_file(&b).await?, files[2]);
        assert!(jobs(&b).await?.is_empty());
        assert!(b.list_conflicts(None, false).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn a_target_switches_to_its_newest_only_when_that_is_no_more_work() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let f1 = file(1, 4, 0);
        let f2 = file(2, 6, 0);
        let (s1, op1) = push_file(&a, Stamp::root(), &f1).await?;
        let (_, op2) = push_file(&a, s1, &f2).await?;
        needs(b.apply_remote_op(op1.clone()).await?);
        needs(b.apply_remote_op(op2.clone()).await?);
        let switch = || b.switch_target_to_newest("personal".into(), "node-a".into(), 1, false);
        // The newest needs 6 pages, the target 4: keep fetching the target.
        assert!(!switch().await?);
        // Once the newest is mostly here it is the cheaper way to the latest state.
        copy_blocks(&a, &b, &page_hashes(&f2)[..3])?;
        assert!(switch().await?);
        assert_eq!(jobs(&b).await?, vec![(2, JobRole::Target)]);
        assert_eq!(stored_kind(&b, 1).await?.as_deref(), Some(OP_COMPACTED));
        copy_blocks(&a, &b, &page_hashes(&f2)[3..])?;
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 2)
                .await?,
            JobCompletion::Applied
        );
        assert_eq!(read_file(&b).await?, f2);
        assert_eq!(b.my_cursors(vaults()).await?["personal"]["node-a"], 2);

        // An unservable target switches even when the newest needs more bytes.
        let c = SyncStore::open(&dir.path().join("c"), "node-c".into())?;
        needs(c.apply_remote_op(op1.clone()).await?);
        needs(c.apply_remote_op(op2.clone()).await?);
        assert_eq!(
            c.transfer_job_anchor("personal".into(), "node-a".into(), 2)
                .await?,
            Some(("node-a".to_string(), 1))
        );
        assert_eq!(
            c.transfer_job_anchor("personal".into(), "node-a".into(), 1)
                .await?,
            None
        );
        assert!(
            !c.switch_target_to_newest("personal".into(), "node-a".into(), 1, false)
                .await?
        );
        assert!(
            c.mark_transfer_job_blocked(
                "personal".into(),
                "node-a".into(),
                1,
                "source_missing".into()
            )
            .await?
        );
        let blocked = c.list_active_transfer_jobs(None).await?.remove(0);
        assert_eq!(blocked.state, JobState::Blocked);
        assert_eq!(blocked.blocked_reason.as_deref(), Some("source_missing"));
        assert!(
            c.switch_target_to_newest("personal".into(), "node-a".into(), 1, false)
                .await?
        );
        assert_eq!(jobs(&c).await?, vec![(2, JobRole::Target)]);

        // The scheduler, which saw a page run out of attempts, can force the switch.
        let d = SyncStore::open(&dir.path().join("d"), "node-d".into())?;
        needs(d.apply_remote_op(op1).await?);
        needs(d.apply_remote_op(op2).await?);
        assert!(
            !d.switch_target_to_newest("personal".into(), "node-a".into(), 1, false)
                .await?
        );
        assert!(
            d.switch_target_to_newest("personal".into(), "node-a".into(), 1, true)
                .await?
        );
        assert_eq!(jobs(&d).await?, vec![(2, JobRole::Target)]);
        Ok(())
    }

    #[tokio::test]
    async fn corrupt_pages_are_caught_at_completion_and_repaired_by_replacing_writes() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let bytes = file(1, 3, 0);
        let (_, op) = push_file(&a, Stamp::root(), &bytes).await?;
        let wants = needs(b.apply_remote_op(op.clone()).await?);
        copy_blocks(&a, &b, &wants)?;
        // A torn page of the right length (e.g. after power loss) is trusted by `has_block`.
        let torn = dir.path().join("b/blocks/personal").join(&wants[1]);
        let len = std::fs::metadata(&torn)?.len() as usize;
        std::fs::write(&torn, vec![0u8; len])?;
        assert_eq!(
            needs(b.apply_remote_op(op.clone()).await?),
            vec![wants[1].clone()]
        );
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 1)
                .await?,
            JobCompletion::NeedsBlocks(vec![wants[1].clone()])
        );
        let page = a.blocks().get_block("personal", &wants[1])?;
        b.blocks()
            .put_block_replacing("personal", &wants[1], &page)
            .unwrap();
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 1)
                .await?,
            JobCompletion::Applied
        );
        assert_eq!(read_file(&b).await?, bytes);

        // Injected read faults (EIO) are reported the same way, never committed.
        let (s2, op2) = push_file(
            &a,
            Stamp {
                epoch: 1,
                node_id: "node-a".into(),
            },
            &file(2, 2, 0),
        )
        .await?;
        assert_eq!(s2.epoch, 2);
        let wants = needs(b.apply_remote_op(op2.clone()).await?);
        copy_blocks(&a, &b, &wants)?;
        let bad = wants[0].clone();
        b.blocks()
            .set_fault_hook(Some(Arc::new(move |fault| match fault {
                BlockFaultOp::Read { hash, .. } if hash == bad => {
                    Err(std::io::Error::from_raw_os_error(5).into())
                }
                _ => Ok(()),
            })));
        assert_eq!(
            needs(b.apply_remote_op(op2.clone()).await?),
            vec![wants[0].clone()]
        );
        b.blocks().set_fault_hook(None);
        assert!(matches!(
            b.apply_remote_op(op2).await?,
            ApplyResult::Applied
        ));
        Ok(())
    }

    #[tokio::test]
    async fn a_revoked_grant_deletes_the_job_without_committing_it() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let (_, ticket) = b.create_pair_ticket(vaults(), 60_000).await?;
        b.accept_pairing(
            PairingPeer {
                node_id: "node-a".into(),
                name: "A".into(),
                addr_json: String::new(),
                role: "headless".into(),
            },
            ticket,
        )
        .await?
        .unwrap();
        let bytes = file(1, 2, 0);
        let (_, op) = push_file(&a, Stamp::root(), &bytes).await?;
        let wants = needs(b.apply_peer_op("node-a", op.clone()).await?);
        let job = b.list_active_transfer_jobs(None).await?.remove(0);
        assert_eq!(job.via_peer.as_deref(), Some("node-a"));
        copy_blocks(&a, &b, &wants)?;
        b.set_peer_vault("node-a".into(), "personal".into(), false)
            .await?;
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 1)
                .await?,
            JobCompletion::Revoked
        );
        assert!(jobs(&b).await?.is_empty());
        assert!(b.site_heads("personal".into()).await?.is_empty());
        assert_eq!(stored_kind(&b, 1).await?, None);
        assert_eq!(
            b.my_cursors(vaults()).await?["personal"].get("node-a"),
            None,
            "the cursor regresses so another peer re-delivers the op"
        );
        Ok(())
    }

    #[tokio::test]
    async fn expired_jobs_stop_pinning_and_are_replanned() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let bytes = file(1, 2, 0);
        let (_, op) = push_file(&a, Stamp::root(), &bytes).await?;
        let wants = needs(b.apply_remote_op(op.clone()).await?);
        copy_blocks(&a, &b, &wants[..1])?;
        b.write(|tx, _, _| {
            tx.execute("UPDATE transfer_jobs SET expires_at = 0", [])?;
            Ok(())
        })
        .await?;
        assert!(jobs(&b).await?.is_empty(), "expired jobs are not active");
        // Expiry releases the pin, never the op: the cursor still counts it.
        assert_eq!(b.collect_garbage_blocks("personal".into()).await?, 1);
        assert_eq!(b.my_cursors(vaults()).await?["personal"]["node-a"], 1);
        let replanned = b.replan_expired_jobs(None).await?;
        assert_eq!(replanned.len(), 1);
        assert_eq!(replanned[0].blocks_present, 0);
        assert!(replanned[0].expires_at > now_ms());
        assert_eq!(jobs(&b).await?, vec![(1, JobRole::Target)]);
        copy_blocks(&a, &b, &wants)?;
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-a".into(), 1)
                .await?,
            JobCompletion::Applied
        );
        assert_eq!(read_file(&b).await?, bytes);
        Ok(())
    }

    #[tokio::test]
    async fn forget_peer_and_delete_vault_clear_transfer_jobs() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let (_, ticket) = b.create_pair_ticket(vaults(), 60_000).await?;
        b.accept_pairing(
            PairingPeer {
                node_id: "node-a".into(),
                name: "A".into(),
                addr_json: String::new(),
                role: "headless".into(),
            },
            ticket,
        )
        .await?
        .unwrap();
        let (_, op) = push_file(&a, Stamp::root(), &file(1, 2, 0)).await?;
        let wants = needs(b.apply_peer_op("node-a", op).await?);
        copy_blocks(&a, &b, &wants[..1])?;
        b.revoke_peer("node-a").await?;
        b.forget_peer("node-a".into()).await?;
        assert!(jobs(&b).await?.is_empty());
        assert!(
            !b.blocks().has_block("personal", &wants[0]),
            "unpinned pages are collected"
        );

        b.create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        let mut work_op = SyncOp {
            vault_id: "work".into(),
            ..a.ops_since(vaults(), Cursors::new(), 1).await?.remove(0)
        };
        work_op.origin_node = "node-z".into();
        work_op.payload["nodeId"] = json!("node-z");
        needs(b.apply_remote_op(work_op).await?);
        assert_eq!(jobs(&b).await?.len(), 1);
        b.delete_vault("work".into()).await?;
        assert!(jobs(&b).await?.is_empty());
        let left: i64 = b
            .read(|db, _| Ok(db.query_row("SELECT COUNT(*) FROM transfer_jobs", [], |r| r.get(0))?))
            .await?;
        assert_eq!(left, 0);
        Ok(())
    }

    /// A authors v1; C applies it and authors v2 on top. B is still fetching v1 from A when v2
    /// arrives from C, so C's job waits as the `newest` anchored to A's target. Before the
    /// fix, forgetting A deleted the target row directly and left C's job a `newest` with no
    /// anchor, which nothing ever promoted or fetched.
    #[tokio::test]
    async fn forgetting_a_peer_promotes_another_peers_newest_job() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let c = SyncStore::open(&dir.path().join("c"), "node-c".into())?;
        let (_, ticket) = b.create_pair_ticket(vaults(), 60_000).await?;
        b.accept_pairing(
            PairingPeer {
                node_id: "node-a".into(),
                name: "A".into(),
                addr_json: String::new(),
                role: "headless".into(),
            },
            ticket,
        )
        .await?
        .unwrap();
        let f1 = file(1, 3, 0);
        let f2 = file(2, 4, 0);
        let (s1, op1) = push_file(&a, Stamp::root(), &f1).await?;
        let wants = needs(c.apply_remote_op(op1.clone()).await?);
        copy_blocks(&a, &c, &wants)?;
        assert!(matches!(
            c.apply_remote_op(op1.clone()).await?,
            ApplyResult::Applied
        ));
        let (_, op2) = push_file(&c, s1, &f2).await?;
        assert_eq!((op2.origin_node.as_str(), op2.origin_seq), ("node-c", 1));

        needs(b.apply_peer_op("node-a", op1).await?);
        needs(b.apply_remote_op(op2).await?);
        let roles = |jobs: Vec<TransferJobInfo>| -> Vec<_> {
            jobs.into_iter()
                .map(|j| (j.origin_node, j.role, j.anchor, j.state))
                .collect()
        };
        assert_eq!(
            roles(b.list_active_transfer_jobs(None).await?),
            vec![
                ("node-a".into(), JobRole::Target, None, JobState::Fetching),
                (
                    "node-c".into(),
                    JobRole::Newest,
                    Some(("node-a".into(), 1)),
                    JobState::Fetching
                ),
            ]
        );

        b.revoke_peer("node-a").await?;
        b.forget_peer("node-a".into()).await?;
        assert_eq!(
            roles(b.list_active_transfer_jobs(None).await?),
            vec![("node-c".into(), JobRole::Target, None, JobState::Fetching)],
            "the surviving job takes over as the target"
        );
        let orphans: i64 = b
            .read(|db, _| {
                Ok(db.query_row(
                    "SELECT COUNT(*) FROM transfer_jobs j WHERE j.role = 'newest' AND NOT EXISTS (
                         SELECT 1 FROM transfer_jobs t WHERE t.vault_id = j.vault_id
                         AND t.origin_node = j.anchor_origin_node
                         AND t.origin_seq = j.anchor_origin_seq)",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await?;
        assert_eq!(orphans, 0);

        // The promoted job is live: its pages arrive and it commits.
        copy_blocks(&c, &b, &page_hashes(&f2))?;
        assert_eq!(
            b.complete_transfer_job("personal".into(), "node-c".into(), 1)
                .await?,
            JobCompletion::Applied
        );
        assert_eq!(read_file(&b).await?, f2);
        assert!(jobs(&b).await?.is_empty());
        Ok(())
    }

    /// A `newest` that the forgotten peer was delivering goes with its target, and one that
    /// only the forgotten peer's delivery anchored is promoted.
    #[tokio::test]
    async fn forgetting_the_delivering_peer_drops_its_jobs_and_promotes_the_rest() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let (_, ticket) = b.create_pair_ticket(vaults(), 60_000).await?;
        b.accept_pairing(
            PairingPeer {
                node_id: "node-r".into(),
                name: "Relay".into(),
                addr_json: String::new(),
                role: "headless".into(),
            },
            ticket,
        )
        .await?
        .unwrap();
        let (s1, op1) = push_file(&a, Stamp::root(), &file(1, 2, 0)).await?;
        let (_, op2) = push_file(&a, s1, &file(2, 2, 0)).await?;

        // Both delivered by the relay: nothing survives it.
        needs(b.apply_peer_op("node-r", op1.clone()).await?);
        needs(b.apply_peer_op("node-r", op2.clone()).await?);
        assert_eq!(
            jobs(&b).await?,
            vec![(1, JobRole::Target), (2, JobRole::Newest)]
        );
        b.revoke_peer("node-r").await?;
        b.forget_peer("node-r".into()).await?;
        assert!(jobs(&b).await?.is_empty());
        let left: i64 = b
            .read(|db, _| Ok(db.query_row("SELECT COUNT(*) FROM transfer_jobs", [], |r| r.get(0))?))
            .await?;
        assert_eq!(left, 0);
        Ok(())
    }

    #[tokio::test]
    async fn ops_without_a_positive_origin_seq_are_rejected() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let (_, op) = push_file(&a, Stamp::root(), &file(1, 1, 0)).await?;
        for (seq, kind) in [
            (0, OP_SITE_BUNDLE),
            (-1, OP_SITE_BUNDLE),
            (i64::MIN, OP_SITE_BUNDLE),
            (0, OP_COMPACTED),
            (0, "from_the_future"),
        ] {
            let bad = SyncOp {
                origin_seq: seq,
                kind: kind.into(),
                ..op.clone()
            };
            let err = b.apply_remote_op(bad).await.unwrap_err();
            assert_eq!(
                api_err(err).0,
                StatusCode::BAD_REQUEST,
                "seq {seq} of kind {kind}"
            );
        }
        assert!(jobs(&b).await?.is_empty());
        assert!(b.my_cursors(vaults()).await?["personal"].is_empty());
        let stored: i64 = b
            .read(|db, _| Ok(db.query_row("SELECT COUNT(*) FROM sync_ops", [], |r| r.get(0))?))
            .await?;
        assert_eq!(stored, 0, "nothing was stored under the cursor");
        // The same op at its real position is still accepted.
        needs(b.apply_remote_op(op).await?);
        Ok(())
    }

    #[tokio::test]
    async fn memory_pins_and_staged_manifests_protect_in_flight_blocks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        let bytes = file(7, 2, 0);
        let (_, op) = push_file(&a, Stamp::root(), &bytes).await?;
        let hashes = page_hashes(&bytes);
        b.pin_blocks("personal", "session-1", hashes.clone());
        copy_blocks(&a, &b, &hashes)?;
        assert_eq!(b.collect_garbage_blocks("personal".into()).await?, 0);
        b.unpin_blocks("personal", "session-1");
        assert_eq!(b.collect_garbage_blocks("personal".into()).await?, 2);

        // Manifests by root: known on A, unknown on B until staged.
        let root = op.payload["bundle"]["opfsManifests"][0]["manifest"]["rootHash"]
            .as_str()
            .unwrap()
            .to_string();
        let (found, unknown) = a
            .resolve_manifests("personal".into(), vec![root.clone()])
            .await?;
        let manifest = found[&root].clone();
        assert!(unknown.is_empty());
        let (found, unknown) = b
            .resolve_manifests("personal".into(), vec![root.clone(), "zz".into()])
            .await?;
        assert!(found.is_empty());
        assert_eq!(unknown, vec![root.clone(), "zz".into()]);
        let mut forged = manifest.clone();
        forged.blocks.reverse();
        assert!(b.stage_manifest("personal".into(), None, forged).await.is_err());
        b.stage_manifest("personal".into(), None, manifest.clone())
            .await?;
        assert_eq!(
            b.resolve_manifests("personal".into(), vec![root.clone()])
                .await?
                .0[&root],
            manifest
        );
        copy_blocks(&a, &b, &hashes)?;
        assert_eq!(
            b.collect_garbage_blocks("personal".into()).await?,
            0,
            "staged manifests pin"
        );

        assert!(!b.bundle_op_is_dead(&op).await?);
        assert!(matches!(
            b.apply_remote_op(op.clone()).await?,
            ApplyResult::Applied
        ));
        assert!(b.bundle_op_is_dead(&op).await?);
        assert_eq!(
            b.op_at("personal".into(), "node-a".into(), 1)
                .await?
                .unwrap()
                .payload,
            op.payload
        );
        assert!(
            b.op_at("personal".into(), "node-a".into(), 2)
                .await?
                .is_none()
        );
        Ok(())
    }

    #[tokio::test]
    async fn a_full_disk_while_saving_pages_is_reported_as_storage_full() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let b = SyncStore::open(dir.path(), "node-b".into())?;
        b.blocks()
            .set_fault_hook(Some(Arc::new(|fault| match fault {
                BlockFaultOp::Write { .. } => Err(std::io::Error::from_raw_os_error(28).into()),
                _ => Ok(()),
            })));
        let data = file(3, 1, 0);
        let err = b
            .blocks()
            .put_block_typed("personal", &page_hashes(&data)[0], &data)
            .unwrap_err();
        assert!(err.is_storage_full());
        Ok(())
    }
}
