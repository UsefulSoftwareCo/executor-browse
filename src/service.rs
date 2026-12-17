//! An install starts one per-user service. The lock belongs to the serving
//! process, so a stale port or file never identifies a process to terminate.
//!
//! The managed service is an ordinary `sq serve` daemon: every `/v1/*` call,
//! including the managed-only `POST /v1/service/stop`, needs the bearer token in
//! `<data_dir>/local.token`. Stopping additionally needs the per-run key from
//! `service.json`, so a token alone never stops a different instance.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    env,
    fs::{self, File},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tempfile::NamedTempFile;
use tokio::{
    process::Command,
    time::{sleep, timeout},
};
use uuid::Uuid;

/// Header carrying the per-run key that authorizes `POST /v1/service/stop`.
pub const KEY_HEADER: &str = "x-squishy-service";
pub const STOP_PATH: &str = "/v1/service/stop";

#[derive(Serialize, Deserialize)]
struct Info {
    port: u16,
    key: String,
    version: String,
    headless: bool,
    data_dir: PathBuf,
}

fn private_append(path: &Path) -> Result<File> {
    let mut options = File::options();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    Ok(options.open(path)?)
}

fn dir() -> Result<PathBuf> {
    Ok(env::home_dir()
        .context("Missing home")?
        .join(".local/share/squishy"))
}

pub struct Instance {
    _lock: File,
    path: PathBuf,
    pub key: String,
}

impl Drop for Instance {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

impl Instance {
    pub fn acquire(port: u16, headless: bool, data_dir: &Path) -> Result<Self> {
        let root = dir()?;
        fs::create_dir_all(&root)?;
        let lock = private_append(&root.join("service.lock"))?;
        lock.try_lock()
            .context("An Executor Browse service already owns this profile")?;
        let key = Uuid::new_v4().to_string();
        let path = root.join("service.json");
        let mut tmp = NamedTempFile::new_in(&root)?;
        serde_json::to_writer(
            &mut tmp,
            &Info {
                port,
                key: key.clone(),
                version: env!("CARGO_PKG_VERSION").into(),
                headless,
                data_dir: data_dir.to_path_buf(),
            },
        )?;
        tmp.flush()?;
        tmp.persist(&path)?;
        Ok(Self {
            _lock: lock,
            path,
            key,
        })
    }
}

fn running() -> Result<Option<Info>> {
    let root = dir()?;
    let lock = match File::open(root.join("service.lock")) {
        Ok(f) => f,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    match lock.try_lock() {
        Ok(()) => return Ok(None),
        Err(std::fs::TryLockError::WouldBlock) => (),
        Err(e) => return Err(e.into()),
    }
    match fs::read(root.join("service.json")) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()?)
}

/// Whether `/v1/health` on `port` answers with the v1 protocol shape.
pub async fn healthy(port: u16) -> bool {
    let Ok(client) = http() else {
        return false;
    };
    let Ok(response) = client
        .get(format!("http://127.0.0.1:{port}/v1/health"))
        .timeout(Duration::from_secs(1))
        .send()
        .await
    else {
        return false;
    };
    response.status().is_success()
        && response
            .json::<serde_json::Value>()
            .await
            .is_ok_and(|body| body["ok"] == true && body["protocolVersion"] == 1)
}

async fn ready(port: u16) -> Result<bool> {
    let Some(info) = running()? else {
        return Ok(false);
    };
    ensure!(
        info.port == port,
        "Executor Browse already runs on port {}. Run sq stop before switching ports.",
        info.port
    );
    ensure!(
        info.version == env!("CARGO_PKG_VERSION"),
        "Service version changed. Run sq restart."
    );
    Ok(healthy(port).await)
}

pub fn is_running() -> Result<bool> {
    Ok(running()?.is_some())
}

/// Port, headless mode and data directory of the running managed service.
pub fn current() -> Result<Option<(u16, bool, PathBuf)>> {
    Ok(running()?.map(|info| (info.port, info.headless, info.data_dir)))
}

pub async fn prepare_install(port: u16, headless: bool, data_dir: &Path) -> Result<()> {
    if let Some(info) = running()? {
        ensure!(
            info.port == port,
            "Executor Browse already runs on port {}. Run sq stop before switching ports.",
            info.port
        );
        if info.version != env!("CARGO_PKG_VERSION")
            || info.headless != headless
            || info.data_dir != data_dir
        {
            stop().await?;
        }
    } else {
        std::net::TcpListener::bind(("127.0.0.1", port)).with_context(|| {
            format!("Port {port} is busy. Stop the existing service or choose --port <number>.")
        })?;
    }
    Ok(())
}

pub async fn start(binary: &Path, port: u16, headless: bool, data_dir: &Path) -> Result<()> {
    ensure!(port != 0, "Choose a fixed port");
    if ready(port).await? {
        return Ok(());
    }
    let root = dir()?;
    fs::create_dir_all(&root)?;
    let path = root.join("service.log");
    let log = private_append(&path)?;
    let mut child = Command::new(binary);
    child
        .arg("--port")
        .arg(port.to_string())
        .arg("--data-dir")
        .arg(data_dir)
        .arg("background");
    if headless {
        child.arg("--headless");
    }
    child.current_dir(&root).env_clear();
    for key in [
        "HOME",
        "PATH",
        "USER",
        "LANG",
        "TMPDIR",
        "XDG_RUNTIME_DIR",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "SQ_CHROME",
        "SQUISHY_CHROME",
        "PLAYWRIGHT_BROWSERS_PATH",
        "SQUISHY_P2P_LOOPBACK",
        "SQUISHY_NAME",
        "SQ_MASTER_KEY",
        "TOKIO_WORKER_THREADS",
    ] {
        if let Some(value) = env::var_os(key) {
            child.env(key, value);
        }
    }
    let mut child = child
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(log)
        .spawn()
        .context("Cannot start the installed Executor Browse executable")?;
    let outcome = timeout(Duration::from_secs(15), async {
        loop {
            if ready(port).await? {
                return Ok(());
            }
            if let Some(status) = child.try_wait()?
                && running()?.is_none()
            {
                bail!(
                    "Startup failed ({status}). Check port {port} and {}",
                    path.display()
                );
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    if outcome.is_err() {
        let _ = child.kill().await;
    }
    outcome.with_context(|| format!("Service startup timed out. See {}", path.display()))?
}

pub async fn stop() -> Result<()> {
    let Some(info) = running()? else {
        return Ok(());
    };
    let port = info.port;
    let token_path = info.data_dir.join("local.token");
    let token = fs::read_to_string(&token_path)
        .with_context(|| format!("Cannot read {}", token_path.display()))?;
    http()?
        .post(format!("http://127.0.0.1:{port}{STOP_PATH}"))
        .bearer_auth(token.trim())
        .header(KEY_HEADER, &info.key)
        .timeout(Duration::from_secs(3))
        .send()
        .await?
        .error_for_status()?;
    timeout(Duration::from_secs(12), async {
        while running()?.is_some_and(|next| next.key == info.key) {
            sleep(Duration::from_millis(75)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("Executor Browse is still shutting down")?
}
