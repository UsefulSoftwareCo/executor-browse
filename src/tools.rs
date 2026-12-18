//! The canonical browser tools, shared by MCP (stdio + HTTP), `POST /v1/tools/{name}` (CLI)
//! and peer commands. Every call is authorized against the caller's identity scope, then routed:
//! `auto` → attached native Executor Browse → attached extension (with `tab-commands`) → the
//! identity's isolated headless Chromium; or an explicit `native` / `extension` / `headless` /
//! `<clientId>` / `<peer name or nodeId>` target.

use std::time::Duration;

use anyhow::{Result, anyhow, bail, ensure};
use axum::http::StatusCode;
use serde_json::{Map, Value, json};

use crate::{
    agents::Principal,
    browser::{ClickRequest, TypeRequest, VaultBrowser},
    protocol::{AppState, ClientHandle, Requester, status_json},
    sync::{bad_request, forbidden, http_err, site_key, valid_http_url},
};

/// Tools a paired device may invoke on this daemon (browser tab work in a shared identity only).
pub const PEER_TOOLS: [&str; 8] = [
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
                ("target", TARGET_PROP),
                ("tabId", r#"{ "type": "string", "description": "Reuse an existing tab" }"#),
                ("forceHydrate", r#"{ "type": "boolean" }"#),
            ], &["url"]),
        },
        {
            "name": "browser_list_tabs",
            "description": "List open tabs on the routed browser.",
            "inputSchema": schema(&[("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP)], &[]),
        },
        {
            "name": "browser_close_tab",
            "description": "Close a tab.",
            "inputSchema": schema(&[("tabId", r#"{ "type": "string" }"#), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP)], &["tabId"]),
        },
        {
            "name": "browser_snapshot",
            "description": "Interactive elements and visible text of a tab. Headless refs work as selectors on that tab until its next snapshot or navigation.",
            "inputSchema": schema(&[("tabId", TAB_PROP), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP)], &[]),
        },
        {
            "name": "browser_screenshot",
            "description": "PNG screenshot of a tab.",
            "inputSchema": schema(&[("tabId", TAB_PROP), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP)], &[]),
        },
        {
            "name": "browser_eval",
            "description": "Evaluate a JavaScript expression in a tab and return the JSON result.",
            "inputSchema": schema(&[
                ("expression", r#"{ "type": "string" }"#),
                ("tabId", TAB_PROP), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP),
            ], &["expression"]),
        },
        {
            "name": "browser_action",
            "description": "Interact with a tab: click (selector or x,y), type (text, optional selector), press (key), navigate (url) or scroll (x,y,deltaX,deltaY).",
            "inputSchema": schema(&[
                ("action", r#"{ "type": "string", "enum": ["click", "type", "press", "navigate", "scroll"] }"#),
                ("selector", r#"{ "type": "string", "description": "CSS selector or a ref from the latest headless snapshot of this tab, such as @e1" }"#),
                ("x", r#"{ "type": "number" }"#),
                ("y", r#"{ "type": "number" }"#),
                ("deltaX", r#"{ "type": "number" }"#),
                ("deltaY", r#"{ "type": "number" }"#),
                ("text", r#"{ "type": "string" }"#),
                ("key", r#"{ "type": "string" }"#),
                ("url", r#"{ "type": "string" }"#),
                ("enter", r#"{ "type": "boolean" }"#),
                ("tabId", TAB_PROP), ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP),
            ], &["action"]),
        },
        {
            "name": "browser_fetch",
            "description": "HTTP request carrying the identity's synced cookies for the URL (redirects are not followed).",
            "inputSchema": schema(&[
                ("url", r#"{ "type": "string" }"#),
                ("method", r#"{ "type": "string", "default": "GET" }"#),
                ("headers", r#"{ "type": "object", "additionalProperties": { "type": "string" } }"#),
                ("body", r#"{ "type": "string" }"#),
                ("identity", IDENTITY_PROP), ("vault", VAULT_PROP), ("target", TARGET_PROP),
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

async fn route(
    state: &AppState,
    principal: &Principal,
    vault: &str,
    args: &Value,
) -> Result<Route> {
    let target = match args.get("target") {
        None => "auto",
        Some(_) => str_arg(args, "target")
            .ok_or_else(|| bad_request("Expected a nonempty browser target string"))?,
    };
    let hub = &state.hub;
    match target.to_ascii_lowercase().as_str() {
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
        _ => {
            ensure!(
                !matches!(principal, Principal::Peer { .. }),
                forbidden("Peer commands cannot be forwarded to another device")
            );
            resolve_named_target(state, vault, target).await
        }
    }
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
        obj.remove("target");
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
            match route(state, principal, &vault, &args).await? {
                Route::Client(c) => {
                    // browser_fetch uses the synced jar and must never follow redirects.
                    // The native contextFetch API instead follows them and uses binary bodies.
                    let result = if name == "browser_fetch" && c.info.client_kind == "native" {
                        ensure!(
                            args.get("contextId").is_none(),
                            bad_request("Select an identity for browser_fetch, not a contextId")
                        );
                        fetch(state, &vault, &args).await?
                    } else {
                        state
                            .hub
                            .command(&c, &vault, name, tool_params(&args))
                            .await?
                    };
                    Ok(annotate(
                        result,
                        &c.info.client_kind,
                        &vault,
                        Some(("clientId", &c.info.client_id)),
                    ))
                }
                Route::Peer { node, display } => {
                    let mut forwarded = tool_params(&args);
                    forwarded["target"] = json!("auto");
                    let result = state
                        .p2p
                        .remote_command(&node, &vault, name, forwarded, Duration::from_secs(90))
                        .await
                        .map_err(|e| {
                            http_err(
                                StatusCode::BAD_GATEWAY,
                                format!("Device '{display}': {e:#}"),
                            )
                        })?;
                    Ok(annotate(result, "peer", &vault, Some(("deviceId", &node))))
                }
                Route::Headless(vb) => {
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
                other => bail!(bad_request(format!("Unknown action '{other}'"))),
            };
            let _ = vb.sync_back_cookies().await;
            to_value(shot)
        }
        "browser_fetch" => fetch(state, vb.vault_id(), args).await,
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
    let resp = req.send().await.map_err(|e| anyhow!("Fetch failed: {e}"))?;
    let status = resp.status().as_u16();
    let headers: Map<String, Value> = resp
        .headers()
        .iter()
        .filter(|(k, _)| *k != reqwest::header::SET_COOKIE)
        .map(|(k, v)| (k.to_string(), json!(v.to_str().unwrap_or_default())))
        .collect();
    let bytes = resp.bytes().await?;
    const LIMIT: usize = 1024 * 1024;
    let truncated = bytes.len() > LIMIT;
    let body = String::from_utf8_lossy(&bytes[..bytes.len().min(LIMIT)]).to_string();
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

    const TOOL_NAMES: [&str; 13] = [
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
}
