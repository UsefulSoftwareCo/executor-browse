use anyhow::{Context, Result, bail, ensure};
use std::{
    env::consts::{ARCH, OS},
    fs::{self, Permissions},
    io::ErrorKind,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::Command,
};
use tempfile::{NamedTempFile, TempPath};

const BASE: &str = "https://squishy.software/sq";
const METADATA_LIMIT: u64 = 64 * 1024;
const BINARY_LIMIT: u64 = 512 * 1024 * 1024;

pub fn download() -> Result<Option<TempPath>> {
    let os = match OS {
        "macos" => "darwin",
        "linux" => "linux",
        _ => bail!("Squishy updates require macOS or Linux"),
    };
    let arch = match ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        _ => bail!("Squishy updates require arm64 or x64"),
    };
    retrieve(env!("CARGO_PKG_VERSION"), &format!("sq-{os}-{arch}"), curl)
}

fn retrieve(
    current: &str,
    asset: &str,
    fetch: impl Fn(&str, &Path, u64) -> Result<()>,
) -> Result<Option<TempPath>> {
    let get = |name: &str, limit: u64| -> Result<NamedTempFile> {
        let file = NamedTempFile::new()?;
        fetch(&format!("{BASE}/{name}"), file.path(), limit)
            .with_context(|| format!("Could not download {name}"))?;
        let size = file.as_file().metadata()?.len();
        ensure!(
            size > 0 && size <= limit,
            "Invalid download size for {name}"
        );
        Ok(file)
    };
    let stable = fs::read_to_string(get("stable.txt", METADATA_LIMIT)?.path())?;
    let stable = stable.strip_suffix('\n').unwrap_or(&stable);
    if version(stable).context("Invalid stable.txt")? <= version(current)? {
        return Ok(None);
    }

    let sums = get(&format!("{stable}/SHA256SUMS"), METADATA_LIMIT)?;
    let manifest = fs::read_to_string(sums.path())?;
    let expected = checksum(&manifest, asset)?;
    let binary = get(&format!("{stable}/{asset}"), BINARY_LIMIT)?;
    verify(&binary, expected).with_context(|| format!("Could not verify {asset}"))?;
    binary
        .as_file()
        .set_permissions(Permissions::from_mode(0o700))?;
    Ok(Some(binary.into_temp_path()))
}

fn version(text: &str) -> Result<[u64; 3]> {
    let mut parts = text.split('.');
    let mut result = [0; 3];
    for value in &mut result {
        let part = parts.next().context("Expected a stable X.Y.Z version")?;
        ensure!(
            part.bytes().all(|b| b.is_ascii_digit()) && (part == "0" || !part.starts_with('0')),
            "Expected a stable X.Y.Z version"
        );
        *value = part.parse().context("Invalid version component")?;
    }
    ensure!(parts.next().is_none(), "Expected a stable X.Y.Z version");
    Ok(result)
}

fn checksum<'a>(manifest: &'a str, asset: &str) -> Result<&'a str> {
    let mut expected = None;
    for line in manifest.split_terminator('\n') {
        let (hash, name) = line.split_once("  ").context("Invalid SHA256SUMS entry")?;
        ensure!(
            hash.len() == 64
                && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                && !name.is_empty()
                && name.bytes().all(|b| b.is_ascii_graphic() && b != b'/'),
            "Invalid SHA256SUMS entry"
        );
        if name == asset {
            ensure!(expected.is_none(), "Duplicate SHA256SUMS entry for {asset}");
            expected = Some(hash);
        }
    }
    expected.with_context(|| format!("Missing SHA256SUMS entry for {asset}"))
}

fn curl(url: &str, path: &Path, limit: u64) -> Result<()> {
    let result = Command::new("curl")
        .args([
            "-qfsSL",
            "--globoff",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
        ])
        .args([
            "--connect-timeout",
            "10",
            "--max-time",
            "120",
            "--max-redirs",
            "5",
        ])
        .arg("--max-filesize")
        .arg(limit.to_string())
        .args(["--write-out", "%{http_code}", "--output"])
        .arg(path)
        .arg(url)
        .output()
        .context("Could not run curl")?;
    ensure!(
        result.status.success(),
        "curl failed ({}): {}",
        result.status,
        String::from_utf8_lossy(&result.stderr).trim()
    );
    ensure!(
        result.stdout == b"200",
        "Expected HTTP 200, got {}",
        String::from_utf8_lossy(&result.stdout)
    );
    Ok(())
}

fn verify(binary: &NamedTempFile, expected: &str) -> Result<()> {
    for (tool, args) in [("sha256sum", &[][..]), ("shasum", &["-a", "256"][..])] {
        let result = Command::new(tool)
            .args(args)
            .stdin(binary.reopen()?)
            .output();
        let result = match result {
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            result => result.with_context(|| format!("Could not run {tool}"))?,
        };
        ensure!(result.status.success(), "{tool} failed ({})", result.status);
        let output = std::str::from_utf8(&result.stdout)?;
        ensure!(
            output.split_ascii_whitespace().next() == Some(expected),
            "SHA-256 mismatch"
        );
        return Ok(());
    }
    bail!("Install sha256sum or shasum to verify the download")
}

#[cfg(test)]
mod tests {
    use super::*;

    const ASSET: &str = "sq-linux-x64";
    const ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    #[test]
    fn current_or_older_stops_after_stable() {
        for stable in ["0.10.0\n", "0.9.99", "0.0.0\n"] {
            let result = retrieve("0.10.0", ASSET, |url, path, _| {
                assert_eq!(url, "https://squishy.software/sq/stable.txt");
                Ok(fs::write(path, stable)?)
            });
            assert!(result.unwrap().is_none());
        }
    }

    #[test]
    fn rejects_invalid_stable_before_building_urls() {
        for stable in [
            "",
            "1.2",
            "1..2",
            "1.2.3.4",
            "1.02.3",
            "+1.2.3",
            "v1.2.3",
            "1.2.3-rc.1",
            "1.2.3+build",
            "1.2.3\r\n",
            "1.2.3\n\n",
            "1.2.3\n4.5.6",
            "1.2.3\0",
            "1.2.3/../",
            "18446744073709551616.0.0",
        ] {
            let result = retrieve("0.1.0", ASSET, |url, path, _| {
                assert_eq!(url, "https://squishy.software/sq/stable.txt");
                Ok(fs::write(path, stable)?)
            });
            assert!(result.is_err(), "{stable:?}");
        }
    }

    #[test]
    fn requires_one_exact_entry_and_validates_every_line() {
        let valid = format!("{ABC}  {ASSET}");
        assert_eq!(checksum(&valid, ASSET).unwrap(), ABC);
        for manifest in [
            String::new(),
            format!("{valid}\n{valid}"),
            format!("{valid}.bak"),
            format!("{valid}\nmalformed"),
            format!("{valid}\n\n"),
            format!("{valid}\0"),
            format!("{valid}\r\n"),
            format!("{ABC}  ./{ASSET}"),
            format!("{ABC} {ASSET}"),
            format!("{ABC}   {ASSET}"),
            format!("{}  {ASSET}", ABC.to_uppercase()),
            format!("{}  {ASSET}", &ABC[..63]),
            format!("{}  {ASSET}", "z".repeat(64)),
        ] {
            assert!(checksum(&manifest, ASSET).is_err(), "{manifest:?}");
        }
    }

    fn fixture(data: &[u8]) -> Result<Option<TempPath>> {
        retrieve("0.9.9", ASSET, |url, path, _| {
            assert_eq!(path.metadata()?.permissions().mode() & 0o111, 0);
            match url {
                "https://squishy.software/sq/stable.txt" => fs::write(path, "0.10.0\n")?,
                "https://squishy.software/sq/0.10.0/SHA256SUMS" => fs::write(
                    path,
                    format!("{}  sq-darwin-arm64\n{ABC}  {ASSET}\n", "0".repeat(64)),
                )?,
                "https://squishy.software/sq/0.10.0/sq-linux-x64" => fs::write(path, data)?,
                _ => panic!("Unexpected URL {url}"),
            }
            Ok(())
        })
    }

    #[test]
    fn verified_binary_is_private_executable_and_temporary() {
        let binary = fixture(b"abc").unwrap().unwrap();
        let path = binary.to_path_buf();
        assert_eq!(fs::read(&path).unwrap(), b"abc");
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o700);
        drop(binary);
        assert!(!path.exists());
    }

    #[test]
    fn refuses_tampered_or_empty_binary() {
        assert!(format!("{:#}", fixture(b"abcd").unwrap_err()).contains("SHA-256 mismatch"));
        assert!(fixture(b"").unwrap_err().to_string().contains("size"));
    }
}
