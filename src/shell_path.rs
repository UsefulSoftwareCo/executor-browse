use anyhow::{Context, Result, ensure};
use std::{
    env,
    ffi::OsStr,
    fs,
    io::{ErrorKind, Write},
    path::Path,
};
use tempfile::NamedTempFile;

const PROFILE: [&str; 3] = [".bash_profile", ".bash_login", ".profile"];
const FISH: &str = ".config/fish/config.fish";
const MARKER: &str = "# Executor Browse PATH";
const LEGACY_MARKER: &str = "# squishy PATH";

pub fn install(home: &Path) -> Result<()> {
    let shell = env::var_os("SHELL").unwrap_or_default();
    let shell = Path::new(&shell).file_name().and_then(OsStr::to_str);
    let shell = match shell {
        Some("zsh") if env::var_os("ZDOTDIR").is_some_and(|dir| dir != home) => None,
        Some("fish")
            if env::var_os("XDG_CONFIG_HOME")
                .is_some_and(|dir| !dir.is_empty() && dir != home.join(".config")) =>
        {
            None
        }
        _ => shell,
    };
    install_for(home, shell, &env::var_os("PATH").unwrap_or_default())
}

fn install_for(home: &Path, shell: Option<&str>, path: &OsStr) -> Result<()> {
    let bin = home.join(".local/bin");
    if env::split_paths(path).any(|dir| dir == bin) {
        return Ok(());
    }
    let files = match shell {
        Some("bash") => {
            // Bash reads only the first existing login profile. Never shadow it.
            let login = PROFILE
                .into_iter()
                .find(|file| home.join(file).exists())
                .unwrap_or(".profile");
            vec![".bashrc", login]
        }
        Some("zsh") => vec![".zshrc"],
        Some("fish") => vec![FISH],
        _ => {
            println!("Add ~/.local/bin to PATH or use ~/.local/bin/sq directly.");
            return Ok(());
        }
    };
    for file in files {
        edit(home, file, true)?;
    }
    println!("Try sq in a new terminal or run ~/.local/bin/sq directly.");
    Ok(())
}

pub fn uninstall(home: &Path) -> Result<()> {
    // The user may have changed shells or login profiles since installation.
    for file in PROFILE.into_iter().chain([".bashrc", ".zshrc", FISH]) {
        edit(home, file, false)?;
    }
    Ok(())
}

fn edit(home: &Path, file: &str, install: bool) -> Result<()> {
    let path = home.join(file);
    if path
        .ancestors()
        .take_while(|p| *p != home)
        .any(Path::is_symlink)
    {
        if install {
            println!(
                "Leaving linked {} untouched. Add ~/.local/bin to PATH manually.",
                path.display()
            );
        }
        return Ok(());
    }
    let command = if file == FISH {
        r#"contains -- "$HOME/.local/bin" $PATH; or set -gx PATH "$HOME/.local/bin" $PATH"#
    } else {
        r#"case ":${PATH-}:" in *:"$HOME/.local/bin":*) ;; *) export PATH="$HOME/.local/bin${PATH:+:$PATH}" ;; esac"#
    };
    update(&path, command, install).with_context(|| format!("Cannot update {}", path.display()))
}

fn update(path: &Path, command: &str, install: bool) -> Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Some(meta),
        Ok(_) => {
            if install {
                println!(
                    "{} is not a regular file. Add ~/.local/bin to PATH manually.",
                    path.display()
                );
            }
            return Ok(());
        }
        Err(err) if err.kind() == ErrorKind::NotFound && !install => return Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let original = match metadata.as_ref().map(|_| fs::read_to_string(path)) {
        Some(Ok(text)) => text,
        Some(Err(err)) if err.kind() == ErrorKind::InvalidData => {
            println!(
                "Leaving non-UTF-8 {} untouched. Check PATH manually.",
                path.display()
            );
            return Ok(());
        }
        Some(Err(err)) => return Err(err.into()),
        None => String::new(),
    };
    let marker = if original.contains(LEGACY_MARKER) {
        LEGACY_MARKER
    } else {
        MARKER
    };
    let line = format!("{command} {marker}");
    // Record what we added so an empty file and a missing final newline round-trip.
    let created = format!("{line} (new file)");
    let separated = format!("{line} (added newline)");
    let updated = if install {
        if original
            .lines()
            .any(|s| s == line || s == created || s == separated)
        {
            return Ok(());
        }
        if original.contains(marker) {
            println!(
                "Leaving the edited Executor Browse entry in {} untouched. Check PATH manually.",
                path.display()
            );
            return Ok(());
        }
        if metadata.is_none() {
            format!("{created}\n")
        } else if !original.is_empty() && !original.ends_with('\n') {
            format!("{original}\n{separated}\n")
        } else {
            format!("{original}{line}\n")
        }
    } else {
        let mut kept = String::new();
        let mut lines = original.split_inclusive('\n').peekable();
        while let Some(raw) = lines.next() {
            let text = raw.strip_suffix('\n').unwrap_or(raw);
            if text == separated {
                if lines.peek().is_none() && kept.ends_with('\n') {
                    kept.pop();
                }
            } else if text != line && text != created {
                kept.push_str(raw);
            }
        }
        if kept == original {
            return Ok(());
        }
        kept
    };

    let parent = path.parent().context("Missing config directory")?;
    fs::create_dir_all(parent)?;
    let mut temp = NamedTempFile::new_in(parent)?;
    temp.write_all(updated.as_bytes())?;
    if let Some(meta) = metadata {
        ensure!(!meta.permissions().readonly(), "Config is read-only");
        temp.as_file().set_permissions(meta.permissions())?;
        ensure!(
            fs::read_to_string(path)? == original,
            "Config changed during setup"
        );
        if original == format!("{created}\n") && !install {
            fs::remove_file(path)?;
        } else {
            temp.persist(path)?;
        }
    } else {
        temp.persist_noclobber(path)?;
    }
    if install {
        println!("Added ~/.local/bin to PATH in {}.", path.display());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn skips_unknown_shells_and_existing_path_entries() -> Result<()> {
        let home = tempdir()?;
        let dir = home.path();
        let path = env::join_paths([Path::new("/bin"), &dir.join(".local/bin/")])?;
        install_for(dir, Some("bash"), &path)?;
        install_for(dir, Some("sh"), OsStr::new("/bin"))?;
        install_for(dir, None, OsStr::new(""))?;
        uninstall(dir)?;
        assert_eq!(fs::read_dir(dir)?.count(), 0);
        Ok(())
    }

    #[test]
    fn repeat_install_and_uninstall_across_shells() -> Result<()> {
        let home = tempdir()?;
        let dir = home.path();
        let path = dir.join(".local/binary");
        for (shell, file) in [("bash", ".bashrc"), ("zsh", ".zshrc"), ("fish", FISH)] {
            let config = dir.join(file);
            install_for(dir, Some(shell), path.as_os_str())?;
            let first = fs::read_to_string(&config)?;
            assert_eq!(first.matches(MARKER).count(), 1);
            assert!(first.contains("$HOME/.local/bin"));
            assert_eq!(first.starts_with("contains "), shell == "fish");
            install_for(dir, Some(shell), path.as_os_str())?;
            assert_eq!(fs::read_to_string(config)?, first);
        }
        assert!(dir.join(".profile").is_file());
        uninstall(dir)?;
        uninstall(dir)?;
        for file in [".bashrc", ".profile", ".zshrc", FISH] {
            assert!(!dir.join(file).exists());
        }
        Ok(())
    }

    #[test]
    fn legacy_path_lines_are_reused_and_removed() -> Result<()> {
        let home = tempdir()?;
        let dir = home.path();
        let path = OsStr::new("/bin");
        let rc = dir.join(".zshrc");
        fs::write(&rc, "# user")?;
        install_for(dir, Some("zsh"), path)?;
        let legacy = fs::read_to_string(&rc)?.replace(MARKER, LEGACY_MARKER);
        fs::write(&rc, &legacy)?;
        install_for(dir, Some("zsh"), path)?;
        assert_eq!(fs::read_to_string(&rc)?, legacy);
        uninstall(dir)?;
        assert_eq!(fs::read_to_string(rc)?, "# user");
        Ok(())
    }

    #[test]
    fn bash_respects_login_order_and_restores_exact_contents() -> Result<()> {
        let home = tempdir()?;
        let dir = home.path();
        let rc = dir.join(".bashrc");
        let login = dir.join(".bash_login");
        let profile = dir.join(".profile");
        let user = "# my PATH\r\nexport PATH=\"$HOME/.local/bin:$PATH\"";
        fs::write(&rc, user)?;
        fs::write(&login, "")?;
        fs::write(&profile, "untouched\n")?;
        install_for(dir, Some("bash"), OsStr::new("/bin"))?;
        assert!(!dir.join(".bash_profile").exists());
        assert_eq!(fs::read_to_string(profile)?, "untouched\n");
        assert!(fs::read_to_string(&login)?.contains(MARKER));
        assert!(fs::read_to_string(&rc)?.starts_with(&format!("{user}\n")));
        uninstall(dir)?;
        assert_eq!(fs::read_to_string(rc)?, user);
        assert_eq!(fs::read_to_string(login)?, "");
        Ok(())
    }

    #[test]
    fn preserves_edits_to_and_around_managed_lines() -> Result<()> {
        let home = tempdir()?;
        let dir = home.path();
        let rc = dir.join(".zshrc");
        let path = OsStr::new("/bin");
        fs::write(&rc, "# before\n")?;
        install_for(dir, Some("zsh"), path)?;
        let contents = format!("{}# after", fs::read_to_string(&rc)?);
        fs::write(&rc, &contents)?;
        uninstall(dir)?;
        assert_eq!(fs::read_to_string(&rc)?, "# before\n# after");
        let edited = contents.replace(".local/bin", "custom/bin");
        fs::write(&rc, &edited)?;
        install_for(dir, Some("zsh"), path)?;
        uninstall(dir)?;
        assert_eq!(fs::read_to_string(rc)?, edited);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn retains_permissions_and_content_added_after_install() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let home = tempdir()?;
        let dir = home.path();
        let rc = dir.join(".bashrc");
        fs::write(&rc, "# keep\n")?;
        fs::set_permissions(&rc, fs::Permissions::from_mode(0o640))?;
        install_for(dir, Some("bash"), OsStr::new("/bin"))?;
        assert_eq!(fs::metadata(&rc)?.permissions().mode() & 0o777, 0o640);
        let profile = dir.join(".profile");
        fs::OpenOptions::new()
            .append(true)
            .open(&profile)?
            .write_all(b"# added later\n")?;
        uninstall(dir)?;
        assert_eq!(fs::metadata(rc)?.permissions().mode() & 0o777, 0o640);
        assert_eq!(fs::read_to_string(profile)?, "# added later\n");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn never_replaces_links_or_writes_through_them() -> Result<()> {
        use std::os::unix::fs::symlink;
        let home = tempdir()?;
        let dir = home.path();
        let other = tempdir()?;
        let file = other.path().join("rc");
        fs::write(&file, "# keep")?;
        symlink(&file, dir.join(".zshrc"))?;
        symlink(other.path(), dir.join(".config"))?;
        for shell in ["zsh", "fish"] {
            install_for(dir, Some(shell), OsStr::new("/bin"))?;
        }
        uninstall(dir)?;
        assert!(dir.join(".zshrc").is_symlink());
        assert_eq!(fs::read_to_string(file)?, "# keep");
        assert!(!other.path().join("fish").exists());
        Ok(())
    }
}
