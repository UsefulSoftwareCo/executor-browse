//! A site's IndexedDB, as desktop browsers sync it: a manifest in the site's bundle names the
//! database's files by hash, and `sq` keeps each file once under `idb_blobs`.
//!
//! A version can name files this device does not have. Browsers then get the version without that
//! database, so its sign-in still applies and the local database stays as it is.
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use anyhow::Result;
use serde_json::Value;

use crate::{
    bundles::{OriginState, SiteBundle, SiteBundleView},
    sync::SyncStore,
};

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

/// Whether every file of the database is in `dir`.
fn is_complete(dir: &Path, manifest: &Value) -> bool {
    let mut files = HashSet::new();
    file_hashes(manifest, &mut files);
    files.iter().all(|hash| dir.join(hash).is_file())
}

/// Fills in the databases that a browser's version leaves open. It has none for an origin whose
/// database it never got, so that is not a deletion, and its own database must not replace one it
/// has not seen. An emptied database has a manifest without files.
pub(crate) fn keep_unseen(dir: &Path, head: &SiteBundle, origins: &mut [OriginState]) {
    let saved: HashMap<&str, &Value> = head
        .origins
        .iter()
        .filter_map(|o| Some((o.origin.as_str(), o.native_indexed_db.as_ref()?)))
        .collect();
    for origin in origins {
        if let Some(manifest) = saved.get(origin.origin.as_str())
            && (origin.native_indexed_db.is_none() || !is_complete(dir, manifest))
        {
            origin.native_indexed_db = Some((*manifest).clone());
        }
    }
}

impl SyncStore {
    /// The site's version for a browser, without the databases this device has only in part.
    pub async fn bundle_for_browser(
        &self,
        vault: String,
        site: String,
    ) -> Result<Option<SiteBundleView>> {
        let Some(mut view) = self.bundle_view(vault, site).await? else {
            return Ok(None);
        };
        let dir = self.idb_dir();
        Ok(Some(
            tokio::task::spawn_blocking(move || {
                for origin in &mut view.origins {
                    origin.native_indexed_db.take_if(|m| !is_complete(&dir, m));
                }
                view
            })
            .await?,
        ))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::{
        bundles::{ClientBundle, Stamp},
        local_sites::tests::{Node, V, nodes, relay},
        sync::Source,
    };

    const SITE: &str = "app.test";

    fn hash(text: &str) -> String {
        blake3::hash(text.as_bytes()).to_hex().to_string()
    }

    /// A browser on `n` offers a sign-in and, if given, a database with one file.
    async fn push(n: &Node, session: &str, database: Option<&str>) -> Result<()> {
        if let Some(text) = database {
            n.0.put_idb_blob(hash(text), text.into()).await?;
        }
        let base = n.0.bundle_view(V.into(), SITE.into()).await?;
        let mut origin: OriginState =
            serde_json::from_value(json!({ "origin": "https://app.test" }))?;
        origin.native_indexed_db =
            database.map(|text| json!({ "files": [{ "path": "1", "sha256": hash(text) }] }));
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
                origins: vec![origin],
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
        let view = n.0.bundle_for_browser(V.into(), SITE.into()).await?.unwrap();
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
        relay(&a, &b).await?;
        assert_eq!(seen(&a).await?, ("one".into(), Some(hash("notes"))));
        assert_eq!(seen(&b).await?, ("one".into(), None));

        // The other browser signs in again. It knows of no database, which deletes nothing.
        push(&b, "two", None).await?;
        relay(&b, &a).await?;
        assert_eq!(seen(&a).await?, ("two".into(), Some(hash("notes"))));
        assert_eq!(seen(&b).await?, ("two".into(), None));
        Ok(())
    }

    #[tokio::test]
    async fn a_database_never_replaces_one_its_device_has_not_seen() -> Result<()> {
        let [a, b] = nodes(["a", "b"]).await?;
        push(&a, "one", Some("notes")).await?;
        relay(&a, &b).await?;
        push(&b, "two", Some("empty start")).await?;
        relay(&b, &a).await?;
        assert_eq!(seen(&a).await?, ("two".into(), Some(hash("notes"))));

        // The device that has it changes it as before.
        push(&a, "two", Some("more notes")).await?;
        assert_eq!(seen(&a).await?.1, Some(hash("more notes")));
        Ok(())
    }
}
