//! Sites whose sign-in stays on this device.
//!
//! The list belongs to the device and never replicates. While a site is on it, this store keeps
//! no copy of the site's cookies or storage: local writes are acknowledged and dropped, versions
//! from other devices are recorded as payload-free stubs, and turning a site on erases the copy
//! already saved. None of that is a deletion, so neither this browser nor another device signs
//! out. Bookmarks and history are not affected.

use std::collections::{BTreeSet, HashSet};

use anyhow::Result;
use rusqlite::{Connection, Transaction, params};
use serde::{Deserialize, Serialize};
use crate::site_databases::file_hashes;
use crate::sync::{
    Ctx, Effects, OP_SITE_BUNDLE, StoreEvent, SyncStore, get_setting, set_setting, site_key,
};

const SETTING: &str = "local_sites";

/// Google signs in to these together, so they stay or sync together. The country names are
/// Google's own list, https://www.google.com/supported_domains.
const GOOGLE_NAMES: &[&str] = &["youtube.com", "gmail.com", "googlemail.com", "blogger.com"];
const GOOGLE_COUNTRIES: &str = "com ad ae com.af com.ag al am co.ao com.ar as at com.au az ba \
    com.bd be bf bg com.bh bi bj com.bn com.bo com.br bs bt co.bw by com.bz ca cd cf cg ch ci \
    co.ck cl cm cn com.co co.cr com.cu cv com.cy cz de dj dk dm com.do dz com.ec ee com.eg es \
    com.et fi com.fj fm fr ga ge gg com.gh com.gi gl gm gr com.gt gy com.hk hn hr ht hu co.id ie \
    co.il im co.in iq is it je com.jm jo co.jp co.ke com.kh ki kg co.kr com.kw kz la com.lb li lk \
    co.ls lt lu lv com.ly co.ma md me mg mk ml com.mm mn com.mt mu mv mw com.mx com.my co.mz \
    com.na com.ng com.ni ne nl no com.np nr nu co.nz com.om com.pa com.pe com.pg com.ph com.pk pl \
    pn com.pr ps pt com.py com.qa ro ru rw com.sa com.sb sc se com.sg sh si sk com.sl sn so sm sr \
    st com.sv td tg co.th com.tj tl tm tn to com.tr tt com.tw co.tz com.ua co.ug co.uk com.uy \
    co.uz com.vc co.ve co.vi com.vn vu ws rs co.za co.zm co.zw cat";

fn is_google(site: &str) -> bool {
    GOOGLE_NAMES.contains(&site)
        || site
            .strip_prefix("google.")
            .is_some_and(|tld| GOOGLE_COUNTRIES.split_whitespace().any(|t| t == tld))
}

fn google_sites() -> impl Iterator<Item = String> {
    GOOGLE_COUNTRIES
        .split_whitespace()
        .map(|tld| format!("google.{tld}"))
        .chain(GOOGLE_NAMES.iter().map(ToString::to_string))
}

/// The device's choice.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSites {
    /// Google and YouTube, under all their country names.
    pub google: bool,
    /// Other sites, by registrable domain.
    #[serde(default)]
    pub sites: BTreeSet<String>,
}

impl LocalSites {
    pub fn contains(&self, site: &str) -> bool {
        self.sites.contains(site) || (self.google && is_google(site))
    }

    /// Every site key the choice covers.
    pub fn keys(&self) -> BTreeSet<String> {
        let mut keys = self.sites.clone();
        if self.google {
            keys.extend(google_sites());
        }
        keys
    }

    fn normalized(self) -> Result<Self> {
        let mut out = Self {
            google: self.google,
            sites: BTreeSet::new(),
        };
        for raw in self.sites {
            let key = site_key(&raw)
                .ok_or_else(|| crate::sync::bad_request("Enter a site such as example.com"))?;
            // The Google choice covers these as a group.
            if is_google(&key) {
                out.google = true;
            } else {
                out.sites.insert(key);
            }
        }
        Ok(out)
    }
}

fn load(db: &Connection) -> Result<Option<LocalSites>> {
    Ok(get_setting(db, SETTING)?
        .map(|raw| serde_json::from_str(&raw))
        .transpose()?)
}

impl SyncStore {
    /// Removes the database files that no saved version uses.
    pub(crate) async fn sweep_unused_databases(&self) -> Result<()> {
        let used = self
            .write(|tx, ctx, _| {
                let vaults: Vec<String> = tx
                    .prepare("SELECT DISTINCT vault_id FROM site_bundles")?
                    .query_map([], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                let mut used = HashSet::new();
                for vault in &vaults {
                    used_blobs(tx, ctx, vault, &mut used)?;
                }
                Ok(used)
            })
            .await?;
        self.sweep_idb_blobs(HashSet::new(), used).await
    }

    pub fn local_sites(&self) -> LocalSites {
        self.ctx_local_sites()
    }

    /// Loads the choice before anything can sync. A device that never chose starts with `google`.
    pub async fn init_local_sites(&self, google: bool) -> Result<()> {
        let saved = self.read(|db, _| load(db)).await?;
        let sites = saved.unwrap_or(LocalSites {
            google,
            sites: BTreeSet::new(),
        });
        // The default is not saved: only the person's own choice outlives it.
        self.apply_local_sites(sites, false).await?;
        Ok(())
    }

    /// Saves the choice and erases the saved copy of every site that now stays here. Returns the
    /// sites that may sync again.
    pub async fn set_local_sites(&self, sites: LocalSites) -> Result<BTreeSet<String>> {
        self.apply_local_sites(sites, true).await
    }

    async fn apply_local_sites(&self, sites: LocalSites, save: bool) -> Result<BTreeSet<String>> {
        let sites = sites.normalized()?;
        let (released, vaults, blobs, used) = self
            .write(move |tx, ctx, fx| {
                let before = ctx.local_sites();
                let mut blobs = HashSet::new();
                let mut erased = Vec::new();
                for vault in ctx.keyring.vault_ids() {
                    let mut any = false;
                    for site in &sites.keys() {
                        any |= erase(tx, ctx, fx, &vault, site, &mut blobs)?;
                    }
                    if any {
                        erased.push(vault);
                    }
                }
                let mut used = HashSet::new();
                if !erased.is_empty() {
                    for vault in ctx.keyring.vault_ids() {
                        used_blobs(tx, ctx, &vault, &mut used)?;
                    }
                }
                if save {
                    set_setting(tx, SETTING, &serde_json::to_string(&sites)?)?;
                }
                let released: BTreeSet<String> =
                    before.keys().difference(&sites.keys()).cloned().collect();
                fx.events.push(StoreEvent::LocalSitesChanged {
                    released: released.iter().cloned().collect(),
                });
                fx.local_sites = Some(sites);
                Ok((released, erased, blobs, used))
            })
            .await?;
        if !vaults.is_empty() {
            self.sweep_idb_blobs(blobs, used).await?;
        }
        for vault in vaults {
            self.collect_garbage_blocks_now(vault).await?;
        }
        Ok(released)
    }
}

/// Erases what `vault` holds for `site`. Op rows stay as stubs, so cursors and version history
/// remain intact and nothing reads as a deletion. Returns whether there was anything to erase.
fn erase(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    site: &str,
    blobs: &mut HashSet<String>,
) -> Result<bool> {
    let uploads = erase_uploads(tx, vault, site)?;
    crate::site_databases::own_files(tx, vault, Some(site), blobs)?;
    crate::site_databases::forget_missing(tx, vault, site)?;
    let held: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM site_bundle_lineage WHERE vault_id = ?1 AND site_key = ?2)
             OR EXISTS(SELECT 1 FROM site_bundles WHERE vault_id = ?1 AND site_key = ?2)
             OR EXISTS(SELECT 1 FROM cookies WHERE vault_id = ?1 AND site_key = ?2)
             OR EXISTS(SELECT 1 FROM origin_storage WHERE vault_id = ?1 AND site_key = ?2)",
        params![vault, site],
        |r| r.get(0),
    )?;
    if !held {
        return Ok(uploads);
    }
    for op in crate::sync::site_bundle_payloads(tx, ctx, vault, site)? {
        file_hashes(&op, blobs);
    }
    crate::bundles::site_bundle_blobs(tx, ctx, vault, site, |v| file_hashes(v, blobs))?;
    let changed = crate::sync::stub_site_ops(tx, ctx, fx, vault, site)?;
    let mut rows = 0;
    for table in [
        "site_bundles",
        "site_conflicts",
        "cookies",
        "origin_storage",
        "origin_opfs",
    ] {
        rows += tx.execute(
            &format!("DELETE FROM {table} WHERE vault_id = ?1 AND site_key = ?2"),
            params![vault, site],
        )?;
    }
    Ok(uploads || changed || rows > 0)
}

/// Erases the files of `site` that no version refers to yet: parts of an upload, and finished
/// ones. Files of unknown sites go too; a browser or peer that still needs one sends it again.
fn erase_uploads(tx: &Transaction<'_>, vault: &str, site: &str) -> Result<bool> {
    let mut rows = tx.execute(
        "DELETE FROM opfs_manifests WHERE vault_id = ?1 AND (site_key = ?2 OR site_key IS NULL)",
        params![vault, site],
    )?;
    let uploads: Vec<(String, String)> = tx
        .prepare_cached("SELECT origin, path FROM opfs_uploads WHERE vault_id = ?1")?
        .query_map(params![vault], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (origin, path) in uploads {
        if site_key(&origin).as_deref() == Some(site) {
            rows += tx.execute(
                "DELETE FROM opfs_uploads WHERE vault_id = ?1 AND origin = ?2 AND path = ?3",
                params![vault, origin, path],
            )?;
        }
    }
    Ok(rows > 0)
}

/// Adds the blobs that saved sites of `vault` use.
fn used_blobs(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    vault: &str,
    used: &mut HashSet<String>,
) -> Result<()> {
    let sites: Vec<String> = tx
        .prepare(
            "SELECT site_key FROM site_bundles WHERE vault_id = ?1
             UNION SELECT site_key FROM site_conflicts WHERE vault_id = ?1",
        )?
        .query_map(params![vault], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for site in sites {
        crate::bundles::site_bundle_blobs(tx, ctx, vault, &site, |v| file_hashes(v, used))?;
    }
    crate::site_databases::own_files(tx, vault, None, used)
}

/// The highest version of `site` this store knows of, held or not.
pub(crate) fn seen_epoch(db: &Connection, vault: &str, site: &str) -> Result<u64> {
    Ok(db.query_row(
        "SELECT COALESCE(MAX(epoch), 0) FROM site_bundle_lineage WHERE vault_id = ?1 AND site_key = ?2",
        params![vault, site],
        |r| r.get(0),
    )?)
}

pub(crate) fn stays_here(ctx: &Ctx, kind: &str, site: &str) -> bool {
    kind == OP_SITE_BUNDLE && ctx.local_sites().contains(site)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{
        bundles::{ClientBundle, OriginState, Stamp},
        sync::{ApplyResult, Cursors, OP_COMPACTED, Source, SyncedCookie},
    };
    use serde_json::json;

    pub(crate) const V: &str = "personal";

    pub(crate) struct Node(pub(crate) SyncStore, #[allow(dead_code)] tempfile::TempDir);

    /// Stores of one Identity: they share its key.
    pub(crate) async fn nodes<const N: usize>(names: [&str; N]) -> Result<[Node; N]> {
        let mut out = Vec::new();
        for name in names {
            let dir = tempfile::tempdir()?;
            out.push(Node(SyncStore::open(dir.path(), name.into())?, dir));
        }
        for i in 1..N {
            let (_, ticket) = out[0].0.create_pair_ticket(vec![V.into()], 60_000).await?;
            let peer = crate::sync::PairingPeer {
                node_id: names[i].into(),
                name: names[i].into(),
                addr_json: String::new(),
                role: "interactive".into(),
            };
            let keys = out[0]
                .0
                .accept_pairing(peer, ticket.clone())
                .await?
                .unwrap();
            let host = crate::sync::PairingPeer {
                node_id: names[0].into(),
                name: names[0].into(),
                addr_json: String::new(),
                role: "interactive".into(),
            };
            out[i].0.join_pairing(host, ticket, keys).await?;
        }
        Ok(out.try_into().map_err(|_| "count").unwrap())
    }

    async fn relay(from: &Node, to: &Node) -> Result<()> {
        let have = to.0.my_cursors(vec![V.into()]).await?;
        for op in from.0.ops_since(vec![V.into()], have, 10_000).await? {
            if op.origin_node != to.0.node_id() {
                let done = to.0.apply_remote_op(op).await?;
                assert!(!matches!(done, ApplyResult::NeedsBlocks(_)));
            }
        }
        Ok(())
    }

    async fn sign_in(n: &Node, site: &str, value: &str, base: Stamp) -> Result<Stamp> {
        let cookie: SyncedCookie = serde_json::from_value(json!({
            "name": "session", "value": value, "domain": format!(".{site}"), "path": "/",
            "secure": true, "httpOnly": true,
        }))?;
        let out =
            n.0.push_client_bundle(
                V.into(),
                site.into(),
                base,
                ClientBundle {
                    cookies: vec![cookie],
                    origins: vec![OriginState {
                        origin: format!("https://{site}"),
                        native_indexed_db: Some(json!({ "files": [{ "hash": hash(site) }] })),
                        local_storage: json!({ "secret": value }),
                        ..serde_json::from_value(json!({ "origin": format!("https://{site}") }))?
                    }],
                    ..Default::default()
                },
                "browser".into(),
                Source::Local,
            )
            .await?;
        assert!(out.applied);
        Ok(Stamp {
            epoch: out.epoch,
            node_id: out.node_id,
        })
    }

    fn hash(site: &str) -> String {
        blake3::hash(site.as_bytes()).to_hex().to_string()
    }

    async fn session(n: &Node, site: &str) -> Result<Option<String>> {
        Ok(n.0
            .bundle_view(V.into(), site.into())
            .await?
            .and_then(|b| b.cookies.into_iter().next())
            .map(|c| c.value))
    }

    fn keep(google: bool, sites: &[&str]) -> LocalSites {
        LocalSites {
            google,
            sites: sites.iter().map(ToString::to_string).collect(),
        }
    }

    #[test]
    fn google_is_one_group_under_every_name() {
        let google = keep(true, &[]);
        for site in [
            "google.com",
            "google.co.uk",
            "google.de",
            "google.com.br",
            "youtube.com",
        ] {
            assert!(google.contains(site), "{site}");
            assert!(google.keys().contains(site), "{site}");
            assert!(!keep(false, &[]).contains(site), "{site}");
        }
        // Every name is the key its cookies are filed under.
        for host in [
            "accounts.google.com",
            "accounts.google.co.jp",
            "www.youtube.com",
        ] {
            assert!(google.contains(&site_key(host).unwrap()), "{host}");
        }
        for site in google.keys() {
            assert_eq!(site_key(&site).as_ref(), Some(&site));
        }
        for site in ["notgoogle.com", "google.example", "google.com.example.org"] {
            assert!(!google.contains(site), "{site}");
        }
    }

    #[tokio::test]
    async fn choosing_normalizes_and_survives_a_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "a".into())?;
        store.init_local_sites(false).await?;
        assert_eq!(store.local_sites(), keep(false, &[]));
        // A default is not a choice, so another default can follow it.
        store.init_local_sites(true).await?;
        assert_eq!(store.local_sites(), keep(true, &[]));
        store
            .set_local_sites(keep(false, &["https://App.Bank.test/login"]))
            .await?;
        assert_eq!(store.local_sites(), keep(false, &["bank.test"]));
        assert!(
            store
                .set_local_sites(keep(false, &["not a site"]))
                .await
                .is_err()
        );
        drop(store);

        let store = SyncStore::open(dir.path(), "a".into())?;
        // The default never overrides a choice.
        store.init_local_sites(true).await?;
        assert_eq!(store.local_sites(), keep(false, &["bank.test"]));
        store.set_local_sites(keep(false, &["google.fr"])).await?;
        assert_eq!(store.local_sites(), keep(true, &[]));
        Ok(())
    }

    #[tokio::test]
    async fn keeping_a_site_erases_the_saved_copy_and_signs_nobody_out() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        for site in ["google.com", "shop.test"] {
            sign_in(&a, site, "one", Stamp::root()).await?;
            a.0.put_idb_blob(hash(site), b"blob".to_vec()).await?;
        }
        relay(&a, &b).await?;
        assert_eq!(session(&b, "google.com").await?.as_deref(), Some("one"));

        let mut live = a.0.subscribe_ops();
        a.0.init_local_sites(true).await?;
        assert_eq!(session(&a, "google.com").await?, None);
        assert_eq!(session(&a, "shop.test").await?.as_deref(), Some("one"));
        assert!(a.0.get_idb_blob(hash("google.com")).await.is_err());
        assert_eq!(a.0.get_idb_blob(hash("shop.test")).await?, b"blob");
        let held: i64 =
            a.0.read(|db, _| {
                let mut n = 0;
                for table in [
                    "cookies",
                    "origin_storage",
                    "site_bundles",
                    "site_conflicts",
                ] {
                    n += db.query_row(
                        &format!("SELECT COUNT(*) FROM {table} WHERE site_key = 'google.com'"),
                        [],
                        |r| r.get::<_, i64>(0),
                    )?;
                }
                Ok(n)
            })
            .await?;
        assert_eq!(held, 0);
        // Nothing in the log still carries it.
        let log = a.0.ops_since(vec![V.into()], Cursors::new(), 100).await?;
        assert!(
            log.iter()
                .any(|op| op.kind == OP_COMPACTED && op.item_key == "google.com")
        );
        assert!(
            !log.iter()
                .any(|op| op.item_key == "google.com" && op.payload.to_string().contains("one"))
        );
        assert!(live.try_recv().is_err());

        relay(&a, &b).await?;
        relay(&b, &a).await?;
        assert_eq!(session(&b, "google.com").await?.as_deref(), Some("one"));
        assert_eq!(session(&a, "google.com").await?, None);
        Ok(())
    }

    async fn upload(n: &Node, site: &str, from: usize, to: usize) -> Result<Option<String>> {
        let file: Vec<u8> = site.bytes().cycle().take(8192).collect();
        let path = if to == 8192 { "whole" } else { "part" };
        Ok(n.0
            .write_opfs_chunk(
                V.into(),
                "browser".into(),
                format!("https://app.{site}"),
                path.into(),
                from as u64,
                file.len() as u64,
                1,
                file[from..to].to_vec(),
            )
            .await?
            .root_hash)
    }

    /// Rows of uploads that no version refers to.
    async fn uploads(n: &Node) -> Result<(i64, i64)> {
        n.0.read(|db, _| {
            Ok(db.query_row(
                "SELECT (SELECT COUNT(*) FROM opfs_uploads), (SELECT COUNT(*) FROM opfs_manifests)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .await
    }

    fn blocks(n: &Node) -> usize {
        std::fs::read_dir(n.1.path().join("blocks").join(V)).map_or(0, |d| d.count())
    }

    async fn push_file(n: &Node, site: &str, root: String) -> Result<bool> {
        let bundle = ClientBundle {
            opfs_manifests: vec![serde_json::from_value(json!({
                "origin": format!("https://app.{site}"), "path": "whole", "size": 8192,
                "lastModified": 1, "rootHash": root,
            }))?],
            ..Default::default()
        };
        let (site, device) = (site.to_owned(), "browser".to_owned());
        let push =
            n.0.push_client_bundle(V.into(), site, Stamp::root(), bundle, device, Source::Local);
        Ok(push.await?.applied)
    }

    #[tokio::test]
    async fn unfinished_and_unused_uploads_of_a_kept_site_are_erased() -> Result<()> {
        let [a] = nodes(["a"]).await?;
        // Neither site has a saved version yet: uploads are all there is.
        upload(&a, "kept.test", 0, 4096).await?;
        upload(&a, "kept.test", 0, 8192).await?;
        upload(&a, "shop.test", 0, 4096).await?;
        let shop = upload(&a, "shop.test", 0, 8192).await?.unwrap();
        assert_eq!(uploads(&a).await?, (2, 2));
        let before = blocks(&a);

        a.0.set_local_sites(keep(false, &["kept.test"])).await?;
        assert_eq!(uploads(&a).await?, (1, 1));
        assert_eq!(blocks(&a) * 2, before);
        // The other site carries on where it was.
        assert_eq!(upload(&a, "shop.test", 4096, 4100).await?, None);
        assert!(push_file(&a, "shop.test", shop).await?);
        Ok(())
    }

    #[tokio::test]
    async fn new_uploads_of_a_kept_site_are_answered_but_not_stored() -> Result<()> {
        let [a] = nodes(["a"]).await?;
        upload(&a, "kept.test", 0, 4096).await?;
        a.0.set_local_sites(keep(false, &["kept.test"])).await?;
        // One goes on halfway, one is new.
        assert_eq!(upload(&a, "kept.test", 4096, 8191).await?, None);
        let root = upload(&a, "kept.test", 0, 8192).await?.unwrap();
        assert!(root.len() == 64 && root.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(push_file(&a, "kept.test", root.clone()).await?);
        assert_eq!((uploads(&a).await?, blocks(&a)), ((0, 0), 0));

        // Released, the made-up name is refused, so the browser uploads the file for real.
        a.0.set_local_sites(keep(false, &[])).await?;
        assert!(push_file(&a, "kept.test", root).await.is_err());
        let root = upload(&a, "kept.test", 0, 8192).await?.unwrap();
        assert!(push_file(&a, "kept.test", root).await?);
        Ok(())
    }

    #[tokio::test]
    async fn files_of_a_kept_site_from_another_device_are_not_stored() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        let root = upload(&a, "kept.test", 0, 8192).await?.unwrap();
        let (found, _) = a.0.resolve_manifests(V.into(), vec![root.clone()]).await?;
        b.0.set_local_sites(keep(false, &["kept.test"])).await?;
        for (site, held) in [("kept.test", 0), ("shop.test", 1)] {
            b.0.stage_manifest(V.into(), Some(site.into()), found[&root].clone())
                .await?;
            assert_eq!(uploads(&b).await?, (0, held));
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_kept_site_neither_leaves_nor_arrives() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        a.0.init_local_sites(true).await?;
        let mut live = a.0.subscribe_ops();
        // An older browser keeps pushing and must get an answer that moves forward.
        let first = sign_in(&a, "google.com", "mine", Stamp::root()).await?;
        let second = sign_in(&a, "google.com", "mine2", first.clone()).await?;
        assert!(second.epoch > first.epoch);
        assert!(live.try_recv().is_err());
        assert_eq!(session(&a, "google.com").await?, None);

        sign_in(&b, "google.com", "theirs", Stamp::root()).await?;
        sign_in(&b, "shop.test", "shared", Stamp::root()).await?;
        relay(&b, &a).await?;
        relay(&a, &b).await?;
        assert_eq!(session(&a, "google.com").await?, None);
        assert_eq!(session(&a, "shop.test").await?.as_deref(), Some("shared"));
        assert_eq!(session(&b, "google.com").await?.as_deref(), Some("theirs"));
        // The cursor moved past it, so it is not offered again on every connection.
        let have = a.0.my_cursors(vec![V.into()]).await?;
        assert!(b.0.ops_since(vec![V.into()], have, 100).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn a_released_site_syncs_again_and_this_devices_sign_in_wins() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        a.0.init_local_sites(true).await?;
        let mut theirs = Stamp::root();
        for value in ["b1", "b2", "b3"] {
            theirs = sign_in(&b, "google.com", value, theirs).await?;
        }
        relay(&b, &a).await?;

        let released = a.0.set_local_sites(keep(false, &[])).await?;
        assert!(released.contains("google.com") && released.contains("youtube.com"));
        // The browser still builds on what it had before the site was kept.
        let mine = sign_in(&a, "google.com", "mine", Stamp::root()).await?;
        assert!(mine.epoch > theirs.epoch);
        relay(&a, &b).await?;
        relay(&b, &a).await?;
        for n in [&a, &b] {
            assert_eq!(session(n, "google.com").await?.as_deref(), Some("mine"));
        }
        Ok(())
    }

    #[tokio::test]
    async fn conflicts_of_a_kept_site_are_erased_too() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        let base = sign_in(&a, "bank.test", "base", Stamp::root()).await?;
        relay(&a, &b).await?;
        sign_in(&a, "bank.test", "left", base.clone()).await?;
        sign_in(&b, "bank.test", "right", base).await?;
        relay(&b, &a).await?;
        assert_eq!(a.0.list_conflicts(Some(V.into()), true).await?.len(), 1);
        a.0.set_local_sites(keep(false, &["bank.test"])).await?;
        assert!(a.0.list_conflicts(Some(V.into()), true).await?.is_empty());
        relay(&a, &b).await?;
        relay(&b, &a).await?;
        assert_eq!(session(&a, "bank.test").await?, None);
        assert!(session(&b, "bank.test").await?.is_some());
        Ok(())
    }

    /// A device in the middle that keeps Google must not hide it from one that syncs it.
    #[tokio::test]
    async fn a_device_that_keeps_a_site_does_not_relay_over_the_author() -> Result<()> {
        let [mid, b, c] = nodes(["mid", "b", "c"]).await?;
        mid.0.init_local_sites(true).await?;
        let mut live = mid.0.subscribe_ops();
        sign_in(&b, "google.com", "theirs", Stamp::root()).await?;
        relay(&b, &mid).await?;
        assert!(live.try_recv().is_err());
        relay(&b, &c).await?;
        relay(&mid, &c).await?;
        assert_eq!(session(&c, "google.com").await?.as_deref(), Some("theirs"));
        Ok(())
    }
}
