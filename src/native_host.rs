//! Chrome Native Messaging host (`sq native-host`).
//!
//! Chrome starts the host through the wrapper the installer registers and talks to it over
//! stdio: every message in either direction is a `u32` little-endian length followed by that
//! many bytes of UTF-8 JSON. Stdout carries nothing but those frames; diagnostics go to stderr.
//! The host answers until Chrome closes stdin.
use std::{path::PathBuf, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Name Chrome uses for `chrome.runtime.connectNative` and the manifest file stem.
pub const HOST_NAME: &str = "software.squishy.sq";
/// Largest request the host accepts. Chrome caps host-to-browser messages at 1 MiB too.
pub const MAX_MESSAGE: usize = 1 << 20;

/// Where the host finds the local daemon.
pub struct Options {
    pub port: u16,
    pub data_dir: PathBuf,
    pub token: Option<String>,
}

/// Reads one framed message. Returns `None` when the browser closed the pipe between messages.
pub async fn read_message<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<Value>> {
    let mut len = [0u8; 4];
    match reader.read_exact(&mut len).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err.into()),
    }
    let len = u32::from_le_bytes(len) as usize;
    ensure!(
        len <= MAX_MESSAGE,
        "Native message of {len} bytes exceeds {MAX_MESSAGE}"
    );
    let mut body = vec![0u8; len];
    reader
        .read_exact(&mut body)
        .await
        .context("Truncated native message")?;
    Ok(Some(
        serde_json::from_slice(&body).context("Native message is not JSON")?,
    ))
}

/// Writes one framed message and flushes it so the browser receives it immediately.
pub async fn write_message<W: AsyncWrite + Unpin>(writer: &mut W, message: &Value) -> Result<()> {
    let body = serde_json::to_vec(message)?;
    ensure!(
        body.len() <= MAX_MESSAGE,
        "Native reply of {} bytes exceeds {MAX_MESSAGE}",
        body.len()
    );
    writer.write_all(&(body.len() as u32).to_le_bytes()).await?;
    writer.write_all(&body).await?;
    writer.flush().await?;
    Ok(())
}

/// Answers each framed request with `handle` until the reader reaches EOF.
pub async fn serve<R, W>(
    reader: &mut R,
    writer: &mut W,
    mut handle: impl AsyncFnMut(Value) -> Value,
) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    while let Some(message) = read_message(reader).await? {
        let reply = handle(message).await;
        write_message(writer, &reply).await?;
    }
    Ok(())
}

/// Runs the host on stdin/stdout.
pub async fn run(options: Options) -> Result<()> {
    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    serve(&mut stdin, &mut stdout, async |message| {
        respond(&options, &message).await
    })
    .await
}

async fn respond(options: &Options, message: &Value) -> Value {
    let reply = match message["type"].as_str() {
        Some("getToken" | "connect") => connect(options).await,
        Some("status") => Ok(status(options).await),
        _ => return json!({ "ok": false, "error": "Unsupported native host message" }),
    };
    reply.unwrap_or_else(|err| {
        eprintln!("[Executor Browse native-host] {err:#}");
        json!({ "ok": false, "version": env!("CARGO_PKG_VERSION"), "error": format!("{err:#}") })
    })
}

/// The managed service when it runs, else the configured port.
fn target(options: &Options) -> (u16, PathBuf) {
    match crate::service::current() {
        Ok(Some((port, _, dir))) => (port, dir),
        _ => (options.port, options.data_dir.clone()),
    }
}

async fn status(options: &Options) -> Value {
    let (port, _) = target(options);
    json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "port": port,
        "running": crate::service::healthy(port).await,
    })
}

/// Starts the installed service when nothing answers, then returns the control token and
/// identities the extension needs to talk to it.
async fn connect(options: &Options) -> Result<Value> {
    let (mut port, mut dir) = target(options);
    if !crate::service::healthy(port).await {
        ensure!(
            !cfg!(windows),
            "Open Executor Browse before connecting the extension."
        );
        let started = crate::install::start(options.port, options.data_dir.clone(), false)
            .await
            .context("Cannot start Executor Browse. Run sq install, then sq start.")?;
        (port, dir) = started.context("Cannot start Executor Browse. Run sq install first.")?;
    }
    let token = match options.token.as_deref().map(str::trim) {
        Some(token) if !token.is_empty() => token.to_string(),
        _ => {
            let path = crate::token_path(&dir);
            std::fs::read_to_string(&path)
                .with_context(|| format!("Cannot read {}", path.display()))?
                .trim()
                .to_string()
        }
    };
    ensure!(
        !token.is_empty(),
        "The Executor Browse control token is empty"
    );
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()?
        .get(format!("http://127.0.0.1:{port}/v1/vaults"))
        .bearer_auth(&token)
        .send()
        .await
        .with_context(|| format!("Cannot reach Executor Browse on port {port}"))?;
    if !response.status().is_success() {
        bail!(
            "Executor Browse on port {port} rejected the control token ({})",
            response.status()
        );
    }
    let vaults: Value = response.json().await?;
    Ok(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "port": port,
        "token": token,
        "identities": identities(&vaults),
    }))
}

/// Maps the `/v1/vaults` listing to the extension's identity shape.
fn identities(vaults: &Value) -> Vec<Value> {
    let default = vaults["defaultVaultId"].as_str();
    vaults["vaults"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|vault| {
            let id = vault["vaultId"].as_str()?;
            let mut identity = json!({
                "id": id,
                "name": vault["name"].as_str().unwrap_or(id),
                "color": vault["color"],
                "isDefault": vault["isDefault"] == true || default == Some(id),
            });
            if let Some(instance) = vault["instanceId"].as_str() {
                identity["instanceId"] = json!(instance);
            }
            Some(identity)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(message: &Value) -> Vec<u8> {
        let body = serde_json::to_vec(message).unwrap();
        let mut out = (body.len() as u32).to_le_bytes().to_vec();
        out.extend(body);
        out
    }

    fn unframe(mut bytes: &[u8]) -> Vec<Value> {
        let mut out = Vec::new();
        while !bytes.is_empty() {
            let len = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
            out.push(serde_json::from_slice(&bytes[4..4 + len]).unwrap());
            bytes = &bytes[4 + len..];
        }
        out
    }

    #[tokio::test]
    async fn frames_round_trip_little_endian() {
        let mut out = Vec::new();
        let message = json!({ "type": "status", "text": "héllo" });
        write_message(&mut out, &message).await.unwrap();
        let len = serde_json::to_vec(&message).unwrap().len() as u32;
        assert_eq!(out[..4], len.to_le_bytes());
        let mut reader = out.as_slice();
        assert_eq!(read_message(&mut reader).await.unwrap(), Some(message));
        assert_eq!(read_message(&mut reader).await.unwrap(), None);
    }

    #[tokio::test]
    async fn serve_answers_each_message_until_eof() {
        let mut input = frame(&json!({ "type": "status" }));
        input.extend(frame(&json!({ "type": "getToken" })));
        let mut reader = input.as_slice();
        let mut out = Vec::new();
        serve(
            &mut reader,
            &mut out,
            async |message| json!({ "echo": message["type"] }),
        )
        .await
        .unwrap();
        assert_eq!(
            unframe(&out),
            vec![json!({ "echo": "status" }), json!({ "echo": "getToken" })]
        );
    }

    #[tokio::test]
    async fn rejects_oversized_truncated_and_invalid_messages() {
        let oversized = ((MAX_MESSAGE + 1) as u32).to_le_bytes();
        assert!(read_message(&mut oversized.as_slice()).await.is_err());
        let mut truncated = 10u32.to_le_bytes().to_vec();
        truncated.extend(b"{}");
        assert!(read_message(&mut truncated.as_slice()).await.is_err());
        let mut invalid = 3u32.to_le_bytes().to_vec();
        invalid.extend(b"no!");
        assert!(read_message(&mut invalid.as_slice()).await.is_err());
        let mut out = Vec::new();
        let huge = json!("x".repeat(MAX_MESSAGE));
        assert!(write_message(&mut out, &huge).await.is_err());
        assert!(out.is_empty());
    }

    #[tokio::test]
    async fn unknown_messages_get_an_error_reply() {
        let options = Options {
            port: 0,
            data_dir: PathBuf::from("/nonexistent"),
            token: None,
        };
        for message in [json!({ "type": "launchMissiles" }), json!({}), json!([1])] {
            assert_eq!(
                respond(&options, &message).await,
                json!({ "ok": false, "error": "Unsupported native host message" })
            );
        }
    }

    #[test]
    fn identities_follow_the_vault_listing() {
        let vaults = json!({
            "defaultVaultId": "personal",
            "vaults": [
                { "vaultId": "personal", "name": "Personal", "color": "#2563eb", "isDefault": true },
                { "vaultId": "work", "name": "Work", "color": "#16a34a", "isDefault": false, "instanceId": "local-work" },
            ],
        });
        assert_eq!(
            identities(&vaults),
            vec![
                json!({ "id": "personal", "name": "Personal", "color": "#2563eb", "isDefault": true }),
                json!({ "id": "work", "name": "Work", "color": "#16a34a", "isDefault": false, "instanceId": "local-work" }),
            ]
        );
        assert!(identities(&json!({})).is_empty());
    }
}
