"""Sign native catalogs and verify the exact bytes of either generation."""

import argparse
from base64 import b64decode, b64encode
import hashlib
import json
import os
from pathlib import Path
import re


ALPHA = "releases.json"
NATIVE = "native-releases.json"
FEEDS = {ALPHA: "releases/updates.json", NATIVE: "native-updates.json"}
DOMAINS = {ALPHA: b"squishy-browser-releases-v1\n", NATIVE: b"squishy-browser-native-releases-v1\n"}
TARGETS = {
    "Malleable.dmg": ("darwin-arm64", "macOS · Apple silicon", "Squishy-Browser.dmg"),
    "malleable-browser-linux.tar.gz": ("linux-x64", "Linux · x86-64", "squishy-browser-linux.tar.gz"),
    "squishy-hub-linux-x64.tar.gz": ("hub-linux-x64", "Squishy Hub · Linux x86-64", "squishy-hub-linux-x64.tar.gz"),
    "Squishy-Browser-Setup.exe": ("windows-x64", "Windows 11 · x64 · Beta (unsigned)", "Squishy-Browser-Setup.exe"),
    "source.tar.gz": ("source", "Source code", "source.tar.gz"),
}


def version_key(version):
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError(f"Expected a MAJOR.MINOR.PATCH version: {version}")
    return tuple(map(int, version.split(".")))


def catalog_for(version):
    return NATIVE if version_key(version) >= (0, 2, 0) else ALPHA


def check_downloads(name, payload, origin=None):
    manifest = json.loads(payload)
    if manifest["name"] != "Squishy Browser":
        raise ValueError("Unexpected browser catalog")
    downloads = {target: download for target, _, download in TARGETS.values()}
    seen = set()
    paths = []
    for release in manifest["releases"]:
        version = release["version"]
        if catalog_for(version) != name or version in seen:
            raise ValueError(f"Unexpected or duplicate version {version} in {name}")
        seen.add(version)
        targets = set()
        for item in release["artifacts"]:
            target = item["target"]
            if target not in downloads or target in targets or (name == NATIVE and target == "hub-linux-x64"):
                raise ValueError(f"Invalid target {target} for {version}")
            if name == ALPHA and target == "windows-x64":
                raise ValueError("Windows Setup requires the native catalog")
            targets.add(target)
            rel = f"releases/{version}/{downloads[target]}"
            if (item["url"] != rel or type(item["bytes"]) is not int or item["bytes"] <= 0
                    or not re.fullmatch("[0-9a-f]{64}", item["sha256"])):
                raise ValueError(f"Invalid download for {rel}")
            paths.append(rel)
            if origin is not None:
                path = origin / rel
                if path.resolve() != path or not path.is_file():
                    raise ValueError(f"Invalid download path {rel}")
                with path.open("rb") as stream:
                    if (path.stat().st_size != item["bytes"] or
                            hashlib.file_digest(stream, "sha256").hexdigest() != item["sha256"]):
                        raise ValueError(f"Download differs from catalog: {rel}")
        if not targets or ("hub-linux-x64" in targets and "linux-x64" not in targets):
            raise ValueError(f"Missing browser artifacts for {version}")
    return paths


def public_key():
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    public = Path(__file__).with_name("public.key").read_text().strip()
    return Ed25519PublicKey.from_public_bytes(b64decode(public, validate=True))


def verify(manifest, feed, origin=None):
    payload = manifest.read_bytes()
    envelope = json.loads(feed.read_bytes())
    if b64decode(envelope["payload"], validate=True) != payload:
        raise ValueError("Catalog does not match the signed payload")
    public_key().verify(b64decode(envelope["signature"], validate=True), DOMAINS[manifest.name] + payload)
    return check_downloads(manifest.name, payload, origin)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["sign", "verify"])
    parser.add_argument("manifest", type=Path)
    parser.add_argument("feed", type=Path)
    parser.add_argument("--origin", type=Path)
    args = parser.parse_args()
    origin = args.origin.resolve() if args.origin else None
    if args.action == "verify":
        verify(args.manifest, args.feed, origin)
        return

    if args.manifest.name != NATIVE or args.feed.name != FEEDS[NATIVE] or not origin:
        parser.error("Sign only native-releases.json to native-updates.json with --origin")
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    payload = args.manifest.read_bytes()
    check_downloads(NATIVE, payload, origin)
    message = DOMAINS[NATIVE] + payload
    secret = Ed25519PrivateKey.from_private_bytes(b64decode(os.environ["UPDATE_SEED"], validate=True))
    signature = secret.sign(message)
    public_key().verify(signature, message)
    encoded = json.dumps({
        "payload": b64encode(payload).decode(),
        "signature": b64encode(signature).decode(),
    }, separators=(",", ":")) + "\n"
    if len(encoded) > 4 * 1024 * 1024:
        raise ValueError("Signed catalog exceeds size limit")
    with args.feed.open("x", encoding="utf8") as output:
        output.write(encoded)


if __name__ == "__main__":
    main()
