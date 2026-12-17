#!/usr/bin/env python3
"""Sign the newest staged native macOS DMG and write browser/appcast.xml."""

import argparse
import base64
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True
from smoke_macos_sidecar import smoke
from updater.catalog import NATIVE, check_downloads, version_key


ACCOUNT = "dev.malleable.browser"
ORIGIN = "https://squishy.software/browser/"
SPARKLE = "{http://www.andymatuschak.org/xml-namespaces/sparkle}"
DEVELOPER_ID = (
    'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] '
    'and certificate leaf[field.1.2.840.113635.100.6.1.13] '
    'and certificate leaf[subject.OU] = "A7SQ9BT93Y"'
)


def latest_mac(browser):
    payload = (browser / NATIVE).read_bytes()
    check_downloads(NATIVE, payload, browser)
    releases = json.loads(payload)["releases"]
    for release in sorted(releases, key=lambda r: version_key(r["version"]), reverse=True):
        for artifact in release["artifacts"]:
            if artifact["target"] == "darwin-arm64":
                return release["version"], artifact
    raise ValueError("No native macOS release in the staged site")


def verify_metadata(feed, version, artifact):
    channel = ET.parse(feed).find("channel")
    if channel is None or channel.findtext(SPARKLE + "bundleIdentifier") != ACCOUNT:
        raise ValueError("Wrong appcast bundle identifier")
    item, = channel.findall("item")
    if item.findtext(SPARKLE + "version") != version:
        raise ValueError("Signed app version differs from its release directory")
    enclosure, = item.findall("enclosure")
    if (enclosure.get("url") != ORIGIN + artifact["url"]
            or enclosure.get("length") != str(artifact["bytes"])):
        raise ValueError("Wrong appcast download URL or size")
    signature = enclosure.get(SPARKLE + "edSignature")
    if not signature:
        raise ValueError("Missing DMG signature. Check the Sparkle key against SUPublicEDKey.")
    return signature


def verify_app(dmg, mount):
    subprocess.run([
        "hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg,
    ], check=True)
    try:
        app = mount / "Executor Browse.app"
        if not app.is_dir() or app.resolve() != app:
            raise ValueError("Expected an Executor Browse app on the mounted image")
        subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
        requirement = DEVELOPER_ID + f' and identifier "{ACCOUNT}"'
        subprocess.run(["codesign", "--verify", "--strict", "-R=" + requirement, app], check=True)
        subprocess.run(["spctl", "--assess", "--type", "execute", app], check=True)
        smoke(app)
    finally:
        subprocess.run(["hdiutil", "detach", mount], check=True)


def read_seed(stream):
    if stream.isatty():
        raise ValueError("Use a private pipe for --ed-key-stdin")
    # 44 base64 bytes, optional CRLF, and one extra byte to detect oversized input.
    seed = stream.read(47).removesuffix(b"\n").removesuffix(b"\r")
    secret = base64.b64decode(seed, validate=True)
    if len(secret) != 32 or not any(secret) or base64.b64encode(secret) != seed:
        raise ValueError("Expected a base64-encoded 32-byte Sparkle seed")
    return seed


def sign_feed(tools, archives, feed, download, version, artifact, seed=None):
    credentials = ["--account", ACCOUNT] if seed is None else ["--ed-key-file", "-"]
    # Sparkle reads SUPublicEDKey and SURequireSignedFeed from the enclosed app.
    subprocess.run([
        tools / "generate_appcast", *credentials, "--maximum-deltas", "0",
        "--download-url-prefix", f"{ORIGIN}releases/{version}/", "-o", feed, archives,
    ], input=seed, check=True)
    verify = [tools / "sign_update", *credentials, "--verify"]
    subprocess.run([*verify, feed], input=seed, check=True)
    signature = verify_metadata(feed, version, artifact)
    subprocess.run([*verify, download, signature], input=seed, check=True)


def generate(browser, seed=None):
    version, artifact = latest_mac(browser)
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        archives = work / "archives"
        archives.mkdir()
        dmg = archives / "Squishy-Browser.dmg"
        shutil.copyfile(browser / artifact["url"], dmg)
        subprocess.run(["codesign", "--verify", "--strict", "-R=" + DEVELOPER_ID, dmg], check=True)
        subprocess.run(["xcrun", "stapler", "validate", dmg], check=True)
        verify_app(dmg, work.resolve() / "mount")
        sparkle = work / "sparkle"
        subprocess.run([Path(__file__).with_name("fetch-sparkle.sh"), sparkle], check=True)
        feed = work / "appcast.xml"
        sign_feed(sparkle / "bin", archives, feed, browser / artifact["url"], version, artifact, seed)
        destination = browser / "appcast.xml"
        with destination.open("xb") as output:
            output.write(feed.read_bytes())
        print(destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("browser", type=Path, help="freshly staged public/browser directory")
    parser.add_argument("--ed-key-stdin", action="store_true", help="read a base64 seed from a private pipe")
    args = parser.parse_args()
    try:
        seed = read_seed(sys.stdin.buffer) if args.ed_key_stdin else None
        generate(args.browser.resolve(), seed)
    except (OSError, ValueError, ET.ParseError, subprocess.CalledProcessError) as error:
        parser.error(str(error))
