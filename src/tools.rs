//! The canonical browser tools, shared by MCP (stdio + HTTP), `POST /v1/tools/{name}` (CLI)
//! and peer commands. Every call is authorized against the caller's identity scope, then routed:
//! `auto` → attached native Executor Browse → attached extension (with `tab-commands`) → the
//! identity's isolated headless Chromium; or an explicit `native` / `extension` / `headless` /
//! `<clientId>` / `<peer name or nodeId>` target. A paired device's own browser is chosen with
//! `peerTarget`, and `strict` turns every fallback into an error.
//!
//! `browser_fetch` runs `via` the daemon (the synced jar) or the headless Chromium. Sites whose
//! session is bound to this device (DBSC) only ever run in Chromium, which can refresh them.

use std::time::Duration;

use anyhow::{Result, anyhow, bail, ensure};
use axum::http::StatusCode;
use serde_json::{Map, Value, json};

use crate::{
    agents::Principal,
    browser::{ClickRequest, TypeRequest, VaultBrowser},
    protocol::{AppState, ClientHandle, Requester, status_json},
    sync::{bad_request, forbidden, http_err, normalize_origin, site_key, valid_http_url},
};

/// Tools a paired device may invoke on this daemon (browser tab work in a shared identity only).
pub const PEER_TOOLS: [&str; 9] = [
    "browser_request_login",
    "browser_open_tab",
    "browser_list_tabs",
    "browser_close_tab",
    "browser_snapshot",
    "browser_screenshot",
    "browser_eval",
    "browser_action",
    "browser_fetch",
];

fn canonical(name: &str) -> &str {
    match name {
        "browser_vaults" => "browser_contexts",
        "browser_peers" => "browser_devices",
        other => other,
    }
}

/// Arguments naming the identity a call operates on, in precedence order. `vault` / `vaultId` are
/// the original names; Executor Browse's sidecar and older agents still send them.
const IDENTITY_KEYS: [&str; 4] = ["identity", "identityId", "vault", "vaultId"];
const IDENTITY_PROP: &str = r#"{ "type": "string", "description": "Identity id; defaults to the daemon's default identity" }"#;
const VAULT_PROP: &str =
    r#"{ "type": "string", "description": "Deprecated alias for `identity`" }"#;
const IDENTITY_ID_PROP: &str = r#"{ "type": "string", "description": "Identity id" }"#;
const VAULT_ID_PROP: &str =
    r#"{ "type": "string", "description": "Deprecated alias for `identityId`" }"#;
const TARGET_PROP: &str = r#"{ "type": "string", "description": "\"auto\" (default: Executor Browse, then the extension, then headless Chromium), \"native\", \"extension\", \"headless\", a client id, or a paired device name or node id. Local keywords are case-insensitive. Use the full node id for a device with a reserved or ambiguous name." }"#;
const TAB_PROP: &str = r#"{ "type": "string", "description": "Tab id. Required when multiple native web tabs are open in the selected Space." }"#;
const STRICT_PROP: &str = r#"{ "type": "boolean", "description": "Fail instead of falling back to another browser. Needs an explicit target, and peerTarget when target is a paired device." }"#;
const PEER_TARGET_PROP: &str = r#"{ "type": "string", "enum": ["auto", "native", "extension", "headless"], "description": "Browser on the paired device named by target (default auto)" }"#;
const VIA_PROP: &str = r#"{ "type": "string", "enum": ["auto", "browser", "daemon"], "default": "auto", "description": "\"daemon\" sends the identity's synced cookies from the daemon. \"browser\" runs the request in the headless Chromium, which refreshes device-bound (DBSC) sessions. \"auto\" uses the browser for device-bound sites and the daemon otherwise." }"#;

fn schema(props: &[(&str, &str)], required: &[&str]) -> Value {
    let mut map = Map::new();
    for (name, raw) in props {
        map.insert(
            (*name).to_string(),
            serde_json::from_str(raw).expect("valid schema literal"),
        );
    }
    json!({ "type": "object", "properties": map, "required": required, "additionalProperties": false })
}

pub fn tool_definitions() -> Value {
    json!([
        {
            "name": "browser_status",
            "description": "Check the Executor Browse daemon, peer connections, attached browsers, identities, headless browsers and sync counts.",
            "inputSchema": schema(&[], &[]),
        },
        {
            "name": "browser_contexts",
            "description": "List or manage identities and context/Space bindings. Alias: browser_vaults.",
            "inputSchema": schema(&[
                ("action", r#"{ "type": "string", "enum": ["list", "create", "rename", "delete", "bind", "unbind", "set-default"], "default": "list" }"#),
                ("identityId", IDENTITY_ID_PROP),
                ("vaultId", VAULT_ID_PROP),
                ("name", r#"{ "type": "string" }"#),
                ("color", r##"{ "type": "string", "description": "#rrggbb" }"##),
                ("contextId", r#"{ "type": "string", "description": "StoragePartition / Chrome profile context id" }"#),
            ], &[]),
        },
        {
            "name": "browser_devices",
            "description": "List paired devices (with shared identities and live connection state) and attached local browser clients. Alias: browser_peers.",
            "inputSchema": schema(&[], &[]),
        },
        {
            "name": "browser_open_tab",
            "description": "Open a URL with the identity's synced session (cookies, localStorage, IndexedDB, OPFS).",
            "inputSchema": schema(&[
                ("url", r#"{ "type": "string", "description": "http(s) URL" }"#),
                ("identity", IDENTITY_PROP), ("vault", VAULT_PROP),
                ("target", TARGET_PROP), ("strict", STRICT_PROP), ("peerTarget", PEER_TARGET_PROP),
                ("tabId", r#"{ "type": "string", "description": "Reuse an existing tab" }"#),
                ("forceHydrate", r#"{ "type": "boolean" }"#),
                ("active", r#"{ "type": "boolean", "description": "false opens the tab behind the one the person is using. Then pass its tabId to every later command: without one, a command uses the tab in front. A page that only draws while visible may need true." }"#),
            ], &["url"]),
        },
        {
            "name": "browser_list_tabs",
            "description": "List open tabs on the routed browser.",
            "inputSchema": schema(&[("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP), ("strict", STRICT_PROP), ("peerTarget", PEER_TARGET_PROP)], &[]),
        },
        {
            "name": "browser_close_tab",
            "description": "Close a tab.",
            "inputSchema": schema(&[("tabId", r#"{ "type": "string" }"#), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP), ("strict", STRICT_PROP), ("peerTarget", PEER_TARGET_PROP)], &["tabId"]),
        },
        {
            "name": "browser_snapshot",
            "description": "Interactive elements and visible text of a tab. Headless refs work as selectors on that tab until its next snapshot or navigation.",
            "inputSchema": schema(&[("tabId", TAB_PROP), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP), ("strict", STRICT_PROP), ("peerTarget", PEER_TARGET_PROP)], &[]),
        },
        {
            "name": "browser_screenshot",
            "description": "PNG screenshot of a tab.",
            "inputSchema": schema(&[("tabId", TAB_PROP), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP), ("strict", STRICT_PROP), ("peerTarget", PEER_TARGET_PROP)], &[]),
        },
        {
            "name": "browser_eval",
            "description": "Evaluate a JavaScript expression in a tab and return the JSON result.",
            "inputSchema": schema(&[
                ("expression", r#"{ "type": "string" }"#),
                ("tabId", TAB_PROP), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP),
                ("strict", STRICT_PROP), ("peerTarget", PEER_TARGET_PROP),
            ], &["expression"]),
        },
        {
            "name": "browser_action",
            "description": "Interact with a tab: click (selector or x,y), type (text, optional selector), press (key), navigate (url), scroll (x,y,deltaX,deltaY) or, in the headless browser, answer an open dialog (accept, text).",
            "inputSchema": schema(&[
                ("action", r#"{ "type": "string", "enum": ["click", "type", "press", "navigate", "scroll", "dialog"] }"#),
                ("selector", r#"{ "type": "string", "description": "CSS selector or a ref from the latest headless snapshot of this tab, such as @e1" }"#),
                ("x", r#"{ "type": "number" }"#),
                ("y", r#"{ "type": "number" }"#),
                ("deltaX", r#"{ "type": "number" }"#),
                ("deltaY", r#"{ "type": "number" }"#),
                ("text", r#"{ "type": "string" }"#),
                ("key", r#"{ "type": "string" }"#),
                ("url", r#"{ "type": "string" }"#),
                ("enter", r#"{ "type": "boolean" }"#),
                ("accept", r#"{ "type": "boolean", "description": "For dialog: true accepts it, false dismisses it. Pass text to fill in a prompt." }"#),
                ("tabId", TAB_PROP), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP),
                ("strict", STRICT_PROP), ("peerTarget", PEER_TARGET_PROP),
            ], &["action"]),
        },
        {
            "name": "browser_fetch",
            "description": "HTTP request with the identity's session for the URL (redirects are not followed). Device-bound (DBSC) sites run in the headless Chromium so their bound cookies refresh.",
            "inputSchema": schema(&[
                ("url", r#"{ "type": "string" }"#),
                ("method", r#"{ "type": "string", "default": "GET" }"#),
                ("headers", r#"{ "type": "object", "additionalProperties": { "type": "string" } }"#),
                ("body", r#"{ "type": "string" }"#),
                ("via", VIA_PROP),
                ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP),
                ("strict", STRICT_PROP), ("peerTarget", PEER_TARGET_PROP),
            ], &["url"]),
        },
        {
            "name": "browser_request_login",
            "description": "Ask the user to sign in on this device or a paired device. Wait for handback before retrying.",
            "inputSchema": schema(&[
                ("url", r#"{ "type": "string", "description": "http(s) sign-in URL" }"#),
                ("reason", r#"{ "type": "string" }"#),
                ("identity", IDENTITY_PROP), ("vault", VAULT_PROP),
                ("target", r#"{ "type": "string", "description": "Paired device name or id, or auto for this device" }"#),
            ], &["url"]),
        },
        {
            "name": "browser_origins",
            "description": "List synced site origins with localStorage, IndexedDB and OPFS counts.",
            "inputSchema": schema(&[("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("query", r#"{ "type": "string" }"#)], &[]),
        },
        {
            "name": "browser_conflicts",
            "description": "List, restore or dismiss stashed per-site session conflicts.",
            "inputSchema": schema(&[
                ("identity", IDENTITY_PROP), ("vault", VAULT_PROP),
                ("action", r#"{ "type": "string", "enum": ["list", "restore", "dismiss"], "default": "list" }"#),
                ("conflictId", r#"{ "type": "string" }"#),
            ], &[]),
        },
    ])
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    str_arg(args, key).ok_or_else(|| bad_request(format!("Missing required argument: {key}")))
}

/// The identity a call names explicitly, from `identity`, `identityId` or the legacy `vault` /
/// `vaultId`.
fn identity_arg(args: &Value) -> Option<&str> {
    IDENTITY_KEYS.iter().find_map(|key| str_arg(args, key))
}

fn effective_default(principal: &Principal, default: String) -> Option<String> {
    match principal {
        Principal::Agent(scope) if !scope.allows(&default) => match scope.vault_ids.as_slice() {
            [only] => Some(only.clone()),
            _ => None,
        },
        Principal::Peer { vault } => Some(vault.clone()),
        _ => Some(default),
    }
}

/// Resolves and authorizes the identity (vault) a tool call operates on.
async fn resolve_vault(state: &AppState, principal: &Principal, args: &Value) -> Result<String> {
    let vault = match identity_arg(args) {
        Some(v) => state.store.resolve_vault(Some(v)).await?,
        None => effective_default(principal, state.store.default_vault().await?)
            .ok_or_else(|| bad_request("This token covers several identities; pass `identity`"))?,
    };
    ensure!(
        principal.allows(&vault),
        forbidden(format!(
            "This token is not authorized for identity '{vault}'"
        ))
    );
    Ok(vault)
}

enum Route {
    Client(ClientHandle),
    Headless(VaultBrowser),
    Peer { node: String, display: String },
}

/// The local browser keywords a target (or a paired device's `peerTarget`) may name.
const BROWSER_KEYWORDS: [&str; 4] = ["auto", "native", "extension", "headless"];

/// Where a tab tool call should run, as the caller asked.
#[derive(Debug, PartialEq, Eq)]
struct RouteRequest {
    /// `auto`, a local browser keyword (lowercase), a client id or a paired device.
    target: String,
    strict: bool,
    /// The browser to use on the paired device `target` names.
    peer_target: Option<&'static str>,
}

impl RouteRequest {
    fn parse(args: &Value) -> Result<Self> {
        let target = match args.get("target") {
            None => "auto",
            Some(_) => str_arg(args, "target")
                .ok_or_else(|| bad_request("Expected a nonempty browser target string"))?,
        };
        let target = match BROWSER_KEYWORDS
            .iter()
            .find(|k| k.eq_ignore_ascii_case(target))
        {
            Some(keyword) => (*keyword).to_string(),
            None => target.to_string(),
        };
        let strict = match args.get("strict") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => bail!(bad_request("Expected strict to be true or false")),
        };
        let peer_target = match args.get("peerTarget") {
            None | Some(Value::Null) => None,
            Some(_) => {
                let raw = str_arg(args, "peerTarget").unwrap_or_default();
                Some(
                    *BROWSER_KEYWORDS
                        .iter()
                        .find(|k| k.eq_ignore_ascii_case(raw))
                        .ok_or_else(|| {
                            bad_request("peerTarget must be auto, native, extension or headless")
                        })?,
                )
            }
        };
        ensure!(
            !strict || target != "auto",
            bad_request(
                "strict routing needs an explicit target: native, extension, headless, a client id or a paired device"
            )
        );
        Ok(Self {
            target,
            strict,
            peer_target,
        })
    }

    fn is_auto(&self) -> bool {
        self.target == "auto"
    }

    /// Checks the options that only make sense for the route `target` resolved to.
    fn check(&self, route: &Route) -> Result<()> {
        if let Route::Peer { .. } = route {
            ensure!(
                !self.strict || self.peer_target.is_some_and(|t| t != "auto"),
                bad_request(
                    "strict routing to a paired device needs peerTarget: native, extension or headless"
                )
            );
        } else {
            ensure!(
                self.peer_target.is_none(),
                bad_request("peerTarget applies only when target names a paired device")
            );
        }
        Ok(())
    }

    /// The arguments a paired device receives: its own browser as `target`, and `strict`.
    fn forwarded(&self, args: &Value) -> Value {
        let mut forwarded = tool_params(args);
        forwarded["target"] = json!(self.peer_target.unwrap_or("auto"));
        if self.strict {
            forwarded["strict"] = json!(true);
        }
        forwarded
    }

    /// A strict call fails if the device ran it elsewhere, e.g. an older device that ignores
    /// `target` and still routes `auto`.
    fn check_peer_result(&self, display: &str, result: &Value) -> Result<()> {
        if let (true, Some(wanted)) = (self.strict, self.peer_target) {
            let ran = result.get("target").and_then(Value::as_str);
            ensure!(
                ran == Some(wanted),
                http_err(
                    StatusCode::BAD_GATEWAY,
                    format!(
                        "Device '{display}' ran the command in {} instead of {wanted}",
                        ran.unwrap_or("an unknown browser")
                    )
                )
            );
        }
        Ok(())
    }
}

/// The browser a paired device's command runs in here. `requested` is the `target` the device
/// sent (its `peerTarget`). A sidecar keeps remote tab commands in its own Executor Browse, since
/// it may reconnect to peers before that browser reattaches; `browser_fetch` is exempt.
pub fn peer_command_target(
    requested: Option<&Value>,
    strict: bool,
    sidecar: bool,
    tool: &str,
) -> Result<&'static str> {
    let requested = match requested {
        None => "auto",
        Some(value) => value
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| bad_request("Expected a nonempty browser target string"))?,
    };
    let target = *BROWSER_KEYWORDS
        .iter()
        .find(|k| k.eq_ignore_ascii_case(requested))
        .ok_or_else(|| {
            forbidden("Paired devices may only target auto, native, extension or headless")
        })?;
    ensure!(
        !strict || target != "auto",
        bad_request("strict routing needs an explicit target")
    );
    if !sidecar || matches!(tool, "browser_fetch" | "browser_request_login") {
        return Ok(target);
    }
    match target {
        "auto" | "native" => Ok("native"),
        other if strict => Err(unavailable(format!(
            "This device runs remote tab commands only in its Executor Browse, not {other}"
        ))),
        _ => Ok("native"),
    }
}

async fn route(
    state: &AppState,
    principal: &Principal,
    vault: &str,
    req: &RouteRequest,
) -> Result<Route> {
    let hub = &state.hub;
    match req.target.as_str() {
        "auto" => {
            if let Some(c) = hub.find_client(vault, Some("native"), "executor-commands") {
                return Ok(Route::Client(c));
            }
            if let Some(c) = hub.find_client(vault, Some("extension"), "tab-commands") {
                return Ok(Route::Client(c));
            }
            Ok(Route::Headless(state.browser.vault(vault)))
        }
        "native" => hub
            .find_client(vault, Some("native"), "executor-commands")
            .map(Route::Client)
            .ok_or_else(|| {
                unavailable(format!(
                    "No live Executor Browse client is attached for identity '{vault}'"
                ))
            }),
        "extension" => hub
            .find_client(vault, Some("extension"), "tab-commands")
            .map(Route::Client)
            .ok_or_else(|| {
                unavailable(format!(
                    "No extension with tab-commands is attached for identity '{vault}'"
                ))
            }),
        "headless" => Ok(Route::Headless(state.browser.vault(vault))),
        target => {
            ensure!(
                !matches!(principal, Principal::Peer { .. }),
                forbidden("Peer commands cannot be forwarded to another device")
            );
            resolve_named_target(state, vault, target).await
        }
    }
}

/// How `browser_fetch` reaches the site.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FetchVia {
    Auto,
    Browser,
    Daemon,
}

impl FetchVia {
    fn parse(args: &Value) -> Result<Self> {
        match args.get("via") {
            None | Some(Value::Null) => Ok(Self::Auto),
            Some(_) => match str_arg(args, "via").map(str::to_ascii_lowercase).as_deref() {
                Some("auto") => Ok(Self::Auto),
                Some("browser") => Ok(Self::Browser),
                Some("daemon") => Ok(Self::Daemon),
                _ => Err(bad_request("via must be auto, browser or daemon")),
            },
        }
    }

    /// Whether the request runs in Chromium. A device-bound site never goes through the
    /// daemon: its synced cookies are stale copies that only this device's key can refresh.
    fn uses_browser(self, protected_site: Option<&str>) -> Result<bool> {
        match (self, protected_site) {
            (Self::Daemon, Some(site)) => Err(http_err(
                StatusCode::CONFLICT,
                format!(
                    "Site '{site}' is protected by a device-bound session (DBSC). Use via='browser' so Chromium handles bound cookie refresh."
                ),
            )),
            (Self::Daemon, None) => Ok(false),
            (Self::Browser, _) | (Self::Auto, Some(_)) => Ok(true),
            (Self::Auto, None) => Ok(false),
        }
    }
}

/// Runs `browser_fetch` on this device, for the attached `client` the route chose or else the
/// headless browser.
async fn local_fetch(
    state: &AppState,
    vault: &str,
    req: &RouteRequest,
    client: Option<ClientHandle>,
    via: FetchVia,
    args: &Value,
) -> Result<Value> {
    let url = required(args, "url")?;
    ensure!(valid_http_url(url), bad_request("Expected an http(s) URL"));
    let local = state.browser.vault(vault);
    // Match the URL parser used for the actual request, including non-canonical URLs.
    let key = normalize_origin(url)
        .and_then(|origin| site_key(&origin))
        .ok_or_else(|| bad_request("Expected an HTTP(S) URL with a site"))?;
    let site = local.is_site_protected(&key).then_some(key);
    let needs_browser = via.uses_browser(site.as_deref())?;
    ensure!(
        !req.strict || via != FetchVia::Daemon,
        http_err(
            StatusCode::CONFLICT,
            "A daemon fetch cannot satisfy a strict browser pin"
        )
    );
    if !needs_browser && !req.strict {
        return match client {
            // The native contextFetch API follows redirects and uses binary bodies, so the
            // daemon fetches for it with the synced jar.
            Some(c) if c.info.client_kind == "native" || via == FetchVia::Daemon => {
                ensure!(
                    args.get("contextId").is_none(),
                    bad_request("Select an identity for browser_fetch, not a contextId")
                );
                let result = fetch(state, vault, args).await?;
                Ok(annotate(
                    result,
                    &c.info.client_kind,
                    vault,
                    Some(("clientId", &c.info.client_id)),
                ))
            }
            Some(c) => {
                let result = state
                    .hub
                    .command(&c, vault, "browser_fetch", tool_params(args))
                    .await?;
                Ok(annotate(
                    result,
                    &c.info.client_kind,
                    vault,
                    Some(("clientId", &c.info.client_id)),
                ))
            }
            None => Ok(annotate(
                fetch(state, vault, args).await?,
                "headless",
                vault,
                None,
            )),
        };
    }
    let why = match &site {
        Some(site) => {
            format!("Site '{site}' keeps a device-bound (DBSC) session in the headless browser")
        }
        None => "browser_fetch via='browser' runs in the headless browser".to_string(),
    };
    match client {
        // No attached browser client can run a request in its own network stack yet.
        Some(c) if !req.is_auto() => bail!(http_err(
            StatusCode::CONFLICT,
            format!(
                "{why}, and the attached {} browser cannot run it. Use target 'headless'.",
                c.info.client_kind
            )
        )),
        _ if req.is_auto() && state.sidecar => bail!(unavailable(format!(
            "{why}, which this Executor Browse sidecar does not start on its own. Use target 'headless'."
        ))),
        _ => {}
    }
    let headers = args
        .get("headers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let result = local
        .browser_fetch(
            url,
            str_arg(args, "method").unwrap_or("GET"),
            &headers,
            args.get("body").and_then(Value::as_str),
        )
        .await?;
    Ok(annotate(result, "headless", vault, None))
}

fn strip_local_suffix(name: &str) -> &str {
    match name.rsplit_once('.') {
        Some((host, suffix)) if suffix.eq_ignore_ascii_case("local") => host,
        _ => name,
    }
}

async fn resolve_named_target(state: &AppState, vault: &str, query: &str) -> Result<Route> {
    let clients = state.hub.matching_command_clients(vault, query);
    let peers: Vec<_> = state
        .p2p
        .peers()
        .await?
        .into_iter()
        .filter(|p| !p.revoked)
        .collect();

    let matched = if let Some(peer) = peers.iter().find(|p| p.node_id == query) {
        vec![peer]
    } else {
        let mut by_name: Vec<_> = peers
            .iter()
            .filter(|p| !p.name.trim().is_empty() && p.name.trim().eq_ignore_ascii_case(query))
            .collect();
        if by_name.is_empty() {
            let bare_query = strip_local_suffix(query);
            by_name = peers
                .iter()
                .filter(|p| {
                    let trimmed = p.name.trim();
                    !trimmed.is_empty()
                        && strip_local_suffix(trimmed).eq_ignore_ascii_case(bare_query)
                })
                .collect();
        }
        by_name
    };

    let shared: Vec<_> = matched
        .iter()
        .copied()
        .filter(|p| p.vault_ids.iter().any(|v| v == vault))
        .collect();
    if shared.is_empty() {
        if let Some(c) = clients
            .into_iter()
            .filter(|c| c.info.client_id == query)
            .max_by_key(|c| c.info.conn_id)
        {
            return Ok(Route::Client(c));
        }
        let Some(first) = matched.first() else {
            bail!(bad_request(format!(
                "Unknown target '{query}' for identity '{vault}'"
            )));
        };
        let label = first.name.trim();
        let display = if label.is_empty() { query } else { label };
        bail!(bad_request(format!(
            "Device '{display}' does not share identity '{vault}'"
        )));
    }
    if !clients.is_empty() && shared[0].node_id != query {
        bail!(bad_request(format!(
            "Target '{query}' matches both a local client and a paired device. Use the full device id from `sq peers` or the local browser type."
        )));
    }
    if shared.len() > 1 {
        let ids: Vec<String> = shared
            .iter()
            .map(|p| p.node_id.chars().take(12).collect())
            .collect();
        bail!(bad_request(format!(
            "Multiple paired devices match '{query}' for identity '{vault}' ({}); pass the full device id from `sq peers`",
            ids.join(", ")
        )));
    }
    let peer = shared[0];
    let label = peer.name.trim();
    let display = if label.is_empty() {
        &peer.node_id
    } else {
        label
    };
    if peer.paused {
        bail!(unavailable(format!(
            "Pairing with '{display}' is paused. Restore the connection before sending commands."
        )));
    }
    if !peer.connected {
        bail!(unavailable(format!("Paired device '{display}' is offline")));
    }
    Ok(Route::Peer {
        node: peer.node_id.clone(),
        display: display.to_owned(),
    })
}

fn unavailable(msg: String) -> anyhow::Error {
    http_err(StatusCode::SERVICE_UNAVAILABLE, msg)
}

fn tool_params(args: &Value) -> Value {
    let mut params = args.clone();
    if let Some(obj) = params.as_object_mut() {
        for key in IDENTITY_KEYS {
            obj.remove(key);
        }
        for key in ["target", "strict", "peerTarget"] {
            obj.remove(key);
        }
    }
    params
}

fn annotate(mut value: Value, target: &str, vault: &str, extra: Option<(&str, &str)>) -> Value {
    if !value.is_object() {
        value = json!({ "result": value });
    }
    let obj = value.as_object_mut().expect("object");
    let routed = obj.insert("target".into(), json!(target));
    if let ("peer", Some(route)) = (target, routed) {
        obj.insert("peerTarget".into(), route);
    }
    obj.insert("vaultId".into(), json!(vault));
    if let Some((k, v)) = extra {
        obj.insert(k.into(), json!(v));
    }
    value
}

pub(crate) async fn request_peer_login(
    state: &AppState,
    vault: &str,
    target: &str,
    url: &str,
    reason: Option<String>,
) -> Result<(crate::p2p::TakeoverNotice, Vec<String>)> {
    let Route::Peer { node, display } = resolve_named_target(state, vault, target).await? else {
        bail!(bad_request(
            "A sign-in needs the headless browser or a paired device"
        ));
    };
    let reply = state
        .p2p
        .remote_command(
            &node,
            vault,
            "browser_request_login",
            json!({"url":url,"reason":reason,"target":"auto"}),
            Duration::from_secs(90),
        )
        .await
        .map_err(|e| http_err(StatusCode::BAD_GATEWAY, format!("Device '{display}': {e}")))?;
    // The request is queued before the command reply on this session. Only use a
    // registration from the selected device and identity, never an arbitrary reply URL.
    let notice = reply["takeoverId"]
        .as_str()
        .and_then(|id| state.p2p.remote_takeover(id))
        .filter(|t| t.node_id == node && t.vault_id == vault)
        .ok_or_else(|| {
            http_err(
                StatusCode::BAD_GATEWAY,
                "Device did not register the sign-in",
            )
        })?;
    let peers: Vec<String> = serde_json::from_value(reply["notifiedPeers"].clone())?;
    Ok((notice, peers))
}

async fn request_login(state: &AppState, principal: &Principal, args: &Value) -> Result<Value> {
    let vault = resolve_vault(state, principal, args).await?;
    let url = required(args, "url")?;
    ensure!(valid_http_url(url), bad_request("Expected an http(s) URL"));
    let reason = match args.get("reason") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        _ => bail!(bad_request("Expected a sign-in reason string")),
    };
    let req = RouteRequest::parse(args)?;
    let (notice, peers) = if matches!(req.target.as_str(), "auto" | "headless") {
        let (_, notice, peers) = state.start_login(vault, url.into(), reason).await?;
        (notice, peers)
    } else {
        ensure!(
            !matches!(principal, Principal::Peer { .. }),
            forbidden("Peer commands cannot be forwarded to another device")
        );
        request_peer_login(state, &vault, &req.target, url, reason).await?
    };
    Ok(json!({
        "status":"waiting_for_user", "takeoverId":notice.takeover_id, "siteKey":notice.site_key,
        "vaultId":notice.vault_id, "deviceName":notice.device_name, "notifiedPeers":peers,
        "expiresAt":notice.expires_at,
        "message":"Sent a one-click sign-in request to your paired devices. Ask the user to click 'Open live sign-in' in Executor Browse, then retry."
    }))
}

/// Runs a canonical tool (or alias) and returns its JSON result. Screenshots carry a base64
/// PNG in `image`.
pub async fn call_tool(
    state: &AppState,
    principal: &Principal,
    name: &str,
    args: Value,
) -> Result<Value> {
    let current;
    let principal = match principal {
        Principal::Agent(scope) => {
            current = Principal::Agent(
                state
                    .store
                    .current_agent_scope(scope.client_id.clone())
                    .await?,
            );
            &current
        }
        other => other,
    };
    let args = if args.is_null() { json!({}) } else { args };
    ensure!(
        args.is_object(),
        bad_request("Tool arguments must be an object")
    );
    let name = canonical(name);
    match name {
        "browser_status" => status_json(state, principal).await,
        "browser_contexts" => contexts(state, principal, &args).await,
        "browser_devices" => devices(state, principal).await,
        "browser_request_login" => request_login(state, principal, &args).await,
        "browser_origins" => {
            let vault = resolve_vault(state, principal, &args).await?;
            let q = str_arg(&args, "query")
                .or_else(|| str_arg(&args, "q"))
                .map(ToOwned::to_owned);
            let origins = state.store.list_origins(vault.clone(), q, 500).await?;
            Ok(json!({ "vaultId": vault, "origins": origins }))
        }
        "browser_conflicts" => conflicts(state, principal, &args).await,
        "browser_open_tab" | "browser_list_tabs" | "browser_close_tab" | "browser_snapshot"
        | "browser_screenshot" | "browser_eval" | "browser_action" | "browser_fetch" => {
            let mut args = args;
            if let Some(tab) = args
                .get_mut("tab")
                .map(Value::take)
                .filter(|v| !v.is_null())
            {
                ensure!(
                    args["tabId"].is_null() || args["tabId"] == tab,
                    bad_request("Conflicting tab IDs")
                );
                args["tabId"] = tab;
                args.as_object_mut().expect("object").remove("tab");
            }
            let vault = resolve_vault(state, principal, &args).await?;
            let req = RouteRequest::parse(&args)?;
            let mut via = if name == "browser_fetch" {
                FetchVia::parse(&args)?
            } else {
                FetchVia::Auto
            };
            let mut route = route(state, principal, &vault, &req).await?;
            req.check(&route)?;
            // A client's device-bound session lives in that client's browser profile.
            // Only tab commands run on attached clients; browser_fetch runs in Chromium via local_fetch.
            if matches!(principal, Principal::Peer { .. })
                && req.is_auto()
                && name == "browser_open_tab"
                && let Some(url) = str_arg(&args, "url").filter(|url| valid_http_url(url))
                && let Some(key) = site_key(url)
                && !state.browser.vault(&vault).is_site_protected(&key)
                && let Some(client) = state.hub.protecting_client(&vault, &key)
            {
                let result = state
                    .hub
                    .command(&client, &vault, name, tool_params(&args))
                    .await?;
                return Ok(annotate(
                    result,
                    &client.info.client_kind,
                    &vault,
                    Some(("clientId", &client.info.client_id)),
                ));
            }
            let mut routed_peer = None;
            let mut offline = None;
            if req.is_auto()
                && via == FetchVia::Auto
                && matches!(name, "browser_open_tab" | "browser_fetch")
                && !matches!(principal, Principal::Peer { .. })
                && !state.hub.has_interactive_client(&vault)
                && let Some(url) = str_arg(&args, "url").filter(|url| valid_http_url(url))
                && let Some(key) = site_key(url)
                && !state.browser.vault(&vault).is_site_protected(&key)
            {
                let require_fetchable = name == "browser_fetch";
                let routable = state
                    .p2p
                    .protecting_peers(&vault, &key, require_fetchable)
                    .await?;
                if let Some(peer) = routable.first().filter(|p| p.connected) {
                    route = Route::Peer {
                        node: peer.node_id.clone(),
                        display: peer.name.clone(),
                    };
                    routed_peer = Some(json!({"nodeId":peer.node_id,"name":peer.name}));
                    if name == "browser_fetch" {
                        via = FetchVia::Browser;
                        args["via"] = json!("browser");
                    }
                } else {
                    let hint_peers = if require_fetchable {
                        state.p2p.protecting_peers(&vault, &key, false).await?
                    } else {
                        routable
                    };
                    if !hint_peers.is_empty() {
                        offline = Some((key, hint_peers));
                    }
                }
            }
            match route {
                Route::Peer { node, display } => {
                    let result = state
                        .p2p
                        .remote_command(
                            &node,
                            &vault,
                            name,
                            req.forwarded(&args),
                            Duration::from_secs(90),
                        )
                        .await
                        .map_err(|e| {
                            let msg = format!("{e:#}");
                            let status = if name == "browser_fetch"
                                && (msg.contains("stays on this device")
                                    || msg.contains("device-bound"))
                            {
                                StatusCode::CONFLICT
                            } else {
                                StatusCode::BAD_GATEWAY
                            };
                            http_err(status, format!("Device '{display}': {msg}"))
                        })?;
                    req.check_peer_result(&display, &result)?;
                    if name == "browser_fetch" && (req.strict || via == FetchVia::Browser) {
                        ensure!(
                            result["via"] == "browser",
                            http_err(
                                StatusCode::BAD_GATEWAY,
                                format!("Device '{display}' did not confirm a Chromium fetch")
                            )
                        );
                    }
                    let mut result = annotate(result, "peer", &vault, Some(("deviceId", &node)));
                    if let Some(peer) = routed_peer {
                        result["routedPeer"] = peer;
                    }
                    Ok(result)
                }
                Route::Client(c) if name == "browser_fetch" => {
                    local_fetch(state, &vault, &req, Some(c), via, &args).await
                }
                Route::Headless(_) if name == "browser_fetch" => {
                    let mut result = local_fetch(state, &vault, &req, None, via, &args).await?;
                    if let Some((site, peers)) = offline
                        && matches!(result["status"].as_u64(), Some(401 | 403))
                    {
                        let devices: Vec<_> = peers
                            .iter()
                            .map(|p| json!({"name":p.name,"nodeId":p.node_id}))
                            .collect();
                        result["loginHint"] = json!({
                            "siteKey":site,"offlinePeers":devices,"action":"browser_request_login",
                            "message":"A device with this site's protected session is offline. Call browser_request_login to ask the user to sign in here."
                        });
                    }
                    Ok(result)
                }
                Route::Client(c) => {
                    let result = state
                        .hub
                        .command(&c, &vault, name, tool_params(&args))
                        .await?;
                    Ok(annotate(
                        result,
                        &c.info.client_kind,
                        &vault,
                        Some(("clientId", &c.info.client_id)),
                    ))
                }
                Route::Headless(vb) => {
                    let _access = vb.tool_access()?;
                    // A peer may still have a tab ID from a browser that just disconnected.
                    // Check before launching Chromium or claiming that a close succeeded.
                    if matches!(principal, Principal::Peer { .. })
                        && let Some(id) = headless_tab_id(&args)?
                    {
                        ensure!(
                            vb.is_running().await
                                && vb.list_tabs().await?.iter().any(|tab| tab.tab_id == id),
                            unavailable(
                                "That tab is unavailable in the headless browser. \
                                 Reconnect the original browser or list tabs again."
                                    .into()
                            )
                        );
                    }
                    headless(state, &vb, name, &args)
                        .await
                        .map(|v| annotate(v, "headless", &vault, None))
                }
            }
        }
        other => bail!(bad_request(format!("Unknown tool: {other}"))),
    }
}

async fn contexts(state: &AppState, principal: &Principal, args: &Value) -> Result<Value> {
    let action = str_arg(args, "action").unwrap_or("list");
    let store = &state.store;
    match action {
        "list" => {}
        "create" => {
            ensure!(
                principal.is_admin(),
                forbidden("Creating identities requires an all-identity token")
            );
            state
                .create_vault(
                    identity_arg(args).map(ToOwned::to_owned),
                    required(args, "name")?.to_string(),
                    str_arg(args, "color").map(ToOwned::to_owned),
                )
                .await?;
        }
        "rename" => {
            let vault = resolve_vault(state, principal, args).await?;
            store
                .update_vault(
                    vault,
                    str_arg(args, "name").map(ToOwned::to_owned),
                    str_arg(args, "color").map(ToOwned::to_owned),
                    false,
                )
                .await?;
        }
        "set-default" => {
            ensure!(
                principal.is_admin(),
                forbidden("Changing the default identity requires an all-identity token")
            );
            let vault = resolve_vault(state, principal, args).await?;
            store.update_vault(vault, None, None, true).await?;
        }
        "delete" => {
            ensure!(
                principal.is_admin(),
                forbidden("Deleting identities requires an all-identity token")
            );
            let vault = identity_arg(args)
                .ok_or_else(|| bad_request("Missing required argument: identityId"))?
                .to_string();
            state.delete_vault(vault).await?;
        }
        "bind" => {
            let vault = resolve_vault(state, principal, args).await?;
            store
                .bind_context(
                    required(args, "contextId")?.to_string(),
                    vault,
                    principal.clone(),
                )
                .await?;
        }
        "unbind" => {
            let ctx = required(args, "contextId")?.to_string();
            store.unbind_context(ctx, principal.clone()).await?;
        }
        other => bail!(bad_request(format!("Unknown action '{other}'"))),
    }
    let vaults: Vec<_> = store
        .list_vaults()
        .await?
        .into_iter()
        .filter(|v| principal.allows(&v.vault_id))
        .collect();
    let bindings: Vec<_> = store
        .list_bindings()
        .await?
        .into_iter()
        .filter(|b| principal.allows(&b.vault_id))
        .collect();
    let (_, spaces) = store
        .list_spaces(vaults.iter().map(|v| v.vault_id.clone()).collect())
        .await?;
    Ok(json!({
        "vaults": vaults,
        "bindings": bindings,
        "spaces": spaces,
        "defaultVaultId": effective_default(principal, store.default_vault().await?),
    }))
}

async fn devices(state: &AppState, principal: &Principal) -> Result<Value> {
    let (overview, clients) = state.visible_devices(principal).await;
    Ok(json!({
        "nodeId": overview.node_id,
        "name": overview.name,
        "online": overview.online,
        "enabled": overview.enabled,
        "peers": overview.peers,
        "clients": clients,
    }))
}

async fn conflicts(state: &AppState, principal: &Principal, args: &Value) -> Result<Value> {
    let action = str_arg(args, "action").unwrap_or("list");
    match action {
        "list" => {
            let vault = match identity_arg(args) {
                Some(_) => Some(resolve_vault(state, principal, args).await?),
                None => None,
            };
            let list: Vec<_> = state
                .store
                .list_conflicts(vault, false)
                .await?
                .into_iter()
                .filter(|c| principal.allows(&c.vault_id))
                .collect();
            Ok(json!({ "conflicts": list }))
        }
        "restore" | "dismiss" => {
            let id = required(args, "conflictId")?.to_string();
            let mut selected = None;
            for key in IDENTITY_KEYS {
                if !args[key].is_null() {
                    let value = required(args, key)?;
                    ensure!(
                        selected.is_none_or(|previous| previous == value),
                        bad_request("Conflicting identities")
                    );
                    selected = Some(value);
                }
            }
            let selected = selected.map(ToOwned::to_owned);
            if action == "restore" {
                let outcome = state
                    .store
                    .restore_conflict(id, principal.clone(), selected)
                    .await?;
                Ok(json!({ "ok": true, "restored": outcome }))
            } else {
                state
                    .store
                    .dismiss_conflict(id, principal.clone(), selected)
                    .await?;
                Ok(json!({ "ok": true }))
            }
        }
        other => bail!(bad_request(format!("Unknown action '{other}'"))),
    }
}

// Extension tab IDs can be numbers. Never reinterpret one as an omitted
// tab ID if auto-routing falls back to a headless browser.
fn headless_tab_id(args: &Value) -> Result<Option<&str>> {
    for key in ["tabId", "tab"] {
        if !args[key].is_null() {
            return str_arg(args, key)
                .map(Some)
                .ok_or_else(|| bad_request("Expected a nonempty headless tab ID string"));
        }
    }
    Ok(None)
}

/// The named tab, else the newest tab.
async fn resolve_tab(vb: &VaultBrowser, args: &Value) -> Result<String> {
    if let Some(id) = headless_tab_id(args)? {
        return Ok(id.to_string());
    }
    vb.list_tabs()
        .await?
        .last()
        .map(|t| t.tab_id.clone())
        .ok_or_else(|| bad_request("No open tabs. Call browser_open_tab first."))
}

fn to_value<T: serde::Serialize>(v: T) -> Result<Value> {
    Ok(serde_json::to_value(v)?)
}

async fn headless(state: &AppState, vb: &VaultBrowser, name: &str, args: &Value) -> Result<Value> {
    match name {
        "browser_open_tab" => {
            let tab_id = headless_tab_id(args)?;
            let url = required(args, "url")?;
            ensure!(valid_http_url(url), bad_request("Expected an http(s) URL"));
            if let Some(site) = site_key(url) {
                state
                    .hub
                    .activate(vb.vault_id(), &site, Requester::Headless)
                    .await;
            }
            let result = vb
                .open_url(url, tab_id, args["forceHydrate"].as_bool().unwrap_or(false))
                .await?;
            let _ = vb.sync_back_cookies().await;
            to_value(result)
        }
        "browser_list_tabs" => Ok(json!({ "tabs": vb.list_tabs().await? })),
        "browser_close_tab" => {
            let tab = required(args, "tabId")?;
            let _ = vb.sync_back_cookies().await;
            vb.close_tab(tab).await?;
            Ok(json!({ "ok": true, "tabId": tab }))
        }
        "browser_snapshot" => {
            let tab = resolve_tab(vb, args).await?;
            vb.snapshot(&tab).await
        }
        "browser_screenshot" => {
            let tab = resolve_tab(vb, args).await?;
            to_value(vb.screenshot(&tab).await?)
        }
        "browser_eval" => {
            let tab = resolve_tab(vb, args).await?;
            let value = vb.eval(&tab, required(args, "expression")?).await?;
            let _ = vb.sync_back_cookies().await;
            Ok(json!({ "tabId": tab, "value": value }))
        }
        "browser_action" => {
            let tab = resolve_tab(vb, args).await?;
            let num = |k: &str| args.get(k).and_then(Value::as_f64);
            let shot = match required(args, "action")? {
                "click" => {
                    vb.click(
                        &tab,
                        ClickRequest {
                            selector: str_arg(args, "selector").map(ToOwned::to_owned),
                            x: num("x"),
                            y: num("y"),
                        },
                    )
                    .await?
                }
                "type" => {
                    vb.type_text(
                        &tab,
                        TypeRequest {
                            selector: str_arg(args, "selector").map(ToOwned::to_owned),
                            text: args
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            enter: args["enter"].as_bool().unwrap_or(false),
                        },
                    )
                    .await?
                }
                "press" => vb.press(&tab, required(args, "key")?).await?,
                "navigate" => {
                    let url = required(args, "url")?;
                    if let Some(site) = site_key(url) {
                        state
                            .hub
                            .activate(vb.vault_id(), &site, Requester::Headless)
                            .await;
                    }
                    vb.navigate(&tab, url).await?
                }
                "scroll" => {
                    vb.scroll(
                        &tab,
                        num("x").unwrap_or(640.0),
                        num("y").unwrap_or(420.0),
                        num("deltaX").unwrap_or(0.0),
                        num("deltaY").unwrap_or(600.0),
                    )
                    .await?
                }
                "dialog" => {
                    let accept = args["accept"]
                        .as_bool()
                        .ok_or_else(|| bad_request("Set accept to true or false"))?;
                    vb.answer_dialog(&tab, accept, args["text"].as_str())
                        .await?
                }
                other => bail!(bad_request(format!("Unknown action '{other}'"))),
            };
            let _ = vb.sync_back_cookies().await;
            to_value(shot)
        }
        other => bail!(bad_request(format!("Unknown tool: {other}"))),
    }
}

/// Cookie header for `url` built from the vault's synced jar (RFC 6265 domain/path/secure
/// matching; partitioned cookies are excluded).
fn cookie_header(cookies: &[crate::sync::SyncedCookie], url: &url::Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    let path = url.path();
    let now = crate::sync::now_ms() as f64 / 1000.0;
    let mut matched: Vec<&crate::sync::SyncedCookie> = cookies
        .iter()
        .filter(|c| {
            let d = c.domain_bare();
            let domain_ok = if c.host_only {
                host == d
            } else {
                host == d || host.ends_with(&format!(".{d}"))
            };
            let path_ok = path == c.path
                || (path.starts_with(&c.path)
                    && (c.path.ends_with('/') || path[c.path.len()..].starts_with('/')));
            let secure_ok = !c.secure || url.scheme() == "https";
            let live = c.session || c.expiration_date.is_none_or(|e| e > now);
            domain_ok && path_ok && secure_ok && live && c.partition_key.is_none()
        })
        .collect();
    matched.sort_by_key(|c| std::cmp::Reverse(c.path.len()));
    (!matched.is_empty()).then(|| {
        matched
            .iter()
            .map(|c| format!("{}={}", c.name, c.value))
            .collect::<Vec<_>>()
            .join("; ")
    })
}

async fn fetch(state: &AppState, vault: &str, args: &Value) -> Result<Value> {
    let raw = required(args, "url")?;
    ensure!(valid_http_url(raw), bad_request("Expected an http(s) URL"));
    let url = url::Url::parse(raw)?;
    let method = reqwest::Method::from_bytes(
        str_arg(args, "method")
            .unwrap_or("GET")
            .to_ascii_uppercase()
            .as_bytes(),
    )
    .map_err(|_| bad_request("Invalid HTTP method"))?;
    let cookies = state.store.all_cookies(vault.to_string()).await?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()?;
    let mut req = client.request(method, url.clone());
    if let Some(headers) = args.get("headers").and_then(Value::as_object) {
        for (k, v) in headers {
            ensure!(
                !k.eq_ignore_ascii_case("cookie"),
                bad_request("Cookies come from the vault; do not pass a Cookie header")
            );
            if let Some(v) = v.as_str() {
                req = req.header(k.as_str(), v);
            }
        }
    }
    if let Some(cookie) = cookie_header(&cookies, &url) {
        req = req.header(reqwest::header::COOKIE, cookie);
    }
    if let Some(body) = args.get("body").and_then(Value::as_str) {
        req = req.body(body.to_string());
    }
    let mut resp = req.send().await.map_err(|e| anyhow!("Fetch failed: {e}"))?;
    let status = resp.status().as_u16();
    let headers: Map<String, Value> = resp
        .headers()
        .iter()
        .filter(|(k, _)| *k != reqwest::header::SET_COOKIE)
        .map(|(k, v)| (k.to_string(), json!(v.to_str().unwrap_or_default())))
        .collect();
    const LIMIT: usize = 1024 * 1024;
    let mut bytes = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = resp.chunk().await? {
        let remaining = LIMIT - bytes.len();
        bytes.extend_from_slice(&chunk[..remaining.min(chunk.len())]);
        if chunk.len() > remaining {
            truncated = true;
            break;
        }
    }
    let body = String::from_utf8_lossy(&bytes);
    Ok(json!({
        "url": url.as_str(),
        "status": status,
        "headers": headers,
        "body": body,
        "truncated": truncated,
        "via": "daemon",
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::SyncedCookie;

    const TOOL_NAMES: [&str; 14] = [
        "browser_status",
        "browser_contexts",
        "browser_devices",
        "browser_open_tab",
        "browser_list_tabs",
        "browser_close_tab",
        "browser_snapshot",
        "browser_screenshot",
        "browser_eval",
        "browser_action",
        "browser_fetch",
        "browser_request_login",
        "browser_origins",
        "browser_conflicts",
    ];

    fn c(domain: &str, name: &str, path: &str, host_only: bool, secure: bool) -> SyncedCookie {
        serde_json::from_value(json!({
            "name": name, "value": "v", "domain": domain, "path": path,
            "hostOnly": host_only, "secure": secure, "session": true
        }))
        .unwrap()
    }

    #[test]
    fn peer_results_keep_the_browser_route_and_device_id() {
        for route in ["native", "extension", "headless"] {
            let local = annotate(json!({"tabId": "abc"}), route, "work", None);
            assert!(local.get("peerTarget").is_none());
            let remote = annotate(local, "peer", "work", Some(("deviceId", "desk")));
            assert_eq!(remote["target"], "peer");
            assert_eq!(remote["peerTarget"], route);
            assert_eq!(remote["deviceId"], "desk");
            assert_eq!(remote["tabId"], "abc");
        }
    }

    #[test]
    fn headless_fallback_distinguishes_missing_and_invalid_tab_ids() {
        for value in [json!(23), json!(" "), json!(false), json!({})] {
            assert!(headless_tab_id(&json!({"tabId": value, "tab": "other"})).is_err());
            assert!(headless_tab_id(&json!({"tab": value})).is_err());
        }
        assert_eq!(headless_tab_id(&json!({})).unwrap(), None);
        assert_eq!(headless_tab_id(&json!({"tabId": null})).unwrap(), None);
        assert_eq!(
            headless_tab_id(&json!({"tabId": "abc"})).unwrap(),
            Some("abc")
        );
    }

    #[test]
    fn cookie_header_matches_domain_path_and_secure() {
        let jar = vec![
            c("example.com", "host", "/", true, false),
            c(".example.com", "wide", "/", false, false),
            c("example.com", "api", "/api", true, false),
            c("example.com", "sec", "/", true, true),
            c("other.com", "x", "/", true, false),
        ];
        let url = url::Url::parse("http://example.com/api/v1").unwrap();
        assert_eq!(cookie_header(&jar, &url).unwrap(), "api=v; host=v; wide=v");
        let sub = url::Url::parse("https://www.example.com/").unwrap();
        assert_eq!(cookie_header(&jar, &sub).unwrap(), "wide=v");
        let apis = url::Url::parse("http://example.com/apis").unwrap();
        assert!(!cookie_header(&jar, &apis).unwrap().contains("api="));
    }

    #[test]
    fn definitions_cover_canonical_tools() {
        let defs = tool_definitions();
        let names: Vec<&str> = defs
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, TOOL_NAMES.to_vec());
        assert_eq!(canonical("browser_vaults"), "browser_contexts");
        assert_eq!(canonical("browser_peers"), "browser_devices");
    }

    #[test]
    fn identity_args_accept_legacy_vault_names() {
        assert_eq!(
            identity_arg(&json!({ "identity": "work", "vault": "personal" })),
            Some("work")
        );
        assert_eq!(identity_arg(&json!({ "identityId": "work" })), Some("work"));
        assert_eq!(
            identity_arg(&json!({ "vault": "personal" })),
            Some("personal")
        );
        assert_eq!(
            identity_arg(&json!({ "vaultId": "personal" })),
            Some("personal")
        );
        assert_eq!(
            identity_arg(&json!({ "identity": " ", "vault": "personal" })),
            Some("personal")
        );
        assert_eq!(identity_arg(&json!({})), None);
        let params = tool_params(&json!({
            "identity": "a", "identityId": "b", "vault": "c", "vaultId": "d", "target": "auto", "url": "u",
        }));
        assert_eq!(params, json!({ "url": "u" }));
        for def in tool_definitions().as_array().unwrap() {
            let props = &def["inputSchema"]["properties"];
            if props.get("vault").is_some() {
                assert!(props.get("identity").is_some(), "{}", def["name"]);
            }
            if props.get("vaultId").is_some() {
                assert!(props.get("identityId").is_some(), "{}", def["name"]);
            }
        }
    }

    fn status(err: anyhow::Error) -> (StatusCode, String) {
        crate::sync::api_err(err)
    }

    fn peer_route() -> Route {
        Route::Peer {
            node: "node".into(),
            display: "desk".into(),
        }
    }

    #[test]
    fn tab_tools_take_strict_and_peer_target_and_fetch_takes_via() {
        for def in tool_definitions().as_array().unwrap() {
            let props = &def["inputSchema"]["properties"];
            let tab_tool = props.get("target").is_some() && def["name"] != "browser_request_login";
            assert_eq!(props.get("strict").is_some(), tab_tool, "{}", def["name"]);
            assert_eq!(
                props.get("peerTarget").is_some(),
                tab_tool,
                "{}",
                def["name"]
            );
            assert_eq!(props.get("via").is_some(), def["name"] == "browser_fetch");
        }
    }

    #[test]
    fn device_bound_sites_never_use_the_daemon_fetch() {
        let parse = |via: Value| FetchVia::parse(&json!({ "via": via }));
        assert_eq!(FetchVia::parse(&json!({})).unwrap(), FetchVia::Auto);
        assert_eq!(parse(json!("Browser")).unwrap(), FetchVia::Browser);
        assert_eq!(parse(json!("daemon")).unwrap(), FetchVia::Daemon);
        for bad in [json!("chrome"), json!(""), json!(1)] {
            assert_eq!(status(parse(bad).unwrap_err()).0, StatusCode::BAD_REQUEST);
        }

        let (code, message) = status(
            FetchVia::Daemon
                .uses_browser(Some("vault.test"))
                .unwrap_err(),
        );
        assert_eq!(code, StatusCode::CONFLICT);
        assert!(
            message.contains("'vault.test'") && message.contains("via='browser'"),
            "{message}"
        );
        assert!(!FetchVia::Daemon.uses_browser(None).unwrap());
        assert!(FetchVia::Auto.uses_browser(Some("vault.test")).unwrap());
        assert!(!FetchVia::Auto.uses_browser(None).unwrap());
        assert!(FetchVia::Browser.uses_browser(None).unwrap());
        assert!(FetchVia::Browser.uses_browser(Some("vault.test")).unwrap());
    }

    #[tokio::test]
    async fn strict_routing_needs_explicit_targets() -> Result<()> {
        let req = RouteRequest::parse(&json!({})).unwrap();
        assert_eq!(
            req,
            RouteRequest {
                target: "auto".into(),
                strict: false,
                peer_target: None,
            }
        );
        let req = RouteRequest::parse(&json!({ "target": "HEADLESS", "strict": true })).unwrap();
        assert_eq!((req.target.as_str(), req.strict), ("headless", true));
        let req =
            RouteRequest::parse(&json!({ "target": "Desk", "peerTarget": "Native" })).unwrap();
        assert_eq!(
            (req.target.as_str(), req.peer_target),
            ("Desk", Some("native"))
        );

        for bad in [
            json!({ "strict": true }),
            json!({ "target": "auto", "strict": true }),
            json!({ "target": "desk", "strict": "yes" }),
            json!({ "target": "desk", "peerTarget": "laptop" }),
            json!({ "target": " " }),
        ] {
            let err = RouteRequest::parse(&bad).unwrap_err();
            assert_eq!(status(err).0, StatusCode::BAD_REQUEST, "{bad}");
        }

        // peerTarget only means something for a paired device, and strict needs it there.
        let pinned =
            RouteRequest::parse(&json!({ "target": "desk", "peerTarget": "headless" })).unwrap();
        assert!(pinned.check(&peer_route()).is_ok());
        let dir = tempfile::tempdir()?;
        let store = crate::sync::SyncStore::open(dir.path(), "node".into())?;
        let headless =
            crate::browser::BrowserManager::new(dir.path(), store, false).vault("personal");
        let local = RouteRequest::parse(&json!({ "target": "headless", "peerTarget": "headless" }))
            .unwrap();
        assert!(local.check(&Route::Headless(headless)).is_err());
        for args in [
            json!({ "target": "desk", "strict": true }),
            json!({ "target": "desk", "strict": true, "peerTarget": "auto" }),
        ] {
            let req = RouteRequest::parse(&args).unwrap();
            assert_eq!(
                status(req.check(&peer_route()).unwrap_err()).0,
                StatusCode::BAD_REQUEST
            );
        }
        Ok(())
    }

    #[test]
    fn paired_devices_receive_their_pinned_browser_and_strictness() {
        let args = json!({
            "url": "https://vault.test/api/me", "via": "browser", "identity": "work",
            "target": "desk", "peerTarget": "headless", "strict": true,
        });
        let req = RouteRequest::parse(&args).unwrap();
        assert_eq!(
            req.forwarded(&args),
            json!({ "url": "https://vault.test/api/me", "via": "browser", "target": "headless", "strict": true })
        );
        let loose = json!({ "target": "desk", "tabId": "t" });
        assert_eq!(
            RouteRequest::parse(&loose).unwrap().forwarded(&loose),
            json!({ "tabId": "t", "target": "auto" })
        );

        // A strict call fails closed when the device ran it somewhere else.
        assert!(
            req.check_peer_result("desk", &json!({ "target": "headless" }))
                .is_ok()
        );
        for ran in [json!({ "target": "native" }), json!({ "status": 200 })] {
            let (code, message) = status(req.check_peer_result("desk", &ran).unwrap_err());
            assert_eq!(code, StatusCode::BAD_GATEWAY);
            assert!(message.contains("instead of headless"), "{message}");
        }
        let unpinned =
            RouteRequest::parse(&json!({ "target": "desk", "peerTarget": "headless" })).unwrap();
        assert!(
            unpinned
                .check_peer_result("desk", &json!({ "target": "native" }))
                .is_ok()
        );
    }

    #[test]
    fn receiving_devices_honor_the_requested_browser() {
        let t = |requested: Value, strict, sidecar, tool| {
            peer_command_target(Some(&requested), strict, sidecar, tool)
        };
        assert_eq!(
            peer_command_target(None, false, false, "browser_eval").unwrap(),
            "auto"
        );
        for value in [Value::Null, json!(7), json!(""), json!("  "), json!(false)] {
            let expected = (
                StatusCode::BAD_REQUEST,
                "Expected a nonempty browser target string".to_owned(),
            );
            assert_eq!(
                status(RouteRequest::parse(&json!({"target": value})).unwrap_err()),
                expected
            );
            assert_eq!(
                status(t(value, false, false, "browser_eval").unwrap_err()),
                expected
            );
        }
        assert_eq!(
            status(t(json!("auto"), true, true, "browser_eval").unwrap_err()).0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            t(json!("Headless"), true, false, "browser_eval").unwrap(),
            "headless"
        );
        assert_eq!(
            t(json!("extension"), false, false, "browser_eval").unwrap(),
            "extension"
        );
        // A sidecar keeps tab commands in its Executor Browse, failing closed when strict.
        assert_eq!(
            t(json!("auto"), false, true, "browser_eval").unwrap(),
            "native"
        );
        assert_eq!(
            t(json!("headless"), false, true, "browser_eval").unwrap(),
            "native"
        );
        let (code, _) = status(t(json!("headless"), true, true, "browser_eval").unwrap_err());
        assert_eq!(code, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            t(json!("native"), true, true, "browser_eval").unwrap(),
            "native"
        );
        assert_eq!(
            t(json!("headless"), true, true, "browser_fetch").unwrap(),
            "headless"
        );
        // A device can never make this one forward the command again.
        for bad in [json!("laptop"), json!("0123abcd")] {
            assert_eq!(
                status(t(bad, false, false, "browser_fetch").unwrap_err()).0,
                StatusCode::FORBIDDEN
            );
        }
    }

    /// The full tool path refuses a daemon fetch of a device-bound site before any request
    /// leaves, and before Chromium starts.
    #[tokio::test]
    async fn browser_fetch_refuses_the_daemon_for_protected_sites() -> Result<()> {
        use crate::{
            agents::Principal,
            p2p::{P2pNode, P2pOptions, load_or_create_node_identity},
            protocol::Hub,
        };
        use std::sync::Arc;

        let dir = tempfile::tempdir()?;
        let (key, id) = load_or_create_node_identity(dir.path())?;
        let store = crate::sync::SyncStore::open(dir.path(), id)?;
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
        let browser = crate::browser::BrowserManager::new(dir.path(), store.clone(), false);
        let state = AppState {
            hub: Hub::new(store.clone(), "host".into()),
            browser: browser.clone(),
            p2p: p2p.clone(),
            store: store.clone(),
            control_token_hash: Arc::new(blake3::hash(b"fixture")),
            port: 0,
            sidecar: false,
            started_at: 0,
        };
        let vault = store.default_vault().await?;
        browser
            .vault(&vault)
            .protect_site("vault.test", "dbsc", "refreshVerified", None)?;

        for principal in [
            Principal::Control,
            Principal::Peer {
                vault: vault.clone(),
            },
        ] {
            for target in [json!("auto"), json!("headless")] {
                let err = call_tool(
                    &state,
                    &principal,
                    "browser_fetch",
                    json!({ "url": "https://login.vault.test:8443/api/me", "via": "daemon", "target": target }),
                )
                .await
                .unwrap_err();
                let (code, message) = status(err);
                assert_eq!(code, StatusCode::CONFLICT, "{message}");
                assert!(message.contains("'vault.test'"), "{message}");
            }
        }
        // The HTTP parser accepts this spelling and still connects to vault.test.
        let err = call_tool(
            &state,
            &Principal::Control,
            "browser_fetch",
            json!({"url":"https:/vault.test/", "via":"daemon"}),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err).0, StatusCode::CONFLICT);

        // Strict auto is refused before routing; a strict local pin is fine.
        let err = call_tool(
            &state,
            &Principal::Control,
            "browser_fetch",
            json!({ "url": "https://vault.test/", "via": "daemon", "strict": true }),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err).0, StatusCode::BAD_REQUEST);
        let err = call_tool(
            &state,
            &Principal::Control,
            "browser_fetch",
            json!({ "url": "https://vault.test/", "via": "daemon", "strict": true, "target": "headless" }),
        )
        .await
        .unwrap_err();
        assert_eq!(status(err).0, StatusCode::CONFLICT);
        assert!(
            browser.statuses().await.iter().all(|b| !b.running),
            "the refusal never launched Chromium"
        );
        browser.shutdown().await;
        p2p.shutdown().await;
        Ok(())
    }

    /// While a person signs in through a takeover, every tool that would drive the identity's
    /// headless browser waits, whichever tab it names: the sign-in page can open other tabs.
    #[tokio::test]
    async fn a_takeover_locks_the_whole_headless_browser() -> Result<()> {
        use crate::{
            agents::Principal,
            p2p::{P2pNode, P2pOptions, load_or_create_node_identity},
            protocol::Hub,
        };
        use std::sync::Arc;

        let dir = tempfile::tempdir()?;
        let (key, id) = load_or_create_node_identity(dir.path())?;
        let store = crate::sync::SyncStore::open(dir.path(), id)?;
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
        let browser = crate::browser::BrowserManager::new(dir.path(), store.clone(), false);
        let state = AppState {
            hub: Hub::new(store.clone(), "host".into()),
            browser: browser.clone(),
            p2p: p2p.clone(),
            store: store.clone(),
            control_token_hash: Arc::new(blake3::hash(b"fixture")),
            port: 0,
            sidecar: false,
            started_at: 0,
        };
        let vault = store.default_vault().await?;
        let other = store
            .create_vault(None, "Work".into(), None)
            .await?
            .vault_id;
        // As `start_takeover` does, the sign-in's site is protected first.
        browser
            .vault(&vault)
            .protect_site("vault.test", "login", "manual", None)?;
        let (takeover, _) = browser.insert_test_takeover(&vault, "SIGN-IN");

        let duplicate = browser
            .start_takeover(&vault, "https://other.test")
            .await
            .err()
            .unwrap();
        assert_eq!(status(duplicate).0, StatusCode::LOCKED);
        assert!(!browser.vault(&vault).is_site_protected("other.test"));
        let calls = [
            ("browser_list_tabs", json!({})),
            ("browser_open_tab", json!({ "url": "https://other.test/" })),
            ("browser_snapshot", json!({ "tabId": "POPUP" })),
            ("browser_screenshot", json!({})),
            (
                "browser_eval",
                json!({ "tabId": "SIGN-IN", "expression": "1" }),
            ),
            (
                "browser_action",
                json!({ "tabId": "POPUP", "action": "press", "key": "Enter" }),
            ),
            ("browser_close_tab", json!({ "tabId": "POPUP" })),
            (
                "browser_fetch",
                json!({ "url": "https://other.test/", "via": "browser" }),
            ),
            (
                "browser_fetch",
                json!({ "url": "https://vault.test/", "via": "auto" }),
            ),
        ];
        for principal in [
            Principal::Control,
            Principal::Peer {
                vault: vault.clone(),
            },
        ] {
            for (name, args) in &calls {
                let mut args = args.clone();
                args["target"] = json!("headless");
                args["identity"] = json!(vault);
                let err = call_tool(&state, &principal, name, args).await.unwrap_err();
                let (code, message) = status(err);
                assert_eq!(code, StatusCode::LOCKED, "{name}: {message}");
                assert!(
                    message.contains("Interactive sign-in is active"),
                    "{message}"
                );
            }
        }
        // Another identity's browser is not held.
        assert!(!browser.vault(&other).takeover_active());
        assert!(
            browser.statuses().await.iter().all(|b| !b.running),
            "the refusals never launched Chromium"
        );

        assert!(browser.finish_takeover(&takeover.id).await.is_some());
        assert!(!browser.vault(&vault).takeover_active());
        assert!(browser.finish_takeover(&takeover.id).await.is_none());

        // Deleting an identity ends its takeovers.
        let (gone, _) = browser.insert_test_takeover(&other, "T");
        browser.drop_vault(&other).await?;
        assert!(browser.takeover(&gone.id).is_none());
        assert!(browser.finish_takeover(&gone.id).await.is_none());
        browser.shutdown().await;
        p2p.shutdown().await;
        Ok(())
    }
}
