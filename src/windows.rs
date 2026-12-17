use super::{Cli, Cmd, install};
use anyhow::{Context, Result, bail, ensure};
use clap::{CommandFactory, FromArgMatches};
use std::{env, path::PathBuf};

pub fn bundled() -> bool {
    env::current_exe().is_ok_and(|exe| exe.with_file_name("chrome.exe").is_file())
}

fn profile() -> Result<PathBuf> {
    let path = match env::var_os("SQUISHY_PROFILE") {
        Some(value) => PathBuf::from(value),
        None => PathBuf::from(env::var_os("LOCALAPPDATA").context("Missing LOCALAPPDATA")?)
            .join("squishy-browser")
            .join("desktop")
            .join("profile"),
    };
    ensure!(path.is_absolute(), "Expected an absolute browser profile");
    Ok(path.join("squishy"))
}

fn allowed_origin(origin: &str) -> bool {
    [install::EXTENSION_ID, install::UNPACKED_EXTENSION_ID]
        .iter()
        .any(|id| origin == format!("chrome-extension://{id}/"))
}

pub fn parse() -> Result<Cli> {
    let mut args: Vec<_> = env::args_os().collect();
    // Windows launches the executable directly with an origin and optional HWND.
    if let Some(origin) = args.get(1).and_then(|v| v.to_str())
        && origin.starts_with("chrome-extension://")
    {
        ensure!(allowed_origin(origin), "Unregistered extension");
        args.insert(1, "native-host".into());
    }
    let mut command = Cli::command();
    for name in ["install", "uninstall", "update", "start", "stop", "restart"] {
        command = command.mut_subcommand(name, |cmd| cmd.hide(true));
    }
    let browser = bundled();
    if browser {
        command = command
            .mut_subcommand("serve", |cmd| cmd.hide(true))
            .mut_arg("port", |arg| arg.default_value("7520"))
            .mut_arg("data_dir", |arg| {
                arg.help("Executor Browse companion data directory")
            })
            .mut_arg("token", |arg| {
                arg.help("Bearer token (defaults to the browser companion token)")
            });
    }
    let matches = command.get_matches_from(args);
    let mut cli = Cli::from_arg_matches(&matches).unwrap_or_else(|e| e.exit());
    match cli.command {
        Cmd::Install { .. } | Cmd::Update { .. } | Cmd::Uninstall => {
            bail!(
                "Use Windows Setup to install or update Executor Browse, or Installed apps to remove it."
            )
        }
        Cmd::Start | Cmd::Stop | Cmd::Restart | Cmd::Background { .. } => {
            bail!("Open or quit Executor Browse to control its Windows companion.")
        }
        Cmd::Serve { sidecar: false, .. } if browser => {
            bail!(
                "Executor Browse manages the bundled server. Run chrome.exe --headless for unattended use."
            )
        }
        Cmd::Serve { .. } => {}
        _ if browser && cli.data_dir.is_none() => cli.data_dir = Some(profile()?),
        _ => {}
    }
    Ok(cli)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_host_only_accepts_registered_origins() {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../browser/chromium/software.squishy.sq.json"))
                .unwrap();
        assert_eq!(manifest["name"], crate::native_host::HOST_NAME);
        assert_eq!(manifest["path"], "sq.exe");
        let origins = manifest["allowed_origins"].as_array().unwrap();
        assert_eq!(origins.len(), 2);
        assert_ne!(origins[0], origins[1]);
        assert!(origins.iter().all(|o| allowed_origin(o.as_str().unwrap())));
        assert!(!allowed_origin(
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"
        ));
        assert!(!allowed_origin(&format!(
            "chrome-extension://{}/other",
            install::EXTENSION_ID
        )));
    }
}
