use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

use anyhow::{Result, ensure};
use serde_json::{Value, json};
use tempfile::TempDir;
use toml_edit::DocumentMut;

const SQ: &str = env!("CARGO_BIN_EXE_sq");

struct Home(TempDir);

impl Home {
    fn new() -> Result<Self> {
        Ok(Self(tempfile::Builder::new().prefix("sq test ").tempdir()?))
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.path().join(name)
    }

    fn binary(&self) -> PathBuf {
        self.path(".local/bin/sq")
    }

    fn run(&self, program: &Path, args: &[&str]) -> Result<Output> {
        Ok(Command::new(program)
            .current_dir(self.0.path())
            .env_clear()
            .env("HOME", self.0.path())
            .env("XDG_CONFIG_HOME", self.path(".config"))
            .env("PATH", self.path(".local/bin"))
            .env("SQUISHY_P2P_LOOPBACK", "1")
            .env("TOKIO_WORKER_THREADS", "1")
            .args(args)
            .output()?)
    }

    fn success(&self, args: &[&str]) -> Result<()> {
        let out = self.run(Path::new(SQ), args)?;
        ensure!(out.status.success(), "{args:?} failed: {out:?}");
        Ok(())
    }
}

#[test]
fn repeatable_install_update_and_uninstall_preserve_user_config() -> Result<()> {
    let home = Home::new()?;
    let binary = home.binary();
    let claude = home.path(".claude.json");
    let codex = home.path(".codex/config.toml");
    fs::create_dir_all(home.path(".codex"))?;
    fs::write(&codex, "# Keep this comment\nmodel = \"fixture\"\n")?;
    let original = json!({"mcpServers":{"other":{"command":"other"}},"theme":"dark"});
    fs::write(&claude, original.to_string())?;
    let install = [
        "install",
        "--headless",
        "--no-start",
        "--port",
        "29114",
        "--agent",
        "claude",
        "--agent",
        "codex",
    ];
    home.success(&install)?;
    assert!(binary.is_file() && !binary.is_symlink());
    let installed = home.run(&binary, &["--version"])?;
    assert!(installed.status.success(), "{installed:?}");
    assert_eq!(
        installed.stdout,
        home.run(Path::new(SQ), &["--version"])?.stdout
    );

    let configured = fs::read_to_string(&claude)?;
    let mut settings: Value = serde_json::from_str(&configured)?;
    assert_eq!(
        settings["mcpServers"]["executor-browse"]["command"],
        json!(binary)
    );
    assert_eq!(
        settings["mcpServers"]["executor-browse"]["args"],
        json!(["--port", "29114", "mcp"])
    );
    assert_eq!(
        settings["mcpServers"]["other"],
        original["mcpServers"]["other"]
    );
    assert_eq!(settings["theme"], "dark");
    let text = fs::read_to_string(&codex)?;
    let config = text.parse::<DocumentMut>()?;
    assert!(text.contains("# Keep this comment"));
    assert_eq!(config["model"].as_str(), Some("fixture"));
    assert_eq!(
        config["mcp_servers"]["executor-browse"]["command"].as_str(),
        binary.to_str()
    );

    home.success(&install)?;
    home.success(&["update"])?;
    assert_eq!(fs::read_to_string(&claude)?, configured);
    assert_eq!(fs::read_to_string(&codex)?, text);

    settings["mcpServers"]["executor-browse"]["command"] = json!("my-custom-wrapper");
    fs::write(&claude, settings.to_string())?;
    home.success(&["uninstall"])?;
    assert!(!binary.exists());
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&claude)?)?,
        settings
    );
    let after = fs::read_to_string(&codex)?;
    assert!(after.contains("# Keep this comment"));
    assert_eq!(
        after.parse::<DocumentMut>()?["model"].as_str(),
        Some("fixture")
    );
    assert!(!after.contains("squishy") && !after.contains("executor-browse"));
    Ok(())
}

#[test]
fn existing_user_server_cannot_be_claimed() -> Result<()> {
    let home = Home::new()?;
    let claude = home.path(".claude.json");
    let original = r#"{"mcpServers":{"squishy":{"command":"my-sq"}}}"#;
    fs::write(&claude, original)?;
    let out = home.run(Path::new(SQ), &["install", "--agent", "claude"])?;
    assert!(!out.status.success(), "{out:?}");
    assert_eq!(fs::read_to_string(&claude)?, original);
    Ok(())
}

#[test]
fn unrelated_executable_is_never_overwritten() -> Result<()> {
    let home = Home::new()?;
    fs::create_dir_all(home.path(".local/bin"))?;
    fs::write(home.binary(), "unrelated executable")?;
    for args in [&["install", "--agent", "none"][..], &["update"]] {
        let out = home.run(Path::new(SQ), args)?;
        assert!(!out.status.success(), "{args:?}: {out:?}");
        assert_eq!(fs::read_to_string(home.binary())?, "unrelated executable");
    }
    Ok(())
}

#[test]
fn offline_diagnostics_explain_how_to_start_the_service() -> Result<()> {
    let home = Home::new()?;
    for command in ["status", "doctor"] {
        let out = home.run(Path::new(SQ), &["--port", "0", command])?;
        let message = String::from_utf8([out.stdout, out.stderr].concat())?;
        assert!(message.contains("sq serve"), "{command}: {message}");
    }
    Ok(())
}

#[test]
fn auto_detection_and_cli_only_are_distinct() -> Result<()> {
    let home = Home::new()?;
    fs::create_dir_all(home.path(".codex"))?;
    fs::create_dir_all(home.path(".cursor"))?;
    home.success(&["install", "--agent", "none", "--no-start"])?;
    assert!(!home.path(".codex/config.toml").exists());
    assert!(!home.path(".cursor/mcp.json").exists());
    let output = home.run(&home.binary(), &["install", "--no-start"])?;
    assert!(output.status.success(), "{output:?}");
    assert!(home.path(".codex/config.toml").exists());
    assert!(home.path(".cursor/mcp.json").exists());
    assert!(!home.path(".claude.json").exists());
    home.success(&["uninstall"])?;
    Ok(())
}

#[test]
fn preflight_checks_every_selected_client_before_writing() -> Result<()> {
    let home = Home::new()?;
    fs::create_dir_all(home.path(".cursor"))?;
    fs::write(home.path(".cursor/mcp.json"), "{bad json")?;
    let out = home.run(Path::new(SQ), &["install", "--agent", "codex,cursor"])?;
    assert!(!out.status.success());
    assert!(!home.path(".codex/config.toml").exists());
    assert!(!home.binary().exists());
    assert_eq!(
        fs::read_to_string(home.path(".cursor/mcp.json"))?,
        "{bad json"
    );
    Ok(())
}

#[test]
fn managed_install_survives_disconnect_restarts_for_mcp_and_stops() -> Result<()> {
    let home = Home::new()?;
    let address = std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?;
    let port = address.port().to_string();
    let args = ["--port", &port, "install", "--agent", "codex"];
    let file = home.path(".local/share/squishy/service.json");
    let result = (|| -> Result<()> {
        home.success(&args)?;
        let first = fs::read(&file)?;
        home.success(&args)?;
        ensure!(fs::read(&file)? == first, "reinstall restarted the service");
        let out = home.run(&home.binary(), &["--port", &port, "status"])?;
        ensure!(out.status.success(), "{out:?}");
        assert_eq!(serde_json::from_slice::<Value>(&out.stdout)?["ok"], true);
        // The installed binary is the full-sync build: sync commands work against
        // the managed service.
        for command in [
            &["cookies"][..],
            &["origins"],
            &["tabs", "--synced"],
            &["bookmarks"],
            &["history"],
            &["peers"],
            &["identities"],
            &["vaults"],
        ] {
            let out = home.run(&home.binary(), &[&["--port", &port][..], command].concat())?;
            ensure!(out.status.success(), "{command:?}: {out:?}");
            serde_json::from_slice::<Value>(&out.stdout)?;
        }
        // `--identity` scopes sync reads; `--vault` stays as a hidden alias.
        let out = home.run(
            &home.binary(),
            &[
                "--port",
                &port,
                "identities",
                "create",
                "Work",
                "--id",
                "work",
            ],
        )?;
        ensure!(out.status.success(), "{out:?}");
        for flag in ["--identity", "--vault"] {
            let out = home.run(&home.binary(), &["--port", &port, flag, "work", "cookies"])?;
            ensure!(out.status.success(), "{flag}: {out:?}");
            assert_eq!(
                serde_json::from_slice::<Value>(&out.stdout)?["vaultId"],
                "work",
                "{flag}"
            );
        }
        let raw = |request: &str| -> Result<String> {
            use std::io::{Read, Write};
            let mut stream = std::net::TcpStream::connect(address)?;
            stream.set_read_timeout(Some(std::time::Duration::from_secs(3)))?;
            stream.write_all(request.as_bytes())?;
            let mut response = String::new();
            stream.read_to_string(&mut response)?;
            Ok(response)
        };
        let body = |response: &str| -> Result<Value> {
            let (_, body) = response.split_once("\r\n\r\n").unwrap_or_default();
            Ok(serde_json::from_str(body)?)
        };
        // The managed service is the v1 daemon: only /v1/health is public and it reveals
        // nothing beyond the protocol shape.
        let health =
            raw("GET /v1/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
        assert!(health.starts_with("HTTP/1.1 200"), "{health}");
        assert_eq!(
            body(&health)?,
            json!({ "ok": true, "protocolVersion": 1, "authRequired": true })
        );
        let token = fs::read_to_string(home.path(".squishy/local.token"))?;
        let token = token.trim();
        for path in ["/v1/status", "/v1/peers", "/v1/vaults", "/v1/cookies"] {
            let anonymous = raw(&format!(
                "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            ))?;
            assert!(anonymous.starts_with("HTTP/1.1 401"), "{path}: {anonymous}");
            let response = raw(&format!(
                "GET {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
            ))?;
            assert!(response.starts_with("HTTP/1.1 200"), "{path}: {response}");
        }
        let status = raw(&format!(
            "GET /v1/status HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
        ))?;
        let status = body(&status)?;
        assert_eq!(status["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(status["p2p"]["peers"], json!([]));
        // Stopping the service needs the bearer token and its private per-run key.
        let response = raw(
            "POST /v1/service/stop HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        )?;
        assert!(response.starts_with("HTTP/1.1 401"), "{response}");
        let response = raw(&format!(
            "POST /v1/service/stop HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        ))?;
        assert!(response.starts_with("HTTP/1.1 403"), "{response}");
        home.success(&["stop"])?;
        assert!(!file.exists());
        let mcp = home.run(&home.binary(), &["--port", &port, "mcp"])?;
        ensure!(mcp.status.success() && mcp.stdout.is_empty(), "{mcp:?}");
        ensure!(
            file.is_file() && fs::read(&file)? != first,
            "MCP failed to start a new instance"
        );
        home.success(&["uninstall"])?;
        assert!(!file.exists() && !home.binary().exists());
        Ok(())
    })();
    let _ = home.run(Path::new(SQ), &["stop"]);
    result
}

/// Sends framed Native Messaging requests to `program` the way Chrome does and returns the
/// framed replies. Stdout must hold nothing but frames.
fn native_exchange(home: &Home, program: &Path, messages: &[Value]) -> Result<Vec<Value>> {
    use std::io::Write;
    let mut child = Command::new(program)
        .current_dir(home.0.path())
        .env_clear()
        .env("HOME", home.0.path())
        .env("XDG_CONFIG_HOME", home.path(".config"))
        .env("PATH", home.path(".local/bin"))
        .env("SQUISHY_P2P_LOOPBACK", "1")
        .env("TOKIO_WORKER_THREADS", "1")
        .arg("chrome-extension://bekggcoijjnnfdjhbeckhfoeokjnikbo/")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    for message in messages {
        let body = serde_json::to_vec(message)?;
        stdin.write_all(&(body.len() as u32).to_le_bytes())?;
        stdin.write_all(&body)?;
    }
    drop(stdin);
    let out = child.wait_with_output()?;
    ensure!(out.status.success(), "native host failed: {out:?}");
    let mut replies = Vec::new();
    let mut rest = out.stdout.as_slice();
    while !rest.is_empty() {
        ensure!(rest.len() >= 4, "truncated frame header: {rest:?}");
        let len = u32::from_le_bytes(rest[..4].try_into()?) as usize;
        ensure!(rest.len() >= 4 + len, "truncated frame body");
        replies.push(serde_json::from_slice(&rest[4..4 + len])?);
        rest = &rest[4 + len..];
    }
    Ok(replies)
}

#[test]
fn native_messaging_host_registers_starts_the_service_and_uninstalls() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new()?;
    let (root, always, optional, absent) = if cfg!(target_os = "macos") {
        (
            "Library/Application Support",
            ["Google/Chrome", "sh.executor.browser"],
            "Chromium",
            "BraveSoftware/Brave-Browser",
        )
    } else {
        (
            ".config",
            ["google-chrome", "executor-browser"],
            "chromium",
            "BraveSoftware/Brave-Browser",
        )
    };
    let manifest_in = |browser: &str| {
        home.path(root)
            .join(browser)
            .join("NativeMessagingHosts/software.squishy.sq.json")
    };
    fs::create_dir_all(home.path(root).join(optional))?;
    let port = std::net::TcpListener::bind("127.0.0.1:0")?
        .local_addr()?
        .port()
        .to_string();
    let extra = "abcdefghijklmnopabcdefghijklmnop";
    home.success(&[
        "--port",
        &port,
        "install",
        "--agent",
        "none",
        "--no-start",
        "--no-modify-path",
        "--extension-id",
        extra,
    ])?;
    let wrapper = home.path(".local/share/squishy/native-host");
    assert_eq!(fs::metadata(&wrapper)?.permissions().mode() & 0o777, 0o755);
    let script = fs::read_to_string(&wrapper)?;
    assert!(script.starts_with("#!/bin/sh\nexec '"), "{script}");
    assert!(script.ends_with(" native-host \"$@\"\n"), "{script}");
    let manifests: Vec<_> = always
        .iter()
        .chain([&optional])
        .map(|b| manifest_in(b))
        .collect();
    for path in &manifests {
        let manifest: Value = serde_json::from_slice(&fs::read(path)?)?;
        assert_eq!(
            manifest,
            json!({
                "name": "software.squishy.sq",
                "description": "Executor Browse local sync service",
                "path": wrapper,
                "type": "stdio",
                "allowed_origins": [
                    "chrome-extension://ofifpnmjlonfihnbijmopbgdffliidoj/",
                    "chrome-extension://fpgplhakaeodbmdpikmmnfakohejdmlj/",
                    format!("chrome-extension://{extra}/"),
                ],
            }),
            "{}",
            path.display()
        );
    }
    assert!(!home.path(root).join(absent).exists());
    let bad = home.run(
        Path::new(SQ),
        &["install", "--no-start", "--extension-id", "nope"],
    )?;
    assert!(!bad.status.success(), "{bad:?}");

    let result = (|| -> Result<()> {
        let replies = native_exchange(
            &home,
            &wrapper,
            &[
                json!({ "type": "status" }),
                json!({ "type": "getToken" }),
                json!({ "type": "status" }),
                json!({ "type": "connect" }),
                json!({ "type": "nope" }),
            ],
        )?;
        let version = env!("CARGO_PKG_VERSION");
        let port: u16 = port.parse()?;
        assert_eq!(replies.len(), 5, "{replies:?}");
        assert_eq!(
            replies[0],
            json!({ "ok": true, "version": version, "port": port, "running": false })
        );
        let token = fs::read_to_string(home.path(".squishy/local.token"))?;
        let token = token.trim();
        assert_eq!(replies[1]["ok"], true, "{}", replies[1]);
        assert_eq!(replies[1]["version"], version);
        assert_eq!(replies[1]["port"], port);
        assert_eq!(replies[1]["token"], token);
        let identities = replies[1]["identities"].as_array().unwrap();
        assert_eq!(identities.len(), 1, "{identities:?}");
        assert_eq!(identities[0]["id"], "personal");
        assert_eq!(identities[0]["isDefault"], true);
        assert!(identities[0]["name"].is_string());
        assert_eq!(
            replies[2],
            json!({ "ok": true, "version": version, "port": port, "running": true })
        );
        assert_eq!(replies[3], replies[1]);
        assert_eq!(
            replies[4],
            json!({ "ok": false, "error": "Unsupported native host message" })
        );
        assert!(home.path(".local/share/squishy/service.json").is_file());

        home.success(&["uninstall"])?;
        assert!(!home.path(".local/share/squishy/service.json").exists());
        assert!(!wrapper.exists() && !home.binary().exists());
        for path in &manifests {
            assert!(!path.exists(), "{}", path.display());
            assert!(!path.parent().unwrap().exists(), "{}", path.display());
        }
        assert!(home.path(root).join(optional).is_dir());
        Ok(())
    })();
    let _ = home.run(Path::new(SQ), &["stop"]);
    result
}

fn free_port() -> Result<String> {
    Ok(std::net::TcpListener::bind("127.0.0.1:0")?
        .local_addr()?
        .port()
        .to_string())
}

#[test]
fn install_join_rejects_bad_codes_before_installing() -> Result<()> {
    let home = Home::new()?;
    let port = free_port()?;
    let secret = "c2VjcmV0LXRoYXQtbXVzdC1ub3QtbGVhaw";
    for code in [
        String::new(),
        "sq-pair:".into(),
        "   ".into(),
        format!("pair:{secret}"),
        format!("sq-pair:{secret}"),
        format!("sq-pair:{secret}!!"),
    ] {
        let out = home.run(
            Path::new(SQ),
            &[
                "--port", &port, "install", "--agent", "none", "--join", &code,
            ],
        )?;
        let message = String::from_utf8([out.stdout, out.stderr].concat())?;
        assert!(!out.status.success(), "{code:?}: {message}");
        assert!(message.contains("sq pair"), "{code:?}: {message}");
        assert!(!message.contains(secret), "{code:?} leaked: {message}");
        assert!(!home.binary().exists(), "{code:?} installed anyway");
        assert!(!home.path(".local/share/squishy").exists(), "{code:?}");
    }
    // Pairing needs the background service, so `--no-start` cannot join.
    let out = home.run(
        Path::new(SQ),
        &[
            "install",
            "--no-start",
            "--join",
            &format!("sq-pair:{secret}"),
        ],
    )?;
    let message = String::from_utf8([out.stdout, out.stderr].concat())?;
    assert!(
        !out.status.success() && message.contains("--no-start"),
        "{message}"
    );
    assert!(!message.contains(secret), "{message}");
    assert!(!home.binary().exists());
    Ok(())
}

#[test]
fn install_join_pairs_with_a_real_peer_in_one_command() -> Result<()> {
    let (server, laptop) = (Home::new()?, Home::new()?);
    let (server_port, laptop_port) = (free_port()?, free_port()?);
    let install = |home: &Home, port: &str, extra: &[&str]| {
        let args = [
            &[
                "--port",
                port,
                "install",
                "--agent",
                "none",
                "--no-modify-path",
            ][..],
            extra,
        ]
        .concat();
        home.run(Path::new(SQ), &args)
    };
    let result = (|| -> Result<()> {
        let out = install(&server, &server_port, &["--headless"])?;
        ensure!(out.status.success(), "{out:?}");
        let out = server.run(&server.binary(), &["--port", &server_port, "pair"])?;
        ensure!(out.status.success(), "{out:?}");
        let code = String::from_utf8(out.stdout)?.trim().to_string();
        ensure!(code.starts_with("sq-pair:"), "{code}");

        let out = install(&laptop, &laptop_port, &["--join", &code])?;
        let stdout = String::from_utf8(out.stdout.clone())?;
        ensure!(out.status.success(), "{out:?}");
        assert!(laptop.binary().is_file());
        assert!(!stdout.contains(&code), "the pairing code is never printed");
        assert!(!stdout.contains("paste its private code"), "{stdout}");
        let paired = stdout
            .lines()
            .find(|line| line.starts_with("Paired with "))
            .unwrap_or_else(|| panic!("no paired summary: {stdout}"));
        assert!(paired.contains("Sharing identity personal."), "{paired}");
        assert!(stdout.contains("Connected to "), "{stdout}");
        // The pairing order matters: install, start the service, then join.
        let ready = stdout
            .find("Executor Browse is running on this computer")
            .unwrap();
        assert!(ready < stdout.find("Paired with ").unwrap(), "{stdout}");

        for (home, port) in [(&laptop, &laptop_port), (&server, &server_port)] {
            let mut connected = false;
            for _ in 0..80 {
                let out = home.run(&home.binary(), &["--port", port, "peers"])?;
                ensure!(out.status.success(), "{out:?}");
                let peers = serde_json::from_slice::<Value>(&out.stdout)?["peers"].clone();
                let live: Vec<_> = peers
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|p| p["revoked"] != true)
                    .collect();
                ensure!(live.len() == 1, "{peers}");
                if live[0]["connected"] == true {
                    connected = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            ensure!(connected, "peer never connected on {port}");
        }

        // The code works once: replaying it fails cleanly without printing it.
        let out = laptop.run(&laptop.binary(), &["--port", &laptop_port, "join", &code])?;
        let message = String::from_utf8([out.stdout, out.stderr].concat())?;
        ensure!(!out.status.success(), "{message}");
        assert!(!message.contains(&code[8..]), "{message}");
        laptop.success(&["uninstall"])?;
        server.success(&["uninstall"])?;
        Ok(())
    })();
    for home in [&laptop, &server] {
        let _ = home.run(Path::new(SQ), &["stop"]);
    }
    result
}
