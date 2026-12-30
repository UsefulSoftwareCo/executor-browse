//! Per-site auth + storage bundles.
//!
//! Cookies, localStorage, IndexedDB and OPFS files of one registrable site belong to one auth
//! session, so they are versioned together as a single bundle under `(vault_id, site_key)` and
//! never item-merged across devices. Each version is stamped `(epoch, node_id)` with a parent
//! stamp. Versions replicate as `site_bundle` ops; every node keeps a metadata-only lineage so it
//! can tell fast-forwards from true divergence:
//!
//! * descendant of the current head → applied whole;
//! * ancestor (already superseded) → ignored;
//! * divergent from a common ancestor → the deterministic winner (max `(epoch, node_id)`) is
//!   applied whole and the loser is stashed intact (encrypted) in `site_conflicts`, except
//!   when both devices made the same change from the same base;
//! * unknown ancestry (missing intermediate versions) → the higher stamp wins.

use std::collections::{BTreeMap, HashMap, HashSet};

use anyhow::{Result, anyhow, ensure};
use axum::http::StatusCode;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    agents::Principal,
    blocks::{BLOCK_SIZE, FileManifest, compute_root_hash, validate_hash},
    crypto::VaultKeys,
    sync::{
        CompactedStub, CookieDelete, CookieKey, Ctx, Effects, OP_SITE_BUNDLE, Source, StoreEvent,
        SyncOp, SyncStore, SyncedCookie, append_op_with, bad_request, bare_domain,
        compact_superseded_by, conflict, forbidden, http_err, normalize_origin, not_found, now_ms,
        site_key,
    },
};

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OriginState {
    pub origin: String,
    #[serde(default = "empty_object")]
    pub local_storage: Value,
    #[serde(default = "empty_array")]
    pub indexed_db: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_indexed_db: Option<Value>,
    #[serde(default = "empty_array")]
    pub opfs: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opfs_complete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opfs_file_count: Option<usize>,
    #[serde(default)]
    pub skipped_records: usize,
}

impl OriginState {
    pub(crate) fn empty(origin: &str) -> Self {
        Self {
            origin: origin.to_string(),
            local_storage: empty_object(),
            indexed_db: empty_array(),
            native_indexed_db: None,
            opfs: empty_array(),
            opfs_complete: None,
            opfs_file_count: None,
            skipped_records: 0,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpfsEntry {
    pub origin: String,
    pub path: String,
    #[serde(default)]
    pub last_modified: i64,
    pub manifest: FileManifest,
}

/// The unit of consistency for one site in one vault.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SiteBundle {
    #[serde(default)]
    pub cookies: Vec<SyncedCookie>,
    #[serde(default)]
    pub origins: Vec<OriginState>,
    #[serde(default)]
    pub opfs_manifests: Vec<OpfsEntry>,
}

/// OPFS file reference exchanged with clients; bytes travel over `/v1/opfs/*`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpfsRef {
    pub origin: String,
    pub path: String,
    #[serde(default)]
    pub last_modified: i64,
    pub root_hash: String,
    #[serde(default)]
    pub size: u64,
}

/// A bundle as clients push and receive it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientBundle {
    #[serde(default)]
    pub preserve_origins: bool,
    #[serde(default)]
    pub preserve_session_cookies: Vec<String>,
    #[serde(default)]
    pub cookies: Vec<SyncedCookie>,
    #[serde(default)]
    pub origins: Vec<OriginState>,
    #[serde(default)]
    pub opfs_manifests: Vec<OpfsRef>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stamp {
    pub epoch: u64,
    pub node_id: String,
}

impl Stamp {
    pub fn root() -> Self {
        Self {
            epoch: 0,
            node_id: String::new(),
        }
    }

    pub fn is_root(&self) -> bool {
        self.epoch == 0
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub stamp: Stamp,
    pub parent: Stamp,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleOutcome {
    pub vault_id: String,
    pub site_key: String,
    /// Stamp of the version this write produced (or the unchanged head).
    pub epoch: u64,
    pub node_id: String,
    /// Whether the written version is now the site's head.
    pub applied: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteHead {
    pub site_key: String,
    pub epoch: u64,
    pub node_id: String,
    pub parent_epoch: u64,
    pub parent_node_id: String,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteBundleView {
    pub vault_id: String,
    pub site_key: String,
    pub epoch: u64,
    pub node_id: String,
    pub cookies: Vec<SyncedCookie>,
    pub origins: Vec<OriginState>,
    pub opfs_manifests: Vec<OpfsRef>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictSummary {
    pub cookies: usize,
    pub cookie_names: Vec<String>,
    pub origins: Vec<String>,
    pub opfs_files: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictInfo {
    pub conflict_id: String,
    pub vault_id: String,
    pub site_key: String,
    pub epoch: u64,
    pub node_id: String,
    pub parent_epoch: u64,
    pub parent_node_id: String,
    pub winner_epoch: u64,
    pub winner_node_id: String,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<ConflictSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCookie {
    #[serde(flatten)]
    cookie: SyncedCookie,
    updated_at: i64,
    device: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredOriginData {
    content_hash: String,
    local_storage: Value,
    indexed_db: Value,
    opfs: Value,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadState {
    blocks: Vec<String>,
    #[serde(with = "b64")]
    tail: Vec<u8>,
}

mod b64 {
    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&base64::engine::general_purpose::STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        let raw = String::deserialize(d)?;
        base64::engine::general_purpose::STANDARD
            .decode(raw)
            .map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieDeltaReceipt {
    pub upserted: usize,
    pub deleted: usize,
    pub total: usize,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieDomainCount {
    pub domain: String,
    pub count: usize,
    pub http_only_count: usize,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginSummary {
    pub origin: String,
    pub site_key: String,
    pub device: String,
    pub local_storage_count: usize,
    pub indexed_db_count: usize,
    pub indexed_db_records: usize,
    pub opfs_files: usize,
    pub skipped_records: usize,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hydrated_at: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct StoredOrigin {
    pub local_storage: Value,
    pub indexed_db: Value,
    pub opfs: Value,
    pub local_storage_count: usize,
    pub indexed_db_count: usize,
    pub hydrated_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpfsFileInfo {
    pub path: String,
    pub size: u64,
    pub last_modified: i64,
    pub root_hash: String,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hydrated_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpfsChunkReceipt {
    pub origin: String,
    pub path: String,
    pub complete: bool,
    pub size: u64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_hash: Option<String>,
}

/// Records an uploaded file until a bundle refers to it. The site is unknown when several share
/// the content.
const STAGE_MANIFEST: &str =
    "INSERT INTO opfs_manifests (vault_id, root_hash, manifest_enc, created_at, site_key)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(vault_id, root_hash) DO UPDATE SET created_at = excluded.created_at,
         site_key = CASE WHEN site_key IS excluded.site_key THEN site_key END";

/// `(data_enc, ls count, idb dbs, hydrated_at)` of an origin row.
type OriginRow = (Vec<u8>, usize, usize, Option<i64>);

fn empty_object() -> Value {
    Value::Object(Default::default())
}

fn empty_array() -> Value {
    Value::Array(Default::default())
}

fn count_idb(indexed_db: &Value) -> (usize, usize) {
    let Some(dbs) = indexed_db.as_array() else {
        return (0, 0);
    };
    let records = dbs
        .iter()
        .filter_map(|db| db.get("stores").and_then(Value::as_array))
        .flatten()
        .filter_map(|store| store.get("records").and_then(Value::as_array))
        .map(Vec::len)
        .sum();
    (dbs.len(), records)
}

fn origin_content_hash(o: &OriginState) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(&serde_json::to_vec(&o.local_storage).unwrap_or_default());
    hasher.update(b"\0");
    hasher.update(&serde_json::to_vec(&o.indexed_db).unwrap_or_default());
    hasher.update(b"\0");
    hasher.update(&serde_json::to_vec(&o.opfs).unwrap_or_default());
    hasher.finalize().to_hex().to_string()
}

pub fn sanitize_opfs_path(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_start_matches('/');
    ensure!(
        !trimmed.is_empty() && trimmed.len() <= 512 && !trimmed.contains(['\0', '\\']),
        bad_request("Invalid OPFS file path")
    );
    let mut segs = Vec::new();
    for seg in trimmed.split('/') {
        ensure!(
            !seg.is_empty() && seg != "." && seg != "..",
            bad_request("Invalid OPFS path segment")
        );
        segs.push(seg);
    }
    Ok(segs.join("/"))
}

fn origin_or_400(raw: &str) -> Result<String> {
    normalize_origin(raw).ok_or_else(|| bad_request("Expected an http(s) origin"))
}

fn site_of_origin(origin: &str) -> Result<String> {
    site_key(origin).ok_or_else(|| bad_request(format!("Cannot derive a site for {origin}")))
}

pub fn validate_site_key(raw: &str) -> Result<String> {
    let site = site_key(raw).ok_or_else(|| bad_request("Invalid siteKey"))?;
    ensure!(
        site == raw.trim().to_ascii_lowercase(),
        bad_request(format!(
            "siteKey must be a registrable site (did you mean '{site}'?)"
        ))
    );
    Ok(site)
}

impl SiteBundle {
    /// Validates that every item belongs to `site`, normalizes cookies/origins and sorts
    /// everything so equal content compares equal.
    pub fn normalized(self, site: &str) -> Result<Self> {
        let mut cookies: BTreeMap<CookieKey, SyncedCookie> = BTreeMap::new();
        for c in self.cookies {
            let Some(c) = c.normalized() else { continue };
            ensure!(
                site_key(&c.domain_bare()).as_deref() == Some(site),
                bad_request(format!(
                    "Cookie domain {} is not part of site {site}",
                    c.domain
                ))
            );
            cookies.insert(c.key(), c);
        }
        let mut origins: BTreeMap<String, OriginState> = BTreeMap::new();
        for mut o in self.origins {
            o.origin = origin_or_400(&o.origin)?;
            ensure!(
                site_of_origin(&o.origin)? == site,
                bad_request(format!("Origin {} is not part of site {site}", o.origin))
            );
            if !o.local_storage.is_object() {
                o.local_storage = empty_object();
            }
            if !o.indexed_db.is_array() {
                o.indexed_db = empty_array();
            }
            if !o.opfs.is_array() {
                o.opfs = empty_array();
            }
            if let Some(manifest) = &o.native_indexed_db {
                crate::site_databases::validate(manifest)?;
            }
            origins.insert(o.origin.clone(), o);
        }
        let mut opfs: BTreeMap<(String, String), OpfsEntry> = BTreeMap::new();
        for mut f in self.opfs_manifests {
            f.origin = origin_or_400(&f.origin)?;
            ensure!(
                site_of_origin(&f.origin)? == site,
                bad_request(format!(
                    "OPFS origin {} is not part of site {site}",
                    f.origin
                ))
            );
            f.path = sanitize_opfs_path(&f.path)?;
            for h in &f.manifest.blocks {
                validate_hash(h).map_err(|e| bad_request(e.to_string()))?;
            }
            ensure!(
                compute_root_hash(&f.manifest.blocks, f.manifest.total_size)
                    == f.manifest.root_hash,
                bad_request("OPFS manifest root hash mismatch")
            );
            opfs.insert((f.origin.clone(), f.path.clone()), f);
        }
        for origin in origins.values() {
            if let Some(count) = origin.opfs_file_count {
                ensure!(
                    count > 0
                        && origin.opfs_complete.is_none()
                        && origin.opfs.as_array().is_some_and(Vec::is_empty)
                        && opfs.values().filter(|f| f.origin == origin.origin).count() == count,
                    bad_request("Incomplete OPFS manifest set")
                );
            }
        }
        Ok(Self {
            cookies: cookies.into_values().collect(),
            origins: origins.into_values().collect(),
            opfs_manifests: opfs.into_values().collect(),
        })
    }

    /// The site's OPFS files, without the files of its databases.
    fn opfs_files(&self) -> impl Iterator<Item = &OpfsEntry> {
        self.opfs_manifests
            .iter()
            .filter(|f| !crate::site_databases::is_store(&f.origin))
    }

    pub(crate) fn opfs_refs(&self) -> Vec<OpfsRef> {
        self.opfs_files()
            .map(|f| OpfsRef {
                origin: f.origin.clone(),
                path: f.path.clone(),
                last_modified: f.last_modified,
                root_hash: f.manifest.root_hash.clone(),
                size: f.manifest.total_size,
            })
            .collect()
    }

    fn summary(&self) -> ConflictSummary {
        ConflictSummary {
            cookies: self.cookies.len(),
            cookie_names: self.cookies.iter().map(|c| c.name.clone()).collect(),
            origins: self.origins.iter().map(|o| o.origin.clone()).collect(),
            opfs_files: self.opfs_files().count(),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Transaction-level core
// ---------------------------------------------------------------------------------------------

fn bundle_purpose(site: &str) -> String {
    format!("bundle:{site}")
}

fn conflict_purpose(id: &str) -> String {
    format!("conflict:{id}")
}

fn cookies_purpose(site: &str) -> String {
    format!("cookies:{site}")
}

fn origin_purpose(origin: &str) -> String {
    format!("origin:{origin}")
}

fn opfs_purpose(origin: &str, path: &str) -> String {
    format!("opfs:{origin}\0{path}")
}

fn manifest_purpose(root: &str) -> String {
    format!("manifest:{root}")
}

fn upload_purpose(origin: &str, path: &str) -> String {
    format!("upload:{origin}\0{path}")
}

struct Head {
    version: Version,
    bundle: SiteBundle,
}

fn load_head(tx: &Connection, keys: &VaultKeys, vault: &str, site: &str) -> Result<Option<Head>> {
    let row: Option<(u64, String, u64, String, Vec<u8>)> = tx
        .query_row(
            "SELECT epoch, node_id, parent_epoch, parent_node_id, bundle_enc FROM site_bundles
             WHERE vault_id = ?1 AND site_key = ?2",
            params![vault, site],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((epoch, node_id, parent_epoch, parent_node_id, sealed)) = row else {
        return Ok(None);
    };
    Ok(Some(Head {
        version: Version {
            stamp: Stamp { epoch, node_id },
            parent: Stamp {
                epoch: parent_epoch,
                node_id: parent_node_id,
            },
        },
        bundle: keys.open_json(&bundle_purpose(site), &sealed)?,
    }))
}

fn lineage_parent(
    tx: &Connection,
    vault: &str,
    site: &str,
    stamp: &Stamp,
) -> Result<Option<Stamp>> {
    Ok(tx
        .query_row(
            "SELECT parent_epoch, parent_node_id FROM site_bundle_lineage
             WHERE vault_id = ?1 AND site_key = ?2 AND epoch = ?3 AND node_id = ?4",
            params![vault, site, stamp.epoch, stamp.node_id],
            |r| {
                Ok(Stamp {
                    epoch: r.get(0)?,
                    node_id: r.get(1)?,
                })
            },
        )
        .optional()?)
}

const MAX_LINEAGE_WALK: usize = 100_000;

/// Direct predecessors of `stamp`: its lineage parent and every version it resolves.
fn predecessors(db: &Connection, vault: &str, site: &str, stamp: &Stamp) -> Result<Vec<Stamp>> {
    let mut out = Vec::new();
    if let Some(parent) = lineage_parent(db, vault, site, stamp)?
        && !parent.is_root()
    {
        out.push(parent);
    }
    let mut stmt = db.prepare_cached(
        "SELECT resolved_epoch, resolved_node_id FROM site_bundle_resolves
         WHERE vault_id = ?1 AND site_key = ?2 AND epoch = ?3 AND node_id = ?4",
    )?;
    for row in stmt.query_map(params![vault, site, stamp.epoch, stamp.node_id], |r| {
        Ok(Stamp {
            epoch: r.get(0)?,
            node_id: r.get(1)?,
        })
    })? {
        let r = row?;
        if !r.is_root() {
            out.push(r);
        }
    }
    Ok(out)
}

/// Strict ancestors of `from` known locally (`ancestors*`), walking both lineage and resolve
/// edges, restricted to epochs `>= floor`. Epochs strictly grow along every edge (enforced on
/// apply), so nothing below `floor` can lead back above it.
fn ancestors_above(
    db: &Connection,
    vault: &str,
    site: &str,
    from: &Stamp,
    floor: u64,
) -> Result<HashSet<Stamp>> {
    let mut seen = HashSet::new();
    let mut stack = vec![from.clone()];
    let mut visits = 0;
    while let Some(cur) = stack.pop() {
        visits += 1;
        if visits > MAX_LINEAGE_WALK {
            break;
        }
        for p in predecessors(db, vault, site, &cur)? {
            if p.epoch >= floor && seen.insert(p.clone()) {
                stack.push(p);
            }
        }
    }
    Ok(seen)
}

/// Whether `ancestor` is a proven strict ancestor of `descendant`.
pub(crate) fn is_ancestor(
    db: &Connection,
    vault: &str,
    site: &str,
    ancestor: &Stamp,
    descendant: &Stamp,
) -> Result<bool> {
    Ok(ancestor.epoch < descendant.epoch
        && ancestors_above(db, vault, site, descendant, ancestor.epoch)?.contains(ancestor))
}

/// Members of `members` that are a strict ancestor of some other stamp in `covers`.
fn covered_members(
    db: &Connection,
    vault: &str,
    site: &str,
    members: &[Stamp],
    covers: &[Stamp],
) -> Result<HashSet<Stamp>> {
    let mut out = HashSet::new();
    let Some(floor) = members.iter().map(|m| m.epoch).min() else {
        return Ok(out);
    };
    let mut walked = HashSet::new();
    for w in covers {
        if w.epoch <= floor || !walked.insert(w) {
            continue;
        }
        let anc = ancestors_above(db, vault, site, w, floor)?;
        out.extend(
            members
                .iter()
                .filter(|m| *m != w && anc.contains(m))
                .cloned(),
        );
    }
    Ok(out)
}

/// Head stamp plus every open conflict stamp of the site (the candidate set C).
fn candidate_stamps(db: &Connection, vault: &str, site: &str) -> Result<Vec<Stamp>> {
    let mut stmt = db.prepare_cached(
        "SELECT epoch, node_id FROM site_bundles WHERE vault_id = ?1 AND site_key = ?2
         UNION SELECT epoch, node_id FROM site_conflicts
         WHERE vault_id = ?1 AND site_key = ?2 AND resolved_at IS NULL",
    )?;
    let rows = stmt
        .query_map(params![vault, site], |r| {
            Ok(Stamp {
                epoch: r.get(0)?,
                node_id: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// Stamps of resolved conflicts (R) above `floor`.
fn resolved_stamps(db: &Connection, vault: &str, site: &str, floor: u64) -> Result<Vec<Stamp>> {
    let mut stmt = db.prepare_cached(
        "SELECT DISTINCT epoch, node_id FROM site_conflicts
         WHERE vault_id = ?1 AND site_key = ?2 AND resolved_at IS NOT NULL AND epoch > ?3",
    )?;
    let rows = stmt
        .query_map(params![vault, site, floor], |r| {
            Ok(Stamp {
                epoch: r.get(0)?,
                node_id: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// Stamps of versions waiting on blocks in `transfer_jobs` (J).
fn job_stamps(db: &Connection, vault: &str, site: &str) -> Result<Vec<Stamp>> {
    let mut stmt = db.prepare_cached(
        "SELECT epoch, node_id FROM transfer_jobs WHERE vault_id = ?1 AND site_key = ?2",
    )?;
    let rows = stmt
        .query_map(params![vault, site], |r| {
            Ok(Stamp {
                epoch: r.get(0)?,
                node_id: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// `covered(v)`: `v` is a strict ancestor of a candidate, a resolved conflict or (with
/// `include_jobs`) a version still fetching its blocks.
pub(crate) fn version_covered(
    db: &Connection,
    vault: &str,
    site: &str,
    v: &Stamp,
    include_jobs: bool,
) -> Result<bool> {
    let mut covers = candidate_stamps(db, vault, site)?;
    covers.extend(resolved_stamps(db, vault, site, v.epoch)?);
    if include_jobs {
        covers.extend(job_stamps(db, vault, site)?);
    }
    Ok(!covered_members(db, vault, site, std::slice::from_ref(v), &covers)?.is_empty())
}

/// Whether the version is already a candidate or a resolved conflict of the site.
fn version_known(db: &Connection, vault: &str, site: &str, v: &Stamp) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS (SELECT 1 FROM site_bundles WHERE vault_id = ?1 AND site_key = ?2 AND epoch = ?3 AND node_id = ?4)
             OR EXISTS (SELECT 1 FROM site_conflicts WHERE vault_id = ?1 AND site_key = ?2 AND epoch = ?3 AND node_id = ?4)",
        params![vault, site, v.epoch, v.node_id],
        |r| r.get(0),
    )?)
}

/// Whether a replicated `site_bundle` op will never become state here: its version is already
/// known, or it is covered by a candidate, a resolved conflict or a pending transfer. Such an op
/// is stored as a stub and never waits on blocks.
pub(crate) fn bundle_superseded(db: &Connection, op: &SyncOp) -> Result<bool> {
    let (site, version, _) = validated_bundle_version(op)?;
    Ok(version_known(db, &op.vault_id, &site, &version.stamp)?
        || version_covered(db, &op.vault_id, &site, &version.stamp, true)?)
}

/// Like [`bundle_superseded`] but ignoring pending transfers: used when a fetched version is
/// committed, so a target is not dropped in favour of a newer version still in flight.
pub(crate) fn bundle_settled(db: &Connection, op: &SyncOp) -> Result<bool> {
    let (site, version, _) = validated_bundle_version(op)?;
    Ok(version_known(db, &op.vault_id, &site, &version.stamp)?
        || version_covered(db, &op.vault_id, &site, &version.stamp, false)?)
}

fn record_lineage(tx: &Transaction<'_>, vault: &str, site: &str, v: &Version) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO site_bundle_lineage (vault_id, site_key, epoch, node_id, parent_epoch, parent_node_id, seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![vault, site, v.stamp.epoch, v.stamp.node_id, v.parent.epoch, v.parent.node_id, now_ms()],
    )?;
    Ok(())
}

/// Records `stamp`'s resolve edges. Returns how many were not known before.
fn record_resolves(
    tx: &Transaction<'_>,
    vault: &str,
    site: &str,
    stamp: &Stamp,
    resolves: &[Stamp],
) -> Result<usize> {
    let mut added = 0;
    for r in resolves {
        added += tx.execute(
            "INSERT OR IGNORE INTO site_bundle_resolves (vault_id, site_key, epoch, node_id, resolved_epoch, resolved_node_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![vault, site, stamp.epoch, stamp.node_id, r.epoch, r.node_id],
        )?;
    }
    Ok(added)
}

/// Records the version's lineage and resolve edges (facts that only ever grow).
pub(crate) fn record_version(
    tx: &Transaction<'_>,
    vault: &str,
    site: &str,
    v: &Version,
    resolves: &[Stamp],
) -> Result<()> {
    record_lineage(tx, vault, site, v)?;
    record_resolves(tx, vault, site, &v.stamp, resolves)?;
    Ok(())
}

fn load_stored_cookies(
    tx: &Connection,
    keys: &VaultKeys,
    vault: &str,
    site: &str,
) -> Result<Vec<StoredCookie>> {
    let sealed: Option<Vec<u8>> = tx
        .query_row(
            "SELECT cookies_enc FROM cookies WHERE vault_id = ?1 AND site_key = ?2",
            params![vault, site],
            |r| r.get(0),
        )
        .optional()?;
    match sealed {
        Some(s) => keys.open_json(&cookies_purpose(site), &s),
        None => Ok(Vec::new()),
    }
}

fn load_origin_data(
    tx: &Connection,
    keys: &VaultKeys,
    vault: &str,
    origin: &str,
) -> Result<Option<StoredOriginData>> {
    let sealed: Option<Vec<u8>> = tx
        .query_row(
            "SELECT data_enc FROM origin_storage WHERE vault_id = ?1 AND origin = ?2",
            params![vault, origin],
            |r| r.get(0),
        )
        .optional()?;
    sealed
        .map(|s| keys.open_json(&origin_purpose(origin), &s))
        .transpose()
}

struct Materialized {
    cookie_upserts: Vec<SyncedCookie>,
    cookie_deletes: Vec<CookieDelete>,
}

/// Replaces the materialized cookie / origin / OPFS rows of `site` with `bundle`, keeping rows
/// (and their `hydrated_at`) untouched when their content did not change.
fn materialize(
    tx: &Transaction<'_>,
    keys: &VaultKeys,
    vault: &str,
    site: &str,
    bundle: &SiteBundle,
    device: &str,
    ts: i64,
) -> Result<Materialized> {
    // Cookies --------------------------------------------------------------------------------
    let old = load_stored_cookies(tx, keys, vault, site)?;
    let mut old_map: HashMap<CookieKey, StoredCookie> =
        old.into_iter().map(|c| (c.cookie.key(), c)).collect();
    let mut stored = Vec::with_capacity(bundle.cookies.len());
    let mut cookie_upserts = Vec::new();
    for c in &bundle.cookies {
        match old_map.remove(&c.key()) {
            Some(prev) if prev.cookie == *c => stored.push(prev),
            _ => {
                cookie_upserts.push(c.clone());
                stored.push(StoredCookie {
                    cookie: c.clone(),
                    updated_at: ts,
                    device: device.to_string(),
                });
            }
        }
    }
    let cookie_deletes: Vec<CookieDelete> = old_map
        .values()
        .map(|c| CookieDelete::from_cookie(&c.cookie))
        .collect();
    if stored.is_empty() {
        tx.execute(
            "DELETE FROM cookies WHERE vault_id = ?1 AND site_key = ?2",
            params![vault, site],
        )?;
    } else if !cookie_upserts.is_empty() || !cookie_deletes.is_empty() {
        let domains: HashSet<String> = stored.iter().map(|c| c.cookie.domain_bare()).collect();
        let http_only = stored.iter().filter(|c| c.cookie.http_only).count();
        let updated = stored.iter().map(|c| c.updated_at).max().unwrap_or(ts);
        tx.execute(
            "INSERT INTO cookies (vault_id, site_key, cookies_enc, cookie_count, domain_count, http_only_count, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(vault_id, site_key) DO UPDATE SET cookies_enc = excluded.cookies_enc,
                 cookie_count = excluded.cookie_count, domain_count = excluded.domain_count,
                 http_only_count = excluded.http_only_count, updated_at = excluded.updated_at",
            params![
                vault,
                site,
                keys.seal_json(&cookies_purpose(site), &stored)?,
                stored.len(),
                domains.len(),
                http_only,
                updated
            ],
        )?;
    }

    // Origins --------------------------------------------------------------------------------
    let mut dirty: BTreeMap<String, bool> = BTreeMap::new();
    let mut wanted: BTreeMap<String, OriginState> = bundle
        .origins
        .iter()
        .map(|o| (o.origin.clone(), o.clone()))
        .collect();
    for f in bundle.opfs_files() {
        wanted
            .entry(f.origin.clone())
            .or_insert_with(|| OriginState::empty(&f.origin));
    }
    let existing_origins: Vec<String> = {
        let mut stmt =
            tx.prepare("SELECT origin FROM origin_storage WHERE vault_id = ?1 AND site_key = ?2")?;
        stmt.query_map(params![vault, site], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    for origin in existing_origins {
        if !wanted.contains_key(&origin) {
            tx.execute(
                "DELETE FROM origin_storage WHERE vault_id = ?1 AND origin = ?2",
                params![vault, origin],
            )?;
            dirty.insert(origin, false);
        }
    }
    for (origin, o) in &wanted {
        let hash = origin_content_hash(o);
        let prev = load_origin_data(tx, keys, vault, origin)?;
        if prev.as_ref().is_some_and(|p| p.content_hash == hash) {
            continue;
        }
        let data = StoredOriginData {
            content_hash: hash,
            local_storage: o.local_storage.clone(),
            indexed_db: o.indexed_db.clone(),
            opfs: o.opfs.clone(),
        };
        let ls = o
            .local_storage
            .as_object()
            .map(serde_json::Map::len)
            .unwrap_or(0);
        let (dbs, recs) = count_idb(&o.indexed_db);
        tx.execute(
            "INSERT INTO origin_storage (vault_id, origin, site_key, device, data_enc, local_storage_count,
                 indexed_db_count, indexed_db_records, opfs_files, skipped_records, updated_at, hydrated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, ?10, NULL)
             ON CONFLICT(vault_id, origin) DO UPDATE SET device = excluded.device, data_enc = excluded.data_enc,
                 local_storage_count = excluded.local_storage_count, indexed_db_count = excluded.indexed_db_count,
                 indexed_db_records = excluded.indexed_db_records, skipped_records = excluded.skipped_records,
                 updated_at = excluded.updated_at, hydrated_at = NULL",
            params![
                vault,
                origin,
                site,
                device,
                keys.seal_json(&origin_purpose(origin), &data)?,
                ls,
                dbs,
                recs,
                o.skipped_records,
                ts
            ],
        )?;
        dirty.entry(origin.clone()).or_insert(false);
    }

    // OPFS -----------------------------------------------------------------------------------
    let existing_opfs: Vec<(String, String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT origin, path, root_hash FROM origin_opfs WHERE vault_id = ?1 AND site_key = ?2",
        )?;
        stmt.query_map(params![vault, site], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<rusqlite::Result<_>>()?
    };
    let wanted_opfs: HashMap<(String, String), &OpfsEntry> = bundle
        .opfs_manifests
        .iter()
        .map(|f| ((f.origin.clone(), f.path.clone()), f))
        .collect();
    let mut existing_roots: HashMap<(String, String), String> = HashMap::new();
    for (origin, path, root) in existing_opfs {
        if wanted_opfs.contains_key(&(origin.clone(), path.clone())) {
            existing_roots.insert((origin, path), root);
        } else {
            tx.execute(
                "DELETE FROM origin_opfs WHERE vault_id = ?1 AND origin = ?2 AND path = ?3",
                params![vault, origin, path],
            )?;
            dirty.insert(origin, true);
        }
    }
    for ((origin, path), f) in &wanted_opfs {
        if existing_roots.get(&(origin.clone(), path.clone())) == Some(&f.manifest.root_hash) {
            continue;
        }
        tx.execute(
            "INSERT INTO origin_opfs (vault_id, origin, path, site_key, device, size, last_modified, root_hash,
                 manifest_enc, updated_at, hydrated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL)
             ON CONFLICT(vault_id, origin, path) DO UPDATE SET device = excluded.device, size = excluded.size,
                 last_modified = excluded.last_modified, root_hash = excluded.root_hash,
                 manifest_enc = excluded.manifest_enc, updated_at = excluded.updated_at, hydrated_at = NULL",
            params![
                vault,
                origin,
                path,
                site,
                device,
                f.manifest.total_size as i64,
                f.last_modified,
                f.manifest.root_hash,
                keys.seal_json(&opfs_purpose(origin, path), &f.manifest)?,
                ts
            ],
        )?;
        dirty.insert(origin.clone(), true);
    }
    for (origin, has_opfs) in &dirty {
        if *has_opfs {
            tx.execute(
                "UPDATE origin_storage SET hydrated_at = NULL, updated_at = MAX(updated_at, ?3)
                 WHERE vault_id = ?1 AND origin = ?2",
                params![vault, origin, ts],
            )?;
        }
        tx.execute(
            "UPDATE origin_storage SET opfs_files =
                 (SELECT COUNT(*) FROM origin_opfs f WHERE f.vault_id = ?1 AND f.origin = ?2)
             WHERE vault_id = ?1 AND origin = ?2",
            params![vault, origin],
        )?;
    }

    Ok(Materialized {
        cookie_upserts,
        cookie_deletes,
    })
}

#[allow(clippy::too_many_arguments)]
fn apply_head(
    tx: &Transaction<'_>,
    keys: &VaultKeys,
    fx: &mut Effects,
    vault: &str,
    site: &str,
    v: &Version,
    bundle: &SiteBundle,
    device: &str,
    source: &Source,
) -> Result<()> {
    let ts = now_ms();
    tx.execute(
        "INSERT INTO site_bundles (vault_id, site_key, epoch, node_id, parent_epoch, parent_node_id, bundle_enc, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(vault_id, site_key) DO UPDATE SET epoch = excluded.epoch, node_id = excluded.node_id,
             parent_epoch = excluded.parent_epoch, parent_node_id = excluded.parent_node_id,
             bundle_enc = excluded.bundle_enc, updated_at = excluded.updated_at",
        params![
            vault,
            site,
            v.stamp.epoch,
            v.stamp.node_id,
            v.parent.epoch,
            v.parent.node_id,
            keys.seal_json(&bundle_purpose(site), bundle)?,
            ts
        ],
    )?;
    let m = materialize(tx, keys, vault, site, bundle, device, ts)?;
    fx.events.push(StoreEvent::BundleApplied {
        vault_id: vault.to_string(),
        site_key: site.to_string(),
        source: source.clone(),
        cookie_upserts: m.cookie_upserts,
        cookie_deletes: m.cookie_deletes,
    });
    Ok(())
}

/// Members of `set` hidden as duplicates: `m` is hidden when another member `n > m` has the
/// same parent and an identical bundle (two devices made the same change from the same base).
/// A view only, never a destructive drop, so it does not depend on arrival order.
struct HeadMeta {
    version: Version,
    enc_len: usize,
}

fn load_head_meta(tx: &Connection, vault: &str, site: &str) -> Result<Option<HeadMeta>> {
    let row: Option<(u64, String, u64, String, i64)> = tx
        .query_row(
            "SELECT epoch, node_id, parent_epoch, parent_node_id, LENGTH(bundle_enc) FROM site_bundles
             WHERE vault_id = ?1 AND site_key = ?2",
            params![vault, site],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    Ok(row.map(|(epoch, node_id, parent_epoch, parent_node_id, len)| HeadMeta {
        version: Version {
            stamp: Stamp { epoch, node_id },
            parent: Stamp {
                epoch: parent_epoch,
                node_id: parent_node_id,
            },
        },
        enc_len: usize::try_from(len.max(0)).unwrap_or(0),
    }))
}

fn bundle_enc_len_and_digest(bundle: &SiteBundle) -> Result<(usize, [u8; 32])> {
    let json = serde_json::to_vec(bundle)?;
    let digest = *blake3::hash(&json).as_bytes();
    Ok((json.len() + VaultKeys::SEAL_OVERHEAD, digest))
}

/// Lightweight metadata for an open `site_conflicts` row without decrypting `bundle_enc`.
struct OpenRowMeta {
    id: String,
    version: Version,
    enc_len: usize,
}

fn open_row_meta(tx: &Connection, vault: &str, site: &str) -> Result<Vec<OpenRowMeta>> {
    let mut stmt = tx.prepare_cached(
        "SELECT conflict_id, epoch, node_id, parent_epoch, parent_node_id, LENGTH(bundle_enc)
         FROM site_conflicts
         WHERE vault_id = ?1 AND site_key = ?2 AND resolved_at IS NULL AND bundle_enc IS NOT NULL",
    )?;
    let rows = stmt
        .query_map(params![vault, site], |r| {
            let len: i64 = r.get(5)?;
            Ok(OpenRowMeta {
                id: r.get(0)?,
                version: Version {
                    stamp: Stamp {
                        epoch: r.get(1)?,
                        node_id: r.get(2)?,
                    },
                    parent: Stamp {
                        epoch: r.get(3)?,
                        node_id: r.get(4)?,
                    },
                },
                enc_len: usize::try_from(len.max(0)).unwrap_or(0),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The site's open conflicts.
pub(crate) fn open_conflicts(tx: &Connection, vault: &str, site: &str) -> Result<HashSet<String>> {
    Ok(open_row_meta(tx, vault, site)?.into_iter().map(|row| row.id).collect())
}

fn load_conflict_bundle(tx: &Connection, keys: &VaultKeys, id: &str) -> Result<SiteBundle> {
    let sealed: Vec<u8> = tx.query_row(
        "SELECT bundle_enc FROM site_conflicts WHERE conflict_id = ?1 AND bundle_enc IS NOT NULL",
        params![id],
        |r| r.get(0),
    )?;
    keys.open_json(&conflict_purpose(id), &sealed)
}

/// Puts databases of versions that this device lost to another one back on top, if the winner did
/// not change them. Only the device that wrote them does, so it happens once.
///
/// `before` are the conflicts from before the change that this follows. A site's first database is
/// only put back from a new one: later, a version without it can be somebody's choice.
pub(crate) fn carry_databases(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    site: &str,
    before: &HashSet<String>,
) -> Result<()> {
    let keys = ctx.keys(vault)?;
    for row in open_row_meta(tx, vault, site)? {
        if row.version.stamp.node_id != ctx.node_id {
            continue;
        }
        let Some(head) = load_head(tx, &keys, vault, site)? else {
            return Ok(());
        };
        let lost = load_conflict_bundle(tx, &keys, &row.id)?;
        if let Some((merged, nothing_else)) =
            crate::site_databases::newer_databases(
                site,
                &head.bundle,
                &lost,
                !before.contains(&row.id),
            )
        {
            let settled = nothing_else.then_some(row.version.stamp);
            commit_bundle_with(
                tx, ctx, fx, vault, site, None, merged, &ctx.node_id, Source::Local, false, settled,
            )?;
        }
    }
    Ok(())
}

/// Saves what `change` makes of the current version as if another device had made it, so the usual
/// rule picks one of the two and keeps the other as a conflict.
pub(crate) fn commit_beside(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    site: &str,
    device: &str,
    change: impl FnOnce(&SiteBundle) -> SiteBundle,
) -> Result<()> {
    let Some(head) = load_head(tx, &*ctx.keys(vault)?, vault, site)? else {
        return Ok(());
    };
    let bundle = change(&head.bundle);
    commit_bundle(
        tx, ctx, fx, vault, site, Some(Stamp::root()), bundle, device, Source::Local,
    )?;
    Ok(())
}

/// Hands `visit` the native IndexedDB manifests of `site`'s saved version and conflicts.
pub(crate) fn site_bundle_blobs(
    tx: &Connection,
    ctx: &Ctx,
    vault: &str,
    site: &str,
    mut visit: impl FnMut(&Value),
) -> Result<()> {
    let keys = ctx.keys(vault)?;
    let mut bundles: Vec<SiteBundle> = load_head(tx, &keys, vault, site)?
        .map(|h| h.bundle)
        .into_iter()
        .collect();
    let conflicts: Vec<String> = tx
        .prepare(
            "SELECT conflict_id FROM site_conflicts
             WHERE vault_id = ?1 AND site_key = ?2 AND bundle_enc IS NOT NULL",
        )?
        .query_map(params![vault, site], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for id in conflicts {
        bundles.push(load_conflict_bundle(tx, &keys, &id)?);
    }
    for origin in bundles.iter().flat_map(|b| &b.origins) {
        if let Some(manifest) = &origin.native_indexed_db {
            visit(manifest);
        }
    }
    Ok(())
}

fn conflict_digest(
    db: &Connection,
    ctx: &Ctx,
    keys: &VaultKeys,
    row: &OpenRowMeta,
) -> Result<[u8; 32]> {
    if let Some(d) = ctx.cached_conflict_digest(&row.id, row.version.stamp.epoch, &row.version.stamp.node_id) {
        return Ok(d);
    }
    let bundle = load_conflict_bundle(db, keys, &row.id)?;
    let (_, digest) = bundle_enc_len_and_digest(&bundle)?;
    ctx.cache_conflict_digest(&row.id, row.version.stamp.epoch, &row.version.stamp.node_id, digest);
    Ok(digest)
}

enum DigestMember<'a> {
    Head(&'a Head),
    HeadLazy(&'a HeadMeta, &'a str, &'a str),
    Row(&'a OpenRowMeta),
    Incoming(&'a Version, &'a SiteBundle, usize),
}

impl<'a> DigestMember<'a> {
    fn version(&self) -> &Version {
        match self {
            Self::Head(h) => &h.version,
            Self::HeadLazy(h, _, _) => &h.version,
            Self::Row(r) => &r.version,
            Self::Incoming(v, _, _) => v,
        }
    }

    fn enc_len(&self) -> usize {
        match self {
            Self::Head(h) => serde_json::to_vec(&h.bundle)
                .map(|j| j.len() + VaultKeys::SEAL_OVERHEAD)
                .unwrap_or(0),
            Self::HeadLazy(h, _, _) => h.enc_len,
            Self::Row(r) => r.enc_len,
            Self::Incoming(_, _, len) => *len,
        }
    }

    fn digest(&self, db: &Connection, ctx: &Ctx, keys: &VaultKeys) -> Result<[u8; 32]> {
        match self {
            Self::Head(h) => Ok(bundle_enc_len_and_digest(&h.bundle)?.1),
            Self::HeadLazy(_, vault, site) => {
                let h = load_head(db, keys, vault, site)?
                    .ok_or_else(|| anyhow!("Missing site head for {site}"))?;
                Ok(bundle_enc_len_and_digest(&h.bundle)?.1)
            }
            Self::Row(r) => conflict_digest(db, ctx, keys, r),
            Self::Incoming(_, b, _) => Ok(bundle_enc_len_and_digest(b)?.1),
        }
    }
}

/// O(N) duplicate hiding: only members sharing `(parent, enc_len)` ever compute/load digests.
fn hidden_duplicates_lazy(
    db: &Connection,
    ctx: &Ctx,
    keys: &VaultKeys,
    members: &[DigestMember<'_>],
    only_check_parents: Option<&HashSet<Stamp>>,
) -> Result<HashSet<Stamp>> {
    let mut by_parent_len: HashMap<(Stamp, usize), Vec<usize>> = HashMap::new();
    for (idx, m) in members.iter().enumerate() {
        let parent = &m.version().parent;
        if let Some(filter) = only_check_parents
            && !filter.contains(parent)
        {
            continue;
        }
        by_parent_len
            .entry((parent.clone(), m.enc_len()))
            .or_default()
            .push(idx);
    }
    let mut hidden = HashSet::new();
    for ((_parent, _len), group) in by_parent_len {
        if group.len() < 2 {
            continue;
        }
        let mut by_digest: HashMap<[u8; 32], Vec<&Stamp>> = HashMap::new();
        for idx in group {
            let m = &members[idx];
            let digest = m.digest(db, ctx, keys)?;
            by_digest.entry(digest).or_default().push(&m.version().stamp);
        }
        for stamps in by_digest.values() {
            if stamps.len() < 2 {
                continue;
            }
            let max_stamp = stamps.iter().max().copied().unwrap();
            for &s in stamps {
                if s < max_stamp {
                    hidden.insert(s.clone());
                }
            }
        }
    }
    Ok(hidden)
}

#[allow(clippy::too_many_arguments)]
fn insert_conflict(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    keys: &VaultKeys,
    vault: &str,
    site: &str,
    id: &str,
    v: &Version,
    bundle: &SiteBundle,
    winner: &Stamp,
) -> Result<()> {
    let (_, digest) = bundle_enc_len_and_digest(bundle)?;
    tx.execute(
        "INSERT INTO site_conflicts (conflict_id, vault_id, site_key, epoch, node_id, parent_epoch, parent_node_id,
             bundle_enc, winner_epoch, winner_node_id, created_at, resolved_at, resolution)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, NULL)
         ON CONFLICT(conflict_id) DO UPDATE SET epoch = excluded.epoch, node_id = excluded.node_id,
             parent_epoch = excluded.parent_epoch, parent_node_id = excluded.parent_node_id,
             bundle_enc = excluded.bundle_enc, winner_epoch = excluded.winner_epoch,
             winner_node_id = excluded.winner_node_id, resolved_at = NULL, resolution = NULL",
        params![
            id,
            vault,
            site,
            v.stamp.epoch,
            v.stamp.node_id,
            v.parent.epoch,
            v.parent.node_id,
            keys.seal_json(&conflict_purpose(id), bundle)?,
            winner.epoch,
            winner.node_id,
            now_ms()
        ],
    )?;
    ctx.cache_conflict_digest(id, v.stamp.epoch, &v.stamp.node_id, digest);
    Ok(())
}

/// A version being integrated by [`reconcile_site`].
pub(crate) struct Incoming<'a> {
    pub version: &'a Version,
    pub bundle: &'a SiteBundle,
    pub device: &'a str,
    pub source: &'a Source,
}

#[derive(Debug, Default)]
pub(crate) struct ReconcileOutcome {
    /// Whether the incoming version is now the head.
    pub applied: bool,
    /// The visible conflict this integration produced (the stashed loser), if any.
    pub conflict_id: Option<String>,
}

#[derive(Clone, PartialEq)]
enum Member {
    Head,
    Row(usize),
    Incoming,
}

/// Recomputes a site's state as a pure function of the versions held with bundles (head, open
/// conflicts and `incoming`), the lineage and resolve edges, and resolved conflicts:
///
/// * members covered (a strict ancestor of another member or of a resolved conflict) are
///   dropped; covered open rows become `superseded` and release their blocks;
/// * the head is the maximum surviving stamp;
/// * every other survivor is kept as an open conflict, including a displaced head and versions
///   whose lineage is still unknown;
/// * identical same-parent duplicates are only hidden in the view.
///
/// It runs for every full op, local commit, stub and lineage batch, so a late parent retires
/// stale candidates immediately and every delivery order converges.
pub(crate) fn reconcile_site(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    site: &str,
    incoming: Option<Incoming<'_>>,
) -> Result<ReconcileOutcome> {
    let keys = ctx.keys(vault)?;
    let head = load_head_meta(tx, vault, site)?;
    let rows = open_row_meta(tx, vault, site)?;
    if let Some(inc) = &incoming {
        let stamp = &inc.version.stamp;
        if head.as_ref().is_some_and(|h| &h.version.stamp == stamp) {
            return Ok(ReconcileOutcome {
                applied: true,
                conflict_id: None,
            });
        }
        if let Some(row) = rows.iter().find(|r| &r.version.stamp == stamp) {
            return Ok(ReconcileOutcome {
                applied: false,
                conflict_id: Some(row.id.clone()),
            });
        }
    }
    if head.is_none() && rows.is_empty() && incoming.is_none() {
        return Ok(ReconcileOutcome::default());
    }

    let mut members: Vec<(Member, &Version)> = Vec::new();
    if let Some(h) = &head {
        members.push((Member::Head, &h.version));
    }
    for (i, r) in rows.iter().enumerate() {
        members.push((Member::Row(i), &r.version));
    }
    if let Some(inc) = &incoming {
        members.push((Member::Incoming, inc.version));
    }
    let stamps: Vec<Stamp> = members.iter().map(|(_, v)| v.stamp.clone()).collect();
    let floor = stamps.iter().map(|s| s.epoch).min().unwrap_or(0);
    let mut covers = stamps.clone();
    covers.extend(resolved_stamps(tx, vault, site, floor)?);
    let covered = covered_members(tx, vault, site, &stamps, &covers)?;

    // A covered incoming version is not kept, but its edges may still retire candidates below.
    let survivors: Vec<&(Member, &Version)> = members
        .iter()
        .filter(|(_, v)| !covered.contains(&v.stamp))
        .collect();
    let Some(&winner) = survivors.iter().max_by(|a, b| a.1.stamp.cmp(&b.1.stamp)) else {
        return Ok(ReconcileOutcome::default());
    };
    let winner_stamp = winner.1.stamp.clone();
    let incoming_survives = survivors.iter().any(|m| m.0 == Member::Incoming);
    let incoming_is_head = winner.0 == Member::Incoming;

    // Rows the incoming version extends: the first keeps its id for the incoming version (an
    // offline branch edited again stays one conflict); the rest are superseded.
    let incoming_ancestors = match &incoming {
        Some(inc) if incoming_survives && !incoming_is_head => {
            ancestors_above(tx, vault, site, &inc.version.stamp, floor)?
        }
        _ => HashSet::new(),
    };
    let ts = now_ms();
    let mut reuse_id: Option<String> = None;
    for r in &rows {
        if !covered.contains(&r.version.stamp) {
            continue;
        }
        if reuse_id.is_none() && incoming_ancestors.contains(&r.version.stamp) {
            reuse_id = Some(r.id.clone());
            continue;
        }
        tx.execute(
            "UPDATE site_conflicts SET resolved_at = ?2, resolution = 'superseded', bundle_enc = NULL
             WHERE conflict_id = ?1 AND resolved_at IS NULL",
            params![r.id, ts],
        )?;
    }

    // Head change, keeping a displaced head that is not covered as a conflict.
    let mut fresh: Vec<(String, Stamp, Stamp)> = Vec::new();
    let old_head = head.as_ref().map(|h| h.version.stamp.clone());
    let mut loaded_old_head: Option<Head> = None;
    let mut winner_loaded_row_bundle: Option<SiteBundle> = None;
    if old_head.as_ref() != Some(&winner_stamp) {
        if let Some(h) = &head
            && !covered.contains(&h.version.stamp)
        {
            loaded_old_head = load_head(tx, &keys, vault, site)?;
        }
        let (device, source) = match &incoming {
            Some(inc) if incoming_is_head => (inc.device.to_string(), inc.source.clone()),
            _ => (winner_stamp.node_id.clone(), Source::Local),
        };
        match winner.0 {
            Member::Incoming => {
                let inc = incoming.as_ref().unwrap();
                apply_head(
                    tx, &keys, fx, vault, site, winner.1, inc.bundle, &device, &source,
                )?;
            }
            Member::Row(i) => {
                let b = load_conflict_bundle(tx, &keys, &rows[i].id)?;
                apply_head(tx, &keys, fx, vault, site, winner.1, &b, &device, &source)?;
                winner_loaded_row_bundle = Some(b);
                tx.execute(
                    "DELETE FROM site_conflicts WHERE conflict_id = ?1",
                    params![rows[i].id],
                )?;
            }
            Member::Head => {}
        }
        if let Some(h) = &loaded_old_head {
            let id = Uuid::new_v4().to_string();
            insert_conflict(
                tx,
                ctx,
                &keys,
                vault,
                site,
                &id,
                &h.version,
                &h.bundle,
                &winner_stamp,
            )?;
            fresh.push((id, h.version.stamp.clone(), h.version.parent.clone()));
        }
    }
    if let Some(inc) = &incoming
        && incoming_survives
        && !incoming_is_head
    {
        let id = reuse_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        insert_conflict(
            tx,
            ctx,
            &keys,
            vault,
            site,
            &id,
            inc.version,
            inc.bundle,
            &winner_stamp,
        )?;
        fresh.push((id, inc.version.stamp.clone(), inc.version.parent.clone()));
    }
    tx.execute(
        "UPDATE site_conflicts SET winner_epoch = ?3, winner_node_id = ?4
         WHERE vault_id = ?1 AND site_key = ?2 AND resolved_at IS NULL
           AND (winner_epoch != ?3 OR winner_node_id != ?4)",
        params![vault, site, winner_stamp.epoch, winner_stamp.node_id],
    )?;

    let mut conflict_id = None;
    if !fresh.is_empty() {
        let check_parents: HashSet<Stamp> = fresh.iter().map(|(_, _, p)| p.clone()).collect();
        let inc_enc_len = match &incoming {
            Some(inc) if incoming_survives => bundle_enc_len_and_digest(inc.bundle)?.0,
            _ => 0,
        };
        let winner_row_enc_len = match &winner_loaded_row_bundle {
            Some(b) => bundle_enc_len_and_digest(b)?.0,
            None => 0,
        };
        let mut digest_members: Vec<DigestMember<'_>> = Vec::with_capacity(survivors.len());
        for m in &survivors {
            match m.0 {
                Member::Head => {
                    if let Some(h) = &loaded_old_head {
                        digest_members.push(DigestMember::Head(h));
                    } else if let Some(hm) = &head {
                        digest_members.push(DigestMember::HeadLazy(hm, vault, site));
                    }
                }
                Member::Row(i) => {
                    if winner.0 == Member::Row(i)
                        && let Some(b) = &winner_loaded_row_bundle
                    {
                        digest_members.push(DigestMember::Incoming(m.1, b, winner_row_enc_len));
                    } else {
                        digest_members.push(DigestMember::Row(&rows[i]));
                    }
                }
                Member::Incoming => {
                    let inc = incoming.as_ref().unwrap();
                    digest_members.push(DigestMember::Incoming(inc.version, inc.bundle, inc_enc_len));
                }
            }
        }
        let hidden = hidden_duplicates_lazy(
            tx,
            ctx,
            &keys,
            &digest_members,
            Some(&check_parents),
        )?;
        for (id, stamp, _) in fresh {
            if hidden.contains(&stamp) {
                continue;
            }
            fx.events.push(StoreEvent::ConflictDetected {
                conflict_id: id.clone(),
                vault_id: vault.to_string(),
                site_key: site.to_string(),
                winner_epoch: winner_stamp.epoch,
                winner_node_id: winner_stamp.node_id.clone(),
                loser_epoch: stamp.epoch,
                loser_node_id: stamp.node_id.clone(),
            });
            conflict_id = Some(id);
        }
    }
    Ok(ReconcileOutcome {
        applied: incoming_is_head,
        conflict_id: if incoming.is_some() {
            conflict_id
        } else {
            None
        },
    })
}

/// Open conflicts hidden as duplicates of a member with the same parent and bundle.
fn hidden_conflict_ids(
    db: &Connection,
    ctx: &Ctx,
    keys: &VaultKeys,
    vault: &str,
    site: &str,
) -> Result<HashSet<String>> {
    let rows = open_row_meta(db, vault, site)?;
    if rows.is_empty() {
        return Ok(HashSet::new());
    }
    let head = load_head_meta(db, vault, site)?;
    let mut members: Vec<DigestMember<'_>> = rows.iter().map(DigestMember::Row).collect();
    if let Some(h) = &head {
        members.push(DigestMember::HeadLazy(h, vault, site));
    }
    let hidden = hidden_duplicates_lazy(db, ctx, keys, &members, None)?;
    Ok(rows
        .into_iter()
        .filter(|r| hidden.contains(&r.version.stamp))
        .map(|r| r.id)
        .collect())
}

/// Number of visible open conflicts in a vault.
pub(crate) fn visible_open_conflicts(db: &Connection, ctx: &Ctx, vault: &str) -> Result<usize> {
    let keys = ctx.keys(vault)?;
    let sites: Vec<(String, i64)> = {
        let mut stmt = db.prepare(
            "SELECT site_key, COUNT(*) FROM site_conflicts WHERE vault_id = ?1 AND resolved_at IS NULL GROUP BY site_key",
        )?;
        stmt.query_map(params![vault], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?
    };
    let mut n = 0;
    for (site, count) in sites {
        n += count as usize - hidden_conflict_ids(db, ctx, &keys, vault, &site)?.len();
    }
    Ok(n)
}

/// Versions a local commit on `base` resolves: open conflicts hidden as duplicates of `base`.
fn duplicates_of_base(
    tx: &Connection,
    ctx: &Ctx,
    keys: &VaultKeys,
    vault: &str,
    site: &str,
    base: &Stamp,
    head: Option<&Head>,
) -> Result<Vec<Stamp>> {
    let rows = open_row_meta(tx, vault, site)?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let (base_version, base_enc_len, base_digest_known) = match head {
        Some(h) if &h.version.stamp == base => {
            let (len, d) = bundle_enc_len_and_digest(&h.bundle)?;
            (&h.version, len, Some(d))
        }
        _ => match rows.iter().find(|r| &r.version.stamp == base) {
            Some(r) => (&r.version, r.enc_len, None),
            None => return Ok(Vec::new()),
        },
    };
    let candidates: Vec<&OpenRowMeta> = rows
        .iter()
        .filter(|r| {
            r.version.stamp < base_version.stamp
                && r.version.parent == base_version.parent
                && r.enc_len == base_enc_len
        })
        .collect();
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let base_digest = match base_digest_known {
        Some(d) => d,
        None => {
            let base_row = rows.iter().find(|r| &r.version.stamp == base).unwrap();
            conflict_digest(tx, ctx, keys, base_row)?
        }
    };
    let mut out = Vec::new();
    for r in candidates {
        if conflict_digest(tx, ctx, keys, r)? == base_digest {
            out.push(r.version.stamp.clone());
        }
    }
    Ok(out)
}

/// Authors a new version of `site` on this node. `base` is the version the writer built on;
/// `None` means "the current head" (headless sync-back, local actions). Unchanged content against
/// the head is a no-op unless `force` is set. `restored` is a conflict version this commit
/// deliberately resolves (restore), recorded in the op so every peer retires it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn commit_bundle_with(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    site: &str,
    base: Option<Stamp>,
    bundle: SiteBundle,
    device: &str,
    source: Source,
    force: bool,
    restored: Option<Stamp>,
) -> Result<BundleOutcome> {
    if crate::local_sites::stays_here(ctx, OP_SITE_BUNDLE, site) {
        // Nothing is kept or sent. The browser still gets an answer, so an older one that does
        // not know the site stays here never waits for it.
        let base = base.map_or(0, |b| b.epoch);
        return Ok(BundleOutcome {
            vault_id: vault.to_string(),
            site_key: site.to_string(),
            epoch: base.max(crate::local_sites::seen_epoch(tx, vault, site)?) + 1,
            node_id: ctx.node_id.clone(),
            applied: true,
            conflict_id: None,
        });
    }
    let keys = ctx.keys(vault)?;
    let bundle = bundle.normalized(site)?;
    let head = load_head(tx, &keys, vault, site)?;
    let base = base.unwrap_or_else(|| {
        head.as_ref()
            .map(|h| h.version.stamp.clone())
            .unwrap_or_else(Stamp::root)
    });
    if let Some(h) = &head
        && h.bundle == bundle
        && !force
    {
        return Ok(BundleOutcome {
            vault_id: vault.to_string(),
            site_key: site.to_string(),
            epoch: h.version.stamp.epoch,
            node_id: h.version.stamp.node_id.clone(),
            applied: true,
            conflict_id: None,
        });
    }
    let max_own: u64 = tx.query_row(
        "SELECT COALESCE(MAX(epoch), 0) FROM site_bundle_lineage WHERE vault_id = ?1 AND site_key = ?2 AND node_id = ?3",
        params![vault, site, ctx.node_id],
        |r| r.get(0),
    )?;
    let mut resolves = duplicates_of_base(tx, ctx, &keys, vault, site, &base, head.as_ref())?;
    resolves.extend(restored.filter(|r| !r.is_root() && *r != base));
    resolves.sort();
    resolves.dedup();
    let max_resolved = resolves.iter().map(|r| r.epoch).max().unwrap_or(0);
    // No version is held, yet some are known: the site stayed on this device until now. Other
    // devices moved on meanwhile, so go above them, or this sign-in would lose to one it has
    // never seen. A first version still in transfer is not that case and decides as usual.
    let max_seen = if head.is_none() && job_stamps(tx, vault, site)?.is_empty() {
        crate::local_sites::seen_epoch(tx, vault, site)?
    } else {
        0
    };
    let version = Version {
        stamp: Stamp {
            epoch: base.epoch.max(max_own).max(max_resolved).max(max_seen) + 1,
            node_id: ctx.node_id.clone(),
        },
        parent: base,
    };
    let mut payload = json!({
        "siteKey": site,
        "epoch": version.stamp.epoch,
        "nodeId": version.stamp.node_id,
        "parentEpoch": version.parent.epoch,
        "parentNodeId": version.parent.node_id,
        "device": device,
        "bundle": bundle,
    });
    if !resolves.is_empty() {
        payload["resolves"] = serde_json::to_value(&resolves)?;
    }
    let hlc = ctx.hlc.next();
    let op = append_op_with(
        tx,
        ctx,
        fx,
        vault,
        OP_SITE_BUNDLE,
        site,
        payload,
        false,
        hlc,
        false,
    )?;
    record_version(tx, vault, site, &version, &resolves)?;
    let outcome = reconcile_site(
        tx,
        ctx,
        fx,
        vault,
        site,
        Some(Incoming {
            version: &version,
            bundle: &bundle,
            device,
            source: &source,
        }),
    )?;
    // Older own versions are compacted only once this version (or another candidate) covers them.
    compact_superseded_by(tx, ctx, &op)?;
    Ok(BundleOutcome {
        vault_id: vault.to_string(),
        site_key: site.to_string(),
        epoch: version.stamp.epoch,
        node_id: version.stamp.node_id,
        applied: outcome.applied,
        conflict_id: outcome.conflict_id,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn commit_bundle(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    site: &str,
    base: Option<Stamp>,
    bundle: SiteBundle,
    device: &str,
    source: Source,
) -> Result<BundleOutcome> {
    commit_bundle_with(
        tx, ctx, fx, vault, site, base, bundle, device, source, false, None,
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleOpPayload {
    site_key: String,
    epoch: u64,
    node_id: String,
    parent_epoch: u64,
    #[serde(default)]
    parent_node_id: String,
    #[serde(default)]
    device: Option<String>,
    bundle: SiteBundle,
    #[serde(default)]
    resolves: Vec<Stamp>,
}

/// Version stamps of a `site_bundle` op, kept by its `compacted` stub once a newer version from
/// the same node supersedes it, so peers catching up still learn the lineage.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BundleLineage {
    pub site_key: String,
    pub epoch: u64,
    pub node_id: String,
    pub parent_epoch: u64,
    #[serde(default)]
    pub parent_node_id: String,
    /// Versions this version deliberately resolves (restored or deduplicated conflicts).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resolves: Vec<Stamp>,
}

impl BundleLineage {
    fn version(&self) -> Version {
        Version {
            stamp: Stamp {
                epoch: self.epoch,
                node_id: self.node_id.clone(),
            },
            parent: Stamp {
                epoch: self.parent_epoch,
                node_id: self.parent_node_id.clone(),
            },
        }
    }
}

/// The lineage of a `site_bundle` op, without parsing its bundle.
pub fn bundle_op_lineage(op: &SyncOp) -> Result<BundleLineage> {
    let p = &op.payload;
    let field = |name: &str| p.get(name).cloned().unwrap_or(Value::Null);
    serde_json::from_value(json!({
        "siteKey": field("siteKey"),
        "epoch": field("epoch"),
        "nodeId": field("nodeId"),
        "parentEpoch": field("parentEpoch"),
        "parentNodeId": p.get("parentNodeId").cloned().unwrap_or_else(|| json!("")),
        "resolves": p.get("resolves").cloned().unwrap_or_else(|| json!([])),
    }))
    .map_err(|e| anyhow!("Invalid site_bundle payload: {e}"))
}

/// Validates the causal stamp invariant of a replicated version: authored by its origin, with an
/// epoch above its parent's and above every version it resolves. Stamp order then extends causal
/// order, so the maximum candidate is never covered.
fn validate_lineage(lineage: &BundleLineage, origin_node: &str) -> Result<(String, Version)> {
    let site = validate_site_key(&lineage.site_key)?;
    ensure!(
        lineage.epoch > 0 && lineage.node_id == origin_node,
        bad_request("site_bundle stamp must be authored by its origin node")
    );
    validate_causal(&lineage.version(), &lineage.resolves)?;
    Ok((site, lineage.version()))
}

fn validate_causal(v: &Version, resolves: &[Stamp]) -> Result<()> {
    ensure!(
        v.parent.is_root() || v.stamp.epoch > v.parent.epoch,
        bad_request("site_bundle epoch must exceed its parent's")
    );
    ensure!(
        resolves.iter().all(|r| v.stamp.epoch > r.epoch),
        bad_request("site_bundle epoch must exceed every version it resolves")
    );
    Ok(())
}

/// `(site, version, resolves)` of a `site_bundle` op, validated.
pub(crate) fn validated_bundle_version(op: &SyncOp) -> Result<(String, Version, Vec<Stamp>)> {
    let lineage = bundle_op_lineage(op)?;
    let (site, version) = validate_lineage(&lineage, &op.origin_node)?;
    Ok((site, version, lineage.resolves))
}

/// Rejects a `site_bundle` op whose bundle would not apply, before a transfer is planned for it.
pub(crate) fn validate_bundle_payload(op: &SyncOp, site: &str) -> Result<()> {
    let p: BundleOpPayload = serde_json::from_value(op.payload.clone())
        .map_err(|e| anyhow!("Invalid site_bundle payload: {e}"))?;
    p.bundle.normalized(site)?;
    Ok(())
}

/// Applies a replicated `compacted` stub: a superseded bundle version only contributes its
/// lineage (which may retire stale candidates); every other stub is a pure cursor advance.
pub(crate) fn apply_compacted_op(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    op: &SyncOp,
) -> Result<()> {
    let stub: CompactedStub = serde_json::from_value(op.payload.clone())
        .map_err(|e| anyhow!("Invalid compacted payload: {e}"))?;
    let Some(lineage) = stub.lineage.filter(|_| stub.of == OP_SITE_BUNDLE) else {
        return Ok(());
    };
    let (site, version) = validate_lineage(&lineage, &op.origin_node)?;
    record_version(tx, &op.vault_id, &site, &version, &lineage.resolves)?;
    reconcile_site(tx, ctx, fx, &op.vault_id, &site, None)?;
    Ok(())
}

/// Records lineage learned out of band (`Lineage` replies) and re-evaluates the site. Returns
/// how many entries were new: an unknown stamp, or resolve edges not yet recorded for a known
/// one. Resolve edges cover versions just as a parent does, so either kind can retire a
/// candidate.
pub(crate) fn apply_lineage(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    site: &str,
    entries: &[BundleLineage],
) -> Result<usize> {
    let site = validate_site_key(site)?;
    let mut added = 0;
    for l in entries {
        ensure!(
            validate_site_key(&l.site_key)? == site && l.epoch > 0,
            bad_request("Lineage entry for another site")
        );
        let v = l.version();
        validate_causal(&v, &l.resolves)?;
        let known = lineage_parent(tx, vault, &site, &v.stamp)?.is_some();
        record_lineage(tx, vault, &site, &v)?;
        let edges = record_resolves(tx, vault, &site, &v.stamp, &l.resolves)?;
        if !known || edges > 0 {
            added += 1;
        }
    }
    if added > 0 {
        reconcile_site(tx, ctx, fx, vault, &site, None)?;
    }
    Ok(added)
}

/// `(hash, plaintext size)` of every unique block a `site_bundle` op references.
pub fn bundle_op_block_sizes(op: &SyncOp) -> Result<Vec<(String, u64)>> {
    let files = op
        .payload
        .pointer("/bundle/opfsManifests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for f in files {
        let manifest: FileManifest =
            serde_json::from_value(f.get("manifest").cloned().unwrap_or(Value::Null))
                .map_err(|e| anyhow!("Invalid OPFS manifest in site_bundle op: {e}"))?;
        for (i, h) in manifest.blocks.into_iter().enumerate() {
            let size = manifest
                .total_size
                .saturating_sub(i as u64 * BLOCK_SIZE as u64)
                .min(BLOCK_SIZE as u64);
            if seen.insert(h.clone()) {
                out.push((h, size));
            }
        }
    }
    Ok(out)
}

/// Block hashes a replicated `site_bundle` op needs locally before it can be applied.
pub fn bundle_op_blocks(op: &SyncOp) -> Result<Vec<String>> {
    let files = op
        .payload
        .pointer("/bundle/opfsManifests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for f in files {
        let manifest: FileManifest =
            serde_json::from_value(f.get("manifest").cloned().unwrap_or(Value::Null))
                .map_err(|e| anyhow!("Invalid OPFS manifest in site_bundle op: {e}"))?;
        out.extend(manifest.blocks);
    }
    Ok(out)
}

pub(crate) fn apply_bundle_op(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    op: &SyncOp,
    source: Source,
) -> Result<()> {
    let p: BundleOpPayload = serde_json::from_value(op.payload.clone())
        .map_err(|e| anyhow!("Invalid site_bundle payload: {e}"))?;
    let lineage = BundleLineage {
        site_key: p.site_key,
        epoch: p.epoch,
        node_id: p.node_id,
        parent_epoch: p.parent_epoch,
        parent_node_id: p.parent_node_id,
        resolves: p.resolves,
    };
    let (site, version) = validate_lineage(&lineage, &op.origin_node)?;
    let bundle = p.bundle.normalized(&site)?;
    let device = p.device.unwrap_or_else(|| op.origin_node.clone());
    record_version(tx, &op.vault_id, &site, &version, &lineage.resolves)?;
    reconcile_site(
        tx,
        ctx,
        fx,
        &op.vault_id,
        &site,
        Some(Incoming {
            version: &version,
            bundle: &bundle,
            device: &device,
            source: &source,
        }),
    )?;
    Ok(())
}

/// Re-authors every head last written by `node` as a new local version with identical content,
/// so state survives scrubbing that node's ops.
pub(crate) fn reauthor_bundles_from(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    node: &str,
) -> Result<()> {
    let keys = ctx.keys(vault)?;
    let sites: Vec<String> = {
        let mut stmt =
            tx.prepare("SELECT site_key FROM site_bundles WHERE vault_id = ?1 AND node_id = ?2")?;
        stmt.query_map(params![vault, node], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    for site in sites {
        let Some(head) = load_head(tx, &keys, vault, &site)? else {
            continue;
        };
        let device = ctx.node_id.clone();
        commit_bundle_with(
            tx,
            ctx,
            fx,
            vault,
            &site,
            None,
            head.bundle,
            &device,
            Source::Local,
            true,
            None,
        )?;
    }
    Ok(())
}

/// Every block of the vault still needed locally or by peers catching up on the op log: current
/// OPFS state, staged manifests, pending uploads, open conflicts, uncompacted bundle ops, active
/// `transfer_jobs` and in-memory pins. Call it in the same database lock hold as
/// [`crate::blocks::BlockStore::begin_sweep`].
pub(crate) fn referenced_blocks(
    db: &Connection,
    ctx: &Ctx,
    vault: &str,
) -> Result<HashSet<String>> {
    let keys = ctx.keys(vault)?;
    let mut keep = HashSet::new();
    let cutoff = now_ms() - 24 * 3_600_000;
    db.execute(
        "DELETE FROM opfs_manifests WHERE vault_id = ?1 AND created_at < ?2",
        params![vault, cutoff],
    )?;
    let mut stmt =
        db.prepare("SELECT origin, path, manifest_enc FROM origin_opfs WHERE vault_id = ?1")?;
    for row in stmt.query_map(params![vault], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Vec<u8>>(2)?,
        ))
    })? {
        let (origin, path, sealed) = row?;
        let m: FileManifest = keys.open_json(&opfs_purpose(&origin, &path), &sealed)?;
        keep.extend(m.blocks);
    }
    let mut stmt =
        db.prepare("SELECT root_hash, manifest_enc FROM opfs_manifests WHERE vault_id = ?1")?;
    for row in stmt.query_map(params![vault], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
    })? {
        let (root, sealed) = row?;
        let m: FileManifest = keys.open_json(&manifest_purpose(&root), &sealed)?;
        keep.extend(m.blocks);
    }
    let mut stmt =
        db.prepare("SELECT origin, path, state_enc FROM opfs_uploads WHERE vault_id = ?1")?;
    for row in stmt.query_map(params![vault], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Vec<u8>>(2)?,
        ))
    })? {
        let (origin, path, sealed) = row?;
        let s: UploadState = keys.open_json(&upload_purpose(&origin, &path), &sealed)?;
        keep.extend(s.blocks);
    }
    let mut stmt = db.prepare(
        "SELECT conflict_id, bundle_enc FROM site_conflicts WHERE vault_id = ?1 AND resolved_at IS NULL AND bundle_enc IS NOT NULL",
    )?;
    for row in stmt.query_map(params![vault], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
    })? {
        let (id, sealed) = row?;
        let b: SiteBundle = keys.open_json(&conflict_purpose(&id), &sealed)?;
        keep.extend(b.opfs_manifests.into_iter().flat_map(|f| f.manifest.blocks));
    }
    let mut stmt = db.prepare("SELECT origin_node, origin_seq, payload_json FROM sync_ops WHERE vault_id = ?1 AND kind = ?2")?;
    for row in stmt.query_map(params![vault, OP_SITE_BUNDLE], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, Vec<u8>>(2)?,
        ))
    })? {
        let (node, seq, sealed) = row?;
        let body: Value = keys.open_json(&format!("op:{node}:{seq}"), &sealed)?;
        let op = SyncOp {
            vault_id: vault.to_string(),
            origin_node: node,
            origin_seq: seq,
            hlc: 0,
            kind: OP_SITE_BUNDLE.to_string(),
            item_key: String::new(),
            payload: body.get("payload").cloned().unwrap_or(Value::Null),
            tombstone: false,
        };
        keep.extend(bundle_op_blocks(&op)?);
    }
    // Versions still fetching their blocks, and in-flight transfers pinned in memory.
    keep.extend(crate::sync::active_job_blocks(db, ctx, vault)?);
    keep.extend(ctx.pinned_blocks(vault));
    Ok(keep)
}

// Match digest(cookieKey(c)) in the extension, including the JSON string quotes.
fn session_scope_hash(cookie: &SyncedCookie) -> String {
    let partition = cookie
        .partition_key
        .as_ref()
        .and_then(|key| {
            let site = key.top_level_site.as_ref()?;
            Some(format!(
                "{site}:{}",
                key.has_cross_site_ancestor.unwrap_or(false)
            ))
        })
        .unwrap_or_default();
    let key = format!(
        "{}\n{}\n{}\n{}\n{}",
        cookie.domain_bare(),
        cookie.path,
        cookie.name,
        partition,
        cookie.host_only
    );
    hex::encode(Sha256::digest(serde_json::to_vec(&key).expect("string")))
}

fn head_or_empty(tx: &Connection, keys: &VaultKeys, vault: &str, site: &str) -> Result<SiteBundle> {
    Ok(load_head(tx, keys, vault, site)?
        .map(|h| h.bundle)
        .unwrap_or_default())
}

fn total_cookies(tx: &Connection, vault: &str) -> Result<usize> {
    let n: i64 = tx.query_row(
        "SELECT COALESCE(SUM(cookie_count), 0) FROM cookies WHERE vault_id = ?1",
        params![vault],
        |r| r.get(0),
    )?;
    Ok(n.max(0) as usize)
}

fn resolve_opfs_refs(
    tx: &Connection,
    keys: &VaultKeys,
    vault: &str,
    head: &SiteBundle,
    refs: Vec<OpfsRef>,
) -> Result<Vec<OpfsEntry>> {
    let mut out = Vec::with_capacity(refs.len());
    for r in refs {
        validate_hash(&r.root_hash).map_err(|e| bad_request(e.to_string()))?;
        let known = head
            .opfs_manifests
            .iter()
            .find(|f| f.manifest.root_hash == r.root_hash)
            .map(|f| f.manifest.clone());
        let manifest = match known {
            Some(m) => m,
            None => {
                let sealed: Option<Vec<u8>> = tx
                    .query_row(
                        "SELECT manifest_enc FROM opfs_manifests WHERE vault_id = ?1 AND root_hash = ?2",
                        params![vault, r.root_hash],
                        |row| row.get(0),
                    )
                    .optional()?;
                let sealed = sealed.ok_or_else(|| {
                    http_err(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        format!(
                            "OPFS content {} for {} was not uploaded",
                            r.root_hash, r.path
                        ),
                    )
                })?;
                keys.open_json(&manifest_purpose(&r.root_hash), &sealed)?
            }
        };
        out.push(OpfsEntry {
            origin: r.origin,
            path: r.path,
            last_modified: r.last_modified,
            manifest,
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Async API
// ---------------------------------------------------------------------------------------------

impl SyncStore {
    /// Commits a client-pushed bundle (`SiteBundlePush`) built on `base`.
    pub async fn push_client_bundle(
        &self,
        vault: String,
        site: String,
        base: Stamp,
        bundle: ClientBundle,
        device: String,
        source: Source,
    ) -> Result<BundleOutcome> {
        let site = validate_site_key(&site)?;
        let databases = self.idb_dir();
        let staged = self.stage_databases(&vault, &site, &bundle.origins).await?;
        self.write(move |tx, ctx, fx| {
            if crate::local_sites::stays_here(ctx, OP_SITE_BUNDLE, &site) {
                // Its files were never stored, so they cannot be looked up.
                let nothing = SiteBundle::default();
                return commit_bundle(
                    tx, ctx, fx, &vault, &site, Some(base), nothing, &device, source,
                );
            }
            let keys = ctx.keys(&vault)?;
            let head = load_head(tx, &keys, &vault, &site)?;
            let mut cookies = bundle.cookies;
            if !bundle.preserve_session_cookies.is_empty() {
                let scopes: HashSet<_> = bundle.preserve_session_cookies.into_iter().collect();
                ensure!(
                    scopes.iter().all(|hash| validate_hash(hash).is_ok()),
                    bad_request("Invalid session cookie scope hash")
                );
                // Never borrow cookies from a divergent device. Stale pushes
                // follow the ordinary whole-bundle conflict rules.
                if let Some(head) = &head
                    && head.version.stamp == base
                {
                    // normalized() keeps the last cookie per key, so an incoming
                    // replacement (even a persistent one) always wins.
                    let retained = head
                        .bundle
                        .cookies
                        .iter()
                        .filter(|c| c.session && scopes.contains(&session_scope_hash(c)));
                    cookies.splice(..0, retained.cloned());
                }
            }
            let follows = head.as_ref().is_some_and(|h| h.version.stamp == base);
            let head = head.map(|h| h.bundle).unwrap_or_default();
            let full = if bundle.preserve_origins {
                ensure!(
                    bundle.origins.is_empty() && bundle.opfs_manifests.is_empty(),
                    bad_request("Cookie snapshots cannot replace origin data")
                );
                SiteBundle { cookies, ..head }
            } else {
                let mut origins = bundle.origins;
                crate::site_databases::keep_unseen(&databases, &head, &mut origins);
                let mut files = bundle.opfs_manifests;
                files.retain(|f| !crate::site_databases::is_store(&f.origin));
                let mut full = SiteBundle {
                    cookies,
                    origins,
                    opfs_manifests: resolve_opfs_refs(tx, &keys, &vault, &head, files)?,
                };
                crate::site_databases::attach(&site, &mut full, &head, &staged.files);
                full
            };
            let before = open_conflicts(tx, &vault, &site)?;
            let outcome = commit_bundle(
                tx,
                ctx,
                fx,
                &vault,
                &site,
                Some(base),
                full,
                &device,
                source,
            )?;
            // One made from an older version can win, too, over a newer database saved here.
            if !outcome.applied || !follows {
                carry_databases(tx, ctx, fx, &vault, &site, &before)?;
            }
            Ok(outcome)
        })
        .await
    }

    /// Saves the site's version again, now with the staged files of its databases.
    pub(crate) async fn recommit_with(
        &self,
        vault: String,
        site: String,
        staged: crate::site_databases::StagedFiles,
    ) -> Result<()> {
        self.write(move |tx, ctx, fx| {
            let Some(head) = load_head(tx, &*ctx.keys(&vault)?, &vault, &site)? else {
                return Ok(());
            };
            let mut bundle = head.bundle.clone();
            crate::site_databases::attach(&site, &mut bundle, &head.bundle, &staged.files);
            commit_bundle(
                tx, ctx, fx, &vault, &site, None, bundle, &ctx.node_id, Source::Local,
            )?;
            Ok(())
        })
        .await
    }

    /// The files saved with the site's current version.
    pub(crate) async fn saved_files(&self, vault: &str, site: &str) -> Result<Vec<OpfsEntry>> {
        let (vault, site) = (vault.to_string(), site.to_string());
        self.read(move |db, ctx| {
            let head = load_head(db, &*ctx.keys(&vault)?, &vault, &site)?;
            Ok(head.map(|h| h.bundle.opfs_manifests).unwrap_or_default())
        })
        .await
    }

    pub async fn site_heads(&self, vault: String) -> Result<Vec<SiteHead>> {
        self.read(move |db, _| {
            let mut stmt = db.prepare(
                "SELECT site_key, epoch, node_id, parent_epoch, parent_node_id, updated_at FROM site_bundles
                 WHERE vault_id = ?1 ORDER BY site_key",
            )?;
            let rows = stmt
                .query_map(params![vault], |r| {
                    Ok(SiteHead {
                        site_key: r.get(0)?,
                        epoch: r.get(1)?,
                        node_id: r.get(2)?,
                        parent_epoch: r.get(3)?,
                        parent_node_id: r.get(4)?,
                        updated_at: r.get(5)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            Ok(rows)
        })
        .await
    }

    pub async fn bundle_view(&self, vault: String, site: String) -> Result<Option<SiteBundleView>> {
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            Ok(
                load_head(db, &keys, &vault, &site)?.map(|h| SiteBundleView {
                    vault_id: vault.clone(),
                    site_key: site.clone(),
                    epoch: h.version.stamp.epoch,
                    node_id: h.version.stamp.node_id,
                    opfs_manifests: h.bundle.opfs_refs(),
                    cookies: h.bundle.cookies,
                    origins: h.bundle.origins,
                }),
            )
        })
        .await
    }

    // -- Local writes ----------------------------------------------------------------------------

    pub async fn apply_cookie_delta(
        &self,
        vault: String,
        device: String,
        upserts: Vec<SyncedCookie>,
        deletes: Vec<CookieDelete>,
        expected: Vec<SyncedCookie>,
        source: Source,
    ) -> Result<CookieDeltaReceipt> {
        self.write(move |tx, ctx, fx| {
            let keys = ctx.keys(&vault)?;
            let ts = now_ms();
            let mut sites: BTreeMap<String, (Vec<SyncedCookie>, Vec<CookieDelete>)> =
                BTreeMap::new();
            let mut expected_sites: BTreeMap<String, BTreeMap<CookieKey, SyncedCookie>> =
                BTreeMap::new();
            for c in expected {
                if let Some(site) = site_key(&c.domain_bare()) {
                    expected_sites.entry(site).or_default().insert(c.key(), c);
                }
            }
            let mut upserted = 0;
            for c in upserts {
                let Some(c) = c.normalized() else { continue };
                let Some(site) = site_key(&c.domain_bare()) else {
                    continue;
                };
                upserted += 1;
                sites.entry(site).or_default().0.push(c);
            }
            for d in deletes {
                let Some(site) = site_key(&d.domain_bare()) else {
                    continue;
                };
                sites.entry(site).or_default().1.push(d);
            }
            let mut deleted = 0;
            for (site, (ups, dels)) in sites {
                let mut bundle = head_or_empty(tx, &keys, &vault, &site)?;
                let mut jar: BTreeMap<CookieKey, SyncedCookie> =
                    bundle.cookies.into_iter().map(|c| (c.key(), c)).collect();
                // A peer may have changed the vault since Chromium's comparison. Any change to the
                // site, not only to the cookies written here, would otherwise mix two sessions.
                ensure!(
                    jar == expected_sites.remove(&site).unwrap_or_default(),
                    "Cookies changed during browser sync"
                );
                for d in dels {
                    if jar.remove(&d.key()).is_some() {
                        deleted += 1;
                    }
                }
                for c in ups {
                    jar.insert(c.key(), c);
                }
                bundle.cookies = jar.into_values().collect();
                commit_bundle(
                    tx,
                    ctx,
                    fx,
                    &vault,
                    &site,
                    None,
                    bundle,
                    &device,
                    source.clone(),
                )?;
            }
            Ok(CookieDeltaReceipt {
                upserted,
                deleted,
                total: total_cookies(tx, &vault)?,
                updated_at: ts,
            })
        })
        .await
    }

    /// Streams an OPFS file chunk straight into sealed 4 KiB blocks. On completion the manifest
    /// is recorded so a later `SiteBundlePush` can reference it by root hash.
    #[allow(clippy::too_many_arguments)]
    pub async fn write_opfs_chunk(
        &self,
        vault: String,
        device: String,
        origin_raw: String,
        path_raw: String,
        offset: u64,
        total: u64,
        last_modified: i64,
        bytes: Vec<u8>,
    ) -> Result<OpfsChunkReceipt> {
        let origin = origin_or_400(&origin_raw)?;
        let site = site_of_origin(&origin)?;
        let path = sanitize_opfs_path(&path_raw)?;
        self.write(move |tx, ctx, _| {
            let keys = ctx.keys(&vault)?;
            let ts = now_ms();
            if ctx.local_sites().contains(&site) {
                // Nothing is stored. A browser that does not know the site stays here still gets
                // an answer, with a hash that names the file and says nothing about its content.
                let size = offset.saturating_add(bytes.len() as u64);
                ensure!(size <= total, bad_request("Chunk exceeds declared total size"));
                let complete = size == total;
                let name = format!("{origin}\n{path}\n{last_modified}");
                let name = blake3::hash(name.as_bytes()).to_hex().to_string();
                return Ok(OpfsChunkReceipt {
                    origin,
                    path,
                    complete,
                    size,
                    updated_at: ts,
                    root_hash: complete.then(|| compute_root_hash(&[name], total)),
                });
            }
            let purpose = upload_purpose(&origin, &path);
            let (mut state, received) = if offset == 0 {
                tx.execute(
                    "DELETE FROM opfs_uploads WHERE vault_id = ?1 AND origin = ?2 AND path = ?3",
                    params![vault, origin, path],
                )?;
                (UploadState::default(), 0u64)
            } else {
                let row: Option<(Vec<u8>, i64)> = tx
                    .query_row(
                        "SELECT state_enc, received FROM opfs_uploads
                         WHERE vault_id = ?1 AND origin = ?2 AND path = ?3
                           AND device = ?4 AND total = ?5 AND last_modified = ?6",
                        params![vault, origin, path, device, total as i64, last_modified],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let (sealed, received) = row.ok_or_else(|| conflict("No matching upload in progress; restart at offset 0"))?;
                ensure!(
                    received as u64 == offset,
                    conflict(format!("Expected chunk at offset {received}, got {offset}"))
                );
                (keys.open_json::<UploadState>(&purpose, &sealed)?, received as u64)
            };
            let received = received + bytes.len() as u64;
            ensure!(received <= total, bad_request("Chunk exceeds declared total size"));
            let mut data = std::mem::take(&mut state.tail);
            data.extend_from_slice(&bytes);
            let full = data.len() / BLOCK_SIZE * BLOCK_SIZE;
            for page in data[..full].chunks(BLOCK_SIZE) {
                let hash = blake3::hash(page).to_hex().to_string();
                ctx.blocks.put_block(&vault, &hash, page)?;
                state.blocks.push(hash);
            }
            state.tail = data[full..].to_vec();
            let complete = received == total;
            if !complete {
                tx.execute(
                    "INSERT INTO opfs_uploads (vault_id, origin, path, device, total, received, last_modified, state_enc, started_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(vault_id, origin, path) DO UPDATE SET received = excluded.received,
                         state_enc = excluded.state_enc",
                    params![vault, origin, path, device, total as i64, received as i64, last_modified, keys.seal_json(&purpose, &state)?, ts],
                )?;
                return Ok(OpfsChunkReceipt {
                    origin,
                    path,
                    complete,
                    size: received,
                    updated_at: ts,
                    root_hash: None,
                });
            }
            if !state.tail.is_empty() {
                let hash = blake3::hash(&state.tail).to_hex().to_string();
                ctx.blocks.put_block(&vault, &hash, &state.tail)?;
                state.blocks.push(hash);
            }
            let manifest = FileManifest {
                root_hash: compute_root_hash(&state.blocks, total),
                total_size: total,
                block_size: BLOCK_SIZE,
                blocks: state.blocks,
            };
            tx.execute(
                "DELETE FROM opfs_uploads WHERE vault_id = ?1 AND origin = ?2 AND path = ?3",
                params![vault, origin, path],
            )?;
            tx.execute(
                STAGE_MANIFEST,
                params![vault, manifest.root_hash, keys.seal_json(&manifest_purpose(&manifest.root_hash), &manifest)?, ts, site],
            )?;
            Ok(OpfsChunkReceipt {
                origin,
                path,
                complete,
                size: received,
                updated_at: ts,
                root_hash: Some(manifest.root_hash),
            })
        })
        .await
    }

    // -- Reads ---------------------------------------------------------------------------------

    pub async fn all_cookies(&self, vault: String) -> Result<Vec<SyncedCookie>> {
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let mut stmt = db.prepare(
                "SELECT site_key, cookies_enc FROM cookies WHERE vault_id = ?1 ORDER BY site_key",
            )?;
            let mut out = Vec::new();
            for row in stmt.query_map(params![vault], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })? {
                let (site, sealed) = row?;
                let cookies: Vec<StoredCookie> =
                    keys.open_json(&cookies_purpose(&site), &sealed)?;
                out.extend(cookies.into_iter().map(|c| c.cookie));
            }
            Ok(out)
        })
        .await
    }

    fn stored_cookies_all(
        db: &Connection,
        keys: &VaultKeys,
        vault: &str,
    ) -> Result<Vec<StoredCookie>> {
        let mut stmt =
            db.prepare("SELECT site_key, cookies_enc FROM cookies WHERE vault_id = ?1")?;
        let mut out = Vec::new();
        for row in stmt.query_map(params![vault], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
        })? {
            let (site, sealed) = row?;
            out.extend(keys.open_json::<Vec<StoredCookie>>(&cookies_purpose(&site), &sealed)?);
        }
        Ok(out)
    }

    pub async fn list_cookies(
        &self,
        vault: String,
        domain: Option<String>,
        q: Option<String>,
        limit: u32,
        include_values: bool,
    ) -> Result<Vec<Value>> {
        let limit = limit.clamp(1, 2000) as usize;
        let domain = domain.map(|d| bare_domain(&d));
        let q = q.map(|q| q.to_ascii_lowercase());
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let mut all = Self::stored_cookies_all(db, &keys, &vault)?;
            all.retain(|c| {
                let d = c.cookie.domain_bare();
                domain
                    .as_ref()
                    .is_none_or(|want| d == *want || d.ends_with(&format!(".{want}")))
                    && q.as_ref().is_none_or(|q| {
                        d.contains(q.as_str())
                            || c.cookie.name.to_ascii_lowercase().contains(q.as_str())
                    })
            });
            all.sort_by(|a, b| {
                b.updated_at
                    .cmp(&a.updated_at)
                    .then_with(|| a.cookie.domain_bare().cmp(&b.cookie.domain_bare()))
                    .then_with(|| a.cookie.name.cmp(&b.cookie.name))
            });
            Ok(all
                .into_iter()
                .take(limit)
                .map(|c| {
                    let mut obj = json!({
                        "domain": c.cookie.domain,
                        "path": c.cookie.path,
                        "name": c.cookie.name,
                        "secure": c.cookie.secure,
                        "httpOnly": c.cookie.http_only,
                        "hostOnly": c.cookie.host_only,
                        "sameSite": c.cookie.same_site,
                        "expirationDate": c.cookie.expiration_date,
                        "session": c.cookie.session,
                        "updatedAt": c.updated_at,
                    });
                    if include_values {
                        obj["value"] = Value::String(c.cookie.value);
                    }
                    obj
                })
                .collect())
        })
        .await
    }

    pub async fn cookie_domains(
        &self,
        vault: String,
        q: Option<String>,
        limit: u32,
    ) -> Result<Vec<CookieDomainCount>> {
        let limit = limit.clamp(1, 500) as usize;
        let q = q.map(|q| q.to_ascii_lowercase());
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let mut agg: BTreeMap<String, CookieDomainCount> = BTreeMap::new();
            for c in Self::stored_cookies_all(db, &keys, &vault)? {
                let d = c.cookie.domain_bare();
                if q.as_ref().is_some_and(|q| !d.contains(q.as_str())) {
                    continue;
                }
                let e = agg.entry(d.clone()).or_insert(CookieDomainCount {
                    domain: d,
                    count: 0,
                    http_only_count: 0,
                    updated_at: 0,
                });
                e.count += 1;
                e.http_only_count += c.cookie.http_only as usize;
                e.updated_at = e.updated_at.max(c.updated_at);
            }
            let mut out: Vec<_> = agg.into_values().collect();
            out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.domain.cmp(&b.domain)));
            out.truncate(limit);
            Ok(out)
        })
        .await
    }

    pub async fn list_origins(
        &self,
        vault: String,
        q: Option<String>,
        limit: u32,
    ) -> Result<Vec<OriginSummary>> {
        let limit = limit.clamp(1, 500);
        self.read(move |db, _| {
            let mut stmt = db.prepare(
                "SELECT origin, site_key, device, local_storage_count, indexed_db_count, indexed_db_records,
                        opfs_files, skipped_records, updated_at, hydrated_at
                 FROM origin_storage
                 WHERE vault_id = ?1 AND (?2 IS NULL OR instr(lower(origin), lower(?2)) > 0)
                 ORDER BY updated_at DESC, origin ASC LIMIT ?3",
            )?;
            let rows = stmt
                .query_map(params![vault, q, limit], |r| {
                    Ok(OriginSummary {
                        origin: r.get(0)?,
                        site_key: r.get(1)?,
                        device: r.get(2)?,
                        local_storage_count: r.get(3)?,
                        indexed_db_count: r.get(4)?,
                        indexed_db_records: r.get(5)?,
                        opfs_files: r.get(6)?,
                        skipped_records: r.get(7)?,
                        updated_at: r.get(8)?,
                        hydrated_at: r.get(9)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            Ok(rows)
        })
        .await
    }

    pub async fn get_origin(&self, vault: String, origin: &str) -> Result<Option<StoredOrigin>> {
        let Some(origin) = normalize_origin(origin) else {
            return Ok(None);
        };
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let row: Option<OriginRow> = db
                .query_row(
                    "SELECT data_enc, local_storage_count, indexed_db_count, hydrated_at
                     FROM origin_storage WHERE vault_id = ?1 AND origin = ?2",
                    params![vault, origin],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            let Some((sealed, ls, dbs, hydrated_at)) = row else {
                return Ok(None);
            };
            let data: StoredOriginData = keys.open_json(&origin_purpose(&origin), &sealed)?;
            Ok(Some(StoredOrigin {
                local_storage: data.local_storage,
                indexed_db: data.indexed_db,
                opfs: data.opfs,
                local_storage_count: ls,
                indexed_db_count: dbs,
                hydrated_at,
            }))
        })
        .await
    }

    pub async fn mark_origin_hydrated(&self, vault: String, origin: &str) -> Result<()> {
        let Some(origin) = normalize_origin(origin) else {
            return Ok(());
        };
        let ts = now_ms();
        self.write(move |tx, _, _| {
            tx.execute(
                "UPDATE origin_storage SET hydrated_at = ?3 WHERE vault_id = ?1 AND origin = ?2",
                params![vault, origin, ts],
            )?;
            tx.execute(
                "UPDATE origin_opfs SET hydrated_at = ?3 WHERE vault_id = ?1 AND origin = ?2",
                params![vault, origin, ts],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn list_opfs(&self, vault: String, origin_raw: &str) -> Result<Vec<OpfsFileInfo>> {
        let origin = origin_or_400(origin_raw)?;
        self.read(move |db, _| {
            let mut stmt = db.prepare(
                "SELECT path, size, last_modified, root_hash, updated_at, hydrated_at FROM origin_opfs
                 WHERE vault_id = ?1 AND origin = ?2 ORDER BY path",
            )?;
            let rows = stmt
                .query_map(params![vault, origin], |r| {
                    Ok(OpfsFileInfo {
                        path: r.get(0)?,
                        size: r.get::<_, i64>(1)?.max(0) as u64,
                        last_modified: r.get(2)?,
                        root_hash: r.get(3)?,
                        updated_at: r.get(4)?,
                        hydrated_at: r.get(5)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            Ok(rows)
        })
        .await
    }

    pub async fn read_opfs_file(
        &self,
        vault: String,
        origin_raw: &str,
        path_raw: &str,
    ) -> Result<Vec<u8>> {
        let origin = origin_or_400(origin_raw)?;
        let path = sanitize_opfs_path(path_raw)?;
        let v = vault.clone();
        let manifest: FileManifest = self
            .read(move |db, ctx| {
                let keys = ctx.keys(&v)?;
                let sealed: Option<Vec<u8>> = db
                    .query_row(
                        "SELECT manifest_enc FROM origin_opfs WHERE vault_id = ?1 AND origin = ?2 AND path = ?3",
                        params![v, origin, path],
                        |r| r.get(0),
                    )
                    .optional()?;
                let sealed = sealed.ok_or_else(|| not_found("OPFS file not synced"))?;
                keys.open_json(&opfs_purpose(&origin, &path), &sealed)
            })
            .await?;
        let size = manifest.total_size;
        self.read_opfs_range(vault, manifest, 0..size).await
    }

    /// Reads uploaded-but-uncommitted or committed OPFS content by root hash.
    pub async fn read_opfs_by_root(&self, vault: String, root_hash: String) -> Result<Vec<u8>> {
        let manifest = self.opfs_manifest_by_root(&vault, root_hash).await?;
        let size = manifest.total_size;
        self.read_opfs_range(vault, manifest, 0..size).await
    }

    pub(crate) async fn opfs_manifest_by_root(
        &self,
        vault: &str,
        root_hash: String,
    ) -> Result<FileManifest> {
        validate_hash(&root_hash).map_err(|e| bad_request(e.to_string()))?;
        let v = vault.to_owned();
        self.read(move |db, ctx| {
            let keys = ctx.keys(&v)?;
            let staged: Option<Vec<u8>> = db
                .query_row(
                    "SELECT manifest_enc FROM opfs_manifests WHERE vault_id = ?1 AND root_hash = ?2",
                    params![v, root_hash],
                    |r| r.get(0),
                )
                .optional()?;
            let manifest: FileManifest = if let Some(s) = staged {
                keys.open_json(&manifest_purpose(&root_hash), &s)?
            } else {
                let row: Option<(String, String, Vec<u8>)> = db
                    .query_row(
                        "SELECT origin, path, manifest_enc FROM origin_opfs WHERE vault_id = ?1 AND root_hash = ?2 LIMIT 1",
                        params![v, root_hash],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                let (origin, path, sealed) = row.ok_or_else(|| not_found("Unknown OPFS root hash"))?;
                keys.open_json(&opfs_purpose(&origin, &path), &sealed)?
            };
            ensure!(manifest.root_hash == root_hash, "OPFS root hash mismatch");
            Ok(manifest)
        })
        .await
    }

    pub(crate) async fn read_opfs_range(
        &self,
        vault: String,
        manifest: FileManifest,
        range: std::ops::Range<u64>,
    ) -> Result<Vec<u8>> {
        let blocks = self.blocks().clone();
        tokio::task::spawn_blocking(move || blocks.read_file_range(&vault, &manifest, range))
            .await
            .map_err(|e| anyhow!("Block read task failed: {e}"))?
    }

    // -- Transfer helpers -----------------------------------------------------------------------

    /// Manifests known locally for `roots` (staged uploads or current OPFS files), plus the roots
    /// that are unknown here.
    pub async fn resolve_manifests(
        &self,
        vault: String,
        roots: Vec<String>,
    ) -> Result<(HashMap<String, FileManifest>, Vec<String>)> {
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let mut found = HashMap::new();
            let mut unknown = Vec::new();
            let mut staged = db.prepare_cached(
                "SELECT manifest_enc FROM opfs_manifests WHERE vault_id = ?1 AND root_hash = ?2",
            )?;
            let mut current = db.prepare_cached(
                "SELECT origin, path, manifest_enc FROM origin_opfs WHERE vault_id = ?1 AND root_hash = ?2 LIMIT 1",
            )?;
            for root in roots {
                if found.contains_key(&root) || validate_hash(&root).is_err() {
                    if !found.contains_key(&root) {
                        unknown.push(root);
                    }
                    continue;
                }
                let m: Option<FileManifest> = match staged
                    .query_row(params![vault, root], |r| r.get::<_, Vec<u8>>(0))
                    .optional()?
                {
                    Some(sealed) => Some(keys.open_json(&manifest_purpose(&root), &sealed)?),
                    None => current
                        .query_row(params![vault, root], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, Vec<u8>>(2)?,
                            ))
                        })
                        .optional()?
                        .map(|(origin, path, sealed)| {
                            keys.open_json(&opfs_purpose(&origin, &path), &sealed)
                        })
                        .transpose()?,
                };
                match m.filter(|m| m.root_hash == root) {
                    Some(m) => {
                        found.insert(root, m);
                    }
                    None => unknown.push(root),
                }
            }
            Ok((found, unknown))
        })
        .await
    }

    /// Stages a manifest received from a peer (as `opfs_manifests`, pinning its blocks for a day)
    /// after checking its layout and root hash.
    /// `site` is whose file it is, when only one site waits for it.
    pub async fn stage_manifest(
        &self,
        vault: String,
        site: Option<String>,
        manifest: FileManifest,
    ) -> Result<()> {
        for h in &manifest.blocks {
            validate_hash(h).map_err(|e| bad_request(e.to_string()))?;
        }
        ensure!(
            manifest.block_size == BLOCK_SIZE
                && manifest.total_size.div_ceil(BLOCK_SIZE as u64) == manifest.blocks.len() as u64,
            bad_request("Invalid manifest block layout")
        );
        ensure!(
            compute_root_hash(&manifest.blocks, manifest.total_size) == manifest.root_hash,
            bad_request("OPFS manifest root hash mismatch")
        );
        self.write(move |tx, ctx, _| {
            if site.as_deref().is_some_and(|s| ctx.local_sites().contains(s)) {
                return Ok(());
            }
            let keys = ctx.keys(&vault)?;
            tx.execute(
                STAGE_MANIFEST,
                params![
                    vault,
                    manifest.root_hash,
                    keys.seal_json(&manifest_purpose(&manifest.root_hash), &manifest)?,
                    now_ms(),
                    site
                ],
            )?;
            Ok(())
        })
        .await
    }

    /// Parent or resolved stamps of the site's known versions that have no lineage here (gaps a
    /// `WantLineage` request can fill).
    pub async fn missing_lineage_stamps(&self, vault: String, site: String) -> Result<Vec<Stamp>> {
        let site = validate_site_key(&site)?;
        self.read(move |db, _| {
            let mut stmt = db.prepare(
                "SELECT DISTINCT e, n FROM (
                     SELECT parent_epoch AS e, parent_node_id AS n FROM site_bundle_lineage
                     WHERE vault_id = ?1 AND site_key = ?2
                     UNION SELECT resolved_epoch, resolved_node_id FROM site_bundle_resolves
                     WHERE vault_id = ?1 AND site_key = ?2
                     UNION SELECT parent_epoch, parent_node_id FROM transfer_jobs
                     WHERE vault_id = ?1 AND site_key = ?2
                 ) AS refs
                 WHERE e > 0 AND NOT EXISTS (
                     SELECT 1 FROM site_bundle_lineage l
                     WHERE l.vault_id = ?1 AND l.site_key = ?2 AND l.epoch = refs.e AND l.node_id = refs.n
                 )
                 ORDER BY e, n",
            )?;
            let rows = stmt
                .query_map(params![vault, site], |r| {
                    Ok(Stamp {
                        epoch: r.get(0)?,
                        node_id: r.get(1)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            Ok(rows)
        })
        .await
    }

    /// Lineage (parent and resolve edges) of the requested stamps that this node knows.
    pub async fn lineage_entries(
        &self,
        vault: String,
        site: String,
        stamps: Vec<Stamp>,
    ) -> Result<Vec<BundleLineage>> {
        let site = validate_site_key(&site)?;
        self.read(move |db, _| {
            let mut out = Vec::new();
            for s in stamps.into_iter().filter(|s| !s.is_root()) {
                let Some(parent) = lineage_parent(db, &vault, &site, &s)? else {
                    continue;
                };
                let mut stmt = db.prepare_cached(
                    "SELECT resolved_epoch, resolved_node_id FROM site_bundle_resolves
                     WHERE vault_id = ?1 AND site_key = ?2 AND epoch = ?3 AND node_id = ?4
                     ORDER BY resolved_epoch, resolved_node_id",
                )?;
                let resolves = stmt
                    .query_map(params![vault, site, s.epoch, s.node_id], |r| {
                        Ok(Stamp {
                            epoch: r.get(0)?,
                            node_id: r.get(1)?,
                        })
                    })?
                    .collect::<rusqlite::Result<_>>()?;
                out.push(BundleLineage {
                    site_key: site.clone(),
                    epoch: s.epoch,
                    node_id: s.node_id,
                    parent_epoch: parent.epoch,
                    parent_node_id: parent.node_id,
                    resolves,
                });
            }
            Ok(out)
        })
        .await
    }

    /// Records lineage received from a peer and re-evaluates the site's candidates.
    pub async fn apply_lineage_entries(
        &self,
        vault: String,
        site: String,
        entries: Vec<BundleLineage>,
    ) -> Result<usize> {
        self.write(move |tx, ctx, fx| apply_lineage(tx, ctx, fx, &vault, &site, &entries))
            .await
    }

    // -- Conflicts -----------------------------------------------------------------------------

    /// Open (and optionally resolved) conflicts. An open conflict identical to another member of
    /// its site with the same parent is a duplicate and not listed.
    pub async fn list_conflicts(
        &self,
        vault: Option<String>,
        include_resolved: bool,
    ) -> Result<Vec<ConflictInfo>> {
        self.conflict_rows(vault, include_resolved, true).await
    }

    async fn conflict_rows(
        &self,
        vault: Option<String>,
        include_resolved: bool,
        hide_duplicates: bool,
    ) -> Result<Vec<ConflictInfo>> {
        self.read(move |db, ctx| {
            let mut stmt = db.prepare(
                "SELECT conflict_id, vault_id, site_key, epoch, node_id, parent_epoch, parent_node_id, bundle_enc,
                        winner_epoch, winner_node_id, created_at, resolved_at, resolution
                 FROM site_conflicts
                 WHERE (?1 IS NULL OR vault_id = ?1) AND (?2 OR resolved_at IS NULL)
                 ORDER BY created_at DESC",
            )?;
            let rows = stmt
                .query_map(params![vault, include_resolved], |r| {
                    Ok((
                        ConflictInfo {
                            conflict_id: r.get(0)?,
                            vault_id: r.get(1)?,
                            site_key: r.get(2)?,
                            epoch: r.get(3)?,
                            node_id: r.get(4)?,
                            parent_epoch: r.get(5)?,
                            parent_node_id: r.get(6)?,
                            winner_epoch: r.get(8)?,
                            winner_node_id: r.get(9)?,
                            created_at: r.get(10)?,
                            resolved_at: r.get(11)?,
                            resolution: r.get(12)?,
                            summary: None,
                        },
                        r.get::<_, Option<Vec<u8>>>(7)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut hidden: HashMap<(String, String), HashSet<String>> = HashMap::new();
            if hide_duplicates {
                for (info, _) in &rows {
                    let key = (info.vault_id.clone(), info.site_key.clone());
                    if info.resolved_at.is_none()
                        && !hidden.contains_key(&key)
                        && let Ok(keys) = ctx.keys(&info.vault_id)
                    {
                        let ids = hidden_conflict_ids(db, ctx, &keys, &key.0, &key.1)?;
                        hidden.insert(key, ids);
                    }
                }
            }
            let mut out = Vec::with_capacity(rows.len());
            for (mut info, sealed) in rows {
                if hidden
                    .get(&(info.vault_id.clone(), info.site_key.clone()))
                    .is_some_and(|ids| ids.contains(&info.conflict_id))
                {
                    continue;
                }
                if let (Some(sealed), Ok(keys)) = (sealed, ctx.keys(&info.vault_id)) {
                    let bundle: SiteBundle = keys.open_json(&conflict_purpose(&info.conflict_id), &sealed)?;
                    info.summary = Some(bundle.summary());
                }
                out.push(info);
            }
            Ok(out)
        })
        .await
    }

    pub async fn conflict(&self, id: &str) -> Result<ConflictInfo> {
        let id = id.to_string();
        self.conflict_rows(None, true, false)
            .await?
            .into_iter()
            .find(|c| c.conflict_id == id)
            .ok_or_else(|| not_found("Unknown conflict"))
    }

    fn unresolved_conflict(
        tx: &Transaction<'_>,
        id: &str,
        principal: &Principal,
        selected: Option<&str>,
    ) -> Result<(String, String)> {
        let (vault, site, resolved): (String, String, bool) = tx.query_row(
            "SELECT vault_id, site_key, resolved_at IS NOT NULL FROM site_conflicts WHERE conflict_id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).optional()?.ok_or_else(|| not_found("Unknown conflict"))?;
        ensure!(
            principal.allows(&vault),
            forbidden("Not authorized for that conflict's identity")
        );
        ensure!(
            selected.is_none_or(|v| v == vault),
            bad_request("Conflict belongs to a different identity")
        );
        ensure!(!resolved, conflict("Conflict already resolved"));
        Ok((vault, site))
    }

    /// Makes the stashed loser the site's new head (a fresh local version built on the current
    /// head), then resolves and scrubs the stash.
    pub async fn restore_conflict(
        &self,
        id: String,
        principal: Principal,
        selected: Option<String>,
    ) -> Result<BundleOutcome> {
        self.write(move |tx, ctx, fx| {
            let (vault, site) = Self::unresolved_conflict(tx, &id, &principal, selected.as_deref())?;
            let keys = ctx.keys(&vault)?;
            let (sealed, epoch, node_id): (Vec<u8>, u64, String) = tx.query_row(
                "SELECT bundle_enc, epoch, node_id FROM site_conflicts WHERE conflict_id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            let mut bundle: SiteBundle = keys.open_json(&conflict_purpose(&id), &sealed)?;
            crate::site_databases::mark_restored(&mut bundle, &id);
            // Resolve first so the commit below sees the branch as resolved, then record it in
            // the new version's `resolves` so every peer retires the same branch.
            let updated = tx.execute(
                "UPDATE site_conflicts SET resolved_at = ?2, resolution = 'restored', bundle_enc = NULL
                 WHERE conflict_id = ?1 AND resolved_at IS NULL",
                params![id, now_ms()],
            )?;
            ensure!(updated == 1, conflict("Conflict already resolved"));
            let outcome = commit_bundle_with(
                tx, ctx, fx, &vault, &site, None, bundle, &ctx.node_id, Source::Local, true,
                Some(Stamp { epoch, node_id }),
            )?;
            Ok(outcome)
        }).await
    }

    pub async fn dismiss_conflict(
        &self,
        id: String,
        principal: Principal,
        selected: Option<String>,
    ) -> Result<()> {
        let vault = self.write(move |tx, _, _| {
            let (vault, _) = Self::unresolved_conflict(tx, &id, &principal, selected.as_deref())?;
            let updated = tx.execute(
                "UPDATE site_conflicts SET resolved_at = ?2, resolution = 'dismissed', bundle_enc = NULL
                 WHERE conflict_id = ?1 AND resolved_at IS NULL",
                params![id, now_ms()],
            )?;
            ensure!(updated == 1, conflict("Conflict already resolved"));
            Ok(vault)
        }).await?;
        self.collect_garbage_blocks(vault).await?;
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::sync::{ApplyResult, StoreEvent};

    fn cookie(domain: &str, name: &str, value: &str) -> SyncedCookie {
        serde_json::from_value(
            json!({ "name": name, "value": value, "domain": domain, "httpOnly": true }),
        )
        .unwrap()
    }

    fn bundle(cookies: &[(&str, &str)]) -> ClientBundle {
        ClientBundle {
            preserve_origins: false,
            preserve_session_cookies: vec![],
            cookies: cookies
                .iter()
                .map(|(n, v)| cookie("app.example.com", n, v))
                .collect(),
            origins: vec![OriginState {
                origin: "https://app.example.com".into(),
                local_storage: json!({ "token": cookies.first().map(|c| c.1).unwrap_or("") }),
                ..Default::default()
            }],
            opfs_manifests: vec![],
        }
    }

    async fn pair() -> Result<(tempfile::TempDir, SyncStore, SyncStore)> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        Ok((dir, a, b))
    }

    async fn relay(from: &SyncStore, to: &SyncStore) -> Result<()> {
        let ops = from
            .ops_since(vec!["personal".into()], Default::default(), 10_000)
            .await?;
        for op in ops {
            if op.origin_node == to.node_id() {
                continue;
            }
            assert!(!matches!(
                to.apply_remote_op(op).await?,
                ApplyResult::NeedsBlocks(_)
            ));
        }
        Ok(())
    }

    async fn cookie_value(s: &SyncStore, name: &str) -> Result<Option<String>> {
        Ok(s.all_cookies("personal".into())
            .await?
            .into_iter()
            .find(|c| c.name == name)
            .map(|c| c.value))
    }

    #[test]
    fn cookie_identity_preserves_host_scope_and_nameless_values() -> Result<()> {
        let mut host = cookie("app.example.com", "sid", "host");
        host.host_only = true;
        let domain = cookie(".app.example.com", "sid", "domain");
        let jar = SiteBundle {
            cookies: vec![
                host.clone(),
                domain.clone(),
                cookie("app.example.com", "", "opaque"),
                cookie("app.example.com", "", ""),
            ],
            ..Default::default()
        }
        .normalized("example.com")?;
        assert_eq!(jar.cookies.len(), 3);
        assert!(jar.cookies.contains(&host));
        assert!(jar.cookies.contains(&domain));
        assert!(
            jar.cookies
                .iter()
                .any(|c| c.name.is_empty() && c.value == "opaque")
        );
        let deletion = CookieDelete::from_cookie(&host);
        assert_eq!(deletion.key(), host.key());
        assert_ne!(deletion.key(), domain.key());
        Ok(())
    }

    #[tokio::test]
    async fn headless_cookie_delta_cannot_remove_a_concurrent_rotation() -> Result<()> {
        let (_dir, store, _) = pair().await?;
        let old = cookie("app.example.com", "sid", "old");
        store
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                Stamp::root(),
                bundle(&[("sid", "rotated")]),
                "browser".into(),
                Source::Local,
            )
            .await?;
        let result = store
            .apply_cookie_delta(
                "personal".into(),
                "agent".into(),
                vec![],
                vec![CookieDelete::from_cookie(&old)],
                vec![old],
                Source::Headless,
            )
            .await;
        assert!(result.unwrap_err().to_string().contains("Cookies changed"));
        assert_eq!(
            cookie_value(&store, "sid").await?.as_deref(),
            Some("rotated")
        );
        Ok(())
    }

    #[tokio::test]
    async fn headless_cookie_delta_cannot_mix_with_a_concurrent_change_to_its_site() -> Result<()> {
        let (_dir, store, _) = pair().await?;
        store
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                Stamp::root(),
                bundle(&[("sid", "A"), ("refresh", "R")]),
                "browser".into(),
                Source::Local,
            )
            .await?;
        // Chromium compared against this jar and saw both cookies cleared (a sign-out) ...
        let seen = store.all_cookies("personal".into()).await?;
        let head = store
            .bundle_view("personal".into(), "example.com".into())
            .await?
            .unwrap();
        // ... while another device rotated `sid`. `refresh` itself did not change.
        store
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                Stamp {
                    epoch: head.epoch,
                    node_id: head.node_id,
                },
                bundle(&[("sid", "B"), ("refresh", "R")]),
                "browser".into(),
                Source::Local,
            )
            .await?;
        let refresh = cookie("app.example.com", "refresh", "R");
        let result = store
            .apply_cookie_delta(
                "personal".into(),
                "agent".into(),
                vec![],
                vec![CookieDelete::from_cookie(&refresh)],
                seen,
                Source::Headless,
            )
            .await;
        assert!(result.unwrap_err().to_string().contains("Cookies changed"));
        assert_eq!(cookie_value(&store, "sid").await?.as_deref(), Some("B"));
        assert_eq!(cookie_value(&store, "refresh").await?.as_deref(), Some("R"));
        Ok(())
    }

    #[tokio::test]
    async fn cookie_snapshot_preserves_saved_storage_and_rejects_mixed_payloads() -> Result<()> {
        let (_dir, a, b) = pair().await?;
        let push = |base, data| {
            a.push_client_bundle(
                "personal".into(),
                "example.com".into(),
                base,
                data,
                "browser".into(),
                Source::Local,
            )
        };
        let initial = push(Stamp::root(), bundle(&[("sid", "original")])).await?;
        let base = Stamp {
            epoch: initial.epoch,
            node_id: initial.node_id,
        };
        let mut mixed = bundle(&[("sid", "unwanted")]);
        mixed.preserve_origins = true;
        assert!(push(base.clone(), mixed).await.is_err());
        let update = ClientBundle {
            preserve_origins: true,
            cookies: vec![cookie("app.example.com", "sid", "rotated")],
            ..Default::default()
        };
        assert!(push(base, update).await?.applied);
        relay(&a, &b).await?;
        for store in [&a, &b] {
            let view = store
                .bundle_view("personal".into(), "example.com".into())
                .await?
                .unwrap();
            assert_eq!(view.origins[0].local_storage["token"], "original");
            assert_eq!(view.cookies[0].value, "rotated");
        }
        Ok(())
    }

    #[tokio::test]
    async fn fast_forward_applies_whole_bundle_and_is_encrypted_at_rest() -> Result<()> {
        let (dir, a, b) = pair().await?;
        let v1 = a
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                Stamp::root(),
                bundle(&[("sid", "secret-one")]),
                "c1".into(),
                Source::Local,
            )
            .await?;
        assert_eq!((v1.epoch, v1.applied), (1, true));
        relay(&a, &b).await?;
        assert_eq!(
            cookie_value(&b, "sid").await?.as_deref(),
            Some("secret-one")
        );
        let base = Stamp {
            epoch: v1.epoch,
            node_id: v1.node_id,
        };
        let v2 = b
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                base,
                bundle(&[("sid", "secret-two")]),
                "c2".into(),
                Source::Local,
            )
            .await?;
        assert!(v2.applied && v2.conflict_id.is_none());
        relay(&b, &a).await?;
        assert_eq!(
            cookie_value(&a, "sid").await?.as_deref(),
            Some("secret-two")
        );
        assert!(a.list_conflicts(None, true).await?.is_empty());

        drop(a);
        drop(b);
        for node in ["a", "b"] {
            let raw = std::fs::read(dir.path().join(node).join("sync.sqlite3"))?;
            let wal =
                std::fs::read(dir.path().join(node).join("sync.sqlite3-wal")).unwrap_or_default();
            for hay in [&raw, &wal] {
                assert!(
                    !hay.windows(10).any(|w| w == b"secret-one"),
                    "plaintext cookie at rest on {node}"
                );
                assert!(
                    !hay.windows(10).any(|w| w == b"secret-two"),
                    "plaintext cookie at rest on {node}"
                );
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn competing_conflict_actions_have_exactly_one_winner() -> Result<()> {
        let (_dir, store, _) = pair().await?;
        let push = |value: &'static str, base| {
            store.push_client_bundle(
                "personal".into(),
                "example.com".into(),
                base,
                bundle(&[("sid", value)]),
                "browser".into(),
                Source::Local,
            )
        };
        let first = push("first", Stamp::root()).await?;
        let base = Stamp {
            epoch: first.epoch,
            node_id: first.node_id,
        };
        push("saved", base.clone()).await?;
        let id = push("current", base).await?.conflict_id.unwrap();
        let (restore, dismiss) = tokio::join!(
            store.restore_conflict(id.clone(), Principal::Control, None),
            store.dismiss_conflict(id.clone(), Principal::Control, None),
        );
        let (expected, resolution, error) = match (restore, dismiss) {
            (Ok(_), Err(error)) => ("saved", "restored", error),
            (Err(error), Ok(())) => ("current", "dismissed", error),
            _ => panic!("exactly one action must succeed"),
        };
        assert_eq!(
            crate::sync::api_err(error).0,
            axum::http::StatusCode::CONFLICT
        );
        assert_eq!(
            cookie_value(&store, "sid").await?.as_deref(),
            Some(expected)
        );
        assert_eq!(
            store.conflict(&id).await?.resolution.as_deref(),
            Some(resolution)
        );
        Ok(())
    }

    #[tokio::test]
    async fn matching_offline_restores_do_not_reopen_a_conflict() -> Result<()> {
        let (_dir, a, b) = pair().await?;
        for (store, edit) in [(&a, "saved"), (&b, "winner")] {
            store
                .push_client_bundle(
                    "personal".into(),
                    "example.com".into(),
                    Stamp::root(),
                    bundle(&[("sid", edit)]),
                    "browser".into(),
                    Source::Local,
                )
                .await?;
        }
        relay(&a, &b).await?;
        relay(&b, &a).await?;
        for store in [&a, &b] {
            let conflicts = store.list_conflicts(None, false).await?;
            assert_eq!(conflicts.len(), 1);
            let restored = store
                .restore_conflict(conflicts[0].conflict_id.clone(), Principal::Control, None)
                .await?;
            assert!(restored.applied);
            assert_eq!(restored.epoch, 2);
        }

        let mut events_a = a.subscribe_events();
        let mut events_b = b.subscribe_events();
        relay(&b, &a).await?;
        relay(&a, &b).await?;
        for (store, events) in [(&a, &mut events_a), (&b, &mut events_b)] {
            let head = store.site_heads("personal".into()).await?.remove(0);
            assert_eq!((head.epoch, head.node_id.as_str()), (2, "node-b"));
            assert_eq!(cookie_value(store, "sid").await?.as_deref(), Some("saved"));
            assert!(store.list_conflicts(None, false).await?.is_empty());
            let mut applied = 0;
            while let Ok(event) = events.try_recv() {
                assert!(!matches!(event, StoreEvent::ConflictDetected { .. }));
                if matches!(event, StoreEvent::BundleApplied { .. }) {
                    applied += 1;
                }
            }
            assert_eq!(applied, usize::from(store.node_id() == "node-a"));
        }
        // The next edit on the lower-ranked device must build on the shared version.
        a.push_client_bundle(
            "personal".into(),
            "example.com".into(),
            Stamp {
                epoch: 2,
                node_id: "node-b".into(),
            },
            bundle(&[("sid", "edited")]),
            "browser".into(),
            Source::Local,
        )
        .await?;
        relay(&a, &b).await?;
        assert_eq!(cookie_value(&b, "sid").await?.as_deref(), Some("edited"));
        assert!(b.list_conflicts(None, false).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn equal_cookies_and_origin_names_still_preserve_different_offline_documents()
    -> Result<()> {
        let (_dir, a, b) = pair().await?;
        for (store, text) in [(&a, "draft A"), (&b, "draft B")] {
            let mut edit = bundle(&[("sid", "same")]);
            edit.origins[0].local_storage = json!({ "doc": text });
            store
                .push_client_bundle(
                    "personal".into(),
                    "example.com".into(),
                    Stamp::root(),
                    edit,
                    "browser".into(),
                    Source::Local,
                )
                .await?;
        }
        relay(&a, &b).await?;
        relay(&b, &a).await?;
        for store in [&a, &b] {
            let conflicts = store.list_conflicts(None, false).await?;
            assert_eq!(conflicts.len(), 1);
            store
                .restore_conflict(conflicts[0].conflict_id.clone(), Principal::Control, None)
                .await?;
            let origin = store
                .get_origin("personal".into(), "https://app.example.com")
                .await?
                .unwrap();
            assert_eq!(origin.local_storage, json!({ "doc": "draft A" }));
        }
        Ok(())
    }

    #[tokio::test]
    async fn concurrent_offline_edits_pick_same_winner_and_stash_loser() -> Result<()> {
        let (_dir, a, b) = pair().await?;
        let v1 = a
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                Stamp::root(),
                bundle(&[("sid", "base")]),
                "c1".into(),
                Source::Local,
            )
            .await?;
        relay(&a, &b).await?;
        let base = Stamp {
            epoch: v1.epoch,
            node_id: v1.node_id.clone(),
        };
        // Both devices edit offline from the same ancestor; B edits twice (higher epoch).
        a.push_client_bundle(
            "personal".into(),
            "example.com".into(),
            base.clone(),
            bundle(&[("sid", "from-a")]),
            "c1".into(),
            Source::Local,
        )
        .await?;
        let b1 = b
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                base,
                bundle(&[("sid", "from-b1")]),
                "c2".into(),
                Source::Local,
            )
            .await?;
        b.push_client_bundle(
            "personal".into(),
            "example.com".into(),
            Stamp {
                epoch: b1.epoch,
                node_id: b1.node_id,
            },
            bundle(&[("sid", "from-b2")]),
            "c2".into(),
            Source::Local,
        )
        .await?;
        let mut a_events = a.subscribe_events();
        relay(&b, &a).await?;
        relay(&a, &b).await?;

        // Same winner everywhere, applied whole (cookie + localStorage from B's second edit).
        for s in [&a, &b] {
            assert_eq!(cookie_value(s, "sid").await?.as_deref(), Some("from-b2"));
            let o = s
                .get_origin("personal".into(), "https://app.example.com")
                .await?
                .unwrap();
            assert_eq!(o.local_storage, json!({ "token": "from-b2" }));
        }
        // Loser stashed intact on both sides as exactly one open conflict.
        for s in [&a, &b] {
            let conflicts = s.list_conflicts(Some("personal".into()), false).await?;
            assert_eq!(conflicts.len(), 1, "{conflicts:?}");
            assert_eq!(conflicts[0].node_id, "node-a");
            assert_eq!(conflicts[0].winner_node_id, "node-b");
            assert_eq!(
                conflicts[0].summary.as_ref().unwrap().cookie_names,
                vec!["sid"]
            );
        }
        let mut saw_conflict = false;
        while let Ok(ev) = a_events.try_recv() {
            saw_conflict |= matches!(ev, StoreEvent::ConflictDetected { .. });
        }
        assert!(saw_conflict);

        // Restore on A: A's stashed edit becomes the head everywhere without a new conflict.
        let id = a.list_conflicts(None, false).await?[0].conflict_id.clone();
        let restored = a
            .restore_conflict(id.clone(), Principal::Control, None)
            .await?;
        assert!(restored.applied);
        relay(&a, &b).await?;
        for s in [&a, &b] {
            assert_eq!(cookie_value(s, "sid").await?.as_deref(), Some("from-a"));
        }
        assert!(a.list_conflicts(None, false).await?.is_empty());
        assert_eq!(
            a.conflict(&id).await?.resolution.as_deref(),
            Some("restored")
        );
        // The restore records the branch in `resolves`, so B retires its copy of the same
        // conflict as superseded instead of keeping it open.
        let b_conflicts = b.list_conflicts(None, true).await?;
        assert_eq!(b_conflicts.len(), 1);
        assert_eq!(b_conflicts[0].node_id, "node-a");
        assert_eq!(b_conflicts[0].resolution.as_deref(), Some("superseded"));
        assert!(b.list_conflicts(None, false).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn stale_ancestors_are_ignored_and_epochs_tie_break_by_node() -> Result<()> {
        let (_dir, a, b) = pair().await?;
        let v1 = a
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                Stamp::root(),
                bundle(&[("sid", "one")]),
                "c".into(),
                Source::Local,
            )
            .await?;
        let v2 = a
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                Stamp {
                    epoch: v1.epoch,
                    node_id: v1.node_id.clone(),
                },
                bundle(&[("sid", "two")]),
                "c".into(),
                Source::Local,
            )
            .await?;
        relay(&a, &b).await?;
        assert_eq!(cookie_value(&b, "sid").await?.as_deref(), Some("two"));
        // Equal epochs from the same ancestor: lexicographically larger node id wins.
        let base = Stamp {
            epoch: v2.epoch,
            node_id: v2.node_id,
        };
        a.push_client_bundle(
            "personal".into(),
            "example.com".into(),
            base.clone(),
            bundle(&[("sid", "a3")]),
            "c".into(),
            Source::Local,
        )
        .await?;
        b.push_client_bundle(
            "personal".into(),
            "example.com".into(),
            base,
            bundle(&[("sid", "b3")]),
            "c".into(),
            Source::Local,
        )
        .await?;
        relay(&a, &b).await?;
        relay(&b, &a).await?;
        for s in [&a, &b] {
            assert_eq!(cookie_value(s, "sid").await?.as_deref(), Some("b3"));
            assert_eq!(s.list_conflicts(None, false).await?.len(), 1);
        }
        Ok(())
    }

    #[tokio::test]
    async fn client_bundles_reference_opfs_streamed_into_sealed_blocks() -> Result<()> {
        let (dir, a, b) = pair().await?;
        let mut file = vec![0u8; 3 * BLOCK_SIZE + 100];
        file.iter_mut()
            .enumerate()
            .for_each(|(i, b)| *b = (i % 251) as u8);
        let first = a
            .write_opfs_chunk(
                "personal".into(),
                "c".into(),
                "https://app.example.com".into(),
                "db/chat.sqlite".into(),
                0,
                file.len() as u64,
                1,
                file[..5000].to_vec(),
            )
            .await?;
        assert!(!first.complete);
        let done = a
            .write_opfs_chunk(
                "personal".into(),
                "c".into(),
                "https://app.example.com".into(),
                "db/chat.sqlite".into(),
                5000,
                file.len() as u64,
                1,
                file[5000..].to_vec(),
            )
            .await?;
        assert!(done.complete);
        // A finished upload is only a manifest until a bundle push references it.
        assert!(a.site_heads("personal".into()).await?.is_empty());
        let pushed = a
            .push_client_bundle(
                "personal".into(),
                "example.com".into(),
                Stamp::root(),
                ClientBundle {
                    preserve_origins: false,
                    preserve_session_cookies: vec![],
                    cookies: vec![cookie("app.example.com", "sid", "v1")],
                    origins: vec![],
                    opfs_manifests: vec![OpfsRef {
                        origin: "https://app.example.com".into(),
                        path: "db/chat.sqlite".into(),
                        last_modified: 1,
                        root_hash: done.root_hash.clone().expect("complete upload has a root"),
                        size: file.len() as u64,
                    }],
                },
                "c".into(),
                Source::Local,
            )
            .await?;
        assert!(pushed.applied);
        assert_eq!(
            a.read_opfs_file(
                "personal".into(),
                "https://app.example.com",
                "db/chat.sqlite"
            )
            .await?,
            file
        );
        // Blocks travel separately over P2P; emulate the block fetch then re-apply.
        let ops = a
            .ops_since(vec!["personal".into()], Default::default(), 100)
            .await?;
        for op in ops {
            if let ApplyResult::NeedsBlocks(missing) = b.apply_remote_op(op.clone()).await? {
                for h in missing {
                    b.blocks()
                        .put_block("personal", &h, &a.blocks().get_block("personal", &h)?)?;
                }
                assert!(matches!(b.apply_remote_op(op).await?, ApplyResult::Applied));
            }
        }
        assert_eq!(
            b.read_opfs_file(
                "personal".into(),
                "https://app.example.com",
                "db/chat.sqlite"
            )
            .await?,
            file
        );
        let heads = b.site_heads("personal".into()).await?;
        assert_eq!(heads.len(), 1);
        assert_eq!(heads[0].site_key, "example.com");
        for entry in std::fs::read_dir(dir.path().join("b/blocks/personal"))? {
            let bytes = std::fs::read(entry?.path())?;
            assert!(
                !file
                    .windows(64)
                    .take(10)
                    .any(|w| bytes.windows(64).any(|x| x == w))
            );
        }
        Ok(())
    }

    #[test]
    fn a_streamed_snapshot_must_have_every_declared_file() -> Result<()> {
        let origin = "https://app.example.com";
        let mut bundle: SiteBundle = serde_json::from_value(json!({
            "origins": [{"origin": origin, "opfs": [], "opfsFileCount": 1}],
            "opfsManifests": [{
                "origin": origin, "path": "empty", "lastModified": 1,
                "manifest": {"blocks": [], "totalSize": 0, "blockSize": BLOCK_SIZE,
                             "rootHash": compute_root_hash(&[], 0)}
            }]
        }))?;
        let full = bundle.clone().normalized("example.com")?;
        assert!(
            serde_json::to_value(&full)?["origins"][0]
                .get("opfsComplete")
                .is_none()
        );
        bundle.origins[0].opfs_complete = Some(true);
        assert!(bundle.clone().normalized("example.com").is_err());
        bundle.origins[0].opfs_complete = None;
        bundle.opfs_manifests.clear();
        assert!(bundle.normalized("example.com").is_err());
        Ok(())
    }

    #[test]
    fn origin_opfs_complete_round_trips() -> Result<()> {
        let complete: OriginState = serde_json::from_value(serde_json::json!({
            "origin": "https://example.com",
            "localStorage": {},
            "indexedDb": [],
            "opfs": [],
            "opfsComplete": true
        }))?;
        assert_eq!(complete.opfs_complete, Some(true));
        assert_eq!(serde_json::to_value(&complete)?["opfsComplete"], true);

        let incomplete: OriginState = serde_json::from_value(serde_json::json!({
            "origin": "https://example.com",
            "opfsComplete": false
        }))?;
        assert_eq!(incomplete.opfs_complete, Some(false));
        assert_eq!(serde_json::to_value(&incomplete)?["opfsComplete"], false);

        let legacy: OriginState = serde_json::from_value(serde_json::json!({
            "origin": "https://example.com"
        }))?;
        assert_eq!(legacy.opfs_complete, None);
        assert!(serde_json::to_value(&legacy)?.get("opfsComplete").is_none());
        Ok(())
    }

    // -- Order-independent reconciliation --------------------------------------------------------

    fn stamp(epoch: u64, node: &str) -> Stamp {
        Stamp {
            epoch,
            node_id: node.into(),
        }
    }

    /// A replicated `site_bundle` op authored by `node`.
    fn site_op(
        node: &str,
        seq: i64,
        v: &Stamp,
        parent: &Stamp,
        resolves: &[Stamp],
        tag: &str,
    ) -> SyncOp {
        let mut payload = json!({
            "siteKey": "example.com",
            "epoch": v.epoch,
            "nodeId": v.node_id,
            "parentEpoch": parent.epoch,
            "parentNodeId": parent.node_id,
            "device": node,
            "bundle": SiteBundle {
                cookies: vec![cookie("app.example.com", "sid", tag)],
                ..Default::default()
            },
        });
        if !resolves.is_empty() {
            payload["resolves"] = serde_json::to_value(resolves).unwrap();
        }
        SyncOp {
            vault_id: "personal".into(),
            origin_node: node.into(),
            origin_seq: seq,
            hlc: 1_000 + seq,
            kind: OP_SITE_BUNDLE.into(),
            item_key: "example.com".into(),
            payload,
            tombstone: false,
        }
    }

    fn permutations(n: usize) -> Vec<Vec<usize>> {
        if n == 0 {
            return vec![vec![]];
        }
        let mut out = Vec::new();
        for p in permutations(n - 1) {
            for i in 0..=p.len() {
                let mut q = p.clone();
                q.insert(i, n - 1);
                out.push(q);
            }
        }
        out
    }

    #[derive(Debug, PartialEq, Eq)]
    struct SiteState {
        head: Option<(String, u64)>,
        visible: Vec<(String, u64)>,
        open: Vec<(String, u64)>,
    }

    async fn site_state(s: &SyncStore) -> Result<SiteState> {
        let head = s
            .site_heads("personal".into())
            .await?
            .into_iter()
            .next()
            .map(|h| (h.node_id, h.epoch));
        let mut visible: Vec<_> = s
            .list_conflicts(None, false)
            .await?
            .into_iter()
            .map(|c| (c.node_id, c.epoch))
            .collect();
        visible.sort();
        let mut open: Vec<(String, u64)> = s
            .read(|db, _| {
                let mut stmt = db.prepare(
                    "SELECT node_id, epoch FROM site_conflicts WHERE resolved_at IS NULL",
                )?;
                Ok(stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .await?;
        open.sort();
        Ok(SiteState {
            head,
            visible,
            open,
        })
    }

    async fn deliver(s: &SyncStore, op: &SyncOp, as_stub: bool) -> Result<()> {
        let op = if as_stub {
            crate::sync::stub_of(op)?
        } else {
            op.clone()
        };
        let res = s.apply_remote_op(op).await?;
        assert!(matches!(res, ApplyResult::Applied), "{res:?}");
        Ok(())
    }

    /// A1 <- root, B2 <- A1, Z1 <- root. Before the fix, `Z, A, B` kept the stale A1 and
    /// `Z, B, A` dropped Z1 (the displaced head of unknown lineage).
    #[tokio::test]
    async fn reorder_probe_converges_in_every_delivery_order() -> Result<()> {
        let root = Stamp::root();
        let ops = [
            site_op("a", 1, &stamp(1, "a"), &root, &[], "a1"),
            site_op("b", 1, &stamp(2, "b"), &stamp(1, "a"), &[], "b2"),
            site_op("z", 1, &stamp(1, "z"), &root, &[], "z1"),
        ];
        let dir = tempfile::tempdir()?;
        let mut n = 0;
        // A1 also arrives as a stub (lineage only), as from a peer that compacted it.
        for a_as_stub in [false, true] {
            for order in permutations(ops.len()) {
                n += 1;
                let obs = SyncStore::open(&dir.path().join(format!("obs{n}")), "obs".into())?;
                for &i in &order {
                    deliver(&obs, &ops[i], a_as_stub && i == 0).await?;
                }
                assert_eq!(
                    site_state(&obs).await?,
                    SiteState {
                        head: Some(("b".into(), 2)),
                        visible: vec![("z".into(), 1)],
                        open: vec![("z".into(), 1)],
                    },
                    "order {order:?}, A1 as stub: {a_as_stub}"
                );
                assert_eq!(cookie_value(&obs, "sid").await?.as_deref(), Some("b2"));
            }
        }
        assert_eq!(n, 12);
        Ok(())
    }

    #[tokio::test]
    async fn a_late_parent_retires_a_stale_candidate_and_epochs_must_grow() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let obs = SyncStore::open(dir.path(), "obs".into())?;
        let root = Stamp::root();
        // X1 then X3 (whose parent X2 is unknown): X1 is kept, not silently overwritten.
        deliver(
            &obs,
            &site_op("x", 1, &stamp(1, "x"), &root, &[], "x1"),
            false,
        )
        .await?;
        let x3 = site_op("y", 1, &stamp(3, "y"), &stamp(2, "x"), &[], "x3");
        deliver(&obs, &x3, false).await?;
        assert_eq!(site_state(&obs).await?.open, vec![("x".into(), 1)]);
        assert_eq!(
            obs.missing_lineage_stamps("personal".into(), "example.com".into())
                .await?,
            vec![stamp(2, "x")]
        );
        // X2 arrives only as a stub: X1 is proven covered and superseded.
        let x2 = site_op("x", 2, &stamp(2, "x"), &stamp(1, "x"), &[], "x2");
        deliver(&obs, &x2, true).await?;
        let state = site_state(&obs).await?;
        assert_eq!(state.head, Some(("y".into(), 3)));
        assert!(state.open.is_empty());
        let all = obs.list_conflicts(None, true).await?;
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].resolution.as_deref(), Some("superseded"));
        assert!(
            obs.missing_lineage_stamps("personal".into(), "example.com".into())
                .await?
                .is_empty()
        );
        assert_eq!(
            obs.lineage_entries(
                "personal".into(),
                "example.com".into(),
                vec![stamp(2, "x"), stamp(9, "nobody")]
            )
            .await?,
            vec![BundleLineage {
                site_key: "example.com".into(),
                epoch: 2,
                node_id: "x".into(),
                parent_epoch: 1,
                parent_node_id: "x".into(),
                resolves: vec![],
            }]
        );

        // The causal invariant is enforced on full ops and stubs alike.
        let bad = site_op("w", 1, &stamp(3, "w"), &stamp(3, "y"), &[], "bad");
        assert!(obs.apply_remote_op(bad.clone()).await.is_err());
        assert!(
            obs.apply_remote_op(crate::sync::stub_of(&bad)?)
                .await
                .is_err()
        );
        let bad_resolve = site_op(
            "w",
            1,
            &stamp(4, "w"),
            &stamp(3, "y"),
            &[stamp(5, "q")],
            "bad",
        );
        assert!(obs.apply_remote_op(bad_resolve).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn lineage_entries_from_a_peer_retire_candidates() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let obs = SyncStore::open(dir.path(), "obs".into())?;
        let root = Stamp::root();
        deliver(
            &obs,
            &site_op("x", 1, &stamp(1, "x"), &root, &[], "x1"),
            false,
        )
        .await?;
        deliver(
            &obs,
            &site_op("y", 1, &stamp(3, "y"), &stamp(2, "x"), &[], "x3"),
            false,
        )
        .await?;
        assert_eq!(site_state(&obs).await?.open.len(), 1);
        let entry = BundleLineage {
            site_key: "example.com".into(),
            epoch: 2,
            node_id: "x".into(),
            parent_epoch: 1,
            parent_node_id: "x".into(),
            resolves: vec![],
        };
        let mut bad = entry.clone();
        bad.parent_epoch = 2;
        assert!(
            obs.apply_lineage_entries("personal".into(), "example.com".into(), vec![bad])
                .await
                .is_err()
        );
        assert_eq!(
            obs.apply_lineage_entries("personal".into(), "example.com".into(), vec![entry.clone()])
                .await?,
            1
        );
        assert!(site_state(&obs).await?.open.is_empty());
        assert_eq!(
            obs.apply_lineage_entries("personal".into(), "example.com".into(), vec![entry])
                .await?,
            0
        );
        Ok(())
    }

    /// Z2 is first learned without its resolve edge, so X1 stays an open candidate. Before the
    /// fix, the entry that adds the edge counted as known and never re-evaluated the site.
    #[tokio::test]
    async fn resolve_edges_for_a_known_stamp_retire_candidates() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let obs = SyncStore::open(dir.path(), "obs".into())?;
        let root = Stamp::root();
        deliver(
            &obs,
            &site_op("x", 1, &stamp(1, "x"), &root, &[], "x1"),
            false,
        )
        .await?;
        deliver(
            &obs,
            &site_op("y", 1, &stamp(3, "y"), &stamp(2, "z"), &[], "y3"),
            false,
        )
        .await?;
        let bare = BundleLineage {
            site_key: "example.com".into(),
            epoch: 2,
            node_id: "z".into(),
            parent_epoch: 0,
            parent_node_id: String::new(),
            resolves: vec![],
        };
        let apply = |entry: BundleLineage| {
            obs.apply_lineage_entries("personal".into(), "example.com".into(), vec![entry])
        };
        assert_eq!(apply(bare.clone()).await?, 1);
        assert_eq!(
            site_state(&obs).await?.open.len(),
            1,
            "Z2 on the root does not cover X1"
        );

        let resolving = BundleLineage {
            resolves: vec![stamp(1, "x")],
            ..bare.clone()
        };
        assert_eq!(apply(resolving.clone()).await?, 1, "the edge is new");
        let state = site_state(&obs).await?;
        assert_eq!(state.head, Some(("y".into(), 3)));
        assert!(
            state.open.is_empty(),
            "Z2 resolved X1, and Y3 descends from Z2"
        );
        assert_eq!(apply(resolving).await?, 0);
        assert_eq!(apply(bare).await?, 0);
        Ok(())
    }

    #[tokio::test]
    async fn a_device_switching_branches_keeps_the_branch_it_left() -> Result<()> {
        // A1 lost to Z1; A then authored A2 on top of Z1. A1 is not an ancestor of A2, so a
        // same-origin newer op must not compact or stub it away.
        let (_dir, a, b) = pair().await?;
        let push = |s: &SyncStore, base: Stamp, v: &'static str| {
            let s = s.clone();
            async move {
                s.push_client_bundle(
                    "personal".into(),
                    "example.com".into(),
                    base,
                    bundle(&[("sid", v)]),
                    "browser".into(),
                    Source::Local,
                )
                .await
            }
        };
        let a1 = push(&a, Stamp::root(), "a1").await?;
        let z = push(&b, Stamp::root(), "z1").await?;
        relay(&b, &a).await?;
        assert_eq!(a.list_conflicts(None, false).await?.len(), 1);
        let z_stamp = Stamp {
            epoch: z.epoch,
            node_id: z.node_id,
        };
        let a2 = push(&a, z_stamp, "a2").await?;
        assert!(a2.applied);
        let ops = a
            .ops_since(vec!["personal".into()], Default::default(), 100)
            .await?;
        let first = ops.iter().find(|o| o.origin_seq == 1).unwrap();
        assert_eq!(
            first.kind, OP_SITE_BUNDLE,
            "A1 is not covered by A2 and keeps its payload"
        );
        // C receives A2 before A1 and still preserves A1 as a conflict.
        let c = SyncStore::open(&_dir.path().join("c"), "node-c".into())?;
        for op in ops.iter().rev() {
            c.apply_remote_op(op.clone()).await?;
        }
        relay(&b, &c).await?;
        let conflicts = c.list_conflicts(None, false).await?;
        assert_eq!(conflicts.len(), 1, "{conflicts:?}");
        assert_eq!(
            (conflicts[0].epoch, conflicts[0].node_id.as_str()),
            (a1.epoch, "node-a")
        );
        assert_eq!(cookie_value(&c, "sid").await?.as_deref(), Some("a2"));
        Ok(())
    }

    // -- Property: delivery order never changes the outcome ---------------------------------------

    use tear_pbt::prelude::*;

    #[derive(Clone, Debug, Arbitrary)]
    struct OpSpec {
        /// Author: one of three devices.
        #[arbitrary(with = gens::u8_range(0..=2))]
        node: u8,
        /// 0 = root, k = the (k-1)-th earlier op (root if none).
        #[arbitrary(with = gens::u8_range(0..=6))]
        parent: u8,
        /// 0 = resolves nothing, k = also resolves the (k-1)-th earlier op.
        #[arbitrary(with = gens::u8_range(0..=6))]
        resolves: u8,
        /// Content id: equal ids are identical bundles (exercises duplicate hiding).
        #[arbitrary(with = gens::u8_range(0..=2))]
        content: u8,
        /// Delivered only as its compacted stub (lineage only).
        #[arbitrary(with = gens::bool_with_prob(0.3))]
        stub: bool,
    }

    #[derive(Clone, Debug, Arbitrary)]
    struct DagCase {
        #[arbitrary(with = gens::vec(OpSpec::arbitrary(), 1..=6))]
        ops: Vec<OpSpec>,
        /// Sort keys of the delivery orders to try (besides authoring order and its reverse).
        #[arbitrary(with = gens::vec(gens::vec(gens::u8_range(0..=255), 6..=6), 1..=3))]
        orders: Vec<Vec<u8>>,
    }

    struct DagOp {
        op: SyncOp,
        version: Version,
        resolves: Vec<Stamp>,
        content: u8,
        stub: bool,
    }

    fn build_dag(case: &DagCase) -> Vec<DagOp> {
        let nodes = ["a", "b", "c"];
        let mut out: Vec<DagOp> = Vec::new();
        let mut seq: HashMap<&str, i64> = HashMap::new();
        let mut own_max: HashMap<&str, u64> = HashMap::new();
        for (i, spec) in case.ops.iter().enumerate() {
            let node = nodes[spec.node as usize];
            let pick = |k: u8| (k as usize).checked_sub(1).filter(|j| *j < i);
            let parent_idx = pick(spec.parent);
            let parent = parent_idx.map_or_else(Stamp::root, |j| out[j].version.stamp.clone());
            let resolves: Vec<Stamp> = pick(spec.resolves)
                .filter(|j| Some(*j) != parent_idx)
                .map(|j| out[j].version.stamp.clone())
                .into_iter()
                .collect();
            let epoch = parent
                .epoch
                .max(*own_max.get(node).unwrap_or(&0))
                .max(resolves.iter().map(|r| r.epoch).max().unwrap_or(0))
                + 1;
            own_max.insert(node, epoch);
            let s = seq.entry(node).or_default();
            *s += 1;
            let v = stamp(epoch, node);
            out.push(DagOp {
                op: site_op(
                    node,
                    *s,
                    &v,
                    &parent,
                    &resolves,
                    &format!("content-{}", spec.content),
                ),
                version: Version { stamp: v, parent },
                resolves,
                content: spec.content,
                stub: spec.stub,
            });
        }
        out
    }

    /// The expected outcome computed from the whole DAG: the candidates are the maximal full
    /// versions under parent + resolve edges, the head is the largest, and a candidate is hidden
    /// when a larger candidate has the same parent and content.
    fn model(dag: &[DagOp]) -> SiteState {
        let index: HashMap<&Stamp, usize> = dag
            .iter()
            .enumerate()
            .map(|(i, d)| (&d.version.stamp, i))
            .collect();
        let ancestors = |i: usize| {
            let mut seen = HashSet::new();
            let mut stack = vec![i];
            while let Some(j) = stack.pop() {
                let d = &dag[j];
                for p in std::iter::once(&d.version.parent).chain(&d.resolves) {
                    if let Some(&k) = index.get(p)
                        && seen.insert(k)
                    {
                        stack.push(k);
                    }
                }
            }
            seen
        };
        let full: Vec<usize> = (0..dag.len()).filter(|&i| !dag[i].stub).collect();
        let candidates: Vec<usize> = full
            .iter()
            .copied()
            .filter(|&i| !full.iter().any(|&j| j != i && ancestors(j).contains(&i)))
            .collect();
        let head = candidates
            .iter()
            .copied()
            .max_by(|&x, &y| dag[x].version.stamp.cmp(&dag[y].version.stamp));
        let key = |i: usize| {
            (
                dag[i].version.stamp.node_id.clone(),
                dag[i].version.stamp.epoch,
            )
        };
        let mut open: Vec<_> = candidates
            .iter()
            .copied()
            .filter(|&i| Some(i) != head)
            .collect();
        let mut visible: Vec<_> = open
            .iter()
            .copied()
            .filter(|&m| {
                !candidates.iter().any(|&n| {
                    dag[n].version.stamp > dag[m].version.stamp
                        && dag[n].version.parent == dag[m].version.parent
                        && dag[n].content == dag[m].content
                })
            })
            .map(key)
            .collect();
        visible.sort();
        let mut open: Vec<_> = open.drain(..).map(key).collect();
        open.sort();
        SiteState {
            head: head.map(key),
            visible,
            open,
        }
    }

    /// Every case opens several databases. In memory the time limit per case measures sq and not
    /// the disk. The same as in tests/sync_sim.rs.
    fn sim_tmp_root() -> std::path::PathBuf {
        if let Some(dir) = std::env::var_os("SQUISHY_SIM_TMP") {
            return dir.into();
        }
        let shm = std::path::PathBuf::from("/dev/shm");
        if shm.is_dir() && tempfile::tempdir_in(&shm).is_ok() {
            return shm;
        }
        std::env::temp_dir()
    }

    #[tear_pbt::test(runs = 40, failure_dir = "none")]
    fn bundle_dag_delivery_order_never_changes_the_outcome(case: DagCase) {
        let dag = build_dag(&case);
        let expected = model(&dag);
        let n = dag.len();
        let mut orders = vec![(0..n).collect::<Vec<_>>(), (0..n).rev().collect()];
        for keys in &case.orders {
            let mut order: Vec<usize> = (0..n).collect();
            order.sort_by_key(|&i| (keys[i], i));
            orders.push(order);
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let dir = tempfile::tempdir_in(sim_tmp_root()).unwrap();
            for (k, order) in orders.iter().enumerate() {
                let obs =
                    SyncStore::open(&dir.path().join(format!("obs{k}")), "obs".into()).unwrap();
                for &i in order {
                    deliver(&obs, &dag[i].op, dag[i].stub).await.unwrap();
                }
                let got = site_state(&obs).await.unwrap();
                assert_eq!(got, expected, "delivery order {order:?}");
                if let Some((node, epoch)) = &expected.head {
                    let i = dag
                        .iter()
                        .position(|d| {
                            &d.version.stamp.node_id == node && d.version.stamp.epoch == *epoch
                        })
                        .unwrap();
                    assert_eq!(
                        cookie_value(&obs, "sid").await.unwrap(),
                        Some(format!("content-{}", dag[i].content)),
                        "head content, order {order:?}"
                    );
                }
            }
        });
    }

    #[tokio::test]
    async fn many_open_conflicts_stay_fast_and_hide_exact_duplicates() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let push = |base: Stamp, val: &str| {
            let s = store.clone();
            let val = val.to_string();
            async move {
                s.push_client_bundle(
                    "personal".into(),
                    "example.com".into(),
                    base,
                    ClientBundle {
                        cookies: vec![cookie("example.com", "sid", &val)],
                        ..Default::default()
                    },
                    "dev".into(),
                    Source::Local,
                )
                .await
            }
        };
        let root = push(Stamp::root(), "v0").await?;
        let base = Stamp {
            epoch: root.epoch,
            node_id: root.node_id,
        };
        // Seed 200 distinct conflicts off the same parent + 2 exact duplicates of "dup".
        for i in 0..200 {
            let out = push(base.clone(), &format!("unique-{i:04}-payload")).await?;
            assert!(out.applied);
        }
        push(base.clone(), "dup-exact-value").await?;
        let dup_head = push(base.clone(), "dup-exact-value").await?;
        assert!(dup_head.applied);

        // One of the two identical "dup-exact-value" versions is hidden; 200 unique versions
        // remain visible as open conflicts (head is the newer "dup-exact-value").
        let visible = store.list_conflicts(None, false).await?;
        assert_eq!(visible.len(), 200);

        // Fast-forward push on top of head must stay fast even with 201 open conflicts on disk.
        let head_stamp = Stamp {
            epoch: dup_head.epoch,
            node_id: dup_head.node_id,
        };
        let t0 = std::time::Instant::now();
        let ff = push(head_stamp, "fast-forward").await?;
        assert!(ff.applied);
        assert!(ff.conflict_id.is_none());
        let visible_after = store.list_conflicts(None, false).await?;
        // Fast-forward supersedes the newer duplicate (now an ancestor of head) and resolves its
        // hidden twin via `duplicates_of_base`, leaving the 200 unique conflicts intact.
        assert_eq!(visible_after.len(), 200);
        assert!(
            t0.elapsed() < std::time::Duration::from_secs(2),
            "reconcile + list_conflicts with 200 open conflicts took {:?}",
            t0.elapsed()
        );
        Ok(())
    }

    /// Saves the site's version again with a database manifest, without its files.
    pub(crate) fn add_manifest(
        tx: &Transaction<'_>,
        ctx: &Ctx,
        fx: &mut Effects,
        vault: &str,
        site: &str,
        hash: &str,
    ) -> Result<()> {
        let mut bundle = load_head(tx, &*ctx.keys(vault)?, vault, site)?.unwrap().bundle;
        bundle.origins[0].native_indexed_db =
            Some(json!({ "files": [{ "path": "1", "sha256": hash }] }));
        commit_bundle(tx, ctx, fx, vault, site, None, bundle, "a", Source::Local)?;
        Ok(())
    }
}
