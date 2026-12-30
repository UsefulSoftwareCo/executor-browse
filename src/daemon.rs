#[cfg(not(target_os = "ios"))]
use crate::browser::BrowserManager;
use crate::{
    p2p,
    protocol::{AppState, Hub, PeerServices, auth_layer},
    sync::{self, SyncStore},
};
use anyhow::Result;
use axum::{
    Router,
    extract::{DefaultBodyLimit, Request},
    http::{HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use std::{path::Path, sync::Arc};

pub async fn open(
    dir: &Path,
    device_name: String,
    token: &str,
    port: u16,
    sidecar: bool,
    headed: bool,
) -> Result<AppState> {
    #[cfg(target_os = "ios")]
    anyhow::ensure!(!headed, "Chromium is unavailable on iOS");
    let (secret_key, node_id) = p2p::load_or_create_node_identity(dir)?;
    let store = SyncStore::open(dir, node_id)?;
    // The desktop app keeps Google sign-ins on each device unless the person chooses otherwise.
    store.init_local_sites(sidecar).await?;
    let p2p = p2p::P2pNode::start(secret_key, store.clone(), device_name.clone(), sidecar).await?;
    let databases = store.clone();
    tokio::spawn(async move {
        if let Err(err) = databases.offer_saved_databases().await {
            eprintln!("[Executor Browse] offering saved site databases failed: {err:#}");
        }
    });
    let hub = Hub::new(store.clone(), device_name);
    hub.set_p2p(p2p.clone());
    #[cfg(not(target_os = "ios"))]
    let browser = BrowserManager::new(dir, store.clone(), headed);
    let state = AppState {
        store,
        #[cfg(not(target_os = "ios"))]
        browser,
        p2p: p2p.clone(),
        hub,
        control_token_hash: Arc::new(blake3::hash(token.as_bytes())),
        port,
        sidecar,
        started_at: sync::now_ms(),
    };
    p2p.set_handler(Arc::new(PeerServices(state.clone())));
    Ok(state)
}

pub fn secure(router: Router, state: AppState) -> Router {
    router
        .layer(DefaultBodyLimit::disable())
        .layer(middleware::from_fn_with_state(state, auth_layer))
        .layer(middleware::from_fn(guard))
}

fn loopback_host(value: &HeaderValue) -> bool {
    let Ok(host) = value.to_str() else {
        return false;
    };
    let name = match host.rsplit_once(':') {
        Some((name, port))
            if !port.is_empty()
                && port.bytes().all(|b| b.is_ascii_digit())
                && !name.ends_with(':') =>
        {
            if port.parse::<u16>().is_err() {
                return false;
            }
            name
        }
        _ => host,
    };
    name.eq_ignore_ascii_case("localhost") || matches!(name, "127.0.0.1" | "[::1]")
}

fn allowed_ws_origin(value: &HeaderValue) -> bool {
    let Ok(origin) = value.to_str() else {
        return false;
    };
    origin.starts_with("chrome-extension://")
        || origin.starts_with("moz-extension://")
        || origin.starts_with("http://127.0.0.1:")
        || origin.starts_with("http://localhost:")
        || origin.starts_with("ws://127.0.0.1:")
        || origin.starts_with("ws://localhost:")
        || origin == "http://127.0.0.1"
        || origin == "http://localhost"
        || origin == "ws://127.0.0.1"
        || origin == "ws://localhost"
}

/// Rejects DNS-rebinding hosts and foreign WebSocket origins.
async fn guard(request: Request, next: Next) -> Response {
    if !request
        .headers()
        .get(header::HOST)
        .is_some_and(loopback_host)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = request.uri().path();
    if path == "/v1/client/ws" {
        if let Some(origin) = request.headers().get(header::ORIGIN) {
            // Native browser-process WebSockets (Chromium NetworkContext) send `Origin: null`
            // alongside an `Authorization: Bearer ...` header, which web pages cannot set.
            let native_null_origin =
                origin == "null" && request.headers().contains_key(header::AUTHORIZATION);
            if !native_null_origin && !allowed_ws_origin(origin) {
                return StatusCode::FORBIDDEN.into_response();
            }
        }
        return next.run(request).await;
    }
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // The takeover live view sets a stricter-scoped policy of its own (nonce scripts, its socket).
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static(
            "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        ));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}
