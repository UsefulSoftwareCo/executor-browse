//! Real sq daemons with independent identities, databases and block stores.
//! Only the local browser-facing API is driven here. Peers replicate over iroh.

use std::{
    collections::BTreeSet,
    fs,
    io::Write,
    process::{Child, Command, Stdio},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use flate2::{Compression, write::GzEncoder};
use futures_util::StreamExt;
use reqwest::{Client, RequestBuilder, StatusCode};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::ChildStdout,
    time::{Instant, sleep, timeout},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const ORIGIN: &str = "https://chat.example.test";
const FILE: &str = "backups/chat.db";
const PAGE: usize = 4096;
const WAIT: Duration = Duration::from_secs(20);
const SITE: &str = "example.test";
const COOKIES: &str = "/v1/cookies?values=true";
const PEERS: &str = "/v1/peers";
const VAULT: &str = "personal";
/// `SQE1` magic + key id + nonce + GCM tag around every sealed 4 KiB page.
const SEAL_OVERHEAD: usize = 4 + 8 + 12 + 16;

struct Daemon(Child, bool);

impl Daemon {
    fn stop(&mut self) -> std::io::Result<()> {
        if self.0.try_wait()?.is_none() {
            // Give browser tests a chance to close their Chromium child on shutdown.
            #[cfg(unix)]
            if self.1 {
                use rustix::process::{Pid, Signal, kill_process};
                kill_process(Pid::from_child(&self.0), Signal::TERM)?;
                self.0.wait()?;
                return Ok(());
            }
            self.0.kill()?;
            self.0.wait()?;
        }
        Ok(())
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

struct Node {
    daemon: Daemon,
    dir: TempDir,
    client: Client,
    base: String,
    name: &'static str,
    id: String,
    token: String,
}

async fn response_json(request: RequestBuilder) -> Result<Value> {
    let response = request.send().await?;
    let status = response.status();
    if !status.is_success() {
        let url = response.url().clone();
        anyhow::bail!("{url} returned {status}: {}", response.text().await?);
    }
    Ok(response.json().await?)
}

impl Node {
    async fn start(name: &'static str) -> Result<Self> {
        Self::start_with_browser(name, false).await
    }

    async fn start_with_browser(name: &'static str, browser: bool) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let mut command = Command::new(env!("CARGO_BIN_EXE_sq"));
        if browser {
            command.env("SQUISHY_CHROME_NO_SANDBOX", "1").env(
                "SQUISHY_CHROME_EXTRA_ARGS",
                "--no-proxy-server --host-resolver-rules=MAP strict.example 127.0.0.1",
            );
        }
        let mut daemon = Daemon(
            command
                .args(["serve", "--port", "0", "--data-dir"])
                .arg(dir.path())
                .args(["--no-browser", "--name", name])
                .env("SQUISHY_P2P_LOOPBACK", "1")
                .env("TOKIO_WORKER_THREADS", "2")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .spawn()?,
            browser,
        );
        let stdout = ChildStdout::from_std(daemon.0.stdout.take().context("missing sq stdout")?)?;
        let mut lines = BufReader::new(stdout).lines();
        let base = timeout(WAIT, lines.next_line())
            .await??
            .with_context(|| format!("{name} exited before announcing its URL"))?;
        ensure!(
            base.starts_with("http://127.0.0.1:"),
            "Unexpected sq address {base}"
        );
        let identity = timeout(WAIT, lines.next_line())
            .await??
            .context("sq exited before announcing its identity")?;
        let id = identity
            .strip_prefix("node ")
            .context("missing node ID")?
            .to_owned();
        let token = fs::read_to_string(dir.path().join("local.token"))?
            .trim()
            .to_string();
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {token}").parse()?,
        );
        let client = Client::builder()
            .no_proxy()
            .default_headers(headers)
            .timeout(Duration::from_secs(40))
            .build()?;
        let node = Self {
            daemon,
            dir,
            client,
            base,
            name,
            id,
            token,
        };
        let overview = response_json(node.client.get(node.url(PEERS))).await?;
        assert_eq!(overview["nodeId"], node.id);
        assert_eq!(overview["name"], name);
        assert_eq!(overview["peers"], json!([]));
        Ok(node)
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value> {
        response_json(self.client.post(self.url(path)).json(&body)).await
    }

    async fn wait_json(&self, path: &str, matches: impl Fn(&Value) -> bool) -> Result<Value> {
        let deadline = Instant::now() + WAIT;
        loop {
            let response = self.client.get(self.url(path)).send().await?;
            let value = if response.status() == StatusCode::NOT_FOUND {
                Value::Null
            } else {
                response.error_for_status()?.json::<Value>().await?
            };
            if matches(&value) {
                return Ok(value);
            }
            ensure!(
                Instant::now() < deadline,
                "{} timed out waiting for {path}, last response {value}",
                self.name
            );
            sleep(Duration::from_millis(50)).await;
        }
    }

    async fn paired(peer_name: &'static str) -> Result<(Self, Self)> {
        let mac = Self::start("mac").await?;
        let peer = Self::start(peer_name).await?;
        mac.pair(&peer).await?;
        Ok((mac, peer))
    }

    async fn pair(&self, joiner: &Self) -> Result<()> {
        assert_ne!(self.id, joiner.id);
        let pair = self.post("/v1/hosting/pair", json!({})).await?;
        let code = pair["code"].as_str().context("missing pairing code")?;
        ensure!(
            code.starts_with("sq-pair:"),
            "unexpected pairing code format"
        );
        let joined = joiner
            .post("/v1/hosting/connect", json!({ "code": code }))
            .await?;
        assert_eq!(joined["deviceId"], self.id);
        for (node, peer) in [(self, joiner), (joiner, self)] {
            node.wait_json(PEERS, |overview| {
                overview["peers"].as_array().is_some_and(|peers| {
                    peers.iter().any(|p| {
                        p["nodeId"] == peer.id
                            && p["name"] == peer.name
                            && p["connected"] == true
                            && p["revoked"] == false
                    })
                })
            })
            .await?;
        }
        Ok(())
    }

    /// The browser on this computer, as a `/v1/client/ws` client of its own daemon.
    fn browser_id(&self) -> String {
        format!("{}-browser", self.name)
    }

    /// Pushes a whole `SITE` bundle the way a browser client does: `edit` rewrites the daemon's
    /// current head, which is pushed with that head as its base.
    async fn push_site(&self, edit: impl FnOnce(&mut Value)) -> Result<Value> {
        let response = self
            .client
            .get(self.url(&format!("/v1/sites/{SITE}")))
            .send()
            .await?;
        let mut bundle = if response.status() == StatusCode::NOT_FOUND {
            json!({ "epoch": 0, "nodeId": "", "cookies": [], "origins": [], "opfsManifests": [] })
        } else {
            response.error_for_status()?.json::<Value>().await?
        };
        edit(&mut bundle);
        let mut ws = self.ws(&self.browser_id(), VAULT).await?;
        ws_send(
            &mut ws,
            json!({
                "tag": "SiteBundlePush", "requestId": "push", "vaultId": VAULT, "siteKey": SITE,
                "baseEpoch": bundle["epoch"], "baseNodeId": bundle["nodeId"],
                "cookies": bundle["cookies"], "origins": bundle["origins"],
                "opfsManifests": bundle["opfsManifests"],
            }),
        )
        .await?;
        let (applied, _) = ws_until(&mut ws, "SiteBundleApplied").await?;
        let _ = ws.close(None).await;
        ensure!(
            applied["siteKey"] == SITE
                && applied["applied"] == true
                && applied.get("conflictId").is_none(),
            "{} push did not fast-forward: {applied}",
            self.name
        );
        Ok(applied)
    }

    /// Replaces the site's whole cookie jar.
    async fn snapshot(&self, cookies: &[Value]) -> Result<()> {
        self.push_site(|b| b["cookies"] = json!(cookies)).await?;
        Ok(())
    }

    /// Upserts `upserts` and deletes `deletes` (by cookie name) in the site's jar.
    async fn edit_cookies(&self, upserts: &[Value], deletes: &[&str]) -> Result<()> {
        self.push_site(|b| {
            let jar = b["cookies"].as_array_mut().unwrap();
            jar.retain(|c| {
                !deletes.iter().any(|d| c["name"] == *d)
                    && !upserts.iter().any(|u| u["name"] == c["name"])
            });
            jar.extend(upserts.iter().cloned());
        })
        .await?;
        Ok(())
    }

    async fn wait_cookies(&self, expected: &[Value]) -> Result<()> {
        self.wait_json(COOKIES, |v| cookies_match(&v["cookies"], expected))
            .await?;
        Ok(())
    }

    async fn upload_origin(&self, storage: &Value) -> Result<()> {
        let mut before = 0;
        // Exercise server-side change detection even for equal-length v1 and v2 payloads.
        let applied = self
            .push_site(|b| {
                before = b["epoch"].as_u64().unwrap_or(0);
                let origins = b["origins"].as_array_mut().unwrap();
                origins.retain(|o| o["origin"] != ORIGIN);
                origins.push(storage.clone());
            })
            .await?;
        assert!(
            applied["epoch"].as_u64().unwrap() > before,
            "changed storage must author a new version: {applied}"
        );
        Ok(())
    }

    async fn wait_origin(&self, expected: &Value) -> Result<()> {
        self.wait_json(&format!("/v1/sites/{SITE}"), |v| {
            v["origins"].as_array().is_some_and(|origins| {
                origins.iter().any(|o| {
                    o["origin"] == ORIGIN
                        && o["localStorage"] == expected["localStorage"]
                        && o["indexedDb"] == expected["indexedDb"]
                })
            })
        })
        .await?;
        self.wait_json("/v1/origins", |v| {
            v["origins"].as_array().is_some_and(|origins| {
                origins
                    .iter()
                    .any(|o| o["origin"] == ORIGIN && o["indexedDbRecords"] == 1)
            })
        })
        .await?;
        Ok(())
    }

    fn put_opfs(
        &self,
        device: &str,
        offset: usize,
        total: usize,
        modified: usize,
        bytes: &[u8],
    ) -> RequestBuilder {
        self.client
            .put(self.url("/v1/opfs/chunk"))
            .query(&[
                ("vaultId", VAULT),
                ("origin", ORIGIN),
                ("path", FILE),
                ("device", device),
            ])
            .query(&[
                ("offset", offset),
                ("total", total),
                ("lastModified", modified),
            ])
            .body(bytes.to_vec())
    }

    fn get_opfs(&self, root: &str) -> RequestBuilder {
        self.client
            .get(self.url("/v1/opfs/file"))
            .query(&[("vaultId", VAULT), ("rootHash", root)])
    }

    /// Streams the file into sealed blocks, then references its root hash from the site bundle.
    async fn upload_file(&self, bytes: &[u8]) -> Result<()> {
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        gzip.write_all(bytes)?;
        let request = self
            .client
            .put(self.url("/v1/opfs/chunk"))
            .header("Content-Encoding", "gzip")
            .query(&[
                ("device", self.browser_id().as_str()),
                ("origin", ORIGIN),
                ("path", FILE),
            ])
            .query(&[("offset", 0), ("total", bytes.len())])
            .body(gzip.finish()?);
        let receipt = response_json(request).await?;
        assert_eq!(receipt["complete"], true);
        assert_eq!(receipt["path"], FILE);
        assert_eq!(receipt["size"], bytes.len());
        let root_hash = receipt["rootHash"].clone();
        ensure!(
            root_hash.is_string(),
            "complete upload has no root hash: {receipt}"
        );
        self.push_site(|b| {
            let files = b["opfsManifests"].as_array_mut().unwrap();
            files.retain(|f| !(f["origin"] == ORIGIN && f["path"] == FILE));
            files.push(json!({
                "origin": ORIGIN, "path": FILE, "lastModified": 0,
                "rootHash": root_hash, "size": bytes.len(),
            }));
        })
        .await?;
        Ok(())
    }

    async fn wait_file(&self, expected: &[u8]) -> Result<()> {
        let deadline = Instant::now() + WAIT;
        loop {
            let response = self
                .client
                .get(self.url("/v1/opfs/file"))
                .query(&[("origin", ORIGIN), ("path", FILE)])
                .send()
                .await?;
            if response.status() == StatusCode::NOT_FOUND {
                ensure!(
                    Instant::now() < deadline,
                    "{} never received {FILE}",
                    self.name
                );
            } else {
                let actual = response.error_for_status()?.bytes().await?;
                if actual == expected {
                    return Ok(());
                }
                ensure!(
                    Instant::now() < deadline,
                    "{} received incorrect {FILE}: got {} bytes ({}) expected {} ({})",
                    self.name,
                    actual.len(),
                    blake3::hash(&actual),
                    expected.len(),
                    blake3::hash(expected)
                );
            }
            sleep(Duration::from_millis(50)).await;
        }
    }

    /// Block files live under `blocks/<vault>/<blake3(plaintext page)>` and hold only the
    /// AES-256-GCM sealed page, never plaintext.
    fn block_hashes(&self) -> Result<BTreeSet<String>> {
        let mut hashes = BTreeSet::new();
        for entry in fs::read_dir(self.dir.path().join("blocks").join(VAULT))? {
            let path = entry?.path();
            let name = path
                .file_name()
                .context("block name")?
                .to_string_lossy()
                .to_string();
            let bytes = fs::read(&path)?;
            assert_eq!(bytes.len(), PAGE + SEAL_OVERHEAD, "sealed 4 KiB page");
            assert_eq!(&bytes[..4], b"SQE1");
            let body = &bytes[24..];
            assert!(
                body.windows(256).all(|w| w.iter().any(|b| *b != w[0])),
                "block {name} looks like a plaintext page"
            );
            assert!(hashes.insert(name));
        }
        Ok(hashes)
    }
}

fn page_hashes(bytes: &[u8]) -> BTreeSet<String> {
    bytes
        .chunks(PAGE)
        .map(|page| blake3::hash(page).to_hex().to_string())
        .collect()
}

fn cookie(name: &str, value: &str, http_only: bool) -> Value {
    json!({
        "name": name, "value": value, "domain": "chat.example.test", "path": "/",
        "httpOnly": http_only, "secure": true, "hostOnly": true, "sameSite": "lax"
    })
}

fn cookies_match(actual: &Value, expected: &[Value]) -> bool {
    actual.as_array().is_some_and(|items| {
        items.len() == expected.len()
            && expected.iter().all(|cookie| {
                items.iter().any(|item| {
                    cookie
                        .as_object()
                        .unwrap()
                        .iter()
                        .all(|(k, v)| item[k] == *v)
                })
            })
    })
}

fn storage(version: &str) -> Value {
    json!({
        "origin": ORIGIN,
        "localStorage": {"draft": version, "theme": "dark"},
        "indexedDb": [{"name": "chat", "version": 1, "stores": [{
            "name": "messages", "keyPath": "id", "autoIncrement": false, "indexes": [],
            "records": [{"value": {"id": 42, "text": version, "tags": ["draft"]}}]
        }]}]
    })
}

#[tokio::test]
async fn two_node_iroh_pairing_and_bidirectional_sync() -> Result<()> {
    let (mac, host) = Node::paired("host").await?;

    let theme = cookie("theme", "dark", false);
    let initial = [cookie("session", "v1", true), theme.clone()];
    mac.snapshot(&initial).await?;
    mac.upload_origin(&storage("v1")).await?;
    let tab =
        json!({"title":"Chat", "url": format!("{ORIGIN}/inbox"), "active":true, "pinned":false});
    let bookmark =
        json!({"id": "saved", "title":"Saved", "url": format!("{ORIGIN}/saved"), "folder":"Work"});
    let visit = json!({"title":"Archive", "url": format!("{ORIGIN}/archive"), "lastVisitTime":1730000000123.0});
    {
        let mut ws = mac.ws(&mac.browser_id(), VAULT).await?;
        ws_send(
            &mut ws,
            json!({ "tag": "TabsSnapshot", "vaultId": VAULT, "tabs": [tab] }),
        )
        .await?;
        ws_send(
            &mut ws,
            json!({ "tag": "BookmarksDelta", "requestId": "bm", "vaultId": VAULT, "upserts": [bookmark] }),
        )
        .await?;
        assert_eq!(ws_until(&mut ws, "Ack").await?.0["upserted"], 1);
        ws_send(
            &mut ws,
            json!({ "tag": "HistoryDelta", "requestId": "hist", "vaultId": VAULT, "upserts": [visit] }),
        )
        .await?;
        assert_eq!(ws_until(&mut ws, "Ack").await?.0["upserted"], 1);
        let _ = ws.close(None).await;
    }
    host.wait_cookies(&initial).await?;
    host.wait_origin(&storage("v1")).await?;
    for (path, key, entry) in [
        ("/v1/tabs", "tabs", tab),
        ("/v1/bookmarks", "bookmarks", bookmark),
        ("/v1/history", "history", visit),
    ] {
        let device = mac.browser_id();
        host.wait_json(path, |v| {
            v[key].as_array().is_some_and(|items| {
                items.len() == 1
                    && items[0]["device"] == device.as_str()
                    && entry
                        .as_object()
                        .unwrap()
                        .iter()
                        .all(|(k, want)| items[0][k] == *want)
            })
        })
        .await?;
    }
    // The host holds only a peer's copy of the mac's tabs. A reachable peer does not mean the
    // browser behind it is open, so the row is never live there. The mac saw its browser detach.
    let remote = host
        .wait_json("/v1/tabs", |v| v["tabs"][0]["status"] == "remote")
        .await?;
    assert_eq!(remote["tabs"][0]["live"], false);
    assert!(remote["tabs"][0]["lastSeenAt"].is_i64(), "{remote:#}");
    mac.wait_json("/v1/tabs", |v| {
        v["tabs"][0]["status"] == "offline" && v["tabs"][0]["live"] == false
    })
    .await?;

    // A live client on the mac receives the host's edits as they replicate.
    let mut watcher = mac.ws("mac-watcher", VAULT).await?;
    let updates = [
        cookie("from_host", "yes", false),
        cookie("session", "v2", true),
    ];
    host.edit_cookies(&updates, &[]).await?;
    host.upload_origin(&storage("v2")).await?;
    let [from_host, rotated] = updates;
    let expected = [theme, from_host, rotated];
    let deadline = Instant::now() + WAIT;
    loop {
        let (update, _) = ws_until(&mut watcher, "SiteBundleUpdate").await?;
        assert_eq!(update["vaultId"], VAULT);
        assert_eq!(update["siteKey"], SITE);
        if update["nodeId"] == host.id
            && cookies_match(&update["cookies"], &expected)
            && update["origins"].as_array().is_some_and(|o| {
                o.iter()
                    .any(|o| o["localStorage"] == storage("v2")["localStorage"])
            })
        {
            break;
        }
        ensure!(
            Instant::now() < deadline,
            "mac client never saw the host's edits: {update}"
        );
    }
    mac.wait_cookies(&expected).await?;
    mac.wait_origin(&storage("v2")).await
}

#[tokio::test]
async fn three_node_transitive_mesh_with_sleeping_node() -> Result<()> {
    let (mut mac, relay) = Node::paired("always-on").await?;
    let cookies = [
        cookie("session", "v1", true),
        cookie("theme", "dark", false),
    ];
    let origin = storage("laptop draft");
    let bytes: Vec<u8> = (0..(3 * PAGE + 17)).map(|i| (i % 251) as u8).collect();
    mac.snapshot(&cookies).await?;
    mac.upload_origin(&origin).await?;
    mac.upload_file(&bytes).await?;
    relay.wait_cookies(&cookies).await?;
    relay.wait_origin(&origin).await?;
    relay.wait_file(&bytes).await?;

    mac.daemon.stop()?;
    drop(mac);

    let desktop = Node::start("desktop").await?;
    relay.pair(&desktop).await?;
    desktop.wait_cookies(&cookies).await?;
    desktop.wait_origin(&origin).await?;
    desktop.wait_file(&bytes).await
}

#[tokio::test]
async fn opfs_ranges_restore_exact_bytes_and_read_only_verified_pages() -> Result<()> {
    let node = Node::start("opfs").await?;
    const CHUNK: usize = 1024 * 1024;
    let file: Vec<u8> = (0..CHUNK + PAGE + 19).map(|i| (i % 251) as u8).collect();
    let split = CHUNK - 3;
    let first = response_json(node.put_opfs("a", 0, file.len(), 1, &file[..split])).await?;
    assert_eq!(first["complete"], false);
    let done = response_json(node.put_opfs("a", split, file.len(), 1, &file[split..])).await?;
    let root = done["rootHash"].as_str().context("missing root")?;
    let get = |offset: usize, length: usize| {
        node.get_opfs(root)
            .query(&[("offset", offset), ("length", length)])
    };
    for (offset, length) in [
        (0, CHUNK),
        (CHUNK, file.len() - CHUNK),
        (PAGE - 1, 2),
        (file.len() - 1, 1),
    ] {
        let response = get(offset, length).send().await?;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            response.headers()["content-type"],
            "application/octet-stream"
        );
        assert_eq!(
            response.headers()["content-range"],
            format!("bytes {offset}-{}/{}", offset + length - 1, file.len())
        );
        assert_eq!(response.bytes().await?, &file[offset..offset + length]);
    }
    let whole = node.get_opfs(root).send().await?;
    assert_eq!(whole.status(), StatusCode::OK);
    assert!(!whole.headers().contains_key("content-range"));
    assert_eq!(whole.bytes().await?, file);

    let block = |page: usize| {
        let hash = blake3::hash(&file[page * PAGE..(page + 1) * PAGE]);
        node.dir
            .path()
            .join("blocks")
            .join(VAULT)
            .join(hash.to_hex().as_str())
    };
    fs::remove_file(block(1))?;
    fs::write(block(2), b"corrupted")?;
    let intact = get(0, PAGE).send().await?;
    assert_eq!(intact.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(intact.bytes().await?, &file[..PAGE]);
    for offset in [PAGE - 1, 2 * PAGE] {
        assert_eq!(
            get(offset, 2).send().await?.status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }
    Ok(())
}

#[tokio::test]
async fn opfs_invalid_ranges_never_fall_back_to_whole_files() -> Result<()> {
    let node = Node::start("opfs").await?;
    let done = response_json(node.put_opfs("a", 0, 4, 1, b"data")).await?;
    let root = done["rootHash"].as_str().context("missing root")?;
    for params in [
        "offset=0",
        "length=2",
        "offset=0&length=0",
        "offset=0&length=1048577",
        "offset=-1&length=1",
    ] {
        let response = node
            .client
            .get(node.url(&format!("/v1/opfs/file?rootHash={root}&{params}")))
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{params}");
    }
    for (offset, length) in [(3, 2), (4, 1), (u64::MAX, 1)] {
        let response = node
            .get_opfs(root)
            .query(&[("offset", offset), ("length", length)])
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(response.headers()["content-range"], "bytes */4");
    }
    let unknown = node
        .get_opfs(&"0".repeat(64))
        .query(&[("offset", 0), ("length", 1)])
        .send()
        .await?;
    assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
    Ok(())
}

#[tokio::test]
async fn opfs_continuations_belong_to_the_current_upload() -> Result<()> {
    let node = Node::start("opfs").await?;
    response_json(node.put_opfs("a", 0, 4, 1, b"aa")).await?;
    response_json(node.put_opfs("b", 0, 4, 1, b"bb")).await?;
    for (device, total, modified) in [("a", 4, 1), ("b", 4, 2), ("b", 5, 1)] {
        let stale = node
            .put_opfs(device, 2, total, modified, b"xx")
            .send()
            .await?;
        assert_eq!(stale.status(), StatusCode::CONFLICT);
    }
    let done = response_json(node.put_opfs("b", 2, 4, 1, b"cc")).await?;
    let root = done["rootHash"].as_str().context("missing root")?;
    assert_eq!(
        node.get_opfs(root).send().await?.bytes().await?,
        &b"bbcc"[..]
    );
    Ok(())
}

#[tokio::test]
async fn opfs_4kib_blake3_incremental_update_and_logout_tombstone() -> Result<()> {
    let (mac, host) = Node::paired("host").await?;

    let mut bytes = vec![0; 256 * 1024];
    for (index, page) in bytes.chunks_mut(PAGE).enumerate() {
        page.fill(index as u8);
    }
    mac.upload_file(&bytes).await?;
    host.wait_file(&bytes).await?;
    let bundle = host.get(&format!("/v1/sites/{SITE}")).await?;
    let root = bundle["opfsManifests"][0]["rootHash"]
        .as_str()
        .context("missing peer root")?;
    let range = host
        .get_opfs(root)
        .query(&[("offset", PAGE - 2), ("length", 4)])
        .send()
        .await?;
    assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(range.bytes().await?, &bytes[PAGE - 2..PAGE + 2]);

    let before = host.block_hashes()?;
    assert_eq!(before.len(), 64);
    assert_eq!(before, page_hashes(&bytes));

    bytes[7 * PAGE..8 * PAGE].fill(0xaa);
    bytes[42 * PAGE..43 * PAGE].fill(0xbb);
    mac.upload_file(&bytes).await?;
    host.wait_file(&bytes).await?;
    let after = host.block_hashes()?;
    assert_eq!(after.len(), before.len() + 2);
    let updated = page_hashes(&bytes);
    assert_eq!(before.intersection(&updated).count(), 62);
    assert_eq!(after, &before | &updated);

    let keep = cookie("theme", "dark", false);
    let active = [cookie("auth", "secret-1", true), keep.clone()];
    mac.snapshot(&active).await?;
    host.wait_cookies(&active).await?;
    mac.edit_cookies(&[], &["auth"]).await?;
    host.wait_cookies(&[keep]).await
}

#[tokio::test]
async fn fresh_pairing_replaces_both_peers_grants_without_changing_local_identity() -> Result<()> {
    let a = Node::start("alpha").await?;
    let b = Node::start("bravo").await?;
    a.post("/v1/vaults", json!({"vaultId":"work","name":"Work"}))
        .await?;
    let original = b.get("/v1/vaults").await?["vaults"][0]["instanceId"].clone();
    assert!(original.is_string());
    a.pair(&b).await?;
    assert_eq!(
        b.get("/v1/vaults").await?["vaults"][0]["instanceId"],
        original
    );
    for node in [&a, &b] {
        assert_eq!(
            node.get(PEERS).await?["peers"][0]["vaultIds"],
            json!(["personal", "work"])
        );
    }
    // The joiner still has both local grants when the issuer revokes the peer.
    response_json(a.client.delete(a.url(&format!("{PEERS}/{}", b.id)))).await?;
    let invite = a
        .post("/v1/hosting/pair", json!({"vaultIds":["personal"]}))
        .await?;
    let joined = b
        .post("/v1/hosting/connect", json!({"code":invite["code"]}))
        .await?;
    assert_eq!(joined["vaultIds"], json!(["personal"]));
    for node in [&a, &b] {
        let peers = node
            .wait_json(PEERS, |v| v["peers"][0]["connected"] == true)
            .await?;
        assert_eq!(peers["peers"][0]["vaultIds"], json!(["personal"]));
        assert_eq!(
            node.get("/v1/vaults").await?["vaults"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }
    let active = [cookie("after_repair", "yes", true)];
    b.snapshot(&active).await?;
    a.wait_cookies(&active).await
}

#[tokio::test]
async fn empty_pairing_scope_does_not_share_every_identity() -> Result<()> {
    let node = Node::start("issuer").await?;
    let denied = node
        .client
        .post(node.url("/v1/hosting/pair"))
        .json(&json!({"vaultIds": []}))
        .send()
        .await?;
    assert_eq!(denied.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        node.get("/v1/hosting/status").await?["pairingActive"],
        false
    );
    let invite = node.post("/v1/hosting/pair", json!({})).await?;
    assert_eq!(invite["vaultIds"], json!(["personal"]));
    Ok(())
}

#[tokio::test]
async fn connected_peers_use_only_the_grants_both_sides_still_share() -> Result<()> {
    let (a, b) = Node::paired("bravo").await?;
    let change = format!("/v1/peers/{}/vaults", b.id);
    a.post(&change, json!({"vaultId":"personal","granted":false}))
        .await?;
    for node in [&a, &b] {
        node.wait_json(PEERS, |v| {
            v["peers"][0]["connected"] == true && v["peers"][0]["vaultIds"] == json!([])
        })
        .await?;
        let status = node.get("/v1/hosting/status").await?;
        assert_eq!(status["pairedDevices"][0]["vaultIds"], json!([]));
    }
    let private = [cookie("withheld", "example", true)];
    b.snapshot(&private).await?;
    let denied = b
        .client
        .post(b.url("/v1/tools/browser_list_tabs"))
        .json(&json!({"target":a.id,"identity":"personal"}))
        .send()
        .await?;
    assert_eq!(denied.status(), StatusCode::BAD_REQUEST);
    assert_eq!(a.get(COOKIES).await?["cookies"], json!([]));

    a.post(&change, json!({"vaultId":"personal","granted":true}))
        .await?;
    a.wait_cookies(&private).await?;
    assert_eq!(
        b.get(PEERS).await?["peers"][0]["vaultIds"],
        json!(["personal"])
    );
    Ok(())
}

#[tokio::test]
async fn peer_revocation_stops_future_sync() -> Result<()> {
    let (mac, host) = Node::paired("host").await?;
    let initial = [cookie("before_revoke", "1", true)];
    mac.snapshot(&initial).await?;
    host.wait_cookies(&initial).await?;

    let revoked =
        response_json(mac.client.delete(mac.url(&format!("{PEERS}/{}", host.id)))).await?;
    assert_eq!(revoked["ok"], true);
    let new_cookie = cookie("after_revoke", "1", true);
    mac.edit_cookies(std::slice::from_ref(&new_cookie), &[])
        .await?;
    mac.wait_cookies(&[initial[0].clone(), new_cookie]).await?;

    // Cover at least one four-second reconnect attempt from the revoked peer.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let cookies = response_json(host.client.get(host.url(COOKIES))).await?;
        assert!(
            cookies_match(&cookies["cookies"], &initial),
            "unexpected cookies after revocation: {cookies}"
        );
        if Instant::now() >= deadline {
            break;
        }
        sleep(Duration::from_millis(200)).await;
    }
    let overview = response_json(mac.client.get(mac.url(PEERS))).await?;
    let peer = &overview["peers"][0];
    assert_eq!(peer["nodeId"], host.id);
    assert_eq!(peer["revoked"], true);
    assert_eq!(peer["connected"], false);
    Ok(())
}

#[tokio::test]
async fn hosting_status_names_peers_and_lists_only_online_ones_as_connected() -> Result<()> {
    let (mac, host) = Node::paired("host").await?;
    let status = mac
        .wait_json("/v1/hosting/status", |s| {
            s["connectedDevices"]
                .as_array()
                .is_some_and(|d| d.len() == 1)
        })
        .await?;
    let paired = &status["pairedDevices"][0];
    assert_eq!(paired["deviceId"], host.id);
    assert_eq!(paired["name"], "host");
    assert!(paired["address"].is_string(), "{paired}");
    assert_eq!(paired["online"], true);
    assert_eq!(paired["vaultIds"], json!([VAULT]));
    let connected = &status["connectedDevices"][0];
    assert_eq!(connected["deviceId"], host.id);
    assert_eq!(connected["name"], "host");
    assert_eq!(connected["online"], true);
    let other = host.get("/v1/hosting/status").await?;
    assert_eq!(other["pairedDevices"][0]["name"], "mac");

    // The peer goes offline: it stays paired but is no longer listed as connected.
    host.post("/v1/hosting/stop", json!({})).await?;
    let status = mac
        .wait_json("/v1/hosting/status", |s| {
            s["connectedDevices"] == json!([]) && s["remoteOnline"] == false
        })
        .await?;
    let paired = &status["pairedDevices"][0];
    assert_eq!(paired["deviceId"], host.id);
    assert_eq!(paired["name"], "host");
    assert_eq!(paired["online"], false);
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Selective-vault pairing, DEK transfer and cross-peer cooperative flush
// ---------------------------------------------------------------------------------------------

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

impl Node {
    async fn get(&self, path: &str) -> Result<Value> {
        response_json(self.client.get(self.url(path))).await
    }

    async fn ws(&self, client_id: &str, vault: &str) -> Result<Ws> {
        let url = format!(
            "{}/v1/client/ws?token={}",
            self.base.replacen("http://", "ws://", 1),
            self.token
        );
        let (mut ws, _) = timeout(WAIT, connect_async(url)).await??;
        ws_send(
            &mut ws,
            json!({
                "tag": "Hello", "protocolVersion": 1, "clientId": client_id, "clientKind": "native",
                "capabilities": ["site-bundles", "flush", "apply-bundle", "bookmarks", "history", "executor-commands"],
                "vaultBindings": [{ "contextId": "default", "vaultId": vault }],
            }),
        )
        .await?;
        ws_until(&mut ws, "Welcome").await?;
        Ok(ws)
    }
}

async fn ws_send(ws: &mut Ws, msg: Value) -> Result<()> {
    use futures_util::SinkExt;
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        msg.to_string().into(),
    ))
    .await?;
    Ok(())
}

async fn ws_until(ws: &mut Ws, tag: &str) -> Result<(Value, Vec<Value>)> {
    let mut skipped = Vec::new();
    loop {
        let frame = timeout(WAIT, ws.next())
            .await
            .with_context(|| format!("timed out waiting for {tag}; saw {skipped:?}"))?
            .context("WebSocket closed")??;
        if let tokio_tungstenite::tungstenite::Message::Text(text) = frame {
            let msg: Value = serde_json::from_str(&text)?;
            if msg["tag"] == tag {
                return Ok((msg, skipped));
            }
            skipped.push(msg);
        }
    }
}

async fn login_site() -> Result<u16> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let app = axum::Router::new()
        .route(
            "/denied",
            axum::routing::get(|| async { StatusCode::UNAUTHORIZED }),
        )
        .fallback(|| async { axum::response::Html("<title>Sign in</title><input autofocus>") });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Ok(port)
}

fn no_viewer_secret(value: &Value) {
    let text = value.to_string();
    assert!(
        !text.contains("sq_takeover_") && !text.contains("liveUrl") && !text.contains("\"token\"")
    );
}

async fn viewer_event(ws: &mut Ws, kind: &str) -> Result<Value> {
    timeout(WAIT, async {
        while let Some(msg) = ws.next().await {
            if let tokio_tungstenite::tungstenite::Message::Text(text) = msg? {
                let value: Value = serde_json::from_str(&text)?;
                ensure!(
                    value["type"] != "error",
                    "viewer error: {}",
                    value["message"]
                );
                if value["type"] == kind {
                    return Ok(value);
                }
            }
        }
        anyhow::bail!("Viewer closed before {kind}")
    })
    .await?
}

#[tokio::test]
async fn agent_login_over_iroh_authenticates_viewer_and_hands_back() -> Result<()> {
    use tokio_tungstenite::tungstenite::Message;
    let port = login_site().await?;
    let server = Node::start_with_browser("server", true).await?;
    let laptop = Node::start("laptop").await?;
    server.pair(&laptop).await?;
    let mut listener = laptop.ws("laptop-client", VAULT).await?;
    let mut local = server.ws("server-client", VAULT).await?;
    let agent = |node: &Node| {
        let request = node
            .client
            .post(node.url("/v1/agent-access/tokens"))
            .json(&json!({"name":"browser agent","vaultIds":[VAULT]}));
        response_json(request)
    };
    let server_agent = agent(&server).await?;
    let laptop_agent = agent(&laptop).await?;
    let url = format!("http://127.0.0.1:{port}/login");
    let http = Client::builder().no_proxy().timeout(WAIT).build()?;
    let login = response_json(
        http.post(server.url("/v1/tools/browser_request_login"))
            .bearer_auth(server_agent["token"].as_str().unwrap())
            .json(&json!({"url":url,"reason":"Continue","identity":VAULT})),
    )
    .await?;
    no_viewer_secret(&login);
    assert_eq!(login["status"], "waiting_for_user");
    assert_eq!(login["notifiedPeers"], json!([laptop.id]));
    let id = login["takeoverId"].as_str().context("takeover id")?;
    let (requested, _) = ws_until(&mut listener, "TakeoverRequested").await?;
    let (here, _) = ws_until(&mut local, "TakeoverRequested").await?;
    for (event, remote) in [(&requested, true), (&here, false)] {
        no_viewer_secret(event);
        assert_eq!(event["takeoverId"], id);
        assert_eq!(event["remote"], remote);
        assert_eq!(event["nodeId"], server.id);
        assert_eq!(event["reason"], "Continue");
        assert_eq!(event["url"], url);
    }
    let pending = "/v1/takeover/pending";
    let open = "/v1/takeover/open";
    let body = json!({"takeoverId":id});
    let list = laptop.get(pending).await?;
    no_viewer_secret(&list);
    assert_eq!(list["takeovers"][0]["takeoverId"], id);
    assert_eq!(server.get(pending).await?["takeovers"][0]["remote"], false);
    assert_eq!(
        laptop.get("/v1/takeover/pending?vaultId=other").await?["takeovers"],
        json!([])
    );
    for req in [
        http.get(laptop.url(pending)),
        http.post(laptop.url(open)).json(&body),
    ] {
        assert_eq!(
            req.bearer_auth(laptop_agent["token"].as_str().unwrap())
                .send()
                .await?
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let opened = laptop.post(open, body.clone()).await?;
    let path = format!("/v1/remote-takeover/{id}");
    let base = laptop.url(&path);
    let token = opened["liveUrl"]
        .as_str()
        .and_then(|u| u.strip_prefix(&format!("{base}#")))
        .context("private viewer link")?;
    assert!(token.starts_with("sq_takeover_"));
    let page = http.get(&base).send().await?.error_for_status()?;
    assert_eq!(page.headers()["referrer-policy"], "no-referrer");
    assert_eq!(page.headers()["x-frame-options"], "DENY");
    assert!(
        page.headers()["content-security-policy"]
            .to_str()?
            .contains("script-src 'nonce-")
    );
    let html = page.text().await?;
    assert!(html.contains(&path) && html.contains("(server)") && !html.contains(token));
    let socket = format!("{}/ws", base.replace("http://", "ws://"));
    let (mut bad, _) = connect_async(&socket).await?;
    ws_send(&mut bad, json!({"type":"auth","token":"wrong"})).await?;
    let closed = timeout(WAIT, bad.next())
        .await?
        .context("expected 4401")??;
    assert!(matches!(closed, Message::Close(Some(frame)) if u16::from(frame.code) == 4401));
    let (mut viewer, _) = connect_async(&socket).await?;
    ws_send(&mut viewer, json!({"type":"auth","token":token})).await?;
    let frame = viewer_event(&mut viewer, "frame").await?;
    assert!(frame["data"].as_str().is_some_and(|s| !s.is_empty()));
    let next = format!("http://127.0.0.1:{port}/success");
    ws_send(&mut viewer, json!({"type":"navigate","url":next})).await?;
    assert_eq!(viewer_event(&mut viewer, "url").await?["url"], next);
    let finish = |token: &str| {
        http.post(format!("{base}/finish"))
            .header("X-Takeover-Token", token)
    };
    assert_eq!(
        finish("wrong").send().await?.status(),
        StatusCode::UNAUTHORIZED
    );
    let tabs = || {
        http.post(server.url("/v1/tools/browser_list_tabs"))
            .bearer_auth(server_agent["token"].as_str().unwrap())
            .json(&json!({"target":"headless"}))
    };
    assert_eq!(tabs().send().await?.status(), StatusCode::LOCKED);
    let finished = response_json(finish(token)).await?;
    assert_eq!(finished["takeoverId"], id);
    assert!(response_json(tabs()).await?["tabs"].is_array());
    for ws in [&mut listener, &mut local] {
        let (ended, _) = ws_until(ws, "TakeoverEnded").await?;
        assert_eq!(ended["takeoverId"], id);
        assert_eq!(ended["reason"], "finished");
    }
    assert_eq!(laptop.get(pending).await?["takeovers"], json!([]));
    assert_eq!(server.get(pending).await?["takeovers"], json!([]));
    assert_eq!(
        server.get("/v1/dbsc/sites").await?["sites"][0]["siteKey"],
        "127.0.0.1"
    );
    assert_eq!(
        http.get(&base).send().await?.status(),
        StatusCode::NOT_FOUND
    );
    let (mut ended, _) = connect_async(&socket).await?;
    let closed = timeout(WAIT, ended.next())
        .await?
        .context("expected 4404")??;
    assert!(matches!(closed, Message::Close(Some(frame)) if u16::from(frame.code) == 4404));
    drop(local);
    drop(viewer);
    Ok(())
}

#[tokio::test]
async fn targeted_login_prints_a_local_view_and_waits_for_handback() -> Result<()> {
    let port = login_site().await?;
    let server = Node::start_with_browser("server", true).await?;
    let laptop = Node::start("laptop").await?;
    server.pair(&laptop).await?;
    let url = format!("http://127.0.0.1:{port}/login");
    let mut cli = tokio::process::Command::new(env!("CARGO_BIN_EXE_sq"))
        .args(["--data-dir"])
        .arg(laptop.dir.path())
        .args([
            "--port",
            laptop.base.rsplit(':').next().unwrap(),
            "login",
            "--target",
            "server",
            &url,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut lines = BufReader::new(cli.stdout.take().unwrap()).lines();
    let live = timeout(WAIT, lines.next_line())
        .await??
        .context("expected live sign-in link")?;
    let (page, token) = live.split_once('#').context("expected token in fragment")?;
    assert!(page.starts_with(&laptop.url("/v1/remote-takeover/")));
    assert!(cli.try_wait()?.is_none());
    let request = server.get("/v1/takeover/pending").await?;
    let id = request["takeovers"][0]["takeoverId"]
        .as_str()
        .context("missing request")?;
    assert!(page.ends_with(id));
    let done = response_json(
        laptop
            .client
            .post(format!("{page}/finish"))
            .header("X-Takeover-Token", token),
    )
    .await?;
    assert_eq!(done["takeoverId"], id);
    let output = timeout(WAIT, cli.wait_with_output()).await??;
    assert!(output.status.success());
    assert!(String::from_utf8(output.stderr)?.contains("ended."));
    Ok(())
}

#[tokio::test]
async fn protected_sites_route_to_an_awake_peer_and_hint_when_offline() -> Result<()> {
    let port = login_site().await?;
    let server = Node::start_with_browser("server", true).await?;
    let laptop = Node::start_with_browser("laptop", true).await?;
    let sites = "/v1/dbsc/sites";
    let fetch = "/v1/tools/browser_fetch";
    let strict = format!("http://strict.example:{port}/login");
    let denied = format!("http://127.0.0.1:{port}/denied");
    laptop.post(sites, json!({"site":"strict.example"})).await?;
    server.pair(&laptop).await?;
    // Advertise the second site after Hello and use it to observe propagation of both.
    laptop.post(sites, json!({"site":"127.0.0.1"})).await?;
    let deadline = Instant::now() + WAIT;
    loop {
        let result = server
            .post(fetch, json!({"url":denied}))
            .await
            .context("peer loopback fetch")?;
        if result["routedPeer"]["nodeId"] == laptop.id {
            assert_eq!(result["status"], 401);
            assert!(result.get("loginHint").is_none());
            break;
        }
        ensure!(Instant::now() < deadline, "protected site was never routed");
        sleep(Duration::from_millis(30)).await;
    }
    let peer = json!({"name":"laptop","nodeId":laptop.id});
    let tab = server
        .post("/v1/tools/browser_open_tab", json!({"url":strict}))
        .await?;
    assert_eq!(tab["routedPeer"], peer);
    let routed = server
        .post(fetch, json!({"url":strict,"target":"auto","via":"auto"}))
        .await
        .context("peer strict.example fetch")?;
    assert_eq!(routed["routedPeer"], peer);
    assert_eq!(routed["status"], 200);
    assert_eq!(routed["via"], "browser");
    for args in [
        json!({"url":denied,"via":"daemon"}),
        json!({"url":denied,"via":"browser"}),
        json!({"url":denied,"target":"headless"}),
    ] {
        let local = server.post(fetch, args).await?;
        assert_eq!(local["status"], 401);
        assert!(local.get("routedPeer").is_none());
    }
    let client = server.ws("attached", VAULT).await?;
    let local = server.post(fetch, json!({"url":denied})).await?;
    assert_eq!(local["target"], "native");
    assert!(local.get("routedPeer").is_none());
    drop(client);
    server
        .wait_json("/v1/status", |s| {
            s["clients"].as_array().is_some_and(Vec::is_empty)
        })
        .await?;
    server.post(sites, json!({"site":"strict.example"})).await?;
    let tab = server
        .post("/v1/tools/browser_open_tab", json!({"url":strict}))
        .await?;
    assert!(tab.get("routedPeer").is_none());
    let local = server.post(fetch, json!({"url":strict})).await?;
    assert_eq!(local["status"], 200);
    assert_eq!(local["via"], "browser");
    assert!(local.get("routedPeer").is_none());
    laptop.post("/v1/hosting/stop", json!({})).await?;
    server
        .wait_json(PEERS, |s| s["peers"][0]["connected"] == false)
        .await?;
    let offline = server.post(fetch, json!({"url":denied})).await?;
    assert_eq!(offline["status"], 401);
    assert_eq!(offline["via"], "daemon");
    assert_eq!(offline["loginHint"]["offlinePeers"], json!([peer]));
    assert_eq!(offline["loginHint"]["action"], "browser_request_login");
    assert_eq!(offline["loginHint"]["siteKey"], "127.0.0.1");
    let explicit = server
        .post(fetch, json!({"url":denied,"via":"daemon"}))
        .await?;
    assert!(explicit.get("loginHint").is_none());
    Ok(())
}

#[tokio::test]
async fn client_protected_sites_only_route_while_bound_and_attached() -> Result<()> {
    let port = login_site().await?;
    let (server, laptop) = Node::paired("laptop").await?;
    let mut client = laptop.ws("attached", VAULT).await?;
    let url = format!("http://127.0.0.1:{port}/denied");
    let fetch = "/v1/tools/browser_fetch";
    let open = "/v1/tools/browser_open_tab";
    ws_send(
        &mut client,
        json!({"tag":"ProtectedSites","vaultId":"other","sites":["127.0.0.1"]}),
    )
    .await?;
    assert_eq!(ws_until(&mut client, "Error").await?.0["code"], "forbidden");
    ws_send(
        &mut client,
        json!({"tag":"ProtectedSites","vaultId":VAULT,"sites":["127.0.0.1"]}),
    )
    .await?;
    ws_send(&mut client, json!({"tag":"Ping"})).await?;
    ws_until(&mut client, "Pong").await?;
    // A command on the same ordered peer stream follows the advertisement.
    laptop
        .post(fetch, json!({"target":server.id,"url":url,"via":"daemon"}))
        .await?;
    // Tab commands route to the awake peer's attached extension client.
    let call = server.post(open, json!({"url":url,"active":false}));
    let respond = async {
        let (request, _) = ws_until(&mut client, "CommandRequest").await?;
        assert_eq!(request["method"], "browser_open_tab");
        assert_eq!(request["params"]["url"], url);
        assert_eq!(request["params"]["active"], false);
        ws_send(
            &mut client,
            json!({"tag":"CommandResponse","requestId":request["requestId"],"ok":true,
            "result":{"tabId":42,"url":url}}),
        )
        .await
    };
    let (result, ()) = tokio::try_join!(call, respond)?;
    assert_eq!(result["routedPeer"]["nodeId"], laptop.id);
    assert_eq!(result["tabId"], 42);
    // Extension-only protected sites do NOT 502 browser_fetch; they return 401 with loginHint.
    let hinted = server.post(fetch, json!({"url":url})).await?;
    assert_eq!(hinted["status"], 401);
    assert!(hinted.get("routedPeer").is_none());
    assert_eq!(hinted["loginHint"]["action"], "browser_request_login");
    assert_eq!(hinted["loginHint"]["siteKey"], "127.0.0.1");
    drop(client);
    laptop
        .wait_json("/v1/status", |s| {
            s["clients"].as_array().is_some_and(Vec::is_empty)
        })
        .await?;
    laptop
        .post(fetch, json!({"target":server.id,"url":url,"via":"daemon"}))
        .await?;
    let local = server.post(fetch, json!({"url":url})).await?;
    assert_eq!(local["status"], 401);
    assert!(local.get("routedPeer").is_none());
    assert!(local.get("loginHint").is_none());
    Ok(())
}

#[tokio::test]
async fn target_spelling_cannot_switch_between_local_and_remote_browsers() -> Result<()> {
    let (mac, host) = Node::paired("Desk").await?;
    let reserved = Node::start("native").await?;
    mac.pair(&reserved).await?;
    let mut local = mac.ws("desk", VAULT).await?;
    let mut remote = host.ws("host-browser", VAULT).await?;
    let mut named_native = reserved.ws("named-native-browser", VAULT).await?;
    let request = |target: Value| {
        mac.client
            .post(mac.url("/v1/tools/browser_list_tabs"))
            .json(&json!({ "target": target }))
            .send()
    };
    for target in [
        json!("desk"),
        json!("DESK"),
        json!("Desk"),
        json!("  "),
        json!(7),
        json!(null),
        json!(false),
        json!({}),
    ] {
        let response = timeout(Duration::from_secs(3), request(target.clone())).await??;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{target}");
        if target.as_str().is_some_and(|s| !s.trim().is_empty()) {
            let error = response.text().await?;
            assert!(
                error.contains("local client") && error.contains("sq peers"),
                "{error}"
            );
        }
    }

    // Reply only on the expected browser. An incorrectly routed command
    // would time out here instead of being hidden by a successful response.
    for (target, expected, browser) in [
        ("NATIVE", "native", &mut local),
        (host.id.as_str(), "peer", &mut remote),
        (reserved.id.as_str(), "peer", &mut named_native),
    ] {
        let pending = tokio::spawn(request(json!(target)));
        let (command, _) = ws_until(browser, "CommandRequest").await?;
        ws_send(
            browser,
            json!({ "tag": "CommandResponse", "requestId": command["requestId"],
                    "ok": true, "result": { "tabs": [] } }),
        )
        .await?;
        let response = pending.await??.error_for_status()?.json::<Value>().await?;
        assert_eq!(response["target"], expected);
        if expected == "peer" {
            assert_eq!(response["deviceId"], target);
            assert_eq!(response["peerTarget"], "native");
        } else {
            assert_eq!(response["clientId"], "desk");
            assert!(response.get("peerTarget").is_none());
        }
    }
    Ok(())
}

#[tokio::test]
async fn peer_headless_fallback_rejects_stale_tab_ids_before_launch() -> Result<()> {
    let (mac, host) = Node::paired("server").await?;
    for tool in ["browser_close_tab", "browser_snapshot"] {
        let response = mac
            .client
            .post(mac.url(&format!("/v1/tools/{tool}")))
            .json(&json!({ "target": host.id, "tabId": "77" }))
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY, "{tool}");
        let error = response.text().await?;
        assert!(
            error.contains("headless browser") && error.contains("server"),
            "{error}"
        );
        assert!(!error.contains("CDP"), "{error}");
    }
    let status = host.get("/v1/status").await?;
    let browsers = status["browsers"].as_array().expect("browser statuses");
    assert!(browsers.iter().all(|b| b["running"] == false));
    Ok(())
}

#[tokio::test]
async fn disconnect_releases_pending_remote_command_and_reports_pause() -> Result<()> {
    let (mac, host) = Node::paired("server").await?;
    let mut browser = host.ws("server-browser", VAULT).await?;
    let request = || {
        mac.client
            .post(mac.url("/v1/tools/browser_list_tabs"))
            .json(&json!({ "target": host.id }))
            .send()
    };
    let pending = tokio::spawn(request());
    ws_until(&mut browser, "CommandRequest").await?;
    let status = mac.get("/v1/hosting/status").await?;
    mac.post(
        "/v1/hosting/disconnect",
        json!({ "pairingRevision": status["pairingRevision"] }),
    )
    .await?;

    let response = timeout(Duration::from_secs(3), pending)
        .await
        .context("command kept waiting after disconnect")???;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let message = response.text().await?;
    assert!(
        message.contains("server") && message.contains("before replying"),
        "{message}"
    );
    assert!(!message.contains(&host.id));

    let paused = request().await?;
    assert_eq!(paused.status(), StatusCode::SERVICE_UNAVAILABLE);
    let message = paused.text().await?;
    assert!(
        message.contains("server") && message.contains("paused"),
        "{message}"
    );
    Ok(())
}

fn work_cookie(value: &str) -> Value {
    json!({ "name": "wsid", "value": value, "domain": "app.work.test", "path": "/", "httpOnly": true, "secure": true, "hostOnly": true })
}

fn cookie_values(v: &Value) -> Vec<String> {
    v["cookies"]
        .as_array()
        .map(|c| {
            c.iter()
                .filter_map(|c| c["value"].as_str().map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn selective_vault_pairing_transfers_keys_and_flushes_across_peers() -> Result<()> {
    let mac = Node::start("mac").await?;
    let host = Node::start("host").await?;
    mac.post(
        "/v1/vaults",
        json!({ "vaultId": "work", "name": "Work", "color": "#16a34a" }),
    )
    .await?;

    // Pair sharing only the `work` vault; its DEK is transferred and adopted by the joiner.
    let pair = mac
        .post("/v1/hosting/pair", json!({ "vaultIds": ["work"] }))
        .await?;
    assert_eq!(pair["vaultIds"], json!(["work"]));
    let joined = host
        .post(
            "/v1/hosting/connect",
            json!({ "host": "iroh", "code": pair["code"] }),
        )
        .await?;
    assert_eq!(joined["deviceId"], mac.id);
    for (node, peer) in [(&mac, &host), (&host, &mac)] {
        node.wait_json("/v1/hosting/status", |s| {
            s["connectedDevices"].as_array().is_some_and(|d| {
                d.iter()
                    .any(|d| d["deviceId"] == peer.id && d["online"] == true)
            })
        })
        .await?;
    }
    let peers = mac.get("/v1/peers").await?;
    assert_eq!(peers["peers"][0]["vaultIds"], json!(["work"]));
    let key_of = |vaults: &Value, id: &str| {
        vaults["vaults"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["vaultId"] == id)
            .map(|v| v["keyId"].clone())
    };
    let (mac_vaults, host_vaults) = (mac.get("/v1/vaults").await?, host.get("/v1/vaults").await?);
    assert_eq!(
        key_of(&host_vaults, "work"),
        key_of(&mac_vaults, "work"),
        "shared vault DEK"
    );
    assert_ne!(
        key_of(&host_vaults, "personal"),
        key_of(&mac_vaults, "personal"),
        "unshared vaults keep their own DEK"
    );
    assert!(
        host_vaults["vaults"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["vaultId"] == "work" && v["color"] == "#16a34a")
    );

    // Personal-vault data never leaves the mac.
    mac.snapshot(&[cookie("private", "never-shared", true)])
        .await?;

    // A live client on the mac writes the work vault; it replicates.
    let mut mac_client = mac.ws("mac-browser", "work").await?;
    ws_send(
        &mut mac_client,
        json!({ "tag": "SiteBundlePush", "vaultId": "work", "siteKey": "work.test",
        "baseEpoch": 0, "cookies": [work_cookie("w1")] }),
    )
    .await?;
    let (applied, _) = ws_until(&mut mac_client, "SiteBundleApplied").await?;
    assert_eq!(applied["epoch"], 1);
    host.wait_json("/v1/sites/work.test?vault=work", |v| {
        cookie_values(v) == ["w1"]
    })
    .await?;

    // The host's live browser takes over the site and edits it.
    let mut host_client = host.ws("host-browser", "work").await?;
    ws_send(&mut host_client, json!({ "tag": "SiteBundlePush", "vaultId": "work", "siteKey": "work.test",
        "baseEpoch": applied["epoch"], "baseNodeId": applied["nodeId"], "cookies": [work_cookie("w2")] })).await?;
    let (host_applied, _) = ws_until(&mut host_client, "SiteBundleApplied").await?;
    assert_eq!(host_applied["applied"], true);
    mac.wait_json("/v1/sites/work.test?vault=work", |v| {
        cookie_values(v) == ["w2"]
    })
    .await?;

    // The mac's client activates the site: the mac daemon asks the host peer to flush, the host
    // daemon asks its live browser, and the flushed state arrives before the handoff completes.
    ws_send(&mut mac_client, json!({ "tag": "SiteActivate", "requestId": "handoff", "vaultId": "work", "siteKey": "work.test" })).await?;
    let (flush, _) = ws_until(&mut host_client, "FlushRequest").await?;
    assert_eq!(flush["siteKey"], "work.test");
    ws_send(&mut host_client, json!({ "tag": "SiteBundlePush", "vaultId": "work", "siteKey": "work.test",
        "baseEpoch": host_applied["epoch"], "baseNodeId": host_applied["nodeId"], "cookies": [work_cookie("w3")] })).await?;
    ws_send(&mut host_client, json!({ "tag": "FlushAck", "requestId": flush["requestId"], "vaultId": "work", "siteKey": "work.test", "flushed": true })).await?;
    let (activated, before) = ws_until(&mut mac_client, "SiteActivated").await?;
    assert_eq!(activated["flushed"], true);
    assert_eq!(activated["flushedBy"], host.id);
    let (update, _) = ws_until(&mut mac_client, "SiteBundleUpdate").await?;
    assert!(
        before
            .iter()
            .chain([&update])
            .any(|m| m["tag"] == "SiteBundleUpdate" && cookie_values(m) == ["w3"]),
        "flushed peer state must be applied before handoff: {before:?} {update}"
    );
    let head = mac.get("/v1/sites/work.test?vault=work").await?;
    assert_eq!(cookie_values(&head), ["w3"]);

    // Browser tools route to a paired device's live browser (`target: <deviceId>`).
    let (tool_client, tool_url, host_id) = (
        mac.client.clone(),
        mac.url("/v1/tools/browser_list_tabs"),
        host.id.clone(),
    );
    let call = tokio::spawn(async move {
        response_json(
            tool_client
                .post(tool_url)
                .json(&json!({ "vault": "work", "target": host_id })),
        )
        .await
    });
    let (req, _) = ws_until(&mut host_client, "CommandRequest").await?;
    assert_eq!(
        (req["vaultId"].as_str(), req["method"].as_str()),
        (Some("work"), Some("browser_list_tabs"))
    );
    ws_send(
        &mut host_client,
        json!({ "tag": "CommandResponse", "requestId": req["requestId"], "ok": true,
        "result": { "tabs": [{ "tabId": "h1", "url": "https://app.work.test/" }] } }),
    )
    .await?;
    let routed = call.await??;
    assert_eq!(
        (routed["target"].as_str(), routed["deviceId"].as_str()),
        (Some("peer"), Some(host.id.as_str()))
    );
    assert_eq!(routed["tabs"][0]["tabId"], "h1");
    assert_eq!(routed["peerTarget"], "native");
    // Friendly device name (case-insensitive, with or without `.local`) resolves to the paired device.
    for target in ["HOST", "host.local", "Host.Local"] {
        let client = mac.client.clone();
        let url = mac.url("/v1/tools/browser_list_tabs");
        let target_owned = target.to_string();
        let call = tokio::spawn(async move {
            response_json(
                client
                    .post(url)
                    .json(&json!({ "vault": "work", "target": target_owned })),
            )
            .await
        });
        let (req, _) = ws_until(&mut host_client, "CommandRequest").await?;
        ws_send(
            &mut host_client,
            json!({ "tag": "CommandResponse", "requestId": req["requestId"], "ok": true,
            "result": { "tabs": [{ "tabId": "h1", "url": "https://app.work.test/" }] } }),
        )
        .await?;
        let by_name = call.await??;
        assert_eq!(by_name["deviceId"].as_str(), Some(host.id.as_str()));
        assert_eq!(by_name["tabs"][0]["tabId"], "h1");
    }
    for target in [host.id.as_str(), "host"] {
        let unshared = mac
            .client
            .post(mac.url("/v1/tools/browser_list_tabs"))
            .json(&json!({ "vault": "personal", "target": target }))
            .send()
            .await?;
        assert_eq!(
            unshared.status(),
            StatusCode::BAD_REQUEST,
            "devices only receive commands for shared vaults (target={target})"
        );
    }

    // Selective sync: nothing from the mac's personal vault reached the host.
    let host_personal = host.get("/v1/cookies?vault=personal&values=true").await?;
    assert_eq!(
        host_personal["cookies"],
        json!([]),
        "unshared vault leaked: {host_personal}"
    );
    assert_eq!(
        host.get("/v1/sites?vault=personal").await?["sites"],
        json!([])
    );

    // Revoking the share stops replication of that vault without unpairing.
    mac.post(
        &format!("/v1/peers/{}/vaults", host.id),
        json!({ "vaultId": "work", "granted": false }),
    )
    .await?;
    ws_send(&mut mac_client, json!({ "tag": "SiteBundlePush", "vaultId": "work", "siteKey": "work.test",
        "baseEpoch": head["epoch"], "baseNodeId": head["nodeId"], "cookies": [work_cookie("w4-private")] })).await?;
    ws_until(&mut mac_client, "SiteBundleApplied").await?;
    sleep(Duration::from_secs(2)).await;
    let host_work = host.get("/v1/sites/work.test?vault=work").await?;
    assert_eq!(
        cookie_values(&host_work),
        ["w3"],
        "revoked vault share must stop syncing"
    );
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Progress and foreground priority: the client-facing contract
// ---------------------------------------------------------------------------------------------

/// The one-word states iOS decodes (`SyncState` in `browser/ios/App/Models.swift`).
const SYNC_STATES: [&str; 6] = [
    "connected",
    "transferring",
    "applying",
    "synced",
    "blocked",
    "offline",
];

/// Labels the extension publishes (`PROGRESS_LABELS` in `extension/background.js`). Anything
/// else is dropped or shown as a generic "Blocked".
const EXTENSION_LABELS: [&str; 49] = [
    "Announced",
    "Complete",
    "Applied",
    "Connected",
    "Transferring",
    "Applying",
    "Synced",
    "Blocked",
    "Offline",
    "Idle",
    "Waiting",
    "Requesting",
    "Downloading",
    "Uploading",
    "Verifying",
    "Receiving",
    "Sending",
    "Resolving",
    "Reconciling",
    "Fetching blocks",
    "Requesting blocks",
    "Receiving blocks",
    "Sending blocks",
    "Verifying blocks",
    "Applying changes",
    "Applying bundle",
    "Waiting for peer",
    "Waiting for blocks",
    "Waiting for manifest",
    "Waiting for storage",
    "Waiting for connection",
    "Peer offline",
    "No peers",
    "No sources",
    "Missing blocks",
    "Missing manifest",
    "Storage full",
    "Disk full",
    "Quota exceeded",
    "Storage error",
    "Permission denied",
    "Backoff",
    "Retrying",
    "Timeout",
    "Paused",
    "Conflict",
    "Network",
    "Unavailable",
    "Missing",
];

/// Checks one progress row against both clients' decoders.
fn check_progress_row(row: &Value, id_key: &str) -> Result<()> {
    ensure!(row[id_key].is_string(), "{row}: {id_key} missing");
    let state = row["state"].as_str().context("state")?;
    ensure!(SYNC_STATES.contains(&state), "{row}: unknown state {state}");
    for key in [
        "bytesVerified",
        "bytesNeeded",
        "blocksVerified",
        "blocksNeeded",
    ] {
        ensure!(row[key].is_u64(), "{row}: {key} is not a count");
    }
    for key in ["currentAction", "blockingReason"] {
        if let Some(label) = row.get(key) {
            let label = label.as_str().context("label")?;
            ensure!(EXTENSION_LABELS.contains(&label), "{row}: {key} {label}");
        }
    }
    if let Some(at) = row.get("confirmedAt") {
        ensure!(at.is_number(), "{row}: confirmedAt");
    }
    if let Some(rev) = row.get("lastConfirmedRevision") {
        ensure!(
            rev.is_number() || rev.is_string(),
            "{row}: lastConfirmedRevision"
        );
    }
    Ok(())
}

/// The body of `/v1/sync/progress`, the embedded `syncProgress` objects and the
/// `SyncProgress` event share one shape. `sites` decides whether per-site rows may appear.
fn check_progress(snapshot: &Value, sites: bool) -> Result<()> {
    ensure!(
        snapshot["generatedAt"].is_number(),
        "{snapshot}: generatedAt"
    );
    for space in snapshot["spaces"].as_array().context("spaces")? {
        check_progress_row(space, "vaultId")?;
        let rows = space["sites"].as_array().context("sites")?;
        ensure!(
            sites || rows.is_empty(),
            "{space}: site names on a summary surface"
        );
        for site in rows {
            check_progress_row(site, "siteKey")?;
        }
    }
    for peer in snapshot["peers"].as_array().context("peers")? {
        check_progress_row(peer, "deviceId")?;
        ensure!(peer["name"].is_string());
        for space in peer["spaces"].as_array().context("peer spaces")? {
            check_progress_row(space, "vaultId")?;
            ensure!(
                space["sites"].as_array().is_none_or(Vec::is_empty),
                "{space}: a peer row names sites"
            );
        }
    }
    Ok(())
}

async fn ws_hello(node: &Node, hello: Value) -> Result<Ws> {
    let url = format!(
        "{}/v1/client/ws?token={}",
        node.base.replacen("http://", "ws://", 1),
        node.token
    );
    let (mut ws, _) = timeout(WAIT, connect_async(url)).await??;
    ws_send(&mut ws, hello).await?;
    let (welcome, _) = ws_until(&mut ws, "Welcome").await?;
    ensure!(welcome["tag"] == "Welcome");
    Ok(ws)
}

#[tokio::test]
async fn sync_progress_and_foreground_endpoints_match_both_clients() -> Result<()> {
    let (mac, phone) = Node::paired("Phone").await?;
    mac.wait_json(PEERS, |v| {
        v["peers"]
            .as_array()
            .is_some_and(|p| p.iter().any(|p| p["connected"] == true))
    })
    .await?;

    let progress = mac.get("/v1/sync/progress").await?;
    check_progress(&progress, true)?;
    let space = progress["spaces"]
        .as_array()
        .and_then(|s| s.iter().find(|s| s["vaultId"] == VAULT))
        .context("personal space")?;
    ensure!(space["state"] != "offline", "{space}");
    let peer = progress["peers"]
        .as_array()
        .and_then(|p| p.iter().find(|p| p["deviceId"] == phone.id.as_str()))
        .context("phone row")?;
    ensure!(
        peer["name"] == "Phone" && peer["state"] != "offline",
        "{peer}"
    );

    // Embedded summaries carry the same rows, never per-site ones.
    check_progress(&mac.get("/v1/status").await?["syncProgress"], false)?;
    check_progress(&mac.get("/v1/hosting/status").await?["syncProgress"], false)?;
    let peers = mac.get(PEERS).await?;
    let sync = &peers["peers"][0]["sync"];
    ensure!(sync["sessionId"].is_u64(), "{peers}");
    ensure!(
        sync["caps"]
            .as_array()
            .is_some_and(|c| c.contains(&json!("blocks2"))),
        "{sync}"
    );

    // Foreground leases: the exact shape iOS sends and reads.
    let lease = mac
        .post(
            "/v1/sync/foreground",
            json!({ "vaultId": VAULT, "siteKey": SITE, "leaseMs": 15_000, "generation": 3 }),
        )
        .await?;
    ensure!(
        lease["ok"] == true
            && lease["generation"] == 3
            && lease["vaultId"] == VAULT
            && lease["siteKey"] == SITE
            && lease["expiresAt"].is_number(),
        "{lease}"
    );
    let stale = mac
        .post(
            "/v1/sync/foreground",
            json!({ "vaultId": VAULT, "siteKey": "other.test", "leaseMs": 15_000, "generation": 2 }),
        )
        .await?;
    ensure!(stale["ok"] == false && stale["generation"] == 3 && stale["siteKey"] == SITE);
    let cleared = response_json(
        mac.client
            .delete(mac.url("/v1/sync/foreground"))
            .query(&[("vaultId", VAULT), ("generation", "4")]),
    )
    .await?;
    ensure!(
        cleared["ok"] == true && cleared["siteKey"].is_null() && cleared["expiresAt"].is_null(),
        "{cleared}"
    );
    let unknown = mac
        .client
        .post(mac.url("/v1/sync/foreground"))
        .json(&json!({ "vaultId": "nope", "siteKey": SITE, "leaseMs": 1000, "generation": 1 }))
        .send()
        .await?;
    ensure!(unknown.status() == StatusCode::NOT_FOUND);

    // Live events: an extension that negotiated `sync-progress`, and iOS, which always gets
    // them and reads the frame itself as the snapshot.
    let mut extension = ws_hello(
        &mac,
        json!({
            "tag": "Hello", "protocolVersion": 1, "clientId": "mac-extension", "clientKind": "extension",
            "capabilities": ["site-bundles", "flush", "apply-bundle", "bookmarks", "history", "sync-progress"],
            "vaultBindings": [{ "contextId": "default", "vaultId": VAULT }],
        }),
    )
    .await?;
    let mut ios = ws_hello(
        &mac,
        json!({
            "tag": "Hello", "protocolVersion": 1, "clientId": "ios-fixture", "clientKind": "ios",
            "capabilities": ["site-bundles", "flush", "apply-bundle", "bookmarks", "history"],
            "vaultBindings": [{ "contextId": "default", "vaultId": VAULT }],
            "foregroundSite": { "vaultId": VAULT, "siteKey": SITE },
        }),
    )
    .await?;
    phone.snapshot(&[cookie("sid", "progress", true)]).await?;
    for ws in [&mut extension, &mut ios] {
        let (event, _) = ws_until(ws, "SyncProgress").await?;
        check_progress(&event, true)?;
        check_progress(&event["syncProgress"], true)?;
        ensure!(
            event["syncProgress"]["spaces"] == event["spaces"],
            "{event}"
        );
        ensure!(
            event["spaces"]
                .as_array()
                .is_some_and(|s| s.iter().all(|s| s["vaultId"] == VAULT)),
            "{event}"
        );
    }
    Ok(())
}

/// In-process nodes over real loopback iroh: the four architecture-probe regressions, the
/// wire interop and rollback matrix, and the SLO gates. A [`LoopbackShaper`] sits between
/// two nodes where a gate needs a controlled link.
mod wire_v2 {
    use std::{
        future::Future,
        net::SocketAddr,
        path::Path,
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicU64, Ordering},
        },
        time::Duration,
    };

    use anyhow::{Context, Result, ensure};
    use rand::RngCore;
    use serde_json::{Value, json};
    use squishy::{
        blocks::{BLOCK_SIZE, FileManifest, compute_root_hash},
        bundles::{ClientBundle, OpfsRef, OriginState, Stamp},
        local_sites::LocalSites,
        p2p::{P2pNode, P2pOptions, WireMode, load_or_create_node_identity},
        sync::{OP_SITE_BUNDLE, PairingPeer, Source, SyncOp, SyncStore},
        transfer::{DRR_QUANTUM, LinkCaps, SyncCounters, SyncState},
    };
    use tokio::{
        net::UdpSocket,
        sync::mpsc,
        task::JoinHandle,
        time::{Instant, sleep, sleep_until},
    };

    const VAULT: &str = "personal";
    const SITE: &str = "example.com";

    // -----------------------------------------------------------------------------------------
    // LoopbackShaper
    // -----------------------------------------------------------------------------------------

    /// One direction of a shaped link: a drop-tail queue drained at `rate_bps`, then a fixed
    /// one-way delay.
    #[derive(Clone, Copy, Debug)]
    struct Shape {
        /// Bits per second. 0 means unlimited.
        rate_bps: u64,
        one_way: Duration,
        queue_bytes: usize,
    }

    impl Shape {
        fn unlimited() -> Self {
            Self {
                rate_bps: 0,
                one_way: Duration::ZERO,
                queue_bytes: usize::MAX,
            }
        }

        fn link(mbit: f64, rtt_ms: u64) -> Self {
            let rate_bps = (mbit * 1_000_000.0) as u64;
            Self {
                rate_bps,
                one_way: Duration::from_millis(rtt_ms / 2),
                // About one bandwidth-delay product of buffering.
                queue_bytes: ((rate_bps / 8) as usize * rtt_ms as usize / 1000).max(32 * 1024),
            }
        }
    }

    struct Direction {
        shape: Shape,
        free_at: std::sync::Mutex<Instant>,
        bytes: AtomicU64,
        dropped: AtomicU64,
    }

    impl Direction {
        /// When a datagram of `len` bytes entering now leaves the far end, or `None` when the
        /// queue is full.
        fn schedule(&self, len: usize) -> Option<Instant> {
            let now = Instant::now();
            let mut free = self.free_at.lock().unwrap();
            let start = (*free).max(now);
            if self.shape.rate_bps > 0 {
                let backlog = (start - now).as_secs_f64() * self.shape.rate_bps as f64 / 8.0;
                if backlog + len as f64 > self.shape.queue_bytes as f64 {
                    self.dropped.fetch_add(1, Ordering::Relaxed);
                    return None;
                }
                let tx = Duration::from_secs_f64(len as f64 * 8.0 / self.shape.rate_bps as f64);
                *free = start + tx;
            } else {
                *free = start;
            }
            Some(*free + self.shape.one_way)
        }
    }

    /// A transparent UDP proxy between an IPv6-only node and an IPv4-only node. Each node
    /// advertises the shaper socket of the other family, so the only path between them runs
    /// through the shaper: QUIC address discovery cannot find a direct route across families.
    /// Counts exact wire bytes per direction and can drop everything at once.
    struct LoopbackShaper {
        v4: Arc<UdpSocket>,
        v6: Arc<UdpSocket>,
        v6_node: Arc<std::sync::Mutex<Option<SocketAddr>>>,
        v4_node: Arc<std::sync::Mutex<Option<SocketAddr>>>,
        blackhole: Arc<AtomicBool>,
        to_v4: Arc<Direction>,
        to_v6: Arc<Direction>,
        tasks: Vec<JoinHandle<()>>,
    }

    impl LoopbackShaper {
        async fn new(shape: Shape) -> Result<Self> {
            let v4 = Arc::new(UdpSocket::bind("127.0.0.1:0").await?);
            let v6 = Arc::new(UdpSocket::bind("[::1]:0").await?);
            let direction = || {
                Arc::new(Direction {
                    shape,
                    free_at: std::sync::Mutex::new(Instant::now()),
                    bytes: AtomicU64::new(0),
                    dropped: AtomicU64::new(0),
                })
            };
            let mut shaper = Self {
                v4,
                v6,
                v6_node: Arc::default(),
                v4_node: Arc::default(),
                blackhole: Arc::default(),
                to_v4: direction(),
                to_v6: direction(),
                tasks: vec![],
            };
            // v6 node -> v6 socket -> v4 socket -> v4 node, and back.
            let (a, b) = (shaper.v6.clone(), shaper.v4.clone());
            let forward = shaper.relay(a, b, shaper.v4_node.clone(), shaper.to_v4.clone());
            let (a, b) = (shaper.v4.clone(), shaper.v6.clone());
            let back = shaper.relay(a, b, shaper.v6_node.clone(), shaper.to_v6.clone());
            shaper.tasks.extend(forward);
            shaper.tasks.extend(back);
            Ok(shaper)
        }

        fn relay(
            &self,
            from: Arc<UdpSocket>,
            to: Arc<UdpSocket>,
            target: Arc<std::sync::Mutex<Option<SocketAddr>>>,
            direction: Arc<Direction>,
        ) -> [JoinHandle<()>; 2] {
            let (tx, mut rx) = mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
            let blackhole = self.blackhole.clone();
            let ingress = {
                let blackhole = blackhole.clone();
                let direction = direction.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65_536];
                    while let Ok((len, _)) = from.recv_from(&mut buf).await {
                        if blackhole.load(Ordering::SeqCst) {
                            continue;
                        }
                        if let Some(at) = direction.schedule(len) {
                            let _ = tx.send((at, buf[..len].to_vec()));
                        }
                    }
                })
            };
            let egress = tokio::spawn(async move {
                while let Some((at, datagram)) = rx.recv().await {
                    sleep_until(at).await;
                    if blackhole.load(Ordering::SeqCst) {
                        continue;
                    }
                    let Some(dst) = *target.lock().unwrap() else {
                        continue;
                    };
                    if to.send_to(&datagram, dst).await.is_ok() {
                        direction
                            .bytes
                            .fetch_add(datagram.len() as u64, Ordering::Relaxed);
                    }
                }
            });
            [ingress, egress]
        }

        /// The address the IPv6 node advertises (the IPv4 node dials it).
        fn v4_addr(&self) -> SocketAddr {
            self.v4.local_addr().unwrap()
        }

        /// The address the IPv4 node advertises (the IPv6 node dials it).
        fn v6_addr(&self) -> SocketAddr {
            self.v6.local_addr().unwrap()
        }

        fn set_nodes(&self, v6_node: &P2pNode, v4_node: &P2pNode) {
            self.set_v6_node(v6_node);
            self.set_v4_node(v4_node);
        }

        fn set_v6_node(&self, node: &P2pNode) {
            *self.v6_node.lock().unwrap() = node.local_addrs().into_iter().find(|a| a.is_ipv6());
        }

        fn set_v4_node(&self, node: &P2pNode) {
            *self.v4_node.lock().unwrap() = node.local_addrs().into_iter().find(|a| a.is_ipv4());
        }

        fn blackhole(&self, on: bool) {
            self.blackhole.store(on, Ordering::SeqCst);
        }

        /// Wire bytes delivered in both directions.
        fn bytes(&self) -> u64 {
            self.to_v4.bytes.load(Ordering::Relaxed) + self.to_v6.bytes.load(Ordering::Relaxed)
        }

        fn dropped(&self) -> u64 {
            self.to_v4.dropped.load(Ordering::Relaxed) + self.to_v6.dropped.load(Ordering::Relaxed)
        }
    }

    impl Drop for LoopbackShaper {
        fn drop(&mut self) {
            for task in &self.tasks {
                task.abort();
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Fixtures
    // -----------------------------------------------------------------------------------------

    fn loopback(mode: WireMode) -> P2pOptions {
        P2pOptions {
            loopback: true,
            wire_mode: mode,
            ..P2pOptions::default()
        }
    }

    async fn node_with(dir: &Path, name: &str, opts: P2pOptions) -> Result<P2pNode> {
        let (key, id) = load_or_create_node_identity(dir)?;
        P2pNode::bind_with(key, SyncStore::open(dir, id)?, name.into(), false, opts).await
    }

    async fn node(dir: &Path, name: &str, mode: WireMode) -> Result<P2pNode> {
        node_with(dir, name, loopback(mode)).await
    }

    /// The IPv6 side of a shaped pair.
    async fn v6_node(dir: &Path, name: &str, shaper: &LoopbackShaper) -> Result<P2pNode> {
        let opts = P2pOptions {
            bind_addr: Some("[::1]:0".parse()?),
            advertise_addr: Some(shaper.v4_addr()),
            ..loopback(WireMode::V2)
        };
        node_with(dir, name, opts).await
    }

    /// The IPv4 side of a shaped pair.
    async fn v4_node(dir: &Path, name: &str, shaper: &LoopbackShaper) -> Result<P2pNode> {
        let opts = P2pOptions {
            bind_addr: Some("127.0.0.1:0".parse()?),
            advertise_addr: Some(shaper.v6_addr()),
            ..loopback(WireMode::V2)
        };
        node_with(dir, name, opts).await
    }

    async fn wait_for<F, Fut>(limit: Duration, what: &str, mut check: F) -> Result<()>
    where
        F: FnMut() -> Fut,
        Fut: Future<Output = Result<bool>>,
    {
        let deadline = Instant::now() + limit;
        loop {
            if check().await? {
                return Ok(());
            }
            ensure!(Instant::now() < deadline, "timed out waiting for {what}");
            sleep(Duration::from_millis(10)).await;
        }
    }

    async fn connected(a: &P2pNode, b: &P2pNode) -> bool {
        a.is_connected(&b.node_id()).await && b.is_connected(&a.node_id()).await
    }

    async fn pair(inviter: &P2pNode, joiner: &P2pNode) -> Result<()> {
        let (ticket, _, _) = inviter.create_pair_ticket(None).await?;
        joiner.join_pair_ticket(&ticket).await?;
        wait_for(Duration::from_secs(30), "the paired session", || async {
            Ok(connected(inviter, joiner).await)
        })
        .await
    }

    fn origin_of(site: &str) -> String {
        format!("https://app.{site}")
    }

    fn random_pages(pages: usize) -> Vec<u8> {
        let mut data = vec![0u8; pages * BLOCK_SIZE];
        rand::rng().fill_bytes(&mut data);
        data
    }

    fn page_hashes(data: &[u8]) -> Vec<String> {
        data.chunks(BLOCK_SIZE)
            .map(|p| blake3::hash(p).to_hex().to_string())
            .collect()
    }

    async fn upload(store: &SyncStore, site: &str, path: &str, data: &[u8]) -> Result<OpfsRef> {
        let total = data.len() as u64;
        let mut offset = 0u64;
        let mut root = None;
        for chunk in data.chunks(1 << 20) {
            let receipt = store
                .write_opfs_chunk(
                    VAULT.into(),
                    "lab".into(),
                    origin_of(site),
                    path.into(),
                    offset,
                    total,
                    1,
                    chunk.to_vec(),
                )
                .await?;
            offset += chunk.len() as u64;
            root = receipt.root_hash;
        }
        Ok(OpfsRef {
            origin: origin_of(site),
            path: path.into(),
            size: total,
            last_modified: 1,
            root_hash: root.context("upload did not complete")?,
        })
    }

    async fn publish(
        store: &SyncStore,
        site: &str,
        base: Stamp,
        files: Vec<OpfsRef>,
        label: Value,
    ) -> Result<Stamp> {
        let bundle = ClientBundle {
            origins: vec![OriginState {
                origin: origin_of(site),
                local_storage: json!({ "rev": label }),
                opfs: json!([]),
                opfs_file_count: (!files.is_empty()).then_some(files.len()),
                ..Default::default()
            }],
            opfs_manifests: files,
            ..Default::default()
        };
        let out = store
            .push_client_bundle(
                VAULT.into(),
                site.into(),
                base,
                bundle,
                "lab".into(),
                Source::Local,
            )
            .await?;
        ensure!(out.applied, "the local edit of {site} was not applied");
        Ok(Stamp {
            epoch: out.epoch,
            node_id: out.node_id,
        })
    }

    async fn head(store: &SyncStore, site: &str) -> Result<Option<Stamp>> {
        Ok(store
            .site_heads(VAULT.into())
            .await?
            .into_iter()
            .find(|h| h.site_key == site)
            .map(|h| Stamp {
                epoch: h.epoch,
                node_id: h.node_id,
            }))
    }

    async fn wait_head(store: &SyncStore, site: &str, want: &Stamp, limit: Duration) -> Result<()> {
        wait_for(
            limit,
            &format!("{site} at epoch {}", want.epoch),
            || async { Ok(head(store, site).await?.as_ref() == Some(want)) },
        )
        .await
    }

    fn has_all(store: &SyncStore, hashes: &[String]) -> bool {
        hashes.iter().all(|h| store.blocks().has_block(VAULT, h))
    }

    /// Publishes a random `pages`-page file on `from` and waits until `to` applied it with
    /// every page.
    async fn sync_file(
        from: &P2pNode,
        to: &P2pNode,
        site: &str,
        base: Stamp,
        pages: usize,
    ) -> Result<(Stamp, Vec<String>)> {
        let data = random_pages(pages);
        let file = upload(from.store(), site, "file.bin", &data).await?;
        let stamp = publish(from.store(), site, base, vec![file], json!(pages)).await?;
        wait_head(to.store(), site, &stamp, Duration::from_secs(40)).await?;
        let hashes = page_hashes(&data);
        ensure!(
            has_all(to.store(), &hashes),
            "{site}: pages missing after apply"
        );
        Ok((stamp, hashes))
    }

    /// Lets `peer` push ops straight into `store`, standing in for a device whose delivery
    /// order the test controls.
    async fn authorize(store: &SyncStore, peer: &str) -> Result<()> {
        let (_, secret) = store.create_pair_ticket(vec![VAULT.into()], 60_000).await?;
        store
            .accept_pairing(
                PairingPeer {
                    node_id: peer.into(),
                    name: peer.into(),
                    addr_json: String::new(),
                    role: "headless".into(),
                },
                secret,
            )
            .await?
            .context("feeder pairing")?;
        Ok(())
    }

    async fn author(store: &SyncStore, base: Stamp, label: &str) -> Result<SyncOp> {
        let data = ClientBundle {
            origins: vec![OriginState {
                origin: origin_of(SITE),
                local_storage: json!({ "drawing": label }),
                ..Default::default()
            }],
            ..Default::default()
        };
        let out = store
            .push_client_bundle(
                VAULT.into(),
                SITE.into(),
                base,
                data,
                "lab".into(),
                Source::Local,
            )
            .await?;
        ensure!(out.applied);
        store
            .ops_since(vec![VAULT.into()], Default::default(), 100)
            .await?
            .into_iter()
            .find(|op| op.origin_node == store.node_id() && op.kind == OP_SITE_BUNDLE)
            .context("authored op")
    }

    async fn conflicts(store: &SyncStore) -> Result<Vec<(String, u64)>> {
        let mut out: Vec<(String, u64)> = store
            .list_conflicts(Some(VAULT.into()), false)
            .await?
            .into_iter()
            .map(|c| (c.node_id, c.epoch))
            .collect();
        out.sort();
        Ok(out)
    }

    fn block_path(dir: &Path, hash: &str) -> std::path::PathBuf {
        dir.join("blocks").join(VAULT).join(hash)
    }

    fn p95(samples: &mut [Duration]) -> Duration {
        samples.sort();
        let at = ((samples.len() as f64 * 0.95).ceil() as usize).max(1) - 1;
        samples[at]
    }

    // -----------------------------------------------------------------------------------------
    // Probe regressions
    // -----------------------------------------------------------------------------------------

    /// Probe 1: a page the sender lacks gets an explicit `Missing`, is retried on the same
    /// connection once the sender has it again, and the drawing reaches its next revision.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn missing_sender_page_recovers_on_same_connection() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source_dir = dir.path().join("source");
        let a = node(&source_dir, "source", WireMode::V2).await?;
        let pages = [vec![14u8; BLOCK_SIZE], vec![15u8; BLOCK_SIZE]];
        let hashes = pages
            .each_ref()
            .map(|p| blake3::hash(p).to_hex().to_string());
        let file = upload(a.store(), SITE, "drawing", &pages.concat()).await?;
        let first = publish(a.store(), SITE, Stamp::root(), vec![file.clone()], json!(1)).await?;
        let src = block_path(&source_dir, &hashes[0]);
        let hidden = dir.path().join("offline");
        std::fs::rename(&src, &hidden)?;

        let b = node(&dir.path().join("destination"), "destination", WireMode::V2).await?;
        pair(&a, &b).await?;
        wait_for(
            Duration::from_secs(10),
            "page 1 and the explicit miss",
            || async {
                Ok(b.store().blocks().has_block(VAULT, &hashes[1])
                    && b.transfer_counters(VAULT).pages_failed_missing >= 1)
            },
        )
        .await?;
        let link = a.session_id(&b.node_id()).await.context("session")?;
        ensure!(
            head(b.store(), SITE).await?.is_none(),
            "applied without page 0"
        );

        std::fs::rename(&hidden, &src)?;
        let next = publish(a.store(), SITE, first, vec![file], json!(2)).await?;
        publish(
            a.store(),
            "example.org",
            Stamp::root(),
            vec![],
            json!("note"),
        )
        .await?;
        wait_head(b.store(), SITE, &next, Duration::from_secs(30)).await?;
        ensure!(
            b.store().blocks().has_block(VAULT, &hashes[0]),
            "page 0 never arrived"
        );
        ensure!(
            head(b.store(), "example.org").await?.is_some(),
            "note missing"
        );
        let same_link = a.session_id(&b.node_id()).await == Some(link);
        println!(
            "FIXED loopback: same_link={same_link}, page0_present=true, head_epoch={}",
            next.epoch
        );
        ensure!(same_link, "recovery needed a reconnect");
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    /// How `sender` sees `receiver` in `vault`: its state, the ops it still has to apply, and
    /// the seq of `origin` it confirmed applying.
    async fn sender_view(
        sender: &P2pNode,
        receiver: &P2pNode,
        origin: &str,
    ) -> Result<(SyncState, u64, i64)> {
        let snapshot = sender.sync_progress(&|_| true, false).await;
        let state = snapshot
            .peers
            .iter()
            .find(|p| p.device_id == receiver.node_id())
            .and_then(|p| p.spaces.iter().find(|s| s.vault_id == VAULT))
            .map(|s| s.state)
            .context("receiver row")?;
        let peers = sender.peers().await?;
        let space = peers
            .iter()
            .find(|p| p.node_id == receiver.node_id())
            .and_then(|p| p.sync.as_ref())
            .and_then(|s| s.spaces.iter().find(|s| s.vault_id == VAULT))
            .context("receiver progress")?;
        let confirmed = space.confirmed.get(origin).copied().unwrap_or(0);
        Ok((state, space.ops_behind, confirmed))
    }

    /// C1: a receiver that durably holds an op but is still fetching its pages is not synced.
    /// Its receipt stops the sender replaying the op, but the sender only reports `Synced` once
    /// the receiver applied it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn sender_is_not_synced_while_the_receiver_still_fetches_pages() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source_dir = dir.path().join("source");
        let a = node(&source_dir, "source", WireMode::V2).await?;
        let pages = [vec![21u8; BLOCK_SIZE], vec![22u8; BLOCK_SIZE]];
        let hashes = pages
            .each_ref()
            .map(|p| blake3::hash(p).to_hex().to_string());
        let file = upload(a.store(), SITE, "drawing", &pages.concat()).await?;
        let first = publish(a.store(), SITE, Stamp::root(), vec![file], json!(1)).await?;
        let src = block_path(&source_dir, &hashes[0]);
        let hidden = dir.path().join("offline");
        std::fs::rename(&src, &hidden)?;

        let b = node(&dir.path().join("destination"), "destination", WireMode::V2).await?;
        pair(&a, &b).await?;
        let origin = a.store().node_id().to_string();
        wait_for(Duration::from_secs(10), "the pending transfer", || async {
            Ok(b.store().blocks().has_block(VAULT, &hashes[1])
                && b.transfer_counters(VAULT).pages_failed_missing >= 1
                && !b.store().list_active_transfer_jobs(None).await?.is_empty())
        })
        .await?;
        let job = b.store().list_active_transfer_jobs(None).await?.remove(0);
        ensure!(job.origin_node == origin);
        let pending = job.origin_seq;
        // The receipt covers the op (no replay), the applied cursor does not.
        let vaults = vec![VAULT.to_string()];
        ensure!(b.store().my_cursors(vaults.clone()).await?[VAULT][&origin] >= pending);
        ensure!(
            b.store().applied_cursors(vaults.clone()).await?[VAULT]
                .get(&origin)
                .copied()
                .unwrap_or(0)
                < pending
        );
        // Long past an ack interval, and for a while: never synced while page 0 is missing.
        sleep(Duration::from_millis(800)).await;
        for _ in 0..20 {
            let (state, behind, confirmed) = sender_view(&a, &b, &origin).await?;
            ensure!(
                state != SyncState::Synced,
                "the sender reported Synced while the receiver still fetches pages"
            );
            ensure!(behind > 0, "the pending op counted as applied");
            ensure!(confirmed < pending, "confirmed {confirmed} reached the pending seq");
            sleep(Duration::from_millis(50)).await;
        }

        std::fs::rename(&hidden, &src)?;
        wait_head(b.store(), SITE, &first, Duration::from_secs(30)).await?;
        wait_for(Duration::from_secs(10), "the sender to see Synced", || async {
            let (state, behind, confirmed) = sender_view(&a, &b, &origin).await?;
            Ok(state == SyncState::Synced && behind == 0 && confirmed >= pending)
        })
        .await?;
        ensure!(b.store().list_active_transfer_jobs(None).await?.is_empty());
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    /// C2: a target with a page no peer can serve hands over to its newer descendant, which
    /// needs other (available) pages, instead of stranding it as `newest` for ever.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn unservable_target_promotes_its_servable_descendant() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source_dir = dir.path().join("source");
        let a = node(&source_dir, "source", WireMode::V2).await?;
        let old = [vec![31u8; BLOCK_SIZE], vec![32u8; BLOCK_SIZE]];
        let lost = blake3::hash(&old[0]).to_hex().to_string();
        let file = upload(a.store(), SITE, "drawing", &old.concat()).await?;
        let first = publish(a.store(), SITE, Stamp::root(), vec![file], json!(1)).await?;
        // Gone for good: no peer will ever serve it.
        std::fs::remove_file(block_path(&source_dir, &lost))?;

        let b = node(&dir.path().join("destination"), "destination", WireMode::V2).await?;
        pair(&a, &b).await?;
        wait_for(Duration::from_secs(10), "revision 1 to be pending", || async {
            Ok(b.transfer_counters(VAULT).pages_failed_missing >= 1
                && !b.store().list_active_transfer_jobs(None).await?.is_empty())
        })
        .await?;
        // Revision 2 descends from 1 and needs more bytes than 1 still lacks, so only the
        // unservable target can justify the switch.
        let new = random_pages(3);
        let file = upload(a.store(), SITE, "drawing", &new).await?;
        let second = publish(a.store(), SITE, first, vec![file], json!(2)).await?;
        wait_head(b.store(), SITE, &second, Duration::from_secs(45)).await?;
        ensure!(has_all(b.store(), &page_hashes(&new)));
        ensure!(
            b.store().list_active_transfer_jobs(None).await?.is_empty(),
            "a transfer job was stranded"
        );
        ensure!(b.transfer_counters(VAULT).jobs_superseded >= 1);
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    /// Probe 2: a sweep during a transfer keeps the job's stored pages, and a page removed
    /// behind the store's back is requested again instead of stranding the job.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn gc_protects_inflight_transfer_blocks_and_requeues_if_externally_removed() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let source_dir = dir.path().join("source");
        let dest_dir = dir.path().join("destination");
        let a = node(&source_dir, "source", WireMode::V2).await?;
        let pages = [vec![1u8; BLOCK_SIZE], vec![2u8; BLOCK_SIZE]];
        let hashes = pages
            .each_ref()
            .map(|p| blake3::hash(p).to_hex().to_string());
        let file = upload(a.store(), SITE, "drawing", &pages.concat()).await?;
        let first = publish(a.store(), SITE, Stamp::root(), vec![file], json!(1)).await?;
        let src = block_path(&source_dir, &hashes[1]);
        let hidden = dir.path().join("offline");
        std::fs::rename(&src, &hidden)?;

        let b = node(&dest_dir, "destination", WireMode::V2).await?;
        pair(&a, &b).await?;
        wait_for(Duration::from_secs(10), "page 0", || async {
            Ok(b.store().blocks().has_block(VAULT, &hashes[0])
                && b.transfer_counters(VAULT).pages_failed_missing >= 1)
        })
        .await?;
        let swept = b.store().collect_garbage_blocks(VAULT.into()).await?;
        ensure!(
            b.store().blocks().has_block(VAULT, &hashes[0]),
            "the sweep removed a page of an in-flight transfer"
        );
        // Lost behind the store's back: completion must notice and fetch it again.
        std::fs::remove_file(block_path(&dest_dir, &hashes[0]))?;
        let requested = b.transfer_counters(VAULT).pages_requested;
        std::fs::rename(&hidden, &src)?;
        wait_head(b.store(), SITE, &first, Duration::from_secs(30)).await?;
        ensure!(has_all(b.store(), &hashes), "pages missing after commit");
        let counters = b.transfer_counters(VAULT);
        println!(
            "FIXED deferred: swept={swept}, page0_kept=true, re_requested={}",
            counters.pages_requested - requested
        );
        ensure!(
            counters.pages_requested > requested,
            "page 0 was never requested again"
        );
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    /// Probe 3: two observers that receive the same three edits in different orders, over
    /// real sessions, record the same unresolved alternatives.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn out_of_order_delivery_preserves_identical_conflicts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let open = |id: &str| SyncStore::open(&dir.path().join(id), id.into());
        let (a, b, z) = (open("a")?, open("b")?, open("z")?);
        authorize(&b, "feeder").await?;
        let a1 = author(&a, Stamp::root(), "parent").await?;
        b.apply_peer_op("feeder", a1.clone()).await?;
        let b2 = author(
            &b,
            Stamp {
                epoch: 1,
                node_id: "a".into(),
            },
            "child",
        )
        .await?;
        let x1 = author(&z, Stamp::root(), "independent").await?;

        let mut observed = Vec::new();
        let mut nodes = Vec::new();
        for (name, order) in [("ordered", [&x1, &a1, &b2]), ("reversed", [&x1, &b2, &a1])] {
            let relay = node(
                &dir.path().join(format!("{name}-relay")),
                name,
                WireMode::V2,
            )
            .await?;
            authorize(relay.store(), "feeder").await?;
            for op in order {
                relay.store().apply_peer_op("feeder", op.clone()).await?;
            }
            let observer = node(
                &dir.path().join(format!("{name}-observer")),
                name,
                WireMode::V2,
            )
            .await?;
            pair(&relay, &observer).await?;
            let want = Stamp {
                epoch: 2,
                node_id: "b".into(),
            };
            wait_head(observer.store(), SITE, &want, Duration::from_secs(20)).await?;
            let relay_conflicts = conflicts(relay.store()).await?;
            wait_for(Duration::from_secs(10), "observer conflicts", || async {
                Ok(conflicts(observer.store()).await? == relay_conflicts)
            })
            .await?;
            println!("FIXED {name}: unresolved={relay_conflicts:?}");
            observed.push(relay_conflicts);
            nodes.push((relay, observer));
        }
        ensure!(
            observed[0] == observed[1],
            "delivery order changed the unresolved alternatives: {observed:?}"
        );
        ensure!(
            observed[0].contains(&("z".to_string(), 1)),
            "the independent edit was not preserved: {observed:?}"
        );
        for (relay, observer) in nodes {
            observer.shutdown().await;
            relay.shutdown().await;
        }
        Ok(())
    }

    /// Probe 4: a repeat revision of a 354-file site whose files did not change costs well
    /// under 100 KB on the wire and fetches no page or file byte.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn unchanged_354_file_revision_wire_budget_under_100kb() -> Result<()> {
        const FILES: usize = 354;
        const PAGES: usize = 78_283;
        let dir = tempfile::tempdir()?;
        let shaper = LoopbackShaper::new(Shape::unlimited()).await?;
        let a = v6_node(&dir.path().join("desktop"), "desktop", &shaper).await?;
        let b = v4_node(&dir.path().join("phone"), "phone", &shaper).await?;
        shaper.set_nodes(&a, &b);

        // Every page is the same zero page: 78,283 references, one stored block.
        let zero = vec![0u8; BLOCK_SIZE];
        let zero_hash = blake3::hash(&zero).to_hex().to_string();
        a.store().blocks().put_block(VAULT, &zero_hash, &zero)?;
        let mut refs = Vec::with_capacity(FILES);
        for i in 0..FILES {
            let n = PAGES / FILES + usize::from(i < PAGES % FILES);
            let blocks = vec![zero_hash.clone(); n];
            let size = (n * BLOCK_SIZE) as u64;
            let root_hash = compute_root_hash(&blocks, size);
            a.store()
                .stage_manifest(
                    VAULT.into(),
                    None,
                    FileManifest {
                        total_size: size,
                        block_size: BLOCK_SIZE,
                        blocks,
                        root_hash: root_hash.clone(),
                    },
                )
                .await?;
            refs.push(OpfsRef {
                origin: origin_of(SITE),
                path: format!("data/{i:04}.bin"),
                size,
                last_modified: 1_790_000_000_000,
                root_hash,
            });
        }
        ensure!(
            refs.iter()
                .map(|r| r.size as usize / BLOCK_SIZE)
                .sum::<usize>()
                == PAGES
        );
        let first = publish(a.store(), SITE, Stamp::root(), refs.clone(), json!(1)).await?;
        pair(&a, &b).await?;
        wait_head(b.store(), SITE, &first, Duration::from_secs(120)).await?;
        sleep(Duration::from_millis(500)).await;

        let bytes = shaper.bytes();
        let before = b.transfer_counters(VAULT);
        let second = publish(a.store(), SITE, first, refs, json!(2)).await?;
        wait_head(b.store(), SITE, &second, Duration::from_secs(30)).await?;
        sleep(Duration::from_millis(500)).await;
        let wire = shaper.bytes() - bytes;
        let after = b.transfer_counters(VAULT);
        let pages = after.pages_requested - before.pages_requested;
        let file_bytes = after.bytes_received - before.bytes_received;
        let manifests = after.manifests_requested - before.manifests_requested;
        println!(
            "SLO unchanged revision: wire_bytes={wire}, pages_requested={pages}, file_bytes={file_bytes}, manifests_requested={manifests}"
        );
        ensure!(wire < 100_000, "unchanged revision used {wire} wire bytes");
        ensure!(pages == 0 && file_bytes == 0 && manifests == 0);
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    // -----------------------------------------------------------------------------------------
    // Interop and rollback
    // -----------------------------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn interop_old_v1_and_new_v2_bidirectional() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let old = node(&dir.path().join("old"), "old", WireMode::V1).await?;
        let new = node(&dir.path().join("new"), "new", WireMode::V2).await?;
        ensure!(old.advertised_caps().is_empty());
        pair(&old, &new).await?;
        ensure!(new.link_caps(&old.node_id()) == Some(LinkCaps::default()));
        ensure!(old.link_caps(&new.node_id()) == Some(LinkCaps::default()));
        sync_file(&old, &new, "old.test", Stamp::root(), 70).await?;
        sync_file(&new, &old, "new.test", Stamp::root(), 70).await?;
        // A v1 link never sees a v2 message: no manifest was fetched either way.
        ensure!(new.transfer_counters(VAULT).manifests_requested == 0);
        ensure!(old.transfer_counters(VAULT).manifests_requested == 0);
        new.shutdown().await;
        old.shutdown().await;
        Ok(())
    }

    /// Keeping a site on this device while its file is on the way drops what arrived, whether
    /// that is the list of its pages or some of the pages, and other sites still sync.
    async fn keep_during_transfer(started: fn(&SyncCounters) -> bool) -> Result<()> {
        const OTHER: &str = "example.org";
        let dir = tempfile::tempdir()?;
        let shaper = LoopbackShaper::new(Shape::link(4.0, 100)).await?;
        let a = v6_node(&dir.path().join("a"), "a", &shaper).await?;
        let b = v4_node(&dir.path().join("b"), "b", &shaper).await?;
        shaper.set_nodes(&a, &b);
        pair(&a, &b).await?;

        let file = upload(a.store(), SITE, "file.bin", &random_pages(4000)).await?;
        publish(a.store(), SITE, Stamp::root(), vec![file], json!(1)).await?;
        wait_for(Duration::from_secs(60), "the transfer to start", || async {
            Ok(started(&b.transfer_counters(VAULT)))
        })
        .await?;
        ensure!(head(b.store(), SITE).await?.is_none(), "it already arrived");
        b.store()
            .set_local_sites(LocalSites {
                google: false,
                sites: [SITE.to_owned()].into(),
            })
            .await?;

        let other = publish(a.store(), OTHER, Stamp::root(), vec![], json!(1)).await?;
        wait_head(b.store(), OTHER, &other, Duration::from_secs(60)).await?;
        let vaults = || vec![VAULT.to_owned()];
        wait_for(Duration::from_secs(60), "every version to be seen", || async {
            Ok(b.store().my_cursors(vaults()).await? == a.store().my_cursors(vaults()).await?)
        })
        .await?;
        let blocks = dir.path().join("b/blocks").join(VAULT);
        let pages = || std::fs::read_dir(&blocks).map_or(0, |d| d.count());
        wait_for(Duration::from_secs(10), "the pages to be removed", || async {
            Ok(pages() == 0)
        })
        .await?;
        // Long enough for pages and lists that were already asked for.
        sleep(Duration::from_secs(3)).await;
        ensure!(head(b.store(), SITE).await?.is_none(), "the site was saved");
        ensure!(b.store().list_active_transfer_jobs(None).await?.is_empty());
        let db = rusqlite::Connection::open(dir.path().join("b/sync.sqlite3"))?;
        let lists: i64 = db.query_row("SELECT COUNT(*) FROM opfs_manifests", [], |r| r.get(0))?;
        ensure!(lists == 0, "{lists} lists of pages were kept");
        ensure!(pages() == 0, "{} pages were kept", pages());
        a.shutdown().await;
        b.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn keeping_a_site_while_its_page_list_arrives_stores_nothing() -> Result<()> {
        keep_during_transfer(|c| c.manifests_requested > c.manifests_resolved).await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn keeping_a_site_while_its_pages_arrive_stores_nothing() -> Result<()> {
        keep_during_transfer(|c| c.pages_verified > 0).await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn interop_new_v2_to_new_v2_manifest_and_batch_transfer() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = node(&dir.path().join("a"), "a", WireMode::V2).await?;
        let b = node(&dir.path().join("b"), "b", WireMode::V2).await?;
        pair(&a, &b).await?;
        let all = LinkCaps {
            blocks2: true,
            refs1: true,
            prio1: true,
            lineage1: true,
        };
        ensure!(b.link_caps(&a.node_id()) == Some(all));
        let (first, _) = sync_file(&a, &b, SITE, Stamp::root(), 300).await?;
        let c = b.transfer_counters(VAULT);
        println!(
            "v2 transfer: manifests_resolved={}, requests_sent={}, pages_verified={}",
            c.manifests_resolved, c.requests_sent, c.pages_verified
        );
        ensure!(c.manifests_resolved >= 1, "the manifest travelled inline");
        // At most 64 pages a request, and a request below 16 pages only when the window
        // is idle or the transfer is ending: never page by page.
        ensure!(
            c.requests_sent >= 300 / 64,
            "requests carried more pages than the protocol allows"
        );
        let batches = 300usize.div_ceil(16) as u64;
        ensure!(
            c.requests_sent <= batches + 2,
            "pages were not batched into requests: {} requests for 300 pages",
            c.requests_sent
        );
        ensure!(c.pages_verified >= 300);
        // A new revision over the same file resolves its manifest locally.
        let file = b
            .store()
            .site_heads(VAULT.into())
            .await?
            .into_iter()
            .find(|h| h.site_key == SITE)
            .context("head")?;
        drop(file);
        let refs = {
            let view = a
                .store()
                .bundle_view(VAULT.into(), SITE.into())
                .await?
                .context("view")?;
            serde_json::from_value::<Vec<OpfsRef>>(serde_json::to_value(&view.opfs_manifests)?)?
        };
        let second = publish(a.store(), SITE, first, refs, json!("again")).await?;
        wait_head(b.store(), SITE, &second, Duration::from_secs(20)).await?;
        let again = b.transfer_counters(VAULT);
        ensure!(again.manifests_requested == c.manifests_requested);
        ensure!(again.pages_requested == c.pages_requested);
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn interop_mixed_three_peer_relay_and_downgrade_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let relay_dir = dir.path().join("relay");
        let a = node(&dir.path().join("a"), "a", WireMode::V2).await?;
        let relay = node(&relay_dir, "relay", WireMode::V2).await?;
        let c = node(&dir.path().join("c"), "c", WireMode::V1).await?;
        pair(&relay, &a).await?;
        pair(&relay, &c).await?;
        ensure!(a.link_caps(&relay.node_id()).is_some_and(|k| k.refs1));
        ensure!(c.link_caps(&relay.node_id()) == Some(LinkCaps::default()));

        // v2 -> v2 -> v1 and back through the relay.
        let data = random_pages(40);
        let file = upload(a.store(), "a.test", "file.bin", &data).await?;
        let stamp = publish(a.store(), "a.test", Stamp::root(), vec![file], json!(1)).await?;
        wait_head(c.store(), "a.test", &stamp, Duration::from_secs(40)).await?;
        ensure!(has_all(c.store(), &page_hashes(&data)));
        let (c_stamp, c_pages) = sync_file(&c, &relay, "c.test", Stamp::root(), 30).await?;
        wait_head(a.store(), "c.test", &c_stamp, Duration::from_secs(40)).await?;
        ensure!(has_all(a.store(), &c_pages));

        // Roll the relay back to v1 and restart it.
        relay.shutdown_with_timeout(Duration::from_secs(3)).await;
        drop(relay);
        let relay = node(&relay_dir, "relay", WireMode::V1).await?;
        wait_for(
            Duration::from_secs(40),
            "both links after the downgrade",
            || async { Ok(connected(&relay, &a).await && connected(&relay, &c).await) },
        )
        .await?;
        ensure!(a.link_caps(&relay.node_id()) == Some(LinkCaps::default()));
        let data = random_pages(25);
        let file = upload(a.store(), "a.test", "next.bin", &data).await?;
        let next = publish(a.store(), "a.test", stamp, vec![file], json!(2)).await?;
        wait_head(c.store(), "a.test", &next, Duration::from_secs(40)).await?;
        ensure!(has_all(c.store(), &page_hashes(&data)));
        c.shutdown().await;
        relay.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn interop_feature_flag_disable_v2_sender() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = node(&dir.path().join("a"), "a", WireMode::V2RecvOnly).await?;
        let b = node(&dir.path().join("b"), "b", WireMode::V2).await?;
        pair(&a, &b).await?;
        ensure!(
            b.link_caps(&a.node_id())
                .is_some_and(|k| k.refs1 && k.blocks2)
        );
        sync_file(&a, &b, "a.test", Stamp::root(), 70).await?;
        let at_b = b.transfer_counters(VAULT);
        // The disabled sender sent canonical ops, so B never needed a manifest, while pages
        // still used numbered block requests.
        ensure!(
            at_b.manifests_requested == 0,
            "the disabled sender sent references"
        );
        ensure!(at_b.requests_sent >= 2 && at_b.pages_verified >= 70);
        sync_file(&b, &a, "b.test", Stamp::root(), 70).await?;
        // It still receives references from an enabled peer.
        ensure!(a.transfer_counters(VAULT).manifests_requested >= 1);
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    // -----------------------------------------------------------------------------------------
    // SLO gates
    // -----------------------------------------------------------------------------------------

    /// A shaped pair: `a` serves, `b` fetches.
    async fn shaped_pair(dir: &Path, shape: Shape) -> Result<(LoopbackShaper, P2pNode, P2pNode)> {
        let shaper = LoopbackShaper::new(shape).await?;
        let a = v6_node(&dir.join("desktop"), "desktop", &shaper).await?;
        let b = v4_node(&dir.join("phone"), "phone", &shaper).await?;
        shaper.set_nodes(&a, &b);
        pair(&a, &b).await?;
        Ok((shaper, a, b))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn slo_foreground_2kib_edit_under_1s_p95_during_bulk_transfer() -> Result<()> {
        const SAMPLES: usize = 20;
        let dir = tempfile::tempdir()?;
        let (shaper, a, b) = shaped_pair(dir.path(), Shape::link(10.0, 50)).await?;
        let bulk = random_pages(9_000);
        let file = upload(a.store(), "bulk.test", "bulk.bin", &bulk).await?;
        let bulk_head =
            publish(a.store(), "bulk.test", Stamp::root(), vec![file], json!(1)).await?;
        wait_for(
            Duration::from_secs(30),
            "the bulk transfer to start",
            || async { Ok(b.transfer_counters(VAULT).bytes_received >= 1 << 20) },
        )
        .await?;

        let mut base = Stamp::root();
        let mut samples = Vec::with_capacity(SAMPLES);
        for i in 0..SAMPLES {
            b.set_foreground_site(VAULT, "fg.test", 15_000, i as u64 + 1);
            let mut edit = vec![0u8; 2048];
            rand::rng().fill_bytes(&mut edit);
            let file = upload(a.store(), "fg.test", "doc.bin", &edit).await?;
            let started = Instant::now();
            base = publish(a.store(), "fg.test", base, vec![file], json!(i)).await?;
            wait_head(b.store(), "fg.test", &base, Duration::from_secs(10)).await?;
            samples.push(started.elapsed());
            sleep(Duration::from_millis(100)).await;
        }
        let still_bulk = head(b.store(), "bulk.test").await?.as_ref() != Some(&bulk_head);
        let mut sorted = samples.clone();
        let p95 = p95(&mut sorted);
        println!(
            "SLO foreground: p95={p95:?}, max={:?}, median={:?}, bulk_received={} B, bulk_in_progress={still_bulk}, drops={}",
            sorted.last().unwrap(),
            sorted[sorted.len() / 2],
            b.transfer_counters(VAULT).bytes_received,
            shaper.dropped()
        );
        ensure!(
            still_bulk,
            "the bulk transfer finished before the samples did"
        );
        ensure!(p95 < Duration::from_secs(1), "foreground p95 {p95:?}");
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn slo_file_data_bandwidth_floor_25pct_under_metadata_churn() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (_shaper, a, b) = shaped_pair(dir.path(), Shape::link(4.0, 50)).await?;
        let bulk = random_pages(4_000);
        let file = upload(a.store(), "bulk.test", "bulk.bin", &bulk).await?;
        publish(a.store(), "bulk.test", Stamp::root(), vec![file], json!(1)).await?;

        // Metadata far beyond the link's capacity, for the whole measurement.
        let stop = Arc::new(AtomicBool::new(false));
        let churn = {
            let store = a.store().clone();
            let stop = stop.clone();
            tokio::spawn(async move {
                let mut heads: Vec<Stamp> = vec![Stamp::root(); 16];
                let mut i = 0usize;
                while !stop.load(Ordering::Relaxed) {
                    let site = format!("churn{}.test", i % heads.len());
                    let mut noise = vec![0u8; 24 * 1024];
                    rand::rng().fill_bytes(&mut noise);
                    let label = json!(hex::encode(noise));
                    if let Ok(stamp) =
                        publish(&store, &site, heads[i % 16].clone(), vec![], label).await
                    {
                        heads[i % 16] = stamp;
                    }
                    i += 1;
                    tokio::task::yield_now().await;
                }
            })
        };
        sleep(Duration::from_secs(3)).await;
        let peer = b.node_id();
        let start = a.wire_stats(&peer).context("session")?;
        let received = b.transfer_counters(VAULT).bytes_received;
        sleep(Duration::from_secs(10)).await;
        let end = a.wire_stats(&peer).context("session")?;
        stop.store(true, Ordering::Relaxed);
        let _ = churn.await;
        ensure!(
            end.session_id == start.session_id,
            "the session restarted mid-window"
        );
        let meta = end.meta_bytes - start.meta_bytes;
        let data = end.data_bytes - start.data_bytes;
        let share = data as f64 / (meta + data).max(1) as f64;
        let pages = b.transfer_counters(VAULT).bytes_received - received;
        println!(
            "SLO data floor: meta={meta} B, data={data} B, data_share={:.1}%, verified_file_bytes={pages}",
            share * 100.0
        );
        ensure!(meta > data, "the metadata churn never saturated the link");
        // The scheduler reserves a quarter of every round for file data. A window can cut a
        // round, so the realized share is that reservation to within one Data frame (at most
        // one quantum), which is the precision a byte-fair scheduler can be held to.
        ensure!(
            4 * (data + DRR_QUANTUM as u64) >= meta + data,
            "file data got {:.1}% of the link, short of its 25% reservation",
            share * 100.0
        );
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn slo_reconnect_redownloads_at_most_one_uncommitted_window() -> Result<()> {
        const MIB: u64 = 1 << 20;
        let dir = tempfile::tempdir()?;
        let phone_dir = dir.path().join("phone");
        let (shaper, a, b) = shaped_pair(dir.path(), Shape::link(10.0, 50)).await?;
        let pages = 2_048;
        let bulk = random_pages(pages);
        let hashes = page_hashes(&bulk);
        let file = upload(a.store(), "bulk.test", "bulk.bin", &bulk).await?;
        let stamp = publish(a.store(), "bulk.test", Stamp::root(), vec![file], json!(1)).await?;
        wait_for(Duration::from_secs(30), "3 MiB of the transfer", || async {
            Ok(b.transfer_counters(VAULT).bytes_received >= 3 * MIB)
        })
        .await?;

        // The link dies mid-transfer and the phone is killed.
        shaper.blackhole(true);
        let before = b.transfer_counters(VAULT).bytes_received;
        b.shutdown_with_timeout(Duration::from_millis(500)).await;
        drop(b);
        let stored_before = hashes
            .iter()
            .filter(|h| block_path(&phone_dir, h).is_file())
            .count();
        let unique = (pages * BLOCK_SIZE) as u64;
        let remaining = unique - (stored_before * BLOCK_SIZE) as u64;

        // What actually crosses the network from here on: page bytes the sender serves, and
        // every datagram the shaper forwards.
        let sent_before = a.transfer_counters(VAULT).bytes_sent;
        let wire_before = shaper.bytes();
        let b = v4_node(&phone_dir, "phone", &shaper).await?;
        shaper.set_v4_node(&b);
        shaper.blackhole(false);
        wait_head(b.store(), "bulk.test", &stamp, Duration::from_secs(90)).await?;
        ensure!(has_all(b.store(), &hashes));
        let sent = a.transfer_counters(VAULT).bytes_sent - sent_before;
        let wire = shaper.bytes() - wire_before;
        let after = b.transfer_counters(VAULT).bytes_received;
        let total = before + after;
        let redownloaded = total.saturating_sub(unique);
        println!(
            "SLO reconnect: received_before_kill={before} B, pages_on_disk_at_kill={stored_before}, remaining={remaining} B, received_after_restart={after} B, redownloaded={redownloaded} B, sender_page_bytes_after_restart={sent} B, wire_bytes_after_restart={wire} B"
        );
        ensure!(
            redownloaded <= MIB,
            "re-downloaded {redownloaded} bytes after the reconnect"
        );
        ensure!(
            sent <= remaining + MIB,
            "the sender served {sent} page bytes after the reconnect for {remaining} missing"
        );
        // Pages travel as base64 of gzip (random pages do not compress): 4/3, plus framing,
        // QUIC headers and the return path.
        ensure!(
            wire <= (remaining + MIB) * 8 / 5,
            "{wire} wire bytes after the reconnect for {remaining} missing page bytes"
        );
        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn site_logins_sync_before_history_backlog_and_converge() -> Result<()> {
        use squishy::items::{HistoryItem, ItemKind};

        let dir = tempfile::tempdir()?;
        let shaper = LoopbackShaper::new(Shape::link(2.0, 40)).await?;
        let a = v6_node(&dir.path().join("mac"), "mac", &shaper).await?;
        shaper.set_v6_node(&a);

        // Seed 600 history items FIRST (origin_seq 1..=600) with ~1 KiB titles (~600 KiB total),
        // followed by a site_bundle login AFTER all history (origin_seq 601).
        let padding = "x".repeat(900);
        let history: Vec<HistoryItem> = (0..600)
            .map(|i| HistoryItem {
                url: format!("https://history-{i}.test/page/{i}"),
                title: format!("Page {i} {padding}"),
                last_visit_time: 1_700_000_000_000.0 + i as f64,
                visit_count: 1,
                ..Default::default()
            })
            .collect();
        a.store()
            .apply_history_delta(VAULT.into(), "mac".into(), history, vec![])
            .await?;
        let stamp = publish(a.store(), "login.test", Stamp::root(), vec![], json!("signed-in")).await?;

        // Now connect a fresh phone peer: login.test must arrive BEFORE the 600 history items finish.
        let b = v4_node(&dir.path().join("phone"), "phone", &shaper).await?;
        shaper.set_v4_node(&b);
        pair(&a, &b).await?;

        wait_head(b.store(), "login.test", &stamp, Duration::from_secs(15)).await?;
        let history_when_login_landed = b
            .store()
            .items_since(VAULT.into(), ItemKind::History, 0, None, 1000)
            .await?
            .items
            .len();
        ensure!(
            history_when_login_landed < 600,
            "login.test waited behind the entire history backlog ({history_when_login_landed}/600 already applied)"
        );

        // History still finishes cleanly afterwards and both peers converge to 0 ops behind.
        wait_for(Duration::from_secs(30), "all 600 history items", || async {
            Ok(b.store()
                .items_since(VAULT.into(), ItemKind::History, 0, None, 1000)
                .await?
                .items
                .len()
                == 600)
        })
        .await?;
        wait_for(Duration::from_secs(10), "cursors caught up", || async {
            let a_cur = a.store().applied_cursors(vec![VAULT.into()]).await?;
            let b_cur = b.store().applied_cursors(vec![VAULT.into()]).await?;
            Ok(a_cur == b_cur)
        })
        .await?;

        b.shutdown().await;
        a.shutdown().await;
        Ok(())
    }
}
