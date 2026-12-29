mod agent_config;
mod install;
mod native_host;
mod release;
mod service;
mod shell_path;
#[cfg(windows)]
mod windows;

use std::{
    io::{BufRead, IsTerminal, Read},
    net::{Ipv6Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Router,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use tokio::net::TcpListener;

use squishy::{
    browser::{self, decode_png_b64},
    crypto, daemon, mcp, p2p,
    protocol::{self, AppState},
};

#[derive(Parser)]
#[command(
    name = "sq",
    version,
    about = "Executor Browse syncs browser identities over encrypted peer-to-peer connections and lets you control browsers through the CLI or MCP.",
    after_help = "Learn more at https://executor.sh/browse\nPrivacy policy at https://executor.sh/browse/privacy"
)]
struct Cli {
    /// Loopback port of the daemon.
    #[arg(long, global = true, env = "SQ_PORT", default_value_t = 7543)]
    port: u16,
    /// Directory for local sync data and credentials.
    #[arg(long, global = true, env = "SQ_DATA_DIR")]
    data_dir: Option<PathBuf>,
    /// Bearer token for client commands (default: <data_dir>/local.token).
    #[arg(long, global = true, env = "SQ_TOKEN", hide_env_values = true)]
    token: Option<String>,
    /// Identity for identity-scoped commands (default: the daemon's default identity).
    #[arg(long, global = true, alias = "vault")]
    identity: Option<String>,
    /// Choose auto, native, extension, headless, a client id, or a paired device name or id.
    /// Local keywords ignore case. For an ambiguous name use the full device id from sq peers.
    #[arg(long, global = true)]
    target: Option<String>,
    /// Fail instead of falling back to another browser. Needs an explicit --target, and
    /// --peer-target when the target is a paired device.
    #[arg(long, global = true)]
    strict: bool,
    /// Browser on the paired device named by --target: auto, native, extension or headless.
    #[arg(long, global = true, value_parser = ["auto", "native", "extension", "headless"])]
    peer_target: Option<String>,
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Install this build and set up agent MCP entries for the current user.
    Install {
        /// Prelaunch the browser on an always-on server.
        #[arg(long)]
        headless: bool,
        /// Pick one or more clients. Defaults to the calling agent or detected clients.
        #[arg(long, value_parser = ["codex", "claude", "cursor", "opencode", "none"], value_delimiter = ',')]
        agent: Vec<String>,
        /// Install files without launching the background service.
        #[arg(long)]
        no_start: bool,
        /// Leave shell profiles untouched.
        #[arg(long)]
        no_modify_path: bool,
        /// Also let these unpacked or development extension IDs connect (comma-separated).
        #[arg(long, env = "SQ_EXTENSION_ID", value_delimiter = ',')]
        extension_id: Vec<String>,
        /// After installing, pair with the device that printed this `sq-pair:` code.
        #[arg(long, value_name = "CODE", conflicts_with = "no_start")]
        join: Option<String>,
    },
    /// Start the installed background service.
    Start,
    /// Stop the installed background service.
    Stop,
    /// Restart the installed background service.
    Restart,
    #[command(hide = true)]
    Background {
        #[arg(long)]
        headless: bool,
    },
    /// Check for a verified release or install a trusted local sq executable.
    Update {
        #[arg(long)]
        from: Option<PathBuf>,
    },
    /// Remove the Executor Browse CLI and its MCP entries. Keep browser data.
    Uninstall,
    /// Diagnose the local installation, MCP entries, service and browser.
    Doctor,
    /// Run the daemon: encrypted sync store, iroh P2P, local protocol, headless browsers, MCP.
    Serve {
        /// Human-readable device name advertised to paired peers.
        #[arg(long)]
        name: Option<String>,
        /// Do not pre-launch the default identity's Chromium at startup.
        #[arg(long)]
        lazy_browser: bool,
        /// Never auto-launch Chromium (it still starts on explicit browser commands).
        #[arg(long)]
        no_browser: bool,
        /// Show Chromium windows (requires DISPLAY or WAYLAND_DISPLAY on Linux).
        #[arg(long)]
        headed: bool,
        /// Run as the Executor Browse sidecar (requires a control token).
        #[arg(long)]
        sidecar: bool,
        /// File holding the control bearer token (also SQ_CONTROL_TOKEN).
        #[arg(long)]
        control_token_file: Option<PathBuf>,
    },
    /// Daemon, P2P, clients, identities and sync status.
    Status,
    /// List or manage identities and context bindings.
    #[command(alias = "vaults")]
    Identities {
        #[command(subcommand)]
        action: Option<IdentityCmd>,
    },
    /// Print a private, single-use pairing code (`sq-pair:...`) for the selected identities (default: all).
    Pair {
        /// Identity to share (repeatable).
        #[arg(long = "share")]
        share: Vec<String>,
    },
    /// Link this computer using a code from `sq pair` (argument or stdin).
    Join {
        /// The `sq-pair:` code. Read from stdin when omitted.
        ticket: Option<String>,
    },
    /// List paired devices.
    Peers,
    /// Stop syncing with a device. Previously synced data remains on both devices.
    Revoke { node_id: String },
    /// List, restore or dismiss stashed site conflicts.
    Conflicts {
        #[command(subcommand)]
        action: Option<ConflictCmd>,
    },
    /// Open a URL with the identity's synced session.
    Open {
        url: String,
        #[arg(long)]
        tab: Option<String>,
        #[arg(long)]
        force_hydrate: bool,
        /// Open behind the tab the person is using. Then pass --tab to every later command.
        #[arg(long)]
        background: bool,
    },
    /// List open tabs on the routed browser (or synced tabs from all devices with --synced).
    Tabs {
        #[arg(long)]
        synced: bool,
        #[arg(long)]
        q: Option<String>,
    },
    /// Snapshot a tab. Use headless element refs with --selector on the same tab until the next snapshot.
    Snapshot {
        #[arg(long)]
        tab: Option<String>,
    },
    /// PNG screenshot of a tab.
    Screenshot {
        #[arg(long)]
        tab: Option<String>,
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// Evaluate JavaScript in a tab.
    Eval {
        expression: String,
        #[arg(long)]
        tab: Option<String>,
    },
    /// Click a CSS selector, a headless snapshot ref (e.g. @e1), or x,y coordinates.
    Click {
        #[arg(long)]
        tab: Option<String>,
        #[arg(long)]
        selector: Option<String>,
        #[arg(long)]
        x: Option<f64>,
        #[arg(long)]
        y: Option<f64>,
    },
    /// Type text, optionally targeting a CSS selector or headless snapshot ref and pressing Enter.
    Type {
        text: String,
        #[arg(long)]
        tab: Option<String>,
        #[arg(long)]
        selector: Option<String>,
        #[arg(long)]
        enter: bool,
    },
    /// Answer the alert, confirm or prompt that holds a headless tab.
    Dialog {
        #[arg(value_parser = ["accept", "dismiss"])]
        answer: String,
        /// Text for a prompt.
        #[arg(long)]
        text: Option<String>,
        #[arg(long)]
        tab: Option<String>,
    },
    /// Close a tab.
    CloseTab { tab_id: String },
    /// HTTP request with the identity's session (redirects are not followed).
    Fetch {
        url: String,
        #[arg(long, short = 'X', default_value = "GET")]
        method: String,
        /// Request header as "Name: value" (repeatable).
        #[arg(long = "header", short = 'H')]
        headers: Vec<String>,
        #[arg(long)]
        body: Option<String>,
        /// auto (the browser for device-bound sites, else the daemon), browser or daemon.
        #[arg(long, default_value = "auto", value_parser = ["auto", "browser", "daemon"])]
        via: String,
    },
    /// Sites whose sign-in and saved data never leave this device
    LocalSites {
        #[command(subcommand)]
        action: Option<LocalSitesCmd>,
    },
    /// Device-bound session (DBSC) support and the sites whose sessions stay on this device.
    Dbsc {
        #[command(subcommand)]
        action: Option<DbscCmd>,
    },
    /// Sign in to a site yourself through a live view of the headless browser. The session
    /// stays on the chosen device. Use --target <peer> to sign in there and wait for handback.
    Login { url: String },
    /// Synced bookmarks.
    Bookmarks {
        #[arg(long)]
        q: Option<String>,
        #[arg(long, default_value_t = 200)]
        limit: u32,
    },
    /// Synced history.
    History {
        #[arg(long)]
        q: Option<String>,
        #[arg(long, default_value_t = 200)]
        limit: u32,
    },
    /// Synced origins (localStorage, IndexedDB, OPFS).
    Origins {
        #[arg(long)]
        q: Option<String>,
    },
    /// Synced cookies (domains by default; values only with --values).
    Cookies {
        #[arg(long)]
        domain: Option<String>,
        #[arg(long)]
        q: Option<String>,
        #[arg(long)]
        values: bool,
        #[arg(long, default_value_t = 100)]
        limit: u32,
    },
    /// Manage scoped agent tokens and access requests.
    Tokens {
        #[command(subcommand)]
        action: Option<TokenCmd>,
    },
    /// Stdio MCP server for agents (bridges to the daemon's authenticated /mcp endpoint).
    Mcp,
    /// Chrome Native Messaging host for the Executor Browse extension (launched by the browser).
    #[command(hide = true)]
    NativeHost {
        /// Caller details Chrome appends (extension origin, `--parent-window=` on Windows).
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, hide = true)]
        caller: Vec<String>,
    },
}

#[derive(Subcommand)]
enum IdentityCmd {
    /// List identities, context bindings and the default identity.
    List,
    /// Create an identity.
    Create {
        name: String,
        /// Identity id (default: derived from the name).
        #[arg(long)]
        id: Option<String>,
        /// Color as #rrggbb.
        #[arg(long)]
        color: Option<String>,
    },
    /// Rename an identity.
    Rename { identity_id: String, name: String },
    /// Delete an identity and its synced data.
    Delete { identity_id: String },
    /// Make an identity the default.
    Default { identity_id: String },
    /// Bind a browser context (Chrome profile or Space) to an identity.
    Bind {
        context_id: String,
        identity_id: String,
    },
    /// Remove a context binding.
    Unbind { context_id: String },
}

#[derive(Subcommand)]
enum LocalSitesCmd {
    /// Show the sites that stay on this device.
    List,
    /// Choose whether Google and YouTube stay on this device or sync.
    Google {
        #[arg(value_parser = ["keep", "sync"])]
        choice: String,
    },
    /// Keep a site's sign-in and saved data on this device, and erase the copy saved for sync.
    Keep { site: String },
    /// Let a site sync again.
    Sync { site: String },
}

#[derive(Subcommand)]
enum DbscCmd {
    /// Show DBSC support and the device-local sites.
    Status,
    /// Keep a site's session on this device: stop syncing its cookies.
    Protect { site: String },
    /// Sync a site again.
    Unprotect { site: String },
}

#[derive(Subcommand)]
enum ConflictCmd {
    List,
    Restore { conflict_id: String },
    Dismiss { conflict_id: String },
}

#[derive(Subcommand)]
enum TokenCmd {
    List,
    Create {
        name: String,
        /// Identity the token may use (repeatable; default all identities).
        #[arg(long = "allow")]
        allow: Vec<String>,
    },
    Revoke {
        client_id: String,
    },
    Approve {
        request_id: String,
    },
    Deny {
        request_id: String,
    },
}

// ---------------------------------------------------------------------------------------------
// Serve
// ---------------------------------------------------------------------------------------------

fn resolve_data_dir(dir: Option<PathBuf>) -> Result<PathBuf> {
    match dir {
        Some(dir) => Ok(dir),
        None => Ok(std::env::home_dir()
            .context("Cannot locate the home directory; pass --data-dir")?
            .join(".squishy")),
    }
}

fn validate_control_token(token: &str) -> Result<String> {
    let token = token.trim().to_string();
    ensure!(
        token.len() >= 24 && token.len() <= 512 && token.bytes().all(|b| b.is_ascii_graphic()),
        "Control token must be 24-512 printable ASCII characters"
    );
    Ok(token)
}

/// Control token: `--control-token-file`, then `SQ_CONTROL_TOKEN`, then `<data_dir>/local.token`
/// (generated `0600` on first run; not allowed in sidecar mode).
fn resolve_control_token(dir: &Path, file: Option<PathBuf>, sidecar: bool) -> Result<String> {
    if let Some(path) = file {
        let raw = std::fs::read_to_string(&path)
            .with_context(|| format!("Cannot read control token file {}", path.display()))?;
        return validate_control_token(&raw);
    }
    if let Ok(raw) = std::env::var("SQ_CONTROL_TOKEN")
        && !raw.trim().is_empty()
    {
        return validate_control_token(&raw);
    }
    ensure!(
        !sidecar,
        "--sidecar requires --control-token-file or SQ_CONTROL_TOKEN from Executor Browse"
    );
    let path = dir.join("local.token");
    if path.exists() {
        crypto::tighten_private_file(&path)?;
        return validate_control_token(&std::fs::read_to_string(&path)?);
    }
    let token = crypto::random_token("sq_local_");
    crypto::write_private_file(&path, format!("{token}\n").as_bytes())?;
    Ok(token)
}

struct ServeOptions {
    port: u16,
    dir: PathBuf,
    name: Option<String>,
    lazy_browser: bool,
    no_browser: bool,
    headed: bool,
    sidecar: bool,
    control_token_file: Option<PathBuf>,
    /// `Some(headless)` when running as the installer-managed background service.
    managed: Option<bool>,
}

/// Lets `sq stop` end the managed service: `POST /v1/service/stop` needs the control bearer
/// token (enforced by `auth_layer`) plus this run's private key from `service.json`.
struct ServiceStop {
    key: String,
    notify: Arc<tokio::sync::Notify>,
}

async fn build_app(
    opts: &ServeOptions,
    port: u16,
    stop: Option<&ServiceStop>,
) -> Result<(Router, AppState)> {
    std::fs::create_dir_all(&opts.dir)?;
    let token = resolve_control_token(&opts.dir, opts.control_token_file.clone(), opts.sidecar)?;
    let state = daemon::open(
        &opts.dir,
        opts.name.clone().unwrap_or_else(p2p::default_node_name),
        &token,
        port,
        opts.sidecar,
        opts.headed,
    )
    .await?;
    let mut router = Router::new().merge(protocol::router(state.clone()));
    if let Some(stop) = stop {
        let key = stop.key.clone();
        let notify = stop.notify.clone();
        router = router.route(
            service::STOP_PATH,
            post(move |headers: HeaderMap| async move {
                if headers
                    .get(service::KEY_HEADER)
                    .is_some_and(|v| v == key.as_str())
                {
                    notify.notify_one();
                    StatusCode::NO_CONTENT
                } else {
                    StatusCode::FORBIDDEN
                }
            }),
        );
    }
    let router = daemon::secure(router, state.clone());
    Ok((router, state))
}

async fn shutdown_signal(sidecar: bool) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    #[cfg(unix)]
    let parent_exit = async move {
        if !sidecar {
            std::future::pending::<()>().await;
        }
        let initial_ppid = std::os::unix::process::parent_id();
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let ppid = std::os::unix::process::parent_id();
            if ppid <= 1 || ppid != initial_ppid {
                break;
            }
        }
    };
    #[cfg(not(unix))]
    let parent_exit = {
        let _ = sidecar;
        std::future::pending::<()>()
    };
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
        _ = parent_exit => {},
    }
}

async fn serve(opts: ServeOptions) -> Result<()> {
    let headed = opts.headed
        || std::env::var("SQUISHY_HEADED")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
    let opts = ServeOptions { headed, ..opts };
    let listener = TcpListener::bind(("127.0.0.1", opts.port))
        .await
        .context("Could not bind the local Executor Browse port")?;
    let addr = listener.local_addr()?;
    let instance = match opts.managed {
        Some(headless) => Some(service::Instance::acquire(
            addr.port(),
            headless,
            &opts.dir,
        )?),
        None => None,
    };
    let stop = instance.as_ref().map(|instance| ServiceStop {
        key: instance.key.clone(),
        notify: Arc::new(tokio::sync::Notify::new()),
    });
    let (app, state) = build_app(&opts, addr.port(), stop.as_ref()).await?;
    let v6 = TcpListener::bind(SocketAddr::from((Ipv6Addr::LOCALHOST, addr.port())))
        .await
        .ok();
    let default_vault = state.store.default_vault().await?;
    if !opts.lazy_browser && !opts.no_browser && !opts.sidecar {
        let vb = state.browser.vault(&default_vault);
        tokio::spawn(async move {
            if let Err(err) = vb.ensure_started().await {
                eprintln!("[Executor Browse] headless Chromium startup warning: {err:#}");
            }
        });
    }
    // The embedded daemon shares stdout with browser commands such as --dump-dom.
    if !opts.sidecar {
        println!("http://{addr}");
        println!("node {}", state.p2p.node_id());
    }
    if let Some(v6) = v6 {
        let app6 = app.clone();
        tokio::spawn(async move {
            let _ = axum::serve(v6, app6).await;
        });
    }
    let stopped = stop.map(|stop| stop.notify);
    let (drain_tx, drain_rx) = tokio::sync::oneshot::channel::<()>();
    let mut server = tokio::spawn(std::future::IntoFuture::into_future(
        axum::serve(listener, app).with_graceful_shutdown(async {
            let _ = drain_rx.await;
        }),
    ));
    let exited = tokio::select! {
        result = &mut server => Some(result),
        _ = shutdown_signal(opts.sidecar) => None,
        _ = async {
            match &stopped {
                Some(notify) => notify.notified().await,
                None => std::future::pending().await,
            }
        } => None,
    };
    match exited {
        Some(result) => result??,
        None => {
            let _ = drain_tx.send(());
            // Long-lived client WebSockets must not hold shutdown open indefinitely.
            if let Ok(result) = tokio::time::timeout(Duration::from_secs(5), server).await {
                result??;
            }
        }
    }
    tokio::join!(state.browser.shutdown(), state.p2p.shutdown());
    drop(instance);
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// CLI client
// ---------------------------------------------------------------------------------------------

struct Client {
    http: reqwest::Client,
    base: String,
    token: String,
}

impl Client {
    async fn send(&self, req: reqwest::RequestBuilder) -> Result<Value> {
        let resp = req.bearer_auth(&self.token).send().await.with_context(|| {
            format!(
                "Cannot reach Executor Browse at {}. Start `sq serve` first.",
                self.base
            )
        })?;
        let status = resp.status();
        if status == StatusCode::NO_CONTENT {
            return Ok(json!({ "ok": true }));
        }
        let body = resp.text().await?;
        ensure!(status.is_success(), "{status}: {body}");
        Ok(serde_json::from_str(&body).unwrap_or(Value::String(body)))
    }

    async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Value> {
        self.send(self.http.get(format!("{}{path}", self.base)).query(query))
            .await
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value> {
        self.send(self.http.post(format!("{}{path}", self.base)).json(&body))
            .await
    }

    async fn patch(&self, path: &str, body: Value) -> Result<Value> {
        self.send(self.http.patch(format!("{}{path}", self.base)).json(&body))
            .await
    }

    async fn delete(&self, path: &str) -> Result<Value> {
        self.delete_with(path, &[]).await
    }

    async fn delete_with(&self, path: &str, query: &[(&str, String)]) -> Result<Value> {
        self.send(
            self.http
                .delete(format!("{}{path}", self.base))
                .query(query),
        )
        .await
    }

    async fn tool(&self, name: &str, mut args: Value, route: &ToolRoute) -> Result<Value> {
        // The wire name stays `vault` so older daemons scope the call correctly.
        if let Some(v) = &route.identity {
            args["vault"] = json!(v);
        }
        if let Some(t) = &route.target {
            args["target"] = json!(t);
        }
        if route.strict {
            args["strict"] = json!(true);
        }
        if let Some(t) = &route.peer_target {
            args["peerTarget"] = json!(t);
        }
        self.post(&format!("/v1/tools/{name}"), args).await
    }
}

fn token_path(dir: &Path) -> PathBuf {
    #[cfg(windows)]
    if windows::bundled() {
        return dir.join("control.token");
    }
    dir.join("local.token")
}

/// The global flags that choose where a tool call runs.
struct ToolRoute {
    identity: Option<String>,
    target: Option<String>,
    strict: bool,
    peer_target: Option<String>,
}

/// Parses `Name: value` request headers for `sq fetch`.
fn parse_headers(raw: &[String]) -> Result<serde_json::Map<String, Value>> {
    raw.iter()
        .map(|line| {
            let (name, value) = line
                .split_once(':')
                .with_context(|| format!("Expected a header as \"Name: value\", got {line:?}"))?;
            let name = name.trim();
            ensure!(!name.is_empty(), "Expected a header name in {line:?}");
            Ok((name.to_string(), json!(value.trim())))
        })
        .collect()
}

/// Bearer token for CLI and MCP calls: `--token`/`SQ_TOKEN`, then `local.token` in `--data-dir`,
/// the managed service's data directory when it serves `port`, or the default data directory.
fn client_token(cli_token: Option<String>, data_dir: Option<PathBuf>, port: u16) -> Result<String> {
    if let Some(t) = cli_token.filter(|t| !t.trim().is_empty()) {
        return Ok(t.trim().to_string());
    }
    let managed = || {
        service::current()
            .ok()
            .flatten()
            .filter(|(managed_port, _, _)| *managed_port == port)
            .map(|(_, _, dir)| dir)
    };
    let data_dir = data_dir.or_else(managed);
    let default_dir = data_dir.is_none();
    let dir = resolve_data_dir(data_dir)?;
    let path = token_path(&dir);
    #[cfg(windows)]
    if windows::bundled() && !path.is_file() {
        bail!(
            "Open Executor Browse first. No companion token at {}",
            path.display()
        );
    }
    std::fs::read_to_string(&path)
        .map(|t| t.trim().to_string())
        .with_context(|| {
            let location = if default_dir {
                "in the default data directory".to_owned()
            } else {
                format!("at {}", path.display())
            };
            format!("No token {location}. Start `sq serve` first or pass --token / SQ_TOKEN")
        })
}

/// Query parameters scoping a sync read to `identity` (the wire name is `vault`).
fn identity_query(identity: &Option<String>) -> Vec<(&'static str, String)> {
    identity.iter().map(|v| ("vault", v.clone())).collect()
}

/// Absolute data directory for the managed service, which runs from its own working directory.
fn managed_data_dir(dir: Option<PathBuf>) -> Result<PathBuf> {
    Ok(std::path::absolute(resolve_data_dir(dir)?)?)
}

fn read_ticket(ticket: Option<String>) -> Result<String> {
    let ticket = match ticket {
        Some(ticket) => ticket,
        None => {
            if std::io::stdin().is_terminal() {
                eprintln!(
                    "Paste the private code from sq pair on your other device and press Enter."
                );
            }
            let mut line = String::new();
            std::io::stdin().lock().take(32768).read_line(&mut line)?;
            line
        }
    };
    validate_ticket(&ticket)
}

/// Checks a pairing code's shape before anything else happens. Errors never echo the
/// code: it is a single-use secret that grants access to the shared identities.
fn validate_ticket(raw: &str) -> Result<String> {
    let ticket = raw.trim();
    ensure!(
        ticket
            .strip_prefix("sq-pair:")
            .is_some_and(|rest| !rest.is_empty()),
        "Run sq pair on your other device and pass or paste the complete sq-pair: code."
    );
    ensure!(
        p2p::P2pNode::parse_ticket(ticket).is_ok(),
        "This pairing code is incomplete or damaged. Copy the whole sq-pair: code again, or get a new one with sq pair."
    );
    Ok(ticket.to_string())
}

/// Pairs over iroh with the device that issued `ticket`, then waits for a live link.
async fn join(client: &Client, ticket: &str) -> Result<()> {
    let reply = client
        .post("/v1/hosting/connect", json!({ "code": ticket }))
        .await?;
    let node_id = reply["deviceId"].as_str().context("Missing device ID")?;
    let identities: Vec<&str> = reply["vaultIds"]
        .as_array()
        .map(|ids| ids.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    await_peer(client, node_id, &identities).await
}

/// Waits briefly for a freshly joined device to connect so `sq join` reports a live link.
async fn await_peer(client: &Client, node_id: &str, identities: &[&str]) -> Result<()> {
    let mut name = node_id.to_string();
    for _ in 0..40 {
        let overview = client.get("/v1/peers", &[]).await?;
        if let Some(peer) = overview["peers"]
            .as_array()
            .and_then(|peers| peers.iter().find(|p| p["nodeId"] == node_id))
        {
            if let Some(n) = peer["name"].as_str() {
                name = n.to_string();
            }
            if peer["connected"] == true {
                let short = node_id.get(..12).unwrap_or(node_id);
                let shared = match identities {
                    [] => String::new(),
                    [one] => format!(" Sharing identity {one}."),
                    many => format!(" Sharing identities {}.", many.join(", ")),
                };
                println!("Paired with {name} (device {short}).{shared}");
                println!(
                    "Connected to {name}. Cookies and site data now sync between these devices. Check the link with sq peers."
                );
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    bail!("Paired with {name}, waiting for a connection. Run sq peers on both devices.")
}

fn local_client(port: u16, token: String) -> Result<Client> {
    Ok(Client {
        http: reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(120))
            .build()?,
        base: format!("http://127.0.0.1:{port}"),
        token,
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    #[cfg(windows)]
    let cli = windows::parse()?;
    #[cfg(not(windows))]
    let cli = Cli::parse();
    match cli.command {
        Cmd::Install {
            headless,
            agent,
            no_start,
            no_modify_path,
            extension_id,
            join: ticket,
        } => {
            // Reject a bad code before touching anything on this computer.
            let ticket = ticket.as_deref().map(validate_ticket).transpose()?;
            let data_dir = managed_data_dir(cli.data_dir)?;
            install::install(install::InstallOptions {
                headless,
                agents: agent,
                port: cli.port,
                data_dir: data_dir.clone(),
                no_start,
                no_modify_path,
                extension_ids: extension_id,
                joining: ticket.is_some(),
            })
            .await?;
            let Some(ticket) = ticket else {
                return Ok(());
            };
            println!("Pairing with the other device over a direct encrypted link…");
            let token = client_token(cli.token, Some(data_dir), cli.port)?;
            return join(&local_client(cli.port, token)?, &ticket)
                .await
                .context(
                    "Executor Browse is installed and running, but pairing did not finish. Get a fresh code with sq pair on the other device, then run ~/.local/bin/sq join here.",
                );
        }
        Cmd::NativeHost { caller: _ } => {
            return native_host::run(native_host::Options {
                port: cli.port,
                data_dir: managed_data_dir(cli.data_dir)?,
                token: cli.token,
            })
            .await;
        }
        Cmd::Start => {
            return install::start(cli.port, managed_data_dir(cli.data_dir)?, false)
                .await
                .map(drop);
        }
        Cmd::Stop => return service::stop().await,
        Cmd::Restart => {
            service::stop().await?;
            return install::start(cli.port, managed_data_dir(cli.data_dir)?, false)
                .await
                .map(drop);
        }
        Cmd::Background { headless } => {
            #[cfg(unix)]
            rustix::process::setsid()?;
            // Headless servers prelaunch Chromium and load synced cookies into it. Desktops
            // leave the browser off: sync only stores data, and `sq open` or MCP launches
            // Chromium on demand.
            return serve(ServeOptions {
                port: cli.port,
                dir: managed_data_dir(cli.data_dir)?,
                name: None,
                lazy_browser: !headless,
                no_browser: !headless,
                headed: false,
                sidecar: false,
                control_token_file: None,
                managed: Some(headless),
            })
            .await;
        }
        Cmd::Uninstall => return install::uninstall().await,
        Cmd::Update { from } => return install::update(from).await,
        Cmd::Doctor => {
            let token = client_token(cli.token, cli.data_dir, cli.port).ok();
            return install::doctor(cli.port, token).await;
        }
        _ => {}
    }
    if let Cmd::Serve {
        name,
        lazy_browser,
        no_browser,
        headed,
        sidecar,
        control_token_file,
    } = cli.command
    {
        return serve(ServeOptions {
            port: cli.port,
            dir: resolve_data_dir(cli.data_dir)?,
            name,
            lazy_browser: lazy_browser || sidecar,
            no_browser,
            headed,
            sidecar,
            control_token_file,
            managed: None,
        })
        .await;
    }
    let base = format!("http://127.0.0.1:{}", cli.port);
    if matches!(cli.command, Cmd::Mcp) {
        // An agent launching the configured MCP entry starts the managed service on demand.
        let managed = install::start(cli.port, managed_data_dir(cli.data_dir.clone())?, true)
            .await?
            .map(|(_, dir)| dir);
        let token = client_token(
            cli.token.clone(),
            cli.data_dir.clone().or(managed),
            cli.port,
        )?;
        return mcp::serve_stdio(base, token).await;
    }
    let token = client_token(cli.token.clone(), cli.data_dir.clone(), cli.port)?;
    let client = local_client(cli.port, token)?;
    let identity = cli.identity.clone();
    let route = ToolRoute {
        identity: identity.clone(),
        target: cli.target.clone(),
        strict: cli.strict,
        peer_target: cli.peer_target.clone(),
    };
    let mut save_screenshot: Option<PathBuf> = None;
    let data = match cli.command {
        Cmd::Serve { .. }
        | Cmd::Mcp
        | Cmd::Install { .. }
        | Cmd::Start
        | Cmd::Stop
        | Cmd::Restart
        | Cmd::Background { .. }
        | Cmd::Update { .. }
        | Cmd::Uninstall
        | Cmd::Doctor
        | Cmd::NativeHost { .. } => unreachable!(),
        Cmd::Status => client.get("/v1/status", &[]).await?,
        Cmd::Identities { action } => match action.unwrap_or(IdentityCmd::List) {
            IdentityCmd::List => client.get("/v1/vaults", &[]).await?,
            IdentityCmd::Create { name, id, color } => {
                client
                    .post("/v1/vaults", json!({ "name": name, "vaultId": id, "color": color }))
                    .await?
            }
            IdentityCmd::Rename { identity_id, name } => client.patch(&format!("/v1/vaults/{identity_id}"), json!({ "name": name })).await?,
            IdentityCmd::Delete { identity_id } => client.delete(&format!("/v1/vaults/{identity_id}")).await?,
            IdentityCmd::Default { identity_id } => {
                client
                    .patch(&format!("/v1/vaults/{identity_id}"), json!({ "makeDefault": true }))
                    .await?
            }
            IdentityCmd::Bind { context_id, identity_id } => {
                client
                    .post("/v1/vaults/bindings", json!({ "contextId": context_id, "vaultId": identity_id }))
                    .await?
            }
            IdentityCmd::Unbind { context_id } => client.delete(&format!("/v1/vaults/bindings/{context_id}")).await?,
        },
        Cmd::Pair { share } => {
            let body = if share.is_empty() { json!({}) } else { json!({ "vaultIds": share }) };
            let reply = client.post("/v1/hosting/pair", body).await?;
            if std::io::stdout().is_terminal() {
                eprintln!(
                    "On your other computer, run sq join and paste the next line, or pass it as sq join <code>. Keep it private. It works once and expires in 15 minutes."
                );
            }
            println!("{}", reply["code"].as_str().context("Missing pairing code")?);
            return Ok(());
        }
        Cmd::Join { ticket } => return join(&client, &read_ticket(ticket)?).await,
        Cmd::Peers => client.get("/v1/peers", &[]).await?,
        Cmd::Revoke { node_id } => client.delete(&format!("/v1/peers/{node_id}")).await?,
        Cmd::Conflicts { action } => match action.unwrap_or(ConflictCmd::List) {
            ConflictCmd::List => client.get("/v1/conflicts", &identity_query(&identity)).await?,
            ConflictCmd::Restore { conflict_id } => client.post(&format!("/v1/conflicts/{conflict_id}/restore"), json!({ "vaultId": identity })).await?,
            ConflictCmd::Dismiss { conflict_id } => client.post(&format!("/v1/conflicts/{conflict_id}/dismiss"), json!({ "vaultId": identity })).await?,
        },
        Cmd::Open { url, tab, force_hydrate, background } => {
            client
                .tool("browser_open_tab", json!({ "url": url, "tabId": tab, "forceHydrate": force_hydrate, "active": !background }), &route)
                .await?
        }
        Cmd::Tabs { synced, q } => {
            if synced {
                let mut query = identity_query(&identity);
                query.extend(q.map(|q| ("q", q)));
                client.get("/v1/tabs", &query).await?
            } else {
                client.tool("browser_list_tabs", json!({}), &route).await?
            }
        }
        Cmd::Snapshot { tab } => client.tool("browser_snapshot", json!({ "tabId": tab }), &route).await?,
        Cmd::Screenshot { tab, out } => {
            save_screenshot = out;
            client.tool("browser_screenshot", json!({ "tabId": tab }), &route).await?
        }
        Cmd::Eval { expression, tab } => {
            client
                .tool("browser_eval", json!({ "expression": expression, "tabId": tab }), &route)
                .await?
        }
        Cmd::Click { tab, selector, x, y } => {
            client
                .tool(
                    "browser_action",
                    json!({ "action": "click", "tabId": tab, "selector": selector, "x": x, "y": y }),
                    &route,
                )
                .await?
        }
        Cmd::Type { text, tab, selector, enter } => {
            client
                .tool(
                    "browser_action",
                    json!({ "action": "type", "text": text, "tabId": tab, "selector": selector, "enter": enter }),
                    &route,
                )
                .await?
        }
        Cmd::Dialog { answer, text, tab } => {
            let args = json!({ "action": "dialog", "accept": answer == "accept", "text": text, "tabId": tab });
            client.tool("browser_action", args, &route).await?
        }
        Cmd::CloseTab { tab_id } => client.tool("browser_close_tab", json!({ "tabId": tab_id }), &route).await?,
        Cmd::Fetch { url, method, headers, body, via } => {
            let args = json!({ "url": url, "method": method, "headers": parse_headers(&headers)?, "body": body, "via": via });
            client.tool("browser_fetch", args, &route).await?
        }
        Cmd::LocalSites { action } => {
            let current = client.get("/v1/hosting/status", &[]).await?;
            let mut sites: Vec<String> =
                serde_json::from_value(current["localSites"]["sites"].clone())
                    .context("Update sq to keep sites on this device")?;
            let body = match action.unwrap_or(LocalSitesCmd::List) {
                LocalSitesCmd::List => {
                    println!("{}", serde_json::to_string_pretty(&current["localSites"])?);
                    return Ok(());
                }
                LocalSitesCmd::Google { choice } => json!({ "google": choice == "keep" }),
                LocalSitesCmd::Keep { site } => {
                    sites.push(site);
                    json!({ "sites": sites })
                }
                LocalSitesCmd::Sync { site } => {
                    let key = squishy::sync::site_key(&site).unwrap_or(site);
                    sites.retain(|s| *s != key);
                    json!({ "sites": sites })
                }
            };
            client.post("/v1/hosting/local-sites", body).await?
        }
        Cmd::Dbsc { action } => match action.unwrap_or(DbscCmd::Status) {
            DbscCmd::Status => client.get("/v1/dbsc/sites", &identity_query(&identity)).await?,
            DbscCmd::Protect { site } => client.post("/v1/dbsc/sites", json!({ "vault": identity, "site": site })).await?,
            DbscCmd::Unprotect { site } => {
                let mut query = identity_query(&identity);
                query.push(("site", site));
                client.delete_with("/v1/dbsc/sites", &query).await?
            }
        },
        Cmd::Login { url } => {
            let reply = client.post("/v1/takeover/start", json!({ "url": url, "vault": identity, "target": cli.target })).await?;
            let live = reply["liveUrl"].as_str().context("Missing live view URL")?;
            eprintln!(
                "Open this link in a browser on this computer to sign in. Agents wait until you press Done. Keep it private: it controls the tab."
            );
            println!("{live}");
            if cli.target.as_deref().is_some_and(|t| {
                !t.trim().is_empty()
                    && !t.eq_ignore_ascii_case("auto")
                    && !t.eq_ignore_ascii_case("headless")
            }) {
                let device = reply["deviceName"].as_str().context("Missing sign-in device")?;
                eprintln!("Waiting for sign-in on {device}…");
                loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    let pending = client.get("/v1/takeover/pending", &[]).await?;
                    if !pending["takeovers"].as_array().context("Missing pending sign-ins")?
                        .iter().any(|t| t["takeoverId"] == reply["takeoverId"]) {
                        break;
                    }
                }
                eprintln!("Sign-in on {device} ended.");
            }
            return Ok(());
        }
        Cmd::Bookmarks { q, limit } => {
            let mut query = identity_query(&identity);
            query.push(("limit", limit.to_string()));
            query.extend(q.map(|q| ("q", q)));
            client.get("/v1/bookmarks", &query).await?
        }
        Cmd::History { q, limit } => {
            let mut query = identity_query(&identity);
            query.push(("limit", limit.to_string()));
            query.extend(q.map(|q| ("q", q)));
            client.get("/v1/history", &query).await?
        }
        Cmd::Origins { q } => {
            let mut query = identity_query(&identity);
            query.extend(q.map(|q| ("q", q)));
            client.get("/v1/origins", &query).await?
        }
        Cmd::Cookies { domain, q, values, limit } => {
            let mut query = identity_query(&identity);
            query.push(("limit", limit.to_string()));
            query.push(("values", values.to_string()));
            query.extend(domain.map(|d| ("domain", d)));
            query.extend(q.map(|q| ("q", q)));
            client.get("/v1/cookies", &query).await?
        }
        Cmd::Tokens { action } => match action.unwrap_or(TokenCmd::List) {
            TokenCmd::List => client.get("/v1/agent-access/clients", &[]).await?,
            TokenCmd::Create { name, allow } => {
                let body = if allow.is_empty() {
                    json!({ "name": name })
                } else {
                    json!({ "name": name, "vaultIds": allow })
                };
                client.post("/v1/agent-access/tokens", body).await?
            }
            TokenCmd::Revoke { client_id } => {
                client
                    .post(&format!("/v1/agent-access/clients/{client_id}/revoke"), json!({}))
                    .await?
            }
            TokenCmd::Approve { request_id } => {
                client
                    .post(&format!("/v1/agent-access/requests/{request_id}/approve"), json!({}))
                    .await?
            }
            TokenCmd::Deny { request_id } => {
                client
                    .post(&format!("/v1/agent-access/requests/{request_id}/deny"), json!({}))
                    .await?
            }
        },
    };
    print_result(data, save_screenshot)
}

fn print_result(mut data: Value, save_screenshot: Option<PathBuf>) -> Result<()> {
    if let Some(out) = save_screenshot {
        let Some(b64) = data.get("image").and_then(Value::as_str) else {
            bail!("The response did not include a screenshot");
        };
        std::fs::write(&out, decode_png_b64(b64)?)?;
        eprintln!("Saved screenshot to {}", out.display());
    }
    if let Some(record) = data.as_object_mut()
        && let Some(image) = record.remove("image")
    {
        let len = image.as_str().map(str::len).unwrap_or(0);
        record.insert("imageBytes".to_string(), json!(len * 3 / 4));
    }
    println!("{}", serde_json::to_string_pretty(&data)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use clap::CommandFactory;

    use super::*;

    #[test]
    fn help_identifies_executor_browse_and_keeps_the_sq_command() {
        let mut cmd = Cli::command();
        let help = cmd.render_long_help().to_string();
        assert!(help.starts_with("Executor Browse "), "{help}");
        assert!(help.contains("Usage: sq "), "{help}");
        assert!(help.contains("https://executor.sh/browse\n"), "{help}");
        assert!(
            help.contains("https://executor.sh/browse/privacy"),
            "{help}"
        );
    }

    /// Help text names identities everywhere; `vaults` / `--vault` parse as hidden aliases.
    #[test]
    fn cli_says_identity_and_keeps_vault_aliases() {
        let mut cmd = Cli::command();
        let mut help = cmd.render_long_help().to_string();
        for sub in ["identities", "pair", "tokens"] {
            let sub = cmd.find_subcommand_mut(sub).unwrap();
            help += &sub.render_long_help().to_string();
            for nested in sub.get_subcommands_mut() {
                help += &nested.render_long_help().to_string();
            }
        }
        assert!(!help.to_lowercase().contains("vault"), "{help}");
        assert!(help.contains("--identity <IDENTITY>"));

        let cli = Cli::try_parse_from(["sq", "--vault", "work", "vaults", "bind", "ctx", "work"])
            .unwrap();
        assert_eq!(cli.identity.as_deref(), Some("work"));
        assert!(matches!(
            cli.command,
            Cmd::Identities { action: Some(IdentityCmd::Bind { ref context_id, ref identity_id }) }
                if context_id == "ctx" && identity_id == "work"
        ));
        let cli = Cli::try_parse_from(["sq", "identities", "--identity", "personal"]).unwrap();
        assert_eq!(cli.identity.as_deref(), Some("personal"));
        assert!(matches!(cli.command, Cmd::Identities { action: None }));
    }

    /// Chrome appends the caller origin (and `--parent-window=` on Windows) to the host command.
    #[test]
    fn native_host_ignores_browser_arguments() {
        for args in [
            &["sq", "native-host"][..],
            &[
                "sq",
                "native-host",
                "chrome-extension://ofifpnmjlonfihnbijmopbgdffliidoj/",
            ],
            &[
                "sq",
                "--port",
                "9",
                "native-host",
                "chrome-extension://x/",
                "--parent-window=0",
            ],
            &[
                "sq",
                "native-host",
                "--parent-window=0",
                "chrome-extension://x/",
            ],
        ] {
            let cli = Cli::try_parse_from(args).unwrap_or_else(|e| panic!("{args:?}: {e}"));
            assert!(matches!(cli.command, Cmd::NativeHost { .. }), "{args:?}");
        }
        let help = Cli::command().render_long_help().to_string();
        assert!(!help.contains("native-host"), "{help}");
    }

    fn ticket() -> String {
        use base64::Engine;
        let key = iroh::SecretKey::from_bytes(&[7; 32]);
        let ticket = p2p::PairTicket {
            node_id: key.public().to_string(),
            name: "server".into(),
            addr: iroh::EndpointAddr::new(key.public()),
            secret: "private-pairing-secret".into(),
            vault_ids: vec!["personal".into()],
        };
        let json = serde_json::to_vec(&ticket).unwrap();
        format!(
            "sq-pair:{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json)
        )
    }

    #[test]
    fn pairing_codes_are_validated_without_echoing_them() {
        let good = ticket();
        assert_eq!(validate_ticket(&format!("  {good}\n")).unwrap(), good);
        let truncated = &good[..good.len() - 9];
        for bad in [
            "",
            "sq-pair:",
            "  sq-pair:  ",
            "pair:abc",
            "SQ-PAIR:abc",
            "sq-pair:not base64!",
            "sq-pair:e30",
            truncated,
        ] {
            let message = format!("{:#}", validate_ticket(bad).unwrap_err());
            assert!(message.contains("sq pair"), "{bad:?}: {message}");
            if bad.len() > 12 {
                assert!(!message.contains(&bad[8..]), "{message}");
            }
            assert!(!message.contains("private-pairing-secret"), "{message}");
        }
    }

    #[test]
    fn install_join_takes_a_code_and_needs_the_service() {
        let good = ticket();
        let cli = Cli::try_parse_from(["sq", "install", "--headless", "--join", &good]).unwrap();
        assert!(matches!(
            cli.command,
            Cmd::Install { headless: true, join: Some(ref code), .. } if *code == good
        ));
        let cli = Cli::try_parse_from(["sq", "install", &format!("--join={good}")]).unwrap();
        assert!(matches!(cli.command, Cmd::Install { join: Some(ref code), .. } if *code == good));
        let cli = Cli::try_parse_from(["sq", "install"]).unwrap();
        assert!(matches!(cli.command, Cmd::Install { join: None, .. }));
        assert!(Cli::try_parse_from(["sq", "install", "--join"]).is_err());
        let error = Cli::try_parse_from(["sq", "install", "--no-start", "--join", &good])
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains("--no-start"), "{error}");
        assert!(!error.contains(&good[8..]), "{error}");
        let help = Cli::command()
            .find_subcommand_mut("install")
            .unwrap()
            .render_long_help()
            .to_string();
        assert!(help.contains("--join <CODE>"), "{help}");
    }

    #[test]
    fn fetch_dbsc_and_login_parse_with_pinned_routing() {
        let cli = Cli::try_parse_from([
            "sq",
            "--target",
            "desk",
            "--peer-target",
            "headless",
            "--strict",
            "fetch",
            "https://vault.test/api/me",
            "-H",
            "Accept: application/json",
            "--via",
            "browser",
        ])
        .unwrap();
        assert!(cli.strict);
        assert_eq!(cli.peer_target.as_deref(), Some("headless"));
        assert!(matches!(
            cli.command,
            Cmd::Fetch { ref via, ref method, ref headers, .. }
                if via == "browser" && method == "GET" && headers == &["Accept: application/json"]
        ));
        assert!(Cli::try_parse_from(["sq", "fetch", "https://x.test", "--via", "chrome"]).is_err());
        assert!(Cli::try_parse_from(["sq", "--peer-target", "desk", "tabs"]).is_err());
        let cli = Cli::try_parse_from(["sq", "dbsc", "protect", "vault.test"]).unwrap();
        assert!(matches!(
            cli.command,
            Cmd::Dbsc { action: Some(DbscCmd::Protect { ref site }) } if site == "vault.test"
        ));
        assert!(matches!(
            Cli::try_parse_from(["sq", "dbsc"]).unwrap().command,
            Cmd::Dbsc { action: None }
        ));
        let cli = Cli::try_parse_from(["sq", "login", "https://vault.test/login"]).unwrap();
        assert!(matches!(cli.command, Cmd::Login { ref url } if url == "https://vault.test/login"));

        let headers = parse_headers(&["X-A: 1".into(), "X-B:two: parts ".into()]).unwrap();
        assert_eq!(headers["X-A"], "1");
        assert_eq!(headers["X-B"], "two: parts");
        assert!(parse_headers(&["no colon".into()]).is_err());
        assert!(parse_headers(&[": empty".into()]).is_err());
    }

    #[test]
    fn install_accepts_comma_separated_extension_ids() {
        let cli = Cli::try_parse_from([
            "sq",
            "install",
            "--extension-id",
            "a,b",
            "--extension-id",
            "c",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Cmd::Install { ref extension_id, .. } if extension_id == &["a", "b", "c"]
        ));
    }
}
