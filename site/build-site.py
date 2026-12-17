"""Build the Executor Browse website, privacy policy and /browser/ release directory."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile
import zipfile


sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
UPDATER = ROOT / "release/browser/updater"
sys.path.insert(0, str(UPDATER.parent))
from site_templates import HOME, TEMPLATE, page, read_template
from updater.catalog import ALPHA, NATIVE, TARGETS, catalog_for, version_key


DOWNLOADS = json.loads((ROOT / "site/cloudflare/downloads.json").read_text())
if DOWNLOADS.keys() != TARGETS.keys() or len(set(DOWNLOADS.values())) != len(TARGETS):
    raise ValueError("Each catalog artifact must have a unique public download name")


# Public RSA-2048 SubjectPublicKeyInfo DER injected only into the unpacked
# website ZIP so Chrome always derives the same deterministic extension ID
# (`fpgplhakaeodbmdpikmmnfakohejdmlj`, allowed by `sq install`). Kept out of
# `extension/manifest.json` so Chrome Web Store uploads stay clean.
UNPACKED_MANIFEST_KEY = (
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAo4JSTLSK/OGfWSVDVA80GKPn4GiXvT"
    "r1pc2OcwIOXA4PeQ37dd4E86Hz8xNsvEAxU4o1nD0xVw1Q7IE3/wYo7Oz0HNlk11C2GwHwo4jN"
    "FNmVdAG4892w1p9+rKjsnrIWJDl9eQxTWhLyg3JGVpkRP4y+fJsdKE4G6syM61yTgZ/u1dBSXB"
    "3i04U1rU5TVj+PGTUARcIZ6K+5NLmijNR5R4202uLykcEDI3jVb74ZM43B5f/EVcD9KQXiVSAP"
    "h8HGfjmCMYq2L1JwM2KM86uXkZJIwJDmgD2CEAD5+re9mVSinDTam4/jnTUqs0MWKqEadEmciQ"
    "Dm2hHJXEtNuuL+jQIDAQAB"
)


def stage_extension(source, site):
    if source.is_symlink() or not (source / "manifest.json").is_file():
        raise ValueError(f"Expected a Chrome extension in {source}")
    target = site / "chrome/squishy-chrome-extension.zip"
    target.parent.mkdir()
    with zipfile.ZipFile(target, "x") as archive:
        for path in sorted(source.rglob("*"), key=lambda path: path.as_posix()):
            relative = path.relative_to(source)
            if any(part.startswith(".") or part.lower() in {"__macosx", "thumbs.db", "desktop.ini"}
                   for part in relative.parts):
                continue
            if path.is_symlink():
                raise ValueError(f"Unexpected extension symlink: {path}")
            if path.is_dir():
                continue
            if not path.is_file():
                raise ValueError(f"Expected a regular extension file: {path}")
            data = path.read_bytes()
            if relative.as_posix() == "manifest.json":
                manifest = json.loads(data.decode("utf-8"))
                manifest["key"] = UNPACKED_MANIFEST_KEY
                data = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
            # ZipInfo defaults to the ZIP epoch instead of the checkout's modification time.
            entry = zipfile.ZipInfo(relative.as_posix())
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)


def stage_release(directory, site):
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError(f"Expected a release directory: {directory}")
    native = catalog_for(directory.name) == NATIVE
    files = {path.name: path for path in directory.iterdir()}
    # linux-package.sh also produces a checksum for the local archive.
    files.pop("SHA256SUMS", None)
    if not files or files.keys() - DOWNLOADS.values():
        raise ValueError(f"Expected release artifacts from {list(DOWNLOADS.values())} in {directory}")
    # Staging uses public filenames. Keep the original signed paths in the catalog.
    files = {name: files[public] for name, public in DOWNLOADS.items() if public in files}
    if native and "squishy-hub-linux-x64.tar.gz" in files:
        raise ValueError("Native releases include hosting in the browser")
    if "squishy-hub-linux-x64.tar.gz" in files and "squishy-browser-linux.tar.gz" not in files:
        raise ValueError("Publish the hub alongside its matching Linux browser")
    artifacts = []
    rows = []
    for name, (target, label) in TARGETS.items():
        if name not in files:
            continue
        if target == "windows-x64" and not native:
            raise ValueError("Windows Setup requires the native catalog")
        src = files[name]
        if src.is_symlink() or not src.is_file() or not src.stat().st_size:
            raise ValueError(f"Expected a nonempty regular file: {src}")
        url = f"releases/{directory.name}/{name}"
        dest = site / url
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dest)
        size = dest.stat().st_size
        with dest.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        artifacts.append({"target": target, "url": url, "bytes": size, "sha256": digest})
        rows.append(
            f'<li><a href="{HOME}/releases/{directory.name}/{DOWNLOADS[name]}">{label}</a><span>{size / 1_000_000:.1f} MB</span>'
            f'<details><summary>SHA-256</summary><code>{digest}</code></details></li>'
        )
    version = directory.name
    kind = "Native" if native else "Alpha"
    section = (f'<section class="release" id="v{version}"><h2>{version} · {kind}</h2>'
               f'<ul>{"".join(rows)}</ul></section>')
    return {"version": version, "artifacts": artifacts}, section


def split_guide(name, marker):
    before, after = read_template(name).split(f"<!-- {marker} -->")
    return before.rstrip() + "\n", after.lstrip()


def install_guide(native, alpha):
    windows = "windows-x64" in native
    intro = read_template("SKILL.md")
    sections = [intro.replace("<!-- WINDOWS -->", read_template("windows.md").strip() if windows else "")]
    targets = native.keys() | alpha.keys()
    choices = []
    for channel, versions in [("Native", native), ("Alpha", alpha)]:
        for target, label in TARGETS.values():
            if target not in versions or target == "source":
                continue
            version = versions[target]
            command = f"`python3 fetch.py {version} {target}`"
            if target == "hub-linux-x64":
                command = f"`python3 fetch.py {version} linux-x64` and " + command
            choices.append(f"- **{channel} · {label}** — {command}")
    if not choices:
        return sections[0] + "\nNo installable browser build has been published. Report this and stop.\n"

    sections.append("\n".join(choices) + "\n")
    key = (UPDATER / "public.key").read_text(encoding="ascii").strip()
    names = {target: name for name, (target, _) in TARGETS.items() if target in targets and target != "source"}
    downloads = {target: DOWNLOADS[name] for target, name in names.items()}
    download = read_template("download.md")
    sections.append(download.replace("<!-- PUBLIC KEY -->", key)
                    .replace("<!-- FILES -->", json.dumps(names, indent=4))
                    .replace("<!-- DOWNLOAD NAMES -->", json.dumps(downloads, indent=4)))
    platforms = {"darwin-arm64": "mac", "linux-x64": "linux"}
    startup = None
    if native.keys() & platforms.keys():
        upgrade, startup = split_guide("native.md", "NATIVE STARTUP")
        sections.append(upgrade)
    for target, platform in platforms.items():
        if target not in targets:
            continue
        install, desktop = split_guide(f"{platform}.md", "ALPHA DESKTOP")
        sections.append(install)
        if target in alpha:
            sections.append(desktop)
        if target in native:
            sections.append(read_template(f"native-{platform}.md"))
    if startup is not None:
        sections.append(startup)
    if "hub-linux-x64" in alpha:
        sections.append(read_template("alpha-hub.md"))
    return "\n".join(sections)


def build(source, output):
    if output.exists() or output.is_symlink():
        raise ValueError(f"Choose a fresh output directory: {output}")
    versions = sorted(source.iterdir(), key=lambda path: version_key(path.name), reverse=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as staging:
        site = Path(staging) / "public" / "browser"
        site.mkdir(parents=True)
        (site / "releases").mkdir()
        catalogs = {ALPHA: [], NATIVE: []}
        sections = []
        for directory in versions:
            release, section = stage_release(directory, site)
            catalogs[catalog_for(directory.name)].append(release)
            sections.append(section)
        for name, releases in catalogs.items():
            # The signed catalog name is part of the updater protocol.
            manifest = {"name": "Squishy Browser", "releases": releases}
            (site / name).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

        def latest_for(name):
            versions = {}
            for release in catalogs[name]:
                for artifact in release["artifacts"]:
                    versions.setdefault(artifact["target"], release["version"])
            return versions

        native, alpha = latest_for(NATIVE), latest_for(ALPHA)
        targets = native.keys() | alpha.keys()
        (site / "SKILL.md").write_text(install_guide(native, alpha), encoding="utf-8")
        body = "\n".join(sections) or '<p class="empty">No builds have been published yet.</p>'
        available = []
        for target, label in [("darwin-arm64", "Mac · Apple silicon"), ("linux-x64", "Linux x86-64"),
                              ("windows-x64", "Windows 11 x64 beta"), ("hub-linux-x64", "Sync hub")]:
            if target in targets:
                available.append(label if target in native else label + " (alpha)")
        status = " + ".join(available) if available else "First browser build coming soon"
        if available and "darwin-arm64" not in targets:
            status += " · Mac coming soon"
        shutil.copyfile(TEMPLATE / "squishy.png", site / "squishy.png")
        stage_extension(ROOT / "extension", site.parent)
        (site.parent / "privacy.html").write_text(page("privacy.html"), encoding="utf-8")
        downloads = []
        platforms = {"darwin-arm64": "macOS", "linux-x64": "Linux", "windows-x64": "Windows"}
        for filename, (target, label) in TARGETS.items():
            if target not in platforms or target not in targets:
                continue
            version = native.get(target) or alpha[target]
            channel = "" if target in native else " (alpha)"
            description = label + channel
            caption, detail = {
                "darwin-arm64": ("Download for Mac", "Apple silicon · .dmg"),
                "linux-x64": ("Download for Linux", "x86-64 · .tar.gz"),
                "windows-x64": ("Download for Windows", "Windows 11 · x64 · Beta"),
            }[target]
            title = f' title="{description}"' if caption != description else ""
            notice = ' aria-describedby="windows-beta-note"' if target == "windows-x64" else ""
            link = (
                f'<a data-platform="{platforms[target]}" href="{HOME}/releases/{version}/{DOWNLOADS[filename]}"{title}{notice}>'
                f'<svg aria-hidden="true" viewBox="0 0 24 24"><use href="#download"/></svg>'
                f'<span>{caption}<small>{detail}{channel}</small></span></a>'
            )
            if target == "windows-x64":
                link = (f'<div class="windows-beta">{link}'
                        f'<small id="windows-beta-note"><strong>{detail}</strong>'
                        'This build is unsigned. Windows may display an unknown publisher warning.</small></div>')
            downloads.append(link)
        script = "".join(read_template(name) for name in ("copy.js", "sky.js", "clouds.js", "browser-demo.js"))
        home = (page("home.html")
                .replace("/* DEMO */", read_template("browser-demo.css"))
                .replace("<!-- DEMO -->", read_template("browser-demo.html"))
                .replace("/* DAYLIGHT */", read_template("daylight.css"))
                .replace("<!-- DAYLIGHT -->", "<script>" + read_template("daylight.js") + "</script>")
                .replace("<!-- SKY -->", "<script>" + script + "</script>")
                .replace("<!-- AVAILABILITY -->", status)
                .replace("<!-- RELEASES -->", body)
                .replace("<!-- APT -->", " and signed APT setup" if "linux-x64" in native else "")
                .replace("<!-- DOWNLOADS -->", "".join(downloads) or "First browser build coming soon"))
        for directory in (site.parent, site):
            (directory / "index.html").write_text(home, encoding="utf-8")
        # The origin may run as a separate unprivileged user.
        for entry in site.parent.rglob("*"):
            entry.chmod(0o755 if entry.is_dir() else 0o644)
        site.parent.chmod(0o755)
        site.parent.rename(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="folder containing version directories")
    parser.add_argument("output", type=Path, help="new static web root")
    args = parser.parse_args()
    try:
        build(args.source, args.output)
    except (OSError, ValueError) as error:
        parser.error(str(error))
