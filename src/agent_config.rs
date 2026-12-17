use anyhow::{Context, Result, bail, ensure};
use jsonc_parser::{ParseOptions, cst::CstRootNode, json};
use squishy::mcp::SERVER_NAME;
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use toml_edit::{Array, DocumentMut, Item, Table, value};

fn location(home: &Path, agent: &str) -> Result<PathBuf> {
    Ok(match agent {
        "codex" => home.join(".codex/config.toml"),
        "claude" => home.join(".claude.json"),
        "cursor" => home.join(".cursor/mcp.json"),
        "opencode" => {
            let dir = home.join(".config/opencode");
            let file = dir.join("opencode.json");
            let jsonc = dir.join("opencode.jsonc");
            if jsonc.exists() && !file.exists() {
                jsonc
            } else {
                file
            }
        }
        _ => bail!("Unsupported agent {agent}"),
    })
}

pub fn detect(home: &Path) -> Vec<String> {
    [
        ("codex", ".codex"),
        ("claude", ".claude"),
        ("cursor", ".cursor"),
        ("opencode", ".config/opencode"),
    ]
    .into_iter()
    .filter(|(name, dir)| {
        home.join(dir).is_dir() || (*name == "claude" && home.join(".claude.json").is_file())
    })
    .map(|(name, _)| name.to_owned())
    .collect()
}

pub fn configure(home: &Path, agent: &str, binary: &Path, port: u16) -> Result<bool> {
    apply(home, agent, binary, port, Action::Install)
}

pub fn remove(home: &Path, agent: &str, binary: &Path, port: u16) -> Result<bool> {
    apply(home, agent, binary, port, Action::Remove)
}

pub fn configured(home: &Path, agent: &str, binary: &Path, port: u16) -> Result<bool> {
    apply(home, agent, binary, port, Action::Inspect)
}

pub fn check(home: &Path, agent: &str, binary: &Path, port: u16) -> Result<()> {
    apply(home, agent, binary, port, Action::Preflight).map(|_| ())
}

#[derive(Copy, Clone, PartialEq)]
enum Action {
    Install,
    Remove,
    Inspect,
    Preflight,
}

const LEGACY_NAME: &str = "squishy";

// Keep the key that the agent already uses. A receipt records the agent and port,
// so if both names exist we cannot tell which registration we own.
fn server_name(contains: impl Fn(&str) -> bool) -> Option<&'static str> {
    match (contains(SERVER_NAME), contains(LEGACY_NAME)) {
        (true, true) => None,
        (false, true) => Some(LEGACY_NAME),
        _ => Some(SERVER_NAME),
    }
}

enum Entry {
    Missing,
    Matching,
    Conflict,
    Write(String),
}

fn apply(home: &Path, agent: &str, binary: &Path, port: u16, action: Action) -> Result<bool> {
    let file = location(home, agent)?;
    let path = if file.is_symlink() {
        file.canonicalize()
            .with_context(|| format!("Cannot resolve {}", file.display()))?
    } else {
        file
    };
    let original = match fs::read_to_string(&path) {
        Ok(text) => Some(text),
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(e).with_context(|| format!("Cannot read {}", path.display())),
    };
    let command = binary
        .to_str()
        .context("Invalid Executor Browse executable path")?;
    let port = port.to_string();
    let args = ["--port", port.as_str(), "mcp"];
    let text = original.as_deref().unwrap_or("");
    let entry = if agent == "codex" {
        edit_toml(text, command, args, action)
    } else {
        edit_json(text, agent, command, args, action)
    }
    .with_context(|| format!("Invalid {agent} config at {}", path.display()))?;
    match (action, &entry) {
        (Action::Inspect, Entry::Matching) => return Ok(true),
        (Action::Install | Action::Preflight, Entry::Conflict) => bail!(
            "Conflicting MCP configuration at {}. Resolve the conflict before installing Executor Browse.",
            path.display()
        ),
        (Action::Preflight, Entry::Missing) | (_, Entry::Write(_)) => {}
        _ => return Ok(false),
    }
    let permissions = if original.is_some() {
        let permissions = fs::metadata(&path)?.permissions();
        ensure!(
            !permissions.readonly(),
            "Config is read-only at {}",
            path.display()
        );
        Some(permissions)
    } else {
        None
    };
    let Entry::Write(updated) = entry else {
        return Ok(false);
    };
    let parent = path.parent().context("Missing config directory")?;
    fs::create_dir_all(parent)?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(updated.as_bytes())?;
    if let (Some(before), Some(mode)) = (original, permissions) {
        tmp.as_file().set_permissions(mode)?;
        ensure!(
            fs::read_to_string(&path)? == before,
            "Config changed during setup at {}",
            path.display()
        );
        tmp.persist(&path)?;
    } else {
        tmp.persist_noclobber(&path)?;
    }
    Ok(true)
}

fn edit_toml(text: &str, command: &str, args: [&str; 3], action: Action) -> Result<Entry> {
    let mut doc = text
        .parse::<DocumentMut>()
        .map_err(|_| anyhow::anyhow!("Malformed TOML"))?;
    let servers = doc
        .entry("mcp_servers")
        .or_insert(Item::Table(Table::new()))
        .as_table_like_mut()
        .context("Expected an mcp_servers table")?;
    let Some(name) = server_name(|key| servers.contains_key(key)) else {
        return Ok(Entry::Conflict);
    };
    let existing = servers.get(name).map(|item| {
        item.as_table_like().is_some_and(|table| {
            table.len() == 2
                && table.get("command").and_then(Item::as_str) == Some(command)
                && table
                    .get("args")
                    .and_then(Item::as_array)
                    .is_some_and(|array| array.iter().map(|v| v.as_str()).eq(args.map(Some)))
        })
    });
    match (action, existing) {
        (Action::Install, None) => {
            let mut table = Table::new();
            table.insert("command", value(command));
            table.insert("args", value(Array::from_iter(args)));
            servers.insert(name, Item::Table(table));
        }
        (Action::Remove, Some(true)) => {
            servers.remove(name);
        }
        (_, Some(true)) => return Ok(Entry::Matching),
        (_, Some(false)) => return Ok(Entry::Conflict),
        (_, None) => return Ok(Entry::Missing),
    }
    Ok(Entry::Write(doc.to_string()))
}

fn edit_json(
    text: &str,
    agent: &str,
    command: &str,
    args: [&str; 3],
    action: Action,
) -> Result<Entry> {
    let options = ParseOptions {
        allow_comments: agent != "claude",
        allow_trailing_commas: agent != "claude",
        allow_loose_object_property_names: false,
        allow_missing_commas: false,
        allow_single_quoted_strings: false,
        allow_hexadecimal_numbers: false,
        allow_unary_plus_numbers: false,
        allow_bare_decimal_point_numbers: false,
        allow_non_finite_numbers: false,
        allow_extended_string_escapes: false,
    };
    let root = CstRootNode::parse(text, &options).map_err(|_| anyhow::anyhow!("Malformed JSON"))?;
    let mut servers = root
        .object_value_or_create()
        .context("Expected a JSON object")?;
    let path: &[&str] = if agent == "opencode" {
        &["mcp", "servers"]
    } else {
        &["mcpServers"]
    };
    for key in path.iter().copied().chain([SERVER_NAME, LEGACY_NAME]) {
        ensure!(
            servers
                .properties()
                .iter()
                .filter(|p| p.decoded_name().as_deref() == Some(key))
                .count()
                <= 1,
            "Duplicate {key} key"
        );
        if key != SERVER_NAME && key != LEGACY_NAME {
            servers = servers
                .object_value_or_create(key)
                .with_context(|| format!("Expected {key} to be an object"))?;
        }
    }
    let [flag, port, mcp] = args;
    let expected = match agent {
        "opencode" => json!({"type":"local","command":[command,flag,port,mcp]}),
        "claude" => json!({"type":"stdio","command":command,"args":[flag,port,mcp]}),
        _ => json!({"command":command,"args":[flag,port,mcp]}),
    };
    let Some(name) = server_name(|key| servers.get(key).is_some()) else {
        return Ok(Entry::Conflict);
    };
    if let Some(entry) = servers.get(name) {
        let expected_root = CstRootNode::parse("", &options)?;
        expected_root.set_value(expected);
        let same = servers.object_value(name).is_some_and(|server| {
            let field_count = if agent == "claude" { 3 } else { 2 };
            server.properties().len() == field_count
                && entry.to_serde_value() == expected_root.to_serde_value()
        });
        if !same {
            return Ok(Entry::Conflict);
        }
        if action != Action::Remove {
            return Ok(Entry::Matching);
        }
        entry.remove();
    } else if action == Action::Install {
        servers.append(name, expected);
    } else {
        return Ok(Entry::Missing);
    }
    Ok(Entry::Write(root.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const BIN: &str = "/a path/\"quoted\"/sq";
    const PORT: u16 = 8032;

    #[test]
    fn clean_install_detect_reinstall_and_remove() -> Result<()> {
        let dir = tempdir()?;
        let home = dir.path();
        let bin = Path::new(BIN);
        assert!(detect(home).is_empty());
        let agents = ["codex", "claude", "cursor", "opencode"];
        for agent in agents {
            let path = location(home, agent)?;
            check(home, agent, bin, PORT)?;
            assert!(!configured(home, agent, bin, PORT)?);
            assert!(!path.exists());
            assert!(configure(home, agent, bin, PORT)?);
            let installed = fs::read_to_string(&path)?;
            if agent != "codex" {
                let parsed: serde_json::Value = serde_json::from_str(&installed)?;
                if agent == "opencode" {
                    assert_eq!(
                        parsed["mcp"]["servers"]["executor-browse"],
                        serde_json::json!({"type":"local","command":[BIN,"--port","8032","mcp"]})
                    );
                } else {
                    let entry = &parsed["mcpServers"]["executor-browse"];
                    assert_eq!(entry["command"], BIN);
                    assert_eq!(entry["args"], serde_json::json!(["--port", "8032", "mcp"]));
                    assert_eq!(entry.get("type").is_some(), agent == "claude");
                }
            }
            assert!(configured(home, agent, bin, PORT)?);
            assert!(!configure(home, agent, bin, PORT)?);
            assert!(check(home, agent, bin, PORT + 1).is_err());
            assert!(configure(home, agent, bin, PORT + 1).is_err());
            assert!(!remove(home, agent, bin, PORT + 1)?);
            assert_eq!(fs::read_to_string(&path)?, installed);
            assert!(remove(home, agent, bin, PORT)?);
            assert!(!configured(home, agent, bin, PORT)?);
            assert!(!remove(home, agent, bin, PORT)?);
        }
        assert_eq!(detect(home), agents);
        Ok(())
    }

    #[test]
    fn legacy_servers_are_reused_and_removed_only_when_unchanged() -> Result<()> {
        let dir = tempdir()?;
        let home = dir.path();
        let bin = Path::new(BIN);
        for agent in ["codex", "claude", "cursor", "opencode"] {
            let path = location(home, agent)?;
            assert!(configure(home, agent, bin, PORT)?);
            let fresh = fs::read_to_string(&path)?;
            assert!(fresh.contains("executor-browse") && !fresh.contains("squishy"));
            let legacy = fresh.replace("executor-browse", "squishy");
            fs::write(&path, &legacy)?;
            check(home, agent, bin, PORT)?;
            assert!(configured(home, agent, bin, PORT)?);
            assert!(!configure(home, agent, bin, PORT)?);
            assert!(!remove(home, agent, bin, PORT + 1)?);
            assert_eq!(fs::read_to_string(&path)?, legacy);
            assert!(remove(home, agent, bin, PORT)?);
            assert!(!fs::read_to_string(&path)?.contains("squishy"));
        }
        Ok(())
    }

    #[test]
    fn preserves_user_settings_and_comments() -> Result<()> {
        for (agent, file, text) in [
            (
                "opencode",
                ".config/opencode/opencode.jsonc",
                "{\n  // keep\n  \"mcp\": {\"servers\": {\"other\": {},},},\n}",
            ),
            (
                "codex",
                ".codex/config.toml",
                "# keep\n[mcp_servers.other]\ncommand = 'tool'\n",
            ),
            (
                "codex",
                ".codex/config.toml",
                "# keep\nmcp_servers = { other = { command = 'tool' } }\n",
            ),
            (
                "claude",
                ".claude.json",
                r#"{"keep":true,"mcpServers":{"other":{"command":"cli"}}}"#,
            ),
        ] {
            let dir = tempdir()?;
            let home = dir.path();
            let path = home.join(file);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(&path, text)?;
            let bin = Path::new(BIN);
            assert!(configure(home, agent, bin, PORT)?);
            assert!(configured(home, agent, bin, PORT)?);
            assert!(remove(home, agent, bin, PORT)?);
            let after = fs::read_to_string(&path)?;
            assert!(
                after.contains("keep")
                    && after.contains("other")
                    && !after.contains("squishy")
                    && !after.contains("executor-browse"),
                "{after}"
            );
            assert!(!configured(home, agent, bin, PORT)?);
        }
        Ok(())
    }

    #[test]
    fn malformed_or_user_owned_entries_are_never_overwritten() -> Result<()> {
        for (agent, text) in [
            ("cursor", r#"{"mcpServers":null}"#),
            (
                "cursor",
                r#"{"mcpServers":{"executor-browse":{},"executor-browse":{}}}"#,
            ),
            (
                "cursor",
                r#"{"mcpServers":{"squishy":{},"executor-browse":{}}}"#,
            ),
            (
                "codex",
                "[mcp_servers.executor-browse]\ncommand = 'custom'\n",
            ),
            ("cursor", r#"{"mcpServers":{},"mcpServers":{}}"#),
            (
                "claude",
                r#"{"mcpServers":{"squishy":{"command":"/user/sq"}}}"#,
            ),
            ("opencode", r#"{"mcp": {"servers": []}}"#),
            (
                "codex",
                "[mcp_servers.squishy]\ncommand='sq'\nargs=['--port','8032','mcp']\nenabled=false\n",
            ),
            ("codex", "[bad-toml"),
        ] {
            let dir = tempdir()?;
            let path = location(dir.path(), agent)?;
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(&path, text)?;
            let bin = Path::new("sq");
            assert!(check(dir.path(), agent, bin, PORT).is_err());
            assert!(configure(dir.path(), agent, bin, PORT).is_err());
            assert!(!remove(dir.path(), agent, bin, PORT).unwrap_or(false));
            assert_eq!(fs::read_to_string(path)?, text);
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn preserves_symlink_and_mode() -> Result<()> {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempdir()?;
        let path = location(dir.path(), "claude")?;
        let target = dir.path().join("dotfile");
        fs::write(&target, "{}")?;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o640))?;
        symlink(&target, &path)?;
        assert!(configure(dir.path(), "claude", Path::new(BIN), PORT)?);
        assert!(path.is_symlink());
        assert_eq!(fs::metadata(&target)?.permissions().mode() & 0o777, 0o640);
        assert!(fs::read_to_string(&target)?.contains("executor-browse"));
        Ok(())
    }
}
