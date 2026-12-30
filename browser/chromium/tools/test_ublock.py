# Copyright 2026 The Malleable Authors
# Use of this source code is governed by the MIT license in the LICENSE file.

import hashlib
import io
import json
import struct
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

import ublock


def field(number, value):
    size = len(value)
    encoded = b""
    while True:
        encoded += bytes([size & 127 | (128 if size > 127 else 0)])
        size >>= 7
        if not size:
            return bytes([number << 3 | 2]) + encoded + value


def package(key=b"publisher key", version="1.2.3"):
    archive = io.BytesIO()
    with ZipFile(archive, "w") as files:
        files.writestr("manifest.json", json.dumps({"version": version}))
        files.writestr("LICENSE.txt", "GNU GENERAL PUBLIC LICENSE")
        files.writestr(
            "assets/assets.json",
            json.dumps(
                {
                    "assets.json": {"content": "internal"},
                    "easylist": {"content": "filters"},
                    "DEU-0": {"content": "filters", "off": True, "lang": "de lb"},
                    "extra": {"content": "filters", "off": True},
                }
            ),
        )
    header = field(2, field(1, key) + field(2, b"signature"))
    return b"Cr24" + struct.pack("<II", 3, len(header)) + header + archive.getvalue()


def pin(content, key=b"publisher key"):
    digest = hashlib.sha256(key).hexdigest()[:32]
    return {
        "version": "1.2.3",
        "id": "".join(chr(97 + int(digit, 16)) for digit in digest),
        "sha256": hashlib.sha256(content).hexdigest(),
        "url": "https://example.test/ublock.crx",
        "source": "https://example.test/source",
        "lists": ["easylist", "extra"],
    }


class UBlockPackageTest(unittest.TestCase):
    def test_ships_the_package_unchanged_with_its_license_and_source(self):
        content = package()
        files = ublock.runtime_files(content, pin(content))
        self.assertEqual(files["ublock.crx"], content)
        self.assertIn(b"GNU GENERAL PUBLIC LICENSE", files["LICENSE.txt"])
        self.assertIn(b"https://example.test/source", files["SOURCE.txt"])
        details = json.loads(files["ublock.json"])
        self.assertEqual(details["lists"], ["easylist", "extra"])
        self.assertEqual(details["regional"], {"DEU-0": "de lb"})

    def test_rejects_other_bytes_another_signer_or_version_and_unknown_lists(self):
        content = package()
        for value, expected in (
            (content + b" ", pin(content)),
            (package(key=b"someone else"), pin(package(key=b"someone else"))),
            (package(version="9.9.9"), pin(package(version="9.9.9"))),
            (content, pin(content) | {"lists": ["missing"]}),
        ):
            with self.assertRaises(ValueError):
                ublock.runtime_files(value, expected)

    def test_never_mixes_two_versions(self):
        with tempfile.TemporaryDirectory() as temp:
            (Path(temp) / "ublock").mkdir()
            with self.assertRaises(OSError):
                ublock.stage(Path(temp))

    def test_the_pin_names_one_official_release(self):
        real = json.loads(ublock.PIN.read_text())
        self.assertRegex(real["sha256"], r"^[0-9a-f]{64}$")
        self.assertRegex(real["id"], r"^[a-p]{32}$")
        for address in (real["url"], real["source"]):
            self.assertTrue(address.startswith("https://github.com/gorhill/uBlock/"))
            self.assertIn(real["version"], address)


if __name__ == "__main__":
    unittest.main()
