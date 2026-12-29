#!/usr/bin/env python3
# Copyright 2026 The Malleable Authors
# Use of this source code is governed by the MIT license in the LICENSE file.
"""Stage the pinned, unmodified uBlock Origin package beside the browser.

Set UBLOCK_CRX to use a copy that is already downloaded. It is checked the same
way. The browser checks the package's signature again when it installs it.
"""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import struct
import urllib.request
from zipfile import ZipFile

PIN = Path(__file__).resolve().parents[1] / "ublock.json"
LIMIT = 64 << 20


def varint(data, at):
    value = shift = 0
    while True:
        byte = data[at]
        at += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, at
        shift += 7


def fields(data):
    at = 0
    while at < len(data):
        tag, at = varint(data, at)
        if tag & 7 != 2:
            raise ValueError("Unexpected field in the package header")
        size, at = varint(data, at)
        yield tag >> 3, data[at : at + size]
        at += size


def signer_ids(package):
    """The extension ids of the keys that signed a CRX3 package."""
    if package[:4] != b"Cr24" or struct.unpack("<I", package[4:8])[0] != 3:
        raise ValueError("Expected a CRX3 package")
    size = struct.unpack("<I", package[8:12])[0]
    ids = set()
    for number, proof in fields(package[12 : 12 + size]):
        if number in (2, 3):  # RSA and ECDSA proofs
            key = dict(fields(proof))[1]
            digest = hashlib.sha256(key).hexdigest()[:32]
            ids.add("".join(chr(ord("a") + int(digit, 16)) for digit in digest))
    return ids, package[12 + size :]


def runtime_files(package, pin):
    """The files that ship, by name, from a verified package."""
    if hashlib.sha256(package).hexdigest() != pin["sha256"]:
        raise ValueError("The uBlock Origin package does not match its pinned SHA-256")
    ids, archive = signer_ids(package)
    if ids != {pin["id"]}:
        raise ValueError(f"Unexpected uBlock Origin signer: {sorted(ids)}")
    with ZipFile(io.BytesIO(archive)) as files:
        manifest = json.loads(files.read("manifest.json"))
        assets = json.loads(files.read("assets/assets.json"))
        licence = files.read("LICENSE.txt")
    if manifest["version"] != pin["version"]:
        raise ValueError(f"Expected uBlock Origin {pin['version']}, got {manifest['version']}")
    if b"GNU GENERAL PUBLIC LICENSE" not in licence:
        raise ValueError("Expected uBlock Origin's GPL license")
    lists = {name: entry for name, entry in assets.items() if entry["content"] == "filters"}
    if missing := [name for name in pin["lists"] if name not in lists]:
        raise ValueError(f"uBlock Origin has no filter list named {', '.join(missing)}")
    details = {
        "id": pin["id"],
        "version": pin["version"],
        "lists": pin["lists"],
        "regional": {
            name: entry["lang"]
            for name, entry in lists.items()
            if entry.get("lang") and entry.get("off")
        },
    }
    notice = (
        f"uBlock Origin {pin['version']}, by Raymond Hill and contributors.\n\n"
        "This is the official, unmodified package. It is a separate program under\n"
        "the GNU General Public License, version 3 (LICENSE.txt), and comes with no\n"
        "warranty. Its filter lists carry their own terms.\n\n"
        f"Source code: {pin['source']}\n"
        f"Package: {pin['url']}\n"
    )
    return {
        "ublock.crx": package,
        "ublock.json": (json.dumps(details, indent=2) + "\n").encode(),
        "LICENSE.txt": licence,
        "SOURCE.txt": notice.encode(),
    }


def fetch(pin):
    if local := os.environ.get("UBLOCK_CRX"):
        return Path(local).read_bytes()
    with urllib.request.urlopen(pin["url"], timeout=60) as response:
        return response.read(LIMIT)


def stage(resources, package=None):
    pin = json.loads(PIN.read_text(encoding="utf-8"))
    files = runtime_files(fetch(pin) if package is None else package, pin)
    target = resources / "ublock"
    target.mkdir(parents=True)  # Never mix two versions.
    for name, content in files.items():
        path = target / name
        path.write_bytes(content)
        path.chmod(0o644)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("resources", type=Path)
    options = parser.parse_args()
    try:
        stage(options.resources)
    except (OSError, ValueError, KeyError) as error:
        parser.error(f"Could not stage uBlock Origin. {error}")
