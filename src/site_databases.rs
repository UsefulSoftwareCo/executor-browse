//! A site's IndexedDB, as desktop browsers sync it: a manifest in the site's bundle names the
//! database's files by hash, and `sq` keeps each file once under `idb_blobs`.
//!
//! Between devices the files travel as OPFS files of the same bundle, under an origin no page can
//! have ([`store_origin`]). So a version still applies only once it is complete, an interrupted
//! transfer resumes, and a losing version keeps its files. An older `sq` stores and relays them.
//!
//! Each manifest notes the databases it was built on (`after`). When two devices change a site at
//! once, one version wins whole. If it did not touch the database, the device that did puts its own
//! back on top ([`newer_databases`]), so a sign-in elsewhere never sets a page's data back.
//!
//! A version can still name files this device does not have, for example from an older `sq` or
//! above [`MAX_SITE_BYTES`]. Browsers then get the version without that database, so its sign-in
//! still applies and the local database stays as it is. The same goes for a browser that could not
//! say what its pages wrote last. [`Missing`] remembers who does without, so its own database never
//! takes the place of one it has not seen, and is kept as a conflict once that one arrives.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
};

use anyhow::{Result, anyhow, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    blocks::{BlockStore, FileManifest},
    bundles::{OpfsEntry, OpfsRef, OriginState, SiteBundle, SiteBundleView},
    sync::{
        Ctx, OP_SITE_BUNDLE, SyncOp, SyncStore, SyncedCookie, bad_request, get_setting, set_setting,
    },
};

/// A site's databases above this size, as stored, stay on their device. A sign-in waits for the
/// files of its version, and every change sends the changed files again.
pub const MAX_SITE_BYTES: u64 = 64 * 1024 * 1024;

/// How long a version waits, without progress, for files of a database. Then it applies without.
pub const FILE_WAIT_MS: i64 = 60_000;

/// How many earlier databases a manifest notes.
const MAX_AFTER: usize = 32;

/// A manifest above this size, as JSON, stays on its device. That is about 20,000 files.
const MAX_MANIFEST_BYTES: usize = 4 * 1024 * 1024;

const OFFERED: &str = "site_databases_offered";

/// Where a bundle carries the files of its databases. Browsers refuse port 1.
fn store_origin(site: &str) -> String {
    format!("https://{site}:1")
}

/// Whether `origin` is a [`store_origin`], and not a page's.
pub(crate) fn is_store(origin: &str) -> bool {
    origin.starts_with("https://") && origin.ends_with(":1")
}

/// Adds every 64-digit hex string in `value`: how a manifest names its files.
pub(crate) fn file_hashes(value: &Value, out: &mut HashSet<String>) {
    match value {
        Value::String(s) if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) => {
            out.insert(s.to_ascii_lowercase());
        }
        Value::Array(items) => items.iter().for_each(|v| file_hashes(v, out)),
        Value::Object(map) => map.values().for_each(|v| file_hashes(v, out)),
        _ => {}
    }
}

fn digest(value: &impl serde::Serialize) -> String {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    // Shorter than a file's hash, which `file_hashes` looks for.
    blake3::hash(&bytes).to_hex()[..32].to_string()
}

/// What tells one database from another: its files, and whether it was restored on purpose.
fn id(manifest: &Value) -> String {
    digest(&(&manifest["files"], &manifest["restored"]))
}

/// Whether `manifest` was built on `other`.
fn is_after(manifest: &Value, other: &Value) -> bool {
    let other = id(other);
    manifest["after"].as_array().is_some_and(|a| a.iter().any(|v| *v == other))
}

/// Notes in a browser's new database the one it had before.
fn build_on(manifest: &mut Value, before: &Value, rest: Option<String>) {
    let mut after = vec![Value::String(id(before))];
    after.extend(before["after"].as_array().into_iter().flatten().cloned());
    after.truncate(MAX_AFTER);
    manifest["after"] = Value::Array(after);
    if let Some(rest) = rest {
        manifest["rest"] = Value::String(rest);
    }
}

/// Refuses a manifest that no browser and no `sq` makes.
pub(crate) fn validate(manifest: &Value) -> Result<()> {
    let after = manifest["after"].as_array().map_or(&[][..], Vec::as_slice);
    ensure!(
        manifest.is_object()
            && !is_too_large(manifest)
            && after.len() <= MAX_AFTER
            && after.iter().all(|v| v.as_str().is_some_and(|v| v.len() <= 64)),
        bad_request("Invalid IndexedDB manifest")
    );
    Ok(())
}

fn is_too_large(manifest: &Value) -> bool {
    struct Room(usize);
    impl std::io::Write for Room {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0 = self.0.checked_sub(data.len()).ok_or(std::io::ErrorKind::FileTooLarge)?;
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    serde_json::to_writer(Room(MAX_MANIFEST_BYTES), manifest).is_err()
}

/// Everything of a version except its databases.
fn rest(cookies: &[SyncedCookie], origins: &[OriginState], files: &[OpfsRef]) -> String {
    let origins: Vec<_> = origins
        .iter()
        .map(|o| (&o.origin, &o.local_storage, &o.indexed_db, &o.opfs))
        .collect();
    digest(&(cookies, origins, files))
}

/// A version chosen by hand replaces newer databases, too.
pub(crate) fn mark_restored(bundle: &mut SiteBundle, conflict: &str) {
    for origin in &mut bundle.origins {
        if let Some(manifest) = &mut origin.native_indexed_db {
            manifest["restored"] = Value::String(digest(&conflict));
        }
    }
}

/// `head` with the databases of `lost` that were built on the ones in `head`, or, if `first`, on
/// none where `head` has none either, and whether that is all `lost` had changed. `None` if there are none.
pub(crate) fn newer_databases(
    site: &str,
    head: &SiteBundle,
    lost: &SiteBundle,
    first: bool,
) -> Option<(SiteBundle, bool)> {
    let mut merged = head.clone();
    let (mut found, mut all) = (false, true);
    let changed = rest(&lost.cookies, &lost.origins, &lost.opfs_refs());
    for theirs in &lost.origins {
        let Some(manifest) = &theirs.native_indexed_db else {
            continue;
        };
        let ours = merged.origins.iter().position(|o| o.origin == theirs.origin);
        let Some(current) = ours.and_then(|i| merged.origins[i].native_indexed_db.as_mut()) else {
            // One from an old conflict, or built on another that is gone from `head`, stays out.
            if !first || manifest["after"].as_array().is_some_and(|a| !a.is_empty()) {
                all = false;
                continue;
            }
            all &= manifest["rest"] == changed.as_str();
            found = true;
            match ours {
                Some(i) => merged.origins[i].native_indexed_db = Some(manifest.clone()),
                None => merged.origins.push(OriginState {
                    native_indexed_db: Some(manifest.clone()),
                    ..OriginState::empty(&theirs.origin)
                }),
            }
            continue;
        };
        if is_after(manifest, current) {
            all &= manifest["rest"] == changed.as_str();
            *current = manifest.clone();
            found = true;
        } else {
            all &= id(manifest) == id(current);
        }
    }
    attach(site, &mut merged, head, &lost.opfs_manifests);
    found.then_some((merged, all))
}

/// Whether every file of the database is in `dir`.
fn is_complete(dir: &Path, manifest: &Value) -> bool {
    let mut files = HashSet::new();
    file_hashes(manifest, &mut files);
    files.iter().all(|hash| dir.join(hash).is_file())
}

/// Fills in the databases that a browser's version leaves open, and what is noted of the others.
/// It has none for an origin whose database it never got, so that is not a deletion, and its own
/// database must not replace one it has not seen. An emptied database has a manifest without files.
pub(crate) fn keep_unseen(dir: &Path, head: &SiteBundle, origins: &mut [OriginState]) {
    let saved: HashMap<&str, &Value> = head
        .origins
        .iter()
        .filter_map(|o| Some((o.origin.as_str(), o.native_indexed_db.as_ref()?)))
        .collect();
    for origin in origins {
        if let Some(manifest) = saved.get(origin.origin.as_str())
            && (origin.native_indexed_db.is_none()
                || !is_complete(dir, manifest)
                || origin.native_indexed_db.as_ref().map(id) == Some(id(manifest)))
        {
            origin.native_indexed_db = Some((*manifest).clone());
        }
    }
}

/// The files that the databases of `origins` name.
fn named_files(origins: &[OriginState]) -> HashSet<String> {
    let mut out = HashSet::new();
    for manifest in origins.iter().filter_map(|o| o.native_indexed_db.as_ref()) {
        file_hashes(manifest, &mut out);
    }
    out
}

/// What one browser does not have of a site's version. Saved, because the browser itself does not
/// know: it may come back after a restart of `sq`.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
pub(crate) struct Missing {
    /// Origins whose saved database the browser does not have. With each, its own database, if no
    /// version holds that one.
    origins: BTreeMap<String, Option<Value>>,
    /// The [`mark`] of the version that was sent to bring some of them, and their origins.
    sent: Option<(String, Vec<String>)>,
}

const MISSING: &str = "missing_databases:";

fn missing_key(vault: &str, site: &str, client: &str) -> String {
    format!("{MISSING}{vault}:{site}:{client}")
}

fn load_missing(db: &Connection, key: &str) -> Result<Missing> {
    let saved = get_setting(db, key)?;
    Ok(saved.map(|s| serde_json::from_str(&s)).transpose()?.unwrap_or_default())
}

fn save_missing(db: &Connection, key: &str, missing: &Missing) -> Result<()> {
    if missing.origins.is_empty() {
        db.execute("DELETE FROM settings WHERE key = ?1", params![key])?;
        return Ok(());
    }
    Ok(set_setting(db, key, &serde_json::to_string(missing)?)?)
}

/// Adds the files of databases that only a browser and [`Missing`] have, of one site or of all.
pub(crate) fn own_files(
    db: &Connection,
    vault: &str,
    site: Option<&str>,
    out: &mut HashSet<String>,
) -> Result<()> {
    let prefix = site.map_or(format!("{MISSING}{vault}:"), |s| missing_key(vault, s, ""));
    let mut rows = db.prepare("SELECT value FROM settings WHERE substr(key, 1, length(?1)) = ?1")?;
    for saved in rows.query_map(params![prefix], |r| r.get::<_, String>(0))? {
        let missing: Missing = serde_json::from_str(&saved?)?;
        missing.origins.values().flatten().for_each(|m| file_hashes(m, out));
    }
    Ok(())
}

pub(crate) fn forget_missing(db: &Connection, vault: &str, site: &str) -> Result<()> {
    db.execute(
        "DELETE FROM settings WHERE substr(key, 1, length(?1)) = ?1",
        params![missing_key(vault, site, "")],
    )?;
    Ok(())
}

/// Tells a version sent with these databases from the same one sent without. A browser that has
/// the latter takes the former, and names it when it builds on it.
fn mark(sent: &[(String, Value)]) -> String {
    digest(&sent.iter().map(|(origin, m)| (origin, id(m))).collect::<Vec<_>>())[..8].to_string()
}

/// A version's node as a browser names it, and the [`mark`] on it.
pub(crate) fn split_mark(node_id: &str) -> (&str, Option<&str>) {
    node_id.split_once(':').map_or((node_id, None), |(node, mark)| (node, Some(mark)))
}

/// Takes the databases out. Returns their origins.
pub(crate) fn take_databases(view: &mut SiteBundleView) -> Vec<String> {
    let origins = view.origins.iter_mut();
    origins.filter_map(|o| o.native_indexed_db.take().map(|_| o.origin.clone())).collect()
}

type Site = (String, String, String);

/// The databases each browser has, as far as it told: the ones it offered or confirmed last. One
/// that a browser has is not sent again. It would undo what pages wrote since.
#[derive(Default)]
pub(crate) struct Offered {
    /// Per `(client, vault, site)`, each origin's manifest.
    has: Mutex<HashMap<Site, HashMap<String, Value>>>,
    /// Sites a browser was asked about, by connection.
    delivering: Mutex<HashSet<(u64, String, String)>>,
    /// Sites a browser will be asked about again.
    waiting: Mutex<HashSet<(u64, String, String)>>,
    /// Held while a browser's version is saved, and while one is chosen and sent.
    pub(crate) order: tokio::sync::Mutex<()>,
}

impl Offered {
    /// A browser offers `origins`, made from `base` if that is still the saved version. Notes in
    /// each new database the one the browser had before. One that is `missing` there stays saved.
    pub(crate) fn offered(
        &self,
        client: &str,
        vault: &str,
        site: &str,
        base: Option<&SiteBundleView>,
        missing: &mut Missing,
        origins: &mut [OriginState],
    ) {
        let mut has = self.has.lock().expect("databases");
        let known = has.entry((client.into(), vault.into(), site.into())).or_default();
        for origin in origins {
            // One that is too large stays there, like one above `MAX_SITE_BYTES`.
            origin.native_indexed_db.take_if(|m| is_too_large(m));
            let Some(manifest) = &mut origin.native_indexed_db else {
                continue;
            };
            let saved = base.and_then(|b| {
                let saved = b.origins.iter().find(|o| o.origin == origin.origin)?;
                saved.native_indexed_db.as_ref()
            });
            let unseen = saved.filter(|_| missing.origins.contains_key(&origin.origin));
            let had = known.get(&origin.origin).filter(|m| !m.is_null());
            let new = had.is_none_or(|h| id(h) != id(manifest));
            let rest = base.map(|b| rest(&b.cookies, &b.origins, &b.opfs_manifests));
            match had.or(saved.filter(|_| unseen.is_none())) {
                Some(before) if id(before) == id(manifest) => *manifest = before.clone(),
                Some(before) => build_on(manifest, before, rest),
                None => {
                    if let Some(rest) = rest {
                        manifest["rest"] = Value::String(rest);
                    }
                }
            }
            known.insert(origin.origin.clone(), manifest.clone());
            let Some(saved) = unseen else {
                continue;
            };
            if id(manifest) == id(saved) || is_after(manifest, saved) {
                missing.origins.remove(&origin.origin);
                continue;
            }
            if new {
                let own = (!is_after(saved, manifest)).then(|| manifest.clone());
                missing.origins.insert(origin.origin.clone(), own);
            }
            *manifest = saved.clone();
        }
    }

    /// Leaves out the databases the browser has. Returns whether another one is left.
    pub(crate) fn leave_out_offered(&self, client: &str, view: &mut SiteBundleView) -> bool {
        let has = self.has.lock().expect("databases");
        let known = has.get(&(client.into(), view.vault_id.clone(), view.site_key.clone()));
        let mut other = false;
        for origin in &mut view.origins {
            let known = known.and_then(|k| k.get(&origin.origin));
            // One it has moved on from would set it back. A newer version follows with its own.
            origin.native_indexed_db.take_if(|m| {
                known.is_some_and(|k| !k.is_null() && (id(k) == id(m) || is_after(k, m)))
            });
            other |= origin.native_indexed_db.is_some();
        }
        other
    }

    /// The browser may have these now, or still its own. `confirmed` tells.
    pub(crate) fn sent(&self, client: &str, view: &SiteBundleView) -> Vec<(String, Value)> {
        let mut has = self.has.lock().expect("databases");
        let site = (client.into(), view.vault_id.clone(), view.site_key.clone());
        let known = has.entry(site).or_default();
        let mut sent = Vec::new();
        for origin in &view.origins {
            if let Some(manifest) = &origin.native_indexed_db {
                // Its place is taken by what comes next: an offer, or another version.
                known.insert(origin.origin.clone(), Value::Null);
                sent.push((origin.origin.clone(), manifest.clone()));
            }
        }
        sent
    }

    /// The browser applied what was `sent`. An offer it made meanwhile is newer.
    pub(crate) fn confirmed(
        &self,
        client: &str,
        vault: &str,
        site: &str,
        sent: Vec<(String, Value)>,
    ) {
        let mut has = self.has.lock().expect("databases");
        let known = has.entry((client.into(), vault.into(), site.into())).or_default();
        for (origin, manifest) in sent {
            if known.get(&origin) == Some(&Value::Null) {
                known.insert(origin, manifest);
            }
        }
    }

    /// A browser that connects may have another profile than before.
    pub(crate) fn forget(&self, client: &str) {
        self.has.lock().expect("databases").retain(|(c, _, _), _| c != client);
    }

    pub(crate) fn start_delivery(&self, conn: u64, vault: &str, site: &str) -> bool {
        let mut delivering = self.delivering.lock().expect("databases");
        delivering.insert((conn, vault.into(), site.into()))
    }

    pub(crate) fn end_delivery(&self, conn: u64, vault: &str, site: &str) {
        let mut delivering = self.delivering.lock().expect("databases");
        delivering.remove(&(conn, vault.into(), site.into()));
    }

    pub(crate) fn start_waiting(&self, conn: u64, vault: &str, site: &str) -> bool {
        let mut waiting = self.waiting.lock().expect("databases");
        waiting.insert((conn, vault.into(), site.into()))
    }

    pub(crate) fn end_waiting(&self, conn: u64, vault: &str, site: &str) {
        let mut waiting = self.waiting.lock().expect("databases");
        waiting.remove(&(conn, vault.into(), site.into()));
    }
}

/// Files ready to be part of a version, pinned until it is saved.
#[derive(Default)]
pub(crate) struct StagedFiles {
    pub(crate) files: Vec<OpfsEntry>,
    pin: Option<(Arc<Ctx>, String, String)>,
}

impl Drop for StagedFiles {
    fn drop(&mut self) {
        if let Some((ctx, vault, key)) = &self.pin {
            ctx.unpin(vault, key);
        }
    }
}

/// Replaces the database files in `bundle` by those its databases name: from the version before
/// it, or staged. Above [`MAX_SITE_BYTES`] it carries none.
pub(crate) fn attach(
    site: &str,
    bundle: &mut SiteBundle,
    head: &SiteBundle,
    staged: &[OpfsEntry],
) {
    let named = named_files(&bundle.origins);
    bundle.opfs_manifests.retain(|f| !is_store(&f.origin));
    let origin = store_origin(site);
    let mut files: HashMap<&str, &OpfsEntry> = HashMap::new();
    for f in head.opfs_manifests.iter().chain(staged) {
        if f.origin == origin && named.contains(&f.path) {
            files.insert(&f.path, f);
        }
    }
    let size: u64 = files.values().map(|f| f.manifest.total_size).sum();
    if size <= MAX_SITE_BYTES {
        bundle.opfs_manifests.extend(files.into_values().cloned());
    }
}

/// The blocks of `op` that belong to databases.
pub(crate) fn database_blocks(op: &SyncOp) -> Result<HashSet<String>> {
    Ok(database_files(op)?
        .into_iter()
        .flat_map(|f| f.manifest.blocks)
        .collect())
}

fn database_files(op: &SyncOp) -> Result<Vec<OpfsEntry>> {
    let Some(files) = op.payload.pointer("/bundle/opfsManifests") else {
        return Ok(Vec::new());
    };
    let files: Vec<OpfsEntry> = serde_json::from_value(files.clone())?;
    Ok(files.into_iter().filter(|f| is_store(&f.origin)).collect())
}

fn split(
    blocks: &BlockStore,
    vault: &str,
    data: &[u8],
    pin: impl Fn(Vec<String>),
) -> Result<FileManifest> {
    let names: Vec<String> = data
        .chunks(crate::blocks::BLOCK_SIZE)
        .map(|page| blake3::hash(page).to_hex().to_string())
        .collect();
    pin(names.clone());
    for (name, page) in names.iter().zip(data.chunks(crate::blocks::BLOCK_SIZE)) {
        blocks.put_block(vault, name, page)?;
    }
    let total_size = data.len() as u64;
    Ok(FileManifest {
        root_hash: crate::blocks::compute_root_hash(&names, total_size),
        total_size,
        block_size: crate::blocks::BLOCK_SIZE,
        blocks: names,
    })
}

impl SyncStore {
    /// Prepares the files of `origins`' databases that the site's version does not carry yet.
    pub(crate) async fn stage_databases(
        &self,
        vault: &str,
        site: &str,
        origins: &[OriginState],
    ) -> Result<StagedFiles> {
        let mut named = named_files(origins);
        if named.is_empty() {
            return Ok(StagedFiles::default());
        }
        let origin = store_origin(site);
        let mut size = 0;
        for f in self.saved_files(vault, site).await? {
            if f.origin == origin && named.remove(&f.path) {
                size += f.manifest.total_size;
            }
        }
        let dir = self.idb_dir();
        for hash in &named {
            size += std::fs::metadata(dir.join(hash)).map_or(0, |m| m.len());
        }
        if named.is_empty() || size > MAX_SITE_BYTES {
            return Ok(StagedFiles::default());
        }
        let key = format!("databases:{}", uuid::Uuid::new_v4());
        let mut staged = StagedFiles {
            files: Vec::new(),
            pin: Some((self.ctx().clone(), vault.to_string(), key.clone())),
        };
        for hash in named {
            // One that is not here is not sent. The other devices then do without its database.
            let Ok(data) = self.get_idb_blob(hash.clone()).await else {
                continue;
            };
            let (store, vault, key) = (self.clone(), vault.to_string(), key.clone());
            let manifest = tokio::task::spawn_blocking(move || {
                split(store.blocks(), &vault, &data, |names| {
                    store.pin_blocks(&vault, &key, names);
                })
            })
            .await??;
            staged.files.push(OpfsEntry {
                origin: origin.clone(),
                path: hash,
                last_modified: 0,
                manifest,
            });
        }
        Ok(staged)
    }

    /// Adds the files to versions saved before `sq` sent them, once, so another device does not
    /// have to wait for the next change on each site. Also removes files no version uses.
    pub(crate) async fn offer_saved_databases(&self) -> Result<()> {
        self.sweep_unused_databases().await?;
        if self.read(|db, _| Ok(crate::sync::get_setting(db, OFFERED)?)).await?.is_some() {
            return Ok(());
        }
        for vault in self.list_vaults().await? {
            for head in self.site_heads(vault.vault_id.clone()).await? {
                self.offer_databases(&vault.vault_id, &head.site_key).await?;
            }
        }
        self.write(|tx, _, _| Ok(crate::sync::set_setting(tx, OFFERED, "1")?)).await
    }

    async fn offer_databases(&self, vault: &str, site: &str) -> Result<()> {
        let Some((view, _)) = self.bundle_for_browser(vault.into(), site.into()).await? else {
            return Ok(());
        };
        let staged = self.stage_databases(vault, site, &view.origins).await?;
        if staged.files.is_empty() {
            return Ok(());
        }
        self.recommit_with(vault.into(), site.into(), staged).await
    }

    /// Saves the database files that `op` brought, before a browser hears of it. A file that
    /// can't be saved leaves its database out.
    pub(crate) async fn unpack_databases(&self, op: &SyncOp) {
        if op.kind != OP_SITE_BUNDLE {
            return;
        }
        for file in database_files(op).unwrap_or_default() {
            let (blocks, vault) = (self.blocks().clone(), op.vault_id.clone());
            let (hash, dir) = (file.path.clone(), self.idb_dir());
            let saved = async {
                let read = tokio::task::spawn_blocking(move || {
                    if dir.join(&hash).is_file() {
                        return Ok(None);
                    }
                    blocks.read_file(&vault, &file.manifest).map(Some)
                });
                if let Some(data) = read.await.map_err(|e| anyhow!("{e}"))?? {
                    self.put_idb_blob(file.path, data).await?;
                }
                anyhow::Ok(())
            };
            if let Err(err) = saved.await {
                eprintln!("[Executor Browse] a database file of {} was not saved: {err:#}", op.item_key);
            }
        }
    }

    /// The site's version for a browser, without the databases this device has only in part, and
    /// the origins of those.
    pub async fn bundle_for_browser(
        &self,
        vault: String,
        site: String,
    ) -> Result<Option<(SiteBundleView, Vec<String>)>> {
        let Some(mut view) = self.bundle_view(vault, site).await? else {
            return Ok(None);
        };
        let dir = self.idb_dir();
        Ok(Some(
            tokio::task::spawn_blocking(move || {
                let mut part = Vec::new();
                for origin in &mut view.origins {
                    if origin.native_indexed_db.take_if(|m| !is_complete(&dir, m)).is_some() {
                        part.push(origin.origin.clone());
                    }
                }
                (view, part)
            })
            .await?,
        ))
    }

    pub(crate) async fn missing_databases(
        &self,
        client: &str,
        vault: &str,
        site: &str,
    ) -> Result<Missing> {
        let key = missing_key(vault, site, client);
        self.read(move |db, _| load_missing(db, &key)).await
    }

    pub(crate) async fn save_missing_databases(
        &self,
        client: &str,
        vault: &str,
        site: &str,
        missing: Missing,
    ) -> Result<()> {
        let key = missing_key(vault, site, client);
        self.write(move |tx, _, _| save_missing(tx, &key, &missing)).await
    }

    /// Notes, before a version goes to `client`, the `origins` whose databases it leaves out and
    /// the databases it brings (`sent`). If the browser may already have this version without
    /// those, returns a mark for it. A browser ignores a version it has.
    pub(crate) async fn note_missing(
        &self,
        client: &str,
        vault: &str,
        site: &str,
        origins: Vec<String>,
        sent: &[(String, Value)],
    ) -> Result<Option<String>> {
        let before = self.missing_databases(client, vault, site).await?;
        let again = sent.iter().any(|(origin, _)| before.origins.contains_key(origin));
        let brings = again.then(|| {
            (mark(sent), sent.iter().map(|(origin, _)| origin.clone()).collect::<Vec<_>>())
        });
        let coming = brings.iter().flat_map(|(_, origins)| origins).cloned();
        let missing = Missing {
            origins: origins
                .into_iter()
                .chain(coming)
                .map(|o| (o.clone(), before.origins.get(&o).cloned().flatten()))
                .collect(),
            sent: brings,
        };
        let mark = missing.sent.as_ref().map(|(mark, _)| mark.clone());
        if missing != before {
            self.save_missing_databases(client, vault, site, missing).await?;
        }
        Ok(mark)
    }

    /// `client` has the version with this mark.
    pub(crate) async fn databases_arrived(
        &self,
        client: &str,
        vault: &str,
        site: &str,
        mark: &str,
    ) -> Result<()> {
        let mut missing = self.missing_databases(client, vault, site).await?;
        if let Some((_, origins)) = missing.sent.take_if(|(sent, _)| sent == mark) {
            missing.origins.retain(|origin, _| !origins.contains(origin));
            self.save_missing_databases(client, vault, site, missing).await?;
        }
        Ok(())
    }

    /// Before `client` gets the saved databases: saves its own as a version beside the current one
    /// if no version has them. The usual rule decides between the two and keeps the other. Returns
    /// `false` if files of them can't be read here. Then only the browser has them, and must keep them.
    pub(crate) async fn keep_own_databases(
        &self,
        client: &str,
        vault: &str,
        site: &str,
    ) -> Result<bool> {
        let missing = self.missing_databases(client, vault, site).await?;
        let own: Vec<OriginState> = missing
            .origins
            .into_iter()
            .filter_map(|(origin, own)| {
                Some(OriginState { native_indexed_db: Some(own?), ..OriginState::empty(&origin) })
            })
            .collect();
        if own.is_empty() {
            return Ok(true);
        }
        for hash in named_files(&own) {
            if let Err(err) = self.get_idb_blob(hash).await {
                eprintln!("[sq] a browser keeps its database of {site}: {err:#}");
                return Ok(false);
            }
        }
        let staged = self.stage_databases(vault, site, &own).await?;
        let (vault, site, client) = (vault.to_string(), site.to_string(), client.to_string());
        self.write(move |tx, ctx, fx| {
            crate::bundles::commit_beside(tx, ctx, fx, &vault, &site, &client, |head| {
                let mut bundle = head.clone();
                for theirs in &own {
                    if let Some(o) = bundle.origins.iter_mut().find(|o| o.origin == theirs.origin) {
                        o.native_indexed_db = theirs.native_indexed_db.clone();
                    }
                }
                attach(&site, &mut bundle, head, &staged.files);
                bundle
            })?;
            let key = missing_key(&vault, &site, &client);
            let mut missing = load_missing(tx, &key)?;
            missing.origins.values_mut().for_each(|own| *own = None);
            save_missing(tx, &key, &missing)
        })
        .await?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::{
        bundles::{ClientBundle, Stamp},
        agents::Principal,
        bundles::bundle_op_blocks,
        local_sites::tests::{Node, V, nodes},
        sync::{ApplyResult, JobCompletion, Source},
    };

    const SITE: &str = "app.test";

    fn hash(text: &str) -> String {
        blake3::hash(text.as_bytes()).to_hex().to_string()
    }

    #[test]
    fn a_browser_gets_a_database_only_if_it_has_another() {
        let view = |file: &str| SiteBundleView {
            vault_id: V.into(),
            site_key: SITE.into(),
            epoch: 1,
            node_id: "a".into(),
            cookies: Vec::new(),
            origins: vec![OriginState {
                native_indexed_db: Some(json!({ "files": [{ "path": "1", "sha256": file }] })),
                ..serde_json::from_value(json!({ "origin": "https://app.test" })).unwrap()
            }],
            opfs_manifests: Vec::new(),
        };
        let offered = Offered::default();
        let gets = |file: &str| offered.leave_out_offered("mac", &mut view(file));
        assert!(gets("one"));
        offered.offered("mac", V, SITE, None, &mut Missing::default(), &mut view("one").origins);
        assert!(!gets("one") && gets("two"));
        assert!(offered.leave_out_offered("other", &mut view("one")));

        // Whether one that was sent has arrived is open until the browser answers.
        let sent = offered.sent("mac", &view("two"));
        assert!(gets("one") && gets("two"));
        offered.confirmed("mac", V, SITE, sent);
        assert!(gets("one") && !gets("two"));

        // An offer made meanwhile is newer than the answer.
        let sent = offered.sent("mac", &view("three"));
        offered.offered("mac", V, SITE, None, &mut Missing::default(), &mut view("four").origins);
        offered.confirmed("mac", V, SITE, sent);
        assert!(gets("three") && !gets("four"));

        offered.forget("mac");
        assert!(gets("four"));
    }

    /// A browser on `n` offers a sign-in and, if given, a database with one file.
    async fn push(n: &Node, session: &str, database: Option<&str>) -> Result<()> {
        let base = n.0.bundle_view(V.into(), SITE.into()).await?;
        push_from(n, base, session, database).await
    }

    /// The same, made from `base`.
    async fn push_from(
        n: &Node,
        base: Option<SiteBundleView>,
        session: &str,
        database: Option<&str>,
    ) -> Result<()> {
        if let Some(text) = database {
            n.0.put_idb_blob(hash(text), text.into()).await?;
        }
        let mut origin: OriginState =
            serde_json::from_value(json!({ "origin": "https://app.test" }))?;
        origin.native_indexed_db =
            database.map(|text| json!({ "files": [{ "path": "1", "sha256": hash(text) }] }));
        let mut origins = vec![origin];
        Offered::default().offered(
            "browser", V, SITE, base.as_ref(), &mut Missing::default(), &mut origins,
        );
        n.0.push_client_bundle(
            V.into(),
            SITE.into(),
            base.map_or_else(Stamp::root, |b| Stamp {
                epoch: b.epoch,
                node_id: b.node_id,
            }),
            ClientBundle {
                cookies: vec![serde_json::from_value(json!({
                    "name": "session", "value": session, "domain": ".app.test", "path": "/",
                    "secure": true, "httpOnly": true,
                }))?],
                origins,
                ..Default::default()
            },
            "browser".into(),
            Source::Local,
        )
        .await?;
        Ok(())
    }

    /// The sign-in and database file that a browser on `n` gets.
    async fn seen(n: &Node) -> Result<(String, Option<String>)> {
        let (view, _) = n.0.bundle_for_browser(V.into(), SITE.into()).await?.unwrap();
        let mut files = HashSet::new();
        if let Some(manifest) = &view.origins[0].native_indexed_db {
            file_hashes(manifest, &mut files);
        }
        Ok((view.cookies[0].value.clone(), files.into_iter().next()))
    }

    #[tokio::test]
    async fn sign_ins_sync_both_ways_without_the_database() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        push(&a, "one", Some("notes")).await?;
        deliver_without_files(&a, &b).await?;
        assert_eq!(seen(&a).await?, ("one".into(), Some(hash("notes"))));
        assert_eq!(seen(&b).await?, ("one".into(), None));

        // The other browser signs in again. It knows of no database, which deletes nothing.
        push(&b, "two", None).await?;
        deliver_without_files(&b, &a).await?;
        assert_eq!(seen(&a).await?, ("two".into(), Some(hash("notes"))));
        assert_eq!(seen(&b).await?, ("two".into(), None));
        Ok(())
    }

    #[tokio::test]
    async fn a_database_never_replaces_one_its_device_has_not_seen() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        push(&a, "one", Some("notes")).await?;
        deliver_without_files(&a, &b).await?;
        push(&b, "two", Some("empty start")).await?;
        deliver_without_files(&b, &a).await?;
        assert_eq!(seen(&a).await?, ("two".into(), Some(hash("notes"))));

        // The device that has it changes it as before.
        push(&a, "two", Some("more notes")).await?;
        assert_eq!(seen(&a).await?.1, Some(hash("more notes")));
        Ok(())
    }

    /// Delivers what `to` lacks of `from`. With `files`, also the blocks it asks for.
    async fn deliver(from: &Node, to: &Node, files: bool) -> Result<()> {
        let have = to.0.my_cursors(vec![V.into()]).await?;
        for op in from.0.ops_since(vec![V.into()], have, 10_000).await? {
            if op.origin_node == to.0.node_id() {
                continue;
            }
            let ApplyResult::NeedsBlocks(missing) = to.0.apply_remote_op(op.clone()).await? else {
                continue;
            };
            if files {
                for hash in missing {
                    let page = from.0.blocks().get_block(V, &hash)?;
                    to.0.blocks().put_block(V, &hash, &page)?;
                }
                let done = finish(to, &op).await?;
                assert_eq!(done, JobCompletion::Applied);
            }
        }
        Ok(())
    }

    async fn finish(n: &Node, op: &SyncOp) -> Result<JobCompletion> {
        n.0.complete_transfer_job(op.vault_id.clone(), op.origin_node.clone(), op.origin_seq)
            .await
    }

    /// A minute passes on `n` without a file. Returns how many versions then applied.
    async fn stop_waiting(n: &Node) -> Result<usize> {
        n.0.write(|tx, _, _| {
            Ok(tx.execute(
                "UPDATE transfer_jobs SET progress_at = progress_at - ?1",
                [FILE_WAIT_MS],
            )?)
        })
        .await?;
        let jobs = n.0.jobs_done_waiting().await?;
        for job in &jobs {
            let (vault, node) = (job.vault_id.clone(), job.origin_node.clone());
            let done = n.0.complete_transfer_job(vault, node, job.origin_seq).await?;
            assert_eq!(done, JobCompletion::Applied);
        }
        Ok(jobs.len())
    }

    /// As from an older `sq`, or one that went offline: the versions arrive, their files do not.
    async fn deliver_without_files(from: &Node, to: &Node) -> Result<()> {
        deliver(from, to, false).await?;
        stop_waiting(to).await?;
        Ok(())
    }

    async fn last_op(n: &Node) -> Result<SyncOp> {
        let ops = n.0.ops_since(vec![V.into()], Default::default(), 10_000).await?;
        Ok(ops.into_iter().rfind(|op| op.kind == OP_SITE_BUNDLE).unwrap())
    }

    #[tokio::test]
    async fn a_database_arrives_with_its_sign_in_and_goes_back_changed() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        let large = "notes ".repeat(5000);
        push(&a, "one", Some(&large)).await?;
        deliver(&a, &b, true).await?;
        assert_eq!(seen(&b).await?, ("one".into(), Some(hash(&large))));
        assert_eq!(b.0.get_idb_blob(hash(&large)).await?, large.as_bytes());
        // Browsers and tools see no trace of how it travelled.
        let view = b.0.bundle_view(V.into(), SITE.into()).await?.unwrap();
        assert!(view.opfs_manifests.is_empty());
        assert_eq!(b.0.list_origins(V.into(), None, 10).await?.len(), 1);

        push(&b, "one", Some("changed there")).await?;
        deliver(&b, &a, true).await?;
        assert_eq!(seen(&a).await?.1, Some(hash("changed there")));
        Ok(())
    }

    #[tokio::test]
    async fn half_a_database_is_never_shown() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        push(&a, "one", Some("first")).await?;
        deliver(&a, &b, true).await?;
        let large: String = (0..5000).map(|n| format!("{n} ")).collect();
        push(&a, "two", Some(&large)).await?;
        deliver(&a, &b, false).await?;
        assert_eq!(seen(&b).await?, ("one".into(), Some(hash("first"))));

        // All but one page arrive. The rest comes later.
        let op = last_op(&a).await?;
        let pages = bundle_op_blocks(&op)?;
        for page in &pages[1..] {
            b.0.blocks().put_block(V, page, &a.0.blocks().get_block(V, page)?)?;
        }
        let done = finish(&b, &op).await?;
        assert_eq!(done, JobCompletion::NeedsBlocks(vec![pages[0].clone()]));
        assert_eq!(seen(&b).await?, ("one".into(), Some(hash("first"))));
        b.0.blocks().put_block(V, &pages[0], &a.0.blocks().get_block(V, &pages[0])?)?;
        assert_eq!(finish(&b, &op).await?, JobCompletion::Applied);
        assert_eq!(seen(&b).await?, ("two".into(), Some(hash(&large))));
        Ok(())
    }

    #[tokio::test]
    async fn a_sign_in_stops_waiting_for_files_that_do_not_come() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        push(&a, "one", Some("first")).await?;
        deliver(&a, &b, true).await?;
        push(&a, "two", Some("second")).await?;
        deliver(&a, &b, false).await?;
        assert!(b.0.jobs_done_waiting().await?.is_empty());

        assert_eq!(stop_waiting(&b).await?, 1);
        assert_eq!(seen(&b).await?, ("two".into(), None));

        // The next change brings the database again.
        push(&a, "two", Some("third")).await?;
        deliver(&a, &b, true).await?;
        assert_eq!(seen(&b).await?, ("two".into(), Some(hash("third"))));
        Ok(())
    }

    #[tokio::test]
    async fn when_both_change_one_wins_whole_and_the_other_can_be_restored() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        push(&a, "start", Some("start")).await?;
        deliver(&a, &b, true).await?;
        push(&a, "from a", Some("written on a")).await?;
        push(&b, "from b", Some("written on b")).await?;
        deliver(&a, &b, true).await?;
        deliver(&b, &a, true).await?;
        let winner = seen(&a).await?;
        assert_eq!(seen(&b).await?, winner);
        assert_eq!(winner, ("from b".into(), Some(hash("written on b"))));

        for n in [&a, &b] {
            n.0.collect_garbage_blocks(V.into()).await?;
            n.0.sweep_unused_databases().await?;
        }
        let lost = b.0.list_conflicts(Some(V.into()), false).await?;
        b.0.restore_conflict(lost[0].conflict_id.clone(), Principal::Control, None).await?;
        deliver(&b, &a, true).await?;
        for n in [&a, &b] {
            assert_eq!(seen(n).await?, ("from a".into(), Some(hash("written on a"))));
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_sign_in_elsewhere_never_sets_a_database_back() -> Result<()> {
        // At the same version, the higher name wins. The page writes on each side once.
        for writer in [0, 1] {
            let both = nodes(["a", "b"]).await?;
            let (w, other) = (&both[writer], &both[1 - writer]);
            push(&both[0], "start", Some("start")).await?;
            deliver(&both[0], &both[1], true).await?;
            // Two changes in a row, before anything arrives.
            push(w, "start", Some("draft")).await?;
            push(w, "start", Some("longer draft")).await?;
            push(other, "new", None).await?;
            push(other, "newer", None).await?;
            for _ in 0..2 {
                deliver(w, other, true).await?;
                deliver(other, w, true).await?;
            }
            assert_eq!(seen(w).await?, seen(other).await?);
            assert_eq!(seen(w).await?.1, Some(hash("longer draft")), "writer {writer}");
            if writer == 0 {
                // The other one's version won. Nothing of either is missing, so nothing is left.
                assert_eq!(seen(w).await?.0, "newer");
                for n in &both {
                    assert!(n.0.list_conflicts(Some(V.into()), false).await?.is_empty());
                }
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_first_database_survives_a_sign_in_elsewhere() -> Result<()> {
        // The higher name wins, so the first database is once in the losing version.
        for writer in [0, 1] {
            let both = nodes(["a", "b"]).await?;
            let (w, other) = (&both[writer], &both[1 - writer]);
            push(&both[0], "start", None).await?;
            deliver(&both[0], &both[1], true).await?;
            push(w, "start", Some("first")).await?;
            push(other, "new", None).await?;
            for _ in 0..2 {
                deliver(w, other, true).await?;
                deliver(other, w, true).await?;
            }
            assert_eq!(seen(w).await?, seen(other).await?);
            assert_eq!(seen(w).await?.1, Some(hash("first")), "writer {writer}");
            if writer == 0 {
                assert_eq!(seen(w).await?.0, "new");
                for n in &both {
                    assert!(n.0.list_conflicts(Some(V.into()), false).await?.is_empty());
                }
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_browsers_own_database_is_kept_only_with_all_its_files() -> Result<()> {
        let [n] = nodes(["a"]).await?;
        push(&n, "start", Some("saved")).await?;
        let own = json!({ "files": [{ "path": "1", "sha256": hash("own") }] });
        let missing = Missing {
            origins: BTreeMap::from([("https://app.test".to_string(), Some(own))]),
            sent: None,
        };
        n.0.save_missing_databases("browser", V, SITE, missing.clone()).await?;
        // Without the file, `sq` could not give it back. The browser must keep it.
        assert!(!n.0.keep_own_databases("browser", V, SITE).await?);
        assert_eq!(n.0.missing_databases("browser", V, SITE).await?, missing);
        assert!(n.0.list_conflicts(Some(V.into()), false).await?.is_empty());

        std::fs::write(n.0.idb_dir().join(hash("own")), "damaged")?;
        assert!(!n.0.keep_own_databases("browser", V, SITE).await?);
        assert_eq!(n.0.missing_databases("browser", V, SITE).await?, missing);

        n.0.put_idb_blob(hash("own"), "own".into()).await?;
        assert!(n.0.keep_own_databases("browser", V, SITE).await?);
        assert_eq!(n.0.list_conflicts(Some(V.into()), false).await?.len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn a_large_database_of_its_own_can_be_restored_here() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        push(&a, "one", Some("one")).await?;
        push(&a, "two", Some("two")).await?;
        deliver(&a, &b, true).await?;
        let large = "x".repeat(MAX_SITE_BYTES as usize + 1);
        b.0.put_idb_blob(hash(&large), large.clone().into()).await?;
        let own = json!({ "files": [{ "path": "1", "sha256": hash(&large) }] });
        let missing = Missing {
            origins: BTreeMap::from([("https://app.test".to_string(), Some(own))]),
            sent: None,
        };
        b.0.save_missing_databases("browser", V, SITE, missing).await?;
        assert!(b.0.keep_own_databases("browser", V, SITE).await?);
        assert_eq!(seen(&b).await?.1, Some(hash("two")));
        b.0.sweep_unused_databases().await?;
        let lost = b.0.list_conflicts(Some(V.into()), false).await?;
        b.0.restore_conflict(lost[0].conflict_id.clone(), Principal::Control, None).await?;
        assert_eq!(seen(&b).await?.1, Some(hash(&large)));
        Ok(())
    }

    #[tokio::test]
    async fn an_old_conflict_does_not_bring_a_first_database_back() -> Result<()> {
        let [n] = nodes(["a"]).await?;
        // Three versions of a new site. The last one wins, and the others stay as conflicts.
        push(&n, "without", None).await?;
        push_from(&n, None, "one", Some("one")).await?;
        push_from(&n, None, "two", Some("two")).await?;
        assert_eq!(seen(&n).await?, ("two".into(), Some(hash("two"))));
        let conflicts = n.0.list_conflicts(Some(V.into()), false).await?;
        assert_eq!(conflicts.len(), 2);
        let without = conflicts.iter().find(|c| c.epoch == 1).unwrap();
        n.0.restore_conflict(without.conflict_id.clone(), Principal::Control, None).await?;
        assert_eq!(seen(&n).await?, ("without".into(), None));
        push_from(&n, None, "late", None).await?;
        assert_eq!(seen(&n).await?, ("late".into(), None));
        Ok(())
    }

    #[test]
    fn a_manifest_has_limits() {
        let files = |n: usize| {
            let file = json!({ "path": "a".repeat(200), "sha256": hash("one") });
            json!({ "files": vec![file; n] })
        };
        assert!(validate(&files(1_000)).is_ok());
        assert!(validate(&files(20_000)).is_err());
        assert!(validate(&json!([])).is_err());
        let after = |n: usize| json!({ "files": [], "after": vec!["x".repeat(32); n] });
        assert!(validate(&after(MAX_AFTER)).is_ok());
        assert!(validate(&after(MAX_AFTER + 1)).is_err());
        assert!(validate(&json!({ "after": ["x".repeat(65)] })).is_err());
        assert!(validate(&json!({ "after": [1] })).is_err());
        // The sign-in of a browser with such a database still syncs.
        let mut origin = OriginState::empty("https://app.test");
        origin.native_indexed_db = Some(files(20_000));
        let mut origins = vec![origin];
        Offered::default().offered("mac", V, SITE, None, &mut Missing::default(), &mut origins);
        assert_eq!(origins[0].native_indexed_db, None);
    }

    #[test]
    fn an_older_database_does_not_reach_a_browser_that_moved_on() {
        let offered = Offered::default();
        let origins = |file: &str| {
            let mut origin: OriginState =
                serde_json::from_value(json!({ "origin": "https://app.test" })).unwrap();
            origin.native_indexed_db = Some(json!({ "files": [{ "path": "1", "sha256": file }] }));
            vec![origin]
        };
        let gets = |origins: Vec<OriginState>| {
            let mut view = SiteBundleView {
                vault_id: V.into(),
                site_key: SITE.into(),
                epoch: 1,
                node_id: "a".into(),
                cookies: Vec::new(),
                origins,
                opfs_manifests: Vec::new(),
            };
            offered.leave_out_offered("mac", &mut view)
        };
        for file in ["one", "two", "three"] {
            offered.offered("mac", V, SITE, None, &mut Missing::default(), &mut origins(file));
        }
        assert!(!gets(origins("one")) && !gets(origins("three")));
        assert!(gets(origins("from elsewhere")));
        // Unless someone chose to go back to it.
        let mut chosen = SiteBundle { origins: origins("one"), ..Default::default() };
        mark_restored(&mut chosen, "conflict");
        assert!(gets(chosen.origins));
    }

    #[tokio::test]
    async fn a_large_database_stays_and_its_sign_in_does_not() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        let large = "x".repeat(MAX_SITE_BYTES as usize + 1);
        push(&a, "one", Some(&large)).await?;
        deliver(&a, &b, false).await?;
        assert_eq!(seen(&a).await?, ("one".into(), Some(hash(&large))));
        assert_eq!(seen(&b).await?, ("one".into(), None));
        Ok(())
    }

    #[tokio::test]
    async fn a_site_kept_on_a_device_takes_no_database() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        let keep = |sites: &[&str]| crate::local_sites::LocalSites {
            google: false,
            sites: sites.iter().map(ToString::to_string).collect(),
        };
        b.0.set_local_sites(keep(&[SITE])).await?;
        push(&a, "one", Some("notes")).await?;
        deliver(&a, &b, false).await?;
        assert!(b.0.bundle_view(V.into(), SITE.into()).await?.is_none());
        assert!(b.0.jobs_done_waiting().await?.is_empty());
        // Nor does it send its own.
        push(&b, "mine", Some("my notes")).await?;
        let sent = b.0.ops_since(vec![V.into()], Default::default(), 10_000).await?;
        assert!(!serde_json::to_string(&sent)?.contains(&hash("my notes")));
        Ok(())
    }

    #[tokio::test]
    async fn databases_saved_before_are_offered_once() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        push(&a, "one", None).await?;
        // As an older version saved it: the manifest, without the files.
        a.0.put_idb_blob(hash("old notes"), b"old notes".to_vec()).await?;
        a.0.write(|tx, ctx, fx| crate::bundles::tests::add_manifest(tx, ctx, fx, V, SITE, &hash("old notes")))
            .await?;
        deliver(&a, &b, false).await?;
        assert_eq!(seen(&b).await?, ("one".into(), None));

        a.0.offer_saved_databases().await?;
        deliver(&a, &b, true).await?;
        assert_eq!(seen(&b).await?, ("one".into(), Some(hash("old notes"))));
        let before = last_op(&a).await?.origin_seq;
        a.0.offer_saved_databases().await?;
        assert_eq!(last_op(&a).await?.origin_seq, before);
        Ok(())
    }
}
