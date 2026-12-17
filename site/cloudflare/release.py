"""Stage a consistent Squishy release, verify it through Cloudflare and atomically promote it."""
import argparse
import base64
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

import boto3
from botocore.config import Config
from debian.deb822 import Packages, Release
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

HERE = Path(__file__).resolve().parent
SITE_ROOT = HERE.parent
RELEASE = SITE_ROOT.parent / "release/browser"
sys.dont_write_bytecode = True
sys.path.insert(0, str(SITE_ROOT))
sys.path.insert(0, str(RELEASE))
from site_templates import page
from sparkle_appcast import verify_metadata
from updater.catalog import ALPHA, FEEDS, NATIVE, verify, version_key

SITE = "squishy-public-release"
STATE = "squishy-knot-recovery"


def api(path):
    request = urllib.request.Request("https://api.cloudflare.com/client/v4/" + path,
        headers={"Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"]})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)["result"]


def account():
    zone, = api("zones?name=squishy.software")
    return zone["account"]["id"]


def storage(account_id):
    token = os.environ["CLOUDFLARE_API_TOKEN"].encode()
    token_id = api(f"accounts/{account_id}/tokens/verify")["id"]
    return boto3.client("s3", endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        region_name="auto", aws_access_key_id=token_id, aws_secret_access_key=hashlib.sha256(token).hexdigest(),
        config=Config(request_checksum_calculation="when_required"))


def cipher(generation):
    key = HKDF(algorithm=hashes.SHA256(), length=32, salt=generation.encode(),
               info=b"squishy-knot-v1").derive(base64.b64decode(os.environ["KNOT_MASTER_KEY"]))
    return AESGCM(key)


def snapshot(state):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w", dereference=False) as archive:
        for path in sorted(state.rglob("*")):
            if path.is_symlink() or not (path.is_dir() or path.is_file()) or path.name.endswith(".lock"):
                raise ValueError(f"Unstable or invalid file {path}")
            archive.add(path, arcname=str(path.relative_to(state)), recursive=False)
    return gzip.compress(stream.getvalue(), mtime=0)


def metadata(state, identity):
    repo = state / "repos/web/br/owser.squishy.software"
    git = ["git", "-C", repo]
    head = subprocess.check_output([*git, "rev-parse", "refs/heads/main"]).decode().strip()
    commit = subprocess.check_output([*git, "show", "refs/atproto/commit:commit"])
    # CIDv1, DAG-CBOR, SHA-256.
    cid = base64.b32encode(bytes.fromhex("01711220") + hashlib.sha256(commit).digest())
    doc = json.loads((identity / "browser.json").read_bytes())
    return dict(head=head, cid="b" + cid.decode().lower().rstrip("="),
                key=doc["verificationMethod"][0]["publicKeyMultibase"])


def current(s3, key):
    try:
        response = s3.get_object(Bucket=SITE, Key=key)
        return json.loads(response["Body"].read()), response["ETag"]
    except s3.exceptions.NoSuchKey:
        return None, None


def put_pointer(s3, key, value, etag):
    condition = {"IfMatch": etag} if etag else {"IfNoneMatch": "*"}
    return s3.put_object(Bucket=SITE, Key=key, Body=json.dumps(value).encode(), **condition)


def upload_archive(s3, path, key):
    from botocore.exceptions import ClientError

    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
        try:
            old = s3.head_object(Bucket=SITE, Key=key)
        except ClientError as error:
            if error.response["ResponseMetadata"]["HTTPStatusCode"] != 404:
                raise
            stream.seek(0)
            s3.put_object(Bucket=SITE, Key=key, Body=stream, Metadata={"sha256": digest}, IfNoneMatch="*")
            return
        if old["Metadata"].get("sha256") != digest or old["ContentLength"] != path.stat().st_size:
            raise ValueError(f"Immutable archive changed: {key}")


def preserve_alpha(s3, active, browser):
    prefix = active["generation"] + "/site/browser/"
    previous = s3.get_object(Bucket=SITE, Key=prefix + ALPHA)["Body"].read()
    if previous != (browser / ALPHA).read_bytes():
        raise ValueError("Alpha releases.json must match the active generation")
    feed = FEEDS[ALPHA]
    envelope = s3.get_object(Bucket=SITE, Key=prefix + feed)["Body"].read()
    with (browser / feed).open("xb") as output:
        output.write(envelope)


def preserve_native(s3, active, browser):
    previous, _ = current(s3, active["generation"] + "/site/browser/" + NATIVE)
    if previous is None:
        # The original alpha-only generation predates native catalogs.
        return
    candidate = json.loads((browser / NATIVE).read_bytes())
    versions = {entry["version"]: entry for entry in candidate["releases"]}
    for release in previous["releases"]:
        if versions.get(release["version"]) != release:
            raise ValueError("Existing native releases must remain unchanged")


def check_sparkle(browser, version, artifact):
    # Sparkle 2.11 common_cli/Signing.swift signs exactly the bytes preceding
    # the trailing signature comment. Preserve all XML whitespace.
    feed = browser / "appcast.xml"
    payload, _, block = feed.read_bytes().rpartition(b"<!-- sparkle-signatures:\n")
    match = re.fullmatch(rb"edSignature: ([A-Za-z0-9+/]+=*)\nlength: ([0-9]+)\n-->\n", block)
    if not payload or not match or match[2] != str(len(payload)).encode():
        raise ValueError("Missing or invalid Sparkle feed signature block")
    encoded = os.environ.get("SPARKLE_PUBLIC_ED_KEY")
    if not encoded:
        raise ValueError("Set SPARKLE_PUBLIC_ED_KEY to the trusted Sparkle public key")
    key = Ed25519PublicKey.from_public_bytes(base64.b64decode(encoded, validate=True))
    try:
        key.verify(base64.b64decode(match[1], validate=True), payload)
    except InvalidSignature as error:
        raise ValueError("Invalid Sparkle feed signature") from error
    signature = verify_metadata(feed, version, artifact)
    try:
        key.verify(base64.b64decode(signature, validate=True), (browser / artifact["url"]).read_bytes())
    except InvalidSignature as error:
        raise ValueError("Invalid Sparkle DMG signature") from error


def check_apt(browser, packages):
    fingerprint = os.environ.get("SQUISHY_APT_FINGERPRINT", "").upper()
    if not re.fullmatch("[0-9A-F]{40}", fingerprint):
        raise ValueError("Set SQUISHY_APT_FINGERPRINT to the trusted primary fingerprint")
    apt = browser / "apt"
    dist = apt / "dists/stable"
    for name in ("executor-browse.sources", "squishy-browser.sources"):
        if (apt / name).read_bytes() != (RELEASE / name).read_bytes():
            raise ValueError("Unexpected APT source definition")
    with tempfile.TemporaryDirectory() as home:
        listing = subprocess.check_output(
            ["gpg", "--no-options", "--batch", "--with-colons", "--show-keys", apt / "squishy-browser.gpg"],
            env={"PATH": os.environ["PATH"], "GNUPGHOME": home})
    primary = []
    for line in listing.decode().splitlines():
        fields = line.split(":")
        if fields[0] in ("sec", "ssb"):
            raise ValueError("Private APT key material")
        if fields[0] == "pub":
            primary.append(None)
        if fields[0] == "fpr" and primary and primary[-1] is None:
            primary[-1] = fields[9]
    if primary != [fingerprint]:
        raise ValueError("APT signature requires exactly one trusted primary key")
    if (apt / "executor-browse.gpg").read_bytes() != (apt / "squishy-browser.gpg").read_bytes():
        raise ValueError("APT signing keys differ")
    release = (dist / "Release").read_bytes()
    verify = ["gpgv", "--keyring", apt / "squishy-browser.gpg", "--status-fd", "2"]
    for args in [["--output", "-", dist / "InRelease"], [dist / "Release.gpg", dist / "Release"]]:
        result = subprocess.run([*verify, *args], env={"PATH": os.environ["PATH"]}, capture_output=True, check=True)
        keys = [line.split()[-1] for line in result.stderr.splitlines() if line.startswith(b"[GNUPG:] VALIDSIG ")]
        if keys != [fingerprint.encode()] or (args[0] == "--output" and result.stdout != release):
            raise ValueError("APT signature or signed Release differs from expected")

    def check(path, record):
        with path.open("rb") as stream:
            if (path.stat().st_size != int(record["size"]) or
                    hashlib.file_digest(stream, "sha256").hexdigest() != record["sha256"]):
                raise ValueError(f"File differs from signed APT metadata: {path}")

    hashes = {row["name"]: row for row in Release(release.splitlines())["SHA256"]}
    index = "main/binary-amd64/Packages"
    for file in [index, index + ".gz"]:
        check(dist / file, hashes[file])
    with (dist / index).open("rb") as stream:
        records = {"apt/" + row["Filename"]: row for row in Packages.iter_paragraphs(stream, use_apt_pkg=False)}
    if records.keys() != packages:
        raise ValueError("APT index and staged native packages differ")
    for name in packages:
        check(browser / name, records[name])


def update_channels(browser):
    releases = json.loads((browser / NATIVE).read_bytes())["releases"]
    mac = None
    linux = []
    for release in sorted(releases, key=lambda r: version_key(r["version"])):
        version = release["version"]
        for artifact in release["artifacts"]:
            if artifact["target"] == "darwin-arm64":
                mac = (version, artifact)
            if artifact["target"] == "linux-x64":
                linux.append(f"apt/pool/main/s/squishy-browser/squishy-browser_{version}_amd64.deb")

    metadata, packages = set(), set()
    if mac:
        metadata.add("appcast.xml")
    if linux:
        metadata.update({
            "apt/executor-browse.gpg", "apt/executor-browse.sources",
            "apt/squishy-browser.gpg", "apt/squishy-browser.sources",
            "apt/dists/stable/InRelease", "apt/dists/stable/Release", "apt/dists/stable/Release.gpg",
            "apt/dists/stable/main/binary-amd64/Packages", "apt/dists/stable/main/binary-amd64/Packages.gz",
        })
        packages = {path for path in linux if (browser / path).exists()}
        packages.add(linux[-1])
    for path in [browser / "appcast.xml", browser / "apt", *(browser / "apt").rglob("*")]:
        if path.is_symlink() or (path.is_file() and str(path.relative_to(browser)) not in metadata | packages):
            raise ValueError(f"Unexpected update file: {path}")
    for name in metadata | packages:
        path = browser / name
        if path.resolve() != path or not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Missing or invalid update file: {name}")
    if mac:
        check_sparkle(browser, *mac)
    if linux:
        check_apt(browser, packages)
    return metadata, packages


def stage_privacy(site):
    # The catalog publisher stages the built homepage, extension and browser directory.
    policy = page("privacy.html").encode("utf-8")
    target = site / "privacy.html"
    if target.is_symlink() or (target.exists() and target.read_bytes() != policy):
        raise ValueError("Privacy policy differs from release source")
    if not target.exists():
        target.write_bytes(policy)


def stage(s3, base):
    from image.restore import restore

    active, etag = current(s3, "active")
    if not active or (base / "parent").read_text() != active["generation"]:
        raise ValueError("The catalog moved since restore")
    _, preview_etag = current(s3, "preview")
    generation = secrets.token_hex(16)
    identity = base / "identity"
    site = base / "site"
    browser = site / "browser"
    stage_privacy(site)
    preserve_alpha(s3, active, browser)
    paths = []
    for manifest, feed in FEEDS.items():
        paths.extend(verify(browser / manifest, browser / feed, browser))
    preserve_native(s3, active, browser)
    channels, packages = update_channels(browser)
    paths.extend(packages)
    public_env = {"PATH": os.environ["PATH"]}
    records = subprocess.check_output(["node", SITE_ROOT / "tangled/src/records.ts", identity], env=public_env)
    state = base / "state"
    data = snapshot(state)
    if data != snapshot(state):
        raise ValueError("State changed during snapshot")
    with tempfile.TemporaryDirectory(dir="/dev/shm") as tmp:
        restored = Path(tmp) / "state"
        restore(io.BytesIO(data), restored)
        check = metadata(restored, identity)
        for head in (restored / "repos/web").glob("*/*/HEAD"):
            subprocess.run(["git", "-C", head.parent, "fsck", "--full"], check=True, env=public_env, stdout=sys.stderr)
        git = ["git", "-C", restored / "repos/web/br/owser.squishy.software"]
        for name in ("publisher.json", "publisher.car", "browser.json"):
            previous = s3.get_object(Bucket=SITE, Key=active["generation"] + "/identity/" + name)
            if previous["Body"].read() != (identity / name).read_bytes():
                raise ValueError(f"Identity changed: {name}")
        subprocess.run([*git, "merge-base", "--is-ancestor", active["head"], check["head"]], check=True)
        if active["key"] != check["key"]:
            raise ValueError("Knot key changed")
        for file in ["SKILL.md", *FEEDS]:
            if subprocess.check_output([*git, "show", "HEAD:" + file]) != (browser / file).read_bytes():
                raise ValueError("Catalog does not match staged website")

    nonce = os.urandom(12)
    sealed = nonce + cipher(generation).encrypt(nonce, data, None)
    s3.put_object(Bucket=STATE, Key=generation, Body=sealed, IfNoneMatch="*")
    s3.put_object(Bucket=STATE, Key=generation + "/check", Body=json.dumps(check).encode(), IfNoneMatch="*")
    for path in sorted(paths):
        upload_archive(s3, browser / path, "site/browser/" + path)
    browser_files = ["index.html", "squishy.png", "SKILL.md", *FEEDS, *FEEDS.values(), *sorted(channels)]
    for name in ["identity/publisher.car", "identity/publisher.json", "identity/browser.json",
                 "site/index.html", "site/privacy.html", "site/chrome/squishy-chrome-extension.zip",
                 "identity/records.json", *("site/browser/" + file for file in browser_files)]:
        body = records if name == "identity/records.json" else (base / name).read_bytes()
        s3.put_object(Bucket=SITE, Key=generation + "/" + name, Body=body, IfNoneMatch="*")
    put_pointer(s3, "preview", dict(generation=generation, previous=etag, **check), preview_etag)
    return generation


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["stage", "verify", "promote", "restore"])
    parser.add_argument("base", type=Path)
    parser.add_argument("generation", nargs="?")
    args = parser.parse_args()
    base = args.base.resolve()
    account_id = account()
    s3 = storage(account_id)
    if args.command == "stage":
        with (base / "publish.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            print(stage(s3, base))
        return
    if args.command == "restore":
        from image.restore import restore
        active, _ = current(s3, "active")
        generation = active["generation"]
        sealed = s3.get_object(Bucket=STATE, Key=generation)["Body"].read()
        data = cipher(generation).decrypt(sealed[:12], sealed[12:], None)
        restore(io.BytesIO(data), base / "state")
        (base / "identity").mkdir()
        for name in ("publisher.json", "browser.json", "publisher.car"):
            body = s3.get_object(Bucket=SITE, Key=generation + "/identity/" + name)["Body"].read()
            (base / "identity" / name).write_bytes(body)
        if any(active[k] != v for k, v in metadata(base / "state", base / "identity").items()):
            raise ValueError("Incorrect recovery state")
        (base / "parent").write_text(generation)
        print(generation)
        return
    candidate, tag = current(s3, "preview")
    if not candidate or candidate["generation"] != args.generation:
        raise ValueError("Specify the current staged generation")
    domain = api(f"accounts/{account_id}/workers/subdomain")["subdomain"]
    gateway = f"https://squishy-distribution.{domain}.workers.dev/{args.generation}"
    subprocess.run([sys.executable, HERE / "check.py", base, "--gateway", gateway],
                   env={"PATH": os.environ["PATH"]}, check=True)
    if args.command == "promote":
        put_pointer(s3, "active", candidate, candidate["previous"])
        s3.delete_object(Bucket=SITE, Key="preview", IfMatch=tag)
        print("Promoted", args.generation)


if __name__ == "__main__":
    main()
