//! MCP server. Tools run in the daemon behind `POST /mcp` (Streamable HTTP, JSON responses)
//! with bearer-token identity scoping; `sq mcp` is a stdio bridge that forwards JSON-RPC lines to
//! that endpoint, so both transports enforce the same authorization.

use std::time::Duration;

use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use uuid::Uuid;

use crate::{
    agents::Principal,
    protocol::AppState,
    tools::{call_tool, tool_definitions},
};

pub const SERVER_NAME: &str = "executor-browse";
pub const SUPPORTED_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "Executor Browse controls browsers using your synced sessions. \
Start with browser_status, then browser_open_tab. Use `identity` to select a synced identity and \
`target` to select a browser (auto, native, extension, headless, a client ID or a paired device name or node ID).";

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

/// Splits an `image` field (base64 PNG) out of a tool result into MCP image content.
pub fn tool_content(mut value: Value) -> Value {
    let image = value
        .as_object_mut()
        .and_then(|o| o.remove("image"))
        .and_then(|v| v.as_str().map(ToOwned::to_owned))
        .filter(|s| !s.is_empty());
    let mut content = vec![json!({
        "type": "text",
        "text": serde_json::to_string_pretty(&value).unwrap_or_default(),
    })];
    if let Some(data) = image {
        content.push(json!({ "type": "image", "data": data, "mimeType": "image/png" }));
    }
    json!({ "content": content, "structuredContent": value })
}

pub async fn handle_rpc(
    state: &AppState,
    principal: &Principal,
    req: Value,
) -> (Option<Value>, axum::http::StatusCode) {
    use axum::http::StatusCode;
    let id = req.get("id").cloned();
    let Some(method) = req.get("method").and_then(Value::as_str) else {
        return (
            id.map(|id| rpc_error(id, -32600, "Invalid Request: missing method")),
            StatusCode::OK,
        );
    };
    // Notifications get no response.
    let Some(id) = id else {
        return (None, StatusCode::ACCEPTED);
    };
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
    let mut http_status = StatusCode::OK;
    let result = match method {
        "initialize" => {
            let requested = params["protocolVersion"]
                .as_str()
                .unwrap_or(SUPPORTED_VERSIONS[0]);
            let version = SUPPORTED_VERSIONS
                .iter()
                .find(|v| **v == requested)
                .copied()
                .unwrap_or(SUPPORTED_VERSIONS[0]);
            json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": SERVER_NAME, "title": "Executor Browse", "version": env!("CARGO_PKG_VERSION") },
                "instructions": INSTRUCTIONS,
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tool_definitions() }),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or_default().to_string();
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_tool(state, principal, &name, args).await {
                Ok(value) => tool_content(value),
                Err(err) => {
                    let (status, msg) = crate::sync::api_err(err);
                    if status == StatusCode::FORBIDDEN {
                        http_status = StatusCode::FORBIDDEN;
                    }
                    json!({
                        "isError": true,
                        "content": [{ "type": "text", "text": msg }],
                    })
                }
            }
        }
        other => {
            return (
                Some(rpc_error(id, -32601, format!("Method not found: {other}"))),
                StatusCode::OK,
            );
        }
    };
    (
        Some(json!({ "jsonrpc": "2.0", "id": id, "result": result })),
        http_status,
    )
}

/// Handles one Streamable-HTTP POST body (single message or batch). Returns the response body
/// (None → 202 Accepted), a new session id when the body contained `initialize`, and the HTTP
/// status code (`403` when a scoped token is denied identity access).
pub async fn handle_http(
    state: &AppState,
    principal: &Principal,
    body: Value,
) -> (Option<Value>, Option<String>, axum::http::StatusCode) {
    use axum::http::StatusCode;
    let is_init = |m: &Value| m.get("method").and_then(Value::as_str) == Some("initialize");
    match body {
        Value::Array(msgs) => {
            let session = msgs.iter().any(is_init).then(|| Uuid::new_v4().to_string());
            let mut out = Vec::new();
            let mut status = StatusCode::OK;
            for m in msgs {
                let (r, st) = handle_rpc(state, principal, m).await;
                if st == StatusCode::FORBIDDEN {
                    status = StatusCode::FORBIDDEN;
                }
                if let Some(r) = r {
                    out.push(r);
                }
            }
            (
                (!out.is_empty()).then_some(Value::Array(out)),
                session,
                status,
            )
        }
        msg => {
            let session = is_init(&msg).then(|| Uuid::new_v4().to_string());
            let (r, status) = handle_rpc(state, principal, msg).await;
            (r, session, status)
        }
    }
}

/// `sq mcp`: bridges stdio JSON-RPC to the daemon's authenticated `/mcp` endpoint.
pub async fn serve_stdio(base: String, token: String) -> Result<()> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(180))
        .build()?;
    let mut stdout = tokio::io::stdout();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut session: Option<String> = None;
    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(trimmed) {
            Err(err) => Some(rpc_error(
                Value::Null,
                -32700,
                format!("Parse error: {err}"),
            )),
            Ok(req) => {
                let id = req.get("id").cloned();
                let mut http = client
                    .post(format!("{base}/mcp"))
                    .bearer_auth(&token)
                    .header("accept", "application/json, text/event-stream")
                    .json(&req);
                if let Some(s) = &session {
                    http = http.header("mcp-session-id", s);
                }
                match http.send().await {
                    Ok(resp) => {
                        if let Some(s) = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
                            session = Some(s.to_string());
                        }
                        let status = resp.status();
                        if status == reqwest::StatusCode::ACCEPTED {
                            None
                        } else if status.is_success() || status == reqwest::StatusCode::FORBIDDEN {
                            Some(resp.json::<Value>().await.context("Daemon returned invalid MCP JSON")?)
                        } else {
                            let text = resp.text().await.unwrap_or_default();
                            id.map(|id| rpc_error(id, -32603, format!("Executor Browse daemon returned {status}: {text}")))
                        }
                    }
                    Err(err) => id.map(|id| {
                        rpc_error(id, -32603, format!("Cannot reach the sq daemon at {base} ({err}). Start `sq serve` first."))
                    }),
                }
            }
        };
        if let Some(reply) = reply {
            let mut out = serde_json::to_vec(&reply)?;
            out.push(b'\n');
            stdout.write_all(&out).await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}
