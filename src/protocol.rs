//! Unified authenticated local protocol.
//!
//! * Loopback-only HTTP; every `/v1/*` and `/mcp` route requires
//!   `Authorization: Bearer <token>` (`?token=` is accepted on WebSocket upgrades). `/mcp` and
//!   `/v1/tools/*` also accept scoped agent tokens. `GET /v1/health` is the only unauthenticated
//!   `/v1` route. A sign-in takeover's live view authenticates on its own, so its token never
//!   appears in an HTTP request URL: the page (`GET /v1/takeover/{id}`) holds no secrets, its socket (`/ws`)
//!   takes the token in its first message, and `/finish` takes an `X-Takeover-Token` header.
//! * `GET /v1/client/ws` speaks the versioned client protocol (`Hello`/`Welcome` with additive
//!   capabilities, site bundles, cooperative flush, bookmarks/history deltas, Space metadata,
//!   tab snapshots and live command routing).
//! * The [`Hub`] owns the daemon-side flush coordinator across local clients and P2P peers.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::{Result, anyhow, ensure};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        Path as Param, Query, Request, State,
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use futures_util::{SinkExt, StreamExt, future::BoxFuture};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::{
    agents::Principal,
    bundles::{ClientBundle, OpfsRef, OriginState, Stamp},
    items::{BookmarkItem, HistoryItem, ItemKind, SpaceMeta},
    p2p::{FinishReply, P2pHandler, P2pNode, P2pOverview, PeerFlush, TakeoverNotice, ViewStream},
    sync::{
        ApiError, Source, StoreEvent, SyncStore, SyncedCookie, api_err, bad_request, forbidden,
        http_err, now_ms, validate_client_id,
    },
    transfer::{PeerSyncSnapshot, SyncProgressSnapshot, SyncState},
};

pub const PROTOCOL_VERSION: u32 = 1;
pub const CORE_CAPABILITIES: [&str; 5] = [
    "site-bundles",
    "flush",
    "apply-bundle",
    "bookmarks",
    "history",
];
pub const ADDITIVE_CAPABILITIES: [&str; 11] = [
    "multi-vault",
    "native-idb",
    "opfs",
    "opfs-ranges",
    "tabs-sync",
    "executor-commands",
    "tab-commands",
    "space-metadata",
    "cookie-snapshots",
    "session-cookie-preservation",
    "sync-progress",
];
pub const FLUSH_TIMEOUT: Duration = Duration::from_secs(2);
/// A browser that is asked for its IndexedDB first copies and uploads what changed.
const DATABASE_FLUSH_TIMEOUT: Duration = Duration::from_secs(30);
/// When a browser that could not answer is asked again. Doubles each time.
const DATABASE_RETRY: Duration = Duration::from_secs(5);
const DATABASE_MAX_RETRY: Duration = Duration::from_secs(60 * 60);
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

// ---------------------------------------------------------------------------------------------
// App state and authentication
// ---------------------------------------------------------------------------------------------

#[derive(Clone)]
pub struct AppState {
    pub store: SyncStore,
    #[cfg(not(target_os = "ios"))]
    pub browser: crate::browser::BrowserManager,
    pub p2p: P2pNode,
    pub hub: Arc<Hub>,
    pub control_token_hash: Arc<blake3::Hash>,
    pub port: u16,
    pub sidecar: bool,
    pub started_at: i64,
}

impl AppState {
    pub async fn create_vault(
        &self,
        id: Option<String>,
        name: String,
        color: Option<String>,
    ) -> Result<crate::sync::VaultInfo> {
        let _active = self.hub.bindings.read().await;
        self.store.create_vault(id, name, color).await
    }

    pub async fn delete_vault(&self, id: String) -> Result<()> {
        // Finish detaching clients even if the HTTP caller disconnects during
        // the commit. No frame or recreation can race the old binding.
        let state = self.clone();
        tokio::spawn(async move {
            let _exclusive = state.hub.bindings.write().await;
            let result = state.store.delete_vault(id.clone()).await;
            if result.is_ok() || !state.store.vault_exists(&id) {
                state.hub.detach_vault(&id);
                state.p2p.refresh_grants().await;
                // Its transfers end with it, and storage's surviving jobs are rescheduled.
                state.p2p.on_vault_deleted(&id).await;
            }
            result?;
            #[cfg(not(target_os = "ios"))]
            state.browser.drop_vault(&id).await?;
            Ok(())
        })
        .await?
    }

    pub async fn visible_devices(&self, principal: &Principal) -> (P2pOverview, Vec<ClientInfo>) {
        let mut overview = self.p2p.overview().await;
        let mut clients = self.hub.clients();
        if !principal.is_admin() {
            overview.peers.retain_mut(|peer| {
                peer.vault_ids.retain(|id| principal.allows(id));
                if let Some(sync) = &mut peer.sync {
                    sync.spaces
                        .retain(|space| principal.allows(&space.vault_id));
                }
                !peer.vault_ids.is_empty()
            });
            clients.retain_mut(|client| {
                client.vault_ids.retain(|id| principal.allows(id));
                client
                    .vault_bindings
                    .retain(|binding| principal.allows(&binding.vault_id));
                !client.vault_ids.is_empty()
            });
        }
        (overview, clients)
    }

    pub fn is_control_token(&self, token: &str) -> bool {
        blake3::hash(token.as_bytes()) == *self.control_token_hash
    }
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = raw.split_once(' ')?;
    scheme
        .eq_ignore_ascii_case("bearer")
        .then(|| token.trim().to_string())
        .filter(|t| !t.is_empty())
}

fn query_token(uri: &axum::http::Uri) -> Option<String> {
    url::form_urlencoded::parse(uri.query()?.as_bytes())
        .find(|(k, _)| k == "token")
        .map(|(_, v)| v.into_owned())
        .filter(|t| !t.is_empty())
}

fn unauthorized() -> Response {
    let mut resp = (StatusCode::UNAUTHORIZED, "Missing or invalid bearer token").into_response();
    resp.headers_mut()
        .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    resp
}

/// Header carrying a takeover's one-time token to `POST /v1/takeover/{id}/finish`.
const TAKEOVER_TOKEN_HEADER: &str = "x-takeover-token";

/// A takeover live-view route, which authenticates without the control token.
#[derive(Debug, PartialEq, Eq)]
enum TakeoverRoute<'a> {
    /// `GET /v1/takeover/{id}` (a page without secrets) or `GET .../ws` (authenticated by its
    /// first message).
    View,
    /// `POST /v1/takeover/{id}/finish`.
    Finish(&'a str),
}

fn takeover_route<'a>(method: &axum::http::Method, path: &'a str) -> Option<TakeoverRoute<'a>> {
    let rest = path
        .strip_prefix("/v1/takeover/")
        .or_else(|| path.strip_prefix("/v1/remote-takeover/"))?;
    let (id, tail) = rest.split_once('/').unwrap_or((rest, ""));
    if id.is_empty() || matches!(id, "start" | "pending" | "open") {
        return None;
    }
    match (method, tail) {
        (&axum::http::Method::GET, "" | "ws") => Some(TakeoverRoute::View),
        (&axum::http::Method::POST, "finish") => Some(TakeoverRoute::Finish(id)),
        _ => None,
    }
}

/// Bearer authentication for `/v1/*` (except health) and `/mcp`.
pub async fn auth_layer(State(state): State<AppState>, mut req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let protected = path == "/mcp" || path.starts_with("/v1/");
    if !protected || path == "/v1/health" {
        return next.run(req).await;
    }
    // A takeover's live view: its page and socket check for themselves, and its finish takes
    // that takeover's token in a header. Nothing else accepts a takeover token.
    #[cfg(not(target_os = "ios"))]
    match takeover_route(req.method(), &path) {
        Some(TakeoverRoute::View) => return next.run(req).await,
        Some(TakeoverRoute::Finish(_)) if path.starts_with("/v1/remote-takeover/") => {
            // The remote handler requires the viewer token even for control clients.
            return next.run(req).await;
        }
        Some(TakeoverRoute::Finish(id)) => {
            if let Some(token) = req.headers().get(TAKEOVER_TOKEN_HEADER) {
                let token = token.to_str().unwrap_or_default();
                return match state.browser.takeover(id) {
                    Some(t) if t.token_matches(token) => next.run(req).await,
                    Some(_) => unauthorized(),
                    None => takeover_ended(),
                };
            }
        }
        None => {}
    }
    let is_ws = path == "/v1/client/ws";
    let token =
        bearer_token(req.headers()).or_else(|| if is_ws { query_token(req.uri()) } else { None });
    let Some(token) = token else {
        return unauthorized();
    };
    let principal = if state.is_control_token(&token) {
        Principal::Control
    } else if path == "/mcp" || path.starts_with("/v1/tools/") {
        match state.store.authenticate_agent(&token).await {
            Ok(Some(scope)) => Principal::Agent(scope),
            _ => return unauthorized(),
        }
    } else {
        return unauthorized();
    };
    req.extensions_mut().insert(principal);
    next.run(req).await
}

// ---------------------------------------------------------------------------------------------
// Client hub
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultBinding {
    pub context_id: String,
    pub vault_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
}

#[derive(Debug)]
struct RejectedBinding {
    vault_id: String,
    code: &'static str,
    message: String,
}

impl std::fmt::Display for RejectedBinding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for RejectedBinding {}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub conn_id: u64,
    pub client_id: String,
    pub client_kind: String,
    pub device_name: String,
    pub capabilities: Vec<String>,
    pub vault_ids: Vec<String>,
    pub vault_bindings: Vec<VaultBinding>,
    pub connected_at: i64,
}

#[derive(Clone)]
pub struct ClientHandle {
    pub info: ClientInfo,
    caps: Arc<HashSet<String>>,
    protected_sites: HashMap<String, Arc<HashSet<String>>>,
    tx: mpsc::UnboundedSender<Value>,
}

impl ClientHandle {
    pub fn has(&self, cap: &str) -> bool {
        self.caps.contains(cap)
    }

    pub fn bound(&self, vault: &str) -> bool {
        self.info.vault_ids.iter().any(|v| v == vault)
    }

    pub fn context_for(&self, vault: &str) -> Option<String> {
        self.info
            .vault_bindings
            .iter()
            .find(|b| b.vault_id == vault)
            .map(|b| b.context_id.clone())
    }

    fn send(&self, msg: Value) {
        let _ = self.tx.send(msg);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Holder {
    Client(u64),
    Peer(String),
    Headless,
}

/// Who is activating a site (and thereby becomes its writer).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Requester {
    Client(u64),
    Peer(String),
    Headless,
}

impl Requester {
    fn holder(&self) -> Holder {
        match self {
            Requester::Client(c) => Holder::Client(*c),
            Requester::Peer(p) => Holder::Peer(p.clone()),
            Requester::Headless => Holder::Headless,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivateResult {
    pub flushed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flushed_by: Option<String>,
}

struct Pending {
    conn: u64,
    vault: String,
    tx: oneshot::Sender<Value>,
}

pub struct Hub {
    store: SyncStore,
    device_name: String,
    p2p: OnceLock<P2pNode>,
    clients: std::sync::Mutex<HashMap<u64, ClientHandle>>,
    bindings: tokio::sync::RwLock<()>,
    cursors: std::sync::Mutex<HashMap<(u64, String, ItemKind), i64>>,
    holders: std::sync::Mutex<HashMap<(String, String), Holder>>,
    databases: crate::site_databases::Offered,
    pending: std::sync::Mutex<HashMap<String, Pending>>,
    next_conn: AtomicU64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelloMsg {
    protocol_version: u32,
    client_id: String,
    client_kind: String,
    #[serde(default)]
    device_name: Option<String>,
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default)]
    vault_bindings: Vec<VaultBinding>,
    /// Additive: heads the client already has, so unchanged bundles are not resent.
    #[serde(default)]
    site_heads: Vec<SiteHeadRef>,
    /// Additive: `vaultId -> { bookmarks, history }` HLC cursors from the previous session.
    #[serde(default)]
    cursors: HashMap<String, HashMap<String, i64>>,
    /// Additive: the site the client shows right now. It is synced first.
    #[serde(default)]
    foreground_site: Option<ForegroundSiteRef>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForegroundSiteRef {
    vault_id: String,
    site_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SiteHeadRef {
    vault_id: String,
    site_key: String,
    epoch: u64,
    #[serde(default)]
    node_id: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ItemRef {
    Id(String),
    Obj {
        #[serde(alias = "url")]
        id: String,
    },
}

impl ItemRef {
    fn into_id(self) -> String {
        match self {
            ItemRef::Id(id) | ItemRef::Obj { id } => id,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "tag", rename_all_fields = "camelCase")]
enum ClientMsg {
    ProtectedSites {
        vault_id: String,
        sites: Vec<String>,
    },
    SiteBundlePush {
        vault_id: String,
        site_key: String,
        #[serde(default)]
        base_epoch: u64,
        #[serde(default)]
        base_node_id: String,
        #[serde(default)]
        preserve_origins: bool,
        #[serde(default)]
        preserve_session_cookies: Vec<String>,
        #[serde(default)]
        cookies: Vec<SyncedCookie>,
        #[serde(default)]
        origins: Vec<OriginState>,
        #[serde(default)]
        opfs_manifests: Vec<OpfsRef>,
        #[serde(default)]
        request_id: Option<String>,
    },
    SiteActivate {
        vault_id: String,
        site_key: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    FlushAck {
        request_id: String,
        #[serde(default)]
        flushed: bool,
    },
    BookmarksDelta {
        vault_id: String,
        #[serde(default)]
        upserts: Vec<BookmarkItem>,
        #[serde(default)]
        deletes: Vec<ItemRef>,
        #[serde(default)]
        roots: Option<Vec<Value>>,
        #[serde(default)]
        request_id: Option<String>,
    },
    HistoryDelta {
        vault_id: String,
        #[serde(default)]
        upserts: Vec<HistoryItem>,
        #[serde(default)]
        deletes: Vec<ItemRef>,
        #[serde(default)]
        request_id: Option<String>,
    },
    SpaceMetadataUpdate {
        #[serde(default)]
        spaces: Vec<SpaceMeta>,
        #[serde(default)]
        request_id: Option<String>,
    },
    TabsSnapshot {
        vault_id: String,
        #[serde(default)]
        tabs: Vec<Value>,
    },
    CommandResponse {
        request_id: String,
        #[serde(default)]
        ok: bool,
        #[serde(default)]
        result: Option<Value>,
        #[serde(default)]
        error: Option<Value>,
    },
    Ping {
        #[serde(default)]
        request_id: Option<String>,
    },
}

const CLIENT_TAGS: [&str; 11] = [
    "ProtectedSites",
    "SiteBundlePush",
    "SiteActivate",
    "FlushAck",
    "BookmarksDelta",
    "HistoryDelta",
    "SpaceMetadataUpdate",
    "TabsSnapshot",
    "CommandResponse",
    "Ping",
    "Hello",
];

fn error_msg(code: &str, message: impl Into<String>, request_id: Option<&str>) -> Value {
    let mut v = json!({ "tag": "Error", "code": code, "message": message.into() });
    if let Some(id) = request_id {
        v["requestId"] = json!(id);
    }
    v
}

fn with_request_id(mut v: Value, request_id: &Option<String>) -> Value {
    if let Some(id) = request_id {
        v["requestId"] = json!(id);
    }
    v
}

fn bundle_update(v: crate::bundles::SiteBundleView) -> Value {
    json!({
        "tag": "SiteBundleUpdate",
        "vaultId": v.vault_id,
        "siteKey": v.site_key,
        "epoch": v.epoch,
        "nodeId": v.node_id,
        "cookies": v.cookies,
        "origins": v.origins,
        "opfsManifests": v.opfs_manifests,
    })
}

impl Hub {
    pub fn new(store: SyncStore, device_name: String) -> Arc<Self> {
        let hub = Arc::new(Self {
            store,
            device_name,
            p2p: OnceLock::new(),
            clients: Default::default(),
            bindings: Default::default(),
            cursors: Default::default(),
            holders: Default::default(),
            databases: Default::default(),
            pending: Default::default(),
            next_conn: AtomicU64::new(1),
        });
        tokio::spawn(hub.clone().fan_out());
        hub
    }

    pub fn set_p2p(self: &Arc<Self>, p2p: P2pNode) {
        if self.p2p.set(p2p.clone()).is_ok() {
            // Holds the hub weakly and ends with the node, so it never outlives either.
            let stopped = p2p.stopped();
            let worker = Self::push_progress(Arc::downgrade(self), p2p);
            tokio::spawn(async move {
                tokio::select! {
                    _ = worker => {}
                    _ = stopped => {}
                }
            });
        }
    }

    fn client_holder(conn: u64) -> String {
        format!("client:{conn}")
    }

    /// Marks what client `conn` is looking at, so its pages are fetched first.
    fn set_client_foreground(&self, conn: u64, target: Option<(String, String)>) {
        if let Some(p2p) = self.p2p.get() {
            p2p.set_client_foreground(&Self::client_holder(conn), target);
        }
    }

    /// Clients that render transfer progress: iOS, and extensions that negotiated it.
    fn progress_clients(&self) -> Vec<ClientHandle> {
        self.all_clients()
            .into_iter()
            .filter(|c| c.info.client_kind == "ios" || c.has("sync-progress"))
            .collect()
    }

    /// Pushes `SyncProgress` events: at most every 200ms, and at once when a Space or device
    /// becomes synced or blocked. Each client only sees the vaults it is bound to.
    async fn push_progress(hub: std::sync::Weak<Self>, p2p: P2pNode) {
        const THROTTLE: Duration = Duration::from_millis(200);
        let mut rx = p2p.subscribe_progress();
        let mut last_sent: HashMap<u64, (tokio::time::Instant, Vec<(String, SyncState)>)> =
            HashMap::new();
        loop {
            if rx.changed().await.is_err() {
                return;
            }
            loop {
                let Some(this) = hub.upgrade() else {
                    return;
                };
                if this.progress_clients().is_empty() {
                    last_sent.clear();
                    break;
                }
                let snapshot = p2p.sync_progress(&|_| true, true).await;
                // Bindings cannot change while frames go out: a vault deleted meanwhile is
                // detached either before (and filtered here) or after these frames.
                let _active = this.bindings.read().await;
                let clients = this.progress_clients();
                last_sent.retain(|conn, _| clients.iter().any(|c| c.info.conn_id == *conn));
                if clients.is_empty() {
                    break;
                }
                let now = tokio::time::Instant::now();
                let mut wait: Option<Duration> = None;
                for c in &clients {
                    let view =
                        progress_view(&snapshot, |v| c.bound(v) && this.store.vault_exists(v));
                    let states = P2pNode::progress_states(&view);
                    let previous = last_sent.get(&c.info.conn_id);
                    let settled = states.iter().any(|(key, state)| {
                        matches!(state, SyncState::Synced | SyncState::Blocked)
                            && previous.is_none_or(|(_, old)| !old.contains(&(key.clone(), *state)))
                    });
                    let due = previous.is_none_or(|(at, _)| now.duration_since(*at) >= THROTTLE);
                    if let Some((at, _)) = previous
                        && !(due || settled)
                    {
                        // Inside the throttle window: send the newer counters when it ends.
                        let left = THROTTLE - now.duration_since(*at);
                        wait = Some(wait.map_or(left, |w| w.min(left)));
                        continue;
                    }
                    // iOS decodes the frame itself as the snapshot; the extension reads
                    // `syncProgress` first. Both see the same rows.
                    let body = serde_json::to_value(&view).unwrap_or_else(|_| json!({}));
                    let mut msg = body.clone();
                    msg["tag"] = json!("SyncProgress");
                    msg["syncProgress"] = body;
                    c.send(msg);
                    last_sent.insert(c.info.conn_id, (now, states));
                }
                drop(_active);
                drop(this);
                match wait {
                    Some(left) => tokio::time::sleep(left).await,
                    None => break,
                }
                // Coalesce the changes that arrived during the wait into this round.
                rx.borrow_and_update();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub fn clients(&self) -> Vec<ClientInfo> {
        let mut out: Vec<ClientInfo> = self
            .clients
            .lock()
            .expect("clients")
            .values()
            .map(|c| c.info.clone())
            .collect();
        out.sort_by_key(|c| c.conn_id);
        out
    }

    fn client(&self, conn: u64) -> Option<ClientHandle> {
        self.clients.lock().expect("clients").get(&conn).cloned()
    }

    fn all_clients(&self) -> Vec<ClientHandle> {
        self.clients
            .lock()
            .expect("clients")
            .values()
            .cloned()
            .collect()
    }

    fn bound_clients(&self, vault: &str) -> Vec<ClientHandle> {
        self.clients
            .lock()
            .expect("clients")
            .values()
            .filter(|c| c.bound(vault))
            .cloned()
            .collect()
    }

    /// Most recently connected client of `kind` bound to `vault` with capability `cap`.
    pub fn find_client(&self, vault: &str, kind: Option<&str>, cap: &str) -> Option<ClientHandle> {
        self.clients
            .lock()
            .expect("clients")
            .values()
            .filter(|c| {
                c.bound(vault) && c.has(cap) && kind.is_none_or(|k| c.info.client_kind == k)
            })
            .max_by_key(|c| c.info.conn_id)
            .cloned()
    }

    /// Client ids are exact, but peer names are case-insensitive. Include
    /// case variants here so routing can reject a local/remote collision.
    pub fn matching_command_clients(&self, vault: &str, name: &str) -> Vec<ClientHandle> {
        self.clients
            .lock()
            .expect("clients")
            .values()
            .filter(|c| {
                c.info.client_id.eq_ignore_ascii_case(name)
                    && c.bound(vault)
                    && (c.has("executor-commands") || c.has("tab-commands"))
            })
            .cloned()
            .collect()
    }

    /// Client ids attached now and bound to `vault`, whose tab snapshots stay current.
    pub fn tab_sync_devices(&self, vault: &str) -> HashSet<String> {
        self.clients
            .lock()
            .expect("clients")
            .values()
            .filter(|c| c.bound(vault) && c.has("tabs-sync"))
            .map(|c| c.info.client_id.clone())
            .collect()
    }

    pub(crate) fn protecting_client(&self, vault: &str, site: &str) -> Option<ClientHandle> {
        self.clients
            .lock()
            .expect("clients")
            .values()
            .filter(|c| {
                c.bound(vault)
                    && (c.has("executor-commands") || c.has("tab-commands"))
                    && c.protected_sites
                        .get(vault)
                        .is_some_and(|keys| keys.contains(site))
            })
            .max_by_key(|c| c.info.conn_id)
            .cloned()
    }

    /// Sites whose sign-in a connected browser found tied to this device.
    fn bound_sites(&self) -> std::collections::BTreeSet<String> {
        self.clients
            .lock()
            .expect("clients")
            .values()
            .flat_map(|c| c.protected_sites.values())
            .flat_map(|sites| sites.iter().cloned())
            .collect()
    }

    pub(crate) fn has_interactive_client(&self, vault: &str) -> bool {
        self.clients.lock().expect("clients").values().any(|c| {
            c.bound(vault) && matches!(c.info.client_kind.as_str(), "native" | "extension")
        })
    }

    fn refresh_sites(&self, vault: &str) {
        if let Some(node) = self.p2p.get() {
            node.refresh_protected_sites(vault);
        }
    }

    fn push_takeover(&self, t: &TakeoverNotice) {
        let mut msg = json!(t);
        msg["tag"] = json!("TakeoverRequested");
        for client in self.bound_clients(&t.vault_id) {
            client.send(msg.clone());
        }
    }

    fn push_ended(&self, vault: &str, id: &str, site: &str, reason: &str) {
        for client in self.bound_clients(vault) {
            client.send(json!({"tag":"TakeoverEnded", "takeoverId":id, "vaultId":vault, "siteKey":site, "reason":reason}));
        }
    }

    fn unregister(&self, conn: u64) {
        let removed = self.clients.lock().expect("clients").remove(&conn);
        if let Some(client) = removed {
            for vault in client.protected_sites.keys() {
                self.refresh_sites(vault);
            }
        }
        self.set_client_foreground(conn, None);
        self.cursors
            .lock()
            .expect("cursors")
            .retain(|(c, _, _), _| *c != conn);
        self.holders
            .lock()
            .expect("holders")
            .retain(|_, h| *h != Holder::Client(conn));
        // Dropping the senders fails in-flight flushes/commands to this client immediately.
        self.pending
            .lock()
            .expect("pending")
            .retain(|_, p| p.conn != conn);
    }

    fn detach_vault(&self, vault: &str) {
        let mut had_protected = false;
        self.clients.lock().expect("clients").retain(|_, client| {
            if !client.bound(vault) {
                return true;
            }
            if client.protected_sites.remove(vault).is_some() {
                had_protected = true;
            }
            client.info.vault_ids.retain(|id| id != vault);
            client.info.vault_bindings.retain(|b| b.vault_id != vault);
            let empty = client.info.vault_ids.is_empty();
            client.send(json!({
                "tag": "Error", "code": "vault_deleted", "vaultId": vault,
                "message": "The linked Identity was deleted.", "fatal": empty,
            }));
            !empty
        });
        if had_protected {
            self.refresh_sites(vault);
        }
        self.cursors
            .lock()
            .expect("cursors")
            .retain(|(_, id, _), _| id != vault);
        self.holders
            .lock()
            .expect("holders")
            .retain(|(id, _), _| id != vault);
        self.pending
            .lock()
            .expect("pending")
            .retain(|_, p| p.vault != vault);
    }

    fn await_reply(&self, conn: u64, vault: &str) -> (String, oneshot::Receiver<Value>) {
        let id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().expect("pending").insert(
            id.clone(),
            Pending {
                conn,
                vault: vault.to_owned(),
                tx,
            },
        );
        (id, rx)
    }

    fn resolve(&self, conn: u64, request_id: &str, msg: Value) {
        let mut pending = self.pending.lock().expect("pending");
        if pending.get(request_id).is_some_and(|p| p.conn == conn)
            && let Some(p) = pending.remove(request_id)
        {
            let _ = p.tx.send(msg);
        }
    }

    fn forget_pending(&self, request_id: &str) {
        self.pending.lock().expect("pending").remove(request_id);
    }

    async fn register(
        &self,
        hello: HelloMsg,
        tx: mpsc::UnboundedSender<Value>,
    ) -> Result<(ClientHandle, HelloMsg)> {
        ensure!(
            hello.protocol_version == PROTOCOL_VERSION,
            anyhow!("unsupported_protocol: daemon speaks protocolVersion {PROTOCOL_VERSION}")
        );
        let client_id =
            validate_client_id(&hello.client_id).map_err(|e| anyhow!("invalid_hello: {e}"))?;
        let kind = hello.client_kind.trim().to_ascii_lowercase();
        ensure!(
            !kind.is_empty()
                && kind.len() <= 32
                && kind.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
            anyhow!(
                "invalid_hello: clientKind must be a short identifier such as 'native' or 'extension'"
            )
        );
        let caps: HashSet<String> = hello.capabilities.iter().cloned().collect();
        let missing: Vec<&str> = CORE_CAPABILITIES
            .iter()
            .copied()
            .filter(|c| !caps.contains(*c))
            .collect();
        ensure!(
            missing.is_empty(),
            anyhow!("missing_capabilities: {}", missing.join(", "))
        );
        let accepted: Vec<String> = CORE_CAPABILITIES
            .iter()
            .chain(ADDITIVE_CAPABILITIES.iter())
            .filter(|c| caps.contains(**c))
            .map(|c| c.to_string())
            .collect();
        let default_vault = self.store.default_vault().await?;
        let mut bindings = hello.vault_bindings.clone();
        if bindings.is_empty() {
            bindings.push(VaultBinding {
                context_id: "default".into(),
                vault_id: default_vault.clone(),
                instance_id: None,
            });
        } else {
            for b in &mut bindings {
                if b.instance_id.is_none()
                    && (b.vault_id.is_empty() || b.vault_id == "default")
                    && !self.store.vault_exists(&b.vault_id)
                {
                    b.vault_id = default_vault.clone();
                }
            }
        }
        let mut vault_ids: Vec<String> = Vec::new();
        for b in &bindings {
            ensure!(
                self.store.vault_exists(&b.vault_id),
                RejectedBinding {
                    vault_id: b.vault_id.clone(),
                    code: "unknown_vault",
                    message: format!("vault '{}' does not exist on this device", b.vault_id),
                }
            );
            if let Some(expected) = &b.instance_id {
                ensure!(
                    self.store.keyring().get(&b.vault_id)?.instance_id() == *expected,
                    RejectedBinding {
                        vault_id: b.vault_id.clone(),
                        code: "vault_replaced",
                        message: "The linked Identity was replaced".into(),
                    }
                );
            }
            ensure!(
                !b.context_id.trim().is_empty() && b.context_id.len() <= 200,
                anyhow!("invalid_hello: contextId must be 1-200 chars")
            );
            if !vault_ids.contains(&b.vault_id) {
                vault_ids.push(b.vault_id.clone());
            }
        }
        ensure!(
            vault_ids.len() == 1 || caps.contains("multi-vault"),
            anyhow!(
                "multi_vault_required: binding several vaults requires the 'multi-vault' capability"
            )
        );
        if kind == "native" {
            for b in &bindings {
                self.store
                    .bind_context(b.context_id.clone(), b.vault_id.clone(), Principal::Control)
                    .await?;
            }
        }
        let device_name = hello
            .device_name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| client_id.clone());
        self.store
            .touch_device(
                client_id.clone(),
                Some(device_name.clone()),
                Some(kind.clone()),
            )
            .await?;
        let conn_id = self.next_conn.fetch_add(1, Ordering::Relaxed);
        let handle = ClientHandle {
            info: ClientInfo {
                conn_id,
                client_id,
                client_kind: kind,
                device_name,
                capabilities: accepted.clone(),
                vault_ids,
                vault_bindings: bindings,
                connected_at: now_ms(),
            },
            caps: Arc::new(accepted.into_iter().collect()),
            protected_sites: HashMap::new(),
            tx,
        };
        self.clients
            .lock()
            .expect("clients")
            .insert(conn_id, handle.clone());
        Ok((handle, hello))
    }

    async fn welcome(self: &Arc<Self>, c: &ClientHandle, hello: &HelloMsg) -> Result<()> {
        let vaults: Vec<Value> = self
            .store
            .list_vaults()
            .await?
            .into_iter()
            .map(|v| json!({ "vaultId": v.vault_id, "instanceId": v.instance_id, "name": v.name, "color": v.color }))
            .collect();
        c.send(json!({
            "tag": "Welcome",
            "protocolVersion": PROTOCOL_VERSION,
            "nodeId": self.store.node_id(),
            "deviceName": self.device_name,
            "vaults": vaults,
            "acceptedCapabilities": c.info.capabilities,
            "boundVaultIds": c.info.vault_ids,
            "connId": c.info.conn_id,
            "localSites": self.store.local_sites().keys(),
        }));
        self.databases.forget(&c.info.client_id);
        let known: HashMap<(String, String), (u64, String)> = hello
            .site_heads
            .iter()
            .map(|h| {
                (
                    (h.vault_id.clone(), h.site_key.clone()),
                    (h.epoch, h.node_id.clone()),
                )
            })
            .collect();
        let foreground = hello
            .foreground_site
            .as_ref()
            .filter(|f| c.bound(&f.vault_id))
            .and_then(|f| {
                crate::bundles::validate_site_key(&f.site_key)
                    .ok()
                    .map(|site| (f.vault_id.clone(), site))
            });
        if let Some(target) = &foreground {
            self.set_client_foreground(c.info.conn_id, Some(target.clone()));
        }
        for vault in &c.info.vault_ids {
            if c.has("site-bundles") {
                let mut heads = self.store.site_heads(vault.clone()).await?;
                // The site on screen goes first.
                if let Some((fg_vault, fg_site)) = &foreground
                    && fg_vault == vault
                    && let Some(at) = heads.iter().position(|h| &h.site_key == fg_site)
                {
                    let head = heads.remove(at);
                    heads.insert(0, head);
                }
                for head in heads {
                    // A browser with IndexedDB does not say which databases it has.
                    if !c.has("native-idb") && known.get(&(vault.clone(), head.site_key.clone()))
                        == Some(&(head.epoch, head.node_id.clone()))
                    {
                        continue;
                    }
                    self.deliver(c, vault, &head.site_key).await?;
                }
            }
            for kind in [ItemKind::Bookmarks, ItemKind::History] {
                if c.has(kind.name()) {
                    let cursor = hello
                        .cursors
                        .get(vault)
                        .and_then(|m| m.get(kind.name()))
                        .copied()
                        .unwrap_or(0);
                    self.cursors
                        .lock()
                        .expect("cursors")
                        .insert((c.info.conn_id, vault.clone(), kind), cursor);
                    self.sync_items(c, vault, kind, true).await?;
                }
            }
        }
        if c.has("space-metadata") {
            self.send_spaces(c).await?;
        }
        Ok(())
    }

    /// Sends the site's version to a browser. One that brings another IndexedDB replaces what
    /// pages wrote since the browser last offered theirs, so the browser is first asked to offer
    /// it. If both changed, the usual conflict rule decides and keeps the other version. A browser
    /// that can't answer gets the version without that database, and is asked again later.
    async fn deliver(self: &Arc<Self>, c: &ClientHandle, vault: &str, site: &str) -> Result<()> {
        let order = self.databases.order.lock().await;
        let Some((view, without, other)) = self.version_for(c, vault, site).await? else {
            return Ok(());
        };
        if !other {
            self.store.note_missing(&c.info.client_id, vault, site, without, &[]).await?;
            c.send(bundle_update(view));
            return Ok(());
        }
        drop(order);
        // Otherwise the one under way sends the newest version.
        if self.databases.start_delivery(c.info.conn_id, vault, site) {
            let (conn, client) = (c.info.conn_id, c.info.client_id.clone());
            let (vault, site) = (vault.to_string(), site.to_string());
            tokio::spawn(Self::deliver_databases(Arc::downgrade(self), conn, client, vault, site));
        }
        Ok(())
    }

    /// The site's version for `c`, without the databases it has or can't have now, the origins of
    /// the latter, and whether it brings another database.
    async fn version_for(
        &self,
        c: &ClientHandle,
        vault: &str,
        site: &str,
    ) -> Result<Option<(crate::bundles::SiteBundleView, Vec<String>, bool)>> {
        let version = self.store.bundle_for_browser(vault.to_string(), site.to_string()).await?;
        let Some((mut view, without)) = version else {
            return Ok(None);
        };
        // A site that stays on this device takes none, and some clients have no use for them.
        if !c.has("native-idb") || !c.has("flush") || self.store.local_sites().contains(site) {
            crate::site_databases::take_databases(&mut view);
            return Ok(Some((view, Vec::new(), false)));
        }
        let other = self.databases.leave_out_offered(&c.info.client_id, &mut view);
        Ok(Some((view, without, other)))
    }

    async fn deliver_databases(
        hub: std::sync::Weak<Self>,
        conn: u64,
        client: String,
        vault: String,
        site: String,
    ) {
        let mut pause = DATABASE_RETRY;
        loop {
            {
                let Some(hub) = hub.upgrade() else { return };
                let timeout = DATABASE_FLUSH_TIMEOUT;
                let flushed = hub.flush_client(conn, &vault, &site, timeout).await.flushed;
                hub.databases.end_delivery(conn, &vault, &site);
                let sent = match hub.send_databases(conn, &vault, &site, flushed).await {
                    Ok(Some(sent)) => sent,
                    Ok(None) => return,
                    Err(err) => return eprintln!("[sq:hub] sending a site failed: {err:#}"),
                };
                // The answer comes once the version is applied, and says whether that worked.
                if let Some((mark, sent)) = sent {
                    if hub.flush_client(conn, &vault, &site, timeout).await.flushed {
                        let _order = hub.databases.order.lock().await;
                        hub.databases.confirmed(&client, &vault, &site, sent);
                        if let Some(mark) = mark
                            && let Err(err) =
                                hub.store.databases_arrived(&client, &vault, &site, &mark).await
                        {
                            eprintln!("[sq:hub] noting a site's databases failed: {err:#}");
                        }
                        return;
                    }
                    // The browser first tries again itself.
                    pause = pause.max(Duration::from_secs(60));
                }
                if !hub.databases.start_waiting(conn, &vault, &site) {
                    return;
                }
            }
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(DATABASE_MAX_RETRY);
            let Some(hub) = hub.upgrade() else { return };
            hub.databases.end_waiting(conn, &vault, &site);
            let _active = hub.bindings.read().await;
            let Some(c) = hub.client(conn).filter(|c| c.bound(&vault)) else {
                return;
            };
            let needed = matches!(
                hub.version_for(&c, &vault, &site).await,
                Ok(Some((_, _, true)))
            );
            if !needed || !hub.databases.start_delivery(conn, &vault, &site) {
                return;
            }
        }
    }

    /// Sends the version with its databases if the browser `flushed` its own and `sq` has them,
    /// or else without. Returns what to confirm, if anything, and `None` if nothing is left to do.
    #[allow(clippy::type_complexity)]
    async fn send_databases(
        &self,
        conn: u64,
        vault: &str,
        site: &str,
        mut flushed: bool,
    ) -> Result<Option<Option<(Option<String>, Vec<(String, Value)>)>>> {
        let _active = self.bindings.read().await;
        let Some(c) = self.client(conn).filter(|c| c.bound(vault)) else {
            return Ok(None);
        };
        let client = &c.info.client_id;
        let _order = self.databases.order.lock().await;
        if flushed {
            flushed = self.store.keep_own_databases(client, vault, site).await?;
        }
        let Some((mut view, mut without, other)) = self.version_for(&c, vault, site).await? else {
            return Ok(None);
        };
        let mut sent = Vec::new();
        if flushed {
            sent = self.databases.sent(client, &view);
        } else {
            without.extend(crate::site_databases::take_databases(&mut view));
        }
        let mark = self.store.note_missing(client, vault, site, without, &sent).await?;
        if let Some(mark) = &mark {
            view.node_id = format!("{}:{mark}", view.node_id);
        }
        c.send(bundle_update(view));
        Ok(other.then(|| flushed.then_some((mark, sent))))
    }

    /// Sends every bookmark/history change newer than the client's cursor (minus its own writes).
    async fn sync_items(
        &self,
        c: &ClientHandle,
        vault: &str,
        kind: ItemKind,
        full: bool,
    ) -> Result<()> {
        let key = (c.info.conn_id, vault.to_string(), kind);
        let mut cursor = self
            .cursors
            .lock()
            .expect("cursors")
            .get(&key)
            .copied()
            .unwrap_or(0);
        let tag = match kind {
            ItemKind::Bookmarks => "BookmarksSync",
            ItemKind::History => "HistorySync",
        };
        let mut first = true;
        loop {
            let page = self
                .store
                .items_since(
                    vault.to_string(),
                    kind,
                    cursor,
                    Some(c.info.client_id.clone()),
                    1000,
                )
                .await?;
            cursor = page.cursor;
            if !page.items.is_empty() || !page.deletes.is_empty() || (full && first) {
                c.send(json!({
                    "tag": tag,
                    "vaultId": vault,
                    "cursor": page.cursor,
                    "full": full && first,
                    "more": page.more,
                    "items": page.items,
                    "deletes": page.deletes,
                }));
            }
            first = false;
            if !page.more {
                break;
            }
        }
        self.cursors.lock().expect("cursors").insert(key, cursor);
        Ok(())
    }

    async fn send_spaces(&self, c: &ClientHandle) -> Result<()> {
        let (version, spaces) = self.store.list_spaces(c.info.vault_ids.clone()).await?;
        c.send(json!({ "tag": "SpaceMetadataSync", "version": version, "spaces": spaces }));
        Ok(())
    }

    async fn fan_out(self: Arc<Self>) {
        let mut rx = self.store.subscribe_events();
        loop {
            let event = match rx.recv().await {
                Ok(ev) => ev,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            };
            if let Err(err) = self.dispatch(event).await {
                eprintln!("[sq:hub] fan-out error: {err:#}");
            }
        }
    }

    async fn dispatch(self: &Arc<Self>, event: StoreEvent) -> Result<()> {
        let _active = self.bindings.read().await;
        match event {
            StoreEvent::BundleApplied {
                vault_id,
                site_key,
                source,
                ..
            } => {
                if let Source::Remote { origin_node } = &source {
                    self.holders.lock().expect("holders").insert(
                        (vault_id.clone(), site_key.clone()),
                        Holder::Peer(origin_node.clone()),
                    );
                }
                let targets: Vec<ClientHandle> = self
                    .bound_clients(&vault_id)
                    .into_iter()
                    .filter(|c| {
                        c.has("site-bundles")
                            && source
                                != (Source::Client {
                                    conn_id: c.info.conn_id,
                                })
                    })
                    .collect();
                for c in targets {
                    self.deliver(&c, &vault_id, &site_key).await?;
                }
            }
            StoreEvent::ConflictDetected {
                conflict_id,
                vault_id,
                site_key,
                winner_epoch,
                winner_node_id,
                loser_epoch,
                loser_node_id,
                ..
            } => {
                let msg = json!({
                    "tag": "SiteConflictDetected",
                    "conflictId": conflict_id,
                    "vaultId": vault_id,
                    "siteKey": site_key,
                    "winnerEpoch": winner_epoch,
                    "loserEpoch": loser_epoch,
                    "winnerNodeId": winner_node_id,
                    "loserNodeId": loser_node_id,
                });
                for c in self.bound_clients(&vault_id) {
                    c.send(msg.clone());
                }
            }
            StoreEvent::ItemsChanged { vault_id, kind, .. } => {
                for c in self.bound_clients(&vault_id) {
                    if c.has(kind.name()) {
                        self.sync_items(&c, &vault_id, kind, false).await?;
                    }
                }
            }
            StoreEvent::VaultsChanged => {
                let vaults: Vec<Value> = self
                    .store
                    .list_vaults()
                    .await?
                    .into_iter()
                    .map(|v| json!({ "vaultId": v.vault_id, "name": v.name, "color": v.color }))
                    .collect();
                let msg = json!({ "tag": "VaultsChanged", "vaults": vaults });
                for c in self.all_clients() {
                    c.send(msg.clone());
                }
            }
            StoreEvent::LocalSitesChanged { .. } => {
                let msg = json!({
                    "tag": "LocalSites",
                    "sites": self.store.local_sites().keys(),
                });
                for c in self.all_clients() {
                    if c.info.client_kind == "native" {
                        c.send(msg.clone());
                        c.send(json!({ "tag": "HostingStatusChanged" }));
                    }
                }
            }
            StoreEvent::PeersChanged => {
                for c in self
                    .all_clients()
                    .into_iter()
                    .filter(|c| matches!(c.info.client_kind.as_str(), "native" | "ios"))
                {
                    c.send(json!({ "tag": "HostingStatusChanged" }));
                }
            }
            StoreEvent::AgentAccessChanged { review_request_id } => {
                let mut msg = json!({ "tag": "AgentAccessChanged" });
                if let Some(id) = review_request_id {
                    msg["reviewRequestId"] = json!(id);
                }
                for c in self
                    .all_clients()
                    .into_iter()
                    .filter(|c| c.info.client_kind == "native")
                {
                    c.send(msg.clone());
                }
            }
            StoreEvent::SpacesChanged { vault_id, .. } => {
                for c in self.bound_clients(&vault_id) {
                    if c.has("space-metadata") {
                        self.send_spaces(&c).await?;
                    }
                }
            }
        }
        Ok(())
    }

    /// Cooperative flush-and-handoff: before `requester` takes over `(vault, site)`, the current
    /// live writer (a local client or a connected peer) is asked to flush, bounded by 2s. Offline
    /// or slow writers never block the requester (optimistic fallback).
    pub async fn activate(&self, vault: &str, site: &str, requester: Requester) -> ActivateResult {
        let key = (vault.to_string(), site.to_string());
        let holder = self.holders.lock().expect("holders").get(&key).cloned();
        let result = match holder {
            Some(h) if h == requester.holder() => ActivateResult {
                flushed: false,
                flushed_by: None,
            },
            Some(Holder::Client(conn)) => {
                self.flush_client(conn, vault, site, FLUSH_TIMEOUT).await
            },
            Some(Holder::Peer(node)) if !matches!(requester, Requester::Peer(_)) => {
                self.flush_peer(&node, vault, site).await
            }
            _ => ActivateResult {
                flushed: false,
                flushed_by: None,
            },
        };
        self.holders
            .lock()
            .expect("holders")
            .insert(key, requester.holder());
        result
    }

    async fn flush_client(
        &self,
        conn: u64,
        vault: &str,
        site: &str,
        timeout: Duration,
    ) -> ActivateResult {
        let Some(c) = self
            .client(conn)
            .filter(|c| c.bound(vault) && c.has("flush"))
        else {
            return ActivateResult {
                flushed: false,
                flushed_by: None,
            };
        };
        let (request_id, rx) = self.await_reply(conn, vault);
        c.send(json!({ "tag": "FlushRequest", "requestId": request_id, "vaultId": vault, "siteKey": site }));
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(ack)) => ActivateResult {
                flushed: ack["flushed"].as_bool().unwrap_or(false),
                flushed_by: Some(c.info.client_id.clone()),
            },
            _ => {
                self.forget_pending(&request_id);
                ActivateResult {
                    flushed: false,
                    flushed_by: None,
                }
            }
        }
    }

    async fn flush_peer(&self, node: &str, vault: &str, site: &str) -> ActivateResult {
        let Some(p2p) = self.p2p.get().cloned() else {
            return ActivateResult {
                flushed: false,
                flushed_by: None,
            };
        };
        if !p2p.is_connected(node).await {
            return ActivateResult {
                flushed: false,
                flushed_by: None,
            };
        }
        let deadline = tokio::time::Instant::now() + FLUSH_TIMEOUT;
        let mut events = self.store.subscribe_events();
        let Ok(ack) = p2p.request_flush(node, vault, site, FLUSH_TIMEOUT).await else {
            return ActivateResult {
                flushed: false,
                flushed_by: None,
            };
        };
        // The peer's flushed version travels as an op on the same session; wait (within the
        // remaining budget) until it is our head.
        if let Some((epoch, node_id)) = ack.head {
            let target = Stamp { epoch, node_id };
            loop {
                let head = self.site_head(vault, site).await;
                if head.as_ref().is_some_and(|h| *h >= target) {
                    break;
                }
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero()
                    || tokio::time::timeout(remaining, events.recv())
                        .await
                        .is_err()
                {
                    break;
                }
            }
        }
        ActivateResult {
            flushed: ack.flushed,
            flushed_by: Some(node.to_string()),
        }
    }

    async fn site_head(&self, vault: &str, site: &str) -> Option<Stamp> {
        self.store
            .site_heads(vault.to_string())
            .await
            .ok()?
            .into_iter()
            .find(|h| h.site_key == site)
            .map(|h| Stamp {
                epoch: h.epoch,
                node_id: h.node_id,
            })
    }

    /// Sends a `CommandRequest` to a live client and waits for its `CommandResponse`.
    pub async fn command(
        &self,
        c: &ClientHandle,
        vault: &str,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        let active = self.bindings.read().await;
        ensure!(
            self.client(c.info.conn_id)
                .is_some_and(|current| current.bound(vault)),
            forbidden("Client is no longer bound to this Identity")
        );
        let (request_id, rx) = self.await_reply(c.info.conn_id, vault);
        let mut msg = json!({
            "tag": "CommandRequest",
            "requestId": request_id,
            "vaultId": vault,
            "method": method,
            "params": params,
        });
        if let Some(ctx) = c.context_for(vault) {
            msg["contextId"] = json!(ctx);
        }
        c.send(msg);
        drop(active);
        match tokio::time::timeout(COMMAND_TIMEOUT, rx).await {
            Ok(Ok(resp)) => {
                if resp["ok"].as_bool().unwrap_or(false) {
                    Ok(resp.get("result").cloned().unwrap_or(Value::Null))
                } else {
                    let err = &resp["error"];
                    let text = err
                        .as_str()
                        .map(ToOwned::to_owned)
                        .or_else(|| {
                            err.get("message")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        })
                        .unwrap_or_else(|| "Client command failed".into());
                    Err(http_err(
                        StatusCode::BAD_GATEWAY,
                        format!("{} ({}): {text}", c.info.client_kind, c.info.client_id),
                    ))
                }
            }
            Ok(Err(_)) => Err(http_err(
                StatusCode::BAD_GATEWAY,
                format!("Client {} disconnected before answering", c.info.client_id),
            )),
            Err(_) => {
                self.forget_pending(&request_id);
                Err(http_err(
                    StatusCode::GATEWAY_TIMEOUT,
                    format!(
                        "Client {} did not answer within {}s",
                        c.info.client_id,
                        COMMAND_TIMEOUT.as_secs()
                    ),
                ))
            }
        }
    }

    async fn handle(self: &Arc<Self>, c: &ClientHandle, raw: Value) -> Result<()> {
        let tag = raw
            .get("tag")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let request_id = raw
            .get("requestId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        if !CLIENT_TAGS.contains(&tag.as_str()) {
            c.send(error_msg(
                "unknown_message",
                format!("Unknown message tag '{tag}'"),
                request_id.as_deref(),
            ));
            return Ok(());
        }
        if tag == "Hello" {
            c.send(error_msg(
                "already_hello",
                "Hello was already received",
                request_id.as_deref(),
            ));
            return Ok(());
        }
        let msg: ClientMsg = match serde_json::from_value(raw) {
            Ok(m) => m,
            Err(err) => {
                c.send(error_msg(
                    "invalid_message",
                    format!("{tag}: {err}"),
                    request_id.as_deref(),
                ));
                return Ok(());
            }
        };
        if let Err(err) = self.handle_msg(c, msg).await {
            let (status, message) = api_err(err);
            let code = match status {
                StatusCode::FORBIDDEN => "forbidden",
                StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => "invalid_message",
                StatusCode::NOT_FOUND => "not_found",
                StatusCode::CONFLICT => "conflict",
                _ => "internal_error",
            };
            c.send(error_msg(code, message, request_id.as_deref()));
        }
        Ok(())
    }

    fn require_vault(&self, c: &ClientHandle, vault: &str, cap: &str) -> Result<()> {
        ensure!(
            c.bound(vault),
            forbidden(format!("Client is not bound to vault '{vault}'"))
        );
        ensure!(
            c.has(cap),
            forbidden(format!("Capability '{cap}' was not negotiated"))
        );
        Ok(())
    }

    async fn handle_msg(self: &Arc<Self>, c: &ClientHandle, msg: ClientMsg) -> Result<()> {
        let source = Source::Client {
            conn_id: c.info.conn_id,
        };
        match msg {
            ClientMsg::ProtectedSites { vault_id, sites } => {
                ensure!(
                    c.bound(&vault_id),
                    forbidden("Client is not bound to this vault")
                );
                let keys = sites
                    .iter()
                    .filter_map(|s| crate::sync::site_key(s))
                    .collect();
                if let Some(client) = self
                    .clients
                    .lock()
                    .expect("clients")
                    .get_mut(&c.info.conn_id)
                {
                    client
                        .protected_sites
                        .insert(vault_id.clone(), Arc::new(keys));
                }
                self.refresh_sites(&vault_id);
            }
            ClientMsg::SiteBundlePush {
                vault_id,
                site_key,
                base_epoch,
                base_node_id,
                preserve_origins,
                preserve_session_cookies,
                cookies,
                mut origins,
                opfs_manifests,
                request_id,
            } => {
                self.require_vault(c, &vault_id, "site-bundles")?;
                let (base_node_id, mark) = crate::site_databases::split_mark(&base_node_id);
                if preserve_origins {
                    self.require_vault(c, &vault_id, "cookie-snapshots")?;
                }
                if !preserve_session_cookies.is_empty() {
                    self.require_vault(c, &vault_id, "session-cookie-preservation")?;
                }
                let base = if base_epoch == 0 {
                    Stamp::root()
                } else {
                    Stamp {
                        epoch: base_epoch,
                        node_id: base_node_id.to_string(),
                    }
                };
                let order = self.databases.order.lock().await;
                let client = &c.info.client_id;
                if let Some(mark) = mark {
                    self.store.databases_arrived(client, &vault_id, &site_key, mark).await?;
                }
                if origins.iter().any(|o| o.native_indexed_db.is_some()) {
                    let head = self
                        .store
                        .bundle_view(vault_id.clone(), site_key.clone())
                        .await?
                        .filter(|h| h.epoch == base.epoch && h.node_id == base.node_id);
                    let before =
                        self.store.missing_databases(client, &vault_id, &site_key).await?;
                    let mut missing = before.clone();
                    self.databases.offered(
                        client,
                        &vault_id,
                        &site_key,
                        head.as_ref(),
                        &mut missing,
                        &mut origins,
                    );
                    if missing != before {
                        self.store
                            .save_missing_databases(client, &vault_id, &site_key, missing)
                            .await?;
                    }
                }
                let outcome = self
                    .store
                    .push_client_bundle(
                        vault_id.clone(),
                        site_key.clone(),
                        base,
                        ClientBundle {
                            preserve_origins,
                            preserve_session_cookies,
                            cookies,
                            origins,
                            opfs_manifests,
                        },
                        c.info.client_id.clone(),
                        source,
                    )
                    .await?;
                drop(order);
                self.holders.lock().expect("holders").insert(
                    (vault_id.clone(), outcome.site_key.clone()),
                    Holder::Client(c.info.conn_id),
                );
                let mut applied = json!({
                    "tag": "SiteBundleApplied",
                    "vaultId": vault_id,
                    "siteKey": outcome.site_key,
                    "epoch": outcome.epoch,
                    "nodeId": outcome.node_id,
                    "applied": outcome.applied,
                });
                if let Some(id) = &outcome.conflict_id {
                    applied["conflictId"] = json!(id);
                }
                c.send(with_request_id(applied, &request_id));
                if !outcome.applied {
                    self.deliver(c, &vault_id, &outcome.site_key).await?;
                }
            }
            ClientMsg::SiteActivate {
                vault_id,
                site_key,
                request_id,
            } => {
                self.require_vault(c, &vault_id, "site-bundles")?;
                let site = crate::bundles::validate_site_key(&site_key)?;
                self.set_client_foreground(c.info.conn_id, Some((vault_id.clone(), site.clone())));
                // Run the (up to 2s) handoff off the reader loop so this client's own FlushAcks
                // and pushes keep flowing while it waits on another writer.
                let hub = self.clone();
                let c = c.clone();
                tokio::spawn(async move {
                    let _active = hub.bindings.read().await;
                    if !hub
                        .client(c.info.conn_id)
                        .is_some_and(|current| current.bound(&vault_id))
                    {
                        return;
                    }
                    let result = hub
                        .activate(&vault_id, &site, Requester::Client(c.info.conn_id))
                        .await;
                    c.send(with_request_id(
                        json!({
                            "tag": "SiteActivated",
                            "vaultId": vault_id,
                            "siteKey": site,
                            "flushed": result.flushed,
                            "flushedBy": result.flushed_by,
                        }),
                        &request_id,
                    ));
                    if let Err(err) = hub.deliver(&c, &vault_id, &site).await {
                        c.send(error_msg(
                            "internal_error",
                            format!("{err:#}"),
                            request_id.as_deref(),
                        ));
                    }
                });
            }
            ClientMsg::FlushAck {
                request_id,
                flushed,
            } => {
                self.resolve(c.info.conn_id, &request_id, json!({ "flushed": flushed }));
            }
            ClientMsg::BookmarksDelta {
                vault_id,
                mut upserts,
                deletes,
                roots,
                request_id,
            } => {
                self.require_vault(c, &vault_id, "bookmarks")?;
                if upserts.is_empty()
                    && let Some(roots) = roots
                {
                    flatten_bookmark_roots(&roots, None, &mut upserts);
                }
                let receipt = self
                    .store
                    .apply_bookmarks_delta(
                        vault_id.clone(),
                        c.info.client_id.clone(),
                        upserts,
                        deletes.into_iter().map(ItemRef::into_id).collect(),
                    )
                    .await?;
                c.send(with_request_id(
                    json!({ "tag": "Ack", "for": "BookmarksDelta", "vaultId": vault_id, "upserted": receipt.upserted, "deleted": receipt.deleted }),
                    &request_id,
                ));
            }
            ClientMsg::HistoryDelta {
                vault_id,
                upserts,
                deletes,
                request_id,
            } => {
                self.require_vault(c, &vault_id, "history")?;
                let receipt = self
                    .store
                    .apply_history_delta(
                        vault_id.clone(),
                        c.info.client_id.clone(),
                        upserts,
                        deletes.into_iter().map(ItemRef::into_id).collect(),
                    )
                    .await?;
                c.send(with_request_id(
                    json!({ "tag": "Ack", "for": "HistoryDelta", "vaultId": vault_id, "upserted": receipt.upserted, "deleted": receipt.deleted }),
                    &request_id,
                ));
            }
            ClientMsg::SpaceMetadataUpdate { spaces, request_id } => {
                ensure!(
                    c.has("space-metadata"),
                    forbidden("Capability 'space-metadata' was not negotiated")
                );
                let changed = self
                    .store
                    .put_spaces(spaces, Some(c.info.vault_ids.clone()))
                    .await?;
                c.send(with_request_id(
                    json!({ "tag": "Ack", "for": "SpaceMetadataUpdate", "changed": changed }),
                    &request_id,
                ));
            }
            ClientMsg::TabsSnapshot { vault_id, tabs } => {
                ensure!(
                    c.bound(&vault_id),
                    forbidden(format!("Client is not bound to vault '{vault_id}'"))
                );
                let active_sites: Vec<String> = tabs
                    .iter()
                    .filter(|t| c.has("site-bundles") && t["active"].as_bool().unwrap_or(false))
                    .filter_map(|t| t["url"].as_str())
                    .filter_map(crate::sync::site_key)
                    .collect();
                self.store
                    .write_client_tabs(vault_id.clone(), c.info.client_id.clone(), tabs)
                    .await?;
                if let Some(site) = active_sites.first() {
                    self.set_client_foreground(
                        c.info.conn_id,
                        Some((vault_id.clone(), site.clone())),
                    );
                }
                for site in active_sites {
                    let result = self
                        .activate(&vault_id, &site, Requester::Client(c.info.conn_id))
                        .await;
                    if result.flushed {
                        self.deliver(c, &vault_id, &site).await?;
                    }
                }
            }
            ClientMsg::CommandResponse {
                request_id,
                ok,
                result,
                error,
            } => {
                self.resolve(
                    c.info.conn_id,
                    &request_id,
                    json!({ "ok": ok, "result": result, "error": error }),
                );
            }
            ClientMsg::Ping { request_id } => {
                c.send(with_request_id(json!({ "tag": "Pong" }), &request_id));
            }
        }
        Ok(())
    }
}

/// The part of a progress snapshot a client bound to `bound` vaults may see.
fn progress_view(
    snapshot: &SyncProgressSnapshot,
    bound: impl Fn(&str) -> bool,
) -> SyncProgressSnapshot {
    SyncProgressSnapshot {
        generated_at: snapshot.generated_at,
        spaces: snapshot
            .spaces
            .iter()
            .filter(|s| bound(&s.vault_id))
            .cloned()
            .collect(),
        peers: snapshot
            .peers
            .iter()
            .filter_map(|p| {
                let spaces: Vec<_> = p
                    .spaces
                    .iter()
                    .filter(|s| bound(&s.vault_id))
                    .cloned()
                    .collect();
                (!spaces.is_empty()).then(|| {
                    PeerSyncSnapshot::new(
                        p.device_id.clone(),
                        p.name.clone(),
                        p.state != SyncState::Offline,
                        spaces,
                    )
                })
            })
            .collect(),
    }
}

pub async fn client_ws(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    ws.max_message_size(256 * 1024 * 1024)
        .max_frame_size(256 * 1024 * 1024)
        .on_upgrade(move |socket| run_client(state, socket))
}

async fn run_client(state: AppState, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            let fatal = msg["fatal"].as_bool().unwrap_or(false);
            if sink
                .send(WsMessage::Text(msg.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
            if fatal {
                break;
            }
        }
        let _ = sink.close().await;
    });

    let hello = tokio::time::timeout(Duration::from_secs(15), async {
        while let Some(Ok(frame)) = stream.next().await {
            if let WsMessage::Text(text) = frame {
                return serde_json::from_str::<Value>(&text).ok();
            }
            if matches!(frame, WsMessage::Close(_)) {
                return None;
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    let hello = match hello.map(|v| {
        if v["tag"] == "Hello" {
            serde_json::from_value::<HelloMsg>(v).map_err(|e| anyhow!("invalid_hello: {e}"))
        } else {
            Err(anyhow!("hello_required: the first message must be Hello"))
        }
    }) {
        Some(Ok(h)) => h,
        Some(Err(err)) => {
            let _ = tx.send(fatal_error(&err));
            drop(tx);
            let _ = writer.await;
            return;
        }
        None => {
            drop(tx);
            let _ = writer.await;
            return;
        }
    };
    let active = state.hub.bindings.read().await;
    let (client, hello) = match state.hub.register(hello, tx.clone()).await {
        Ok(ok) => ok,
        Err(err) => {
            let _ = tx.send(fatal_error(&err));
            drop(tx);
            let _ = writer.await;
            return;
        }
    };
    if let Err(err) = state.hub.welcome(&client, &hello).await {
        let _ = tx.send(error_msg("internal_error", format!("{err:#}"), None));
    }
    drop(active);
    while let Some(Ok(frame)) = stream.next().await {
        match frame {
            WsMessage::Text(text) => match serde_json::from_str::<Value>(&text) {
                Ok(v) => {
                    let _active = state.hub.bindings.read().await;
                    let Some(current) = state.hub.client(client.info.conn_id) else {
                        break;
                    };
                    let _ = state.hub.handle(&current, v).await;
                }
                Err(err) => client.send(error_msg("invalid_json", err.to_string(), None)),
            },
            WsMessage::Close(_) => break,
            _ => {}
        }
    }
    state.hub.unregister(client.info.conn_id);
    drop(client);
    drop(tx);
    let _ = writer.await;
}

fn fatal_error(err: &anyhow::Error) -> Value {
    // Clients with several Spaces can retry without the rejected Identity.
    if let Some(binding) = err.downcast_ref::<RejectedBinding>() {
        return json!({
            "tag": "Error", "code": binding.code, "message": binding.message,
            "vaultId": binding.vault_id, "fatal": true,
        });
    }
    let text = format!("{err:#}");
    let (code, message) = text
        .split_once(": ")
        .filter(|(code, _)| code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
        .map(|(c, m)| (c.to_string(), m.to_string()))
        .unwrap_or(("invalid_hello".to_string(), text.clone()));
    let mut v = error_msg(&code, message, None);
    v["fatal"] = json!(true);
    v
}

/// Serves peers' FlushOrigin and Command requests.
pub struct PeerServices(pub AppState);

#[cfg(not(target_os = "ios"))]
impl crate::browser::BrowserObserver for Hub {
    fn sites_changed(&self, vault: &str) {
        self.refresh_sites(vault);
    }

    fn takeover_ended(&self, t: &crate::browser::Takeover) {
        let reason = if t.expires_at <= now_ms() {
            "expired"
        } else {
            "finished"
        };
        if let Some(node) = self.p2p.get() {
            node.broadcast_takeover_ended(&t.vault_id, &t.id, &t.site_key, reason);
        }
        self.push_ended(&t.vault_id, &t.id, &t.site_key, reason);
    }
}

impl P2pHandler for PeerServices {
    fn protected_sites(&self, vault: &str) -> (Vec<String>, Vec<String>) {
        let mut fetchable = std::collections::BTreeSet::new();
        #[cfg(not(target_os = "ios"))]
        fetchable.extend(
            self.0
                .browser
                .vault(vault)
                .protected_sites()
                .into_iter()
                .map(|s| s.site_key),
        );
        let mut sites = fetchable.clone();
        for c in self.0.hub.clients.lock().expect("clients").values() {
            if let Some(keys) = c.protected_sites.get(vault) {
                sites.extend(keys.iter().cloned());
            }
        }
        (sites.into_iter().collect(), fetchable.into_iter().collect())
    }

    fn takeover_requested(&self, notice: &TakeoverNotice) {
        self.0.hub.push_takeover(notice);
    }

    fn takeover_ended(&self, vault: &str, id: &str, site: &str, reason: &str) {
        self.0.hub.push_ended(vault, id, site, reason);
    }

    fn takeover_vault(&self, _id: &str) -> Option<String> {
        #[cfg(not(target_os = "ios"))]
        return self.0.browser.takeover(_id).map(|t| t.vault_id);
        #[cfg(target_os = "ios")]
        None
    }

    fn finish_takeover(&self, _id: String, _token: String) -> BoxFuture<'static, FinishReply> {
        #[cfg(not(target_os = "ios"))]
        return Box::pin(finish_local(self.0.clone(), _id, Some(_token)));
        #[cfg(target_os = "ios")]
        Box::pin(async { (404, None, None) })
    }

    fn view_takeover(&self, _id: String, _streams: ViewStream) -> BoxFuture<'static, ()> {
        #[cfg(not(target_os = "ios"))]
        return Box::pin(serve_view(self.0.clone(), _id, Viewer::Peer(_streams)));
        #[cfg(target_os = "ios")]
        Box::pin(async {})
    }

    fn local_flush(
        &self,
        peer: String,
        vault: String,
        site: String,
    ) -> BoxFuture<'static, PeerFlush> {
        let state = self.0.clone();
        Box::pin(async move {
            let result = state
                .hub
                .activate(&vault, &site, Requester::Peer(peer))
                .await;
            let head = state
                .hub
                .site_head(&vault, &site)
                .await
                .map(|s| (s.epoch, s.node_id));
            PeerFlush {
                flushed: result.flushed,
                head,
            }
        })
    }

    #[cfg(target_os = "ios")]
    fn run_command(
        &self,
        _: String,
        _: String,
        _: String,
        _: Value,
    ) -> BoxFuture<'static, Result<Value>> {
        Box::pin(async { Err(forbidden("Remote browser commands are unavailable on iOS")) })
    }

    #[cfg(not(target_os = "ios"))]
    fn run_command(
        &self,
        _peer: String,
        vault: String,
        tool: String,
        args: Value,
    ) -> BoxFuture<'static, Result<Value>> {
        let state = self.0.clone();
        Box::pin(async move {
            ensure!(
                crate::tools::PEER_TOOLS.contains(&tool.as_str()),
                forbidden(format!(
                    "Paired devices may only run browser tab tools, not {tool}"
                ))
            );
            let mut args = if args.is_null() { json!({}) } else { args };
            if let Some(obj) = args.as_object_mut() {
                obj.insert("vault".into(), json!(vault));
                // The device names the browser here (its `peerTarget`) and may forbid fallbacks.
                let strict = obj.get("strict").and_then(Value::as_bool).unwrap_or(false);
                let target = crate::tools::peer_command_target(
                    obj.get("target"),
                    strict,
                    state.sidecar,
                    &tool,
                )?;
                obj.insert("target".into(), json!(target));
                obj.remove("peerTarget");
            }
            crate::tools::call_tool(&state, &Principal::Peer { vault }, &tool, args).await
        })
    }
}

// ---------------------------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------------------------

type ApiResult<T> = Result<T, ApiError>;

fn ok() -> Json<Value> {
    Json(json!({ "ok": true }))
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "protocolVersion": PROTOCOL_VERSION, "authRequired": true }))
}

pub async fn status_json(state: &AppState, principal: &Principal) -> Result<Value> {
    let vaults: Vec<_> = state
        .store
        .list_vaults()
        .await?
        .into_iter()
        .filter(|v| principal.allows(&v.vault_id))
        .collect();
    let (p2p, clients) = state.visible_devices(principal).await;
    let mut sync = Vec::new();
    for v in &vaults {
        let mut summary = state.store.summary(v.vault_id.clone()).await?;
        if !principal.is_admin() {
            // Historical device rows have no Identity. Only a current binding
            // establishes that this device belongs in a scoped summary.
            summary.devices.retain(|device| {
                clients.iter().any(|client| {
                    client.client_id == device.device && client.vault_ids.contains(&v.vault_id)
                })
            });
        }
        sync.push(summary);
    }
    #[cfg(target_os = "ios")]
    let (headed, browsers, dbsc) = (false, Vec::<Value>::new(), Value::Null);
    #[cfg(not(target_os = "ios"))]
    let dbsc = {
        for vault in &vaults {
            state.browser.load_protected_profile(&vault.vault_id);
        }
        let capability = state.browser.dbsc_capability();
        json!({
            "platform": capability.platform,
            "supported": capability.supported,
            "tier": capability.tier,
            "note": capability.note,
        })
    };
    #[cfg(not(target_os = "ios"))]
    let headed = state.browser.headed();
    #[cfg(not(target_os = "ios"))]
    let browsers: Vec<_> = state
        .browser
        .statuses()
        .await
        .into_iter()
        .filter(|b| principal.allows(&b.vault_id))
        .collect();
    // Counters and states only: per-site rows stay in `/v1/sync/progress`.
    let sync_progress = state
        .p2p
        .sync_progress(&|v| principal.allows(v), false)
        .await;
    Ok(json!({
        "ok": true,
        "protocolVersion": PROTOCOL_VERSION,
        "version": env!("CARGO_PKG_VERSION"),
        "nodeId": state.p2p.node_id(),
        "deviceName": state.p2p.name(),
        "sidecar": state.sidecar,
        "port": state.port,
        "startedAt": state.started_at,
        "headed": headed,
        "vaults": vaults,
        "clients": clients,
        "browsers": browsers,
        "dbsc": dbsc,
        "sync": sync,
        "p2p": p2p,
        "syncProgress": sync_progress,
    }))
}

async fn v1_status(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    status_json(&state, &Principal::Control)
        .await
        .map(Json)
        .map_err(api_err)
}

fn short_addr(addr_json: &str, node_id: &str) -> String {
    serde_json::from_str::<iroh::EndpointAddr>(addr_json)
        .ok()
        .and_then(|a| {
            a.addrs
                .iter()
                .find_map(|t| match t {
                    iroh::TransportAddr::Ip(sa) => Some(sa.to_string()),
                    _ => None,
                })
                .or_else(|| a.addrs.iter().next().map(|t| format!("{t:?}")))
        })
        .unwrap_or_else(|| node_id.to_string())
}

fn peer_role(peer: &crate::p2p::PeerStatus) -> &'static str {
    if peer.role == "interactive" {
        "interactive"
    } else {
        "headless"
    }
}

async fn hosting_status(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let node_id = state.p2p.node_id();
    let online = state.p2p.online();
    let (pairing_active, pairing_code_id, revision) =
        state.store.pairing_state().await.map_err(api_err)?;
    let enabled = state
        .store
        .hosting_enabled(state.sidecar)
        .await
        .map_err(api_err)?;
    let peers = state.p2p.peers().await.map_err(api_err)?;
    let live: Vec<_> = peers.iter().filter(|p| !p.revoked).collect();
    let mut status = json!({
        "enabled": enabled,
        "running": state.p2p.is_enabled(),
        "deviceId": node_id,
        "localBackendRunning": true,
        "mcpPort": state.port,
        "crashes": 0,
        "lastStartedAt": state.started_at,
        "transportReady": online,
        "cookieEncryptionAvailable": true,
        "pairingActive": pairing_active,
        "pairingRevision": revision,
        "pairedDevices": live.iter().map(|p| json!({
            "deviceId": p.node_id,
            "name": p.name,
            "address": short_addr(&p.addr_json, &p.node_id),
            "role": peer_role(p),
            "vaultIds": p.vault_ids,
            "online": p.connected,
            "lastSeenAt": p.last_seen_at,
        })).collect::<Vec<_>>(),
        // Only peers with a live connection; `pairedDevices` lists every paired device.
        "connectedDevices": live.iter().filter(|p| p.connected).map(|p| json!({
            "deviceId": p.node_id,
            "name": p.name,
            "role": peer_role(p),
            "online": true,
            "lastSeenAt": p.last_seen_at,
        })).collect::<Vec<_>>(),
        "restoreRequired": live.iter().any(|p| p.paused),
        "remoteOnline": live.iter().any(|p| p.connected),
        "nodeId": node_id,
        "irohOnline": online,
        "localSites": state.store.local_sites(),
        "boundSites": state.hub.bound_sites(),
    });
    if let Some(id) = pairing_code_id {
        status["pairingCodeId"] = json!(id);
    }
    status["syncProgress"] = json!(state.p2p.sync_progress(&|_| true, false).await);
    Ok(Json(status))
}

#[derive(Deserialize)]
struct EnabledBody {
    enabled: bool,
}

async fn hosting_enabled(
    State(state): State<AppState>,
    Json(body): Json<EnabledBody>,
) -> ApiResult<Json<Value>> {
    state.p2p.set_enabled(body.enabled).await.map_err(api_err)?;
    Ok(ok())
}

#[derive(Deserialize)]
struct LocalSitesBody {
    #[serde(default)]
    google: Option<bool>,
    #[serde(default)]
    sites: Option<std::collections::BTreeSet<String>>,
}

/// Chooses the sites whose sign-in stays on this device. A missing field keeps its value.
async fn hosting_local_sites(
    State(state): State<AppState>,
    Json(body): Json<LocalSitesBody>,
) -> ApiResult<Json<Value>> {
    let mut next = state.store.local_sites();
    if let Some(google) = body.google {
        next.google = google;
    }
    if let Some(sites) = body.sites {
        next.sites = sites;
    }
    state.store.set_local_sites(next).await.map_err(api_err)?;
    Ok(Json(
        json!({ "ok": true, "localSites": state.store.local_sites() }),
    ))
}

async fn hosting_stop(State(state): State<AppState>) -> Json<Value> {
    state.p2p.stop().await;
    ok()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PairBody {
    #[serde(default)]
    vault_ids: Option<Vec<String>>,
}

async fn hosting_pair(
    State(state): State<AppState>,
    body: Option<Json<PairBody>>,
) -> ApiResult<Json<Value>> {
    let body = body.map(|Json(b)| b).unwrap_or_default();
    let (code, pairing_code_id, vault_ids) = state
        .p2p
        .create_pair_ticket(body.vault_ids)
        .await
        .map_err(api_err)?;
    Ok(Json(
        json!({ "host": "iroh", "code": code, "pairingCodeId": pairing_code_id, "vaultIds": vault_ids }),
    ))
}

#[derive(Deserialize)]
struct ConnectBody {
    #[serde(default)]
    host: Option<String>,
    code: String,
}

async fn hosting_connect(
    State(state): State<AppState>,
    Json(body): Json<ConnectBody>,
) -> ApiResult<Json<Value>> {
    if let Some(host) = body
        .host
        .as_deref()
        .filter(|h| !h.is_empty() && *h != "iroh")
        && !body.code.trim().starts_with("sq-pair:")
    {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Only iroh `sq-pair:` codes are supported (host {host})"),
        ));
    }
    let peer = state
        .p2p
        .join_pair_ticket(&body.code)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("{e:#}")))?;
    Ok(Json(
        json!({ "ok": true, "deviceId": peer.node_id, "vaultIds": peer.vault_ids }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevisionBody {
    pairing_revision: String,
    #[serde(default)]
    device_id: Option<String>,
}

async fn check_revision(state: &AppState, revision: &str) -> ApiResult<()> {
    let (_, _, current) = state.store.pairing_state().await.map_err(api_err)?;
    if current != revision {
        return Err((
            StatusCode::CONFLICT,
            format!("Stale pairingRevision {revision}; current is {current}"),
        ));
    }
    Ok(())
}

async fn hosting_disconnect(
    State(state): State<AppState>,
    Json(body): Json<RevisionBody>,
) -> ApiResult<Json<Value>> {
    check_revision(&state, &body.pairing_revision).await?;
    state.p2p.set_paused(true).await.map_err(api_err)?;
    Ok(ok())
}

async fn hosting_restore(
    State(state): State<AppState>,
    Json(body): Json<RevisionBody>,
) -> ApiResult<Json<Value>> {
    check_revision(&state, &body.pairing_revision).await?;
    state.p2p.set_paused(false).await.map_err(api_err)?;
    Ok(ok())
}

async fn hosting_revoke(
    State(state): State<AppState>,
    Json(body): Json<RevisionBody>,
) -> ApiResult<Json<Value>> {
    check_revision(&state, &body.pairing_revision).await?;
    let device = body
        .device_id
        .ok_or((StatusCode::BAD_REQUEST, "deviceId is required".to_string()))?;
    let revoked = state.p2p.revoke_peer(&device).await.map_err(api_err)?;
    Ok(Json(json!({ "ok": revoked })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientsQuery {
    #[serde(default)]
    offset: Option<usize>,
    #[serde(default)]
    active_only: Option<bool>,
}

async fn agent_clients(
    State(state): State<AppState>,
    Query(q): Query<ClientsQuery>,
) -> ApiResult<Json<Value>> {
    let access = state
        .store
        .list_agent_access(q.offset.unwrap_or(0), q.active_only.unwrap_or(false))
        .await
        .map_err(api_err)?;
    Ok(Json(
        serde_json::to_value(access).map_err(|e| api_err(e.into()))?,
    ))
}

async fn agent_approve(
    State(state): State<AppState>,
    Param(id): Param<String>,
) -> ApiResult<Json<Value>> {
    let client_id = state
        .store
        .approve_agent_request(id)
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "ok": true, "clientId": client_id })))
}

async fn agent_deny(
    State(state): State<AppState>,
    Param(id): Param<String>,
) -> ApiResult<Json<Value>> {
    state.store.deny_agent_request(id).await.map_err(api_err)?;
    Ok(ok())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenBody {
    name: String,
    #[serde(default)]
    vault_ids: Option<Vec<String>>,
}

async fn agent_token(
    State(state): State<AppState>,
    Json(body): Json<TokenBody>,
) -> ApiResult<Json<Value>> {
    let created = state
        .store
        .create_agent_token(body.name, body.vault_ids, "headless")
        .await
        .map_err(api_err)?;
    Ok(Json(
        serde_json::to_value(created).map_err(|e| api_err(e.into()))?,
    ))
}

async fn agent_revoke(
    State(state): State<AppState>,
    Param(id): Param<String>,
) -> ApiResult<Json<Value>> {
    let revoked = state.store.revoke_agent_client(id).await.map_err(api_err)?;
    Ok(Json(json!({ "ok": revoked })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg(not(target_os = "ios"))]
struct AgentRequestBody {
    client_name: String,
    #[serde(default)]
    redirect_uri: Option<String>,
    #[serde(default)]
    vault_ids: Option<Vec<String>>,
}

#[cfg(not(target_os = "ios"))]
async fn agent_request_create(
    State(state): State<AppState>,
    Json(body): Json<AgentRequestBody>,
) -> ApiResult<Json<Value>> {
    let req = state
        .store
        .create_agent_request(body.client_name, body.redirect_uri, body.vault_ids)
        .await
        .map_err(api_err)?;
    Ok(Json(
        serde_json::to_value(req).map_err(|e| api_err(e.into()))?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg(not(target_os = "ios"))]
struct PollBody {
    poll_secret: String,
}

#[cfg(not(target_os = "ios"))]
async fn agent_request_poll(
    State(state): State<AppState>,
    Param(id): Param<String>,
    Json(body): Json<PollBody>,
) -> ApiResult<Json<Value>> {
    let poll = state
        .store
        .poll_agent_request(id, body.poll_secret)
        .await
        .map_err(api_err)?;
    Ok(Json(
        serde_json::to_value(poll).map_err(|e| api_err(e.into()))?,
    ))
}

async fn vaults_json(state: &AppState) -> Result<Value> {
    Ok(json!({
        "vaults": state.store.list_vaults().await?,
        "bindings": state.store.list_bindings().await?,
        "defaultVaultId": state.store.default_vault().await?,
    }))
}

async fn vaults_list(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    vaults_json(&state).await.map(Json).map_err(api_err)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultCreate {
    #[serde(default)]
    vault_id: Option<String>,
    name: String,
    #[serde(default)]
    color: Option<String>,
}

async fn vaults_create(
    State(state): State<AppState>,
    Json(body): Json<VaultCreate>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .create_vault(body.vault_id, body.name, body.color)
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "ok": true, "vault": vault })))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct VaultPatch {
    #[serde(default)]
    vault_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    color: Option<String>,
    #[serde(default, alias = "default")]
    make_default: bool,
    /// Rebinds this context (StoragePartition / Chrome profile) to the vault.
    #[serde(default)]
    context_id: Option<String>,
    /// Identity selected in Settings, which may have gone stale.
    #[serde(default)]
    instance_id: Option<String>,
}

async fn patch_vault(state: &AppState, vault_id: String, body: VaultPatch) -> Result<Value> {
    // Keep deletion/recreation out of the interval from selection validation
    // through the binding write and the instance returned to the browser.
    let _active = state.hub.bindings.read().await;
    if let Some(ctx) = body.context_id.clone() {
        if let Some(expected) = body.instance_id {
            ensure!(
                state.store.keyring().get(&vault_id)?.instance_id() == expected,
                crate::sync::conflict("This Identity was replaced. Reopen Settings and try again.")
            );
        }
        state
            .store
            .bind_context(ctx, vault_id.clone(), Principal::Control)
            .await?;
    }
    let vault = state
        .store
        .update_vault(vault_id, body.name, body.color, body.make_default)
        .await?;
    Ok(json!({ "ok": true, "vault": vault }))
}

async fn vaults_patch(
    State(state): State<AppState>,
    Json(body): Json<VaultPatch>,
) -> ApiResult<Json<Value>> {
    let id = body
        .vault_id
        .clone()
        .ok_or((StatusCode::BAD_REQUEST, "vaultId is required".to_string()))?;
    patch_vault(&state, id, body)
        .await
        .map(Json)
        .map_err(api_err)
}

async fn vault_patch(
    State(state): State<AppState>,
    Param(id): Param<String>,
    Json(body): Json<VaultPatch>,
) -> ApiResult<Json<Value>> {
    patch_vault(&state, id, body)
        .await
        .map(Json)
        .map_err(api_err)
}

async fn delete_vault(state: &AppState, id: String) -> Result<Value> {
    state.delete_vault(id).await?;
    Ok(json!({ "ok": true }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultQuery {
    #[serde(default, alias = "vault")]
    vault_id: Option<String>,
}

async fn vaults_delete(
    State(state): State<AppState>,
    Query(q): Query<VaultQuery>,
) -> ApiResult<Json<Value>> {
    let id = q
        .vault_id
        .ok_or((StatusCode::BAD_REQUEST, "vaultId is required".to_string()))?;
    delete_vault(&state, id).await.map(Json).map_err(api_err)
}

async fn vault_delete(
    State(state): State<AppState>,
    Param(id): Param<String>,
) -> ApiResult<Json<Value>> {
    delete_vault(&state, id).await.map(Json).map_err(api_err)
}

async fn bindings_list(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let bindings = state.store.list_bindings().await.map_err(api_err)?;
    Ok(Json(json!({ "bindings": bindings })))
}

async fn bindings_put(
    State(state): State<AppState>,
    Json(body): Json<VaultBinding>,
) -> ApiResult<Json<Value>> {
    let binding = state
        .store
        .bind_context(body.context_id, body.vault_id, Principal::Control)
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "ok": true, "binding": binding })))
}

async fn bindings_delete(
    State(state): State<AppState>,
    Param(ctx): Param<String>,
) -> ApiResult<Json<Value>> {
    let removed = state
        .store
        .unbind_context(ctx, Principal::Control)
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "ok": removed })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConflictQuery {
    #[serde(default, alias = "vaultId", alias = "identity", alias = "identityId")]
    vault: Option<String>,
    #[serde(default)]
    include_resolved: Option<bool>,
}

async fn conflicts_list(
    State(state): State<AppState>,
    Query(q): Query<ConflictQuery>,
) -> ApiResult<Json<Value>> {
    let conflicts = state
        .store
        .list_conflicts(q.vault, q.include_resolved.unwrap_or(false))
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "conflicts": conflicts })))
}

async fn conflict_get(
    State(state): State<AppState>,
    Param(id): Param<String>,
) -> ApiResult<Json<Value>> {
    let c = state.store.conflict(&id).await.map_err(api_err)?;
    Ok(Json(
        serde_json::to_value(c).map_err(|e| api_err(e.into()))?,
    ))
}

// The extension supplies vaultId in JSON. CLI and API callers may also use the
// same query parameter as the conflict list. Old callers send an empty POST.
fn conflict_identity(query: ConflictQuery, body: Bytes) -> ApiResult<Option<String>> {
    if body.is_empty() {
        return Ok(query.vault);
    }
    let data: ConflictQuery = serde_json::from_slice(&body)
        .map_err(|_| api_err(bad_request("Invalid conflict request")))?;
    if let (Some(a), Some(b)) = (&query.vault, &data.vault)
        && a != b
    {
        return Err(api_err(bad_request("Conflicting identities")));
    }
    Ok(query.vault.or(data.vault))
}

async fn conflict_restore(
    State(state): State<AppState>,
    Param(id): Param<String>,
    Query(q): Query<ConflictQuery>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let outcome = state
        .store
        .restore_conflict(id, Principal::Control, conflict_identity(q, body)?)
        .await
        .map_err(api_err)?;
    Ok(Json(json!({
        "ok": true,
        "vaultId": outcome.vault_id,
        "siteKey": outcome.site_key,
        "epoch": outcome.epoch,
        "nodeId": outcome.node_id,
        "applied": outcome.applied,
    })))
}

async fn conflict_dismiss(
    State(state): State<AppState>,
    Param(id): Param<String>,
    Query(q): Query<ConflictQuery>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    state
        .store
        .dismiss_conflict(id, Principal::Control, conflict_identity(q, body)?)
        .await
        .map_err(api_err)?;
    Ok(ok())
}

async fn sync_progress(State(state): State<AppState>) -> Json<Value> {
    Json(json!(state.p2p.sync_progress(&|_| true, true).await))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForegroundBody {
    vault_id: String,
    site_key: String,
    #[serde(default)]
    lease_ms: Option<u64>,
    #[serde(default)]
    generation: u64,
}

const DEFAULT_FOREGROUND_LEASE_MS: u64 = 15_000;

async fn foreground_set(
    State(state): State<AppState>,
    Json(body): Json<ForegroundBody>,
) -> ApiResult<Json<Value>> {
    if !state.store.vault_exists(&body.vault_id) {
        return Err((
            StatusCode::NOT_FOUND,
            format!("Unknown vault '{}'", body.vault_id),
        ));
    }
    let site = crate::bundles::validate_site_key(&body.site_key).map_err(api_err)?;
    let grant = state.p2p.set_foreground_site(
        &body.vault_id,
        &site,
        body.lease_ms.unwrap_or(DEFAULT_FOREGROUND_LEASE_MS),
        body.generation,
    );
    Ok(Json(json!(grant)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForegroundQuery {
    vault_id: String,
    #[serde(default)]
    generation: u64,
}

async fn foreground_clear(
    State(state): State<AppState>,
    Query(q): Query<ForegroundQuery>,
) -> ApiResult<Json<Value>> {
    if !state.store.vault_exists(&q.vault_id) {
        return Err((
            StatusCode::NOT_FOUND,
            format!("Unknown vault '{}'", q.vault_id),
        ));
    }
    Ok(Json(json!(
        state.p2p.clear_foreground_site(&q.vault_id, q.generation)
    )))
}

async fn peers_list(State(state): State<AppState>) -> Json<Value> {
    Json(serde_json::to_value(state.p2p.overview().await).unwrap_or(Value::Null))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerVaultBody {
    vault_id: String,
    granted: bool,
}

async fn peer_vault(
    State(state): State<AppState>,
    Param(id): Param<String>,
    Json(body): Json<PeerVaultBody>,
) -> ApiResult<Json<Value>> {
    state
        .store
        .set_peer_vault(id, body.vault_id, body.granted)
        .await
        .map_err(api_err)?;
    state.p2p.refresh_grants().await;
    Ok(ok())
}

async fn peer_delete(
    State(state): State<AppState>,
    Param(id): Param<String>,
) -> ApiResult<Json<Value>> {
    let revoked = state.p2p.revoke_peer(&id).await.map_err(api_err)?;
    Ok(Json(json!({ "ok": revoked })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpfsChunkQuery {
    #[serde(default, alias = "vaultId")]
    vault: Option<String>,
    origin: String,
    path: String,
    #[serde(default)]
    offset: u64,
    total: u64,
    #[serde(default)]
    last_modified: i64,
    #[serde(default)]
    device: Option<String>,
}

pub fn maybe_gunzip(headers: &HeaderMap, body: Bytes) -> Result<Vec<u8>> {
    let gz = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("gzip"));
    if !gz {
        return Ok(body.to_vec());
    }
    use std::io::Read;
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(&body[..])
        .read_to_end(&mut out)
        .map_err(|e| bad_request(format!("Invalid gzip chunk: {e}")))?;
    Ok(out)
}

async fn opfs_chunk(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<OpfsChunkQuery>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    let data = tokio::task::spawn_blocking(move || maybe_gunzip(&headers, body))
        .await
        .map_err(|e| api_err(e.into()))?
        .map_err(api_err)?;
    let device = q.device.unwrap_or_else(|| "v1-client".into());
    let receipt = state
        .store
        .write_opfs_chunk(
            vault,
            device,
            q.origin,
            q.path,
            q.offset,
            q.total,
            q.last_modified,
            data,
        )
        .await
        .map_err(api_err)?;
    Ok(Json(
        serde_json::to_value(receipt).map_err(|e| api_err(e.into()))?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpfsFileQuery {
    #[serde(default, alias = "vaultId")]
    vault: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    root_hash: Option<String>,
    offset: Option<u64>,
    length: Option<u64>,
}

async fn opfs_file(
    State(state): State<AppState>,
    Query(q): Query<OpfsFileQuery>,
) -> ApiResult<Response> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    if q.offset.is_some() || q.length.is_some() {
        const MAX_LENGTH: u64 = 1024 * 1024;
        let (Some(root), Some(offset), Some(length @ 1..=MAX_LENGTH)) =
            (q.root_hash, q.offset, q.length)
        else {
            return Err(api_err(bad_request(format!(
                "Provide rootHash, offset and a length of 1 to {MAX_LENGTH} bytes"
            ))));
        };
        let manifest = state
            .store
            .opfs_manifest_by_root(&vault, root)
            .await
            .map_err(api_err)?;
        let total = manifest.total_size;
        let Some(end) = offset.checked_add(length).filter(|&end| end <= total) else {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{total}"))],
            )
                .into_response());
        };
        let data = state
            .store
            .read_opfs_range(vault, manifest, offset..end)
            .await
            .map_err(api_err)?;
        return Ok((
            StatusCode::PARTIAL_CONTENT,
            [(header::CONTENT_TYPE, "application/octet-stream")],
            [(
                header::CONTENT_RANGE,
                format!("bytes {offset}-{}/{total}", end - 1),
            )],
            data,
        )
            .into_response());
    }
    let data = match (q.root_hash, q.origin, q.path) {
        (Some(root), _, _) => state.store.read_opfs_by_root(vault, root).await,
        (None, Some(origin), Some(path)) => state.store.read_opfs_file(vault, &origin, &path).await,
        _ => Err(bad_request("Provide rootHash or origin + path")),
    }
    .map_err(api_err)?;
    Ok(([(header::CONTENT_TYPE, "application/octet-stream")], data).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DataQuery {
    #[serde(default, alias = "vaultId")]
    vault: Option<String>,
    #[serde(default, alias = "query")]
    q: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    values: Option<bool>,
}

async fn sites_list(
    State(state): State<AppState>,
    Query(q): Query<DataQuery>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    let sites = state
        .store
        .site_heads(vault.clone())
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "vaultId": vault, "sites": sites })))
}

async fn site_get(
    State(state): State<AppState>,
    Param(site): Param<String>,
    Query(q): Query<DataQuery>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    let view = state
        .store
        .bundle_view(vault, site)
        .await
        .map_err(api_err)?
        .ok_or((StatusCode::NOT_FOUND, "Site not synced".to_string()))?;
    Ok(Json(
        serde_json::to_value(view).map_err(|e| api_err(e.into()))?,
    ))
}

async fn data_origins(
    State(state): State<AppState>,
    Query(q): Query<DataQuery>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    let origins = state
        .store
        .list_origins(vault.clone(), q.q, q.limit.unwrap_or(200))
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "vaultId": vault, "origins": origins })))
}

async fn data_items(state: &AppState, q: DataQuery, kind: ItemKind) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    let items = state
        .store
        .list_items(vault.clone(), kind, q.q, q.limit.unwrap_or(200) as usize)
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "vaultId": vault, kind.name(): items })))
}

async fn data_bookmarks(
    State(state): State<AppState>,
    Query(q): Query<DataQuery>,
) -> ApiResult<Json<Value>> {
    data_items(&state, q, ItemKind::Bookmarks).await
}

async fn data_history(
    State(state): State<AppState>,
    Query(q): Query<DataQuery>,
) -> ApiResult<Json<Value>> {
    data_items(&state, q, ItemKind::History).await
}

async fn data_tabs(
    State(state): State<AppState>,
    Query(q): Query<DataQuery>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    let live = state.hub.tab_sync_devices(&vault);
    let tabs = state
        .store
        .synced_tabs(vault.clone(), q.q, live)
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "vaultId": vault, "tabs": tabs })))
}

async fn data_cookies(
    State(state): State<AppState>,
    Query(q): Query<DataQuery>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    if q.domain.is_none() && q.q.is_none() && !q.values.unwrap_or(false) {
        let domains = state
            .store
            .cookie_domains(vault.clone(), None, q.limit.unwrap_or(100))
            .await
            .map_err(api_err)?;
        return Ok(Json(json!({ "vaultId": vault, "domains": domains })));
    }
    let cookies = state
        .store
        .list_cookies(
            vault.clone(),
            q.domain,
            q.q,
            q.limit.unwrap_or(100),
            q.values.unwrap_or(false),
        )
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "vaultId": vault, "cookies": cookies })))
}

#[cfg(not(target_os = "ios"))]
async fn tool_route(
    State(state): State<AppState>,
    Param(name): Param<String>,
    axum::Extension(principal): axum::Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult<Json<Value>> {
    let args = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let (name, args) = if name == "call" {
        (
            args["name"]
                .as_str()
                .ok_or_else(|| api_err(bad_request("Missing tool name")))?
                .to_owned(),
            args.get("arguments").cloned().unwrap_or_else(|| json!({})),
        )
    } else {
        (name, args)
    };
    crate::tools::call_tool(&state, &principal, &name, args)
        .await
        .map(Json)
        .map_err(api_err)
}

#[cfg(not(target_os = "ios"))]
async fn mcp_post(
    State(state): State<AppState>,
    axum::Extension(principal): axum::Extension<Principal>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let session = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let (reply, new_session, status) = crate::mcp::handle_http(&state, &principal, body).await;
    let mut resp = match reply {
        Some(v) => (status, Json(v)).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    };
    if let Some(id) = new_session.or(session)
        && let Ok(v) = HeaderValue::from_str(&id)
    {
        resp.headers_mut().insert("mcp-session-id", v);
    }
    resp
}

#[derive(Deserialize)]
struct MissingBlobsBody {
    #[serde(default)]
    hashes: Vec<String>,
}

async fn blobs_missing(
    State(state): State<AppState>,
    Json(body): Json<MissingBlobsBody>,
) -> ApiResult<Json<Value>> {
    let missing = state
        .store
        .missing_idb_blobs(body.hashes)
        .await
        .map_err(api_err)?;
    Ok(Json(json!({ "missing": missing })))
}

async fn blob_put(
    State(state): State<AppState>,
    Param(hash): Param<String>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    state
        .store
        .put_idb_blob(hash, body.to_vec())
        .await
        .map_err(api_err)?;
    Ok(ok())
}

async fn blob_get(
    State(state): State<AppState>,
    Param(hash): Param<String>,
) -> ApiResult<Response> {
    let data = state.store.get_idb_blob(hash).await.map_err(api_err)?;
    Ok(([(header::CONTENT_TYPE, "application/octet-stream")], data).into_response())
}

fn flatten_bookmark_roots(nodes: &[Value], parent_id: Option<&str>, out: &mut Vec<BookmarkItem>) {
    for (idx, node) in nodes.iter().enumerate() {
        let Some(obj) = node.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .or_else(|| obj.get("guid"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let title = obj
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let url = obj
            .get("url")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let children = obj.get("children").and_then(Value::as_array);
        let is_folder = url.is_none() || children.is_some();
        out.push(BookmarkItem {
            id: id.to_string(),
            title,
            url,
            parent_id: parent_id.map(ToOwned::to_owned),
            folder: None,
            index: obj
                .get("index")
                .and_then(Value::as_i64)
                .unwrap_or(idx as i64),
            is_folder,
            date_added: obj.get("dateAdded").and_then(Value::as_f64),
            updated_at: 0,
            hlc: None,
            device: String::new(),
        });
        if let Some(kids) = children {
            flatten_bookmark_roots(kids, Some(id), out);
        }
    }
}

#[cfg(not(target_os = "ios"))]
async fn mcp_get() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        "This MCP server does not offer an SSE stream",
    )
        .into_response()
}

#[cfg(not(target_os = "ios"))]
async fn mcp_delete() -> StatusCode {
    StatusCode::OK
}

// ---------------------------------------------------------------------------------------------
// Device-bound sessions and sign-in takeovers
// ---------------------------------------------------------------------------------------------

#[cfg(not(target_os = "ios"))]
#[derive(Deserialize)]
struct DbscSiteQuery {
    #[serde(default, alias = "vaultId", alias = "identity")]
    vault: Option<String>,
    #[serde(default)]
    site: Option<String>,
}

#[cfg(not(target_os = "ios"))]
#[derive(Deserialize)]
struct DbscSiteBody {
    #[serde(default, alias = "vaultId", alias = "identity")]
    vault: Option<String>,
    site: String,
    #[serde(default)]
    source: Option<String>,
}

#[cfg(not(target_os = "ios"))]
fn dbsc_sites_json(vault: &str, vb: &crate::browser::VaultBrowser) -> Value {
    let dbsc = vb.dbsc_status();
    json!({
        "vaultId": vault,
        "dbsc": {
            "platform": dbsc.platform,
            "supported": dbsc.supported,
            "tier": dbsc.tier,
            "note": dbsc.note,
        },
        "sites": dbsc.protected_sites,
        "sitesError": dbsc.protected_sites_error,
    })
}

#[cfg(not(target_os = "ios"))]
async fn dbsc_sites_list(
    State(state): State<AppState>,
    Query(q): Query<DbscSiteQuery>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    Ok(Json(dbsc_sites_json(&vault, &state.browser.vault(&vault))))
}

#[cfg(not(target_os = "ios"))]
async fn dbsc_site_protect(
    State(state): State<AppState>,
    Json(body): Json<DbscSiteBody>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(body.vault.as_deref())
        .await
        .map_err(api_err)?;
    let source = body.source.as_deref().unwrap_or("manual");
    if !matches!(source, "manual" | "login" | "dbsc") {
        return Err((
            StatusCode::BAD_REQUEST,
            "source must be manual, login or dbsc".to_string(),
        ));
    }
    let vb = state.browser.vault(&vault);
    let site = vb
        .protect_site(&body.site, source, "manual", None)
        .map_err(api_err)?;
    let mut out = dbsc_sites_json(&vault, &vb);
    out["ok"] = json!(true);
    out["site"] = json!(site);
    Ok(Json(out))
}

#[cfg(not(target_os = "ios"))]
async fn dbsc_site_unprotect(
    State(state): State<AppState>,
    Query(q): Query<DbscSiteQuery>,
) -> ApiResult<Json<Value>> {
    let site = q
        .site
        .filter(|s| !s.trim().is_empty())
        .ok_or((StatusCode::BAD_REQUEST, "site is required".to_string()))?;
    let vault = state
        .store
        .resolve_vault(q.vault.as_deref())
        .await
        .map_err(api_err)?;
    let vb = state.browser.vault(&vault);
    let _access = vb.tool_access().map_err(api_err)?;
    let removed = vb.unprotect_site(&site).map_err(api_err)?;
    let mut out = dbsc_sites_json(&vault, &vb);
    out["ok"] = json!(true);
    out["removed"] = json!(removed);
    Ok(Json(out))
}

#[cfg(not(target_os = "ios"))]
#[derive(Deserialize)]
struct TakeoverStartBody {
    url: String,
    reason: Option<String>,
    target: Option<String>,
    #[serde(default, alias = "vaultId", alias = "identity")]
    vault: Option<String>,
}

#[cfg(not(target_os = "ios"))]
impl AppState {
    fn local_notice(&self, t: &crate::browser::Takeover) -> TakeoverNotice {
        TakeoverNotice {
            takeover_id: t.id.clone(),
            vault_id: t.vault_id.clone(),
            site_key: t.site_key.clone(),
            url: t.url.clone(),
            reason: t.reason.clone(),
            device_name: self.p2p.name().into(),
            node_id: self.p2p.node_id(),
            remote: false,
            expires_at: t.expires_at as u64,
            token: t.token.to_string(),
        }
    }

    pub(crate) async fn start_login(
        &self,
        vault: String,
        url: String,
        reason: Option<String>,
    ) -> Result<(crate::browser::StartedTakeover, TakeoverNotice, Vec<String>)> {
        ensure!(
            url.len() <= 8192 && reason.as_ref().is_none_or(|r| r.len() <= 4096),
            bad_request("Sign-in URL or reason is too long")
        );
        // A disconnected caller cannot interrupt protection, rollback or notification.
        let state = self.clone();
        tokio::spawn(async move {
            let started = state.browser.request_takeover(&vault, &url, reason).await?;
            let notice = state.local_notice(&started.takeover);
            let peers = state.p2p.broadcast_takeover_requested(&notice);
            state.hub.push_takeover(&notice);
            Ok((started, notice, peers))
        })
        .await?
    }

    fn notice(&self, id: &str, remote: bool) -> Option<TakeoverNotice> {
        if remote {
            self.p2p.remote_takeover(id)
        } else {
            self.browser.takeover(id).map(|t| self.local_notice(&t))
        }
    }

    fn open_notice(&self, t: &TakeoverNotice) -> Value {
        json!({
            "takeoverId":t.takeover_id, "siteKey":t.site_key, "vaultId":t.vault_id,
            "deviceName":t.device_name, "remote":t.remote,
            "liveUrl":format!("http://127.0.0.1:{}{}#{}", self.port, view_path(t), t.token)
        })
    }
}

#[cfg(not(target_os = "ios"))]
fn view_path(t: &TakeoverNotice) -> String {
    let prefix = if t.remote {
        "remote-takeover"
    } else {
        "takeover"
    };
    format!("/v1/{prefix}/{}", t.takeover_id)
}

#[cfg(not(target_os = "ios"))]
async fn takeover_start(
    State(state): State<AppState>,
    Json(body): Json<TakeoverStartBody>,
) -> ApiResult<Json<Value>> {
    let vault = state
        .store
        .resolve_vault(body.vault.as_deref())
        .await
        .map_err(api_err)?;
    if let Some(target) = body
        .target
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("auto") && !t.eq_ignore_ascii_case("headless"))
    {
        let (notice, _) =
            crate::tools::request_peer_login(&state, &vault, target, &body.url, body.reason)
                .await
                .map_err(api_err)?;
        let mut reply = state.open_notice(&notice);
        reply["ok"] = json!(true);
        reply["expiresAt"] = json!(notice.expires_at);
        return Ok(Json(reply));
    }
    let (started, notice, _) = state
        .start_login(vault, body.url, body.reason)
        .await
        .map_err(api_err)?;
    let mut reply = state.open_notice(&notice);
    reply["ok"] = json!(true);
    reply["tabId"] = json!(started.takeover.tab_id);
    reply["expiresAt"] = json!(notice.expires_at);
    reply["url"] = json!(started.tab.url);
    reply["title"] = json!(started.tab.title);
    reply["token"] = json!(started.token);
    Ok(Json(reply))
}

#[cfg(not(target_os = "ios"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingQuery {
    vault_id: Option<String>,
}

#[cfg(not(target_os = "ios"))]
async fn takeover_pending(
    State(state): State<AppState>,
    Query(query): Query<PendingQuery>,
) -> Json<Value> {
    let mut takeovers = state.p2p.remote_takeovers();
    takeovers.extend(
        state
            .browser
            .active_takeovers()
            .iter()
            .map(|t| state.local_notice(t)),
    );
    takeovers.retain(|t| query.vault_id.as_ref().is_none_or(|v| v == &t.vault_id));
    takeovers.sort_by_key(|t| t.expires_at);
    Json(json!({"takeovers":takeovers}))
}

#[cfg(not(target_os = "ios"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenBody {
    takeover_id: String,
}

#[cfg(not(target_os = "ios"))]
async fn takeover_open(State(state): State<AppState>, Json(body): Json<OpenBody>) -> Response {
    let id = &body.takeover_id;
    match state.notice(id, false).or_else(|| state.notice(id, true)) {
        Some(t) => Json(state.open_notice(&t)).into_response(),
        None => takeover_ended(),
    }
}

#[cfg(not(target_os = "ios"))]
fn takeover_ended() -> Response {
    (
        StatusCode::NOT_FOUND,
        "This sign-in has ended. Start a new one with sq login.",
    )
        .into_response()
}

/// The live view: a canvas of the tab's screencast that forwards the person's input.
#[cfg(not(target_os = "ios"))]
const TAKEOVER_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Sign in to {{SITE}} · Executor Browse</title>
<style nonce="{{NONCE}}">
  :root { color-scheme: dark; --bg: #0d1117; --panel: #161b22; --line: #30363d; --text: #e6edf3; --muted: #8b949e; --accent: #2f81f7; --ok: #3fb950; --warn: #d29922; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
  body { display: flex; flex-direction: column; }
  header { display: flex; gap: 10px; align-items: center; padding: 10px 14px; background: var(--panel); border-bottom: 1px solid var(--line); }
  header strong { white-space: nowrap; }
  form { display: flex; flex: 1; gap: 6px; margin: 0; }
  input { flex: 1; min-width: 0; padding: 7px 10px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font: inherit; }
  button { padding: 7px 12px; border-radius: 6px; border: 1px solid var(--line); background: #21262d; color: var(--text); font: inherit; cursor: pointer; white-space: nowrap; }
  button.done { background: var(--ok); border-color: var(--ok); color: #04130a; font-weight: 600; }
  button:disabled { opacity: .5; cursor: default; }
  #status { color: var(--muted); white-space: nowrap; }
  #status.live { color: var(--ok); }
  #status.error { color: var(--warn); }
  main { flex: 1; display: flex; align-items: center; justify-content: center; padding: 12px; min-height: 0; }
  canvas { max-width: 100%; max-height: 100%; background: #fff; border-radius: 6px; box-shadow: 0 8px 30px rgba(0,0,0,.45); outline: none; cursor: default; }
  canvas:focus { box-shadow: 0 0 0 2px var(--accent), 0 8px 30px rgba(0,0,0,.45); }
  footer { padding: 6px 14px; color: var(--muted); font-size: 12px; border-top: 1px solid var(--line); }
  #ended { display: none; text-align: center; }
  #ended h1 { font-size: 20px; margin: 0 0 8px; }
  body.ended canvas { display: none; }
  body.ended #ended { display: block; }
</style>
</head>
<body>
<header>
  <strong>Takeover · {{SITE}}{{DEVICE}}</strong>
  <form id="nav">
    <input id="url" type="url" placeholder="https://" spellcheck="false" autocomplete="off" aria-label="Address">
    <button type="submit">Go</button>
  </form>
  <span id="status">Connecting…</span>
  <button id="done" class="done" type="button">Done — Hand back to agents</button>
</header>
<main>
  <canvas id="screen" width="1280" height="840" tabindex="0" aria-label="Remote browser tab"></canvas>
  <div id="ended"><h1>Handed back to agents</h1><p>The signed-in session stays on {{LOCATION}}. You can close this tab.</p></div>
</main>
<footer>Agents cannot use this tab until you hand it back. Your session for {{SITE}} stays on {{LOCATION}} and is never synced.</footer>
<script nonce="{{NONCE}}">
(() => {
  const config = {{CONFIG}};
  // Read the one-time token from the fragment, then drop it from the address bar and history.
  const token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const base = config.basePath;
  const canvas = document.getElementById('screen');
  const ctx = canvas.getContext('2d');
  const statusEl = document.getElementById('status');
  const urlEl = document.getElementById('url');
  const doneEl = document.getElementById('done');
  let device = { w: 1280, h: 840 };
  let ws = null;
  let ended = false;
  let pendingMove = null;

  function setStatus(text, kind) { statusEl.textContent = text; statusEl.className = kind || ''; }
  function send(msg) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }
  function finish(text) {
    ended = true;
    document.body.classList.add('ended');
    doneEl.disabled = true;
    setStatus(text || 'Handed back', 'live');
    if (ws) ws.close();
  }
  function point(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * device.w / r.width, y: (e.clientY - r.top) * device.h / r.height };
  }
  function modifiers(e) { return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0); }
  const buttons = ['left', 'middle', 'right'];

  function connect() {
    if (!token) { stop('This link is missing its sign-in token. Start a new one with sq login.'); return; }
    const scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
    ws = new WebSocket(scheme + location.host + base + '/ws');
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
      setStatus('Live', 'live');
      canvas.focus();
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === 'frame') {
        device = { w: msg.deviceWidth || 1280, h: msg.deviceHeight || 840 };
        const img = new Image();
        img.onload = () => {
          if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
          }
          ctx.drawImage(img, 0, 0);
        };
        img.src = 'data:image/jpeg;base64,' + msg.data;
      } else if (msg.type === 'url') {
        if (document.activeElement !== urlEl) urlEl.value = msg.url || '';
      } else if (msg.type === 'dialog') {
        // Let the last frame show before this window's own dialog covers it.
        setTimeout(() => answer(msg.dialog), 50);
      } else if (msg.type === 'error') {
        setStatus(msg.message || 'Error', 'error');
      } else if (msg.type === 'finished') {
        finish('Handed back');
      }
    };
    ws.onclose = (ev) => {
      if (ended) return;
      if (ev.code === 4404) { finish('This sign-in has ended'); return; }
      if (ev.code === 4401) { stop('This link is not valid for this sign-in. Start a new one with sq login.'); return; }
      setStatus('Reconnecting…', 'error');
      setTimeout(connect, 1500);
    };
  }
  function answer(dialog) {
    const text = 'The page says:\n\n' + (dialog.message || (dialog.type === 'beforeunload' ? 'Leave this page? Changes may not be saved.' : ''));
    let reply = { accept: true };
    if (dialog.type === 'prompt') {
      const value = prompt(text, dialog.defaultText || '');
      reply = { accept: value !== null, text: value || '' };
    } else if (dialog.type === 'alert') {
      alert(text);
    } else {
      reply = { accept: confirm(text) };
    }
    send(Object.assign({ type: 'dialog' }, reply));
  }
  function stop(text) {
    ended = true;
    doneEl.disabled = true;
    setStatus(text, 'error');
    if (ws) ws.close();
  }

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('mousedown', (e) => {
    canvas.focus();
    e.preventDefault();
    send(Object.assign({ type: 'mouse', event: 'down', button: buttons[e.button] || 'left', clickCount: e.detail || 1, modifiers: modifiers(e) }, point(e)));
  });
  canvas.addEventListener('mouseup', (e) => {
    e.preventDefault();
    send(Object.assign({ type: 'mouse', event: 'up', button: buttons[e.button] || 'left', clickCount: e.detail || 1, modifiers: modifiers(e) }, point(e)));
  });
  canvas.addEventListener('mousemove', (e) => {
    const first = pendingMove === null;
    pendingMove = Object.assign({ type: 'mouse', event: 'move', button: 'none', clickCount: 0, modifiers: modifiers(e) }, point(e));
    if (first) requestAnimationFrame(() => { send(pendingMove); pendingMove = null; });
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    send(Object.assign({ type: 'wheel', deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiers(e) }, point(e)));
  }, { passive: false });
  function key(e, event) {
    // Let the viewer's own paste shortcut through; the paste event forwards the text.
    if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) return;
    e.preventDefault();
    const printable = e.key.length === 1 && !e.ctrlKey && !e.metaKey;
    const text = event === 'down' ? (printable ? e.key : (e.key === 'Enter' ? '\r' : undefined)) : undefined;
    send({ type: 'key', event, key: e.key, code: e.code, keyCode: e.keyCode, text, modifiers: modifiers(e) });
  }
  canvas.addEventListener('keydown', (e) => key(e, 'down'));
  canvas.addEventListener('keyup', (e) => key(e, 'up'));
  canvas.addEventListener('paste', (e) => {
    const text = e.clipboardData ? e.clipboardData.getData('text') : '';
    if (text) { e.preventDefault(); send({ type: 'text', text }); }
  });
  document.getElementById('nav').addEventListener('submit', (e) => {
    e.preventDefault();
    let url = urlEl.value.trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    send({ type: 'navigate', url });
    canvas.focus();
  });
  doneEl.addEventListener('click', async () => {
    doneEl.disabled = true;
    setStatus('Handing back…');
    try {
      const resp = await fetch(base + '/finish', { method: 'POST', headers: { 'X-Takeover-Token': token } });
      if (resp.ok || resp.status === 404) finish('Handed back');
      else { doneEl.disabled = false; setStatus('Could not hand back (' + resp.status + ')', 'error'); }
    } catch (err) {
      doneEl.disabled = false;
      setStatus('Could not hand back', 'error');
    }
  });
  connect();
})();
</script>
</body>
</html>
"##;

#[cfg(not(target_os = "ios"))]
fn html_escape(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '"' => "&quot;".to_string(),
            '\'' => "&#39;".to_string(),
            c => c.to_string(),
        })
        .collect()
}

#[cfg(not(target_os = "ios"))]
async fn takeover_page(
    State(state): State<AppState>,
    Param(id): Param<String>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
) -> Response {
    let Some(takeover) = state.notice(&id, uri.path().starts_with("/v1/remote-takeover/")) else {
        return takeover_ended();
    };
    let nonce = crate::crypto::random_token("");
    // `<` cannot end the script element early once escaped.
    let device = html_escape(&takeover.device_name);
    let label = if takeover.remote {
        format!(" ({device})")
    } else {
        String::new()
    };
    let config = json!({ "id": id, "siteKey": takeover.site_key, "basePath":view_path(&takeover),
        "deviceName":takeover.device_name, "remote":takeover.remote })
    .to_string()
    .replace('<', "\\u003c");
    let html = TAKEOVER_HTML
        .replace("{{NONCE}}", &nonce)
        .replace("{{SITE}}", &html_escape(&takeover.site_key))
        .replace(
            "{{LOCATION}}",
            if takeover.remote {
                &device
            } else {
                "this device"
            },
        )
        .replace("{{DEVICE}}", &label)
        .replace("{{CONFIG}}", &config);
    let port = state.port;
    let csp = format!(
        "default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; img-src data:; \
         connect-src 'self' ws://127.0.0.1:{port} ws://localhost:{port} ws://[::1]:{port}; \
         base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    );
    let mut resp = ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response();
    let headers = resp.headers_mut();
    if let Ok(csp) = HeaderValue::from_str(&csp) {
        headers.insert(header::CONTENT_SECURITY_POLICY, csp);
    }
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    resp
}

/// Close codes the live view acts on: it stops reconnecting on either.
#[cfg(not(target_os = "ios"))]
const VIEW_CLOSE_UNAUTHORIZED: u16 = 4401;
#[cfg(not(target_os = "ios"))]
const VIEW_CLOSE_ENDED: u16 = 4404;

/// How long a viewer has to send its token after connecting.
#[cfg(not(target_os = "ios"))]
const VIEW_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Whether `origin` (an `Origin` header) is a page this daemon serves on loopback.
#[cfg(not(target_os = "ios"))]
fn loopback_page_origin(origin: &str, port: u16) -> bool {
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|host| origin == format!("http://{host}:{port}"))
}

#[cfg(not(target_os = "ios"))]
async fn takeover_ws(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    State(state): State<AppState>,
    Param(id): Param<String>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
) -> Response {
    if let Some(origin) = headers.get(header::ORIGIN)
        && !origin
            .to_str()
            .is_ok_and(|o| loopback_page_origin(o, state.port))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let remote = uri.path().starts_with("/v1/remote-takeover/");
    ws.max_message_size(crate::p2p::VIEW_FRAME_LIMIT)
        .on_upgrade(move |socket| serve_view(state, id, Viewer::Socket(Box::new(socket), remote)))
}

#[cfg(not(target_os = "ios"))]
enum ViewOut {
    Text(String),
    Close(u16, String),
}

#[cfg(not(target_os = "ios"))]
enum Viewer {
    Socket(Box<WebSocket>, bool),
    Peer(ViewStream),
}

#[cfg(not(target_os = "ios"))]
async fn serve_view(state: AppState, id: String, viewer: Viewer) {
    let (input, mut incoming) = mpsc::channel(8);
    let (out, outgoing) = mpsc::channel(8);
    let remote = matches!(&viewer, Viewer::Socket(_, true));
    let session = async move {
        if remote {
            bridge_remote_view(&state, &id, incoming, out).await;
            return;
        }
        match authenticate_viewer(&state, &id, &mut incoming).await {
            Ok(takeover) => run_takeover_view(state, takeover, incoming, out).await,
            Err(code) => {
                let reason = if code == VIEW_CLOSE_ENDED {
                    "This sign-in has ended"
                } else {
                    "Invalid sign-in token"
                };
                let _ = out.send(ViewOut::Close(code, reason.into())).await;
            }
        }
    };
    // The writer drains the last close frame even after the session has returned.
    tokio::join!(session, viewer.transport(input, outgoing));
}

#[cfg(not(target_os = "ios"))]
impl Viewer {
    async fn transport(self, input: mpsc::Sender<String>, mut outgoing: mpsc::Receiver<ViewOut>) {
        use crate::p2p::{VIEW_FRAME_LIMIT, read_view_frame, write_view_frame};
        match self {
            Self::Socket(socket, _) => {
                let (mut sink, mut stream) = socket.split();
                let read = async {
                    while let Some(Ok(msg)) = stream.next().await {
                        match msg {
                            WsMessage::Text(text) => {
                                if input.send(text.to_string()).await.is_err() {
                                    break;
                                }
                            }
                            WsMessage::Ping(_) | WsMessage::Pong(_) => {}
                            _ => break,
                        }
                    }
                };
                let write = async {
                    while let Some(msg) = outgoing.recv().await {
                        let frame = match msg {
                            ViewOut::Text(text) => WsMessage::Text(text.into()),
                            ViewOut::Close(code, reason) => {
                                WsMessage::Close(Some(axum::extract::ws::CloseFrame {
                                    code,
                                    reason: reason.into(),
                                }))
                            }
                        };
                        if sink.send(frame).await.is_err() {
                            break;
                        }
                    }
                    let _ = sink.close().await;
                };
                tokio::select! { _ = read => {}, _ = write => {} }
            }
            Self::Peer((mut send, mut recv)) => {
                let read = async {
                    while let Ok(text) = read_view_frame(&mut recv, VIEW_FRAME_LIMIT).await {
                        if input.send(text).await.is_err() {
                            break;
                        }
                    }
                };
                let write = async {
                    while let Some(msg) = outgoing.recv().await {
                        let text = match msg {
                            ViewOut::Text(text) => text,
                            ViewOut::Close(code, reason) => {
                                json!({"type":"close","code":code,"reason":reason}).to_string()
                            }
                        };
                        if write_view_frame(&mut send, &text).await.is_err() {
                            break;
                        }
                    }
                    let _ = send.finish();
                };
                tokio::select! { _ = read => {}, _ = write => {} }
            }
        }
    }
}

#[cfg(not(target_os = "ios"))]
async fn bridge_remote_view(
    state: &AppState,
    id: &str,
    mut input: mpsc::Receiver<String>,
    out: mpsc::Sender<ViewOut>,
) {
    use crate::p2p::{VIEW_FRAME_LIMIT, read_view_frame, write_view_frame};
    let Some(remote) = state.p2p.remote_takeover(id) else {
        let _ = out
            .send(ViewOut::Close(
                VIEW_CLOSE_ENDED,
                "This sign-in has ended".into(),
            ))
            .await;
        return;
    };
    let Ok((mut send, mut recv)) = state.p2p.open_takeover_stream(&remote.node_id, id).await else {
        let _ = out
            .send(ViewOut::Close(1013, "Sign-in device offline".into()))
            .await;
        return;
    };
    let upstream = async {
        while let Some(text) = input.recv().await {
            if write_view_frame(&mut send, &text).await.is_err() {
                break;
            }
        }
        let _ = send.finish();
    };
    let downstream = async {
        #[derive(Deserialize)]
        #[serde(tag = "type", rename_all = "snake_case")]
        enum Sentinel {
            Close { code: u16, reason: String },
        }
        while let Ok(text) = read_view_frame(&mut recv, VIEW_FRAME_LIMIT).await {
            if let Ok(Sentinel::Close { code, reason }) = serde_json::from_str(&text) {
                let _ = out.send(ViewOut::Close(code, reason)).await;
                break;
            }
            if out.send(ViewOut::Text(text)).await.is_err() {
                break;
            }
        }
    };
    tokio::select! { _ = upstream => {}, _ = downstream => {} }
}

/// Waits for the viewer's `{"type":"auth","token":...}`, which must be its first text message.
/// Errs with the close code to send.
#[cfg(not(target_os = "ios"))]
async fn authenticate_viewer(
    state: &AppState,
    id: &str,
    incoming: &mut mpsc::Receiver<String>,
) -> std::result::Result<crate::browser::Takeover, u16> {
    #[derive(Deserialize)]
    struct Auth {
        #[serde(rename = "type")]
        kind: String,
        token: String,
    }
    if state.browser.takeover(id).is_none() {
        return Err(VIEW_CLOSE_ENDED);
    }
    let first = tokio::time::timeout(VIEW_AUTH_TIMEOUT, incoming.recv())
        .await
        .ok()
        .flatten()
        .ok_or(VIEW_CLOSE_UNAUTHORIZED)?;
    let auth = serde_json::from_str::<Auth>(&first)
        .ok()
        .filter(|auth| auth.kind == "auth")
        .ok_or(VIEW_CLOSE_UNAUTHORIZED)?;
    match state.browser.takeover(id) {
        Some(takeover) if takeover.token_matches(&auth.token) => Ok(takeover),
        Some(_) => Err(VIEW_CLOSE_UNAUTHORIZED),
        None => Err(VIEW_CLOSE_ENDED),
    }
}

#[cfg(not(target_os = "ios"))]
fn view_message(kind: &str, fields: Value) -> String {
    let mut msg = fields;
    msg["type"] = json!(kind);
    msg.to_string()
}

/// Runs `input` until it or `pump` ends, then makes sure `pump` has ended. A finished pump is
/// never polled again.
#[cfg(not(target_os = "ios"))]
async fn until_either(mut pump: tokio::task::JoinHandle<()>, input: impl Future<Output = ()>) {
    tokio::pin!(input);
    let pump_done = tokio::select! {
        _ = &mut pump => true,
        () = &mut input => false,
    };
    if !pump_done {
        pump.abort();
        let _ = pump.await;
    }
}

/// Streams the takeover tab to one viewer and forwards its input until the viewer leaves or the
/// takeover ends.
#[cfg(not(target_os = "ios"))]
async fn run_takeover_view(
    state: AppState,
    takeover: crate::browser::Takeover,
    mut incoming: mpsc::Receiver<String>,
    out: mpsc::Sender<ViewOut>,
) {
    use crate::browser::{RemoteInput, ScreencastEvent};
    let vb = state.browser.vault(&takeover.vault_id);
    let (cast, mut frames) = match vb.start_screencast(&takeover.tab_id).await {
        Ok(pair) => pair,
        Err(err) => {
            let msg = view_message("error", json!({ "message": format!("{err:#}") }));
            let _ = out.send(ViewOut::Text(msg)).await;
            return;
        }
    };
    let text = ViewOut::Text;
    let pump = {
        let (state, id, cast, out) = (
            state.clone(),
            takeover.id.clone(),
            cast.clone(),
            out.clone(),
        );
        tokio::spawn(async move {
            let mut idle = false;
            loop {
                if state.browser.takeover(&id).is_none() {
                    let _ = out.send(text(view_message("finished", json!({})))).await;
                    let _ = out
                        .send(ViewOut::Close(
                            VIEW_CLOSE_ENDED,
                            "This sign-in has ended".into(),
                        ))
                        .await;
                    break;
                }
                if idle && cast.restart().await.is_err() {
                    break;
                }
                idle = false;
                let msg = match frames.next(Duration::from_secs(3)).await {
                    ScreencastEvent::Frame(frame) => view_message("frame", json!(frame)),
                    ScreencastEvent::Navigated(url) => view_message("url", json!({ "url": url })),
                    ScreencastEvent::Dialog(dialog) => {
                        view_message("dialog", json!({ "dialog": dialog }))
                    }
                    ScreencastEvent::Idle => {
                        idle = true;
                        continue;
                    }
                    ScreencastEvent::Closed => break,
                };
                if out.send(text(msg)).await.is_err() {
                    break;
                }
            }
        })
    };
    let input = async {
        while let Some(msg) = incoming.recv().await {
            if state.browser.takeover(&takeover.id).is_none() {
                break;
            }
            let result = match serde_json::from_str::<RemoteInput>(&msg) {
                Ok(input) => cast.input(&input).await,
                Err(err) => Err(anyhow!("Unrecognized input: {err}")),
            };
            if let Err(err) = result {
                let _ = out
                    .send(text(view_message(
                        "error",
                        json!({ "message": format!("{err:#}") }),
                    )))
                    .await;
            }
        }
    };
    until_either(pump, input).await;
    cast.stop().await;
}

#[cfg(not(target_os = "ios"))]
async fn takeover_finish(State(state): State<AppState>, Param(id): Param<String>) -> Response {
    finish_response(finish_local(state, id, None).await)
}

#[cfg(not(target_os = "ios"))]
async fn finish_local(state: AppState, id: String, token: Option<String>) -> FinishReply {
    let Some(t) = state.browser.takeover(&id) else {
        return (404, None, None);
    };
    if token.is_some_and(|token| !t.token_matches(&token)) {
        return (401, None, Some("Invalid sign-in token".into()));
    }
    // Always finish the cookie snapshot even when the viewer disconnects.
    let finished = tokio::spawn(async move { state.browser.finish_takeover(&id).await }).await;
    match finished {
        Ok(Some(finished)) => {
            if let Some(error) = finished.error {
                return (
                    503,
                    Some(json!({
                        "ok": false, "error":format!("Sign-in is still locked. Fix the site list and retry. {error}"),
                    })),
                    None,
                );
            }
            (
                200,
                Some(json!({
                    "ok":true, "takeoverId":t.id, "tabId":t.tab_id, "siteKey":t.site_key, "vaultId":t.vault_id,
                    "protectedSites":finished.protected_sites,
                })),
                None,
            )
        }
        Ok(None) => (404, None, None),
        Err(_) => (500, None, Some("Could not finish sign-in".into())),
    }
}

#[cfg(not(target_os = "ios"))]
fn finish_response((status, result, error): FinishReply) -> Response {
    if status == 404 {
        return takeover_ended();
    }
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    (
        status,
        Json(result.unwrap_or_else(|| json!({"ok":false, "error":error}))),
    )
        .into_response()
}

#[cfg(not(target_os = "ios"))]
async fn remote_takeover_finish(
    State(state): State<AppState>,
    Param(id): Param<String>,
    headers: HeaderMap,
) -> Response {
    let Some(token) = headers
        .get(TAKEOVER_TOKEN_HEADER)
        .and_then(|s| s.to_str().ok())
    else {
        return unauthorized();
    };
    let Some(remote) = state.p2p.remote_takeover(&id) else {
        return takeover_ended();
    };
    if blake3::hash(token.as_bytes()) != blake3::hash(remote.token.as_bytes()) {
        return unauthorized();
    }
    match state
        .p2p
        .finish_remote_takeover(&remote.node_id, &id, token)
        .await
    {
        Ok(reply) => finish_response(reply),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"ok":false, "error":err.to_string()})),
        )
            .into_response(),
    }
}

pub fn router(state: AppState) -> Router {
    #[cfg(not(target_os = "ios"))]
    state.browser.observe(state.hub.clone());
    let router = Router::new()
        .route("/v1/health", get(health))
        .route("/v1/status", get(v1_status))
        .route("/v1/client/ws", get(client_ws))
        .route("/v1/hosting/status", get(hosting_status))
        .route("/v1/hosting/enabled", post(hosting_enabled))
        .route("/v1/hosting/stop", post(hosting_stop))
        .route("/v1/hosting/local-sites", post(hosting_local_sites))
        .route("/v1/hosting/pair", post(hosting_pair))
        .route("/v1/hosting/connect", post(hosting_connect))
        .route("/v1/hosting/disconnect", post(hosting_disconnect))
        .route("/v1/hosting/restore", post(hosting_restore))
        .route("/v1/hosting/revoke", post(hosting_revoke))
        .route("/v1/agent-access/clients", get(agent_clients))
        .route(
            "/v1/agent-access/requests/{id}/approve",
            post(agent_approve),
        )
        .route("/v1/agent-access/requests/{id}/deny", post(agent_deny))
        .route("/v1/agent-access/tokens", post(agent_token))
        .route("/v1/agent-access/clients/{id}/revoke", post(agent_revoke))
        .route(
            "/v1/vaults",
            get(vaults_list)
                .post(vaults_create)
                .patch(vaults_patch)
                .delete(vaults_delete),
        )
        .route(
            "/v1/vaults/bindings",
            get(bindings_list).post(bindings_put).put(bindings_put),
        )
        .route(
            "/v1/vaults/bindings/{context_id}",
            axum::routing::delete(bindings_delete),
        )
        .route(
            "/v1/vaults/{id}",
            axum::routing::patch(vault_patch).delete(vault_delete),
        )
        .route("/v1/conflicts", get(conflicts_list))
        .route("/v1/conflicts/{id}", get(conflict_get))
        .route("/v1/conflicts/{id}/restore", post(conflict_restore))
        .route("/v1/conflicts/{id}/dismiss", post(conflict_dismiss))
        .route("/v1/peers", get(peers_list))
        .route("/v1/sync/progress", get(sync_progress))
        .route(
            "/v1/sync/foreground",
            post(foreground_set).delete(foreground_clear),
        )
        .route("/v1/peers/{id}", axum::routing::delete(peer_delete))
        .route("/v1/peers/{id}/vaults", post(peer_vault))
        .route("/v1/opfs/chunk", put(opfs_chunk))
        .route("/v1/opfs/file", get(opfs_file))
        .route("/v1/blobs/missing", post(blobs_missing))
        .route("/v1/blobs/{hash}", put(blob_put).get(blob_get))
        .route("/v1/sites", get(sites_list))
        .route("/v1/sites/{site}", get(site_get))
        .route("/v1/origins", get(data_origins))
        .route("/v1/bookmarks", get(data_bookmarks))
        .route("/v1/history", get(data_history))
        .route("/v1/tabs", get(data_tabs))
        .route("/v1/cookies", get(data_cookies));
    #[cfg(not(target_os = "ios"))]
    let router = router
        .route(
            "/v1/dbsc/sites",
            get(dbsc_sites_list)
                .post(dbsc_site_protect)
                .delete(dbsc_site_unprotect),
        )
        .route("/v1/takeover/start", post(takeover_start))
        .route("/v1/takeover/pending", get(takeover_pending))
        .route("/v1/takeover/open", post(takeover_open))
        .route("/v1/remote-takeover/{id}", get(takeover_page))
        .route("/v1/remote-takeover/{id}/ws", get(takeover_ws))
        .route(
            "/v1/remote-takeover/{id}/finish",
            post(remote_takeover_finish),
        )
        .route("/v1/takeover/{id}", get(takeover_page))
        .route("/v1/takeover/{id}/ws", get(takeover_ws))
        .route("/v1/takeover/{id}/finish", post(takeover_finish))
        .route("/v1/tools/{name}", post(tool_route))
        .route("/mcp", post(mcp_post).get(mcp_get).delete(mcp_delete))
        .route("/agent/requests", post(agent_request_create))
        .route("/agent/requests/{id}/poll", post(agent_request_poll));
    router.with_state(state)
}

#[cfg(all(test, not(target_os = "ios")))]
mod takeover_tests {
    use super::*;
    use crate::p2p::{P2pNode, P2pOptions, load_or_create_node_identity};
    use anyhow::Context;
    use tokio_tungstenite::tungstenite::{
        self, client::IntoClientRequest, protocol::frame::coding::CloseCode,
    };

    const CONTROL: &str = "control-fixture";

    struct Daemon {
        state: AppState,
        base: String,
        _dir: tempfile::TempDir,
        server: tokio::task::JoinHandle<()>,
    }

    async fn daemon() -> Result<Daemon> {
        let dir = tempfile::tempdir()?;
        let (key, id) = load_or_create_node_identity(dir.path())?;
        let store = SyncStore::open(dir.path(), id)?;
        let p2p = P2pNode::bind_with(
            key,
            store.clone(),
            "host".into(),
            false,
            P2pOptions {
                loopback: true,
                ..P2pOptions::default()
            },
        )
        .await?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let state = AppState {
            hub: Hub::new(store.clone(), "host".into()),
            browser: crate::browser::BrowserManager::new(dir.path(), store.clone(), false),
            p2p,
            store,
            control_token_hash: Arc::new(blake3::hash(CONTROL.as_bytes())),
            port,
            sidecar: false,
            started_at: 0,
        };
        let app = crate::daemon::secure(router(state.clone()), state.clone());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Ok(Daemon {
            state,
            base: format!("http://127.0.0.1:{port}"),
            _dir: dir,
            server,
        })
    }

    impl Daemon {
        async fn stop(self) {
            self.server.abort();
            self.state.browser.shutdown().await;
            self.state.p2p.shutdown().await;
        }
    }

    #[tokio::test]
    async fn lazy_browser_reports_damaged_protection_without_launch() -> Result<()> {
        let d = daemon().await?;
        let vault = d.state.store.default_vault().await?;
        let profile = d._dir.path().join("profiles").join(&vault);
        std::fs::create_dir_all(&profile)?;
        let path = profile.join(crate::browser::PROTECTED_SITES_FILE);
        std::fs::write(&path, b"{}")?;
        let status = status_json(&d.state, &Principal::Control).await?;
        assert_eq!(status["browsers"][0]["running"], false);
        assert!(status["browsers"][0]["dbsc"]["protectedSitesError"].is_string());
        let sites = reqwest::Client::new()
            .get(format!("{}/v1/dbsc/sites", d.base))
            .bearer_auth(CONTROL)
            .send()
            .await?
            .json::<Value>()
            .await?;
        assert!(sites["sitesError"].is_string());
        assert!(
            d.state
                .browser
                .start_takeover(&vault, "https://vault.test/")
                .await
                .is_err()
        );
        assert!(!d.state.browser.vault(&vault).takeover_active());
        assert_eq!(std::fs::read(path)?, b"{}");
        d.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn tool_routes_limit_agent_tokens_to_their_identities() -> Result<()> {
        let d = daemon().await?;
        let vault = d.state.store.default_vault().await?;
        let other = d
            .state
            .store
            .create_vault(None, "Work".into(), None)
            .await?
            .vault_id;
        let grant = d
            .state
            .store
            .create_agent_token("test".into(), Some(vec![vault.clone()]), "headless")
            .await?;
        let client = reqwest::Client::new();
        let post = |path: &str| {
            client
                .post(format!("{}{path}", d.base))
                .bearer_auth(&grant.token)
        };
        let allowed = post("/v1/tools/browser_origins")
            .json(&json!({}))
            .send()
            .await?;
        assert_eq!(allowed.status(), StatusCode::OK);
        assert_eq!(allowed.json::<Value>().await?["vaultId"], vault);
        let forbidden = post("/v1/tools/browser_origins")
            .json(&json!({"identity": other}))
            .send()
            .await?;
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        let forbidden_login = post("/v1/tools/browser_request_login")
            .json(&json!({"identity":other,"url":"https://login.test/"}))
            .send()
            .await?;
        assert_eq!(forbidden_login.status(), StatusCode::FORBIDDEN);
        let invalid_login = post("/v1/tools/call")
            .json(&json!({"name":"browser_request_login","arguments":{"url":"file:///tmp/local"}}))
            .send()
            .await?;
        assert_eq!(invalid_login.status(), StatusCode::BAD_REQUEST);
        for path in [
            "/v1/takeover/open",
            "/v1/takeover/start",
            "/v1/dbsc/sites",
            "/v1/agent-access/tokens",
        ] {
            assert_eq!(
                post(path).json(&json!({})).send().await?.status(),
                StatusCode::UNAUTHORIZED,
                "{path}"
            );
        }
        let (takeover, _) = d.state.browser.insert_test_takeover(&vault, "T1");
        let locked = post("/v1/tools/browser_list_tabs")
            .json(&json!({"target":"headless"}))
            .send()
            .await?;
        assert_eq!(locked.status(), StatusCode::LOCKED);
        let finish = post(&format!("/v1/takeover/{}/finish", takeover.id))
            .send()
            .await?;
        assert_eq!(finish.status(), StatusCode::UNAUTHORIZED);
        d.stop().await;
        Ok(())
    }

    /// The close code the server sends a viewer that says `first` (nothing if `None`).
    async fn viewer_close(base: &str, id: &str, first: Option<String>) -> Result<Option<u16>> {
        let url = format!("{}/v1/takeover/{id}/ws", base.replace("http://", "ws://"));
        let (mut ws, _) = tokio_tungstenite::connect_async(url).await?;
        if let Some(first) = first {
            ws.send(tungstenite::Message::Text(first.into())).await?;
        }
        let next = tokio::time::timeout(VIEW_AUTH_TIMEOUT + Duration::from_secs(3), ws.next())
            .await
            .context("viewer was never closed")?;
        Ok(match next {
            Some(Ok(tungstenite::Message::Close(Some(frame)))) => Some(u16::from(frame.code)),
            _ => None,
        })
    }

    fn auth(token: &str) -> String {
        json!({ "type": "auth", "token": token }).to_string()
    }

    /// The takeover token never rides in a URL: the page is public but empty of secrets, the
    /// socket takes the token first, `/finish` takes a header, and `?token=` opens nothing.
    #[tokio::test]
    async fn takeover_tokens_stay_out_of_urls() -> Result<()> {
        let d = daemon().await?;
        let http = reqwest::Client::new();
        let vault = d.state.store.default_vault().await?;
        let (takeover, token) = d.state.browser.insert_test_takeover(&vault, "T1");
        let page_url = format!("{}/v1/takeover/{}", d.base, takeover.id);

        // The page needs no credentials and carries none.
        let page = http.get(&page_url).send().await?;
        assert_eq!(page.status(), StatusCode::OK);
        let csp = page.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()?
            .to_string();
        assert!(csp.contains("script-src 'nonce-"), "{csp}");
        let html = page.text().await?;
        assert!(!html.contains(&token) && !html.contains("sq_takeover_"));
        assert!(html.contains("location.hash.slice(1)"));
        assert!(html.contains("history.replaceState(null, '', location.pathname)"));
        assert!(
            !html.contains("?token="),
            "the viewer never puts the token in a URL"
        );

        // `?token=` is no credential anywhere.
        for path in [
            format!("/v1/takeover/{}/finish", takeover.id),
            "/v1/takeover/start".to_string(),
        ] {
            let resp = http
                .post(format!("{}{path}?token={token}", d.base))
                .json(&json!({ "url": "https://vault.test/" }))
                .send()
                .await?;
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "{path}");
        }
        let status = http
            .get(format!("{}/v1/status?token={token}", d.base))
            .send()
            .await?;
        assert_eq!(status.status(), StatusCode::UNAUTHORIZED);
        // The takeover token is no bearer token either.
        let status = http
            .get(format!("{}/v1/status", d.base))
            .bearer_auth(&token)
            .send()
            .await?;
        assert_eq!(status.status(), StatusCode::UNAUTHORIZED);

        // The socket closes 4401 for a wrong token, a non-auth first message or silence.
        let wrong = viewer_close(&d.base, &takeover.id, Some(auth("sq_takeover_wrong"))).await?;
        assert_eq!(wrong, Some(VIEW_CLOSE_UNAUTHORIZED));
        let input = json!({ "type": "text", "text": "hi" }).to_string();
        let not_auth = viewer_close(&d.base, &takeover.id, Some(input)).await?;
        assert_eq!(not_auth, Some(VIEW_CLOSE_UNAUTHORIZED));
        let silent = viewer_close(&d.base, &takeover.id, None).await?;
        assert_eq!(silent, Some(VIEW_CLOSE_UNAUTHORIZED));
        // A foreign page cannot open it at all.
        let mut foreign = format!(
            "{}/v1/takeover/{}/ws",
            d.base.replace("http", "ws"),
            takeover.id
        )
        .into_client_request()?;
        foreign.headers_mut().insert(
            header::ORIGIN,
            HeaderValue::from_static("https://evil.test"),
        );
        assert!(tokio_tungstenite::connect_async(foreign).await.is_err());

        // Finishing needs the takeover's header token (or the control token).
        let finish = format!("{page_url}/finish");
        let resp = http.post(&finish).send().await?;
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        let resp = http
            .post(&finish)
            .header(TAKEOVER_TOKEN_HEADER, "sq_takeover_wrong")
            .send()
            .await?;
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert!(d.state.browser.vault(&vault).takeover_active());
        let resp = http
            .post(&finish)
            .header(TAKEOVER_TOKEN_HEADER, &token)
            .send()
            .await?;
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = resp.json().await?;
        assert_eq!(body["takeoverId"], json!(takeover.id));
        assert!(!d.state.browser.vault(&vault).takeover_active());

        // Ended: the page, its socket and finish all say so, so the viewer stops retrying.
        assert_eq!(
            http.post(&finish)
                .header(TAKEOVER_TOKEN_HEADER, &token)
                .send()
                .await?
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            http.post(&finish)
                .bearer_auth(CONTROL)
                .send()
                .await?
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            http.get(&page_url).send().await?.status(),
            StatusCode::NOT_FOUND
        );
        let ended = viewer_close(&d.base, &takeover.id, Some(auth(&token))).await?;
        assert_eq!(ended, Some(VIEW_CLOSE_ENDED));
        let unknown = viewer_close(&d.base, "no-such-takeover", None).await?;
        assert_eq!(unknown, Some(VIEW_CLOSE_ENDED));
        assert_eq!(u16::from(CloseCode::from(VIEW_CLOSE_ENDED)), 4404);

        // The control token finishes a live takeover too.
        let (other, _) = d.state.browser.insert_test_takeover(&vault, "T2");
        let resp = http
            .post(format!("{}/v1/takeover/{}/finish", d.base, other.id))
            .bearer_auth(CONTROL)
            .send()
            .await?;
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(
            d.state.browser.statuses().await.iter().all(|b| !b.running),
            "no step launched Chromium"
        );
        d.stop().await;
        Ok(())
    }

    #[test]
    fn only_the_live_view_routes_skip_the_control_token() {
        use axum::http::Method;
        assert_eq!(
            takeover_route(&Method::GET, "/v1/takeover/abc"),
            Some(TakeoverRoute::View)
        );
        assert_eq!(
            takeover_route(&Method::GET, "/v1/takeover/abc/ws"),
            Some(TakeoverRoute::View)
        );
        assert_eq!(
            takeover_route(&Method::POST, "/v1/takeover/abc/finish"),
            Some(TakeoverRoute::Finish("abc"))
        );
        for (method, path) in [
            (Method::GET, "/v1/takeover/pending"),
            (Method::POST, "/v1/takeover/open"),
            (Method::POST, "/v1/takeover/start"),
            (Method::GET, "/v1/takeover/start"),
            (Method::POST, "/v1/takeover/abc"),
            (Method::GET, "/v1/takeover/abc/finish"),
            (Method::GET, "/v1/takeover/abc/other"),
            (Method::GET, "/v1/takeover/"),
            (Method::GET, "/v1/status"),
        ] {
            assert_eq!(takeover_route(&method, path), None, "{method} {path}");
        }
    }

    /// The view's pump may end first (the takeover finished) or last (the viewer left). Either
    /// way the join returns without polling a finished task, so the screencast always stops.
    #[tokio::test]
    async fn the_view_never_polls_a_finished_pump() {
        let pump = tokio::spawn(async {});
        tokio::time::timeout(
            Duration::from_secs(2),
            until_either(pump, std::future::pending()),
        )
        .await
        .expect("a finished pump ends the view");

        let (tx, rx) = oneshot::channel::<()>();
        let pump = tokio::spawn(async move {
            let _keep = tx;
            std::future::pending::<()>().await;
        });
        tokio::time::timeout(Duration::from_secs(2), until_either(pump, async {}))
            .await
            .expect("a leaving viewer ends the view");
        assert!(rx.await.is_err(), "the pump was aborted");
    }
}
