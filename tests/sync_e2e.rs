//! End-to-end tests for Squishy full-browser sync and always-on headless Chromium hydration.
//!
//! Every test spawns the compiled `sq serve --port <free> --data-dir <tmp> --lazy-browser`
//! binary and, where a signed-in site is needed, a real local Axum app server whose `/app`
//! route only signs in when the synced `HttpOnly` session cookie arrives in the `Cookie`
//! header. The page then reads localStorage and IndexedDB (including structured-clone types)
//! so the tests can prove the remote Chromium was hydrated losslessly.

use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use axum::{
    Router,
    extract::State,
    http::{HeaderMap, StatusCode as AxumStatus, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use base64::Engine;
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::{sleep, timeout},
};

const SESSION_TOKEN: &str = "secret-http-only-token";
const ROTATED_TOKEN: &str = "rotated-http-only-token";
const PNG_PREFIX: &str = "iVBORw0KGgo";

// ---------------------------------------------------------------------------------------------
// Process helpers: `sq serve` launches Chromium as a child process. `sq` has no signal handler,
// so killing it would orphan Chromium; the harness therefore manages the whole process tree.
// ---------------------------------------------------------------------------------------------

/// The port in the address that `sq serve --port 0` prints.
fn announced_port(address: &str) -> Result<u16> {
    let port = address.trim().strip_prefix("http://127.0.0.1:");
    let port = port.with_context(|| format!("sq announced {address:?}"))?;
    Ok(port.parse()?)
}

/// Every process as `(pid, ppid, state)`.
fn all_processes() -> Vec<(u32, u32, char)> {
    let output = std::process::Command::new("ps")
        .args(["-axo", "pid=,ppid=,state="])
        .output()
        .expect("ps");
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            Some((
                fields.next()?.parse().ok()?,
                fields.next()?.parse().ok()?,
                fields.next()?.chars().next()?,
            ))
        })
        .collect()
}

/// Returns `(ppid, state)` for a live process, or `None` if it no longer exists.
fn proc_stat(pid: u32) -> Option<(u32, char)> {
    if !cfg!(target_os = "linux") {
        let (_, ppid, state) = all_processes().into_iter().find(|p| p.0 == pid)?;
        return Some((ppid, state));
    }
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Format: pid (comm) state ppid ... — comm may contain spaces/parens, so split at the last ')'.
    let rest = &stat[stat.rfind(')')? + 2..];
    let mut fields = rest.split_whitespace();
    let state = fields.next()?.chars().next()?;
    let ppid = fields.next()?.parse().ok()?;
    Some((ppid, state))
}

fn proc_alive(pid: u32) -> bool {
    matches!(proc_stat(pid), Some((_, state)) if state != 'Z' && state != 'X')
}

fn direct_children(pid: u32) -> Vec<u32> {
    if !cfg!(target_os = "linux") {
        let children = all_processes().into_iter().filter(|p| p.1 == pid);
        return children.map(|p| p.0).collect();
    }
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
        .filter(|&child| proc_stat(child).is_some_and(|(ppid, _)| ppid == pid))
        .collect()
}

fn descendants(pid: u32) -> Vec<u32> {
    let mut out = Vec::new();
    let mut queue = vec![pid];
    while let Some(parent) = queue.pop() {
        for child in direct_children(parent) {
            if !out.contains(&child) {
                out.push(child);
                queue.push(child);
            }
        }
    }
    out
}

fn signal(pids: &[u32], sig: &str) {
    if pids.is_empty() {
        return;
    }
    let _ = std::process::Command::new("kill")
        .arg(format!("-{sig}"))
        .args(pids.iter().map(u32::to_string))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

async fn wait_for_exit(pids: &[u32], within: Duration) -> bool {
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        if pids.iter().all(|&pid| !proc_alive(pid)) {
            return true;
        }
        sleep(Duration::from_millis(50)).await;
    }
    pids.iter().all(|&pid| !proc_alive(pid))
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs_f64()
}

// ---------------------------------------------------------------------------------------------
// Squishy daemon harness
// ---------------------------------------------------------------------------------------------

#[derive(Clone)]
struct Api {
    client: Client,
    base: String,
    token: String,
}

impl Api {
    fn new(base: String, token: String) -> Result<Self> {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(header::AUTHORIZATION, format!("Bearer {token}").parse()?);
        Ok(Self {
            client: Client::builder()
                .no_proxy()
                .default_headers(headers)
                .timeout(Duration::from_secs(90))
                .build()?,
            base,
            token,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    async fn get(&self, path: &str) -> Result<Value> {
        let response = self.client.get(self.url(path)).send().await?;
        let status = response.status();
        let body = response.text().await?;
        ensure!(status.is_success(), "GET {path} -> {status}: {body}");
        serde_json::from_str(&body).with_context(|| format!("GET {path} returned non-JSON: {body}"))
    }

    async fn get_query(&self, path: &str, query: &[(&str, &str)]) -> Result<Value> {
        let response = self.client.get(self.url(path)).query(query).send().await?;
        let status = response.status();
        let body = response.text().await?;
        ensure!(
            status.is_success(),
            "GET {path} {query:?} -> {status}: {body}"
        );
        Ok(serde_json::from_str(&body)?)
    }

    async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        let response = self.client.post(self.url(path)).json(body).send().await?;
        let status = response.status();
        let text = response.text().await?;
        ensure!(status.is_success(), "POST {path} -> {status}: {text}");
        serde_json::from_str(&text)
            .with_context(|| format!("POST {path} returned non-JSON: {text}"))
    }

    /// `GET` that maps 404 to `None`.
    async fn get_opt(&self, path: &str) -> Result<Option<Value>> {
        let response = self.client.get(self.url(path)).send().await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let status = response.status();
        let body = response.text().await?;
        ensure!(status.is_success(), "GET {path} -> {status}: {body}");
        Ok(Some(serde_json::from_str(&body)?))
    }

    /// The default vault's sync summary from `/v1/status`.
    async fn summary(&self) -> Result<Value> {
        let status = self.get("/v1/status").await?;
        status["sync"]
            .as_array()
            .and_then(|s| s.iter().find(|v| v["vaultId"] == VAULT))
            .cloned()
            .with_context(|| format!("no {VAULT} sync summary: {status:#}"))
    }

    /// The default vault's headless Chromium status (not running until first used).
    async fn browser(&self) -> Result<Value> {
        let status = self.get("/v1/status").await?;
        Ok(status["browsers"]
            .as_array()
            .and_then(|b| b.iter().find(|v| v["vaultId"] == VAULT))
            .cloned()
            .unwrap_or_else(|| json!({ "vaultId": VAULT, "running": false })))
    }

    async fn open(&self, url: &str, tab_id: Option<&str>) -> Result<Value> {
        let mut body = json!({ "url": url, "target": "headless" });
        if let Some(tab) = tab_id {
            body["tabId"] = json!(tab);
        }
        let mut opened = self.post("/v1/tools/browser_open_tab", &body).await?;
        ensure!(
            opened["target"] == "headless",
            "open routed elsewhere: {opened:#}"
        );
        let image = opened
            .as_object_mut()
            .and_then(|o| o.remove("image"))
            .context("open result missing image")?;
        ensure!(
            image.as_str().is_some_and(|i| i.starts_with(PNG_PREFIX)),
            "open result image is not a base64 PNG"
        );
        Ok(opened)
    }

    async fn eval(&self, tab_id: &str, expression: &str) -> Result<Value> {
        let res = self
            .post(
                "/v1/tools/browser_eval",
                &json!({ "target": "headless", "tabId": tab_id, "expression": expression }),
            )
            .await?;
        Ok(res["value"].clone())
    }
}

struct Daemon {
    child: Child,
    pid: u32,
    port: u16,
    api: Api,
    stopped: bool,
}

impl Daemon {
    async fn start(data_dir: &Path) -> Result<Self> {
        Self::start_with(data_dir, |_| {}).await
    }

    async fn start_with(data_dir: &Path, configure: impl FnOnce(&mut Command)) -> Result<Self> {
        let mut command = Command::new(env!("CARGO_BIN_EXE_sq"));
        command
            .arg("serve")
            .arg("--port")
            .arg("0")
            .arg("--data-dir")
            .arg(data_dir)
            .arg("--lazy-browser")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        configure(&mut command);
        let mut child = command.spawn().context("failed to spawn sq serve")?;
        let pid = child.id().context("sq exited immediately")?;
        let stdout = child.stdout.take().context("missing sq stdout")?;
        let mut lines = BufReader::new(stdout).lines();
        let announced = timeout(Duration::from_secs(30), lines.next_line())
            .await
            .context("timed out waiting for sq serve to announce its URL")??
            .context("sq serve exited before announcing its URL")?;
        let port = announced_port(&announced)?;
        let base = format!("http://127.0.0.1:{port}");
        // Keep draining stdout so the daemon never blocks on a full pipe.
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        let token = std::fs::read_to_string(data_dir.join("local.token"))
            .context("sq serve did not write local.token")?
            .trim()
            .to_string();
        Ok(Self {
            child,
            pid,
            port,
            api: Api::new(base, token)?,
            stopped: false,
        })
    }

    /// Stops the daemon like a clean machine/daemon shutdown: Chromium gets SIGTERM first so it
    /// flushes its persistent profile (cookies, localStorage, IndexedDB) to disk, then `sq` exits.
    async fn stop_cleanly(mut self) -> Result<()> {
        let browsers = direct_children(self.pid);
        let tree = descendants(self.pid);
        signal(&browsers, "TERM");
        let browsers_exited = wait_for_exit(&browsers, Duration::from_secs(20)).await;
        self.child.start_kill().ok();
        let status = timeout(Duration::from_secs(10), self.child.wait())
            .await
            .context("sq serve did not exit")??;
        // Anything still around (helpers of a browser that ignored SIGTERM) is force-killed.
        let leftovers: Vec<u32> = tree.iter().copied().filter(|&p| proc_alive(p)).collect();
        signal(&leftovers, "KILL");
        self.stopped = true;
        ensure!(
            browsers_exited,
            "headless Chromium {browsers:?} did not shut down cleanly on SIGTERM"
        );
        ensure!(
            wait_for_exit(&tree, Duration::from_secs(10)).await,
            "Chromium helper processes survived daemon shutdown"
        );
        eprintln!("[sync_e2e] sq serve (pid {}) stopped: {status}", self.pid);
        let reconnect = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()?
            .get(format!("http://127.0.0.1:{}/v1/health", self.port))
            .send()
            .await;
        ensure!(
            reconnect.is_err(),
            "stopped daemon port {} still answers requests",
            self.port
        );
        Ok(())
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        if self.stopped {
            return;
        }
        let tree = descendants(self.pid);
        let _ = self.child.start_kill();
        signal(&tree, "KILL");
    }
}

// ---------------------------------------------------------------------------------------------
// Local "signed-in" app server
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct AppHit {
    cookie_header: Option<String>,
    status: u16,
}

#[derive(Clone, Default)]
struct AppLog(Arc<Mutex<Vec<AppHit>>>);

impl AppLog {
    fn last(&self) -> AppHit {
        self.0
            .lock()
            .unwrap()
            .last()
            .cloned()
            .expect("the app server was never hit")
    }

    fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }
}

struct TestApp {
    origin: String,
    log: AppLog,
    task: tokio::task::JoinHandle<()>,
}

impl TestApp {
    fn app_url(&self) -> String {
        format!("{}/app", self.origin)
    }
}

impl Drop for TestApp {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn parse_cookie_header(raw: &str) -> HashMap<String, String> {
    raw.split(';')
        .filter_map(|pair| {
            let (name, value) = pair.trim().split_once('=')?;
            Some((name.trim().to_string(), value.trim().to_string()))
        })
        .collect()
}

fn attr_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

const APP_PAGE: &str = r##"<!doctype html>
<html>
<head><meta charset="utf-8"><title>Squishy Test App</title></head>
<body data-auth="ok" data-session="__SESSION__" data-cookie-names="__COOKIE_NAMES__">
<h1>Signed in</h1>
<script>
window.__appReady = (async () => {
  const describe = async (v) => {
    if (v === null) return null;
    if (v === undefined) return { type: 'undefined' };
    if (typeof v === 'bigint') return { type: 'BigInt', value: v.toString() };
    if (typeof v !== 'object') return v;
    if (v instanceof Uint8Array) return { type: 'Uint8Array', bytes: Array.from(v) };
    if (v instanceof Date) return { type: 'Date', ms: v.getTime(), iso: v.toISOString() };
    if (v instanceof Blob) {
      const out = { type: 'Blob', mime: v.type, size: v.size, bytes: Array.from(new Uint8Array(await v.arrayBuffer())) };
      if (v.type.startsWith('text/')) out.text = await v.text();
      return out;
    }
    if (v instanceof Map) {
      const entries = [];
      for (const [k, x] of v) entries.push([await describe(k), await describe(x)]);
      return { type: 'Map', entries };
    }
    if (v instanceof Set) {
      const values = [];
      for (const x of v) values.push(await describe(x));
      return { type: 'Set', values };
    }
    if (Array.isArray(v)) {
      const out = [];
      for (const x of v) out.push(await describe(x));
      return out;
    }
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = await describe(v[k]);
    return out;
  };
  const req = (r) => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

  const out = {
    auth: document.body.dataset.auth,
    session: document.body.dataset.session,
    serverCookieNames: document.body.dataset.cookieNames.split(',').filter(Boolean),
    documentCookie: document.cookie,
    localStorage: {
      length: localStorage.length,
      account_name: localStorage.getItem('account_name'),
      theme: localStorage.getItem('theme'),
      settings: localStorage.getItem('settings'),
    },
  };

  try {
    const databases = (await indexedDB.databases())
      .map((d) => ({ name: d.name, version: d.version }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('app_state');
      r.onupgradeneeded = () => r.transaction.abort();
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error || new Error('app_state database missing'));
    });
    try {
      const tx = db.transaction(['messages', 'keys'], 'readonly');
      const messages = tx.objectStore('messages');
      const byChannel = messages.index('by_channel');
      const keys = tx.objectStore('keys');
      const meta = {
        databases,
        version: db.version,
        storeNames: Array.from(db.objectStoreNames),
        messagesKeyPath: messages.keyPath,
        messagesAutoIncrement: messages.autoIncrement,
        messagesIndexNames: Array.from(messages.indexNames),
        byChannel: { keyPath: byChannel.keyPath, unique: byChannel.unique, multiEntry: byChannel.multiEntry },
        keysKeyPath: keys.keyPath,
        keysAutoIncrement: keys.autoIncrement,
      };
      // Issue every request synchronously so the transaction stays active.
      const [allMessages, generalIds, generalRecords, randomCount, keyList, keyValues] = await Promise.all([
        req(messages.getAll()),
        req(byChannel.getAllKeys('general')),
        req(byChannel.getAll('general')),
        req(byChannel.count('random')),
        req(keys.getAllKeys()),
        req(keys.getAll()),
      ]);
      out.idb = {
        ...meta,
        generalIds,
        generalTexts: generalRecords.map((r) => r.text),
        randomCount,
        messages: await describe(allMessages),
        keys: await describe(keyList),
        values: await describe(keyValues),
        liveTypes: {
          bytesIsUint8Array: allMessages[0].attachments instanceof Uint8Array,
          sentAtIsDate: allMessages[0].sentAt instanceof Date,
          metaIsMap: allMessages[1].meta instanceof Map,
          reactionsIsSet: allMessages[1].reactions instanceof Set,
          seqIsBigInt: typeof allMessages[2].seq === 'bigint',
          fileIsBlob: allMessages[2].file instanceof Blob,
          bigIntMath: (allMessages[2].seq + 1n).toString(),
        },
      };
    } finally {
      db.close();
    }
  } catch (e) {
    out.idbError = String(e && e.message ? e.message : e);
  }
  return out;
})();
</script>
</body>
</html>"##;

const DENIED_PAGE: &str = r##"<!doctype html>
<html>
<head><meta charset="utf-8"><title>Unauthorized</title></head>
<body data-auth="denied" data-cookie-names="__COOKIE_NAMES__"><h1>401 Unauthorized</h1></body>
</html>"##;

async fn app_page(State(log): State<AppLog>, headers: HeaderMap) -> Response {
    let cookie_header = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let cookies = cookie_header
        .as_deref()
        .map(parse_cookie_header)
        .unwrap_or_default();
    let names: BTreeSet<&str> = cookies.keys().map(String::as_str).collect();
    let names = attr_escape(&names.into_iter().collect::<Vec<_>>().join(","));
    let session = match cookies.get("session_id").map(String::as_str) {
        Some(SESSION_TOKEN) => Some("original"),
        Some(ROTATED_TOKEN) => Some("rotated"),
        _ => None,
    };
    let (status, body) = match session {
        Some(generation) => (
            AxumStatus::OK,
            APP_PAGE
                .replace("__SESSION__", generation)
                .replace("__COOKIE_NAMES__", &names),
        ),
        None => (
            AxumStatus::UNAUTHORIZED,
            DENIED_PAGE.replace("__COOKIE_NAMES__", &names),
        ),
    };
    log.0.lock().unwrap().push(AppHit {
        cookie_header,
        status: status.as_u16(),
    });
    (status, [(header::CACHE_CONTROL, "no-store")], Html(body)).into_response()
}

async fn start_app() -> Result<TestApp> {
    let log = AppLog::default();
    let router = Router::new()
        .route("/app", get(app_page))
        .with_state(log.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.ok();
    });
    let origin = format!("http://127.0.0.1:{port}");
    // Sanity check: the app really rejects requests without the session cookie.
    let probe = Client::builder()
        .no_proxy()
        .build()?
        .get(format!("{origin}/app"))
        .send()
        .await?;
    ensure!(probe.status() == StatusCode::UNAUTHORIZED);
    let probe = Client::builder()
        .no_proxy()
        .build()?
        .get(format!("{origin}/app"))
        .header("Cookie", format!("session_id={SESSION_TOKEN}"))
        .send()
        .await?;
    ensure!(probe.status() == StatusCode::OK);
    log.0.lock().unwrap().clear();
    Ok(TestApp { origin, log, task })
}

// ---------------------------------------------------------------------------------------------
// Fixtures: cookies, localStorage, and `__sq_t`-encoded IndexedDB as the extension uploads them.
// ---------------------------------------------------------------------------------------------

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn sq_u8(bytes: &[u8]) -> Value {
    json!({ "__sq_t": "ta", "ctor": "Uint8Array", "v": b64(bytes) })
}

fn sq_date(ms: i64) -> Value {
    json!({ "__sq_t": "date", "v": ms })
}

fn sq_map(entries: Vec<(Value, Value)>) -> Value {
    json!({ "__sq_t": "map", "v": entries.into_iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>() })
}

fn sq_set(values: Vec<Value>) -> Value {
    json!({ "__sq_t": "set", "v": values })
}

fn sq_bigint(v: &str) -> Value {
    json!({ "__sq_t": "bigint", "v": v })
}

fn sq_blob(mime: &str, bytes: &[u8]) -> Value {
    json!({ "__sq_t": "blob", "mime": mime, "v": b64(bytes) })
}

const SENT_AT_MS: i64 = 1_765_843_200_123; // 2025-12-16T00:00:00.123Z
const CREATED_MS: i64 = 1_700_000_000_000; // 2023-11-14T22:13:20.000Z
const ATTACHMENT: [u8; 5] = [0, 1, 2, 250, 255];
const BLOB_TEXT: &str = "blob payload ✓ squishy";
const AVATAR_PNG: [u8; 12] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
const SEQ: &str = "9007199254740993123";
const NEGATIVE_BIG: &str = "-123456789012345678901234567890";

fn device_key() -> Vec<u8> {
    (0..32u32).map(|i| ((i * 37 + 11) % 256) as u8).collect()
}

fn local_storage_fixture() -> Value {
    json!({
        "account_name": "Riley Example",
        "theme": "midnight",
        "settings": "{\"density\":\"compact\",\"emoji\":\"🦀\"}",
    })
}

fn indexed_db_fixture() -> Value {
    json!([{
        "name": "app_state",
        "version": 2,
        "stores": [
            {
                "name": "messages",
                "keyPath": "id",
                "autoIncrement": false,
                "indexes": [
                    { "name": "by_channel", "keyPath": "channel", "unique": false, "multiEntry": false }
                ],
                "records": [
                    {
                        "key": 1,
                        "value": {
                            "id": 1,
                            "channel": "general",
                            "text": "hello squishy",
                            "sentAt": sq_date(SENT_AT_MS),
                            "attachments": sq_u8(&ATTACHMENT),
                        }
                    },
                    {
                        "key": 2,
                        "value": {
                            "id": 2,
                            "channel": "general",
                            "text": "second message",
                            "reactions": sq_set(vec![json!("👍"), json!("🎉")]),
                            "meta": sq_map(vec![
                                (json!("pinned"), json!(true)),
                                (json!("editCount"), json!(3)),
                            ]),
                        }
                    },
                    {
                        "key": 3,
                        "value": {
                            "id": 3,
                            "channel": "random",
                            "text": "big numbers",
                            "seq": sq_bigint(SEQ),
                            "file": sq_blob("text/plain", BLOB_TEXT.as_bytes()),
                        }
                    }
                ]
            },
            {
                "name": "keys",
                "keyPath": null,
                "autoIncrement": false,
                "indexes": [],
                "records": [
                    { "key": "device-key", "value": sq_u8(&device_key()) },
                    {
                        "key": ["compound", 7],
                        "value": {
                            "created": sq_date(CREATED_MS),
                            "tags": sq_set(vec![json!("work"), json!("squishy")]),
                            "lookup": sq_map(vec![
                                (json!("alpha"), sq_u8(&[1, 2, 3])),
                                (json!(7), sq_date(0)),
                            ]),
                        }
                    },
                    { "key": 42, "value": sq_bigint(NEGATIVE_BIG) },
                    { "key": "avatar", "value": sq_blob("image/png", &AVATAR_PNG) }
                ]
            }
        ]
    }])
}

const LS_KEYS: u64 = 3;
const IDB_RECORDS: u64 = 7;

fn origin_state(origin: &str) -> Value {
    json!({
        "origin": origin,
        "localStorage": local_storage_fixture(),
        "indexedDb": indexed_db_fixture(),
        "skippedRecords": 0,
    })
}

fn cookie_fixture() -> Value {
    let expires = now_secs() + 30.0 * 86_400.0;
    json!([
        {
            "name": "session_id",
            "value": SESSION_TOKEN,
            "domain": "127.0.0.1",
            "path": "/",
            "secure": false,
            "httpOnly": true,
            "hostOnly": true,
            "sameSite": "lax",
            "expirationDate": expires,
            "session": false,
            "storeId": "0",
        },
        {
            "name": "prefs",
            "value": "dark",
            "domain": "127.0.0.1",
            "path": "/",
            "secure": false,
            "httpOnly": false,
            "hostOnly": false,
            "sameSite": "lax",
            "expirationDate": expires,
            "session": false,
            "storeId": "0",
        },
        {
            "name": "tracking",
            "value": "abc123",
            "domain": ".squishy.test",
            "path": "/",
            "secure": true,
            "httpOnly": false,
            "hostOnly": false,
            "sameSite": "no_restriction",
            "expirationDate": expires,
            "session": false,
            "storeId": "0",
        }
    ])
}

fn u8_desc(bytes: &[u8]) -> Value {
    json!({ "type": "Uint8Array", "bytes": bytes })
}

fn date_desc(ms: i64, iso: &str) -> Value {
    json!({ "type": "Date", "ms": ms, "iso": iso })
}

fn expected_idb() -> Value {
    json!({
        "databases": [{ "name": "app_state", "version": 2 }],
        "version": 2,
        "storeNames": ["keys", "messages"],
        "messagesKeyPath": "id",
        "messagesAutoIncrement": false,
        "messagesIndexNames": ["by_channel"],
        "byChannel": { "keyPath": "channel", "unique": false, "multiEntry": false },
        "keysKeyPath": null,
        "keysAutoIncrement": false,
        "generalIds": [1, 2],
        "generalTexts": ["hello squishy", "second message"],
        "randomCount": 1,
        "messages": [
            {
                "attachments": u8_desc(&ATTACHMENT),
                "channel": "general",
                "id": 1,
                "sentAt": date_desc(SENT_AT_MS, "2025-12-16T00:00:00.123Z"),
                "text": "hello squishy",
            },
            {
                "channel": "general",
                "id": 2,
                "meta": { "type": "Map", "entries": [["pinned", true], ["editCount", 3]] },
                "reactions": { "type": "Set", "values": ["👍", "🎉"] },
                "text": "second message",
            },
            {
                "channel": "random",
                "file": {
                    "type": "Blob",
                    "mime": "text/plain",
                    "size": BLOB_TEXT.len(),
                    "bytes": BLOB_TEXT.as_bytes(),
                    "text": BLOB_TEXT,
                },
                "id": 3,
                "seq": { "type": "BigInt", "value": SEQ },
                "text": "big numbers",
            }
        ],
        // IndexedDB key order: numbers < strings < arrays.
        "keys": [42, "avatar", "device-key", ["compound", 7]],
        "values": [
            { "type": "BigInt", "value": NEGATIVE_BIG },
            { "type": "Blob", "mime": "image/png", "size": AVATAR_PNG.len(), "bytes": AVATAR_PNG },
            u8_desc(&device_key()),
            {
                "created": date_desc(CREATED_MS, "2023-11-14T22:13:20.000Z"),
                "lookup": {
                    "type": "Map",
                    "entries": [
                        ["alpha", u8_desc(&[1, 2, 3])],
                        [7, date_desc(0, "1970-01-01T00:00:00.000Z")],
                    ]
                },
                "tags": { "type": "Set", "values": ["work", "squishy"] },
            }
        ],
        "liveTypes": {
            "bytesIsUint8Array": true,
            "sentAtIsDate": true,
            "metaIsMap": true,
            "reactionsIsSet": true,
            "seqIsBigInt": true,
            "fileIsBlob": true,
            "bigIntMath": "9007199254740993124",
        }
    })
}

/// Asserts the signed-in page proved auth, exact localStorage and lossless IndexedDB.
fn assert_signed_in_state(
    state: &Value,
    session: &str,
    document_cookie: &str,
    server_cookie_names: &[&str],
) {
    assert_eq!(state["auth"], "ok", "page state: {state:#}");
    assert_eq!(state["session"], session, "page state: {state:#}");
    assert_eq!(
        state["documentCookie"], document_cookie,
        "document.cookie must expose exactly the non-HttpOnly cookies"
    );
    assert!(
        !state["documentCookie"]
            .as_str()
            .unwrap_or_default()
            .contains("session_id"),
        "HttpOnly session_id leaked into document.cookie: {}",
        state["documentCookie"]
    );
    assert_eq!(
        state["serverCookieNames"],
        json!(server_cookie_names),
        "cookies received by the app server"
    );
    assert_eq!(
        state["localStorage"],
        json!({
            "length": LS_KEYS,
            "account_name": "Riley Example",
            "theme": "midnight",
            "settings": "{\"density\":\"compact\",\"emoji\":\"🦀\"}",
        })
    );
    assert!(
        state.get("idbError").is_none(),
        "IndexedDB read failed in page: {}",
        state["idbError"]
    );
    let idb = &state["idb"];
    let expected = expected_idb();
    for key in expected.as_object().unwrap().keys() {
        assert_eq!(idb[key], expected[key], "IndexedDB mismatch at `{key}`");
    }
    assert_eq!(idb, &expected, "IndexedDB state must round-trip losslessly");
}

fn assert_hydration_receipt(opened: &Value, origin: &str) {
    let hydrated = &opened["hydrated"];
    assert_eq!(
        hydrated,
        &json!({
            "origin": origin,
            "localStorageKeys": LS_KEYS,
            "indexedDbDbs": 1,
            "indexedDbRecords": IDB_RECORDS,
            "errors": [],
        }),
        "hydration receipt: {opened:#}"
    );
}

const APP_STATE_EXPR: &str = "window.__appReady";
const DENIED_EXPR: &str = "({ auth: document.body.dataset.auth, cookieNames: document.body.dataset.cookieNames, documentCookie: document.cookie, title: document.title })";

async fn with_deadline<T>(
    secs: u64,
    fut: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    timeout(Duration::from_secs(secs), fut)
        .await
        .with_context(|| format!("test exceeded {secs}s deadline"))?
}

// ---------------------------------------------------------------------------------------------
// Browser-client pushes over `/v1/client/ws`
// ---------------------------------------------------------------------------------------------

const VAULT: &str = "personal";
const CLIENT_ID: &str = "test-laptop";
const APP_SITE: &str = "127.0.0.1";
const TRACKING_SITE: &str = "squishy.test";

/// Connects as the laptop's extension, bound to the default vault.
async fn client_connect(api: &Api) -> Result<Ws> {
    let mut ws = ws_connect(api).await?;
    ws_send(
        &mut ws,
        hello(
            CLIENT_ID,
            "extension",
            &[],
            json!([{ "contextId": "default", "vaultId": VAULT }]),
        ),
    )
    .await?;
    ws_until(&mut ws, "Welcome").await?;
    Ok(ws)
}

/// Pushes one whole site bundle the way a browser client does: `edit` rewrites the daemon's
/// current head (`GET /v1/sites/{site}`), which is then pushed with that head as its base. The
/// connection closes afterwards, like a laptop going offline, so a later headless activation has
/// no live client to flush. Returns the `SiteBundleApplied` reply.
async fn push_site(api: &Api, site: &str, edit: impl FnOnce(&mut Value)) -> Result<Value> {
    let mut bundle = api
        .get_opt(&format!("/v1/sites/{site}"))
        .await?
        .unwrap_or_else(|| json!({ "epoch": 0, "nodeId": "", "cookies": [], "origins": [], "opfsManifests": [] }));
    edit(&mut bundle);
    let mut ws = client_connect(api).await?;
    ws_send(
        &mut ws,
        json!({
            "tag": "SiteBundlePush", "requestId": "push", "vaultId": VAULT, "siteKey": site,
            "baseEpoch": bundle["epoch"], "baseNodeId": bundle["nodeId"],
            "cookies": bundle["cookies"], "origins": bundle["origins"],
            "opfsManifests": bundle["opfsManifests"],
        }),
    )
    .await?;
    let (applied, _) = ws_until(&mut ws, "SiteBundleApplied").await?;
    let _ = ws.close(None).await;
    ensure!(
        applied["requestId"] == "push"
            && applied["siteKey"] == site
            && applied["applied"] == true
            && applied.get("conflictId").is_none(),
        "push to {site} did not fast-forward: {applied:#}"
    );
    Ok(applied)
}

/// The fixture jar split into the two sites it belongs to.
fn site_cookies(site: &str) -> Value {
    json!(
        cookie_fixture()
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["domain"].as_str().unwrap().trim_start_matches('.') == site)
            .cloned()
            .collect::<Vec<_>>()
    )
}

/// Pushes the signed-in session: cookies of both sites plus the app's origin storage.
async fn push_session(api: &Api, origin: &str) -> Result<Value> {
    let app = push_site(api, APP_SITE, |b| {
        b["cookies"] = site_cookies(APP_SITE);
        b["origins"] = json!([origin_state(origin)]);
    })
    .await?;
    push_site(api, TRACKING_SITE, |b| {
        b["cookies"] = site_cookies(TRACKING_SITE);
    })
    .await?;
    Ok(app)
}

/// Rewrites the app site's cookie jar: removes `delete` and upserts `upserts` (by name).
async fn edit_app_cookies(api: &Api, upserts: Vec<Value>, delete: &[&str]) -> Result<Value> {
    push_site(api, APP_SITE, |b| {
        let jar = b["cookies"].as_array_mut().unwrap();
        jar.retain(|c| {
            let name = c["name"].as_str().unwrap();
            !delete.contains(&name) && !upserts.iter().any(|u| u["name"] == name)
        });
        jar.extend(upserts);
    })
    .await
}

/// Waits until the running vault Chromium has received `n` cookie upserts in total: pushed
/// bundles reach it live through the daemon's store events, not through the push reply.
async fn wait_cookies_applied(api: &Api, n: u64) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let browser = api.browser().await?;
        if browser["cookiesApplied"].as_u64() == Some(n) {
            assert_eq!(browser["cookiesFailed"], 0, "{browser:#}");
            return Ok(());
        }
        ensure!(
            Instant::now() < deadline,
            "Chromium never reached {n} applied cookies: {browser:#}"
        );
        sleep(Duration::from_millis(50)).await;
    }
}

fn cookie_pairs(listed: &Value) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = listed["cookies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c["name"].as_str().unwrap_or_default().to_string(),
                c["value"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    pairs.sort();
    pairs
}

// ---------------------------------------------------------------------------------------------
// 1. Full session sync into headless Chromium
// ---------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn redirect_does_not_restore_over_a_new_local_sign_in() -> Result<()> {
    check_redirect_restore(true).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn redirect_still_restores_storage_without_a_session_change() -> Result<()> {
    check_redirect_restore(false).await
}

async fn check_redirect_restore(sign_in: bool) -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let destination = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("http://{}", destination.local_addr()?);
    let url = format!("{origin}/inbox");
    let routes = Router::new().route(
        "/inbox",
        get(move || async move {
            let mut response =
                Html("<script>localStorage.account ??= 'local'</script>Inbox").into_response();
            if sign_in {
                response.headers_mut().insert(
                    header::SET_COOKIE,
                    "login=fresh; Path=/; HttpOnly".parse().unwrap(),
                );
            }
            response
        }),
    );
    let inbox = tokio::spawn(async move { axum::serve(destination, routes).await });
    let source = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let start = format!("http://{}/login", source.local_addr()?);
    let redirect = axum::response::Redirect::to(&url);
    let routes = Router::new().route("/login", get(|| async move { redirect }));
    let login = tokio::spawn(async move { axum::serve(source, routes).await });

    push_site(api, APP_SITE, |b| {
        b["origins"] =
            json!([{"origin": origin, "localStorage": {"account":"stale"}, "indexedDb": []}]);
    })
    .await?;
    let opened = api.open(&start, None).await?;
    assert_eq!(opened["url"], url);
    assert_eq!(opened.get("hydrated").is_none_or(Value::is_null), sign_in);
    let tab = opened["tabId"].as_str().context("missing tab")?;
    let expected = if sign_in { "local" } else { "stale" };
    assert_eq!(api.eval(tab, "localStorage.account").await?, expected);
    let origins = api.get("/v1/origins").await?;
    assert_eq!(origins["origins"][0]["origin"], origin);
    assert_eq!(origins["origins"][0].get("hydratedAt").is_none(), sign_in);
    login.abort();
    inbox.abort();
    Ok(())
}

#[tokio::test]
async fn headless_selector_click_commits_the_focused_edit() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let opened = api.open(&app.app_url(), None).await?;
    let tab = opened["tabId"].as_str().context("tabId")?;
    api.eval(tab, r#"document.body.innerHTML = `
        <input id="q" onchange="events.push('change'); document.querySelector('output').textContent=this.value">
        <button id="save" onclick="events.push(event.isTrusted ? 'click' : 'synthetic')"><span>Save</span></button>
        <output>unchanged</output>
    `; window.events = []; true"#).await?;
    let action = "/v1/tools/browser_action";
    api.post(
        action,
        &json!({
            "target": "headless", "tabId": tab, "action": "type", "selector": "#q", "text": "abc"
        }),
    )
    .await?;
    let state = "[document.querySelector('output').textContent, document.activeElement.id, events]";
    assert_eq!(api.eval(tab, state).await?, json!(["unchanged", "q", []]));
    api.post(
        action,
        &json!({
            "target": "headless", "tabId": tab, "action": "click", "selector": "#save"
        }),
    )
    .await?;
    assert_eq!(
        api.eval(tab, state).await?,
        json!(["abc", "save", ["change", "click"]])
    );

    api.eval(
        tab,
        r#"document.querySelector('#q').onmouseenter = () => {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed; inset:0';
        overlay.onclick = () => events.push('overlay');
        document.body.append(overlay);
    }; true"#,
    )
    .await?;
    let err = api
        .post(
            action,
            &json!({
                "target": "headless", "tabId": tab, "action": "click", "selector": "#q"
            }),
        )
        .await
        .err()
        .context("clicked through a hover overlay")?;
    assert!(err.to_string().contains("hidden or covered"), "{err}");
    assert_eq!(api.eval(tab, "events").await?, json!(["change", "click"]));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn full_session_sync_cookies_localstorage_and_indexeddb_into_headless_chromium() -> Result<()>
{
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = daemon.api.clone();
    with_deadline(240, full_session_flow(&api, &app)).await
}

async fn full_session_flow(api: &Api, app: &TestApp) -> Result<()> {
    let origin = app.origin.clone();
    let app_url = app.app_url();

    let status = api.get("/v1/status").await?;
    assert_eq!(status["ok"], true);
    assert_eq!(
        api.browser().await?["running"],
        false,
        "--lazy-browser must not pre-launch Chromium"
    );

    // --- Cookies (HttpOnly + domain + hostOnly) and origin storage as site bundles ------------
    let pushed = push_session(api, &origin).await?;
    let summary = api.summary().await?;
    assert_eq!(summary["cookies"]["count"], 3, "{summary:#}");
    assert_eq!(summary["cookies"]["domains"], 2, "{summary:#}");
    assert_eq!(summary["origins"]["count"], 1);
    assert_eq!(summary["origins"]["localStorageKeys"], LS_KEYS);
    assert_eq!(summary["origins"]["indexedDbDbs"], 1);
    assert_eq!(summary["origins"]["indexedDbRecords"], IDB_RECORDS);
    assert_eq!(
        api.browser().await?["running"],
        false,
        "synced state alone never launches Chromium"
    );
    // Re-pushing identical origin content is deduplicated: the head stays put.
    let again = push_site(api, APP_SITE, |b| {
        b["origins"] = json!([origin_state(&origin)]);
    })
    .await?;
    assert_eq!(
        (&again["epoch"], &again["nodeId"]),
        (&pushed["epoch"], &pushed["nodeId"]),
        "identical bundle must be deduplicated"
    );

    let listed = api.get("/v1/cookies?domain=127.0.0.1&values=true").await?;
    let session = listed["cookies"]
        .as_array()
        .context("cookie list")?
        .iter()
        .find(|c| c["name"] == "session_id")
        .context("session_id cookie not listed")?;
    assert_eq!(session["value"], SESSION_TOKEN);
    assert_eq!(session["httpOnly"], true);
    assert_eq!(session["hostOnly"], true);
    assert_eq!(session["sameSite"], "lax");
    let redacted = api.get("/v1/cookies?q=session").await?;
    assert!(
        redacted["cookies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c.get("value").is_none()),
        "cookie values must be redacted unless values=true: {redacted:#}"
    );

    // --- Open the signed-in app in the remote browser ---------------------------------------
    let hits_before = app.log.len();
    let opened = api.open(&app_url, None).await?;
    assert_hydration_receipt(&opened, &origin);
    assert_eq!(opened["url"], app_url);
    assert_eq!(opened["title"], "Squishy Test App");
    let tab_id = opened["tabId"]
        .as_str()
        .context("missing tabId")?
        .to_string();
    // Chromium launched on demand, preloaded with the whole synced jar.
    wait_cookies_applied(api, 3).await?;

    ensure!(app.log.len() > hits_before, "Chromium never requested /app");
    let hit = app.log.last();
    assert_eq!(
        hit.status, 200,
        "app server rejected the synced session: {hit:?}"
    );
    let header = hit.cookie_header.clone().unwrap_or_default();
    let jar = parse_cookie_header(&header);
    assert_eq!(
        jar.get("session_id").map(String::as_str),
        Some(SESSION_TOKEN),
        "HttpOnly cookie must reach the server: {header}"
    );
    assert_eq!(jar.get("prefs").map(String::as_str), Some("dark"));
    assert!(
        !jar.contains_key("tracking"),
        "cross-domain cookie leaked: {header}"
    );

    let state = api.eval(&tab_id, APP_STATE_EXPR).await?;
    assert_signed_in_state(&state, "original", "prefs=dark", &["prefs", "session_id"]);

    // Eval sees HttpOnly as truly hidden from page JS.
    let http_only_hidden = api
        .eval(
            &tab_id,
            "document.body.dataset.auth === 'ok' && !document.cookie.includes('session_id')",
        )
        .await?;
    assert_eq!(http_only_hidden, true);

    // The stored origin is marked hydrated and round-trips the encoded payload byte-for-byte.
    let site = api.get(&format!("/v1/sites/{APP_SITE}")).await?;
    let stored = &site["origins"][0];
    assert_eq!(stored["origin"], origin);
    assert_eq!(stored["localStorage"], local_storage_fixture());
    assert_eq!(stored["indexedDb"], indexed_db_fixture());
    let origins = api.get("/v1/origins").await?;
    assert!(
        origins["origins"][0]["hydratedAt"].is_i64(),
        "origin not marked hydrated: {origins:#}"
    );

    let tabs = api
        .post(
            "/v1/tools/browser_list_tabs",
            &json!({ "target": "headless" }),
        )
        .await?;
    assert!(
        tabs["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["tabId"] == tab_id.as_str() && t["url"] == app_url.as_str()),
        "remote tab list missing {tab_id}: {tabs:#}"
    );
    let browser = api.browser().await?;
    assert_eq!(browser["running"], true);
    assert!(browser["openTabs"].as_u64().unwrap_or(0) >= 1);

    // --- Live cookie change: upsert `flag`, delete `prefs` ----------------------------------
    let expires = now_secs() + 86_400.0;
    edit_app_cookies(
        api,
        vec![json!({
            "name": "flag", "value": "beta", "domain": "127.0.0.1", "path": "/",
            "secure": false, "httpOnly": false, "hostOnly": true, "sameSite": "lax",
            "expirationDate": expires, "session": false, "storeId": "0",
        })],
        &["prefs"],
    )
    .await?;
    assert_eq!(api.summary().await?["cookies"]["count"], 3);
    // Deletes and upserts of one bundle reach Chromium together.
    wait_cookies_applied(api, 4).await?;

    // The already-open page sees the change immediately, without any navigation.
    let live = api.eval(&tab_id, "document.cookie").await?;
    assert_eq!(live, "flag=beta", "change not reflected live in Chromium");

    let reopened = api.open(&app_url, Some(&tab_id)).await?;
    assert_eq!(reopened["tabId"], tab_id.as_str());
    assert!(
        reopened.get("hydrated").is_none_or(Value::is_null),
        "already-hydrated origin must not be re-hydrated: {reopened:#}"
    );
    let hit = app.log.last();
    assert_eq!(hit.status, 200);
    let jar = parse_cookie_header(hit.cookie_header.as_deref().unwrap_or_default());
    assert_eq!(jar.get("flag").map(String::as_str), Some("beta"));
    assert!(
        !jar.contains_key("prefs"),
        "deleted cookie still sent: {hit:?}"
    );
    let state = api.eval(&tab_id, APP_STATE_EXPR).await?;
    assert_signed_in_state(&state, "original", "flag=beta", &["flag", "session_id"]);

    // --- Deleting the HttpOnly session signs the remote browser out --------------------------
    edit_app_cookies(api, vec![], &["session_id"]).await?;
    assert_eq!(api.summary().await?["cookies"]["count"], 2);
    // Status takes the browser lock, so it orders after the live delete reached Chromium.
    api.browser().await?;
    api.open(&app_url, Some(&tab_id)).await?;
    let hit = app.log.last();
    assert_eq!(
        hit.status, 401,
        "server still accepted a deleted session: {hit:?}"
    );
    let denied = api.eval(&tab_id, DENIED_EXPR).await?;
    assert_eq!(
        denied,
        json!({
            "auth": "denied",
            "cookieNames": "flag",
            "documentCookie": "flag=beta",
            "title": "Unauthorized",
        })
    );

    // --- Upserting a rotated HttpOnly session signs it back in -------------------------------
    edit_app_cookies(
        api,
        vec![json!({
            "name": "session_id", "value": ROTATED_TOKEN, "domain": "127.0.0.1",
            "path": "/", "secure": false, "httpOnly": true, "hostOnly": true,
            "sameSite": "lax", "expirationDate": expires, "session": false,
        })],
        &[],
    )
    .await?;
    assert_eq!(api.summary().await?["cookies"]["count"], 3);
    wait_cookies_applied(api, 5).await?;
    api.open(&app_url, Some(&tab_id)).await?;
    let hit = app.log.last();
    assert_eq!(hit.status, 200, "{hit:?}");
    let jar = parse_cookie_header(hit.cookie_header.as_deref().unwrap_or_default());
    assert_eq!(
        jar.get("session_id").map(String::as_str),
        Some(ROTATED_TOKEN)
    );
    let state = api.eval(&tab_id, APP_STATE_EXPR).await?;
    assert_signed_in_state(&state, "rotated", "flag=beta", &["flag", "session_id"]);

    // The store agrees with the remote browser.
    assert_eq!(
        cookie_pairs(&api.get("/v1/cookies?values=true").await?),
        vec![
            ("flag".to_string(), "beta".to_string()),
            ("session_id".to_string(), ROTATED_TOKEN.to_string()),
            ("tracking".to_string(), "abc123".to_string()),
        ]
    );

    // --- A cookie the agent deletes in Chromium is deleted from the vault --------------------
    let cleared = api
        .eval(
            &tab_id,
            "document.cookie = 'flag=; max-age=0; path=/'; document.cookie",
        )
        .await?;
    assert_eq!(cleared, "", "Chromium still holds flag");
    // browser_eval syncs Chromium's jar back; only the deleted cookie leaves the vault.
    let expected = vec![
        ("session_id".to_string(), ROTATED_TOKEN.to_string()),
        ("tracking".to_string(), "abc123".to_string()),
    ];
    assert_eq!(
        cookie_pairs(&api.get("/v1/cookies?values=true").await?),
        expected
    );
    let head = api.get(&format!("/v1/sites/{APP_SITE}")).await?;
    assert!(
        !head["cookies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["name"] == "flag"),
        "the site head still carries the deleted cookie: {head:#}"
    );
    // A later sync-back has nothing more to delete.
    api.eval(&tab_id, "1").await?;
    assert_eq!(
        cookie_pairs(&api.get("/v1/cookies?values=true").await?),
        expected
    );
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// 1b. The agent browser never republishes or sends a cookie the vault moved past
// ---------------------------------------------------------------------------------------------

/// A host-only cookie for the app site, valid for a day.
fn app_cookie(name: &str, value: &str, http_only: bool) -> Value {
    json!({
        "name": name, "value": value, "domain": "127.0.0.1", "path": "/",
        "secure": false, "httpOnly": http_only, "hostOnly": true, "sameSite": "lax",
        "expirationDate": now_secs() + 86_400.0, "session": false, "storeId": "0",
    })
}

async fn vault_pairs(api: &Api) -> Result<Vec<(String, String)>> {
    Ok(cookie_pairs(&api.get("/v1/cookies?values=true").await?))
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(n, v)| (n.to_string(), v.to_string()))
        .collect()
}

fn profile_cookie_names(db: &Path) -> Result<Vec<String>> {
    let db = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let names = db
        .prepare("SELECT name FROM cookies ORDER BY name")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(names)
}

/// A browser that outlived a killed sq keeps the profile's storage to itself, so the next sq ends
/// it first. What a site saved there is still there afterwards.
#[cfg(unix)]
#[tokio::test]
async fn a_browser_left_by_a_killed_sq_is_closed_before_the_next_one_starts() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let mut first = Daemon::start(data.path()).await?;
    let opened = first.api.open(&app.app_url(), None).await?;
    let tab = opened["tabId"].as_str().context("tabId")?;
    first
        .api
        .eval(tab, "localStorage.setItem('saved', 'yes')")
        .await?;
    let left = descendants(first.pid);
    ensure!(!left.is_empty(), "no browser is running");
    first.child.kill().await?;
    first.stopped = true;
    ensure!(
        left.iter().any(|&pid| proc_alive(pid)),
        "the browser went away by itself"
    );

    let second = Daemon::start(data.path()).await?;
    let opened = second.api.open(&app.app_url(), None).await;
    let survivors: Vec<u32> = left
        .iter()
        .copied()
        .filter(|&pid| proc_alive(pid))
        .collect();
    // Clean up before any check can fail.
    signal(&survivors, "KILL");
    let opened = opened?;
    ensure!(survivors.is_empty(), "still running: {survivors:?}");
    let tab = opened["tabId"].as_str().context("tabId")?;
    let saved = second
        .api
        .eval(tab, "localStorage.getItem('saved')")
        .await?;
    assert_eq!(saved, "yes");
    second.stop_cleanly().await
}

/// A browser that does not close when asked gets ten seconds before it is ended.
#[cfg(unix)]
#[tokio::test]
async fn a_leftover_browser_that_hangs_is_ended_after_a_wait() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let mut first = Daemon::start(data.path()).await?;
    first.api.open(&app.app_url(), None).await?;
    let tree = descendants(first.pid);
    signal(&tree, "STOP");
    first.child.kill().await?;
    first.stopped = true;

    let second = Daemon::start(data.path()).await?;
    let begun = Instant::now();
    let opened = second.api.open(&app.app_url(), None).await;
    let waited = begun.elapsed();
    let gone = wait_for_exit(&tree, Duration::from_secs(5)).await;
    signal(&tree, "KILL");
    opened?;
    ensure!(gone, "the first browser is still running");
    ensure!(waited >= Duration::from_secs(10), "waited only {waited:?}");
    second.stop_cleanly().await
}

/// The same options and the same profile do not prove that sq started a browser.
#[cfg(unix)]
#[tokio::test]
async fn a_browser_that_sq_did_not_note_is_left_alone() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let mut first = Daemon::start(data.path()).await?;
    first.api.open(&app.app_url(), None).await?;
    let browsers = direct_children(first.pid);
    let tree = descendants(first.pid);
    first.child.kill().await?;
    first.stopped = true;
    let note = data
        .path()
        .join("profiles")
        .join(VAULT)
        .join("sq-browser.json");
    std::fs::remove_file(note)?;

    let second = Daemon::start(data.path()).await?;
    let opened = second.api.open(&app.app_url(), None).await;
    let alive = browsers.iter().all(|&pid| proc_alive(pid));
    let started = direct_children(second.pid);
    signal(&tree, "KILL");
    let error = format!("{:#}", opened.err().context("a second browser started")?);
    ensure!(alive, "the browser was closed");
    ensure!(started.is_empty(), "{started:?} started as well");
    ensure!(error.contains("Another program"), "{error}");
    // It works again once that browser is gone.
    wait_for_exit(&tree, Duration::from_secs(10)).await;
    second.api.open(&app.app_url(), None).await?;
    second.stop_cleanly().await
}

/// Right after an update, the browser of the older sq may still be closing.
#[cfg(unix)]
#[tokio::test]
async fn a_browser_that_is_just_closing_is_waited_for() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let mut first = Daemon::start(data.path()).await?;
    first.api.open(&app.app_url(), None).await?;
    let browsers = direct_children(first.pid);
    let tree = descendants(first.pid);
    first.child.kill().await?;
    first.stopped = true;
    let profile = data.path().join("profiles").join(VAULT);
    std::fs::remove_file(profile.join("sq-browser.json"))?;

    let second = Daemon::start(data.path()).await?;
    let closing = async {
        sleep(Duration::from_secs(2)).await;
        signal(&browsers, "TERM");
    };
    let url = app.app_url();
    let (opened, ()) = tokio::join!(second.api.open(&url, None), closing);
    signal(&tree, "KILL");
    opened?;
    second.stop_cleanly().await
}

/// Without its note, the next sq could not tell that the browser is ours. So it must not stay.
#[cfg(unix)]
#[tokio::test]
async fn a_browser_that_cannot_be_noted_is_not_kept() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let note = data
        .path()
        .join("profiles")
        .join(VAULT)
        .join("sq-browser.json");
    std::fs::create_dir_all(&note)?;
    let opened = daemon.api.open(&app.app_url(), None).await;
    ensure!(opened.is_err(), "it started without a note");
    let left = descendants(daemon.pid);
    let gone = wait_for_exit(&left, Duration::from_secs(5)).await;
    signal(&left, "KILL");
    ensure!(gone, "still running: {left:?}");
    std::fs::remove_dir(&note)?;
    daemon.api.open(&app.app_url(), None).await?;
    daemon.stop_cleanly().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn offline_logout_is_not_undone_by_the_agent_browser_profile() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    with_deadline(240, offline_logout_flow(data.path(), &app)).await
}

async fn offline_logout_flow(data_dir: &Path, app: &TestApp) -> Result<()> {
    let first = Daemon::start(data_dir).await?;
    let api = first.api.clone();
    push_session(&api, &app.origin).await?;
    api.open(&app.app_url(), None).await?;
    assert_eq!(app.log.last().status, 200, "{:?}", app.log.last());
    // Chromium flushes the signed-in session to its profile on disk.
    // Chromium writes its cookie jar to the profile within about 30 seconds.
    let profile = data_dir.join("profiles").join(VAULT).join("Default");
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        // Some builds keep the jar in a folder of its own.
        let persisted = ["Network/Cookies", "Cookies"]
            .iter()
            .find_map(|jar| profile_cookie_names(&profile.join(jar)).ok())
            .unwrap_or_default();
        if persisted.iter().any(|n| n == "session_id") {
            break;
        }
        ensure!(
            Instant::now() < deadline,
            "profile never kept the session: {persisted:?}"
        );
        sleep(Duration::from_secs(1)).await;
    }
    drop(api);
    first.stop_cleanly().await?;

    let second = Daemon::start(data_dir).await?;
    let api = second.api.clone();
    // Another device signs out while the agent browser is not running.
    edit_app_cookies(&api, vec![], &["session_id"]).await?;
    let opened = api.open(&app.app_url(), None).await?;
    let hit = app.log.last();
    assert_eq!(
        hit.status, 401,
        "the profile sent the deleted session: {hit:?}"
    );
    let jar = parse_cookie_header(hit.cookie_header.as_deref().unwrap_or_default());
    assert_eq!(
        jar.get("prefs").map(String::as_str),
        Some("dark"),
        "{hit:?}"
    );
    assert!(!jar.contains_key("session_id"), "{hit:?}");
    // browser_eval syncs Chromium's jar back. The deleted session must not come back.
    let tab_id = opened["tabId"].as_str().context("tabId")?;
    api.eval(tab_id, "1").await?;
    assert_eq!(
        vault_pairs(&api).await?,
        pairs(&[("prefs", "dark"), ("tracking", "abc123")])
    );
    drop(api);
    second.stop_cleanly().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_cookie_lifetime_changes_sync_without_a_value_change() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let opened = api.open(&app.app_url(), None).await?;
    let tab = opened["tabId"].as_str().context("tabId")?;
    let site = format!("/v1/sites/{APP_SITE}");
    for (epoch, lifetime) in (1..).zip([None, Some(3600), Some(7200), None]) {
        let age = lifetime
            .map(|n| format!("; Max-Age={n}"))
            .unwrap_or_default();
        let before = now_secs();
        api.eval(
            tab,
            &format!("document.cookie = 'theme=blue; Path=/; SameSite=Lax{age}'"),
        )
        .await?;
        let head = api.get(&site).await?;
        assert_eq!(head["epoch"], epoch);
        let cookie = &head["cookies"][0];
        assert_eq!(cookie["value"], "blue");
        assert_eq!(cookie["session"], lifetime.is_none());
        if let Some(seconds) = lifetime {
            let expiry = cookie["expirationDate"].as_f64().context("expiry")?;
            let delta = expiry - f64::from(seconds);
            assert!((before - 1.0..=now_secs() + 1.0).contains(&delta));
        } else {
            assert!(cookie.get("expirationDate").is_none());
        }
        api.eval(tab, "1").await?;
        assert_eq!(api.get(&site).await?["epoch"], epoch);
    }
    daemon.stop_cleanly().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rotation_chromium_rejects_is_not_overwritten_by_the_old_session() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    with_deadline(240, rejected_rotation_flow(&daemon.api, &app)).await
}

async fn rejected_rotation_flow(api: &Api, app: &TestApp) -> Result<()> {
    push_session(api, &app.origin).await?;
    let opened = api.open(&app.app_url(), None).await?;
    let tab_id = opened["tabId"].as_str().context("tabId")?;
    wait_cookies_applied(api, 3).await?;
    assert_eq!(app.log.last().status, 200);

    // Chromium refuses cookies over 4096 bytes, so this rotation never reaches it.
    let rotated = "r".repeat(5000);
    edit_app_cookies(api, vec![app_cookie("session_id", &rotated, true)], &[]).await?;
    let deadline = Instant::now() + Duration::from_secs(20);
    while api.browser().await?["cookiesFailed"] != 1 {
        ensure!(
            Instant::now() < deadline,
            "rotation never rejected: {:#}",
            api.browser().await?
        );
        sleep(Duration::from_millis(50)).await;
    }

    // Sync-back must not restore the old session over the rotation.
    api.eval(tab_id, "1").await?;
    let session = |pairs: Vec<(String, String)>| {
        pairs
            .into_iter()
            .find(|(n, _)| n == "session_id")
            // The length keeps a 5000-byte value out of failure messages.
            .map(|(_, v)| if v.len() == 5000 { "rotated".into() } else { v })
    };
    assert_eq!(session(vault_pairs(api).await?).as_deref(), Some("rotated"));
    // Nor does Chromium keep sending it.
    api.open(&app.app_url(), Some(tab_id)).await?;
    let hit = app.log.last();
    let jar = parse_cookie_header(hit.cookie_header.as_deref().unwrap_or_default());
    assert!(
        !jar.contains_key("session_id"),
        "stale session still sent: {hit:?}"
    );
    assert_eq!(session(vault_pairs(api).await?).as_deref(), Some("rotated"));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_sign_out_during_a_peer_rotation_keeps_the_site_whole() -> Result<()> {
    peer_rotation_during_edit(
        "document.cookie = 'sid=; max-age=0; path=/';
         document.cookie = 'refresh=; max-age=0; path=/';",
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn peer_rotation_also_reverts_an_unsynced_lifetime_change() -> Result<()> {
    peer_rotation_during_edit(
        "document.cookie = 'refresh=R; path=/; SameSite=Lax';
         if ((await cookieStore.get('refresh')).expires !== null) throw Error('expected session cookie');",
    )
    .await
}

async fn peer_rotation_during_edit(edit: &str) -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    with_deadline(240, rotation_race_flow(&daemon.api, &app, edit)).await
}

async fn rotation_race_flow(api: &Api, app: &TestApp, edit: &str) -> Result<()> {
    push_site(api, APP_SITE, |b| {
        b["cookies"] = json!([
            app_cookie("sid", "A", false),
            app_cookie("refresh", "R", false)
        ]);
    })
    .await?;
    let opened = api.open(&app.app_url(), None).await?;
    let tab_id = opened["tabId"].as_str().context("tabId")?.to_string();
    wait_cookies_applied(api, 2).await?;

    // Notify the loopback app after editing so the peer rotates sid while the tool is still running.
    let hits = app.log.len();
    let script = format!(
        "(async () => {{
            {edit}
            await fetch('/app');
            for (let i = 0; i < 400 && !document.cookie.includes('sid=B'); i++)
                await new Promise((r) => setTimeout(r, 25));
            return document.cookie.includes('sid=B');
        }})()",
    );
    let rotate = async {
        let deadline = Instant::now() + Duration::from_secs(10);
        while app.log.len() == hits {
            ensure!(Instant::now() < deadline, "agent edit never completed");
            sleep(Duration::from_millis(20)).await;
        }
        edit_app_cookies(api, vec![app_cookie("sid", "B", false)], &[]).await
    };
    let (saw_rotation, rotated) = tokio::join!(api.eval(&tab_id, &script), rotate);
    rotated?;
    assert_eq!(saw_rotation?, true, "the rotation never reached Chromium");

    // The other device's whole session wins, including the lifetime of the unchanged refresh cookie.
    wait_cookies_applied(api, 4).await?;
    let whole = pairs(&[("refresh", "R"), ("sid", "B")]);
    assert_eq!(vault_pairs(api).await?, whole);
    let mut chromium: Vec<String> = api
        .eval(&tab_id, "document.cookie")
        .await?
        .as_str()
        .context("document.cookie")?
        .split("; ")
        .map(str::to_string)
        .collect();
    chromium.sort();
    assert_eq!(chromium, vec!["refresh=R", "sid=B"]);
    assert_eq!(
        api.eval(
            &tab_id,
            "cookieStore.get('refresh').then(c => c.expires > Date.now())"
        )
        .await?,
        true
    );
    assert_eq!(api.get(&format!("/v1/sites/{APP_SITE}")).await?["epoch"], 2);
    assert_eq!(vault_pairs(api).await?, whole);
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// 2. State survives client disconnect + daemon restart
// ---------------------------------------------------------------------------------------------

const SEARCH_URL: &str = "https://x.com/search?q=squishy&f=live#top";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn state_survives_client_disconnect_and_daemon_restart() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    with_deadline(300, restart_flow(data.path().to_path_buf(), &app)).await
}

/// `(device, title, url, extra...)` projections of `/v1/{tabs,bookmarks,history}` rows, sorted so
/// assertions do not depend on HLC order.
fn rows_of(listed: &Value, key: &str, fields: &[&str]) -> Vec<Value> {
    let mut rows: Vec<Value> = listed[key]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            Value::Object(
                fields
                    .iter()
                    .map(|f| (f.to_string(), item[*f].clone()))
                    .collect(),
            )
        })
        .collect();
    rows.sort_by_key(|r| r.to_string());
    rows
}

async fn restart_flow(data_dir: PathBuf, app: &TestApp) -> Result<()> {
    let origin = app.origin.clone();
    let app_url = app.app_url();
    let inbox_url = format!("{origin}/app?view=inbox&sort=desc#msg-2");

    let first = Daemon::start(&data_dir).await?;
    let api = first.api.clone();

    push_session(&api, &origin).await?;
    {
        let mut ws = client_connect(&api).await?;
        ws_send(
            &mut ws,
            json!({
                "tag": "TabsSnapshot", "vaultId": VAULT,
                "tabs": [
                    { "title": "squishy - Search / X", "url": SEARCH_URL, "pinned": true, "active": true },
                    { "title": "Inbox", "url": inbox_url, "pinned": false, "active": false },
                    { "title": "Not syncable", "url": "javascript:alert(1)" },
                    { "title": "Also not syncable", "url": "chrome://settings" },
                ],
            }),
        )
        .await?;
        ws_send(
            &mut ws,
            json!({
                "tag": "BookmarksDelta", "requestId": "bm", "vaultId": VAULT,
                "upserts": [
                    { "id": "bm-research", "title": "Squishy live search", "url": SEARCH_URL, "folder": "Bookmarks bar/Research" },
                    { "id": "bm-dev", "title": "Rust docs", "url": "https://doc.rust-lang.org/std/?search=HashMap", "folder": "Bookmarks bar/Dev" },
                ],
            }),
        )
        .await?;
        let (ack, _) = ws_until(&mut ws, "Ack").await?;
        assert_eq!(
            (ack["requestId"].as_str(), ack["upserted"].as_u64()),
            (Some("bm"), Some(2))
        );
        ws_send(
            &mut ws,
            json!({
                "tag": "HistoryDelta", "requestId": "hist", "vaultId": VAULT,
                "upserts": [
                    { "title": "squishy - Search / X", "url": SEARCH_URL, "lastVisitTime": 1765843200123.5 },
                    { "title": "Example", "url": "https://example.com/a/b?c=d&e=f%20g#frag", "lastVisitTime": 1765843100000.0 },
                ],
            }),
        )
        .await?;
        let (ack, _) = ws_until(&mut ws, "Ack").await?;
        assert_eq!(
            (ack["requestId"].as_str(), ack["upserted"].as_u64()),
            (Some("hist"), Some(2))
        );
        // The laptop goes offline: nothing below depends on a live client.
        let _ = ws.close(None).await;
    }

    // --- Verify every read surface ----------------------------------------------------------
    let tab_fields = ["device", "title", "url", "pinned", "active"];
    let expected_tabs = vec![
        json!({ "device": CLIENT_ID, "title": "Inbox", "url": inbox_url, "pinned": false, "active": false }),
        json!({ "device": CLIENT_ID, "title": "squishy - Search / X", "url": SEARCH_URL, "pinned": true, "active": true }),
    ];
    let bookmark_fields = ["device", "title", "url", "folder"];
    let expected_bookmarks = vec![
        json!({ "device": CLIENT_ID, "title": "Rust docs", "url": "https://doc.rust-lang.org/std/?search=HashMap", "folder": "Bookmarks bar/Dev" }),
        json!({ "device": CLIENT_ID, "title": "Squishy live search", "url": SEARCH_URL, "folder": "Bookmarks bar/Research" }),
    ];
    let history_fields = ["device", "title", "url", "lastVisitTime"];
    let expected_history = vec![
        json!({ "device": CLIENT_ID, "title": "Example", "url": "https://example.com/a/b?c=d&e=f%20g#frag", "lastVisitTime": 1765843100000.0 }),
        json!({ "device": CLIENT_ID, "title": "squishy - Search / X", "url": SEARCH_URL, "lastVisitTime": 1765843200123.5 }),
    ];
    let tabs = api.get("/v1/tabs").await?;
    assert_eq!(
        rows_of(&tabs, "tabs", &tab_fields),
        expected_tabs,
        "non-http(s) tabs must be filtered: {tabs:#}"
    );
    assert_eq!(
        rows_of(
            &api.get("/v1/bookmarks").await?,
            "bookmarks",
            &bookmark_fields
        ),
        expected_bookmarks
    );
    assert_eq!(
        rows_of(&api.get("/v1/history").await?, "history", &history_fields),
        expected_history
    );
    assert_eq!(
        rows_of(&api.get("/v1/tabs?q=f%3Dlive").await?, "tabs", &tab_fields),
        vec![expected_tabs[1].clone()],
        "query-string search over tab URLs"
    );
    assert_eq!(
        rows_of(
            &api.get("/v1/bookmarks?q=research").await?,
            "bookmarks",
            &bookmark_fields
        ),
        vec![expected_bookmarks[1].clone()],
        "folder search over bookmarks"
    );
    assert_eq!(
        rows_of(
            &api.get("/v1/history?q=example.com&limit=1").await?,
            "history",
            &history_fields
        ),
        vec![expected_history[0].clone()]
    );

    let summary = api.summary().await?;
    assert_eq!(summary["cookies"]["count"], 3);
    assert_eq!(summary["cookies"]["domains"], 2);
    assert_eq!(summary["origins"]["count"], 1);
    assert_eq!(summary["origins"]["localStorageKeys"], LS_KEYS);
    assert_eq!(summary["origins"]["indexedDbDbs"], 1);
    assert_eq!(summary["origins"]["indexedDbRecords"], IDB_RECORDS);
    assert_eq!(summary["tabs"]["count"], 2);
    assert_eq!(summary["bookmarks"]["count"], 2);
    assert_eq!(summary["history"]["count"], 2);
    let devices = summary["devices"].as_array().context("devices")?;
    assert_eq!(devices.len(), 1, "{devices:#?}");
    assert_eq!(devices[0]["device"], CLIENT_ID);
    assert_eq!(devices[0]["name"], format!("{CLIENT_ID} device"));
    assert_eq!(devices[0]["browser"], "extension");
    assert_eq!(
        api.browser().await?["running"],
        false,
        "synced state alone never launches Chromium"
    );

    let domains = api.get("/v1/cookies").await?;
    let domain_counts: Vec<(String, u64, u64)> = domains["domains"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| {
            (
                d["domain"].as_str().unwrap().to_string(),
                d["count"].as_u64().unwrap(),
                d["httpOnlyCount"].as_u64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        domain_counts,
        vec![
            ("127.0.0.1".to_string(), 2, 1),
            ("squishy.test".to_string(), 1, 0),
        ]
    );
    let origins = api.get("/v1/origins").await?;
    let listed = origins["origins"].as_array().context("origins")?;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["origin"], origin);
    assert_eq!(listed[0]["siteKey"], APP_SITE);
    assert_eq!(listed[0]["device"], CLIENT_ID);
    assert_eq!(listed[0]["localStorageCount"], LS_KEYS);
    assert_eq!(listed[0]["indexedDbRecords"], IDB_RECORDS);
    assert!(listed[0].get("hydratedAt").is_none(), "not hydrated yet");

    // Sign in once on the first daemon: hydrates the persistent Chromium profile.
    let opened = api.open(&app_url, None).await?;
    assert_hydration_receipt(&opened, &origin);
    let tab_id = opened["tabId"].as_str().context("tabId")?.to_string();
    let state = api.eval(&tab_id, APP_STATE_EXPR).await?;
    assert_signed_in_state(&state, "original", "prefs=dark", &["prefs", "session_id"]);

    // Snapshot every read surface so we can require they survive the restart unchanged.
    let surfaces = [
        "/v1/cookies",
        "/v1/cookies?values=true",
        "/v1/origins",
        "/v1/sites",
        "/v1/sites/127.0.0.1",
        "/v1/tabs",
        "/v1/bookmarks",
        "/v1/history",
    ];
    let mut before = HashMap::new();
    for path in surfaces {
        before.insert(path, api.get(path).await?);
    }
    let summary_before = api.summary().await?;
    assert!(
        before["/v1/origins"]["origins"][0]["hydratedAt"].is_i64(),
        "origin should be marked hydrated after open"
    );

    // --- Daemon restart while the laptop is offline (no client pushes from here on) ----------
    drop(api);
    first.stop_cleanly().await?;

    let second = Daemon::start(&data_dir).await?;
    let api = second.api.clone();

    assert_eq!(
        api.browser().await?["running"],
        false,
        "restarted daemon is lazy and has not launched Chromium yet"
    );
    assert_eq!(
        api.summary().await?,
        summary_before,
        "sync summary changed across restart"
    );
    for path in surfaces {
        assert_eq!(
            &api.get(path).await?,
            &before[path],
            "{path} changed across restart"
        );
    }
    let site = api.get(&format!("/v1/sites/{APP_SITE}")).await?;
    assert_eq!(site["origins"][0]["localStorage"], local_storage_fixture());
    assert_eq!(site["origins"][0]["indexedDb"], indexed_db_fixture());

    // Open the authenticated app on the restarted daemon with zero new pushes.
    let hits_before = app.log.len();
    let opened = api.open(&app_url, None).await?;
    // hydratedAt survived in SQLite, so no re-hydration happens: every localStorage/IndexedDB
    // assertion below is served purely from the persistent Chromium profile on disk.
    assert!(
        opened.get("hydrated").is_none_or(Value::is_null),
        "restarted daemon should reuse the persistent profile, not re-hydrate: {opened:#}"
    );
    assert_eq!(opened["url"], app_url);
    assert_eq!(opened["title"], "Squishy Test App");
    ensure!(
        app.log.len() > hits_before,
        "restarted Chromium never requested /app"
    );
    let hit = app.log.last();
    assert_eq!(
        hit.status, 200,
        "restarted daemon lost the session: {hit:?}"
    );
    let jar = parse_cookie_header(hit.cookie_header.as_deref().unwrap_or_default());
    assert_eq!(
        jar.get("session_id").map(String::as_str),
        Some(SESSION_TOKEN)
    );

    let tab_id = opened["tabId"].as_str().context("tabId")?;
    let state = api.eval(tab_id, APP_STATE_EXPR).await?;
    assert_signed_in_state(&state, "original", "prefs=dark", &["prefs", "session_id"]);

    let browser = api.browser().await?;
    assert_eq!(browser["running"], true);
    assert_eq!(
        browser["cookiesApplied"], 3,
        "restarted Chromium must be preloaded from the SQLite cookie store"
    );
    assert_eq!(browser["cookiesFailed"], 0);
    drop(second);
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// 3. Host guard, bearer-only writes and response headers
// ---------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_guard_bearer_writes_and_security_headers_enforced() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = Daemon::start(data.path()).await?;
    let api = daemon.api.clone();
    with_deadline(60, guard_flow(&api)).await
}

async fn guard_flow(api: &Api) -> Result<()> {
    let client = &api.client;
    let anon = Client::builder().no_proxy().build()?;

    // --- Writes need the bearer token, which a cross-site page can never attach ---------------
    let unguarded: Vec<(reqwest::Method, &str, Value)> = vec![
        (
            reqwest::Method::POST,
            "/v1/vaults",
            json!({ "name": "Evil" }),
        ),
        (reqwest::Method::POST, "/v1/hosting/pair", json!({})),
        (
            reqwest::Method::POST,
            "/v1/tools/browser_open_tab",
            json!({ "url": "http://127.0.0.1:9/", "target": "headless" }),
        ),
        (reqwest::Method::DELETE, "/v1/peers/someone", json!({})),
    ];
    for (method, path, body) in &unguarded {
        let missing = anon
            .request(method.clone(), api.url(path))
            .json(body)
            .send()
            .await?;
        assert_eq!(
            missing.status(),
            StatusCode::UNAUTHORIZED,
            "{method} {path} without a bearer token"
        );
    }
    // Nothing was written and Chromium was never launched by the rejected requests.
    let vaults = api.get("/v1/vaults").await?;
    assert_eq!(vaults["vaults"].as_array().unwrap().len(), 1, "{vaults:#}");
    assert_eq!(api.get("/v1/hosting/status").await?["pairingActive"], false);
    assert_eq!(api.browser().await?["running"], false);

    let ok = client.get(api.url("/v1/status")).send().await?;
    assert_eq!(ok.status(), StatusCode::OK);
    assert_eq!(
        ok.headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        ok.headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );

    // --- Host guard: DNS-rebinding style hosts are rejected ---------------------------------
    for host in [
        "evil.example",
        "evil.example:52927",
        "localhost.evil.example:52927",
        "127.0.0.1.evil.example",
        "evil.example@localhost:52927",
        "localhost:99999",
    ] {
        let get = client
            .get(api.url("/v1/status"))
            .header("Host", host)
            .send()
            .await?;
        assert_eq!(get.status(), StatusCode::FORBIDDEN, "GET with Host {host}");
        let post = client
            .post(api.url("/v1/tools/browser_status"))
            .header("Host", host)
            .json(&json!({}))
            .send()
            .await?;
        assert_eq!(
            post.status(),
            StatusCode::FORBIDDEN,
            "POST with Host {host}"
        );
        let page = client.get(api.url("/")).header("Host", host).send().await?;
        assert_eq!(
            page.status(),
            StatusCode::FORBIDDEN,
            "dashboard with Host {host}"
        );
    }

    // --- Forwarded loopback hosts (e.g. SSH port forwarding) are accepted --------------------
    for host in [
        "localhost:52927",
        "LOCALHOST:52927",
        "127.0.0.1:52927",
        "[::1]:52927",
        "localhost",
    ] {
        let get = client
            .get(api.url("/v1/status"))
            .header("Host", host)
            .send()
            .await?;
        assert_eq!(get.status(), StatusCode::OK, "GET with Host {host}");
        let body: Value = get.json().await?;
        assert_eq!(body["ok"], true);
        let post = client
            .post(api.url("/v1/tools/browser_status"))
            .header("Host", host)
            .json(&json!({}))
            .send()
            .await?;
        assert_eq!(post.status(), StatusCode::OK, "POST with Host {host}");
    }
    let root = client
        .get(api.url("/"))
        .header("Host", "localhost:52927")
        .send()
        .await?;
    assert_eq!(
        root.status(),
        StatusCode::NOT_FOUND,
        "daemon must not serve a standalone web dashboard at /"
    );
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// 4. Unified authenticated local protocol (/v1, /v1/client/ws, /mcp)
// ---------------------------------------------------------------------------------------------

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const CORE_CAPS: [&str; 5] = [
    "site-bundles",
    "flush",
    "apply-bundle",
    "bookmarks",
    "history",
];

async fn ws_connect(api: &Api) -> Result<Ws> {
    let url = format!(
        "{}/v1/client/ws?token={}",
        api.base.replacen("http://", "ws://", 1),
        api.token
    );
    let (ws, _) = timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(url),
    )
    .await??;
    Ok(ws)
}

async fn ws_send(ws: &mut Ws, msg: Value) -> Result<()> {
    use futures_util::SinkExt;
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        msg.to_string().into(),
    ))
    .await?;
    Ok(())
}

async fn ws_next(ws: &mut Ws, within: Duration) -> Result<Option<Value>> {
    use futures_util::StreamExt;
    loop {
        match timeout(within, ws.next()).await {
            Err(_) => return Ok(None),
            Ok(None) => return Ok(None),
            Ok(Some(frame)) => {
                if let tokio_tungstenite::tungstenite::Message::Text(text) = frame? {
                    return Ok(Some(serde_json::from_str(&text)?));
                }
            }
        }
    }
}

/// Reads messages until one with `tag` arrives, returning it and everything skipped.
async fn ws_until(ws: &mut Ws, tag: &str) -> Result<(Value, Vec<Value>)> {
    let mut skipped = Vec::new();
    loop {
        let msg = ws_next(ws, Duration::from_secs(10))
            .await?
            .with_context(|| format!("timed out waiting for {tag}; saw {skipped:#?}"))?;
        if msg["tag"] == tag {
            return Ok((msg, skipped));
        }
        skipped.push(msg);
    }
}

/// Drains whatever arrives within `quiet` of silence.
async fn ws_drain(ws: &mut Ws, quiet: Duration) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    while let Some(msg) = ws_next(ws, quiet).await? {
        out.push(msg);
    }
    Ok(out)
}

fn hello(client_id: &str, kind: &str, extra_caps: &[&str], bindings: Value) -> Value {
    let caps: Vec<&str> = CORE_CAPS.iter().chain(extra_caps.iter()).copied().collect();
    json!({
        "tag": "Hello",
        "protocolVersion": 1,
        "clientId": client_id,
        "clientKind": kind,
        "deviceName": format!("{client_id} device"),
        "capabilities": caps,
        "vaultBindings": bindings,
    })
}

fn site_cookie(value: &str) -> Value {
    json!({ "name": "sid", "value": value, "domain": "app.example.com", "path": "/", "httpOnly": true, "secure": true, "hostOnly": true })
}

async fn start_no_browser_daemon(data_dir: &Path) -> Result<Daemon> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_sq"))
        .args(["serve", "--port", "0", "--data-dir"])
        .arg(data_dir)
        .args(["--no-browser", "--name", "v1-test"])
        .env("SQUISHY_P2P_LOOPBACK", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    let pid = child.id().context("sq exited immediately")?;
    let mut lines = BufReader::new(child.stdout.take().context("stdout")?).lines();
    let announced = timeout(Duration::from_secs(30), lines.next_line())
        .await??
        .context("sq exited before announcing")?;
    let port = announced_port(&announced)?;
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    let token = std::fs::read_to_string(data_dir.join("local.token"))?
        .trim()
        .to_string();
    Ok(Daemon {
        child,
        pid,
        port,
        api: Api::new(format!("http://127.0.0.1:{port}"), token)?,
        stopped: false,
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v1_auth_health_vaults_hosting_and_encryption_at_rest() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = daemon.api.clone();
    with_deadline(60, async {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for secret in ["local.token", "master.key", "device.key", "sync.sqlite3"] {
                let mode = std::fs::metadata(data.path().join(secret))?
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(mode, 0o600, "{secret} must be 0600");
            }
        }
        let anon = Client::builder().no_proxy().build()?;
        let health = anon.get(api.url("/v1/health")).send().await?;
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(
            health.json::<Value>().await?,
            json!({ "ok": true, "protocolVersion": 1, "authRequired": true }),
            "health must expose zero user data"
        );
        for path in [
            "/v1/status",
            "/v1/vaults",
            "/v1/hosting/status",
            "/v1/conflicts",
        ] {
            let missing = anon.get(api.url(path)).send().await?;
            assert_eq!(
                missing.status(),
                StatusCode::UNAUTHORIZED,
                "{path} without token"
            );
            let wrong = anon
                .get(api.url(path))
                .bearer_auth("sq_local_wrong-token-value-123456")
                .send()
                .await?;
            assert_eq!(
                wrong.status(),
                StatusCode::UNAUTHORIZED,
                "{path} with wrong token"
            );
        }
        let mcp = anon.post(api.url("/mcp")).json(&json!({})).send().await?;
        assert_eq!(mcp.status(), StatusCode::UNAUTHORIZED);
        let ws_url = format!("{}/v1/client/ws", api.base.replacen("http://", "ws://", 1));
        assert!(
            tokio_tungstenite::connect_async(ws_url).await.is_err(),
            "WS needs ?token="
        );

        let vaults = api.get("/v1/vaults").await?;
        assert_eq!(vaults["defaultVaultId"], "personal");
        assert_eq!(vaults["vaults"][0]["vaultId"], "personal");
        let created = api
            .post("/v1/vaults", &json!({ "name": "Work", "color": "#0891b2" }))
            .await?;
        assert_eq!(created["vault"]["vaultId"], "work");
        assert_ne!(
            created["vault"]["keyId"], vaults["vaults"][0]["keyId"],
            "per-vault DEKs"
        );
        let bound = api
            .post(
                "/v1/vaults/bindings",
                &json!({ "contextId": "profile-2", "vaultId": "work" }),
            )
            .await?;
        assert_eq!(bound["binding"]["vaultId"], "work");
        let renamed = api
            .client
            .patch(api.url("/v1/vaults/work"))
            .json(&json!({ "name": "Work Stuff" }))
            .send()
            .await?
            .json::<Value>()
            .await?;
        assert_eq!(renamed["vault"]["name"], "Work Stuff");
        assert_eq!(renamed["vault"]["contextIds"], json!(["profile-2"]));
        let refuse = api
            .client
            .delete(api.url("/v1/vaults/personal"))
            .send()
            .await?;
        assert_eq!(
            refuse.status(),
            StatusCode::CONFLICT,
            "default vault cannot be deleted"
        );

        let status = api.get("/v1/hosting/status").await?;
        assert_eq!(status["enabled"], true);
        assert_eq!(status["crashes"], 0);
        assert_eq!(status["mcpPort"], daemon.port);
        assert_eq!(status["cookieEncryptionAvailable"], true);
        assert_eq!(status["pairingActive"], false);
        assert_eq!(status["connectedDevices"], json!([]));
        assert!(status["nodeId"].is_string() && status["deviceId"] == status["nodeId"]);
        let pair = api
            .post("/v1/hosting/pair", &json!({ "vaultIds": ["work"] }))
            .await?;
        assert_eq!(pair["host"], "iroh");
        assert!(pair["code"].as_str().unwrap().starts_with("sq-pair:"));
        let status = api.get("/v1/hosting/status").await?;
        assert_eq!(status["pairingActive"], true);
        assert_eq!(status["pairingCodeId"], pair["pairingCodeId"]);
        let stale = api
            .client
            .post(api.url("/v1/hosting/disconnect"))
            .json(&json!({ "pairingRevision": "not-current" }))
            .send()
            .await?;
        assert_eq!(stale.status(), StatusCode::CONFLICT);

        // Secrets never reach SQLite or the block store in plaintext.
        push_session(&api, "http://127.0.0.1:9").await?;
        let mut raw = std::fs::read(data.path().join("sync.sqlite3"))?;
        raw.extend(std::fs::read(data.path().join("sync.sqlite3-wal")).unwrap_or_default());
        for needle in [
            SESSION_TOKEN.as_bytes(),
            b"abc123".as_slice(),
            b"Ada Lovelace".as_slice(),
        ] {
            assert!(
                !raw.windows(needle.len()).any(|w| w == needle),
                "plaintext {:?} found at rest",
                String::from_utf8_lossy(needle)
            );
        }
        let listed = api.get("/v1/cookies?values=true").await?;
        assert!(
            listed["cookies"]
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["value"] == SESSION_TOKEN)
        );
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v1_client_ws_bundles_flush_items_conflicts_and_commands() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = daemon.api.clone();
    with_deadline(90, async {
        api.post("/v1/vaults", &json!({ "vaultId": "work", "name": "Work" })).await?;

        // --- Hello negotiation --------------------------------------------------------------
        let mut bad = ws_connect(&api).await?;
        ws_send(&mut bad, json!({ "tag": "Hello", "protocolVersion": 1, "clientId": "x", "clientKind": "extension", "capabilities": ["bookmarks"] })).await?;
        let (err, _) = ws_until(&mut bad, "Error").await?;
        assert_eq!(err["code"], "missing_capabilities");
        let mut bad = ws_connect(&api).await?;
        ws_send(&mut bad, hello("x", "extension", &[], json!([{ "contextId": "default", "vaultId": "nope" }]))).await?;
        let (err, _) = ws_until(&mut bad, "Error").await?;
        assert_eq!(err["code"], "unknown_vault");
        assert_eq!(err["vaultId"], "nope");
        let mut bad = ws_connect(&api).await?;
        ws_send(
            &mut bad,
            hello("x", "extension", &[], json!([{ "contextId": "a", "vaultId": "personal" }, { "contextId": "b", "vaultId": "work" }])),
        )
        .await?;
        assert_eq!(ws_until(&mut bad, "Error").await?.0["code"], "multi_vault_required");

        let mut native = ws_connect(&api).await?;
        ws_send(
            &mut native,
            hello(
                "native-a",
                "native",
                &["multi-vault", "executor-commands", "space-metadata", "future-capability"],
                json!([{ "contextId": "default", "vaultId": "personal" }, { "contextId": "ctx-work", "vaultId": "work" }]),
            ),
        )
        .await?;
        let (welcome, _) = ws_until(&mut native, "Welcome").await?;
        assert_eq!(welcome["protocolVersion"], 1);
        let accepted: BTreeSet<&str> = welcome["acceptedCapabilities"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        assert!(accepted.contains("executor-commands") && accepted.contains("multi-vault"));
        assert!(!accepted.contains("future-capability"), "unknown capabilities are not accepted");
        let vault_ids: BTreeSet<&str> = welcome["vaults"].as_array().unwrap().iter().filter_map(|v| v["vaultId"].as_str()).collect();
        assert_eq!(vault_ids, BTreeSet::from(["personal", "work"]));
        ws_drain(&mut native, Duration::from_millis(300)).await?;

        let mut ext = ws_connect(&api).await?;
        ws_send(&mut ext, hello("ext-b", "extension", &["tab-commands"], json!([{ "contextId": "default", "vaultId": "personal" }]))).await?;
        let (welcome_b, _) = ws_until(&mut ext, "Welcome").await?;
        assert_eq!(welcome_b["boundVaultIds"], json!(["personal"]));
        ws_drain(&mut ext, Duration::from_millis(300)).await?;

        // --- Site bundle push + fan-out --------------------------------------------------------
        ws_send(&mut native, json!({
            "tag": "SiteBundlePush", "requestId": "p1", "vaultId": "personal", "siteKey": "example.com",
            "baseEpoch": 0, "baseNodeId": "",
            "cookies": [site_cookie("tok-1")],
            "origins": [{ "origin": "https://app.example.com", "localStorage": { "draft": "v1" }, "indexedDb": [] }],
            "opfsManifests": [],
        })).await?;
        let (applied, _) = ws_until(&mut native, "SiteBundleApplied").await?;
        assert_eq!((applied["requestId"].as_str(), applied["epoch"].as_u64(), applied["applied"].as_bool()), (Some("p1"), Some(1), Some(true)));
        let node_id = applied["nodeId"].as_str().context("nodeId")?.to_string();
        let (update, _) = ws_until(&mut ext, "SiteBundleUpdate").await?;
        assert_eq!(update["siteKey"], "example.com");
        assert_eq!(update["cookies"][0]["value"], "tok-1");
        assert_eq!(update["origins"][0]["localStorage"], json!({ "draft": "v1" }));
        let mismatched = json!({ "tag": "SiteBundlePush", "requestId": "bad", "vaultId": "personal", "siteKey": "example.com",
            "baseEpoch": 1, "baseNodeId": node_id, "cookies": [{ "name": "x", "value": "y", "domain": "evil.test" }] });
        ws_send(&mut native, mismatched).await?;
        let (err, _) = ws_until(&mut native, "Error").await?;
        assert_eq!((err["code"].as_str(), err["requestId"].as_str()), (Some("invalid_message"), Some("bad")));

        ws_send(&mut ext, json!({
            "tag": "SiteBundlePush", "requestId": "unsupported", "vaultId": "personal",
            "siteKey": "example.com", "baseEpoch": 1, "baseNodeId": node_id,
            "preserveOrigins": true, "cookies": [],
        })).await?;
        let (err, _) = ws_until(&mut ext, "Error").await?;
        assert_eq!(err["code"], "forbidden");
        assert_eq!(err["requestId"], "unsupported");

        // --- Cooperative flush-and-handoff ----------------------------------------------------
        ws_send(&mut ext, json!({ "tag": "SiteActivate", "requestId": "act-1", "vaultId": "personal", "siteKey": "example.com" })).await?;
        let (flush, _) = ws_until(&mut native, "FlushRequest").await?;
        assert_eq!((flush["vaultId"].as_str(), flush["siteKey"].as_str()), (Some("personal"), Some("example.com")));
        ws_send(&mut native, json!({
            "tag": "SiteBundlePush", "vaultId": "personal", "siteKey": "example.com",
            "baseEpoch": 1, "baseNodeId": node_id, "cookies": [site_cookie("tok-2")],
            "origins": [{ "origin": "https://app.example.com", "localStorage": { "draft": "v2" } }],
        })).await?;
        ws_send(&mut native, json!({ "tag": "FlushAck", "requestId": flush["requestId"], "vaultId": "personal", "siteKey": "example.com", "flushed": true })).await?;
        let (activated, before) = ws_until(&mut ext, "SiteActivated").await?;
        assert_eq!((activated["requestId"].as_str(), activated["flushed"].as_bool()), (Some("act-1"), Some(true)));
        assert_eq!(activated["flushedBy"], "native-a");
        let after = ws_until(&mut ext, "SiteBundleUpdate").await?.0;
        assert!(
            before.iter().chain([&after]).any(|m| m["tag"] == "SiteBundleUpdate" && m["cookies"][0]["value"] == "tok-2"),
            "flushed state must reach the activating client"
        );
        assert_eq!(after["epoch"], 2);
        ws_drain(&mut ext, Duration::from_millis(200)).await?;
        ws_drain(&mut native, Duration::from_millis(200)).await?;

        // --- Concurrent divergence → winner applied whole, loser stashed -----------------------
        ws_send(&mut ext, json!({
            "tag": "SiteBundlePush", "requestId": "p-stale", "vaultId": "personal", "siteKey": "example.com",
            "baseEpoch": 1, "baseNodeId": node_id, "cookies": [site_cookie("tok-ext")],
        })).await?;
        let (applied, _) = ws_until(&mut ext, "SiteBundleApplied").await?;
        let conflict_id = applied["conflictId"].as_str().context("conflictId")?.to_string();
        let (detected, _) = ws_until(&mut native, "SiteConflictDetected").await?;
        assert_eq!(detected["conflictId"], conflict_id.as_str());
        assert_eq!((detected["winnerEpoch"].as_u64(), detected["loserEpoch"].as_u64()), (Some(3), Some(2)));
        let conflicts = api.get("/v1/conflicts").await?;
        assert_eq!(conflicts["conflicts"].as_array().unwrap().len(), 1);
        assert_eq!(conflicts["conflicts"][0]["summary"]["cookieNames"], json!(["sid"]));
        let site = api.get("/v1/sites/example.com").await?;
        assert_eq!(site["cookies"][0]["value"], "tok-ext");
        assert!(site["origins"].as_array().unwrap().is_empty(), "winner applied whole, never item-merged");
        let restored = api.post(&format!("/v1/conflicts/{conflict_id}/restore"), &json!({})).await?;
        assert_eq!(restored["applied"], true);
        let site = api.get("/v1/sites/example.com").await?;
        assert_eq!(site["cookies"][0]["value"], "tok-2");
        assert_eq!(site["origins"][0]["localStorage"], json!({ "draft": "v2" }));
        assert!(api.get("/v1/conflicts").await?["conflicts"].as_array().unwrap().is_empty());
        let resolved = api.get_query("/v1/conflicts", &[("includeResolved", "true")]).await?;
        assert_eq!(resolved["conflicts"][0]["resolution"], "restored");
        ws_drain(&mut ext, Duration::from_millis(200)).await?;
        ws_drain(&mut native, Duration::from_millis(200)).await?;

        // --- Bidirectional bookmarks with echo guard ------------------------------------------
        ws_send(&mut native, json!({ "tag": "BookmarksDelta", "requestId": "bm-1", "vaultId": "personal",
            "upserts": [{ "id": "b1", "title": "Docs", "url": "https://docs.example.com/" }] })).await?;
        let (ack, _) = ws_until(&mut native, "Ack").await?;
        assert_eq!((ack["requestId"].as_str(), ack["upserted"].as_u64()), (Some("bm-1"), Some(1)));
        let (sync, _) = ws_until(&mut ext, "BookmarksSync").await?;
        assert_eq!(sync["items"][0]["id"], "b1");
        assert_eq!(sync["items"][0]["device"], "native-a");
        let echoes = ws_drain(&mut native, Duration::from_millis(400)).await?;
        assert!(!echoes.iter().any(|m| m["tag"] == "BookmarksSync"), "echo guard: {echoes:#?}");
        ws_send(&mut ext, json!({ "tag": "BookmarksDelta", "vaultId": "personal", "deletes": [{ "id": "b1" }] })).await?;
        let (sync, _) = ws_until(&mut native, "BookmarksSync").await?;
        assert_eq!(sync["deletes"][0]["id"], "b1");
        ws_send(&mut ext, json!({ "tag": "HistoryDelta", "vaultId": "personal",
            "upserts": [{ "url": "https://news.example.com/", "title": "News", "lastVisitTime": 1765843200000.0, "visitCount": 3 }] })).await?;
        let (hist, _) = ws_until(&mut native, "HistorySync").await?;
        assert_eq!(hist["items"][0]["url"], "https://news.example.com/");
        assert!(hist["cursor"].as_i64().unwrap() > 0);
        let history = api.get_query("/v1/history", &[("vault", "personal")]).await?;
        assert_eq!(history["history"][0]["visitCount"], 3);

        // --- Space metadata + context bindings + tab snapshots --------------------------------
        ws_send(&mut native, json!({ "tag": "SpaceMetadataUpdate", "requestId": "sp", "version": 0,
            "spaces": [{ "spaceId": "s1", "contextId": "ctx-work", "vaultId": "work", "name": "Work", "icon": "💼", "color": "#123456" }] })).await?;
        let (spaces, _) = ws_until(&mut native, "SpaceMetadataSync").await?;
        assert!(spaces["version"].as_i64().unwrap() >= 1);
        assert_eq!(spaces["spaces"][0]["spaceId"], "s1");
        assert_eq!(spaces["spaces"][0]["version"], 1);
        let bindings = api.get("/v1/vaults/bindings").await?;
        assert!(bindings["bindings"].as_array().unwrap().iter().any(|b| b["contextId"] == "ctx-work" && b["vaultId"] == "work"));
        ws_send(&mut ext, json!({ "tag": "SpaceMetadataUpdate", "spaces": [] })).await?;
        assert_eq!(ws_until(&mut ext, "Error").await?.0["code"], "forbidden", "space-metadata not negotiated");
        ws_send(&mut ext, json!({ "tag": "TabsSnapshot", "vaultId": "personal",
            "tabs": [{ "url": "https://x.com/home", "title": "X" }, { "url": "chrome://settings", "title": "no" }] })).await?;
        ws_send(&mut ext, json!({ "tag": "TabsSnapshot", "vaultId": "work", "tabs": [] })).await?;
        assert_eq!(ws_until(&mut ext, "Error").await?.0["code"], "forbidden", "unbound vault");
        let tabs = api.get_query("/v1/tabs", &[("vault", "personal")]).await?;
        assert_eq!(tabs["tabs"].as_array().unwrap().len(), 1);
        assert_eq!(tabs["tabs"][0]["device"], "ext-b");
        ws_send(&mut ext, json!({ "tag": "SomethingNew" })).await?;
        assert_eq!(ws_until(&mut ext, "Error").await?.0["code"], "unknown_message");

        // --- Live command routing: auto → native, explicit extension ------------------------------
        let tool_api = api.clone();
        let call = tokio::spawn(async move { tool_api.post("/v1/tools/browser_list_tabs", &json!({ "vault": "personal" })).await });
        let (req, _) = ws_until(&mut native, "CommandRequest").await?;
        assert_eq!((req["method"].as_str(), req["vaultId"].as_str(), req["contextId"].as_str()), (Some("browser_list_tabs"), Some("personal"), Some("default")));
        ws_send(&mut native, json!({ "tag": "CommandResponse", "requestId": req["requestId"], "ok": true,
            "result": { "tabs": [{ "tabId": "7", "url": "https://app.example.com/" }] } })).await?;
        let routed = call.await??;
        assert_eq!(routed["target"], "native");
        assert_eq!(routed["clientId"], "native-a");
        assert_eq!(routed["tabs"][0]["tabId"], "7");
        let tool_api = api.clone();
        let call = tokio::spawn(async move {
            tool_api
                .client
                .post(tool_api.url("/v1/tools/browser_eval"))
                .json(&json!({ "vault": "personal", "target": "extension", "expression": "1+1" }))
                .send()
                .await
        });
        let (req, _) = ws_until(&mut ext, "CommandRequest").await?;
        assert_eq!(req["params"]["expression"], "1+1");
        ws_send(&mut ext, json!({ "tag": "CommandResponse", "requestId": req["requestId"], "ok": false, "error": "tab crashed" })).await?;
        let resp = call.await??;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        assert!(resp.text().await?.contains("tab crashed"));
        let missing = api
            .client
            .post(api.url("/v1/tools/browser_list_tabs"))
            .json(&json!({ "vault": "work", "target": "extension" }))
            .send()
            .await?;
        assert_eq!(missing.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(missing.text().await?.contains("No extension"));

        let status = api.get("/v1/status").await?;
        let kinds: BTreeSet<&str> = status["clients"].as_array().unwrap().iter().filter_map(|c| c["clientKind"].as_str()).collect();
        assert_eq!(kinds, BTreeSet::from(["extension", "native"]));
        Ok(())
    })
    .await
}

async fn mcp_call(
    api: &Api,
    token: &str,
    body: Value,
) -> Result<(StatusCode, HeaderMapOwned, Value)> {
    let resp = api
        .client
        .post(api.url("/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await?;
    let status = resp.status();
    let headers = resp.headers().clone();
    let text = resp.text().await?;
    let body = if text.is_empty() {
        Value::Null
    } else if status.is_success() || status == StatusCode::FORBIDDEN {
        serde_json::from_str(&text)?
    } else {
        Value::String(text)
    };
    Ok((status, headers, body))
}

type HeaderMapOwned = reqwest::header::HeaderMap;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_http_and_stdio_enforce_vault_scoped_tokens() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = daemon.api.clone();
    with_deadline(60, async {
        api.post("/v1/vaults", &json!({ "vaultId": "work", "name": "Work" })).await?;
        let token = api.post("/v1/agent-access/tokens", &json!({ "name": "ci-agent", "vaultIds": ["work"] })).await?;
        let agent = token["token"].as_str().context("token")?.to_string();
        assert_eq!(token["vaultIds"], json!(["work"]));
        let anon = Client::builder().no_proxy().build()?;
        let denied = anon.get(api.url("/v1/status")).bearer_auth(&agent).send().await?;
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED, "agent tokens only reach /mcp");

        let (status, headers, init) = mcp_call(&api, &agent, json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } } })).await?;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.contains_key("mcp-session-id"));
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(init["result"]["serverInfo"]["name"], "executor-browse");
        assert!(init["result"]["instructions"].as_str().unwrap().starts_with("Executor Browse "));
        let (status, _, _) = mcp_call(&api, &agent, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await?;
        assert_eq!(status, StatusCode::ACCEPTED);
        let (_, _, list) = mcp_call(&api, &agent, json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).await?;
        let tools = list["result"]["tools"].as_array().unwrap();
        let open = tools.iter().find(|tool| tool["name"] == "browser_open_tab").unwrap();
        assert!(open["inputSchema"]["properties"]["target"]["description"].as_str().unwrap().contains("Executor Browse"));
        let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        assert_eq!(
            names,
            vec!["browser_status", "browser_contexts", "browser_devices", "browser_open_tab", "browser_list_tabs",
                 "browser_close_tab", "browser_snapshot", "browser_screenshot", "browser_eval", "browser_action",
                 "browser_fetch", "browser_request_login", "browser_origins", "browser_conflicts"]
        );
        let call = |id: i64, name: &str, args: Value| json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": args } });
        let (fstatus, _, forbidden) = mcp_call(&api, &agent, call(3, "browser_origins", json!({ "vault": "personal" }))).await?;
        assert_eq!(fstatus, StatusCode::FORBIDDEN);
        assert_eq!(forbidden["result"]["isError"], true);
        assert!(forbidden["result"]["content"][0]["text"].as_str().unwrap().contains("not authorized"));
        let (istatus, _, denied) = mcp_call(&api, &agent, call(3, "browser_origins", json!({ "identity": "personal" }))).await?;
        assert_eq!(istatus, StatusCode::FORBIDDEN, "`identity` is scoped like the legacy `vault`");
        assert!(denied["result"]["content"][0]["text"].as_str().unwrap().contains("not authorized for identity 'personal'"));
        let (_, _, scoped) = mcp_call(&api, &agent, call(4, "browser_origins", json!({}))).await?;
        assert_eq!(scoped["result"]["structuredContent"]["vaultId"], "work", "single-vault token defaults to its vault");
        let (_, _, named) = mcp_call(&api, &agent, call(4, "browser_origins", json!({ "identity": "work" }))).await?;
        assert_eq!(named["result"]["structuredContent"]["vaultId"], "work", "{named:#}");
        let (_, _, ctx) = mcp_call(&api, &agent, call(5, "browser_vaults", json!({}))).await?;
        let visible: Vec<&str> = ctx["result"]["structuredContent"]["vaults"].as_array().unwrap().iter().filter_map(|v| v["vaultId"].as_str()).collect();
        assert_eq!(visible, vec!["work"], "alias works and hides other vaults");
        let (_, _, create) = mcp_call(&api, &agent, call(6, "browser_contexts", json!({ "action": "create", "name": "Evil" }))).await?;
        assert_eq!(create["result"]["isError"], true);
        let (_, _, conflicts) = mcp_call(&api, &agent, call(7, "browser_conflicts", json!({ "vault": "work" }))).await?;
        assert_eq!(conflicts["result"]["structuredContent"]["conflicts"], json!([]));
        let (_, _, batch) = mcp_call(&api, &api.token, json!([
            { "jsonrpc": "2.0", "id": 8, "method": "ping" },
            { "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": { "name": "browser_status", "arguments": {} } },
        ])).await?;
        assert_eq!(batch.as_array().unwrap().len(), 2);
        assert_eq!(batch[1]["result"]["structuredContent"]["vaults"].as_array().unwrap().len(), 2);

        // Revoked tokens stop working immediately.
        let other = api.post("/v1/agent-access/tokens", &json!({ "name": "temp" })).await?;
        api.post(&format!("/v1/agent-access/clients/{}/revoke", other["clientId"].as_str().unwrap()), &json!({})).await?;
        let (status, _, _) = mcp_call(&api, other["token"].as_str().unwrap(), json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })).await?;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        // Device-code style approval: request (unauthenticated) → approve → poll once.
        let req: Value = anon.post(api.url("/agent/requests")).json(&json!({ "clientName": "Claude Desktop", "vaultIds": ["work"] })).send().await?.json().await?;
        let access = api.get("/v1/agent-access/clients").await?;
        assert_eq!(access["pending"][0]["clientName"], "Claude Desktop");
        let approved = api.post(&format!("/v1/agent-access/requests/{}/approve", req["requestId"].as_str().unwrap()), &json!({})).await?;
        assert_eq!(approved["ok"], true);
        let poll: Value = anon
            .post(api.url(&format!("/agent/requests/{}/poll", req["requestId"].as_str().unwrap())))
            .json(&json!({ "pollSecret": req["pollSecret"] }))
            .send()
            .await?
            .json()
            .await?;
        assert_eq!(poll["status"], "approved");
        assert_eq!(poll["clientId"], approved["clientId"]);
        let (status, _, _) = mcp_call(&api, poll["token"].as_str().unwrap(), json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })).await?;
        assert_eq!(status, StatusCode::OK);

        // stdio bridge: same server, same token scoping.
        let mut child = Command::new(env!("CARGO_BIN_EXE_sq"))
            .args(["mcp", "--port", &daemon.port.to_string()])
            .env("SQ_TOKEN", &agent)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()?;
        let mut stdin = child.stdin.take().context("stdin")?;
        let mut out = BufReader::new(child.stdout.take().context("stdout")?).lines();
        use tokio::io::AsyncWriteExt;
        for msg in [
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2024-11-05" } }),
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "browser_origins", "arguments": { "vault": "personal" } } }),
            json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }),
        ] {
            stdin.write_all(format!("{msg}\n").as_bytes()).await?;
        }
        stdin.flush().await?;
        let mut replies = Vec::new();
        for _ in 0..3 {
            let line = timeout(Duration::from_secs(10), out.next_line()).await??.context("sq mcp exited")?;
            replies.push(serde_json::from_str::<Value>(&line)?);
        }
        assert_eq!(replies[0]["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(replies[1]["id"], 2);
        assert_eq!(replies[1]["result"]["isError"], true, "stdio enforces the same vault scope");
        assert_eq!(replies[2]["result"]["tools"], list["result"]["tools"]);
        drop(stdin);
        let _ = timeout(Duration::from_secs(5), child.wait()).await;
        Ok(())
    })
    .await
}

// ---------------------------------------------------------------------------------------------
// Op-log deduplication and compaction
// ---------------------------------------------------------------------------------------------

const COMPACTION_ORIGIN: &str = "https://compaction.example.test";
const COMPACTION_SITE: &str = "example.test";
const COMPACTION_PAD: usize = 64 * 1024;

/// `(origin_node, origin_seq, kind, payload bytes)` of every `personal` op, read straight from a
/// (possibly running) daemon's `sync.sqlite3`.
fn sync_op_rows(data_dir: &Path) -> Result<Vec<(String, i64, String, i64)>> {
    let db = rusqlite::Connection::open_with_flags(
        data_dir.join("sync.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    let mut stmt = db.prepare(
        "SELECT origin_node, origin_seq, kind, length(payload_json) FROM sync_ops
         WHERE vault_id = 'personal' ORDER BY origin_node, origin_seq",
    )?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// `node`'s stream is `1..=n`, every op but the last a tiny `compacted` stub.
fn assert_stream_compacted(rows: &[(String, i64, String, i64)], node: &str, n: i64) {
    let stream: Vec<_> = rows.iter().filter(|r| r.0 == node).collect();
    assert_eq!(
        stream.iter().map(|r| r.1).collect::<Vec<_>>(),
        (1..=n).collect::<Vec<_>>(),
        "{node} origin_seq stream must stay contiguous"
    );
    for r in &stream[..stream.len() - 1] {
        assert_eq!(r.2, "compacted", "superseded op {} of {node}", r.1);
        assert!(r.3 < 512, "stub {} of {node} is {} bytes", r.1, r.3);
    }
    let last = stream.last().unwrap();
    assert_eq!(last.2, "site_bundle");
    assert!(
        last.3 as usize > COMPACTION_PAD,
        "latest op keeps its payload"
    );
}

fn compaction_origin(version: usize) -> Value {
    json!({
        "origin": COMPACTION_ORIGIN,
        "localStorage": {
            "blob": format!("compaction-secret-{version}-{}", "z".repeat(COMPACTION_PAD)),
        },
        "indexedDb": [],
        "skippedRecords": 0,
    })
}

/// Pushes version `version` of the compaction site; returns its head epoch.
async fn push_compaction(api: &Api, version: usize) -> Result<u64> {
    let applied = push_site(api, COMPACTION_SITE, |b| {
        b["origins"] = json!([compaction_origin(version)]);
    })
    .await?;
    applied["epoch"].as_u64().context("epoch")
}

async fn wait_origin_blob(api: &Api, version: usize) -> Result<()> {
    let want = compaction_origin(version)["localStorage"]["blob"].clone();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let site = api.get_opt(&format!("/v1/sites/{COMPACTION_SITE}")).await?;
        if site.is_some_and(|s| s["origins"][0]["localStorage"]["blob"] == want) {
            return Ok(());
        }
        ensure!(
            Instant::now() < deadline,
            "{} never converged on version {version}",
            api.base
        );
        sleep(Duration::from_millis(100)).await;
    }
}

fn assert_no_plaintext_at_rest(data_dir: &Path, needles: &[&str]) -> Result<()> {
    let mut files = vec![
        data_dir.join("sync.sqlite3"),
        data_dir.join("sync.sqlite3-wal"),
    ];
    if let Ok(vaults) = std::fs::read_dir(data_dir.join("blocks")) {
        for vault in vaults {
            for f in std::fs::read_dir(vault?.path())? {
                files.push(f?.path());
            }
        }
    }
    for f in files {
        let raw = std::fs::read(&f).unwrap_or_default();
        for needle in needles {
            assert!(
                !raw.windows(needle.len()).any(|w| w == needle.as_bytes()),
                "plaintext {needle:?} at rest in {}",
                f.display()
            );
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sync_ops_dedup_compact_and_peers_catch_up_across_stubs() -> Result<()> {
    let a_dir = tempfile::tempdir()?;
    let b_dir = tempfile::tempdir()?;
    let a = start_no_browser_daemon(a_dir.path()).await?;
    let a_node = a.api.get("/v1/status").await?["nodeId"]
        .as_str()
        .context("node id")?
        .to_string();
    with_deadline(120, async {
        // Unchanged pushes never append redundant ops.
        let first = push_compaction(&a.api, 0).await?;
        assert_eq!(first, 1);
        for _ in 0..5 {
            assert_eq!(push_compaction(&a.api, 0).await?, first, "unchanged head");
        }
        assert_eq!(sync_op_rows(a_dir.path())?.len(), 1, "dedup");

        // Every changed push supersedes the previous full-site op, which shrinks to a stub.
        for v in 1..=20 {
            assert_eq!(push_compaction(&a.api, v).await?, 1 + v as u64);
        }
        assert_stream_compacted(&sync_op_rows(a_dir.path())?, &a_node, 21);
        Ok(())
    })
    .await?;

    // A brand-new peer catches up across the stubs and converges on the latest version.
    let b = start_no_browser_daemon(b_dir.path()).await?;
    with_deadline(120, async {
        let pair = a.api.post("/v1/hosting/pair", &json!({})).await?;
        let code = pair["code"].as_str().context("pairing code")?;
        b.api
            .post("/v1/hosting/connect", &json!({ "code": code }))
            .await?;
        wait_origin_blob(&b.api, 20).await?;
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let rows = sync_op_rows(b_dir.path())?;
            if rows.iter().filter(|r| r.0 == a_node).count() == 21 {
                assert_stream_compacted(&rows, &a_node, 21);
                break;
            }
            ensure!(Instant::now() < deadline, "B never stored A's 21 ops");
            sleep(Duration::from_millis(100)).await;
        }
        // Live edits keep flowing and compacting on both sides.
        push_compaction(&a.api, 21).await?;
        wait_origin_blob(&b.api, 21).await?;
        assert_stream_compacted(&sync_op_rows(a_dir.path())?, &a_node, 22);
        let deadline = Instant::now() + Duration::from_secs(30);
        while sync_op_rows(b_dir.path())?
            .iter()
            .filter(|r| r.0 == a_node)
            .count()
            < 22
        {
            ensure!(Instant::now() < deadline, "B never stored op 22");
            sleep(Duration::from_millis(100)).await;
        }
        assert_stream_compacted(&sync_op_rows(b_dir.path())?, &a_node, 22);
        Ok(())
    })
    .await?;
    a.stop_cleanly().await?;
    b.stop_cleanly().await?;

    // Restarting runs the startup compaction pass over an already compact log: state intact.
    let a = start_no_browser_daemon(a_dir.path()).await?;
    with_deadline(60, async {
        wait_origin_blob(&a.api, 21).await?;
        assert_stream_compacted(&sync_op_rows(a_dir.path())?, &a_node, 22);
        Ok(())
    })
    .await?;
    a.stop_cleanly().await?;
    for dir in [a_dir.path(), b_dir.path()] {
        assert_no_plaintext_at_rest(dir, &["compaction-secret", "zzzzzzzzzzzzzzzz"])?;
    }
    Ok(())
}

/// `/v1/tabs` rows for `vault` as `(device, url, status)`, sorted.
async fn tab_rows(api: &Api, vault: &str) -> Result<Vec<(String, String, String)>> {
    let listed = api.get_query("/v1/tabs", &[("vault", vault)]).await?;
    let mut rows: Vec<_> = listed["tabs"]
        .as_array()
        .context("tabs array")?
        .iter()
        .map(|t| {
            (
                t["device"].as_str().unwrap_or_default().to_owned(),
                t["url"].as_str().unwrap_or_default().to_owned(),
                t["status"].as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect();
    rows.sort();
    Ok(rows)
}

async fn wait_tab_rows(api: &Api, vault: &str, want: &[(&str, &str, &str)]) -> Result<Value> {
    let want: Vec<(String, String, String)> = want
        .iter()
        .map(|(d, u, s)| (d.to_string(), u.to_string(), s.to_string()))
        .collect();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let rows = tab_rows(api, vault).await?;
        if rows == want {
            return api.get_query("/v1/tabs", &[("vault", vault)]).await;
        }
        ensure!(
            Instant::now() < deadline,
            "{vault} tabs {rows:?}, want {want:?}"
        );
        sleep(Duration::from_millis(50)).await;
    }
}

async fn attach_tabs(api: &Api, device: &str, vault: &str, urls: &[&str]) -> Result<Ws> {
    let mut ws = ws_connect(api).await?;
    ws_send(
        &mut ws,
        hello(
            device,
            "extension",
            &["tabs-sync"],
            json!([{ "contextId": "chrome-profile", "vaultId": vault }]),
        ),
    )
    .await?;
    ws_until(&mut ws, "Welcome").await?;
    let tabs: Vec<Value> = urls
        .iter()
        .enumerate()
        .map(|(i, url)| json!({ "tabId": i + 1, "url": url, "title": url, "pinned": false, "active": i == 0 }))
        .collect();
    ws_send(
        &mut ws,
        json!({ "tag": "TabsSnapshot", "vaultId": vault, "tabs": tabs }),
    )
    .await?;
    Ok(ws)
}

/// Every row says whether this daemon's browser is attached now. Only an attached client's rows
/// are live. The last seen time belongs to this snapshot and Identity, even when the device
/// later switches Identity. Relinking a browser replaces its own row.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn synced_tabs_mark_detached_devices_offline_and_relink_replaces_rows() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = daemon.api.clone();
    const OLD: &str = "https://old.example.com/closed";
    const A: &str = "https://a.example.com/live-one";
    const PAUSED: &str = "https://a.example.com/changed-while-paused";
    const C: &str = "https://c.example.com/after-unlink";
    with_deadline(90, async {
        api.post("/v1/vaults", &json!({ "vaultId": "work", "name": "Work" })).await?;

        // An orphan from before relinks kept the device ID stays as history, marked offline.
        let mut old = attach_tabs(&api, "orphan", VAULT, &[OLD]).await?;
        wait_tab_rows(&api, VAULT, &[("orphan", OLD, "live")]).await?;
        old.close(None).await?;
        wait_tab_rows(&api, VAULT, &[("orphan", OLD, "offline")]).await?;

        // Live while attached: no last-seen time, because it is being seen now.
        let mut ws = attach_tabs(&api, "browser", VAULT, &[A]).await?;
        let listed =
            wait_tab_rows(&api, VAULT, &[("browser", A, "live"), ("orphan", OLD, "offline")]).await?;
        let row = |device: &str| {
            listed["tabs"].as_array().unwrap().iter().find(|t| t["device"] == device).cloned().unwrap()
        };
        assert_eq!((row("browser")["live"].clone(), row("browser").get("lastSeenAt")), (json!(true), None));
        let orphan = row("orphan");
        assert_eq!(orphan["live"], false);
        assert!(orphan["lastSeenAt"].as_i64().unwrap() >= orphan["syncedAt"].as_i64().unwrap(), "{orphan:#}");

        // A client cannot claim to be live through its own tab fields.
        ws_send(
            &mut ws,
            json!({ "tag": "TabsSnapshot", "vaultId": VAULT,
                "tabs": [{ "url": PAUSED, "title": "p", "live": true, "status": "live", "lastSeenAt": 1 }] }),
        )
        .await?;
        let listed =
            wait_tab_rows(&api, VAULT, &[("browser", PAUSED, "live"), ("orphan", OLD, "offline")]).await?;
        let browser = listed["tabs"].as_array().unwrap().iter().find(|t| t["device"] == "browser").unwrap();
        assert_eq!(browser.get("lastSeenAt"), None);

        // F1/F3: pause or unlink detaches the client. The last snapshot stays, marked offline.
        let snapshot_time = browser["syncedAt"].as_i64().context("snapshot time")?;
        ws.close(None).await?;
        let listed =
            wait_tab_rows(&api, VAULT, &[("browser", PAUSED, "offline"), ("orphan", OLD, "offline")]).await?;
        let browser = listed["tabs"].as_array().unwrap().iter().find(|t| t["device"] == "browser").unwrap();
        assert_eq!(browser["live"], false);
        let seen = browser["lastSeenAt"].as_i64().context("lastSeenAt")?;
        assert_eq!(seen, snapshot_time, "last seen records this Identity's last tab snapshot");

        // F4: relinking under the same device ID replaces that device's row; the closed tab goes.
        let ws = attach_tabs(&api, "browser", VAULT, &[C]).await?;
        wait_tab_rows(&api, VAULT, &[("browser", C, "live"), ("orphan", OLD, "offline")]).await?;

        // F5: after switching Identity the browser is live only in the new one.
        drop(ws);
        let ws = attach_tabs(&api, "browser", "work", &[C]).await?;
        wait_tab_rows(&api, "work", &[("browser", C, "live")]).await?;
        let listed = wait_tab_rows(&api, VAULT, &[("browser", C, "offline"), ("orphan", OLD, "offline")]).await?;
        for tab in listed["tabs"].as_array().unwrap() {
            assert_eq!(tab["lastSeenAt"], tab["syncedAt"]);
        }
        drop(ws);
        wait_tab_rows(&api, "work", &[("browser", C, "offline")]).await?;
        anyhow::Ok(())
    })
    .await?;

    // Kept snapshots and their offline marking survive a daemon restart.
    let before = api.get_query("/v1/tabs", &[("vault", VAULT)]).await?;
    drop(api);
    daemon.stop_cleanly().await?;
    let second = start_no_browser_daemon(data.path()).await?;
    let api = second.api.clone();
    assert_eq!(
        api.get_query("/v1/tabs", &[("vault", VAULT)]).await?,
        before
    );
    wait_tab_rows(
        &api,
        VAULT,
        &[("browser", C, "offline"), ("orphan", OLD, "offline")],
    )
    .await?;
    second.stop_cleanly().await
}

#[tokio::test]
async fn mcp_batch_rechecks_grants_after_waiting_for_a_browser() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = &daemon.api;
    let work = json!({"vaultId": "work", "name": "Work"});
    api.post("/v1/vaults", &work).await?;
    let agent = api
        .post(
            "/v1/agent-access/tokens",
            &json!({
                "name": "worker", "vaultIds": ["personal", "work"]
            }),
        )
        .await?;
    let mut browser = ws_connect(api).await?;
    ws_send(
        &mut browser,
        hello(
            "home",
            "extension",
            &["tab-commands"],
            json!([
                {"contextId":"profile","vaultId":"personal"}
            ]),
        ),
    )
    .await?;
    ws_until(&mut browser, "Welcome").await?;
    for revoke in [false, true] {
        let client = api.clone();
        let token = agent["token"].as_str().unwrap().to_owned();
        let batch = tokio::spawn(async move {
            mcp_call(&client, &token, json!([
                {"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_list_tabs",
                    "arguments":{"identity":"personal","target":"extension"}}},
                {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_contexts","arguments":{}}},
                {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"browser_origins","arguments":{"identity":"work"}}}
            ])).await
        });
        let (req, _) = ws_until(&mut browser, "CommandRequest").await?;
        if revoke {
            let id = agent["clientId"].as_str().unwrap();
            api.post(&format!("/v1/agent-access/clients/{id}/revoke"), &json!({}))
                .await?;
        } else {
            api.client
                .delete(api.url("/v1/vaults/work"))
                .send()
                .await?
                .error_for_status()?;
            api.post("/v1/vaults", &work).await?;
        }
        ws_send(&mut browser, json!({
            "tag":"CommandResponse", "requestId":req["requestId"], "ok":true, "result":{"tabs":[]}
        })).await?;
        let (status, _, replies) = batch.await??;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(replies[0]["result"]["structuredContent"]["tabs"], json!([]));
        if revoke {
            assert_eq!(replies[1]["result"]["isError"], true);
        } else {
            let vaults = &replies[1]["result"]["structuredContent"]["vaults"];
            assert_eq!(vaults.as_array().unwrap().len(), 1);
            assert_eq!(vaults[0]["vaultId"], "personal");
        }
        assert_eq!(replies[2]["result"]["isError"], true);
    }
    Ok(())
}

#[tokio::test]
async fn scoped_status_only_lists_devices_bound_to_each_visible_identity() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = &daemon.api;
    api.post("/v1/vaults", &json!({"vaultId":"work","name":"Work"}))
        .await?;
    let _personal = attach_tabs(api, "private-browser", "personal", &[]).await?;
    let business = attach_tabs(api, "office-browser", "work", &[]).await?;
    let work = api
        .post(
            "/v1/agent-access/tokens",
            &json!({"name":"work","vaultIds":["work"]}),
        )
        .await?;
    let token = work["token"].as_str().unwrap();
    let request = json!({
        "jsonrpc":"2.0", "id":1, "method":"tools/call",
        "params":{"name":"browser_status","arguments":{}}
    });
    let (_, _, result) = mcp_call(api, token, request.clone()).await?;
    let status = &result["result"]["structuredContent"];
    assert_eq!(status["clients"][0]["clientId"], "office-browser");
    assert_eq!(status["sync"][0]["vaultId"], "work");
    assert_eq!(status["sync"][0]["devices"][0]["device"], "office-browser");
    assert!(!result.to_string().contains("private-browser"));
    drop(business);
    timeout(Duration::from_secs(5), async {
        while api.get("/v1/status").await?["clients"]
            .as_array()
            .unwrap()
            .len()
            != 1
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let (_, _, result) = mcp_call(api, token, request).await?;
    assert_eq!(
        result["result"]["structuredContent"]["sync"][0]["devices"],
        json!([])
    );
    assert_eq!(api.summary().await?["devices"].as_array().unwrap().len(), 2);
    Ok(())
}

#[tokio::test]
async fn pinned_default_is_not_an_alias_for_another_identity() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = &daemon.api;
    let mut native = ws_connect(api).await?;
    ws_send(
        &mut native,
        hello(
            "spaces",
            "native",
            &["multi-vault"],
            json!([
                {"contextId":"home","vaultId":"personal"},
                {"contextId":"office","vaultId":"default","instanceId":"deleted-instance"}
            ]),
        ),
    )
    .await?;
    let (error, _) = ws_until(&mut native, "Error").await?;
    assert_eq!(error["vaultId"], "default");
    assert_eq!(error["code"], "unknown_vault");
    assert_eq!(api.get("/v1/vaults").await?["bindings"], json!([]));
    Ok(())
}

#[tokio::test]
async fn deleted_identity_invalidates_only_its_live_browser_binding() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = &daemon.api;
    let work = json!({"vaultId":"work","name":"Work"});
    let first = api.post("/v1/vaults", &work).await?["vault"]["instanceId"].clone();
    assert!(first.is_string());
    let mut ws = ws_connect(api).await?;
    ws_send(
        &mut ws,
        hello(
            "spaces",
            "native",
            &["multi-vault", "tabs-sync"],
            json!([
                {"contextId":"home","vaultId":"personal"}, {"contextId":"office","vaultId":"work"}
            ]),
        ),
    )
    .await?;
    ws_until(&mut ws, "Welcome").await?;
    let mut extension = attach_tabs(api, "office-browser", "work", &[]).await?;
    api.client
        .delete(api.url("/v1/vaults/work"))
        .send()
        .await?
        .error_for_status()?;
    let second = api.post("/v1/vaults", &work).await?["vault"]["instanceId"].clone();
    assert_ne!(first, second);
    let stale_selection = api
        .client
        .patch(api.url("/v1/vaults"))
        .json(&json!({"contextId":"office","vaultId":"work","instanceId":first}))
        .send()
        .await?;
    assert_eq!(stale_selection.status(), 409);
    let mut stale = ws_connect(api).await?;
    ws_send(
        &mut stale,
        hello(
            "old-browser",
            "extension",
            &[],
            json!([
                {"contextId":"chrome-profile","vaultId":"work","instanceId":first}
            ]),
        ),
    )
    .await?;
    let denied = ws_next(&mut stale, Duration::from_secs(5)).await?.unwrap();
    assert_eq!(denied["code"], "vault_replaced");
    assert_eq!(denied["fatal"], true);
    assert_eq!(denied["vaultId"], "work");
    let mut returning = ws_connect(api).await?;
    ws_send(
        &mut returning,
        hello(
            "returning",
            "native",
            &["multi-vault"],
            json!([
                {"contextId":"home","vaultId":"personal"},
                {"contextId":"office","vaultId":"work","instanceId":first}
            ]),
        ),
    )
    .await?;
    let (error, _) = ws_until(&mut returning, "Error").await?;
    assert_eq!(error["code"], "vault_replaced");
    assert_eq!(error["vaultId"], "work");
    assert_eq!(error["fatal"], true);
    assert_eq!(
        api.get("/v1/vaults").await?["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["contextId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["home"]
    );
    for vault in ["work", "personal"] {
        ws_send(
            &mut ws,
            json!({
                "tag":"TabsSnapshot", "vaultId":vault,
                "tabs":[{"tabId":1, "url":"https://example.com/", "title":"original"}]
            }),
        )
        .await?;
    }
    ws_send(&mut ws, json!({"tag":"Ping"})).await?;
    let (_, frames) = ws_until(&mut ws, "Pong").await?;
    assert_eq!(
        api.get_query("/v1/tabs", &[("vault", "work")]).await?["tabs"],
        json!([])
    );
    assert_eq!(
        api.get_query("/v1/tabs", &[("vault", "personal")]).await?["tabs"][0]["title"],
        "original"
    );
    assert!(frames.iter().any(|m| m["code"] == "forbidden"));
    let (error, _) = ws_until(&mut extension, "Error").await?;
    assert_eq!(error["code"], "vault_deleted");
    assert_eq!(error["vaultId"], "work");
    let clients = api.get("/v1/status").await?["clients"].clone();
    assert_eq!(clients.as_array().unwrap().len(), 1);
    assert_eq!(clients[0]["vaultIds"], json!(["personal"]));
    assert_eq!(
        clients[0]["vaultBindings"],
        json!([{"vaultId":"personal","contextId":"home"}])
    );
    Ok(())
}

#[tokio::test]
async fn scoped_binding_changes_require_both_identities() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = &daemon.api;
    api.post("/v1/vaults", &json!({"vaultId":"work","name":"Work"}))
        .await?;
    api.post(
        "/v1/vaults/bindings",
        &json!({"contextId":"space","vaultId":"personal"}),
    )
    .await?;
    let work = api
        .post(
            "/v1/agent-access/tokens",
            &json!({"name":"work","vaultIds":["work"]}),
        )
        .await?;
    let both = api
        .post(
            "/v1/agent-access/tokens",
            &json!({"name":"both","vaultIds":["work","personal"]}),
        )
        .await?;
    let change = |action: &str| {
        json!({
            "jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":"browser_contexts","arguments":{"action":action,"contextId":"space","identityId":"work"}}
        })
    };
    for action in ["unbind", "bind"] {
        let (status, _, _) = mcp_call(api, work["token"].as_str().unwrap(), change(action)).await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{action}");
        assert_eq!(
            api.get("/v1/vaults/bindings").await?["bindings"][0]["vaultId"],
            "personal"
        );
    }
    let (_, _, updated) = mcp_call(api, both["token"].as_str().unwrap(), change("bind")).await?;
    assert_eq!(
        updated["result"]["structuredContent"]["bindings"][0]["vaultId"],
        "work"
    );
    let (_, _, removed) = mcp_call(api, work["token"].as_str().unwrap(), change("unbind")).await?;
    assert_eq!(
        removed["result"]["structuredContent"]["bindings"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn conflict_actions_honor_the_selected_identity() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let api = &daemon.api;
    api.post("/v1/vaults", &json!({"vaultId":"work","name":"Work"}))
        .await?;
    let work = api
        .post(
            "/v1/agent-access/tokens",
            &json!({"name":"work","vaultIds":["work"]}),
        )
        .await?;
    let mut ws = ws_connect(api).await?;
    ws_send(&mut ws,hello("two-spaces","native",&["multi-vault"],json!([
        {"contextId":"default","vaultId":"personal"},{"contextId":"work-space","vaultId":"work"}
    ]))).await?;
    ws_until(&mut ws, "Welcome").await?;
    let mut ids = HashMap::new();
    for vault in ["personal", "work"] {
        let mut base = json!({"epoch":0,"nodeId":""});
        for version in ["base", "saved", "current"] {
            let marker = format!("{vault}-{version}");
            ws_send(&mut ws,json!({
                "tag":"SiteBundlePush","vaultId":vault,"siteKey":"example.com",
                "baseEpoch":base["epoch"],"baseNodeId":base["nodeId"],
                "cookies":[site_cookie(&marker)],
                "origins":[{"origin":"https://app.example.com","localStorage":{"marker":marker}}]
            })).await?;
            let (applied, _) = ws_until(&mut ws, "SiteBundleApplied").await?;
            if version == "base" {
                base = applied;
            } else if version == "current" {
                ids.insert(
                    vault,
                    applied["conflictId"]
                        .as_str()
                        .context("missing conflict")?
                        .to_string(),
                );
            }
        }
    }
    let call = |action: &str, id: &str| {
        json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
            "name":"browser_conflicts","arguments":{"action":action,"identity":"work","conflictId":id}
        }})
    };
    let other = &ids["personal"];
    for action in ["restore", "dismiss"] {
        let req = call(action, other);
        let (status, _, _) = mcp_call(api, work["token"].as_str().unwrap(), req.clone()).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (_, _, result) = mcp_call(api, &api.token, req).await?;
        assert_eq!(result["result"]["isError"], true, "{action} via MCP");
        for invalid in [
            json!({"identity":"personal", "vault":"work"}),
            json!({"identityId":123}),
            json!({"vaultId":" "}),
        ] {
            let mut malformed = call(action, other);
            let args = &mut malformed["params"]["arguments"];
            args.as_object_mut().unwrap().remove("identity");
            args.as_object_mut()
                .unwrap()
                .extend(invalid.as_object().unwrap().clone());
            let (_, _, result) = mcp_call(api, &api.token, malformed).await?;
            assert_eq!(result["result"]["isError"], true);
        }
        let url = api.url(&format!("/v1/conflicts/{other}/{action}"));
        for denied in [
            api.client.post(&url).query(&[("vault", "work")]),
            api.client.post(&url).json(&json!({"vaultId":"work"})),
            api.client
                .post(&url)
                .query(&[("vault", "personal")])
                .json(&json!({"vaultId":"work"})),
        ] {
            assert_eq!(
                denied.send().await?.status(),
                StatusCode::BAD_REQUEST,
                "{action} via HTTP"
            );
        }
        let cli = Command::new(env!("CARGO_BIN_EXE_sq"))
            .args([
                "--port",
                &daemon.port.to_string(),
                "--identity",
                "work",
                "conflicts",
                action,
                other,
            ])
            .env("SQ_TOKEN", &api.token)
            .output()
            .await?;
        assert!(!cli.status.success(), "{action} via CLI");
        assert!(String::from_utf8_lossy(&cli.stderr).contains("400"));
    }
    assert_eq!(
        api.get("/v1/conflicts").await?["conflicts"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let mut implicit = call("restore", &ids["work"]);
    implicit["params"]["arguments"]
        .as_object_mut()
        .unwrap()
        .remove("identity");
    let (_, _, result) = mcp_call(api, work["token"].as_str().unwrap(), implicit).await?;
    assert_eq!(
        result["result"]["structuredContent"]["restored"]["vaultId"],
        "work"
    );
    api.post(
        &format!("/v1/conflicts/{other}/dismiss"),
        &json!({"vaultId":"personal"}),
    )
    .await?;
    for (vault, marker) in [("work", "work-saved"), ("personal", "personal-current")] {
        let site = api
            .get_query("/v1/sites/example.com", &[("vault", vault)])
            .await?;
        assert_eq!(site["cookies"][0]["value"], marker);
        assert_eq!(site["origins"][0]["localStorage"]["marker"], marker);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v1_restart_preserves_only_requested_base_sessions() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    let mut writer = ws_connect(&daemon.api).await?;
    let mut peer = ws_connect(&daemon.api).await?;
    let bindings = json!([{ "contextId": "default", "vaultId": "personal" }]);
    let caps = ["session-cookie-preservation", "cookie-snapshots"];
    ws_send(
        &mut writer,
        hello("writer", "native", &caps, bindings.clone()),
    )
    .await?;
    let welcome = ws_until(&mut writer, "Welcome").await?.0;
    let node = &welcome["nodeId"];
    ws_send(&mut peer, hello("reader", "extension", &[], bindings)).await?;
    ws_until(&mut peer, "Welcome").await?;

    let push = |epoch: u64, cookies: Value| {
        json!({
            "tag": "SiteBundlePush", "vaultId": "personal", "siteKey": "example.com",
            "baseEpoch": epoch, "baseNodeId": node, "cookies": cookies,
        })
    };
    let mut sid = site_cookie("original");
    sid["session"] = json!(true);
    let mut partitioned = sid.clone();
    partitioned["partitionKey"] =
        json!({"topLevelSite":"https://other.test","hasCrossSiteAncestor":true});
    let mut prefs = site_cookie("dark");
    prefs["name"] = json!("prefs");
    prefs["expirationDate"] = json!(4102444800u64);
    let mut initial = push(0, json!([sid, prefs, partitioned]));
    initial["origins"] =
        json!([{"origin":"https://app.example.com","localStorage":{"draft":"one"}}]);
    ws_send(&mut writer, initial).await?;
    assert_eq!(
        ws_until(&mut writer, "SiteBundleApplied").await?.0["epoch"],
        1
    );
    assert_eq!(
        ws_until(&mut peer, "SiteBundleUpdate").await?.0["cookies"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    // Fixed vectors from digest(cookieKey(c)), independent of sq's implementation.
    let scope = "637d01a796bdc1809346e1beed610d2753fb5f8369f3756c4010688895f2e3ea";
    let chips = "1342b7eee4bc4f6a3e5ad29b1f00eee559b4743640c3d4f8ef22badfd65aab94";
    let persistent = "eab8a9ab56b26a1723038a9acab723f650023aaef586577b7e4bc966c56885fe";
    let mut edit = push(1, json!([]));
    edit["preserveSessionCookies"] = json!([scope, chips]);
    ws_send(&mut peer, edit.clone()).await?;
    assert_eq!(ws_until(&mut peer, "Error").await?.0["code"], "forbidden");
    prefs["value"] = json!("light");
    edit["cookies"] = json!([prefs]);
    edit["preserveOrigins"] = json!(true);
    ws_send(&mut writer, edit).await?;
    assert_eq!(
        ws_until(&mut writer, "SiteBundleApplied").await?.0["epoch"],
        2
    );
    let update = ws_until(&mut peer, "SiteBundleUpdate").await?.0;
    assert_eq!(update["cookies"][0]["value"], "light");
    assert_eq!(update["cookies"][1]["value"], "original");
    assert_eq!(
        update["cookies"][2]["partitionKey"],
        partitioned["partitionKey"]
    );
    assert_eq!(update["origins"][0]["localStorage"]["draft"], "one");

    let mut storage = push(2, json!([]));
    storage["preserveSessionCookies"] = json!([scope, persistent]);
    storage["origins"] =
        json!([{"origin":"https://app.example.com","localStorage":{"draft":"two"}}]);
    ws_send(&mut writer, storage).await?;
    assert_eq!(
        ws_until(&mut writer, "SiteBundleApplied").await?.0["epoch"],
        3
    );
    let update = ws_until(&mut peer, "SiteBundleUpdate").await?.0;
    assert_eq!(update["origins"][0]["localStorage"]["draft"], "two");
    assert_eq!(update["cookies"].as_array().unwrap().len(), 1);
    assert_eq!(update["cookies"][0]["value"], "original");
    assert!(update["cookies"][0].get("partitionKey").is_none());

    sid["value"] = json!("rotated");
    let mut rotation = push(3, json!([sid]));
    rotation["preserveSessionCookies"] = json!([scope]);
    ws_send(&mut writer, rotation).await?;
    assert_eq!(
        ws_until(&mut writer, "SiteBundleApplied").await?.0["epoch"],
        4
    );
    let update = ws_until(&mut peer, "SiteBundleUpdate").await?.0;
    assert_eq!(update["cookies"].as_array().unwrap().len(), 1);
    assert_eq!(update["cookies"][0]["value"], "rotated");

    // An ordinary empty snapshot is still an explicit sign-out.
    ws_send(&mut writer, push(4, json!([]))).await?;
    let logout = ws_until(&mut writer, "SiteBundleApplied").await?.0;
    assert_eq!(logout["epoch"], 5);
    let update = ws_until(&mut peer, "SiteBundleUpdate").await?.0;
    assert_eq!(update["cookies"], json!([]));

    sid["value"] = json!("new-login");
    ws_send(&mut writer, push(5, json!([sid]))).await?;
    let login = ws_until(&mut writer, "SiteBundleApplied").await?.0;
    assert_eq!(login["epoch"], 6);
    let update = ws_until(&mut peer, "SiteBundleUpdate").await?.0;
    assert_eq!(update["cookies"][0]["value"], "new-login");

    let mut stale = push(3, json!([prefs]));
    stale["preserveSessionCookies"] = json!([scope]);
    ws_send(&mut writer, stale).await?;
    let conflict = ws_until(&mut writer, "SiteBundleApplied").await?.0;
    assert!(conflict["conflictId"].is_string());
    let update = ws_until(&mut peer, "SiteBundleUpdate").await?.0;
    assert_eq!(update["cookies"].as_array().unwrap().len(), 1);
    assert_eq!(update["cookies"][0]["name"], "prefs");
    daemon.stop_cleanly().await
}

#[tokio::test]
async fn headless_snapshot_names_controls_from_their_html_labels() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let opened = api.open(&app.app_url(), None).await?;
    let tab = opened["tabId"].as_str().context("tabId")?;
    api.eval(
        tab,
        r#"document.body.innerHTML = `
        <label for="first">First</label><input id="first" placeholder="example">
        <label>Last <input name="surname"></label>
        <label>Alternate <input aria-label="Email"></label>
        <label for="notes">More</label><label for="notes"> details </label>
        <textarea id="notes">Default</textarea>
        <input placeholder="Fallback">
    `; true"#,
    )
    .await?;
    let snapshot = api
        .post(
            "/v1/tools/browser_snapshot",
            &json!({ "target": "headless", "tabId": tab }),
        )
        .await?;
    let names: Vec<_> = snapshot["elements"]
        .as_array()
        .context("elements")?
        .iter()
        .map(|el| &el["name"])
        .collect();
    assert_eq!(
        names,
        ["First", "Last", "Email", "More details", "Fallback"]
    );
    Ok(())
}

#[tokio::test]
async fn headless_snapshot_refs_follow_the_same_control_or_expire() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let opened = api.open(&app.app_url(), None).await?;
    let tab = opened["tabId"].as_str().context("tabId")?;
    let form = r#"document.body.innerHTML = `
        <input id="attendee" onchange="window.saved=this.value">
        <button onclick="window.result=window.saved">Save</button>
    `; true"#;
    api.eval(tab, form).await?;
    let snapshot = "/v1/tools/browser_snapshot";
    let action = "/v1/tools/browser_action";
    let target = json!({"target":"headless","tabId":tab});
    let controls = api.post(snapshot, &target).await?;
    let input = controls["elements"][0]["ref"].as_str().context("input")?;
    let save = controls["elements"][1]["ref"].as_str().context("button")?;
    api.eval(
        tab,
        "document.body.prepend(document.createElement('input')); true",
    )
    .await?;
    let mut edit =
        json!({"target":"headless","tabId":tab,"action":"type","selector":input,"text":"Lark"});
    api.post(action, &edit).await?;
    let click = json!({"target":"headless","tabId":tab,"action":"click","selector":save});
    api.post(action, &click).await?;
    assert_eq!(api.eval(tab, "window.result").await?, "Lark");
    assert_eq!(
        api.eval(tab, "document.querySelector('input').value")
            .await?,
        ""
    );

    let other = api.open(&app.app_url(), None).await?;
    let other_tab = other["tabId"].as_str().context("second tab")?;
    assert_ne!(tab, other_tab);
    api.eval(other_tab, form).await?;
    edit["tabId"] = json!(other_tab);
    api.post(snapshot, &json!({"target":"headless","tabId":other_tab}))
        .await?;
    let stale = |err: anyhow::Error| {
        let msg = err.to_string();
        assert!(msg.contains("400") && msg.contains("new snapshot"), "{msg}");
    };
    stale(api.post(action, &edit).await.unwrap_err());
    assert_eq!(api.eval(other_tab, "attendee.value").await?, "");
    edit["tabId"] = json!(tab);
    api.eval(tab, "attendee.replaceWith(attendee.cloneNode()); true")
        .await?;
    stale(api.post(action, &edit).await.unwrap_err());
    api.post(snapshot, &target).await?;
    stale(api.post(action, &click).await.unwrap_err());

    api.eval(
        tab,
        r#"document.body.innerHTML = `
        <input onfocus="document.querySelector('textarea').focus()"><textarea></textarea>
    `; true"#,
    )
    .await?;
    let fresh = api.post(snapshot, &target).await?;
    edit["selector"] = fresh["elements"][0]["ref"].clone();
    let redirected = api.post(action, &edit).await.unwrap_err().to_string();
    assert!(redirected.contains("did not receive focus"), "{redirected}");
    assert_eq!(
        api.eval(tab, "document.querySelector('textarea').value")
            .await?,
        ""
    );
    assert_eq!(
        api.eval(tab, "typeof globalThis.snapshotRefs").await?,
        "undefined"
    );
    api.open(&app.app_url(), Some(tab)).await?;
    stale(api.post(action, &edit).await.unwrap_err());
    daemon.stop_cleanly().await
}

#[tokio::test]
async fn headless_urls_open_in_a_tab_behind_another() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let first = api.open(&app.app_url(), None).await?;
    let first = first["tabId"].as_str().context("first tab")?;
    let action = "/v1/tools/browser_action";
    for _ in 0..2 {
        api.open(&app.app_url(), None).await?;
        api.open(&app.app_url(), Some(first)).await?;
        api.open(&app.app_url(), None).await?;
        api.post(
            action,
            &json!({"target":"headless","tabId":first,"action":"navigate","url":app.app_url()}),
        )
        .await?;
    }
    daemon.stop_cleanly().await
}

#[tokio::test]
async fn headless_typing_stays_in_the_checked_field() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let url = app.app_url();
    let mut tabs = Vec::new();
    for _ in 0..4 {
        let opened = api.open(&url, None).await?;
        tabs.push(opened["tabId"].as_str().context("tabId")?.to_string());
    }
    // The last tab is in front of the others, which take text from several agents at once.
    let typed = |tab: String| {
        let url = &url;
        async move {
            let action = "/v1/tools/browser_action";
            let body =
                json!({"target":"headless","tabId":tab,"action":"type","selector":"#a","text":tab});
            let page = "document.body.innerHTML = '<input id=\"a\" value=\"1\"><input id=\"b\" value=\"2\">';";
            // This page moves the focus on, so nothing may be typed.
            api.eval(&tab, &format!("{page} a.onfocus = () => b.focus(); true"))
                .await?;
            let refused = api.post(action, &body).await;
            assert_eq!(api.eval(&tab, "a.value + b.value").await?, "12");
            let refused = refused.unwrap_err().to_string();
            assert!(refused.contains("did not receive focus"), "{refused}");
            api.eval(&tab, &format!("{page} a.onfocus = () => a.select(); true"))
                .await?;
            api.post(action, &body).await?;
            assert_eq!(api.eval(&tab, "a.value").await?, tab.as_str());
            api.open(url, Some(&tab)).await
        }
    };
    for _ in 0..3 {
        futures_util::future::try_join_all(tabs[..3].iter().cloned().map(&typed)).await?;
    }
    daemon.stop_cleanly().await
}

/// A person keeps their tab while agents work in the others.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn visible_browser_keeps_the_active_tab() -> Result<()> {
    let mut display = Command::new("Xvfb")
        .args(["-displayfd", "1", "-screen", "0", "1400x1000x24"])
        .args(["-nolisten", "tcp"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("this test needs Xvfb")?;
    let stdout = display.stdout.take().context("Xvfb stdout")?;
    let number = timeout(
        Duration::from_secs(10),
        BufReader::new(stdout).lines().next_line(),
    )
    .await??
    .context("Xvfb did not start")?;
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start_with(data.path(), |command| {
        command
            .arg("--headed")
            .env("DISPLAY", format!(":{}", number.trim()))
            .env_remove("WAYLAND_DISPLAY");
    })
    .await?;
    let api = &daemon.api;
    let url = app.app_url();
    let action = "/v1/tools/browser_action";
    let first = api.open(&url, None).await?;
    let first = first["tabId"].as_str().context("first tab")?.to_string();
    let second = api.open(&url, None).await?;
    let second = second["tabId"].as_str().context("second tab")?.to_string();
    let list = json!({ "target": "headless" });
    let tabs = api.post("/v1/tools/browser_list_tabs", &list).await?;
    let tabs: Vec<String> = tabs["tabs"]
        .as_array()
        .context("tabs")?
        .iter()
        .filter_map(|tab| tab["tabId"].as_str().map(ToOwned::to_owned))
        .collect();
    let active = || async {
        let mut visible = Vec::new();
        for tab in &tabs {
            if api.eval(tab, "document.visibilityState").await? == "visible" {
                visible.push(tab.clone());
            }
        }
        anyhow::Ok(visible)
    };
    let page = "document.body.innerHTML = '<div style=\"height:4000px\"><input id=\"a\"><button id=\"b\">b</button></div>'; window.clicks = 0; b.onclick = () => clicks++; true";
    for step in [
        json!({"action":"open"}),
        json!({"action":"navigate","url":url}),
        json!({"action":"type","selector":"#a","text":"typed"}),
        json!({"action":"click","selector":"#b"}),
        json!({"action":"scroll","x":300,"y":300,"deltaY":200}),
        json!({"action":"press","key":"a"}),
    ] {
        let name = step["action"].as_str().context("action")?;
        for tab in [&first, &second, &first] {
            let before = active().await?;
            if name == "open" {
                api.open(&url, Some(tab)).await?;
            } else {
                let mut body = step.clone();
                body["target"] = json!("headless");
                body["tabId"] = json!(tab);
                api.post(action, &body).await.context(name.to_string())?;
            }
            assert_eq!(active().await?, before, "{name} changed the active tab");
            if name == "navigate" {
                api.eval(tab, page).await?;
            }
        }
    }
    for tab in [&first, &second] {
        assert_eq!(
            api.eval(tab, "[a.value.slice(0, 5), clicks > 0, scrollY > 0].join()")
                .await?,
            "typed,true,true"
        );
    }
    let before = active().await?;
    api.open(&url, None).await?;
    assert_eq!(active().await?, before, "a new tab became active");
    daemon.stop_cleanly().await
}

#[tokio::test]
async fn headless_snapshots_hide_private_fields() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let opened = api.open(&app.app_url(), None).await?;
    let tab = opened["tabId"].as_str().context("tabId")?;
    api.eval(
        tab,
        r#"document.body.innerHTML = `
            <input aria-label="user" value="ada" autocomplete="username">
            <input aria-label="password" type="password" value="secret-1">
            <input aria-label="empty" type="password">
            <input aria-label="shown password" value="secret-2" autocomplete="section-a current-password">
            <input aria-label="code" value="secret-3" autocomplete="one-time-code">
            <input aria-label="card" value="secret-4" autocomplete="billing cc-number">
            <textarea placeholder="backup code" autocomplete="one-time-code">secret-5</textarea>`; true"#,
    )
    .await?;
    let body = json!({ "target": "headless", "tabId": tab });
    let snapshot = api.post("/v1/tools/browser_snapshot", &body).await?;
    assert!(!snapshot.to_string().contains("secret"), "{snapshot}");
    let value = |name: &str| {
        let elements = snapshot["elements"].as_array().unwrap();
        let field = elements.iter().find(|el| el["name"] == name).unwrap();
        field["value"].as_str().unwrap().to_string()
    };
    assert_eq!(value("user"), "ada");
    assert_eq!(value("empty"), "");
    for name in ["password", "shown password", "code", "card", "backup code"] {
        assert_eq!(value(name), "••••", "{name}");
    }
    daemon.stop_cleanly().await
}

/// A dialog holds its page, so the caller learns about it at once and can answer it.
#[tokio::test]
async fn headless_dialogs_are_reported_and_answered() -> Result<()> {
    let data = tempfile::tempdir()?;
    let app = start_app().await?;
    let daemon = Daemon::start(data.path()).await?;
    let api = &daemon.api;
    let opened = api.open(&app.app_url(), None).await?;
    let tab = opened["tabId"].as_str().context("tabId")?;
    let action = "/v1/tools/browser_action";
    let act = |extra: Value| {
        let mut body = json!({ "target": "headless", "tabId": tab });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        async move { timeout(Duration::from_secs(8), api.post(action, &body)).await? }
    };
    api.eval(
        tab,
        r#"document.body.innerHTML = '<button id="b">b</button>'; window.log = [];
        b.onclick = () => { log.push(confirm('Sure?')); log.push(prompt('Name?', 'Ada')); }; true"#,
    )
    .await?;
    let refused = act(json!({ "action": "dialog", "accept": true })).await;
    assert!(
        refused
            .unwrap_err()
            .to_string()
            .contains("No dialog is open")
    );

    let clicked = act(json!({ "action": "click", "selector": "#b" })).await?;
    assert_eq!(
        clicked["dialog"],
        json!({ "type": "confirm", "message": "Sure?" })
    );
    // Nothing else reaches the page, and nothing waits for it.
    let body = json!({ "target": "headless", "tabId": tab, "expression": "1" });
    for tool in ["browser_eval", "browser_snapshot", "browser_screenshot"] {
        let held = timeout(
            Duration::from_secs(8),
            api.post(&format!("/v1/tools/{tool}"), &body),
        )
        .await?;
        let held = held.unwrap_err().to_string();
        assert!(
            held.contains("Sure?") && held.contains("409"),
            "{tool}: {held}"
        );
    }
    // Another tab keeps working.
    let other = api.open(&app.app_url(), None).await?;
    let other = other["tabId"].as_str().context("other tab")?;
    assert_eq!(api.eval(other, "1 + 1").await?, 2);

    let next = act(json!({ "action": "dialog", "accept": false })).await?;
    assert_eq!(
        next["dialog"],
        json!({ "type": "prompt", "message": "Name?", "defaultText": "Ada" })
    );
    let done = act(json!({ "action": "dialog", "accept": true, "text": "Grace" })).await?;
    assert!(done["dialog"].is_null(), "{done}");
    assert_eq!(api.eval(tab, "log.join()").await?, "false,Grace");
    daemon.stop_cleanly().await
}

/// The person at a live sign-in view answers the page's dialogs, also after reconnecting.
#[tokio::test]
async fn live_view_answers_dialogs() -> Result<()> {
    let page = "<body style='height:100vh' onclick=\"location.href = '/done?' + confirm('Sure?')\">";
    let routes = Router::new()
        .route("/", get(move || async move { axum::response::Html(page) }))
        .route("/done", get(|| async { "done" }))
        .route(
            "/greeting",
            get(|| async { axum::response::Html("<script>alert('Hi')</script>hello") }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let site = format!("http://{}", listener.local_addr()?);
    let server = tokio::spawn(async move { axum::serve(listener, routes).await });

    let data = tempfile::tempdir()?;
    let daemon = Daemon::start(data.path()).await?;
    let started = daemon
        .api
        .post("/v1/takeover/start", &json!({ "url": format!("{site}/") }))
        .await?;
    let live = started["liveUrl"].as_str().context("liveUrl")?;
    let (address, token) = live.split_once('#').context("token")?;
    let socket = format!("{}/ws", address.replacen("http", "ws", 1));
    let view = || async {
        let (mut ws, _) = tokio_tungstenite::connect_async(&socket).await?;
        ws_send(&mut ws, json!({ "type": "auth", "token": token })).await?;
        anyhow::Ok(ws)
    };
    async fn until(ws: &mut Ws, kind: &str) -> Result<Value> {
        loop {
            let msg = ws_next(ws, Duration::from_secs(10))
                .await?
                .with_context(|| format!("the view never sent {kind}"))?;
            if msg["type"] == kind {
                return Ok(msg);
            }
        }
    }
    let mut first = view().await?;
    until(&mut first, "frame").await?;
    for event in ["down", "up"] {
        let click = json!({ "type": "mouse", "event": event, "x": 200, "y": 200 });
        ws_send(&mut first, click).await?;
    }
    let asked = until(&mut first, "dialog").await?;
    assert_eq!(
        asked["dialog"],
        json!({ "type": "confirm", "message": "Sure?" })
    );
    // The view restarts an idle stream every few seconds. It has to outlast a slow answer.
    assert!(ws_drain(&mut first, Duration::from_secs(5)).await?.is_empty());
    drop(first);

    let mut second = view().await?;
    assert_eq!(until(&mut second, "dialog").await?["dialog"], asked["dialog"]);
    ws_send(&mut second, json!({ "type": "dialog", "accept": true })).await?;
    let moved = until(&mut second, "url").await?;
    assert_eq!(moved["url"], format!("{site}/done?true"));
    until(&mut second, "frame").await?;
    drop(second);
    let finish = format!("{address}/finish");
    let ended = reqwest::Client::new().post(finish).header("x-takeover-token", token);
    ensure!(ended.send().await?.status().is_success());

    // Here the page asks before anyone has watched it.
    let started = daemon
        .api
        .post(
            "/v1/takeover/start",
            &json!({ "url": format!("{site}/greeting") }),
        )
        .await?;
    let live = started["liveUrl"].as_str().context("liveUrl")?;
    let (address, token) = live.split_once('#').context("token")?;
    let socket = format!("{}/ws", address.replacen("http", "ws", 1));
    let (mut cold, _) = tokio_tungstenite::connect_async(socket).await?;
    ws_send(&mut cold, json!({ "type": "auth", "token": token })).await?;
    assert_eq!(until(&mut cold, "dialog").await?["dialog"]["message"], "Hi");
    ws_send(&mut cold, json!({ "type": "dialog", "accept": true })).await?;
    let first = ws_next(&mut cold, Duration::from_millis(2500)).await?;
    assert_eq!(first.context("no picture after the answer")?["type"], "frame");
    drop(cold);
    server.abort();
    daemon.stop_cleanly().await
}

/// A desktop browser as far as `sq` sees it, with the databases that its test gives it.
struct DatabaseClient {
    ws: Ws,
    api: Api,
}

impl DatabaseClient {
    async fn connect(api: &Api, id: &str) -> Result<Self> {
        let mut ws = ws_connect(api).await?;
        let bindings = json!([{ "contextId": "default", "vaultId": "personal" }]);
        ws_send(&mut ws, hello(id, "native", &["native-idb"], bindings)).await?;
        ws_until(&mut ws, "Welcome").await?;
        Ok(Self { ws, api: api.clone() })
    }

    /// Offers a version made from `base`, an update or an answer to an earlier push.
    async fn push(&mut self, base: &Value, session: &str, database: Option<&str>) -> Result<Value> {
        let mut origin = json!({ "origin": "https://app.example.com" });
        if let Some(text) = database {
            let hash = blake3::hash(text.as_bytes()).to_hex().to_string();
            let url = self.api.url(&format!("/v1/blobs/{hash}"));
            let put = self.api.client.put(url).body(text.to_string()).send().await?;
            ensure!(put.status().is_success());
            origin["nativeIndexedDb"] = json!({ "files": [{ "path": "1", "sha256": hash }] });
        }
        ws_send(&mut self.ws, json!({
            "tag": "SiteBundlePush", "vaultId": "personal", "siteKey": "example.com",
            "baseEpoch": base["epoch"].as_u64().unwrap_or(0),
            "baseNodeId": base["nodeId"].as_str().unwrap_or(""),
            "cookies": [site_cookie(session)], "origins": [origin],
        })).await?;
        Ok(ws_until(&mut self.ws, "SiteBundleApplied").await?.0)
    }

    async fn asked(&mut self) -> Result<Value> {
        Ok(ws_until(&mut self.ws, "FlushRequest").await?.0)
    }

    async fn answer(&mut self, flush: &Value, flushed: bool) -> Result<()> {
        ws_send(&mut self.ws, json!({
            "tag": "FlushAck", "requestId": flush["requestId"], "vaultId": "personal",
            "siteKey": "example.com", "flushed": flushed,
        })).await
    }

    /// The next version, its sign-in, and whether its database is `text`.
    async fn gets(&mut self, session: &str, database: Option<&str>) -> Result<Value> {
        let update = ws_until(&mut self.ws, "SiteBundleUpdate").await?.0;
        assert_eq!(update["cookies"][0]["value"], session);
        let hash = database.map(|text| blake3::hash(text.as_bytes()).to_hex().to_string());
        let file = &update["origins"][0]["nativeIndexedDb"]["files"][0]["sha256"];
        assert_eq!(file.as_str(), hash.as_deref(), "{update:#}");
        Ok(update)
    }

    /// Takes a version with a database, asked before and after.
    async fn takes(&mut self, session: &str, database: &str) -> Result<Value> {
        let flush = self.asked().await?;
        self.answer(&flush, true).await?;
        let update = self.gets(session, Some(database)).await?;
        let flush = self.asked().await?;
        self.answer(&flush, true).await?;
        Ok(update)
    }
}

async fn open_conflicts(api: &Api) -> Result<usize> {
    let conflicts = api.get("/v1/conflicts").await?;
    Ok(conflicts["conflicts"].as_array().context("conflicts")?.len())
}

/// Two browsers, `a` with a database that `b` could not take yet, only the sign-in.
async fn a_browser_without_the_database(api: &Api) -> Result<(DatabaseClient, DatabaseClient, Value)> {
    let mut a = DatabaseClient::connect(api, "a").await?;
    let mut b = DatabaseClient::connect(api, "b").await?;
    let first = a.push(&Value::Null, "one", Some("first")).await?;
    b.takes("one", "first").await?;
    a.push(&first, "two", Some("second")).await?;
    let flush = b.asked().await?;
    b.answer(&flush, false).await?;
    let without = b.gets("two", None).await?;
    Ok((a, b, without))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v1_a_browser_that_cannot_offer_its_database_keeps_it_until_it_can() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    with_deadline(60, async {
        let (mut a, mut b, without) = a_browser_without_the_database(&daemon.api).await?;
        // Its sign-ins sync meanwhile, and its older database does not replace the new one.
        b.push(&without, "three", Some("first")).await?;
        a.gets("three", None).await?;
        // Asked again, it takes the version it has once more, now with the database.
        let flush = b.asked().await?;
        b.answer(&flush, true).await?;
        let with = b.gets("three", Some("second")).await?;
        assert_eq!(with["epoch"], json!(3));
        let confirm = b.asked().await?;
        // A second delivery meanwhile brings the same version, which a browser ignores.
        ws_send(&mut b.ws, json!({ "tag": "SiteActivate", "vaultId": "personal", "siteKey": "example.com" })).await?;
        let flush = b.asked().await?;
        b.answer(&flush, true).await?;
        assert_eq!(b.gets("three", Some("second")).await?["nodeId"], with["nodeId"]);
        b.answer(&confirm, true).await?;
        let flush = b.asked().await?;
        b.answer(&flush, true).await?;
        // What it writes next was built on that database.
        b.push(&with, "four", Some("third")).await?;
        a.takes("four", "third").await?;
        assert_eq!(open_conflicts(&daemon.api).await?, 0);
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v1_a_database_changed_without_the_saved_one_is_not_lost() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    with_deadline(60, async {
        let (mut a, mut b, without) = a_browser_without_the_database(&daemon.api).await?;
        b.push(&without, "three", Some("changed on b")).await?;
        // The sign-in arrives. Which database wins is open until `b` can take the other one.
        a.gets("three", None).await?;
        assert_eq!(open_conflicts(&daemon.api).await?, 0);
        let flush = b.asked().await?;
        b.answer(&flush, true).await?;
        // `b` has the one that won, so it gets the version without.
        b.gets("three", None).await?;
        a.takes("three", "changed on b").await?;
        for update in ws_drain(&mut b.ws, Duration::from_millis(500)).await? {
            assert!(update["origins"][0]["nativeIndexedDb"].is_null(), "{update:#}");
        }
        let conflicts = daemon.api.get("/v1/conflicts").await?;
        assert_eq!(conflicts["conflicts"].as_array().unwrap().len(), 1);
        // The other database can still be chosen, on both, and that keeps the new sign-in.
        let id = conflicts["conflicts"][0]["conflictId"].as_str().context("conflictId")?;
        daemon.api.post(&format!("/v1/conflicts/{id}/restore"), &json!({})).await?;
        a.takes("three", "second").await?;
        b.takes("three", "second").await?;
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v1_a_restart_remembers_which_browser_lacks_a_database() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    with_deadline(60, async move {
        let (_, _, without) = a_browser_without_the_database(&daemon.api).await?;
        drop(daemon);
        let daemon = start_no_browser_daemon(data.path()).await?;
        let mut b = DatabaseClient::connect(&daemon.api, "b").await?;
        let flush = b.asked().await?;
        // Nothing but this says that the push does not follow the saved database.
        b.push(&without, "three", Some("changed on b")).await?;
        let site = daemon.api.get("/v1/sites/example.com").await?;
        assert_eq!(site["cookies"][0]["value"], "three");
        b.answer(&flush, true).await?;
        b.gets("three", None).await?;
        assert_eq!(open_conflicts(&daemon.api).await?, 1);
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v1_a_late_push_with_an_old_database_does_not_set_it_back() -> Result<()> {
    let data = tempfile::tempdir()?;
    let daemon = start_no_browser_daemon(data.path()).await?;
    with_deadline(60, async {
        let mut a = DatabaseClient::connect(&daemon.api, "a").await?;
        let mut b = DatabaseClient::connect(&daemon.api, "b").await?;
        let first = a.push(&Value::Null, "one", Some("first")).await?;
        b.takes("one", "first").await?;
        a.push(&first, "two", Some("second")).await?;
        // `b` can't answer, and pushes a sign-in before the version that it was asked about.
        let flush = b.asked().await?;
        b.answer(&flush, false).await?;
        b.push(&first, "three", Some("first")).await?;
        let mut again = DatabaseClient::connect(&daemon.api, "c").await?;
        again.takes("three", "second").await?;
        Ok(())
    })
    .await
}
