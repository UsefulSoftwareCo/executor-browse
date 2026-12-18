use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::{Mutex, broadcast, mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

use crate::sync::{
    CookieDelete, CookieKey, PartitionKey, Source, StoreEvent, SyncStore, SyncedCookie,
    domain_scoped, normalize_origin, site_key,
};

const SYNTHETIC_HTML_B64: &str = "PCFET0NUWVBFIGh0bWw+PGh0bWw+PGhlYWQ+PG1ldGEgY2hhcnNldD0idXRmLTgiPjwvaGVhZD48Ym9keT48L2JvZHk+PC9odG1sPg==";

const HYDRATE_SCRIPT_TEMPLATE: &str = r#"
(async function(lsData, idbData, opfsData) {
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function decode(val) {
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) {
      const out = new Array(val.length);
      for (let i = 0; i < val.length; i++) out[i] = await decode(val[i]);
      return out;
    }
    const t = val.__sq_t;
    if (t) {
      switch (t) {
        case 'undef': return undefined;
        case 'num':
          if (val.v === 'NaN') return NaN;
          if (val.v === 'Inf') return Infinity;
          if (val.v === '-Inf') return -Infinity;
          if (val.v === '-0') return -0;
          return Number(val.v);
        case 'bigint': return BigInt(val.v);
        case 'date': return new Date(val.v);
        case 'regexp': return new RegExp(val.source, val.flags);
        case 'url': return new URL(val.v);
        case 'ab': return b64ToBytes(val.v).buffer;
        case 'ta': {
          const bytes = b64ToBytes(val.v);
          const Ctor = globalThis[val.ctor] || Uint8Array;
          return new Ctor(bytes.buffer, 0, Math.floor(bytes.byteLength / (Ctor.BYTES_PER_ELEMENT || 1)));
        }
        case 'dv': return new DataView(b64ToBytes(val.v).buffer);
        case 'blob': return new Blob([b64ToBytes(val.v)], { type: val.mime || '' });
        case 'file': return new File([b64ToBytes(val.v)], val.name || 'file', {
          type: val.mime || '',
          lastModified: val.lastModified || Date.now()
        });
        case 'map': {
          const m = new Map();
          for (const [k, v] of (val.v || [])) m.set(await decode(k), await decode(v));
          return m;
        }
        case 'set': {
          const s = new Set();
          for (const item of (val.v || [])) s.add(await decode(item));
          return s;
        }
        case 'cryptokey': {
          try {
            return await crypto.subtle.importKey(
              'jwk',
              val.jwk,
              val.algorithm,
              Boolean(val.extractable),
              val.usages || []
            );
          } catch (_) {
            return null;
          }
        }
        case 'unserializable':
          return undefined;
      }
    }
    const obj = {};
    for (const [k, v] of Object.entries(val)) {
      obj[k] = await decode(v);
    }
    return obj;
  }

  const report = { ok: true, localStorageKeys: 0, indexedDbDbs: 0, indexedDbRecords: 0, opfsFiles: 0, errors: [] };

  if (lsData && typeof lsData === 'object') {
    try {
      window.localStorage.clear();
      for (const [k, v] of Object.entries(lsData)) {
        window.localStorage.setItem(k, String(v));
        report.localStorageKeys++;
      }
    } catch (e) {
      report.errors.push('localStorage: ' + (e && e.message ? e.message : String(e)));
    }
  }

  if (Array.isArray(idbData) && idbData.length > 0 && typeof indexedDB !== 'undefined') {
    const openAndPopulate = async (dbSpec) => {
      const name = dbSpec.name;
      const version = Math.max(1, Number(dbSpec.version) || 1);
      const stores = Array.isArray(dbSpec.stores) ? dbSpec.stores : [];

      await new Promise((resolve) => {
        const del = indexedDB.deleteDatabase(name);
        del.onsuccess = () => resolve();
        del.onerror = () => resolve();
        del.onblocked = () => resolve();
      });

      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name, version);
        req.onupgradeneeded = () => {
          const d = req.result;
          for (const st of stores) {
            const opts = {};
            if (st.keyPath !== null && st.keyPath !== undefined) opts.keyPath = st.keyPath;
            if (st.autoIncrement) opts.autoIncrement = true;
            const os = d.objectStoreNames.contains(st.name)
              ? req.transaction.objectStore(st.name)
              : d.createObjectStore(st.name, opts);
            for (const idx of (st.indexes || [])) {
              if (!os.indexNames.contains(idx.name)) {
                try {
                  os.createIndex(idx.name, idx.keyPath, {
                    unique: Boolean(idx.unique),
                    multiEntry: Boolean(idx.multiEntry),
                  });
                } catch (_) {}
              }
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('Failed to open IDB ' + name));
      });

      try {
        const storeNames = stores.map((s) => s.name).filter((n) => db.objectStoreNames.contains(n));
        if (storeNames.length > 0) {
          const decodedStores = [];
          for (const st of stores) {
            if (!db.objectStoreNames.contains(st.name)) continue;
            const records = [];
            for (const rec of (st.records || [])) {
              const value = await decode(rec.value);
              const key = rec.key !== undefined ? await decode(rec.key) : undefined;
              records.push({ key, value });
            }
            decodedStores.push({ name: st.name, hasKeyPath: st.keyPath !== null && st.keyPath !== undefined, records });
          }

          await new Promise((resolve, reject) => {
            const tx = db.transaction(storeNames, 'readwrite');
            for (const st of decodedStores) {
              const os = tx.objectStore(st.name);
              for (const rec of st.records) {
                try {
                  if (st.hasKeyPath) {
                    os.put(rec.value);
                  } else {
                    os.put(rec.value, rec.key);
                  }
                  report.indexedDbRecords++;
                } catch (e) {
                  report.errors.push(name + '/' + st.name + ': ' + (e && e.message ? e.message : String(e)));
                }
              }
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('IDB tx error'));
            tx.onabort = () => reject(tx.error || new Error('IDB tx aborted'));
          });
        }
        report.indexedDbDbs++;
      } finally {
        db.close();
      }
    };

    for (const dbSpec of idbData) {
      try {
        await openAndPopulate(dbSpec);
      } catch (e) {
        report.errors.push('idb ' + dbSpec.name + ': ' + (e && e.message ? e.message : String(e)));
      }
    }
  }

  if (Array.isArray(opfsData) && opfsData.length > 0 && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
    try {
      const root = await navigator.storage.getDirectory();
      for (const item of opfsData) {
        if (!item || typeof item.path !== 'string') continue;
        try {
          let bytes = null;
          if (typeof item.data === 'string') {
            bytes = b64ToBytes(item.data);
          } else if (typeof item.fetchUrl === 'string') {
            const resp = await fetch(item.fetchUrl, { cache: 'no-store' });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            bytes = new Uint8Array(await resp.arrayBuffer());
          }
          if (!bytes) continue;
          const parts = item.path.split('/').filter(Boolean);
          if (!parts.length) continue;
          let dir = root;
          for (let i = 0; i < parts.length - 1; i++) {
            dir = await dir.getDirectoryHandle(parts[i], { create: true });
          }
          const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
          const writable = await fh.createWritable();
          await writable.write(bytes);
          await writable.close();
          report.opfsFiles++;
        } catch (e) {
          report.errors.push('opfs ' + item.path + ': ' + (e && e.message ? e.message : String(e)));
        }
      }
    } catch (e) {
      report.errors.push('opfs root: ' + (e && e.message ? e.message : String(e)));
    }
  }

  return report;
})
"#;

// Keep refs distinct across tabs and snapshots, including two snapshots of the same DOM.
static NEXT_REF: AtomicU64 = AtomicU64::new(1);
const SNAPSHOT_LIMIT: u64 = 120;
const SNAPSHOT_SCRIPT: &str = r#"
((first, limit) => {
  const refs = new Map();
  const interactiveSelector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]';
  const els = [];
  const seen = new Set();
  for (const el of document.querySelectorAll(interactiveSelector)) {
    if (els.length >= limit) break;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const label = (
      el.getAttribute('aria-label') ||
      Array.from(el.labels || [], label => label.innerText).join(' ').trim() ||
      el.innerText ||
      el.textContent ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title') ||
      el.getAttribute('name') ||
      ''
    ).replace(/\s+/g, ' ').trim().slice(0, 100);
    const key = el.tagName + ':' + label + ':' + Math.round(rect.x) + ':' + Math.round(rect.y);
    if (seen.has(key)) continue;
    seen.add(key);
    const ref = '@e' + (first + els.length);
    refs.set(ref, el);
    els.push({
      ref,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || undefined,
      type: el.getAttribute('type') || undefined,
      name: label,
      href: el.getAttribute('href') || undefined,
      value: typeof el.value === 'string' ? el.value.slice(0, 100) : undefined,
      x: Math.round(rect.x + rect.width / 2),
      y: Math.round(rect.y + rect.height / 2),
    });
  }
  globalThis.snapshotRefs = refs;
  const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 8000);
  return {
    url: location.href,
    title: document.title,
    text,
    elements: els,
  };
})
"#;

#[derive(Clone, Debug)]
struct CdpEvent {
    session_id: Option<String>,
    method: String,
    params: Value,
}

struct CdpClient {
    tx: mpsc::UnboundedSender<String>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
    events: broadcast::Sender<CdpEvent>,
    next_id: AtomicU64,
    _reader: tokio::task::JoinHandle<()>,
    _writer: tokio::task::JoinHandle<()>,
}

impl CdpClient {
    async fn connect(ws_url: &str) -> Result<Self> {
        let mut cfg = WebSocketConfig::default();
        cfg.max_message_size = None;
        cfg.max_frame_size = None;
        let (ws, _) = connect_async_with_config(ws_url, Some(cfg), false)
            .await
            .with_context(|| format!("Failed to connect CDP WebSocket at {ws_url}"))?;
        let (mut sink, mut stream) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (events, _) = broadcast::channel(512);

        let writer = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                if sink.send(Message::Text(msg.into())).await.is_err() {
                    break;
                }
            }
        });

        let pending_reader = pending.clone();
        let events_reader = events.clone();
        let reader = tokio::spawn(async move {
            while let Some(Ok(frame)) = stream.next().await {
                let text = match frame {
                    Message::Text(t) => t.to_string(),
                    Message::Close(_) => break,
                    _ => continue,
                };
                let Ok(val) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                if let Some(id) = val.get("id").and_then(Value::as_u64) {
                    if let Some(waiter) = pending_reader.lock().await.remove(&id) {
                        if let Some(err) = val.get("error") {
                            let msg = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("CDP error");
                            let _ = waiter.send(Err(anyhow!("CDP error: {msg}")));
                        } else {
                            let _ =
                                waiter.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
                        }
                    }
                } else if let Some(method) = val.get("method").and_then(Value::as_str) {
                    let _ = events_reader.send(CdpEvent {
                        session_id: val
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned),
                        method: method.to_string(),
                        params: val.get("params").cloned().unwrap_or(Value::Null),
                    });
                }
            }
            let mut map = pending_reader.lock().await;
            for (_, waiter) in map.drain() {
                let _ = waiter.send(Err(anyhow!("CDP connection closed")));
            }
        });

        Ok(Self {
            tx,
            pending,
            events,
            next_id: AtomicU64::new(1),
            _reader: reader,
            _writer: writer,
        })
    }

    fn subscribe(&self) -> broadcast::Receiver<CdpEvent> {
        self.events.subscribe()
    }

    async fn send(&self, session_id: Option<&str>, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (done_tx, done_rx) = oneshot::channel();
        self.pending.lock().await.insert(id, done_tx);
        let mut payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        if let Some(sid) = session_id
            && let Some(obj) = payload.as_object_mut()
        {
            obj.insert("sessionId".to_string(), Value::String(sid.to_string()));
        }
        self.tx
            .send(payload.to_string())
            .map_err(|_| anyhow!("CDP socket closed"))?;
        match timeout(Duration::from_secs(30), done_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(anyhow!("CDP response channel dropped for {method}")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(anyhow!("CDP call {method} timed out"))
            }
        }
    }
}

struct RunningBrowser {
    child: Child,
    cdp: Arc<CdpClient>,
    cookies_applied: usize,
    cookies_failed: usize,
    chrome_path: String,
    sessions: HashMap<String, String>, // targetId -> sessionId
    /// Cookies this Chromium and the vault last agreed on (see [`CookieBaseline`]).
    cookie_baseline: CookieBaseline,
}

/// One site's cookies at the last point this Chromium and the vault were reconciled (launch, a
/// live delta from another device, or a sync-back).
#[derive(Clone, Debug, Default, PartialEq)]
struct SiteBaseline {
    /// The vault's whole jar for the site.
    vault: SiteJar,
    /// Chromium's actual cookies after it normalized or rejected the vault's writes.
    browser: SiteJar,
}

/// A site's cookies by key.
type SiteJar = BTreeMap<CookieKey, SyncedCookie>;

/// Per-site baselines (see [`SiteBaseline`]) of one vault Chromium, by site key. Chromium's
/// changes to a site are what differs from `browser`. They are synced back only while the vault
/// still holds `vault` for that whole site. Otherwise another device changed the site meanwhile,
/// and its session wins as a whole, so the two are never merged cookie by cookie.
type CookieBaseline = BTreeMap<String, SiteBaseline>;

/// Groups cookies by site, dropping cookies the store would not keep.
fn by_site(cookies: impl IntoIterator<Item = SyncedCookie>) -> BTreeMap<String, SiteJar> {
    let mut sites: BTreeMap<String, SiteJar> = BTreeMap::new();
    for c in cookies.into_iter().filter_map(SyncedCookie::normalized) {
        if let Some(site) = site_key(&c.domain_bare()) {
            sites.entry(site).or_default().insert(c.key(), c);
        }
    }
    sites
}

/// Converts one CDP `Network.Cookie` into the vault's cookie shape.
fn cookie_from_cdp(item: &Value) -> Option<SyncedCookie> {
    let name = item.get("name").and_then(Value::as_str)?;
    let domain = item.get("domain").and_then(Value::as_str)?;
    let value = item.get("value").and_then(Value::as_str)?;
    let path = item.get("path").and_then(Value::as_str).unwrap_or("/");
    let secure = item.get("secure").and_then(Value::as_bool).unwrap_or(false);
    let http_only = item
        .get("httpOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let host_only = !domain.starts_with('.');
    let same_site = match item.get("sameSite").and_then(Value::as_str) {
        Some("None") => "no_restriction",
        Some("Lax") => "lax",
        Some("Strict") => "strict",
        _ => "unspecified",
    }
    .to_string();
    let expires = item.get("expires").and_then(Value::as_f64);
    let session = item
        .get("session")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || expires.is_none_or(|e| e <= 0.0);
    let partition_key = item.get("partitionKey").and_then(|pk| {
        pk.get("topLevelSite")
            .and_then(Value::as_str)
            .map(|top| PartitionKey {
                top_level_site: Some(top.to_string()),
                has_cross_site_ancestor: pk.get("hasCrossSiteAncestor").and_then(Value::as_bool),
            })
    });
    Some(SyncedCookie {
        name: name.to_string(),
        value: value.to_string(),
        domain: domain.to_string(),
        path: path.to_string(),
        secure,
        http_only,
        host_only,
        same_site,
        expiration_date: if session { None } else { expires },
        session,
        store_id: "0".to_string(),
        partition_key,
    })
}

/// Reads Chromium's whole cookie jar.
async fn read_cdp_cookies(cdp: &CdpClient) -> Result<Vec<SyncedCookie>> {
    let res = cdp.send(None, "Storage.getCookies", json!({})).await?;
    res.get("cookies")
        .and_then(Value::as_array)
        .context("Missing Chromium cookie list")?
        .iter()
        .map(|item| cookie_from_cdp(item).context("Incomplete Chromium cookie"))
        .collect()
}

#[derive(Debug, Default, PartialEq)]
struct SyncBackPlan {
    upserts: Vec<SyncedCookie>,
    deletes: Vec<CookieDelete>,
    /// Sites another device changed since the baseline. Chromium is reset to the vault for them.
    stale_sites: BTreeSet<String>,
    /// The baseline once `upserts` and `deletes` are committed. Stale sites keep their old entry
    /// until they are reset.
    baseline: CookieBaseline,
}

/// Decides what Chromium's jar changes in the vault, site by site (a three-way merge against the
/// baseline). A site syncs back only if the vault still holds the baseline jar for the whole site.
/// Then cookies Chromium changed or added are upserted, and baseline cookies it no longer holds are
/// deleted. Compare attributes against Chromium's own baseline so its expiry rounding and other
/// normalizations never look like edits.
fn plan_sync_back(
    browser: Vec<SyncedCookie>,
    vault: &[SyncedCookie],
    baseline: &CookieBaseline,
) -> SyncBackPlan {
    let mut browser = by_site(browser);
    let mut vault = by_site(vault.iter().cloned());
    let sites: BTreeSet<String> = browser
        .keys()
        .chain(vault.keys())
        .chain(baseline.keys())
        .cloned()
        .collect();
    let mut plan = SyncBackPlan::default();
    for site in sites {
        let seen = browser.remove(&site).unwrap_or_default();
        let mut jar = vault.remove(&site).unwrap_or_default();
        let base = baseline.get(&site).cloned().unwrap_or_default();
        if jar != base.vault {
            plan.stale_sites.insert(site.clone());
            plan.baseline.insert(site, base);
            continue;
        }
        for (key, previous) in &base.browser {
            // Disappearance of a stale value Chromium kept after a failed
            // replacement is not a logout of the newer session.
            if !seen.contains_key(key)
                && jar
                    .get(key)
                    .is_some_and(|saved| saved.value == previous.value)
                && let Some(saved) = jar.remove(key)
            {
                plan.deletes.push(CookieDelete::from_cookie(&saved));
            }
        }
        for (key, c) in &seen {
            let previous = base.browser.get(key);
            let saved = jar.get(key);
            if previous == Some(c) || saved == Some(c) {
                continue;
            }
            // Extending the lifetime of a stale value must not undo a rotation or logout
            // that Chromium failed to apply.
            if previous.is_some_and(|old| old.value == c.value)
                && !saved.is_some_and(|current| current.value == c.value)
            {
                continue;
            }
            plan.upserts.push(c.clone());
            jar.insert(key.clone(), c.clone());
        }
        let next = SiteBaseline {
            browser: seen,
            vault: jar,
        };
        if next != SiteBaseline::default() {
            plan.baseline.insert(site, next);
        }
    }
    plan
}

/// Expires exactly one cookie in Chromium, including its scope and partition. (URL-only deletion
/// also matches parent domains and cookies on other paths.)
async fn expire_cdp_cookie(cdp: &CdpClient, del: &CookieDelete) -> Result<()> {
    let domain = del.domain_bare();
    if domain.is_empty() {
        return Ok(());
    }
    let mut expired = json!({
        "name": del.name,
        "value": "expired",
        "url": format!("https://{domain}/"),
        "path": del.path,
        "secure": true,
        "httpOnly": true,
        "expires": 1,
    });
    if domain_scoped(&domain, del.host_only) {
        expired["domain"] = json!(format!(".{domain}"));
    }
    if let Some(pk) = &del.partition_key {
        expired["partitionKey"] = json!({
            "topLevelSite": pk.top_level_site,
            "hasCrossSiteAncestor": pk.has_cross_site_ancestor.unwrap_or(false),
        });
    }
    cdp.send(None, "Storage.setCookies", json!({ "cookies": [expired] }))
        .await?;
    Ok(())
}

/// Makes Chromium hold the vault's cookies for each of `sites` and nothing else, then re-baselines
/// those sites on what Chromium actually holds. A cookie only Chromium has (a profile cookie the
/// vault deleted meanwhile, or a value a newer push replaced) is expired first, so a push Chromium
/// rejects leaves no stale value behind to be sent or synced back.
async fn reset_sites(
    cdp: &CdpClient,
    baseline: &mut CookieBaseline,
    vault: &[SyncedCookie],
    sites: &BTreeSet<String>,
) -> Result<CookieSyncReport> {
    let vault = by_site(vault.iter().cloned());
    let browser = by_site(read_cdp_cookies(cdp).await?);
    let none = SiteJar::new();
    let mut push = Vec::new();
    for site in sites {
        let want = vault.get(site).unwrap_or(&none);
        let have = browser.get(site).unwrap_or(&none);
        for (key, c) in have {
            if want.get(key).map(|w| &w.value) != Some(&c.value) {
                expire_cdp_cookie(cdp, &CookieDelete::from_cookie(c)).await?;
            }
        }
        push.extend(
            want.iter()
                .filter(|(key, c)| {
                    let current = have.get(*key);
                    current.is_none_or(|h| h.value != c.value)
                        || baseline.get(site).is_none_or(|base| {
                            base.vault.get(*key) != Some(*c) || base.browser.get(*key) != current
                        })
                })
                .map(|(_, c)| c.clone()),
        );
    }
    let report = push_cdp_cookies(cdp, &push).await;
    let browser = by_site(read_cdp_cookies(cdp).await?);
    for site in sites {
        let entry = SiteBaseline {
            vault: vault.get(site).cloned().unwrap_or_default(),
            browser: browser.get(site).cloned().unwrap_or_default(),
        };
        if entry == SiteBaseline::default() {
            baseline.remove(site);
        } else {
            baseline.insert(site.clone(), entry);
        }
    }
    Ok(report)
}

impl Drop for RunningBrowser {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

/// One isolated Chromium instance + profile (`<data_dir>/profiles/<vault_id>`) per vault.
#[derive(Clone)]
pub struct VaultBrowser {
    vault_id: String,
    state: Arc<Mutex<Option<RunningBrowser>>>,
    profile_dir: PathBuf,
    store: SyncStore,
    headed: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStatus {
    pub vault_id: String,
    pub profile_dir: String,
    pub running: bool,
    pub headed: bool,
    pub cookies_applied: usize,
    pub cookies_failed: usize,
    pub open_tabs: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chrome_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieSyncReport {
    pub applied: usize,
    pub failed: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTab {
    pub tab_id: String,
    pub url: String,
    pub title: String,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HydrationInfo {
    pub origin: String,
    pub local_storage_keys: usize,
    pub indexed_db_dbs: usize,
    pub indexed_db_records: usize,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub opfs_files: usize,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTabResult {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hydrated: Option<HydrationInfo>,
    pub image: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabScreenshot {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub image: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClickRequest {
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeRequest {
    #[serde(default)]
    pub selector: Option<String>,
    pub text: String,
    #[serde(default)]
    pub enter: bool,
}

pub fn discover_chromium() -> Result<PathBuf> {
    let explicit = std::env::var_os("SQ_CHROME")
        .or_else(|| std::env::var_os("SQUISHY_CHROME"))
        .map(PathBuf::from);
    #[cfg(windows)]
    let explicit = explicit.or_else(|| {
        let chrome = std::env::current_exe().ok()?.parent()?.join("chrome.exe");
        chrome.is_file().then_some(chrome)
    });
    let playwright = std::env::home_dir().map(|home| {
        std::env::var_os("PLAYWRIGHT_BROWSERS_PATH")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| {
                home.join(if cfg!(target_os = "macos") {
                    "Library/Caches/ms-playwright"
                } else {
                    ".cache/ms-playwright"
                })
            })
    });
    // A packaged browser can use its own sandbox helper or AppArmor policy.
    // Snap wrappers discovered on PATH may hide the profile under $HOME.
    #[cfg(target_os = "linux")]
    let installed = &[
        "/opt/google/chrome/chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/google-chrome",
        "/opt/squishy-browser/chrome",
        "/usr/bin/chromium",
    ];
    #[cfg(not(target_os = "linux"))]
    let installed: &[&str] = &[];
    find_chromium(explicit, installed, playwright)
}

fn find_chromium(
    explicit: Option<PathBuf>,
    installed: &[&str],
    playwright: Option<PathBuf>,
) -> Result<PathBuf> {
    if let Some(path) = explicit.filter(|p| p.is_file()) {
        return Ok(path);
    }
    for path in installed {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Ok(path);
        }
    }
    if let Some(pw_dir) = playwright
        && let Ok(entries) = std::fs::read_dir(pw_dir)
    {
        let mut candidates: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("chromium-"))
            })
            .collect();
        candidates.sort();
        candidates.reverse();
        for dir in candidates {
            for rel in [
                #[cfg(windows)]
                "chrome-win64/chrome.exe",
                #[cfg(windows)]
                "chrome-win/chrome.exe",
                "chrome-linux64/chrome",
                "chrome-linux/chrome",
                "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
                "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
                "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
            ] {
                let bin = dir.join(rel);
                if bin.is_file() {
                    return Ok(bin);
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        let executor = PathBuf::from("/opt/executor-browser/chrome");
        if executor.is_file() {
            return Ok(executor);
        }
    }
    #[cfg(target_os = "macos")]
    for app in [
        "Chromium",
        "Google Chrome",
        "Google Chrome for Testing",
        "Executor Browser",
    ] {
        let path = PathBuf::from(format!("/Applications/{app}.app/Contents/MacOS/{app}"));
        if path.is_file() {
            return Ok(path);
        }
    }
    for name in [
        "chromium",
        "chromium-browser",
        "google-chrome",
        "google-chrome-stable",
    ] {
        if let Ok(output) = std::process::Command::new("which").arg(name).output()
            && output.status.success()
        {
            let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !path.is_empty() {
                let p = PathBuf::from(path);
                if p.is_file() {
                    return Ok(p);
                }
            }
        }
    }
    bail!(
        "Could not find Chromium. Install Chromium or Google Chrome, run npx playwright install chromium, or set SQ_CHROME to a Chromium executable."
    )
}

fn chromium_command(chrome: &Path, profile_dir: &Path, headed: bool) -> Command {
    let mut cmd = Command::new(chrome);
    if !headed {
        cmd.args(["--headless=new", "--disable-gpu"]);
    }
    cmd.args([
        // The agent profile already belongs to this sq. Don't start a bundled service.
        "--squishy-no-sidecar",
        "--executor-disable-agent-server",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-blink-features=AutomationControlled",
        "--password-store=basic",
        "--use-mock-keychain",
        "--window-size=1280,840",
        "--remote-debugging-port=0",
    ])
    .arg(format!("--user-data-dir={}", profile_dir.display()))
    .arg("about:blank")
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    cmd
}

async fn read_devtools_url(
    lines: &mut tokio::io::Lines<impl tokio::io::AsyncBufRead + Unpin>,
) -> Result<String> {
    let mut failure = "Chromium exited before printing DevTools URL";
    while let Some(line) = lines.next_line().await? {
        if let Some((_, url)) = line.split_once("DevTools listening on ") {
            return Ok(url.trim().to_owned());
        }
        // Browser stderr can contain private profile data. Only return known diagnoses.
        if cfg!(target_os = "linux") {
            if line.contains("Running as root without") {
                failure = "Chromium requires a non-root user. Run sq as a regular user.";
            } else if line.contains("No usable sandbox")
                || line.contains("SUID sandbox helper binary was found")
                || line.contains("Failed to move to new namespace")
                || (line.contains("sandbox/linux/services/credentials.cc")
                    && line.contains("Permission denied"))
            {
                failure = "Chromium could not start its sandbox. Install a system package with sandbox support, such as the Ubuntu .deb for Executor Browse or Google Chrome. To select an installed browser, set SQ_CHROME before restarting sq.";
            }
        }
    }
    bail!("{failure}")
}

fn cookie_to_cdp(c: &SyncedCookie) -> Option<Value> {
    let domain_bare = c.domain_bare();
    if domain_bare.is_empty() || (c.name.is_empty() && c.value.is_empty()) {
        return None;
    }
    let path = if c.path.starts_with('/') {
        c.path.as_str()
    } else {
        "/"
    };
    let is_host_prefix = c.name.starts_with("__Host-");
    let scheme = if c.secure || is_host_prefix || c.name.starts_with("__Secure-") {
        "https"
    } else {
        "http"
    };
    let url = format!("{scheme}://{domain_bare}{path}");
    let mut obj = serde_json::Map::new();
    obj.insert("name".into(), Value::String(c.name.clone()));
    obj.insert("value".into(), Value::String(c.value.clone()));
    obj.insert("url".into(), Value::String(url));
    obj.insert("path".into(), Value::String(path.to_string()));
    obj.insert("secure".into(), Value::Bool(c.secure || is_host_prefix));
    obj.insert("httpOnly".into(), Value::Bool(c.http_only));
    if domain_scoped(&domain_bare, c.host_only) && !is_host_prefix {
        obj.insert("domain".into(), Value::String(format!(".{domain_bare}")));
    }
    match c.same_site.to_ascii_lowercase().as_str() {
        "no_restriction" | "none" if c.secure => {
            obj.insert("sameSite".into(), Value::String("None".into()));
        }
        "lax" => {
            obj.insert("sameSite".into(), Value::String("Lax".into()));
        }
        "strict" => {
            obj.insert("sameSite".into(), Value::String("Strict".into()));
        }
        _ => {}
    }
    if !c.session
        && let Some(exp) = c.expiration_date
        && exp.is_finite()
        && exp > 0.0
    {
        obj.insert("expires".into(), json!(exp));
    }
    if let Some(pk) = &c.partition_key
        && let Some(top) = &pk.top_level_site
        && !top.is_empty()
    {
        obj.insert(
            "partitionKey".into(),
            json!({
                "topLevelSite": top,
                "hasCrossSiteAncestor": pk.has_cross_site_ancestor.unwrap_or(false),
            }),
        );
    }
    Some(Value::Object(obj))
}

async fn push_cdp_cookies(cdp: &CdpClient, cookies: &[SyncedCookie]) -> CookieSyncReport {
    let params: Vec<Value> = cookies.iter().filter_map(cookie_to_cdp).collect();
    let mut applied = 0usize;
    let mut failed = 0usize;
    for chunk in params.chunks(200) {
        if cdp
            .send(None, "Storage.setCookies", json!({ "cookies": chunk }))
            .await
            .is_ok()
        {
            applied += chunk.len();
        } else {
            for single in chunk {
                if cdp
                    .send(None, "Storage.setCookies", json!({ "cookies": [single] }))
                    .await
                    .is_ok()
                {
                    applied += 1;
                } else {
                    failed += 1;
                }
            }
        }
    }
    CookieSyncReport { applied, failed }
}

impl VaultBrowser {
    fn new(data_dir: &Path, vault_id: &str, store: SyncStore, headed: bool) -> Self {
        Self {
            vault_id: vault_id.to_string(),
            state: Arc::new(Mutex::new(None)),
            profile_dir: data_dir.join("profiles").join(vault_id),
            store,
            headed,
        }
    }

    pub fn vault_id(&self) -> &str {
        &self.vault_id
    }

    pub async fn is_running(&self) -> bool {
        self.state.lock().await.is_some()
    }

    /// Capture cookies created, modified or deleted inside headless Chromium (e.g. by an agent or
    /// remote login) and commit them as a causal cookie delta so paired peers receive them over iroh.
    pub async fn sync_back_cookies(&self) -> Result<usize> {
        // Held throughout so a live delta from another device cannot interleave with the
        // read-compare-commit below and the baseline update.
        let mut guard = self.state.lock().await;
        let Some(running) = guard.as_mut() else {
            return Ok(0);
        };
        let browser = read_cdp_cookies(&running.cdp).await?;
        let existing = self.store.all_cookies(self.vault_id.clone()).await?;
        let plan = plan_sync_back(browser, &existing, &running.cookie_baseline);
        let count = plan.upserts.len() + plan.deletes.len();
        if count > 0 {
            let device = format!("headless:{}", self.store.node_id());
            // Fails, leaving the baseline as it was, if another device changed one of these sites
            // after `existing` was read. The next sync-back then resets that site instead.
            self.store
                .apply_cookie_delta(
                    self.vault_id.clone(),
                    device,
                    plan.upserts,
                    plan.deletes,
                    existing.clone(),
                    Source::Headless,
                )
                .await?;
        }
        running.cookie_baseline = plan.baseline;
        if !plan.stale_sites.is_empty() {
            let report = reset_sites(
                &running.cdp,
                &mut running.cookie_baseline,
                &existing,
                &plan.stale_sites,
            )
            .await?;
            running.cookies_applied += report.applied;
            running.cookies_failed += report.failed;
        }
        Ok(count)
    }

    pub async fn shutdown(&self) {
        let mut guard = self.state.lock().await;
        if let Some(mut running) = guard.take() {
            let _ = running.cdp.send(None, "Browser.close", json!({})).await;
            let _ = timeout(Duration::from_secs(3), running.child.wait()).await;
            let _ = running.child.start_kill();
        }
    }

    async fn launch_locked(
        guard: &mut Option<RunningBrowser>,
        vault_id: &str,
        profile_dir: &Path,
        store: &SyncStore,
        headed: bool,
    ) -> Result<()> {
        if let Some(running) = guard.as_mut() {
            if running.child.try_wait()?.is_none()
                && running
                    .cdp
                    .send(None, "Browser.getVersion", json!({}))
                    .await
                    .is_ok()
            {
                return Ok(());
            }
            *guard = None;
        }

        let chrome = discover_chromium()?;
        std::fs::create_dir_all(profile_dir)?;
        for lock in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
            let _ = std::fs::remove_file(profile_dir.join(lock));
        }

        if headed
            && cfg!(target_os = "linux")
            && std::env::var("DISPLAY")
                .map(|v| v.trim().is_empty())
                .unwrap_or(true)
            && std::env::var("WAYLAND_DISPLAY")
                .map(|v| v.trim().is_empty())
                .unwrap_or(true)
        {
            bail!(
                "--headed on Linux requires DISPLAY or WAYLAND_DISPLAY (e.g. run under `xvfb-run -a`)"
            );
        }

        let mut cmd = chromium_command(&chrome, profile_dir, headed);
        let mut child = cmd
            .spawn()
            .with_context(|| format!("Failed to spawn Chromium at {}", chrome.display()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| anyhow!("Missing Chromium stderr"))?;
        let mut lines = BufReader::new(stderr).lines();
        let ws_url = timeout(Duration::from_secs(15), read_devtools_url(&mut lines))
            .await
            .context("Timed out waiting for Chromium DevTools endpoint")??;

        // Keep draining stderr in background so Chromium never blocks on a full pipe.
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });

        let cdp = Arc::new(CdpClient::connect(&ws_url).await?);

        // An empty site bundle is a logout. Reconcile those sites too,
        // but leave never-synced sites alone after an interrupted tool call.
        let mut sites: BTreeSet<String> = store
            .site_heads(vault_id.to_string())
            .await?
            .into_iter()
            .map(|head| head.site_key)
            .collect();
        let persisted = store.all_cookies(vault_id.to_string()).await?;
        sites.extend(persisted.iter().filter_map(|c| site_key(&c.domain_bare())));
        let mut cookie_baseline = CookieBaseline::new();
        let report = reset_sites(&cdp, &mut cookie_baseline, &persisted, &sites).await?;

        *guard = Some(RunningBrowser {
            child,
            cdp,
            cookies_applied: report.applied,
            cookies_failed: report.failed,
            chrome_path: chrome.display().to_string(),
            sessions: HashMap::new(),
            cookie_baseline,
        });
        Ok(())
    }

    pub async fn ensure_started(&self) -> Result<()> {
        let mut guard = self.state.lock().await;
        Self::launch_locked(
            &mut guard,
            &self.vault_id,
            &self.profile_dir,
            &self.store,
            self.headed,
        )
        .await
    }

    pub async fn apply_cookie_delta(
        &self,
        upserts: &[SyncedCookie],
        deletes: &[CookieDelete],
    ) -> Result<CookieSyncReport> {
        let mut guard = self.state.lock().await;
        Self::launch_locked(
            &mut guard,
            &self.vault_id,
            &self.profile_dir,
            &self.store,
            self.headed,
        )
        .await?;
        let running = guard.as_mut().unwrap();
        // Reset each touched site to the vault as a whole. Chromium's own unsynced changes to that
        // site lose to the other device's, so Chromium never holds a mix of the two sessions.
        let sites: BTreeSet<String> = deletes
            .iter()
            .map(CookieDelete::domain_bare)
            .chain(upserts.iter().map(SyncedCookie::domain_bare))
            .filter_map(|domain| site_key(&domain))
            .collect();
        let vault = self.store.all_cookies(self.vault_id.clone()).await?;
        let report =
            reset_sites(&running.cdp, &mut running.cookie_baseline, &vault, &sites).await?;
        running.cookies_applied += report.applied;
        running.cookies_failed += report.failed;
        Ok(report)
    }

    pub async fn status(&self) -> BrowserStatus {
        let guard = self.state.lock().await;
        let Some(running) = guard.as_ref() else {
            return BrowserStatus {
                vault_id: self.vault_id.clone(),
                profile_dir: self.profile_dir.display().to_string(),
                running: false,
                headed: self.headed,
                cookies_applied: 0,
                cookies_failed: 0,
                open_tabs: 0,
                chrome_path: None,
            };
        };
        let cdp = running.cdp.clone();
        let cookies_applied = running.cookies_applied;
        let cookies_failed = running.cookies_failed;
        let chrome_path = Some(running.chrome_path.clone());
        drop(guard);

        let open_tabs = cdp
            .send(None, "Target.getTargets", json!({}))
            .await
            .ok()
            .and_then(|v| {
                v.get("targetInfos").and_then(Value::as_array).map(|arr| {
                    arr.iter()
                        .filter(|t| t.get("type").and_then(Value::as_str) == Some("page"))
                        .count()
                })
            })
            .unwrap_or(0);
        BrowserStatus {
            vault_id: self.vault_id.clone(),
            profile_dir: self.profile_dir.display().to_string(),
            running: true,
            headed: self.headed,
            cookies_applied,
            cookies_failed,
            open_tabs,
            chrome_path,
        }
    }

    async fn get_cdp(&self) -> Result<Arc<CdpClient>> {
        let mut guard = self.state.lock().await;
        Self::launch_locked(
            &mut guard,
            &self.vault_id,
            &self.profile_dir,
            &self.store,
            self.headed,
        )
        .await?;
        Ok(guard.as_ref().unwrap().cdp.clone())
    }

    async fn session_for_target(&self, target_id: &str) -> Result<(Arc<CdpClient>, String)> {
        let mut guard = self.state.lock().await;
        Self::launch_locked(
            &mut guard,
            &self.vault_id,
            &self.profile_dir,
            &self.store,
            self.headed,
        )
        .await?;
        let running = guard.as_mut().unwrap();
        let cdp = running.cdp.clone();
        if let Some(sid) = running.sessions.get(target_id).cloned() {
            return Ok((cdp, sid));
        }
        let res = cdp
            .send(
                None,
                "Target.attachToTarget",
                json!({ "targetId": target_id, "flatten": true }),
            )
            .await
            .with_context(|| format!("Target {target_id} not found"))?;
        let sid = res
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("Missing sessionId from Target.attachToTarget"))?
            .to_string();
        let _ = cdp.send(Some(&sid), "Page.enable", json!({})).await;
        let _ = cdp.send(Some(&sid), "Runtime.enable", json!({})).await;
        let _ = cdp
            .send(
                Some(&sid),
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width": 1280,
                    "height": 840,
                    "deviceScaleFactor": 1,
                    "mobile": false,
                }),
            )
            .await;
        running.sessions.insert(target_id.to_string(), sid.clone());
        Ok((cdp, sid))
    }

    pub async fn list_tabs(&self) -> Result<Vec<RemoteTab>> {
        let cdp = self.get_cdp().await?;
        let res = cdp.send(None, "Target.getTargets", json!({})).await?;
        let mut tabs = Vec::new();
        if let Some(arr) = res.get("targetInfos").and_then(Value::as_array) {
            for t in arr {
                if t.get("type").and_then(Value::as_str) != Some("page") {
                    continue;
                }
                let Some(id) = t.get("targetId").and_then(Value::as_str) else {
                    continue;
                };
                let url = t
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("about:blank")
                    .to_string();
                let title = t
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                tabs.push(RemoteTab {
                    tab_id: id.to_string(),
                    url,
                    title,
                });
            }
        }
        Ok(tabs)
    }

    async fn hydrate_origin_on_session(
        &self,
        cdp: &CdpClient,
        sid: &str,
        origin: &str,
        force: bool,
    ) -> Result<Option<HydrationInfo>> {
        let stored_opt = self.store.get_origin(self.vault_id.clone(), origin).await?;
        let disk_opfs = self.store.list_opfs(self.vault_id.clone(), origin).await?;
        if stored_opt.is_none() && disk_opfs.is_empty() {
            return Ok(None);
        }
        let needs_origin = stored_opt
            .as_ref()
            .is_some_and(|s| force || s.hydrated_at.is_none());
        let needs_opfs =
            !disk_opfs.is_empty() && (force || disk_opfs.iter().any(|f| f.hydrated_at.is_none()));
        if !needs_origin && !needs_opfs {
            return Ok(None);
        }

        let (ls_json, idb_json, inline_opfs_json, ls_cnt, idb_cnt) = match stored_opt.as_ref() {
            Some(s) => (
                serde_json::to_string(&s.local_storage)?,
                serde_json::to_string(&s.indexed_db)?,
                serde_json::to_string(&s.opfs)?,
                s.local_storage_count,
                s.indexed_db_count,
            ),
            None => ("{}".to_string(), "[]".to_string(), "[]".to_string(), 0, 0),
        };
        if ls_cnt == 0 && idb_cnt == 0 && disk_opfs.is_empty() && inline_opfs_json == "[]" {
            self.store
                .mark_origin_hydrated(self.vault_id.clone(), origin)
                .await?;
            return Ok(None);
        }

        let synthetic_url = format!("{origin}/__squishy_hydrate__");
        let _ = cdp.send(Some(sid), "Network.enable", json!({})).await;
        let _ = cdp
            .send(
                Some(sid),
                "Network.setBypassServiceWorker",
                json!({ "bypass": true }),
            )
            .await;

        let mut events = cdp.subscribe();
        cdp.send(
            Some(sid),
            "Fetch.enable",
            json!({
                "patterns": [{
                    "urlPattern": format!("{origin}/__squishy_hydrate__*"),
                    "requestStage": "Request"
                }]
            }),
        )
        .await?;

        let nav_fut = cdp.send(Some(sid), "Page.navigate", json!({ "url": synthetic_url }));
        let fulfill_fut = timeout(Duration::from_secs(6), async {
            let mut fulfilled = false;
            let mut loaded = false;
            while !(fulfilled && loaded) {
                match events.recv().await {
                    Ok(ev) if ev.session_id.as_deref() == Some(sid) => {
                        if ev.method == "Fetch.requestPaused"
                            && let Some(req_id) = ev.params.get("requestId").and_then(Value::as_str)
                        {
                            let _ = cdp
                                .send(
                                    Some(sid),
                                    "Fetch.fulfillRequest",
                                    json!({
                                        "requestId": req_id,
                                        "responseCode": 200,
                                        "responseHeaders": [
                                            { "name": "Content-Type", "value": "text/html; charset=utf-8" }
                                        ],
                                        "body": SYNTHETIC_HTML_B64,
                                    }),
                                )
                                .await;
                            fulfilled = true;
                        } else if fulfilled
                            && matches!(
                                ev.method.as_str(),
                                "Page.loadEventFired"
                                    | "Page.domContentEventFired"
                                    | "Page.frameStoppedLoading"
                            )
                        {
                            loaded = true;
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
            fulfilled
        });

        let (nav_res, fulfill_res) = tokio::join!(nav_fut, fulfill_fut);
        let fulfill_result = nav_res.is_ok() && matches!(fulfill_res, Ok(true));

        if !fulfill_result {
            let _ = cdp.send(Some(sid), "Fetch.disable", json!({})).await;
            let _ = cdp
                .send(
                    Some(sid),
                    "Network.setBypassServiceWorker",
                    json!({ "bypass": false }),
                )
                .await;
            bail!(
                "Could not establish synthetic origin context for {origin} (nav_ok={}, fulfilled={:?})",
                nav_res.is_ok(),
                fulfill_res
            );
        }

        // Build combined OPFS manifest: disk-backed binary files are streamed via local Fetch interception.
        let mut opfs_entries: Vec<Value> =
            serde_json::from_str(&inline_opfs_json).unwrap_or_default();
        for (idx, file) in disk_opfs.iter().enumerate() {
            opfs_entries.push(json!({
                "path": file.path,
                "fetchUrl": format!("{origin}/__squishy_hydrate__/opfs/{idx}"),
            }));
        }
        let opfs_manifest_json =
            serde_json::to_string(&opfs_entries).unwrap_or_else(|_| "[]".into());

        let expr =
            format!("({HYDRATE_SCRIPT_TEMPLATE})({ls_json}, {idb_json}, {opfs_manifest_json})");

        // Keep serving /__squishy_hydrate__/opfs/<idx> requests while Runtime.evaluate runs.
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let serve_opfs_fut = async {
            if disk_opfs.is_empty() {
                let _ = (&mut stop_rx).await;
                return;
            }
            let prefix = format!("{origin}/__squishy_hydrate__/opfs/");
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    msg = events.recv() => {
                        match msg {
                            Ok(ev) if ev.session_id.as_deref() == Some(sid) && ev.method == "Fetch.requestPaused" => {
                                let req_id = ev.params.get("requestId").and_then(Value::as_str);
                                let req_url = ev.params.pointer("/request/url").and_then(Value::as_str);
                                if let (Some(req_id), Some(req_url)) = (req_id, req_url) {
                                    let idx = req_url.strip_prefix(&prefix).and_then(|s| s.parse::<usize>().ok());
                                    if let Some(file) = idx.and_then(|i| disk_opfs.get(i)) {
                                        let b64 = self
                                            .store
                                            .read_opfs_file(self.vault_id.clone(), origin, &file.path)
                                            .await
                                            .ok()
                                            .map(|b| base64::engine::general_purpose::STANDARD.encode(b));
                                        if let Some(body) = b64 {
                                            let _ = cdp.send(Some(sid), "Fetch.fulfillRequest", json!({
                                                "requestId": req_id,
                                                "responseCode": 200,
                                                "responseHeaders": [
                                                    { "name": "Content-Type", "value": "application/octet-stream" }
                                                ],
                                                "body": body,
                                            })).await;
                                        } else {
                                            let _ = cdp.send(Some(sid), "Fetch.fulfillRequest", json!({
                                                "requestId": req_id,
                                                "responseCode": 404,
                                                "responseHeaders": [],
                                                "body": "",
                                            })).await;
                                        }
                                    } else {
                                        let _ = cdp.send(Some(sid), "Fetch.continueRequest", json!({ "requestId": req_id })).await;
                                    }
                                }
                            }
                            Ok(_) => {}
                            Err(broadcast::error::RecvError::Lagged(_)) => {}
                            Err(_) => break,
                        }
                    }
                }
            }
        };

        let eval_fut = async {
            let res = cdp
                .send(
                    Some(sid),
                    "Runtime.evaluate",
                    json!({
                        "expression": expr,
                        "awaitPromise": true,
                        "returnByValue": true,
                    }),
                )
                .await;
            let _ = stop_tx.send(());
            res
        };

        let (eval_res, _) = tokio::join!(eval_fut, serve_opfs_fut);

        let _ = cdp.send(Some(sid), "Fetch.disable", json!({})).await;
        let _ = cdp
            .send(
                Some(sid),
                "Network.setBypassServiceWorker",
                json!({ "bypass": false }),
            )
            .await;

        let eval_res = eval_res?;
        let value = eval_res
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Null);
        let info = HydrationInfo {
            origin: origin.to_string(),
            local_storage_keys: value
                .get("localStorageKeys")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            indexed_db_dbs: value
                .get("indexedDbDbs")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            indexed_db_records: value
                .get("indexedDbRecords")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            opfs_files: value.get("opfsFiles").and_then(Value::as_u64).unwrap_or(0) as usize,
            errors: value
                .get("errors")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
        };
        self.store
            .mark_origin_hydrated(self.vault_id.clone(), origin)
            .await?;
        Ok(Some(info))
    }

    pub async fn open_url(
        &self,
        url: &str,
        tab_id: Option<&str>,
        force_hydrate: bool,
    ) -> Result<OpenTabResult> {
        let origin = normalize_origin(url)
            .ok_or_else(|| anyhow!("Expected a valid http:// or https:// URL"))?;
        let cdp = self.get_cdp().await?;

        let target_id = match tab_id {
            Some(id) if !id.trim().is_empty() => id.to_string(),
            _ => {
                let created = cdp
                    .send(None, "Target.createTarget", json!({ "url": "about:blank" }))
                    .await?;
                created
                    .get("targetId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("Missing targetId from Target.createTarget"))?
                    .to_string()
            }
        };

        let (cdp, sid) = self.session_for_target(&target_id).await?;
        let mut hydrated = match self
            .hydrate_origin_on_session(&cdp, &sid, &origin, force_hydrate)
            .await
        {
            Ok(info) => info,
            Err(err) => {
                eprintln!("[Executor Browse] hydrate {origin} failed: {err:#}");
                None
            }
        };

        let mut events = cdp.subscribe();
        cdp.send(Some(&sid), "Page.navigate", json!({ "url": url }))
            .await?;

        // Wait for DOMContentLoaded (up to 5s), then give loadEventFired at most 1.2s more so SPAs stay snappy.
        let mut saw_load = false;
        let _ = timeout(Duration::from_secs(5), async {
            while let Ok(ev) = events.recv().await {
                if ev.session_id.as_deref() == Some(sid.as_str()) {
                    if ev.method == "Page.loadEventFired" {
                        saw_load = true;
                        break;
                    }
                    if ev.method == "Page.domContentEventFired" {
                        break;
                    }
                }
            }
        })
        .await;
        if !saw_load {
            let _ = timeout(Duration::from_millis(1200), async {
                while let Ok(ev) = events.recv().await {
                    if ev.session_id.as_deref() == Some(sid.as_str())
                        && ev.method == "Page.loadEventFired"
                    {
                        break;
                    }
                }
            })
            .await;
        }
        tokio::time::sleep(Duration::from_millis(350)).await;

        // If the page redirected to a different origin that also has unhydrated storage, hydrate & reload once.
        if let Ok(meta) = self.read_meta(&cdp, &sid).await
            && let Some(final_origin) = normalize_origin(&meta.0)
            && final_origin != origin
            && let Ok(Some(extra)) = self
                .hydrate_origin_on_session(&cdp, &sid, &final_origin, false)
                .await
        {
            hydrated = Some(extra);
            let mut events2 = cdp.subscribe();
            let _ = cdp
                .send(Some(&sid), "Page.navigate", json!({ "url": meta.0 }))
                .await;
            let _ = timeout(Duration::from_secs(10), async {
                while let Ok(ev) = events2.recv().await {
                    if ev.session_id.as_deref() == Some(sid.as_str())
                        && ev.method == "Page.loadEventFired"
                    {
                        break;
                    }
                }
            })
            .await;
            tokio::time::sleep(Duration::from_millis(450)).await;
        }

        let shot = self.capture_shot(&cdp, &sid, &target_id).await?;
        Ok(OpenTabResult {
            tab_id: shot.tab_id,
            url: shot.url,
            title: shot.title,
            hydrated,
            image: shot.image,
        })
    }

    async fn read_meta(&self, cdp: &CdpClient, sid: &str) -> Result<(String, String)> {
        let res = cdp
            .send(
                Some(sid),
                "Runtime.evaluate",
                json!({
                    "expression": "({ url: location.href, title: document.title })",
                    "returnByValue": true,
                }),
            )
            .await?;
        let val = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
        let url = val
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let title = val
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        Ok((url, title))
    }

    async fn capture_shot(
        &self,
        cdp: &CdpClient,
        sid: &str,
        tab_id: &str,
    ) -> Result<TabScreenshot> {
        let (url, title) = self
            .read_meta(cdp, sid)
            .await
            .unwrap_or_else(|_| (String::new(), String::new()));
        let shot = cdp
            .send(
                Some(sid),
                "Page.captureScreenshot",
                json!({ "format": "png" }),
            )
            .await?;
        let image = shot
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        Ok(TabScreenshot {
            tab_id: tab_id.to_string(),
            url,
            title,
            image,
        })
    }

    pub async fn screenshot(&self, tab_id: &str) -> Result<TabScreenshot> {
        let (cdp, sid) = self.session_for_target(tab_id).await?;
        self.capture_shot(&cdp, &sid, tab_id).await
    }

    pub async fn snapshot(&self, tab_id: &str) -> Result<Value> {
        let first = NEXT_REF.fetch_add(SNAPSHOT_LIMIT, Ordering::Relaxed);
        let expression = format!("{SNAPSHOT_SCRIPT}({first}, {SNAPSHOT_LIMIT})");
        let mut val = self.evaluate(tab_id, &expression, true).await?;
        if let Some(obj) = val.as_object_mut() {
            obj.insert("tabId".to_string(), Value::String(tab_id.to_string()));
        }
        Ok(val)
    }

    pub async fn eval(&self, tab_id: &str, expression: &str) -> Result<Value> {
        self.evaluate(tab_id, expression, false).await
    }

    async fn evaluate(&self, tab_id: &str, expression: &str, isolated: bool) -> Result<Value> {
        let (cdp, sid) = self.session_for_target(tab_id).await?;
        let mut params = json!({
            "expression": expression,
            "awaitPromise": true,
            "returnByValue": true,
        });
        if isolated {
            // Chromium reuses this named world for the lifetime of the document.
            // Page scripts cannot read or replace the snapshot's element handles.
            let tree = cdp.send(Some(&sid), "Page.getFrameTree", json!({})).await?;
            let frame = tree
                .pointer("/frameTree/frame/id")
                .context("Missing main frame")?;
            let world = cdp
                .send(
                    Some(&sid),
                    "Page.createIsolatedWorld",
                    json!({
                        "frameId": frame, "worldName": "executor-browse-snapshot"
                    }),
                )
                .await?;
            params["contextId"] = world
                .get("executionContextId")
                .context("Missing snapshot context")?
                .clone();
        }
        let res = cdp.send(Some(&sid), "Runtime.evaluate", params).await?;
        if let Some(exc) = res.get("exceptionDetails") {
            let msg = exc
                .pointer("/exception/description")
                .or_else(|| exc.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("JS exception");
            bail!("{msg}");
        }
        Ok(res.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }

    async fn with_control(&self, tab_id: &str, selector: &str, body: &str) -> Result<Value> {
        let is_ref = selector.starts_with("@e");
        let key = serde_json::to_string(selector)?;
        let lookup = if is_ref {
            format!("globalThis.snapshotRefs?.get({key})")
        } else {
            format!("document.querySelector({key})")
        };
        let js = format!(
            "(() => {{ const el = {lookup}; if (!el?.isConnected || el.ownerDocument !== document) return null; {body} }})()"
        );
        let value = self.evaluate(tab_id, &js, is_ref).await?;
        if value.is_null() {
            let msg = if is_ref {
                "Unknown or stale element ref. Take a new snapshot of this tab."
            } else {
                "Selector not found"
            };
            bail!(crate::sync::bad_request(msg));
        }
        Ok(value)
    }

    pub async fn click(&self, tab_id: &str, req: ClickRequest) -> Result<TabScreenshot> {
        let (cdp, sid) = self.session_for_target(tab_id).await?;
        let selector = req.selector.as_deref().filter(|s| !s.trim().is_empty());
        let (x, y) = if let Some(selector) = selector {
            let point = self
                .with_control(
                    tab_id,
                    selector,
                    r#"
                el.scrollIntoView({block:'center', inline:'center', behavior:'instant'});
                for (const rect of el.getClientRects()) {
                    const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
                    const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
                    if (right <= left || bottom <= top) continue;
                    const x = (left + right) / 2, y = (top + bottom) / 2;
                    if (el.contains(document.elementFromPoint(x, y))) return [x, y];
                }
                throw new Error('Element is hidden or covered');
            "#,
                )
                .await?;
            serde_json::from_value::<(f64, f64)>(point)?
        } else if let (Some(x), Some(y)) = (req.x, req.y) {
            (x, y)
        } else {
            bail!("Provide either selector or (x, y)");
        };
        cdp.send(
            Some(&sid),
            "Input.dispatchMouseEvent",
            json!({ "type": "mouseMoved", "x": x, "y": y }),
        )
        .await?;
        if let Some(selector) = selector {
            let hit = format!("return el.contains(document.elementFromPoint({x}, {y}));");
            if self.with_control(tab_id, selector, &hit).await? != true {
                bail!("Element is hidden or covered after hovering");
            }
        }
        for kind in ["mousePressed", "mouseReleased"] {
            cdp.send(
                Some(&sid),
                "Input.dispatchMouseEvent",
                json!({ "type": kind, "x": x, "y": y, "button": "left", "clickCount": 1 }),
            )
            .await?;
        }
        tokio::time::sleep(Duration::from_millis(350)).await;
        self.capture_shot(&cdp, &sid, tab_id).await
    }

    pub async fn type_text(&self, tab_id: &str, req: TypeRequest) -> Result<TabScreenshot> {
        let (cdp, sid) = self.session_for_target(tab_id).await?;
        if let Some(selector) = req.selector.as_deref().filter(|s| !s.trim().is_empty()) {
            let focused = self
                .with_control(
                    tab_id,
                    selector,
                    "el.focus(); return document.activeElement === el && el.isConnected;",
                )
                .await?;
            if focused != true {
                bail!(crate::sync::bad_request(
                    "Selected element did not receive focus"
                ));
            }
        }
        if !req.text.is_empty() {
            cdp.send(Some(&sid), "Input.insertText", json!({ "text": req.text }))
                .await?;
        }
        if req.enter {
            for kind in ["keyDown", "keyUp"] {
                cdp.send(
                    Some(&sid),
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": kind,
                        "key": "Enter",
                        "code": "Enter",
                        "windowsVirtualKeyCode": 13,
                        "nativeVirtualKeyCode": 13,
                    }),
                )
                .await?;
            }
        }
        tokio::time::sleep(Duration::from_millis(350)).await;
        self.capture_shot(&cdp, &sid, tab_id).await
    }

    pub async fn close_tab(&self, tab_id: &str) -> Result<()> {
        let mut guard = self.state.lock().await;
        if let Some(running) = guard.as_mut() {
            running.sessions.remove(tab_id);
            let _ = running
                .cdp
                .send(None, "Target.closeTarget", json!({ "targetId": tab_id }))
                .await;
        }
        Ok(())
    }

    pub async fn press(&self, tab_id: &str, key: &str) -> Result<TabScreenshot> {
        let (cdp, sid) = self.session_for_target(tab_id).await?;
        let (key_name, code, vk, text) = key_info(key)?;
        let mut down = json!({
            "type": if text.is_some() { "keyDown" } else { "rawKeyDown" },
            "key": key_name,
            "code": code,
            "windowsVirtualKeyCode": vk,
            "nativeVirtualKeyCode": vk,
        });
        if let Some(t) = &text {
            down["text"] = json!(t);
            down["unmodifiedText"] = json!(t);
        }
        cdp.send(Some(&sid), "Input.dispatchKeyEvent", down).await?;
        cdp.send(
            Some(&sid),
            "Input.dispatchKeyEvent",
            json!({
                "type": "keyUp",
                "key": key_name,
                "code": code,
                "windowsVirtualKeyCode": vk,
                "nativeVirtualKeyCode": vk,
            }),
        )
        .await?;
        tokio::time::sleep(Duration::from_millis(350)).await;
        self.capture_shot(&cdp, &sid, tab_id).await
    }

    pub async fn navigate(&self, tab_id: &str, url: &str) -> Result<TabScreenshot> {
        if !crate::sync::valid_http_url(url) {
            bail!("Expected a valid http:// or https:// URL");
        }
        let (cdp, sid) = self.session_for_target(tab_id).await?;
        let mut events = cdp.subscribe();
        cdp.send(Some(&sid), "Page.navigate", json!({ "url": url }))
            .await?;
        let _ = timeout(Duration::from_secs(8), async {
            while let Ok(ev) = events.recv().await {
                if ev.session_id.as_deref() == Some(sid.as_str())
                    && matches!(
                        ev.method.as_str(),
                        "Page.loadEventFired" | "Page.domContentEventFired"
                    )
                {
                    break;
                }
            }
        })
        .await;
        tokio::time::sleep(Duration::from_millis(350)).await;
        self.capture_shot(&cdp, &sid, tab_id).await
    }

    pub async fn scroll(
        &self,
        tab_id: &str,
        x: f64,
        y: f64,
        delta_x: f64,
        delta_y: f64,
    ) -> Result<TabScreenshot> {
        let (cdp, sid) = self.session_for_target(tab_id).await?;
        cdp.send(
            Some(&sid),
            "Input.dispatchMouseEvent",
            json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": delta_x, "deltaY": delta_y }),
        )
        .await?;
        tokio::time::sleep(Duration::from_millis(350)).await;
        self.capture_shot(&cdp, &sid, tab_id).await
    }
}

/// `(key, code, virtual key code, text)` for a named key or a single printable character.
fn key_info(key: &str) -> Result<(String, String, i64, Option<String>)> {
    let named: &[(&str, &str, i64, Option<&str>)] = &[
        ("Enter", "Enter", 13, Some("\r")),
        ("Tab", "Tab", 9, None),
        ("Escape", "Escape", 27, None),
        ("Backspace", "Backspace", 8, None),
        ("Delete", "Delete", 46, None),
        ("ArrowUp", "ArrowUp", 38, None),
        ("ArrowDown", "ArrowDown", 40, None),
        ("ArrowLeft", "ArrowLeft", 37, None),
        ("ArrowRight", "ArrowRight", 39, None),
        ("Home", "Home", 36, None),
        ("End", "End", 35, None),
        ("PageUp", "PageUp", 33, None),
        ("PageDown", "PageDown", 34, None),
        ("Space", "Space", 32, Some(" ")),
    ];
    if let Some((k, code, vk, text)) = named.iter().find(|(k, ..)| k.eq_ignore_ascii_case(key)) {
        let key_name = if *k == "Space" { " " } else { k };
        return Ok((
            key_name.to_string(),
            code.to_string(),
            *vk,
            text.map(ToOwned::to_owned),
        ));
    }
    let mut chars = key.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) => {
            let upper = c.to_ascii_uppercase();
            let code = if c.is_ascii_alphabetic() {
                format!("Key{upper}")
            } else if c.is_ascii_digit() {
                format!("Digit{c}")
            } else {
                String::new()
            };
            Ok((c.to_string(), code, upper as i64, Some(c.to_string())))
        }
        _ => bail!(
            "Unsupported key '{key}' (use a single character or Enter, Tab, Escape, Backspace, Delete, Arrow*, Home, End, PageUp, PageDown, Space)"
        ),
    }
}

/// Owns one isolated headless/headed Chromium per vault, created lazily.
#[derive(Clone)]
pub struct BrowserManager {
    data_dir: PathBuf,
    store: SyncStore,
    headed: bool,
    vaults: Arc<std::sync::Mutex<HashMap<String, VaultBrowser>>>,
}

impl BrowserManager {
    pub fn new(data_dir: &Path, store: SyncStore, headed: bool) -> Self {
        let mgr = Self {
            data_dir: data_dir.to_path_buf(),
            store,
            headed,
            vaults: Arc::new(std::sync::Mutex::new(HashMap::new())),
        };
        // Push cookie changes from peers and live browser clients into running vault browsers.
        let bg = mgr.clone();
        tokio::spawn(async move {
            let mut rx = bg.store.subscribe_events();
            loop {
                match rx.recv().await {
                    Ok(StoreEvent::BundleApplied {
                        vault_id,
                        source: Source::Remote { .. } | Source::Client { .. },
                        cookie_upserts,
                        cookie_deletes,
                        ..
                    }) => {
                        let Some(vb) = bg.existing(&vault_id) else {
                            continue;
                        };
                        if vb.is_running().await
                            && (!cookie_upserts.is_empty() || !cookie_deletes.is_empty())
                        {
                            let _ = vb
                                .apply_cookie_delta(&cookie_upserts, &cookie_deletes)
                                .await;
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
        });
        mgr
    }

    pub fn headed(&self) -> bool {
        self.headed
    }

    fn existing(&self, vault_id: &str) -> Option<VaultBrowser> {
        self.vaults
            .lock()
            .expect("browser map")
            .get(vault_id)
            .cloned()
    }

    /// The isolated browser for `vault_id` (not launched until first use).
    pub fn vault(&self, vault_id: &str) -> VaultBrowser {
        self.vaults
            .lock()
            .expect("browser map")
            .entry(vault_id.to_string())
            .or_insert_with(|| {
                VaultBrowser::new(&self.data_dir, vault_id, self.store.clone(), self.headed)
            })
            .clone()
    }

    pub async fn statuses(&self) -> Vec<BrowserStatus> {
        let all: Vec<VaultBrowser> = self
            .vaults
            .lock()
            .expect("browser map")
            .values()
            .cloned()
            .collect();
        let mut out = Vec::with_capacity(all.len());
        for vb in all {
            out.push(vb.status().await);
        }
        out.sort_by(|a, b| a.vault_id.cmp(&b.vault_id));
        out
    }

    /// Shuts down a deleted vault's browser and removes its profile from disk.
    pub async fn drop_vault(&self, vault_id: &str) -> Result<()> {
        let removed = self.vaults.lock().expect("browser map").remove(vault_id);
        if let Some(vb) = removed {
            vb.shutdown().await;
        }
        let dir = self.data_dir.join("profiles").join(vault_id);
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    pub async fn shutdown(&self) {
        let all: Vec<VaultBrowser> = self
            .vaults
            .lock()
            .expect("browser map")
            .values()
            .cloned()
            .collect();
        for vb in all {
            vb.shutdown().await;
        }
    }
}

pub fn decode_png_b64(b64: &str) -> Result<Vec<u8>> {
    base64::engine::general_purpose::STANDARD
        .decode(b64)
        .context("Invalid base64 PNG")
}

#[cfg(all(test, target_os = "linux"))]
mod linux_launch_tests {
    use super::*;

    #[test]
    fn packaged_browsers_precede_the_playwright_cache_unless_overridden() -> Result<()> {
        let root = tempfile::tempdir()?;
        let cache = root.path().join("ms-playwright");
        let browser = cache.join("chromium-1259/chrome-linux64/chrome");
        let package = root.path().join("installed");
        let custom = root.path().join("custom");
        std::fs::create_dir_all(browser.parent().unwrap())?;
        for path in [&browser, &package, &custom] {
            std::fs::write(path, [])?;
        }
        let installed = &[package.to_str().unwrap()];
        assert_eq!(
            find_chromium(Some(custom.clone()), installed, Some(cache.clone()))?,
            custom
        );
        assert_eq!(
            find_chromium(None, installed, Some(cache.clone()))?,
            package
        );
        std::fs::remove_file(&package)?;
        assert_eq!(find_chromium(None, installed, Some(cache))?, browser);
        Ok(())
    }

    #[test]
    fn agent_browsers_keep_sandboxing_and_leave_the_companion_to_sq() {
        for headed in [false, true] {
            let cmd = chromium_command(Path::new("chrome"), Path::new("/profile"), headed);
            let args: Vec<_> = cmd
                .as_std()
                .get_args()
                .map(|a| a.to_str().unwrap())
                .collect();
            assert!(!args.iter().any(|arg| arg.contains("sandbox")), "{args:?}");
            assert!(args.contains(&"--squishy-no-sidecar"));
            assert!(args.contains(&"--executor-disable-agent-server"));
            assert_eq!(args.contains(&"--headless=new"), !headed);
        }
    }

    async fn startup(stderr: &str) -> Result<String> {
        read_devtools_url(&mut stderr.as_bytes().lines()).await
    }

    #[tokio::test]
    async fn sandbox_failures_give_install_guidance_without_exposing_browser_output() {
        for reason in [
            "FATAL:zygote_host_impl_linux.cc:145] No usable sandbox!",
            "FATAL:setuid_sandbox_host.cc:172] The SUID sandbox helper binary was found, but is not configured correctly.",
            "FATAL:sandbox/linux/services/credentials.cc:131] Check failed: Permission denied (13)",
            "Failed to move to new namespace: Operation not permitted",
        ] {
            let err = startup(&format!("private profile path\n{reason}\nCrash report\n"))
                .await
                .unwrap_err()
                .to_string();
            assert!(
                err.contains("sandbox") && err.contains("SQ_CHROME"),
                "{err}"
            );
            assert!(!err.contains("private") && !err.contains(reason));
        }
    }

    #[tokio::test]
    async fn root_error_identifies_the_user_requirement() {
        let err = startup("Running as root without --no-sandbox is not supported.")
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("non-root"), "{err}");
        assert!(!err.contains("--no-sandbox"));
    }

    #[tokio::test]
    async fn other_launch_failures_stay_private_and_warnings_do_not_block_startup() {
        let err = startup("private profile path: Permission denied (13)")
            .await
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "Chromium exited before printing DevTools URL"
        );
        let ws = "ws://127.0.0.1:3333/devtools/browser/test";
        let output = format!("WARNING: sandbox initialization\nDevTools listening on {ws}\n");
        assert_eq!(startup(&output).await.unwrap(), ws);
    }
}

#[cfg(test)]
mod sync_back_tests {
    use super::*;

    fn cookie(domain: &str, name: &str, value: &str) -> SyncedCookie {
        SyncedCookie {
            name: name.into(),
            value: value.into(),
            domain: domain.into(),
            path: "/".into(),
            secure: false,
            http_only: false,
            host_only: !domain.starts_with('.'),
            same_site: "lax".into(),
            expiration_date: None,
            session: true,
            store_id: "0".into(),
            partition_key: None,
        }
    }

    /// The baseline right after a reconciliation in which Chromium accepted the whole vault.
    fn agreed(cookies: &[SyncedCookie]) -> CookieBaseline {
        baseline(cookies, cookies)
    }

    /// The baseline after Chromium was reset to `vault` but ended up holding `browser`.
    fn baseline(vault: &[SyncedCookie], browser: &[SyncedCookie]) -> CookieBaseline {
        let vault = by_site(vault.iter().cloned());
        let browser = by_site(browser.iter().cloned());
        vault
            .keys()
            .chain(browser.keys())
            .map(|site| {
                let entry = SiteBaseline {
                    vault: vault.get(site).cloned().unwrap_or_default(),
                    browser: browser.get(site).cloned().unwrap_or_default(),
                };
                (site.clone(), entry)
            })
            .collect()
    }

    fn deleted(plan: &SyncBackPlan) -> Vec<(String, String)> {
        plan.deletes
            .iter()
            .map(|d| (d.domain_bare(), d.name.clone()))
            .collect()
    }

    fn stale(sites: &[&str]) -> BTreeSet<String> {
        sites.iter().map(|s| s.to_string()).collect()
    }

    /// The vault after committing `plan` on top of `vault`.
    fn committed(vault: &[SyncedCookie], plan: &SyncBackPlan) -> Vec<SyncedCookie> {
        let mut jar: BTreeMap<CookieKey, SyncedCookie> =
            vault.iter().map(|c| (c.key(), c.clone())).collect();
        for d in &plan.deletes {
            jar.remove(&d.key());
        }
        for c in &plan.upserts {
            jar.insert(c.key(), c.clone());
        }
        jar.into_values().collect()
    }

    #[test]
    fn cookies_deleted_in_chromium_sync_back_as_deletes() {
        let login = cookie("app.test", "login", "v1");
        let persist = cookie(".app.test", "persist", "1");
        let keep = cookie("app.test", "keep", "k");
        let other = cookie("other.test", "sid", "o");
        let vault = vec![login.clone(), persist.clone(), keep.clone(), other.clone()];
        let base = agreed(&vault);

        let browser = vec![keep.clone(), other.clone()];
        let plan = plan_sync_back(browser.clone(), &vault, &base);

        assert_eq!(
            deleted(&plan),
            vec![
                ("app.test".to_string(), "login".to_string()),
                ("app.test".to_string(), "persist".to_string()),
            ]
        );
        assert!(plan.upserts.is_empty() && plan.stale_sites.is_empty());
        assert_eq!(plan.baseline, agreed(&[keep, other]));
        // Committing the plan leaves nothing to do on the next sync-back.
        let after = plan_sync_back(browser, &committed(&vault, &plan), &plan.baseline);
        assert_eq!(
            after,
            SyncBackPlan {
                baseline: plan.baseline,
                ..Default::default()
            }
        );
    }

    #[test]
    fn a_newer_value_from_another_device_is_not_deleted() {
        let old = cookie("app.test", "session", "v1");
        let rotated = cookie("app.test", "session", "v2-from-chrome");
        // Chromium dropped `session` while the vault already moved on to Chrome's rotation.
        let base = agreed(&[old]);
        let plan = plan_sync_back(vec![], &[rotated], &base);
        assert_eq!(plan.deletes, vec![]);
        assert_eq!(plan.stale_sites, stale(&["app.test"]));
        assert_eq!(plan.baseline, base, "kept until the site is reset");
    }

    #[test]
    fn stale_browser_does_not_undo_a_rotation_or_logout() {
        let old = cookie("app.test", "session", "v1");
        let base = agreed(std::slice::from_ref(&old));
        for vault in [vec![], vec![cookie("app.test", "session", "v2")]] {
            let plan = plan_sync_back(vec![old.clone()], &vault, &base);
            assert!(plan.upserts.is_empty());
            assert!(plan.deletes.is_empty());
            assert_eq!(plan.stale_sites, stale(&["app.test"]));
            assert_eq!(plan.baseline, base);
        }
    }

    /// The agent signs out in Chromium (clears `sid` and `refresh`) while another device
    /// rotated `sid`. Merging per key would delete `refresh` next to the new `sid`.
    #[test]
    fn a_concurrent_change_to_a_site_is_never_mixed_with_chromiums() {
        let sid_a = cookie("app.test", "sid", "A");
        let refresh = cookie("app.test", "refresh", "R");
        let other = cookie("other.test", "x", "1");
        let base = agreed(&[sid_a, refresh.clone(), other.clone()]);
        let vault = vec![cookie("app.test", "sid", "B"), refresh, other.clone()];

        // The agent also cleared `other.test`, which no other device touched.
        let plan = plan_sync_back(vec![], &vault, &base);

        assert_eq!(plan.upserts, vec![]);
        assert_eq!(deleted(&plan), vec![("other.test".into(), "x".into())]);
        assert_eq!(plan.stale_sites, stale(&["app.test"]));
        assert_eq!(plan.baseline["app.test"], base["app.test"]);
    }

    /// Chromium rejected a rotation. Its old value must not overwrite the new one later,
    /// and a cookie the vault holds but Chromium never had must not be deleted.
    #[test]
    fn a_rejected_rotation_never_overwrites_or_deletes_the_new_value() {
        let old = cookie("app.test", "sid", "old");
        let new = cookie("app.test", "sid", "new");
        let pref = cookie("app.test", "pref", "1");
        let vault = vec![new.clone(), pref.clone()];

        // The reset could not expire `old` and Chromium rejected `new`.
        let base = baseline(&vault, &[old.clone(), pref.clone()]);
        let plan = plan_sync_back(vec![old.clone(), pref.clone()], &vault, &base);
        assert_eq!(
            plan,
            SyncBackPlan {
                baseline: base.clone(),
                ..Default::default()
            }
        );

        let disappeared = plan_sync_back(vec![pref.clone()], &vault, &base);
        assert!(disappeared.deletes.is_empty());
        assert_eq!(
            disappeared.baseline["app.test"].vault,
            base["app.test"].vault
        );

        // The reset expired `old` and Chromium rejected `new`: Chromium holds no `sid`.
        let base = baseline(&vault, std::slice::from_ref(&pref));
        let plan = plan_sync_back(vec![pref.clone()], &vault, &base);
        assert_eq!(
            plan,
            SyncBackPlan {
                baseline: base,
                ..Default::default()
            }
        );

        // Something the agent does to `sid` afterwards is a real change and still syncs back.
        let base = baseline(&vault, &[old, pref.clone()]);
        let mine = cookie("app.test", "sid", "agent");
        let plan = plan_sync_back(vec![mine.clone(), pref], &vault, &base);
        assert_eq!(plan.upserts, vec![mine]);
    }

    #[test]
    fn cookies_never_reconciled_with_the_vault_are_not_deleted() {
        // The vault gained `fresh` from another device before it reached Chromium.
        let fresh = cookie("app.test", "fresh", "1");
        let plan = plan_sync_back(vec![], std::slice::from_ref(&fresh), &CookieBaseline::new());
        assert_eq!(plan.deletes, vec![]);
        assert!(plan.upserts.is_empty());
        assert_eq!(plan.stale_sites, stale(&["app.test"]));
    }

    #[test]
    fn deletes_already_in_the_vault_are_not_repeated() {
        let gone = cookie("app.test", "gone", "1");
        let base = baseline(&[], std::slice::from_ref(&gone));
        let plan = plan_sync_back(vec![], &[], &base);
        assert_eq!(plan, SyncBackPlan::default());
    }

    #[test]
    fn deletes_keep_the_path_and_partition_of_the_deleted_cookie() {
        let mut deep = cookie("app.test", "k", "app");
        deep.path = "/app".into();
        let root = cookie("app.test", "k", "root");
        let mut chips = cookie("embed.test", "k", "p");
        chips.partition_key = Some(PartitionKey {
            top_level_site: Some("https://app.test".into()),
            has_cross_site_ancestor: Some(true),
        });
        let vault = vec![deep.clone(), root.clone(), chips.clone()];

        let plan = plan_sync_back(vec![root], &vault, &agreed(&vault));

        let mut got: Vec<CookieKey> = plan.deletes.iter().map(CookieDelete::key).collect();
        got.sort();
        let mut want = vec![deep.key(), chips.key()];
        want.sort();
        assert_eq!(got, want);
        assert_eq!(
            plan.deletes
                .iter()
                .find(|d| d.name == "k" && d.partition_key.is_some())
                .unwrap()
                .partition_key,
            chips.partition_key
        );
    }

    #[test]
    fn same_value_cookie_attributes_sync_once_without_echoing_chromium_normalization() {
        let mut saved = cookie("app.test", "theme", "blue");
        saved.session = false;
        saved.expiration_date = Some(1_900_000_000.123_456);
        let mut observed = saved.clone();
        observed.expiration_date = Some(1_900_000_000.123);
        let vault = [saved.clone()];
        let base = baseline(&vault, std::slice::from_ref(&observed));
        let idle = plan_sync_back(vec![observed.clone()], &vault, &base);
        assert_eq!(
            idle,
            SyncBackPlan {
                baseline: base.clone(),
                ..Default::default()
            }
        );

        let mut renewed = observed.clone();
        renewed.expiration_date = Some(1_900_000_600.0);
        let mut session = observed.clone();
        session.session = true;
        session.expiration_date = None;
        let mut strict = observed.clone();
        strict.same_site = "strict".into();
        let mut secure = observed.clone();
        secure.secure = true;
        let mut http_only = observed;
        http_only.http_only = true;
        for edit in [renewed, session, strict, secure, http_only] {
            let plan = plan_sync_back(vec![edit.clone()], &vault, &base);
            assert_eq!(plan.upserts, std::slice::from_ref(&edit));
            assert!(plan.deletes.is_empty() && plan.stale_sites.is_empty());
            let after = committed(&vault, &plan);
            assert_eq!(plan.baseline, agreed(&after));
            assert_eq!(
                plan_sync_back(vec![edit], &after, &plan.baseline),
                SyncBackPlan {
                    baseline: plan.baseline,
                    ..Default::default()
                }
            );
        }
    }

    #[test]
    fn refreshing_a_stale_cookie_cannot_undo_a_rejected_rotation_or_logout() {
        let old = cookie("app.test", "theme", "blue");
        let mut refreshed = old.clone();
        refreshed.session = false;
        refreshed.expiration_date = Some(1_900_000_000.0);
        for vault in [vec![cookie("app.test", "theme", "red")], vec![]] {
            let base = baseline(&vault, std::slice::from_ref(&old));
            let plan = plan_sync_back(vec![refreshed.clone()], &vault, &base);
            assert!(plan.upserts.is_empty() && plan.deletes.is_empty());
            assert_eq!(
                plan.baseline,
                baseline(&vault, std::slice::from_ref(&refreshed))
            );
            let gone = plan_sync_back(vec![], &vault, &plan.baseline);
            assert!(gone.upserts.is_empty() && gone.deletes.is_empty());
        }
    }

    #[test]
    fn upserts_still_sync_back_and_join_the_baseline() {
        let login = cookie("app.test", "agentlogin", "yes");
        let changed = cookie("app.test", "pref", "new");
        let vault = vec![cookie("app.test", "pref", "old")];
        let browser = vec![login.clone(), changed.clone()];
        let plan = plan_sync_back(browser.clone(), &vault, &agreed(&vault));
        assert_eq!(plan.upserts, vec![login.clone(), changed.clone()]);
        assert_eq!(plan.deletes, vec![]);
        assert_eq!(plan.baseline, agreed(&[login, changed]));
        let after = plan_sync_back(browser, &committed(&vault, &plan), &plan.baseline);
        assert!(
            after.upserts.is_empty() && after.deletes.is_empty() && after.stale_sites.is_empty()
        );
    }

    /// The baseline a sync-back predicts must equal what the store then holds. Otherwise the next
    /// sync-back would take the agent's own write for another device's and reset the site.
    #[tokio::test]
    async fn a_committed_sync_back_matches_the_stored_site() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        let vault = "personal".to_string();
        let kept = cookie("app.test", "keep", "1");
        let gone = cookie("app.test", "gone", "1");
        store
            .apply_cookie_delta(
                vault.clone(),
                "peer".into(),
                vec![kept.clone(), gone.clone()],
                vec![],
                vec![],
                Source::Local,
            )
            .await?;
        let saved = store.all_cookies(vault.clone()).await?;
        let login = cookie_from_cdp(&json!({
            "name": "login", "value": "yes", "domain": ".app.test", "path": "/",
            "secure": true, "httpOnly": true, "sameSite": "None",
            "expires": 1_900_000_000.123_456, "session": false,
            "partitionKey": { "topLevelSite": "https://top.test", "hasCrossSiteAncestor": false },
        }))
        .unwrap();
        let browser = vec![kept, login];

        let plan = plan_sync_back(browser.clone(), &saved, &agreed(&saved));
        assert_eq!((plan.upserts.len(), plan.deletes.len()), (1, 1));
        store
            .apply_cookie_delta(
                vault.clone(),
                "agent".into(),
                plan.upserts,
                plan.deletes,
                saved,
                Source::Headless,
            )
            .await?;

        let saved = store.all_cookies(vault).await?;
        let again = plan_sync_back(browser, &saved, &plan.baseline);
        assert_eq!(
            again,
            SyncBackPlan {
                baseline: plan.baseline,
                ..Default::default()
            }
        );
        Ok(())
    }

    #[test]
    fn cdp_cookies_convert_to_vault_cookies() {
        let host = cookie_from_cdp(&json!({
            "name": "persist", "value": "1", "domain": "h1.localhost", "path": "/",
            "secure": false, "httpOnly": true, "sameSite": "Lax", "expires": 2e9, "session": false,
        }))
        .unwrap();
        assert!(host.host_only && host.http_only && !host.session);
        assert_eq!(host.expiration_date, Some(2e9));
        assert_eq!(host.same_site, "lax");
        let session = cookie_from_cdp(&json!({
            "name": "s", "value": "", "domain": ".h1.localhost", "expires": -1, "session": true,
        }))
        .unwrap();
        assert!(!session.host_only && session.session && session.expiration_date.is_none());
        assert_eq!(session.key(), cookie(".h1.localhost", "s", "").key());
        assert!(cookie_from_cdp(&json!({ "value": "x", "domain": "a.test" })).is_none());
    }
}
