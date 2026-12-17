//! Item-level replicated collections: bidirectional bookmarks and history (HLC last-writer-wins
//! with tombstones, so offline edits merge without resurrecting deletions), per-device tab
//! snapshots, and versioned Space → context metadata.

use std::collections::HashSet;

use anyhow::{Result, anyhow, ensure};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    crypto::VaultKeys,
    sync::{
        Ctx, Effects, OP_BOOKMARK, OP_HISTORY, OP_SPACE, OP_TABS, StoreEvent, SyncOp, SyncStore,
        append_op, bad_request, get_setting, now_ms, set_setting, valid_http_url,
    },
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Bookmarks,
    History,
}

impl ItemKind {
    pub fn table(self) -> &'static str {
        match self {
            ItemKind::Bookmarks => "bookmarks_items",
            ItemKind::History => "history_items",
        }
    }

    pub fn op_kind(self) -> &'static str {
        match self {
            ItemKind::Bookmarks => OP_BOOKMARK,
            ItemKind::History => OP_HISTORY,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            ItemKind::Bookmarks => "bookmarks",
            ItemKind::History => "history",
        }
    }

    fn from_op(kind: &str) -> Option<Self> {
        match kind {
            OP_BOOKMARK => Some(ItemKind::Bookmarks),
            OP_HISTORY => Some(ItemKind::History),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(default)]
    pub index: i64,
    #[serde(default)]
    pub is_folder: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_added: Option<f64>,
    /// HLC of the last write (assigned by the daemon).
    #[serde(default)]
    pub updated_at: i64,
    /// Optional client-supplied HLC alias when `updatedAt` is omitted.
    #[serde(default, skip_serializing)]
    pub hlc: Option<i64>,
    /// Device (client id) of the last write (assigned by the daemon).
    #[serde(default)]
    pub device: String,
}

impl BookmarkItem {
    fn incoming_hlc(&self) -> i64 {
        if self.updated_at > 0 {
            self.updated_at
        } else {
            self.hlc.unwrap_or(0)
        }
    }
    fn same_content(&self, other: &Self) -> bool {
        (
            &self.parent_id,
            &self.title,
            &self.url,
            &self.folder,
            self.index,
            self.is_folder,
            self.date_added,
        ) == (
            &other.parent_id,
            &other.title,
            &other.url,
            &other.folder,
            other.index,
            other.is_folder,
            other.date_added,
        )
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub last_visit_time: f64,
    #[serde(default)]
    pub visit_count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub typed_count: Option<i64>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing)]
    pub hlc: Option<i64>,
    #[serde(default)]
    pub device: String,
}

impl HistoryItem {
    fn incoming_hlc(&self) -> i64 {
        if self.updated_at > 0 {
            self.updated_at
        } else {
            self.hlc.unwrap_or(0)
        }
    }

    fn same_content(&self, other: &Self) -> bool {
        (
            &self.title,
            self.last_visit_time,
            self.visit_count,
            self.typed_count,
        ) == (
            &other.title,
            other.last_visit_time,
            other.visit_count,
            other.typed_count,
        )
    }

    /// Commutative merge: LWW for the title, max for visit counters.
    fn merged_with(mut self, older: &Self) -> Self {
        self.last_visit_time = self.last_visit_time.max(older.last_visit_time);
        self.visit_count = self.visit_count.max(older.visit_count);
        self.typed_count = match (self.typed_count, older.typed_count) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        self
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpaceMeta {
    pub space_id: String,
    pub context_id: String,
    pub vault_id: String,
    pub name: String,
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub version: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDeleteNotice {
    pub id: String,
    pub updated_at: i64,
    pub device: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemsPage {
    pub items: Vec<Value>,
    pub deletes: Vec<ItemDeleteNotice>,
    pub cursor: i64,
    pub more: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemsReceipt {
    pub upserted: usize,
    pub deleted: usize,
    pub updated_at: i64,
}

fn item_purpose(kind: ItemKind, item_id: &str) -> String {
    format!("item:{}:{item_id}", kind.name())
}

fn tomb_purpose(kind: ItemKind, item_id: &str) -> String {
    format!("tomb:{}:{item_id}", kind.name())
}

fn tabs_purpose(device: &str) -> String {
    format!("tabs:{device}")
}

fn check_text(label: &str, s: &str, max: usize) -> Result<()> {
    ensure!(
        s.len() <= max && !s.contains(char::is_control),
        bad_request(format!(
            "{label} must be at most {max} chars without control characters"
        ))
    );
    Ok(())
}

fn validate_bookmark(b: &BookmarkItem) -> Result<()> {
    ensure!(
        !b.id.trim().is_empty() && b.id.len() <= 200,
        bad_request("Bookmark id must be 1-200 chars")
    );
    check_text("Bookmark title", &b.title, 4096)?;
    if let Some(url) = &b.url {
        check_text("Bookmark url", url, 8192)?;
        ensure!(
            !url.trim().is_empty(),
            bad_request("Bookmark url must not be empty")
        );
    }
    if let Some(p) = &b.parent_id {
        check_text("Bookmark parentId", p, 200)?;
    }
    if let Some(f) = &b.folder {
        check_text("Bookmark folder", f, 4096)?;
    }
    Ok(())
}

fn validate_history(h: &HistoryItem) -> Result<()> {
    ensure!(
        valid_http_url(&h.url) && h.url.len() <= 8192,
        bad_request("History url must be http(s)")
    );
    check_text("History title", &h.title, 4096)?;
    ensure!(
        h.last_visit_time.is_finite(),
        bad_request("lastVisitTime must be finite")
    );
    Ok(())
}

/// Stored state of one item (decrypted).
enum StoredItem {
    Bookmark(BookmarkItem),
    History(HistoryItem),
}

impl StoredItem {
    fn device(&self) -> &str {
        match self {
            StoredItem::Bookmark(b) => &b.device,
            StoredItem::History(h) => &h.device,
        }
    }

    fn to_value(&self) -> Value {
        match self {
            StoredItem::Bookmark(b) => serde_json::to_value(b).unwrap_or(Value::Null),
            StoredItem::History(h) => serde_json::to_value(h).unwrap_or(Value::Null),
        }
    }
}

fn load_item(
    tx: &Connection,
    keys: &VaultKeys,
    vault: &str,
    kind: ItemKind,
    item_id: &str,
) -> Result<Option<(i64, String, StoredItem)>> {
    let row: Option<(i64, String, Vec<u8>)> = tx
        .query_row(
            &format!(
                "SELECT hlc, origin_node, item_enc FROM {} WHERE vault_id = ?1 AND item_id = ?2",
                kind.table()
            ),
            params![vault, item_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    row.map(|(hlc, node, sealed)| {
        let purpose = item_purpose(kind, item_id);
        let item = match kind {
            ItemKind::Bookmarks => StoredItem::Bookmark(keys.open_json(&purpose, &sealed)?),
            ItemKind::History => StoredItem::History(keys.open_json(&purpose, &sealed)?),
        };
        Ok((hlc, node, item))
    })
    .transpose()
}

fn load_tomb(
    tx: &Connection,
    vault: &str,
    kind: ItemKind,
    item_id: &str,
) -> Result<Option<(i64, String)>> {
    Ok(tx
        .query_row(
            "SELECT hlc, origin_node FROM item_tombstones WHERE vault_id = ?1 AND kind = ?2 AND item_id = ?3",
            params![vault, kind.name(), item_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

fn write_item(
    tx: &Transaction<'_>,
    keys: &VaultKeys,
    vault: &str,
    item_id: &str,
    item: &StoredItem,
    hlc: i64,
    origin_node: &str,
) -> Result<()> {
    let ts = now_ms();
    match item {
        StoredItem::Bookmark(b) => tx.execute(
            "INSERT INTO bookmarks_items (vault_id, item_id, item_enc, device, position, has_url, hlc, origin_node, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(vault_id, item_id) DO UPDATE SET item_enc = excluded.item_enc, device = excluded.device,
                 position = excluded.position, has_url = excluded.has_url, hlc = excluded.hlc,
                 origin_node = excluded.origin_node, updated_at = excluded.updated_at",
            params![
                vault,
                item_id,
                keys.seal_json(&item_purpose(ItemKind::Bookmarks, item_id), b)?,
                b.device,
                b.index,
                b.url.is_some() as i32,
                hlc,
                origin_node,
                ts
            ],
        )?,
        StoredItem::History(h) => tx.execute(
            "INSERT INTO history_items (vault_id, item_id, item_enc, device, last_visit_time, hlc, origin_node, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(vault_id, item_id) DO UPDATE SET item_enc = excluded.item_enc, device = excluded.device,
                 last_visit_time = excluded.last_visit_time, hlc = excluded.hlc,
                 origin_node = excluded.origin_node, updated_at = excluded.updated_at",
            params![
                vault,
                item_id,
                keys.seal_json(&item_purpose(ItemKind::History, item_id), h)?,
                h.device,
                h.last_visit_time,
                hlc,
                origin_node,
                ts
            ],
        )?,
    };
    Ok(())
}

/// Applies one item upsert under LWW `(hlc, origin_node)` with tombstone precedence. Returns
/// whether stored state changed.
#[allow(clippy::too_many_arguments)]
fn merge_upsert(
    tx: &Transaction<'_>,
    keys: &VaultKeys,
    vault: &str,
    kind: ItemKind,
    real_id: &str,
    incoming: StoredItem,
    hlc: i64,
    origin_node: &str,
) -> Result<bool> {
    let item_id = keys.index(kind.name(), real_id);
    if let Some((th, tn)) = load_tomb(tx, vault, kind, &item_id)?
        && (hlc, origin_node) <= (th, tn.as_str())
    {
        return Ok(false);
    }
    let existing = load_item(tx, keys, vault, kind, &item_id)?;
    let (result, result_hlc, result_node) = match (existing, incoming) {
        (None, inc) => (inc, hlc, origin_node.to_string()),
        (Some((eh, en, StoredItem::History(old))), StoredItem::History(new)) => {
            if (hlc, origin_node) > (eh, en.as_str()) {
                (
                    StoredItem::History(new.merged_with(&old)),
                    hlc,
                    origin_node.to_string(),
                )
            } else {
                let merged = old.clone().merged_with(&new);
                if merged.same_content(&old) {
                    return Ok(false);
                }
                (StoredItem::History(merged), eh, en)
            }
        }
        (Some((eh, en, _)), inc) => {
            if (hlc, origin_node) <= (eh, en.as_str()) {
                return Ok(false);
            }
            (inc, hlc, origin_node.to_string())
        }
    };
    write_item(tx, keys, vault, &item_id, &result, result_hlc, &result_node)?;
    tx.execute(
        "DELETE FROM item_tombstones WHERE vault_id = ?1 AND kind = ?2 AND item_id = ?3 AND hlc < ?4",
        params![vault, kind.name(), item_id, result_hlc],
    )?;
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
fn merge_delete(
    tx: &Transaction<'_>,
    keys: &VaultKeys,
    vault: &str,
    kind: ItemKind,
    real_id: &str,
    hlc: i64,
    origin_node: &str,
    device: &str,
) -> Result<bool> {
    let item_id = keys.index(kind.name(), real_id);
    if let Some((eh, en, _)) = load_item(tx, keys, vault, kind, &item_id)?
        && (eh, en.as_str()) > (hlc, origin_node)
    {
        return Ok(false);
    }
    if let Some((th, tn)) = load_tomb(tx, vault, kind, &item_id)?
        && (th, tn.as_str()) >= (hlc, origin_node)
    {
        return Ok(false);
    }
    tx.execute(
        &format!(
            "DELETE FROM {} WHERE vault_id = ?1 AND item_id = ?2",
            kind.table()
        ),
        params![vault, item_id],
    )?;
    tx.execute(
        "INSERT INTO item_tombstones (vault_id, kind, item_id, key_enc, device, hlc, origin_node)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(vault_id, kind, item_id) DO UPDATE SET key_enc = excluded.key_enc, device = excluded.device,
             hlc = excluded.hlc, origin_node = excluded.origin_node",
        params![
            vault,
            kind.name(),
            item_id,
            keys.seal(&tomb_purpose(kind, &item_id), real_id.as_bytes()),
            device,
            hlc,
            origin_node
        ],
    )?;
    Ok(true)
}

/// Local bookmark upserts/deletes. Unchanged upserts are skipped (no op, no HLC).
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_bookmarks(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    device: &str,
    upserts: Vec<BookmarkItem>,
    deletes: Vec<String>,
) -> Result<ItemsReceipt> {
    let keys = ctx.keys(vault)?;
    let (mut upserted, mut deleted) = (0, 0);
    for mut b in upserts {
        validate_bookmark(&b)?;
        let item_id = keys.index(ItemKind::Bookmarks.name(), &b.id);
        let inc_hlc = b.incoming_hlc();
        if inc_hlc > 0 {
            if let Some((th, _)) = load_tomb(tx, vault, ItemKind::Bookmarks, &item_id)?
                && inc_hlc <= th
            {
                continue;
            }
            if let Some((eh, _, _)) = load_item(tx, &keys, vault, ItemKind::Bookmarks, &item_id)?
                && inc_hlc <= eh
            {
                continue;
            }
        }
        if let Some((_, _, StoredItem::Bookmark(old))) =
            load_item(tx, &keys, vault, ItemKind::Bookmarks, &item_id)?
            && old.same_content(&b)
        {
            continue;
        }
        let hlc = ctx.hlc.next();
        b.updated_at = hlc;
        b.device = device.to_string();
        let id = b.id.clone();
        append_op(
            tx,
            ctx,
            fx,
            vault,
            OP_BOOKMARK,
            &id,
            json!({ "item": b }),
            false,
            hlc,
        )?;
        if merge_upsert(
            tx,
            &keys,
            vault,
            ItemKind::Bookmarks,
            &id,
            StoredItem::Bookmark(b),
            hlc,
            &ctx.node_id,
        )? {
            upserted += 1;
        }
    }
    for id in deletes {
        ensure!(
            !id.trim().is_empty() && id.len() <= 200,
            bad_request("Bookmark id must be 1-200 chars")
        );
        let item_id = keys.index(ItemKind::Bookmarks.name(), &id);
        if load_item(tx, &keys, vault, ItemKind::Bookmarks, &item_id)?.is_none() {
            continue;
        }
        let hlc = ctx.hlc.next();
        append_op(
            tx,
            ctx,
            fx,
            vault,
            OP_BOOKMARK,
            &id,
            json!({ "device": device }),
            true,
            hlc,
        )?;
        merge_delete(
            tx,
            &keys,
            vault,
            ItemKind::Bookmarks,
            &id,
            hlc,
            &ctx.node_id,
            device,
        )?;
        deleted += 1;
    }
    if upserted + deleted > 0 {
        fx.events.push(StoreEvent::ItemsChanged {
            vault_id: vault.to_string(),
            kind: ItemKind::Bookmarks,
        });
    }
    Ok(ItemsReceipt {
        upserted,
        deleted,
        updated_at: now_ms(),
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn write_history(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    device: &str,
    upserts: Vec<HistoryItem>,
    deletes: Vec<String>,
) -> Result<ItemsReceipt> {
    let keys = ctx.keys(vault)?;
    let (mut upserted, mut deleted) = (0, 0);
    for mut h in upserts {
        validate_history(&h)?;
        let item_id = keys.index(ItemKind::History.name(), &h.url);
        let inc_hlc = h.incoming_hlc();
        if inc_hlc > 0 {
            if let Some((th, _)) = load_tomb(tx, vault, ItemKind::History, &item_id)?
                && inc_hlc <= th
            {
                continue;
            }
            if let Some((eh, _, _)) = load_item(tx, &keys, vault, ItemKind::History, &item_id)?
                && inc_hlc <= eh
            {
                continue;
            }
        }
        if let Some((_, _, StoredItem::History(old))) =
            load_item(tx, &keys, vault, ItemKind::History, &item_id)?
            && old.same_content(&h)
        {
            continue;
        }
        let hlc = ctx.hlc.next();
        h.updated_at = hlc;
        h.device = device.to_string();
        let url = h.url.clone();
        append_op(
            tx,
            ctx,
            fx,
            vault,
            OP_HISTORY,
            &url,
            json!({ "item": h }),
            false,
            hlc,
        )?;
        if merge_upsert(
            tx,
            &keys,
            vault,
            ItemKind::History,
            &url,
            StoredItem::History(h),
            hlc,
            &ctx.node_id,
        )? {
            upserted += 1;
        }
    }
    for url in deletes {
        ensure!(url.len() <= 8192, bad_request("History url too long"));
        let item_id = keys.index(ItemKind::History.name(), &url);
        if load_item(tx, &keys, vault, ItemKind::History, &item_id)?.is_none() {
            continue;
        }
        let hlc = ctx.hlc.next();
        append_op(
            tx,
            ctx,
            fx,
            vault,
            OP_HISTORY,
            &url,
            json!({ "device": device }),
            true,
            hlc,
        )?;
        merge_delete(
            tx,
            &keys,
            vault,
            ItemKind::History,
            &url,
            hlc,
            &ctx.node_id,
            device,
        )?;
        deleted += 1;
    }
    if upserted + deleted > 0 {
        fx.events.push(StoreEvent::ItemsChanged {
            vault_id: vault.to_string(),
            kind: ItemKind::History,
        });
    }
    Ok(ItemsReceipt {
        upserted,
        deleted,
        updated_at: now_ms(),
    })
}

fn all_items(
    tx: &Connection,
    keys: &VaultKeys,
    vault: &str,
    kind: ItemKind,
) -> Result<Vec<(i64, StoredItem)>> {
    let mut stmt = tx.prepare(&format!(
        "SELECT item_id, hlc, item_enc FROM {} WHERE vault_id = ?1",
        kind.table()
    ))?;
    let rows = stmt
        .query_map(params![vault], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Vec<u8>>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(|(id, hlc, sealed)| {
            let purpose = item_purpose(kind, &id);
            Ok((
                hlc,
                match kind {
                    ItemKind::Bookmarks => StoredItem::Bookmark(keys.open_json(&purpose, &sealed)?),
                    ItemKind::History => StoredItem::History(keys.open_json(&purpose, &sealed)?),
                },
            ))
        })
        .collect()
}

pub(crate) fn apply_item_op(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    op: &SyncOp,
) -> Result<()> {
    let kind = ItemKind::from_op(&op.kind).ok_or_else(|| anyhow!("Not an item op"))?;
    let keys = ctx.keys(&op.vault_id)?;
    let changed = if op.tombstone {
        let device = op.payload["device"]
            .as_str()
            .unwrap_or(&op.origin_node)
            .to_string();
        merge_delete(
            tx,
            &keys,
            &op.vault_id,
            kind,
            &op.item_key,
            op.hlc,
            &op.origin_node,
            &device,
        )?
    } else {
        let item = op
            .payload
            .get("item")
            .cloned()
            .ok_or_else(|| anyhow!("Item op without item"))?;
        let stored = match kind {
            ItemKind::Bookmarks => {
                let b: BookmarkItem = serde_json::from_value(item)?;
                validate_bookmark(&b)?;
                ensure!(b.id == op.item_key, bad_request("Bookmark op key mismatch"));
                StoredItem::Bookmark(b)
            }
            ItemKind::History => {
                let h: HistoryItem = serde_json::from_value(item)?;
                validate_history(&h)?;
                ensure!(h.url == op.item_key, bad_request("History op key mismatch"));
                StoredItem::History(h)
            }
        };
        merge_upsert(
            tx,
            &keys,
            &op.vault_id,
            kind,
            &op.item_key,
            stored,
            op.hlc,
            &op.origin_node,
        )?
    };
    if changed {
        fx.events.push(StoreEvent::ItemsChanged {
            vault_id: op.vault_id.clone(),
            kind,
        });
    }
    Ok(())
}

/// Re-authors items and tombstones last written by `node` as this node's own ops (same HLC), so
/// they remain replicable once `node`'s ops are scrubbed.
pub(crate) fn reauthor_items_from(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    node: &str,
) -> Result<()> {
    let keys = ctx.keys(vault)?;
    for kind in [ItemKind::Bookmarks, ItemKind::History] {
        let rows: Vec<(String, i64, Vec<u8>)> = {
            let mut stmt = tx.prepare(&format!(
                "SELECT item_id, hlc, item_enc FROM {} WHERE vault_id = ?1 AND origin_node = ?2",
                kind.table()
            ))?;
            stmt.query_map(params![vault, node], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<rusqlite::Result<_>>()?
        };
        for (item_id, hlc, sealed) in rows {
            let purpose = item_purpose(kind, &item_id);
            let (key, payload) = match kind {
                ItemKind::Bookmarks => {
                    let b: BookmarkItem = keys.open_json(&purpose, &sealed)?;
                    (b.id.clone(), json!({ "item": b }))
                }
                ItemKind::History => {
                    let h: HistoryItem = keys.open_json(&purpose, &sealed)?;
                    (h.url.clone(), json!({ "item": h }))
                }
            };
            append_op(
                tx,
                ctx,
                fx,
                vault,
                kind.op_kind(),
                &key,
                payload,
                false,
                hlc,
            )?;
            tx.execute(
                &format!(
                    "UPDATE {} SET origin_node = ?3 WHERE vault_id = ?1 AND item_id = ?2",
                    kind.table()
                ),
                params![vault, item_id, ctx.node_id],
            )?;
        }
        let tombs: Vec<(String, Vec<u8>, String, i64)> = {
            let mut stmt = tx.prepare(
                "SELECT item_id, key_enc, device, hlc FROM item_tombstones WHERE vault_id = ?1 AND kind = ?2 AND origin_node = ?3",
            )?;
            stmt.query_map(params![vault, kind.name(), node], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<rusqlite::Result<_>>()?
        };
        for (item_id, key_enc, device, hlc) in tombs {
            let key = String::from_utf8(keys.open(&tomb_purpose(kind, &item_id), &key_enc)?)?;
            append_op(
                tx,
                ctx,
                fx,
                vault,
                kind.op_kind(),
                &key,
                json!({ "device": device }),
                true,
                hlc,
            )?;
            tx.execute(
                "UPDATE item_tombstones SET origin_node = ?4 WHERE vault_id = ?1 AND kind = ?2 AND item_id = ?3",
                params![vault, kind.name(), item_id, ctx.node_id],
            )?;
        }
    }
    let tab_devices: Vec<(String, i64, Vec<u8>)> = {
        let mut stmt =
            tx.prepare("SELECT device, hlc, tabs_enc FROM tabs_snapshots WHERE vault_id = ?1 AND origin_node = ?2")?;
        stmt.query_map(params![vault, node], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<rusqlite::Result<_>>()?
    };
    for (device, hlc, sealed) in tab_devices {
        let tabs: Vec<Value> = keys.open_json(&tabs_purpose(&device), &sealed)?;
        append_op(
            tx,
            ctx,
            fx,
            vault,
            OP_TABS,
            &device,
            json!({ "device": device, "tabs": tabs }),
            false,
            hlc,
        )?;
        tx.execute(
            "UPDATE tabs_snapshots SET origin_node = ?3 WHERE vault_id = ?1 AND device = ?2",
            params![vault, device, ctx.node_id],
        )?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------------------------

fn sanitize_tabs(tabs: Vec<Value>) -> Vec<Value> {
    tabs.into_iter()
        .filter(|t| {
            t.get("url")
                .and_then(Value::as_str)
                .is_some_and(valid_http_url)
        })
        .take(5000)
        .collect()
}

pub(crate) fn write_tabs_snapshot(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    vault: &str,
    device: &str,
    tabs: Vec<Value>,
) -> Result<usize> {
    let keys = ctx.keys(vault)?;
    let tabs = sanitize_tabs(tabs);
    let existing: Option<Vec<u8>> = tx
        .query_row(
            "SELECT tabs_enc FROM tabs_snapshots WHERE vault_id = ?1 AND device = ?2",
            params![vault, device],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(sealed) = existing
        && keys.open_json::<Vec<Value>>(&tabs_purpose(device), &sealed)? == tabs
    {
        return Ok(tabs.len());
    }
    let hlc = ctx.hlc.next();
    append_op(
        tx,
        ctx,
        fx,
        vault,
        OP_TABS,
        device,
        json!({ "device": device, "tabs": tabs }),
        false,
        hlc,
    )?;
    store_tabs(tx, &keys, vault, device, &tabs, hlc, &ctx.node_id)?;
    Ok(tabs.len())
}

fn store_tabs(
    tx: &Transaction<'_>,
    keys: &VaultKeys,
    vault: &str,
    device: &str,
    tabs: &[Value],
    hlc: i64,
    origin_node: &str,
) -> Result<()> {
    tx.execute(
        "INSERT INTO tabs_snapshots (vault_id, device, tabs_enc, tab_count, hlc, origin_node, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(vault_id, device) DO UPDATE SET tabs_enc = excluded.tabs_enc, tab_count = excluded.tab_count,
             hlc = excluded.hlc, origin_node = excluded.origin_node, updated_at = excluded.updated_at",
        params![vault, device, keys.seal_json(&tabs_purpose(device), &tabs)?, tabs.len(), hlc, origin_node, hlc],
    )?;
    Ok(())
}

pub(crate) fn apply_tabs_op(tx: &Transaction<'_>, ctx: &Ctx, op: &SyncOp) -> Result<()> {
    let keys = ctx.keys(&op.vault_id)?;
    let device = op.item_key.clone();
    let existing: Option<(i64, String)> = tx
        .query_row(
            "SELECT hlc, origin_node FROM tabs_snapshots WHERE vault_id = ?1 AND device = ?2",
            params![op.vault_id, device],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if existing.is_some_and(|(h, n)| (h, n.as_str()) >= (op.hlc, op.origin_node.as_str())) {
        return Ok(());
    }
    let tabs: Vec<Value> = op
        .payload
        .get("tabs")
        .cloned()
        .map(serde_json::from_value)
        .transpose()?
        .unwrap_or_default();
    store_tabs(
        tx,
        &keys,
        &op.vault_id,
        &device,
        &sanitize_tabs(tabs),
        op.hlc,
        &op.origin_node,
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Space metadata
// ---------------------------------------------------------------------------------------------

fn validate_space(s: &SpaceMeta) -> Result<()> {
    ensure!(
        !s.space_id.is_empty() && s.space_id.len() <= 200,
        bad_request("spaceId must be 1-200 chars")
    );
    ensure!(
        !s.context_id.is_empty() && s.context_id.len() <= 200,
        bad_request("contextId must be 1-200 chars")
    );
    check_text("Space name", &s.name, 200)?;
    check_text("Space icon", &s.icon, 2048)?;
    check_text("Space color", &s.color, 64)?;
    Ok(())
}

fn load_space(tx: &Connection, space_id: &str) -> Result<Option<(SpaceMeta, i64, String)>> {
    Ok(tx
        .query_row(
            "SELECT space_id, context_id, vault_id, name, icon, color, version, updated_at, deleted, hlc, origin_node
             FROM space_metadata WHERE space_id = ?1",
            params![space_id],
            |r| {
                Ok((
                    SpaceMeta {
                        space_id: r.get(0)?,
                        context_id: r.get(1)?,
                        vault_id: r.get(2)?,
                        name: r.get(3)?,
                        icon: r.get(4)?,
                        color: r.get(5)?,
                        version: r.get(6)?,
                        updated_at: r.get(7)?,
                        deleted: r.get::<_, i32>(8)? != 0,
                    },
                    r.get(9)?,
                    r.get(10)?,
                ))
            },
        )
        .optional()?)
}

fn store_space(tx: &Transaction<'_>, s: &SpaceMeta, hlc: i64, origin_node: &str) -> Result<()> {
    tx.execute(
        "INSERT INTO space_metadata (space_id, context_id, vault_id, name, icon, color, version, updated_at, hlc, origin_node, deleted)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(space_id) DO UPDATE SET context_id = excluded.context_id, vault_id = excluded.vault_id,
             name = excluded.name, icon = excluded.icon, color = excluded.color, version = excluded.version,
             updated_at = excluded.updated_at, hlc = excluded.hlc, origin_node = excluded.origin_node,
             deleted = excluded.deleted",
        params![
            s.space_id,
            s.context_id,
            s.vault_id,
            s.name,
            s.icon,
            s.color,
            s.version,
            s.updated_at,
            hlc,
            origin_node,
            s.deleted as i32
        ],
    )?;
    let cur: i64 = get_setting(tx, "space_version")?
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    set_setting(tx, "space_version", &(cur + 1).to_string())?;
    Ok(())
}

pub(crate) fn write_spaces(
    tx: &Transaction<'_>,
    ctx: &Ctx,
    fx: &mut Effects,
    spaces: Vec<SpaceMeta>,
    allowed_vaults: Option<&[String]>,
) -> Result<usize> {
    let mut changed_vaults = Vec::new();
    for mut s in spaces {
        validate_space(&s)?;
        ctx.keys(&s.vault_id)?;
        if let Some(allowed) = allowed_vaults {
            ensure!(
                allowed.contains(&s.vault_id),
                crate::sync::forbidden(format!("Client is not bound to vault '{}'", s.vault_id))
            );
        }
        let existing = load_space(tx, &s.space_id)?;
        if let Some((old, _, _)) = &existing
            && (
                &old.context_id,
                &old.vault_id,
                &old.name,
                &old.icon,
                &old.color,
                old.deleted,
            ) == (
                &s.context_id,
                &s.vault_id,
                &s.name,
                &s.icon,
                &s.color,
                s.deleted,
            )
        {
            continue;
        }
        if let Some((old, _, _)) = &existing
            && old.vault_id != s.vault_id
        {
            // Moving a Space between vaults: tombstone it in the old vault for its peers.
            let mut gone = old.clone();
            gone.deleted = true;
            gone.version += 1;
            let hlc = ctx.hlc.next();
            append_op(
                tx,
                ctx,
                fx,
                &old.vault_id,
                OP_SPACE,
                &old.space_id,
                serde_json::to_value(&gone)?,
                true,
                hlc,
            )?;
            changed_vaults.push(old.vault_id.clone());
        }
        s.version = existing
            .as_ref()
            .map(|(o, _, _)| o.version)
            .unwrap_or(0)
            .max(s.version)
            + 1;
        let hlc = ctx.hlc.next();
        s.updated_at = hlc;
        append_op(
            tx,
            ctx,
            fx,
            &s.vault_id,
            OP_SPACE,
            &s.space_id,
            serde_json::to_value(&s)?,
            s.deleted,
            hlc,
        )?;
        store_space(tx, &s, hlc, &ctx.node_id)?;
        if !s.deleted {
            tx.execute(
                "INSERT INTO context_bindings (context_id, vault_id, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(context_id) DO UPDATE SET vault_id = excluded.vault_id, updated_at = excluded.updated_at",
                params![s.context_id, s.vault_id, now_ms()],
            )?;
        }
        changed_vaults.push(s.vault_id.clone());
    }
    changed_vaults.sort();
    changed_vaults.dedup();
    let n = changed_vaults.len();
    for vault_id in changed_vaults {
        fx.events.push(StoreEvent::SpacesChanged { vault_id });
    }
    Ok(n)
}

pub(crate) fn apply_space_op(tx: &Transaction<'_>, fx: &mut Effects, op: &SyncOp) -> Result<()> {
    let s: SpaceMeta = serde_json::from_value(op.payload.clone())?;
    validate_space(&s)?;
    ensure!(
        s.space_id == op.item_key,
        bad_request("Space op key mismatch")
    );
    if s.vault_id != op.vault_id {
        return Ok(());
    }
    if let Some((old, h, n)) = load_space(tx, &s.space_id)?
        && (old.version, h, n.as_str()) >= (s.version, op.hlc, op.origin_node.as_str())
    {
        return Ok(());
    }
    store_space(tx, &s, op.hlc, &op.origin_node)?;
    fx.events.push(StoreEvent::SpacesChanged {
        vault_id: op.vault_id.clone(),
    });
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Async API
// ---------------------------------------------------------------------------------------------

fn matches_q(q: &Option<String>, fields: &[Option<&str>]) -> bool {
    let Some(q) = q else { return true };
    let q = q.to_lowercase();
    fields
        .iter()
        .flatten()
        .any(|f| f.to_lowercase().contains(&q))
}

impl SyncStore {
    pub async fn apply_bookmarks_delta(
        &self,
        vault: String,
        device: String,
        upserts: Vec<BookmarkItem>,
        deletes: Vec<String>,
    ) -> Result<ItemsReceipt> {
        self.write(move |tx, ctx, fx| {
            write_bookmarks(tx, ctx, fx, &vault, &device, upserts, deletes)
        })
        .await
    }

    pub async fn apply_history_delta(
        &self,
        vault: String,
        device: String,
        upserts: Vec<HistoryItem>,
        deletes: Vec<String>,
    ) -> Result<ItemsReceipt> {
        self.write(move |tx, ctx, fx| write_history(tx, ctx, fx, &vault, &device, upserts, deletes))
            .await
    }

    /// Items and deletions with HLC greater than `cursor`, excluding writes made by
    /// `exclude_device` (echo guard), paged on whole-HLC boundaries.
    pub async fn items_since(
        &self,
        vault: String,
        kind: ItemKind,
        cursor: i64,
        exclude_device: Option<String>,
        limit: usize,
    ) -> Result<ItemsPage> {
        let limit = limit.clamp(1, 5000);
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let table = kind.table();
            let boundary: Option<i64> = db
                .query_row(
                    &format!(
                        "SELECT hlc FROM (SELECT hlc FROM {table} WHERE vault_id = ?1 AND hlc > ?2
                         UNION ALL SELECT hlc FROM item_tombstones WHERE vault_id = ?1 AND kind = ?3 AND hlc > ?2)
                         ORDER BY hlc LIMIT 1 OFFSET ?4"
                    ),
                    params![vault, cursor, kind.name(), (limit - 1) as i64],
                    |r| r.get(0),
                )
                .optional()?;
            let upper = boundary.unwrap_or(i64::MAX);
            let mut items = Vec::new();
            let mut max_hlc = cursor;
            let mut stmt = db.prepare(&format!(
                "SELECT item_id, hlc, item_enc FROM {table} WHERE vault_id = ?1 AND hlc > ?2 AND hlc <= ?3 ORDER BY hlc"
            ))?;
            for row in stmt.query_map(params![vault, cursor, upper], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, Vec<u8>>(2)?))
            })? {
                let (id, hlc, sealed) = row?;
                max_hlc = max_hlc.max(hlc);
                let purpose = item_purpose(kind, &id);
                let item = match kind {
                    ItemKind::Bookmarks => StoredItem::Bookmark(keys.open_json(&purpose, &sealed)?),
                    ItemKind::History => StoredItem::History(keys.open_json(&purpose, &sealed)?),
                };
                if exclude_device.as_deref() != Some(item.device()) {
                    items.push(item.to_value());
                }
            }
            let mut deletes = Vec::new();
            let mut stmt = db.prepare(
                "SELECT item_id, key_enc, device, hlc FROM item_tombstones
                 WHERE vault_id = ?1 AND kind = ?2 AND hlc > ?3 AND hlc <= ?4 ORDER BY hlc",
            )?;
            for row in stmt.query_map(params![vault, kind.name(), cursor, upper], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?))
            })? {
                let (id, key_enc, device, hlc) = row?;
                max_hlc = max_hlc.max(hlc);
                if exclude_device.as_deref() == Some(device.as_str()) {
                    continue;
                }
                deletes.push(ItemDeleteNotice {
                    id: String::from_utf8(keys.open(&tomb_purpose(kind, &id), &key_enc)?)?,
                    updated_at: hlc,
                    device,
                });
            }
            let more = boundary.is_some_and(|b| {
                db.query_row(
                    &format!(
                        "SELECT EXISTS(SELECT 1 FROM {table} WHERE vault_id = ?1 AND hlc > ?2)
                             OR EXISTS(SELECT 1 FROM item_tombstones WHERE vault_id = ?1 AND kind = ?3 AND hlc > ?2)"
                    ),
                    params![vault, b, kind.name()],
                    |r| r.get::<_, bool>(0),
                )
                .unwrap_or(false)
            });
            Ok(ItemsPage {
                items,
                deletes,
                cursor: max_hlc,
                more,
            })
        })
        .await
    }

    /// Full item listing for CLI / MCP.
    pub async fn list_items(
        &self,
        vault: String,
        kind: ItemKind,
        q: Option<String>,
        limit: usize,
    ) -> Result<Vec<Value>> {
        let limit = limit.clamp(1, 5000);
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let mut items = all_items(db, &keys, &vault, kind)?;
            items.sort_by_key(|(hlc, _)| std::cmp::Reverse(*hlc));
            Ok(items
                .into_iter()
                .filter(|(_, i)| match i {
                    StoredItem::Bookmark(b) => {
                        matches_q(&q, &[Some(&b.title), b.url.as_deref(), b.folder.as_deref()])
                    }
                    StoredItem::History(h) => matches_q(&q, &[Some(&h.title), Some(&h.url)]),
                })
                .take(limit)
                .map(|(_, i)| i.to_value())
                .collect())
        })
        .await
    }

    pub async fn write_client_tabs(
        &self,
        vault: String,
        device: String,
        tabs: Vec<Value>,
    ) -> Result<usize> {
        self.write(move |tx, ctx, fx| write_tabs_snapshot(tx, ctx, fx, &vault, &device, tabs))
            .await
    }

    /// Last synced tabs from every device in the vault, kept after a device goes away.
    ///
    /// `live_devices` holds the client ids attached to this daemon right now and bound to
    /// `vault`. Only those rows are `live`. Rows this daemon received from a device that has
    /// since detached are `offline`. Rows a paired peer forwarded are `remote`: a reachable
    /// peer says nothing about whether the browser behind it is still open.
    pub async fn synced_tabs(
        &self,
        vault: String,
        q: Option<String>,
        live_devices: HashSet<String>,
    ) -> Result<Vec<Value>> {
        self.read(move |db, ctx| {
            let keys = ctx.keys(&vault)?;
            let mut stmt = db.prepare(
                "SELECT device, tabs_enc, origin_node, updated_at FROM tabs_snapshots WHERE vault_id = ?1
                 ORDER BY updated_at DESC, device",
            )?;
            let rows = stmt
                .query_map(params![vault], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut out = Vec::new();
            for (device, sealed, node, updated_at) in rows {
                let local = node == ctx.node_id;
                let live = local && live_devices.contains(&device);
                let status = match (live, local) {
                    (true, _) => "live",
                    (false, true) => "offline",
                    (false, false) => "remote",
                };
                for mut t in keys.open_json::<Vec<Value>>(&tabs_purpose(&device), &sealed)? {
                    let title = t
                        .get("title")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let url = t.get("url").and_then(Value::as_str).map(ToOwned::to_owned);
                    if !matches_q(&q, &[title.as_deref(), url.as_deref()]) {
                        continue;
                    }
                    if let Some(obj) = t.as_object_mut() {
                        obj.insert("device".into(), json!(device));
                        obj.insert("nodeId".into(), json!(node));
                        obj.insert("syncedAt".into(), json!(updated_at));
                        obj.insert("live".into(), json!(live));
                        obj.insert("status".into(), json!(status));
                        if live {
                            obj.remove("lastSeenAt");
                        } else {
                            // A device's global last_seen_at can reflect another Identity.
                            obj.insert("lastSeenAt".into(), json!(updated_at));
                        }
                    }
                    out.push(t);
                }
            }
            Ok(out)
        })
        .await
    }

    pub async fn put_spaces(
        &self,
        spaces: Vec<SpaceMeta>,
        allowed: Option<Vec<String>>,
    ) -> Result<usize> {
        self.write(move |tx, ctx, fx| write_spaces(tx, ctx, fx, spaces, allowed.as_deref()))
            .await
    }

    /// `(space_version, spaces)` for the given vaults (tombstoned Spaces included so clients can
    /// remove them).
    pub async fn list_spaces(&self, vaults: Vec<String>) -> Result<(i64, Vec<SpaceMeta>)> {
        self.read(move |db, _| {
            let version: i64 = get_setting(db, "space_version")?
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            let mut stmt = db.prepare("SELECT space_id FROM space_metadata ORDER BY space_id")?;
            let ids = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut out = Vec::new();
            for id in ids {
                if let Some((s, _, _)) = load_space(db, &id)?
                    && vaults.contains(&s.vault_id)
                {
                    out.push(s);
                }
            }
            Ok((version, out))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::ApplyResult;

    async fn relay(from: &SyncStore, to: &SyncStore) -> Result<()> {
        for op in from
            .ops_since(vec!["personal".into()], Default::default(), 10_000)
            .await?
        {
            if op.origin_node != to.node_id() {
                assert!(matches!(
                    to.apply_remote_op(op).await?,
                    ApplyResult::Applied | ApplyResult::Duplicate
                ));
            }
        }
        Ok(())
    }

    fn bm(id: &str, title: &str) -> BookmarkItem {
        BookmarkItem {
            id: id.into(),
            title: title.into(),
            url: Some(format!("https://example.com/{id}")),
            ..Default::default()
        }
    }

    fn visit(url: &str, t: f64) -> HistoryItem {
        HistoryItem {
            url: url.into(),
            title: "t".into(),
            last_visit_time: t,
            visit_count: 1,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn bookmarks_merge_offline_without_resurrecting_deletes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        a.apply_bookmarks_delta(
            "personal".into(),
            "chrome-a".into(),
            vec![bm("1", "one"), bm("2", "two")],
            vec![],
        )
        .await?;
        relay(&a, &b).await?;
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        // Offline: A deletes #1, B edits #1 *earlier* (older HLC) and adds #3; A renames #2.
        b.apply_bookmarks_delta(
            "personal".into(),
            "chrome-b".into(),
            vec![bm("1", "one-edited"), bm("3", "three")],
            vec![],
        )
        .await?;
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        a.apply_bookmarks_delta(
            "personal".into(),
            "chrome-a".into(),
            vec![bm("2", "two-renamed")],
            vec!["1".into()],
        )
        .await?;
        relay(&a, &b).await?;
        relay(&b, &a).await?;
        for s in [&a, &b] {
            let mut titles: Vec<String> = s
                .list_items("personal".into(), ItemKind::Bookmarks, None, 100)
                .await?
                .into_iter()
                .map(|v| v["title"].as_str().unwrap().to_string())
                .collect();
            titles.sort();
            assert_eq!(
                titles,
                vec!["three", "two-renamed"],
                "deleted bookmark must stay deleted"
            );
        }
        // Echo guard: chrome-b's own writes are not sent back to chrome-b.
        let page = b
            .items_since(
                "personal".into(),
                ItemKind::Bookmarks,
                0,
                Some("chrome-b".into()),
                100,
            )
            .await?;
        assert!(page.items.iter().all(|i| i["device"] != "chrome-b"));
        assert_eq!(page.deletes.len(), 1);
        assert_eq!(page.deletes[0].id, "1");
        let next = b
            .items_since(
                "personal".into(),
                ItemKind::Bookmarks,
                page.cursor,
                None,
                100,
            )
            .await?;
        assert!(next.items.is_empty() && next.deletes.is_empty() && !next.more);
        Ok(())
    }

    #[tokio::test]
    async fn history_merges_visits_and_pages_by_cursor() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let b = SyncStore::open(&dir.path().join("b"), "node-b".into())?;
        a.apply_history_delta(
            "personal".into(),
            "c".into(),
            vec![visit("https://x.com/a", 100.0)],
            vec![],
        )
        .await?;
        b.apply_history_delta(
            "personal".into(),
            "c".into(),
            vec![visit("https://x.com/a", 50.0)],
            vec![],
        )
        .await?;
        relay(&a, &b).await?;
        relay(&b, &a).await?;
        for s in [&a, &b] {
            let items = s
                .list_items("personal".into(), ItemKind::History, None, 10)
                .await?;
            assert_eq!(items.len(), 1);
            assert_eq!(items[0]["lastVisitTime"], 100.0);
        }
        let many: Vec<HistoryItem> = (0..25)
            .map(|i| visit(&format!("https://x.com/{i}"), i as f64))
            .collect();
        a.apply_history_delta("personal".into(), "c".into(), many, vec![])
            .await?;
        let mut cursor = 0;
        let mut seen = 0;
        loop {
            let page = a
                .items_since("personal".into(), ItemKind::History, cursor, None, 10)
                .await?;
            seen += page.items.len();
            cursor = page.cursor;
            if !page.more {
                break;
            }
        }
        assert_eq!(seen, 26);
        Ok(())
    }

    #[tokio::test]
    async fn spaces_version_and_bind_contexts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = SyncStore::open(&dir.path().join("a"), "node-a".into())?;
        let space = SpaceMeta {
            space_id: "s1".into(),
            context_id: "ctx-1".into(),
            vault_id: "personal".into(),
            name: "Home".into(),
            icon: "🏠".into(),
            color: "#fff".into(),
            version: 0,
            updated_at: 0,
            deleted: false,
        };
        assert_eq!(a.put_spaces(vec![space.clone()], None).await?, 1);
        assert_eq!(
            a.put_spaces(vec![space.clone()], None).await?,
            0,
            "unchanged"
        );
        let (v1, spaces) = a.list_spaces(vec!["personal".into()]).await?;
        assert_eq!(spaces[0].version, 1);
        let mut renamed = space;
        renamed.name = "House".into();
        a.put_spaces(vec![renamed], None).await?;
        let (v2, spaces) = a.list_spaces(vec!["personal".into()]).await?;
        assert!(v2 > v1);
        assert_eq!((spaces[0].name.as_str(), spaces[0].version), ("House", 2));
        let bindings = a.list_bindings().await?;
        assert_eq!(bindings[0].context_id, "ctx-1");
        assert!(a.put_spaces(vec![], Some(vec![])).await.is_ok());
        Ok(())
    }
}
