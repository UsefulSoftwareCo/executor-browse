use crate::{agent_config, browser};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{ErrorKind, IsTerminal, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::NamedTempFile;

#[derive(Default, Serialize, Deserialize)]
struct Receipt {
    digest: Option<String>,
    #[serde(default)]
    service: Option<ServiceRecord>,
    agents: BTreeMap<String, u16>,
    /// Native Messaging manifests this installer wrote.
    #[serde(default)]
    native_hosts: Vec<PathBuf>,
}

/// The managed service configuration chosen at install time.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServiceRecord {
    port: u16,
    headless: bool,
    data_dir: PathBuf,
}

struct Layout {
    home: PathBuf,
    binary: PathBuf,
    receipt: PathBuf,
    /// Script the browser launches for `sq native-host`; manifests cannot pass arguments.
    native_wrapper: PathBuf,
}

impl Layout {
    fn new() -> Result<Self> {
        let home = env::home_dir()
            .filter(|p| p.is_absolute())
            .context("Missing home directory")?;
        Ok(Self {
            binary: home.join(".local/bin/sq"),
            receipt: home.join(".local/share/squishy/install.json"),
            native_wrapper: home.join(".local/share/squishy/native-host"),
            home,
        })
    }

    fn read(&self) -> Result<Option<Receipt>> {
        match fs::read(&self.receipt) {
            Ok(data) => Ok(Some(
                serde_json::from_slice(&data).context("Invalid Executor Browse install record")?,
            )),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err.into()),
        }
    }

    fn save(&self, record: &Receipt) -> Result<()> {
        let dir = self.receipt.parent().unwrap();
        fs::create_dir_all(dir)?;
        let mut temp = NamedTempFile::new_in(dir)?;
        serde_json::to_writer_pretty(&mut temp, record)?;
        temp.persist(&self.receipt)?;
        Ok(())
    }

    fn verify_owned(&self, record: &Receipt) -> Result<()> {
        ensure!(
            !self.binary.is_symlink()
                && self.binary.is_file()
                && record
                    .digest
                    .as_ref()
                    .is_some_and(|old| hash(&self.binary).as_ref().ok() == Some(old)),
            "{} is unmanaged or changed. Leaving it untouched.",
            self.binary.display()
        );
        Ok(())
    }

    fn place(&self, source: &Path, record: &mut Receipt) -> Result<()> {
        let exists = self.binary.try_exists()? || self.binary.is_symlink();
        if exists && self.binary.canonicalize().ok().as_deref() == Some(source) {
            if record.digest.is_some() {
                self.verify_owned(record)?;
            }
            return Ok(());
        }
        if exists {
            self.verify_owned(record)?;
        }
        ensure!(
            source.is_file(),
            "Missing sq executable at {}",
            source.display()
        );
        let dir = self.binary.parent().unwrap();
        fs::create_dir_all(dir)?;
        let temp = NamedTempFile::new_in(dir)?;
        fs::copy(source, temp.path())?;
        let digest = hash(temp.path())?;
        if exists && record.digest.as_ref() == Some(&digest) {
            return Ok(());
        }
        if exists {
            self.verify_owned(record)?;
            temp.persist(&self.binary)?;
        } else {
            temp.persist_noclobber(&self.binary)?;
        }
        record.digest = Some(digest);
        self.save(record)
    }
}

fn hash(path: &Path) -> Result<String> {
    let mut h = blake3::Hasher::new();
    h.update_reader(fs::File::open(path)?)?;
    Ok(h.finalize().to_string())
}

fn clients(home: &Path, mut names: Vec<String>) -> Result<Vec<String>> {
    if names.is_empty() {
        for (marker, client) in [
            ("CODEX_THREAD_ID", "codex"),
            ("CLAUDECODE", "claude"),
            ("CURSOR_AGENT", "cursor"),
            ("OPENCODE", "opencode"),
        ] {
            if env::var_os(marker).is_some() {
                return Ok(vec![client.to_string()]);
            }
        }
        names = agent_config::detect(home);
        if !names.is_empty() && std::io::stdin().is_terminal() {
            print!(
                "Configure MCP for {}? [Enter for all, comma-separated names, or none] ",
                names.join(", ")
            );
            std::io::stdout().flush()?;
            let mut choice = String::new();
            ensure!(
                std::io::stdin().read_line(&mut choice)? > 0,
                "Installation cancelled"
            );
            if !choice.trim().is_empty() {
                names = choice.split(',').map(|v| v.trim().to_string()).collect();
            }
        }
    }
    names.sort();
    names.dedup();
    if names.iter().any(|v| v == "none") {
        ensure!(names.len() == 1, "Use --agent none alone");
        names.clear();
    }
    Ok(names)
}

/// Chrome Web Store ID of the Executor Browse extension.
pub const EXTENSION_ID: &str = "ofifpnmjlonfihnbijmopbgdffliidoj";

/// Deterministic ID for the unpacked extension ZIP
/// (pinned via the public `key` injected into its `manifest.json` by `site/build-site.py`).
pub const UNPACKED_EXTENSION_ID: &str = "fpgplhakaeodbmdpikmmnfakohejdmlj";

/// Browsers that read per-user Native Messaging manifests, as (name, user data directory
/// relative to the platform config root, register even when the browser is absent).
#[cfg(target_os = "macos")]
const BROWSERS: &[(&str, &str, bool)] = &[
    ("Chrome", "Google/Chrome", true),
    ("Executor Browser", "sh.executor.browser", true),
    ("Chromium", "Chromium", false),
    ("Brave", "BraveSoftware/Brave-Browser", false),
    ("Arc", "Arc/User Data", false),
    ("Helium", "net.imput.helium", false),
];
#[cfg(not(target_os = "macos"))]
const BROWSERS: &[(&str, &str, bool)] = &[
    ("Chrome", "google-chrome", true),
    ("Executor Browser", "executor-browser", true),
    ("Chromium", "chromium", false),
    ("Brave", "BraveSoftware/Brave-Browser", false),
];

fn browser_config_root(home: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        return home.join("Library/Application Support");
    }
    env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".config"))
}

/// `NativeMessagingHosts` directories to register in: the default browsers always, and every
/// other browser whose user data directory exists.
fn native_host_dirs(home: &Path) -> Vec<(&'static str, PathBuf)> {
    let root = browser_config_root(home);
    BROWSERS
        .iter()
        .map(|(name, dir, always)| (*name, root.join(dir), *always))
        .filter(|(_, dir, always)| *always || dir.is_dir())
        .map(|(name, dir, _)| (name, dir.join("NativeMessagingHosts")))
        .collect()
}

/// Extension origins allowed to launch the host: the Chrome Web Store extension,
/// the pinned unpacked website ZIP, plus any `extra` IDs.
fn extension_origins(extra: &[String]) -> Result<Vec<String>> {
    let mut origins = vec![
        format!("chrome-extension://{EXTENSION_ID}/"),
        format!("chrome-extension://{UNPACKED_EXTENSION_ID}/"),
    ];
    for id in extra.iter().map(|id| id.trim()).filter(|id| !id.is_empty()) {
        ensure!(
            id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b)),
            "Invalid extension ID {id:?}. Use the 32-letter ID from chrome://extensions."
        );
        let origin = format!("chrome-extension://{id}/");
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    Ok(origins)
}

fn shell_quote(path: &Path) -> Result<String> {
    let text = path
        .to_str()
        .with_context(|| format!("{} is not valid UTF-8", path.display()))?;
    Ok(format!("'{}'", text.replace('\'', r"'\''")))
}

fn native_manifest(wrapper: &Path, origins: &[String]) -> serde_json::Value {
    serde_json::json!({
        "name": crate::native_host::HOST_NAME,
        "description": "Executor Browse local sync service",
        "path": wrapper,
        "type": "stdio",
        "allowed_origins": origins,
    })
}

fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    let dir = path.parent().context("Missing parent directory")?;
    fs::create_dir_all(dir)?;
    let mut temp = NamedTempFile::new_in(dir)?;
    temp.write_all(bytes)?;
    #[cfg(unix)]
    temp.as_file()
        .set_permissions(fs::Permissions::from_mode(mode))?;
    #[cfg(windows)]
    let _ = mode;
    temp.persist(path)?;
    Ok(())
}

/// Registers `sq native-host` with every supported browser. Chrome manifests only name an
/// executable, so a wrapper script supplies the subcommand and the installed port and data
/// directory. Chrome appends the caller's origin, which `sq native-host` ignores.
fn install_native_host(
    layout: &Layout,
    record: &mut Receipt,
    port: u16,
    data_dir: &Path,
    extension_ids: &[String],
) -> Result<Vec<&'static str>> {
    let origins = extension_origins(extension_ids)?;
    let script = format!(
        "#!/bin/sh\nexec {} --port {port} --data-dir {} native-host \"$@\"\n",
        shell_quote(&layout.binary)?,
        shell_quote(data_dir)?,
    );
    write_atomic(&layout.native_wrapper, script.as_bytes(), 0o755)?;
    let manifest = serde_json::to_vec_pretty(&native_manifest(&layout.native_wrapper, &origins))?;
    let mut names = Vec::new();
    for (name, dir) in native_host_dirs(&layout.home) {
        let path = dir.join(format!("{}.json", crate::native_host::HOST_NAME));
        write_atomic(&path, &manifest, 0o644)?;
        if !record.native_hosts.contains(&path) {
            record.native_hosts.push(path);
        }
        names.push(name);
    }
    Ok(names)
}

/// Whether `path` is a manifest this installer wrote for `wrapper`.
fn owns_manifest(path: &Path, wrapper: &Path) -> bool {
    fs::read(path)
        .ok()
        .and_then(|data| serde_json::from_slice::<serde_json::Value>(&data).ok())
        .is_some_and(|manifest| {
            manifest["name"] == crate::native_host::HOST_NAME
                && manifest["path"].as_str().map(Path::new) == Some(wrapper)
        })
}

fn uninstall_native_host(layout: &Layout, record: &Receipt) -> Result<()> {
    for path in &record.native_hosts {
        if owns_manifest(path, &layout.native_wrapper) {
            fs::remove_file(path)?;
            if let Some(dir) = path.parent() {
                // Only succeeds when no other host remains registered.
                let _ = fs::remove_dir(dir);
            }
        } else if path.exists() {
            println!("{} changed. Left it untouched.", path.display());
        }
    }
    match fs::remove_file(&layout.native_wrapper) {
        Err(err) if err.kind() != ErrorKind::NotFound => Err(err.into()),
        _ => Ok(()),
    }
}

pub struct InstallOptions {
    pub headless: bool,
    pub agents: Vec<String>,
    pub port: u16,
    pub data_dir: PathBuf,
    pub no_start: bool,
    pub no_modify_path: bool,
    pub extension_ids: Vec<String>,
    /// `sq install --join` pairs right after installing, so skip the manual pairing hints.
    pub joining: bool,
}

pub async fn install(options: InstallOptions) -> Result<()> {
    let InstallOptions {
        headless,
        agents,
        port,
        data_dir,
        no_start,
        no_modify_path,
        extension_ids,
        joining,
    } = options;
    ensure!(port != 0, "Choose a fixed port for installation");
    extension_origins(&extension_ids)?;
    let layout = Layout::new()?;
    let agents = clients(&layout.home, agents)?;
    let mut record = layout.read()?.unwrap_or_default();
    for name in &agents {
        agent_config::check(&layout.home, name, &layout.binary, port)?;
    }
    if !no_start {
        if record.digest.is_some() {
            layout.verify_owned(&record)?;
        }
        crate::service::prepare_install(port, headless, &data_dir).await?;
    }
    layout.place(&env::current_exe()?.canonicalize()?, &mut record)?;
    layout.save(&record)?;
    println!("Executor Browse CLI ready at {}", layout.binary.display());
    let browsers = install_native_host(&layout, &mut record, port, &data_dir, &extension_ids)?;
    layout.save(&record)?;
    println!(
        "The Executor Browse extension can connect from {}.",
        browsers.join(", ")
    );
    if !no_modify_path {
        crate::shell_path::install(&layout.home)?;
    }
    for name in &agents {
        if agent_config::configure(&layout.home, name, &layout.binary, port)? {
            record.agents.insert(name.clone(), port);
            layout.save(&record)?;
        }
        println!("{name} MCP configured on port {port}.");
    }
    if agents.is_empty() {
        println!("No MCP entries changed. Use sq install --agent <name> to add one.");
    } else {
        println!("Restart your agent or reload its MCP servers.");
    }
    match browser::discover_chromium() {
        Ok(path) if headless => println!("Headless browser found at {}", path.display()),
        Err(err) => println!("Browser setup needed. {err}"),
        _ => {}
    }
    if !no_start {
        record.service = Some(ServiceRecord {
            port,
            headless,
            data_dir: data_dir.clone(),
        });
        layout.save(&record)?;
        crate::service::start(&layout.binary, port, headless, &data_dir).await?;
        let flag = if port == 7543 {
            String::new()
        } else {
            format!(" --port {port}")
        };
        println!(
            "Executor Browse is running on this computer. Check it with ~/.local/bin/sq{flag} doctor or stop it with ~/.local/bin/sq stop."
        );
        match (headless, joining) {
            (true, true) => println!("Headless browser starts now and loads synced cookies."),
            (true, false) => println!(
                "Headless browser starts now and loads synced cookies. To sync a laptop, run ~/.local/bin/sq{flag} pair here, then ~/.local/bin/sq join on the laptop and paste the private code."
            ),
            (false, true) => println!("The browser starts when an agent opens a tab."),
            (false, false) => println!(
                "The browser starts when an agent opens a tab. To sync with a server, run ~/.local/bin/sq pair there, then ~/.local/bin/sq{flag} join here and paste its private code."
            ),
        }
    }
    Ok(())
}

/// Starts the managed service and returns its port and data directory. An MCP launch
/// only starts the service the installer configured for this binary and port, and
/// returns `None` otherwise so the bridge talks to whatever already listens.
pub async fn start(port: u16, data_dir: PathBuf, from_mcp: bool) -> Result<Option<(u16, PathBuf)>> {
    let layout = Layout::new()?;
    let record = layout.read()?.unwrap_or_default();
    if from_mcp
        && (record
            .service
            .as_ref()
            .is_none_or(|service| service.port != port)
            || layout.binary.canonicalize().ok() != Some(env::current_exe()?.canonicalize()?))
    {
        return Ok(None);
    }
    ensure!(
        layout.binary.is_file(),
        "Run the Executor Browse installer first."
    );
    if record.digest.is_some() {
        layout.verify_owned(&record)?;
    }
    let service = record.service.unwrap_or(ServiceRecord {
        port,
        headless: false,
        data_dir,
    });
    crate::service::start(
        &layout.binary,
        service.port,
        service.headless,
        &service.data_dir,
    )
    .await?;
    Ok(Some((service.port, service.data_dir)))
}

pub async fn update(from: Option<PathBuf>) -> Result<()> {
    let layout = Layout::new()?;
    let mut record = layout.read()?.context("Run sq install first.")?;
    ensure!(
        record.digest.is_some(),
        "Update the existing executable with its original installer."
    );
    layout.verify_owned(&record)?;
    let download;
    let source = match from {
        Some(path) => {
            let path = path.canonicalize()?;
            let result = std::process::Command::new(&path)
                .arg("--version")
                .output()?;
            ensure!(
                result.status.success() && result.stdout.starts_with(b"sq "),
                "Expected a trusted Executor Browse executable."
            );
            path
        }
        None if env::current_exe()?.canonicalize()? == layout.binary.canonicalize()? => {
            let Some(temp) = crate::release::download()? else {
                println!("Executor Browse is up to date.");
                return Ok(());
            };
            download = temp;
            download.to_path_buf()
        }
        None => env::current_exe()?.canonicalize()?,
    };
    let old = record.digest.clone();
    layout.place(&source, &mut record)?;
    if let Some(service) = record.service.clone()
        && (record.native_hosts.is_empty() || !layout.native_wrapper.exists())
    {
        install_native_host(&layout, &mut record, service.port, &service.data_dir, &[])?;
        layout.save(&record)?;
    }
    if old == record.digest {
        println!(
            "The installed binary matches this build. To upgrade, run ./install from a newer checkout or sq update --from <trusted-sq-binary>."
        );
    } else {
        if crate::service::is_running()? {
            crate::service::stop().await?;
            let status = std::process::Command::new(&layout.binary)
                .arg("start")
                .status()?;
            ensure!(
                status.success(),
                "Updated the CLI but failed to restart. Run sq doctor."
            );
        }
        println!(
            "Updated {}. Reload MCP in your agent.",
            layout.binary.display()
        );
    }
    Ok(())
}

pub async fn uninstall() -> Result<()> {
    let layout = Layout::new()?;
    let Some(record) = layout.read()? else {
        println!("No managed installation found.");
        return Ok(());
    };
    let remove_binary =
        record.digest.is_some() && (layout.binary.try_exists()? || layout.binary.is_symlink());
    if remove_binary {
        layout.verify_owned(&record)?;
    }
    crate::service::stop().await?;
    crate::shell_path::uninstall(&layout.home)?;
    uninstall_native_host(&layout, &record)?;
    for (name, port) in &record.agents {
        if !agent_config::remove(&layout.home, name, &layout.binary, *port)? {
            println!("{name} entry changed or absent. Left the config untouched.");
        }
    }
    if remove_binary {
        fs::remove_file(&layout.binary)?;
    }
    fs::remove_file(&layout.receipt)?;
    println!("Removed managed files. Browser data and the extension are unchanged.");
    Ok(())
}

/// One line on device-bound session (DBSC) support from the service's status, which reflects the
/// service's environment rather than this shell's. Older services report nothing.
fn dbsc_summary(status: &serde_json::Value) -> Option<String> {
    let dbsc = status.get("dbsc").filter(|d| d.is_object())?;
    let platform = dbsc["platform"].as_str().unwrap_or("this platform");
    let sites: Vec<&str> = status["browsers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| b["dbsc"]["protectedSites"].as_array())
        .flatten()
        .filter_map(|site| site["siteKey"].as_str())
        .collect();
    let support = match dbsc["tier"].as_str() {
        Some("hardware") => format!("bound to this device's hardware key on {platform}"),
        Some("software-testing") => format!(
            "software test keys on {platform} (SQUISHY_DBSC_SOFTWARE_KEYS). Do not rely on them for real accounts"
        ),
        _ => format!(
            "unsupported on {platform}. Sites that require them cannot keep a session in the headless browser"
        ),
    };
    let local = match sites.as_slice() {
        [] => String::new(),
        [one] => format!(" {one} stays on this device."),
        many => format!(" {} stay on this device.", many.join(", ")),
    };
    let note = dbsc["note"]
        .as_str()
        .map(|s| format!(" {s}"))
        .unwrap_or_default();
    Some(format!(
        "Device-bound sessions (DBSC): {support}.{note}{local}"
    ))
}

pub async fn doctor(port: u16, token: Option<String>) -> Result<()> {
    let layout = Layout::new()?;
    println!(
        "Executor Browse {} at {}",
        env!("CARGO_PKG_VERSION"),
        env::current_exe()?.display()
    );
    let mut issues = false;
    if let Some(record) = layout.read()? {
        if !layout.binary.is_file()
            || (record.digest.is_some() && layout.verify_owned(&record).is_err())
        {
            println!(
                "Managed binary missing or changed. Check {}.",
                layout.binary.display()
            );
            issues = true;
        }
        if !record.native_hosts.is_empty() && !layout.native_wrapper.is_file() {
            println!(
                "Browser extension host missing at {}. Run sq install again.",
                layout.native_wrapper.display()
            );
            issues = true;
        }
        for (name, configured_port) in record.agents {
            match agent_config::configured(&layout.home, &name, &layout.binary, configured_port) {
                Ok(true) if configured_port == port => {
                    println!("{name} MCP configured on port {port}.")
                }
                Ok(true) => {
                    println!("{name} MCP uses a different port ({configured_port}).");
                    issues = true;
                }
                _ => {
                    println!(
                        "Check {name} settings. The managed MCP entry is missing, changed or unreadable."
                    );
                    issues = true;
                }
            }
        }
    } else if !cfg!(windows) {
        println!("No managed install. Run sq install to configure agents.");
    }
    let browser = browser::discover_chromium();
    ensure!(
        crate::service::healthy(port).await,
        "Cannot reach Executor Browse on port {port}. Run sq start, or use sq serve --port {port} in the foreground."
    );
    let token = token.context(
        "Executor Browse answers but no control token was found. Pass --data-dir, --token or SQ_TOKEN.",
    )?;
    let response = reqwest::Client::builder()
        .no_proxy()
        .build()?
        .get(format!("http://127.0.0.1:{port}/v1/status"))
        .bearer_auth(token)
        .timeout(Duration::from_secs(5))
        .send()
        .await?;
    ensure!(
        response.status().is_success(),
        "Executor Browse on port {port} rejected the control token ({}). Check --data-dir, --token or SQ_TOKEN.",
        response.status()
    );
    let status: serde_json::Value = response.json().await?;
    ensure!(status["ok"] == true, "Unexpected service on port {port}.");
    println!(
        "Service {} on port {port}.",
        status["version"]
            .as_str()
            .context("Missing service version")?
    );
    if status["version"] != env!("CARGO_PKG_VERSION") {
        println!("Different CLI and service versions. Run sq restart with the current binary.");
        issues = true;
    }
    if let Some(peers) = status["p2p"]["peers"].as_array() {
        for peer in peers.iter().filter(|peer| peer["revoked"] != true) {
            let state = if peer["connected"] == true {
                "connected"
            } else {
                "offline"
            };
            println!("{} is {state}.", peer["name"].as_str().unwrap_or("Peer"));
        }
    }
    if let Some(line) = dbsc_summary(&status) {
        println!("{line}");
    }
    for browser in status["browsers"].as_array().into_iter().flatten() {
        if let Some(error) = browser["dbsc"]["protectedSitesError"].as_str() {
            println!("Headless cookie sync is paused. {error}");
            issues = true;
        }
    }
    let running = status["browsers"]
        .as_array()
        .is_some_and(|list| list.iter().any(|b| b["running"] == true));
    match browser {
        _ if running => println!("Headless browser responding."),
        Ok(path) => println!(
            "Browser found at {}. It starts when you open a tab.",
            path.display()
        ),
        Err(error) => {
            println!("{error}");
            bail!("Browser unavailable. Check Chromium and the sq serve startup flags.");
        }
    }
    if !running {
        println!("Try sq open https://example.com/ on this machine to verify browser control.");
    }
    if issues {
        bail!("Resolve the issues above, then run sq doctor again.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doctor_reports_the_services_dbsc_support_and_local_sites() {
        let status = |tier: &str, sites: serde_json::Value| {
            serde_json::json!({
                "dbsc": { "platform": "linux", "supported": tier != "unsupported", "tier": tier },
                "browsers": [{ "dbsc": { "protectedSites": sites } }, { "running": false }],
            })
        };
        let none = dbsc_summary(&status("unsupported", serde_json::json!([]))).unwrap();
        assert!(none.contains("unsupported on linux"), "{none}");
        assert!(!none.contains("stays"), "{none}");
        let testing = dbsc_summary(&status(
            "software-testing",
            serde_json::json!([{ "siteKey": "vault.test" }]),
        ))
        .unwrap();
        assert!(testing.contains("SQUISHY_DBSC_SOFTWARE_KEYS"), "{testing}");
        assert!(
            testing.ends_with("vault.test stays on this device."),
            "{testing}"
        );
        let many = dbsc_summary(&status(
            "hardware",
            serde_json::json!([{ "siteKey": "a.test" }, { "siteKey": "b.test" }]),
        ))
        .unwrap();
        assert!(
            many.contains("hardware key") && many.contains("a.test, b.test stay"),
            "{many}"
        );
        let mac = serde_json::json!({ "dbsc": { "platform": "macos", "tier": "unsupported", "note": "Set SQUISHY_REAL_KEYCHAIN=1" } });
        assert!(
            dbsc_summary(&mac)
                .unwrap()
                .contains("SQUISHY_REAL_KEYCHAIN=1")
        );
        // Services from before DBSC support report nothing.
        assert_eq!(dbsc_summary(&serde_json::json!({ "browsers": [] })), None);
    }

    #[test]
    fn extension_origins_validate_and_dedupe_ids() {
        let store = format!("chrome-extension://{EXTENSION_ID}/");
        let unpacked = format!("chrome-extension://{UNPACKED_EXTENSION_ID}/");
        assert_eq!(
            extension_origins(&[]).unwrap(),
            vec![store.clone(), unpacked.clone()]
        );
        let extra = "abcdefghijklmnopabcdefghijklmnop".to_string();
        assert_eq!(
            extension_origins(&[
                extra.clone(),
                EXTENSION_ID.into(),
                UNPACKED_EXTENSION_ID.into(),
                " ".into(),
                extra.clone()
            ])
            .unwrap(),
            vec![store, unpacked, format!("chrome-extension://{extra}/")]
        );
        for bad in [
            "short",
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/",
            "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
        ] {
            assert!(extension_origins(&[bad.into()]).is_err(), "{bad}");
        }
    }

    #[test]
    fn manifests_register_default_and_present_browsers_only() {
        let home = tempfile::tempdir().unwrap();
        let root = browser_config_root(home.path());
        let present = BROWSERS.iter().find(|(_, _, always)| !*always).unwrap();
        fs::create_dir_all(root.join(present.1)).unwrap();
        let dirs = native_host_dirs(home.path());
        let names: Vec<_> = dirs.iter().map(|(name, _)| *name).collect();
        assert_eq!(names, ["Chrome", "Executor Browser", present.0]);
        assert!(
            dirs.iter()
                .all(|(_, dir)| dir.ends_with("NativeMessagingHosts"))
        );
    }

    #[test]
    fn wrapper_quotes_paths_and_manifest_ownership_is_checked() {
        assert_eq!(
            shell_quote(Path::new("/tmp/it's here")).unwrap(),
            r"'/tmp/it'\''s here'"
        );
        let dir = tempfile::tempdir().unwrap();
        let wrapper = dir.path().join("native-host");
        let path = dir.path().join("host.json");
        let manifest = native_manifest(&wrapper, &extension_origins(&[]).unwrap());
        fs::write(&path, manifest.to_string()).unwrap();
        assert!(owns_manifest(&path, &wrapper));
        assert!(!owns_manifest(&path, &dir.path().join("other")));
        fs::write(&path, "{}").unwrap();
        assert!(!owns_manifest(&path, &wrapper));
    }
}
