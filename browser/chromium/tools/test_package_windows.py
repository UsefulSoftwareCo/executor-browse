# Copyright 2026 The Malleable Authors
# Use of this source code is governed by the MIT license in the LICENSE file.

import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from package_windows import REQUIRED, package
from runtime_assets import stage


class WindowsPackageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.write(self.root / "Cargo.toml", b'[package]\nversion = "1.2.3"')
        self.build = self.root / "src/out/Win"
        self.archive = self.root / "Executor Browse.zip"
        blocker = patch(
            "package_windows.ublock.stage",
            lambda resources: self.write(resources / "ublock/ublock.crx"),
        )
        blocker.start()
        self.addCleanup(blocker.stop)
        self.flags = self.build / "gen/tools/v8_context_snapshot/buildflags.h"
        self.write(
            self.flags, b"#define BUILDFLAG_INTERNAL_USE_V8_CONTEXT_SNAPSHOT() (1)\n"
        )
        self.write(self.build / "v8_context_snapshot.bin")
        self.write(self.root / "browser/chromium/chromium_version.txt", b"156.0.1.2\n")
        self.write(self.build / "156.0.1.2.manifest")
        self.icon = self.root / "browser/chromium/branding/chromium.ico"
        frames = b"large-icon" + b"small-icon"
        self.write(
            self.icon,
            struct.pack("<HHH", 0, 1, 2)
            + struct.pack("<8xII", 10, 38)
            + struct.pack("<8xII", 10, 48)
            + frames,
        )
        for name in (*REQUIRED, "sq.exe"):
            content = b"fixture"
            if name.endswith((".dll", ".exe")):
                content = b"MZ" + bytes(58) + b"\x40\0\0\0PE\0\0\x64\x86"
            if name in ("chrome.exe", "chrome.dll"):
                content += frames
            self.write(self.build / name, content)
        self.write(
            self.build / "args.gn",
            b'target_cpu="x64"\ntarget_os="win"\nis_component_build=false\nis_debug=false\n',
        )
        self.write(
            self.build / "gen/components/resources/about_credits.html",
            b'<div class="license">',
        )
        for path in (
            "src/.malleable.stamp",
            "src/LICENSE",
            "browser/chromium/series",
            "browser/chromium/windows-start.txt",
            "browser/chromium/software.squishy.sq.json",
            "browser/chromium/LICENSE",
            "release/browser/licenses/NOTICE",
            "release/browser/licenses/LICENSE.ungoogled-chromium",
            "browser/shell/dist/assets/ui.css",
            "browser/shell/dist/assets/reload-worker-hash.js",
            "browser/shell/dist/mark.svg",
            "browser/shell/dist/licenses.md",
        ):
            self.write(self.root / path)
        self.shell = self.root / "browser/shell/dist"
        self.write(
            self.shell / "index.html",
            b'<link rel="icon" href="./mark.svg"><script type="module" src="./assets/ui.js"></script>'
            b'<link rel="stylesheet" href="./assets/ui.css">',
        )
        self.write(
            self.shell / "assets/ui.js",
            b'new URL("reload-worker-hash.js", import.meta.url)',
        )

    def write(self, path, content=b"fixture"):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    def test_only_runtime_files(self):
        for name in (
            "node.exe",
            "squishy_host_unittests.exe",
            "control.sock",
            "device.json",
            "locales/test.key",
        ):
            self.write(self.build / name)
        self.write(self.shell / "device.json")
        self.write(self.shell / "assets/stale.js")
        self.write(self.shell / "assets/ui.js.map")
        package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        with ZipFile(self.archive) as archive:
            names = set(archive.namelist())
            self.assertIsNone(archive.testzip())
        self.assertEqual(
            names,
            {
                "Executor Browse/" + name
                for name in (
                    *REQUIRED,
                    "sq.exe",
                    "software.squishy.sq.json",
                    "156.0.1.2.manifest",
                    "v8_context_snapshot.bin",
                    "resources/shell/index.html",
                    "resources/shell/assets/ui.js",
                    "resources/shell/assets/reload-worker-hash.js",
                    "resources/shell/assets/ui.css",
                    "resources/shell/mark.svg",
                    "resources/shell/licenses.md",
                    "resources/ublock/ublock.crx",
                    "LICENSE",
                    "LICENSE.chromium",
                    "LICENSE.ungoogled-chromium",
                    "NOTICE",
                    "START-HERE.txt",
                    "THIRD_PARTY_NOTICES.html",
                )
            },
        )

    def test_posix_staging_matches_windows_and_keeps_unrelated_files_out(self):
        vendor = self.shell / "assets/vendor-split.js"
        entry = self.shell / "assets/ui.js"
        self.write(vendor, entry.read_bytes())
        self.write(entry, b'import "./vendor-split.js";')
        index = self.shell / "index.html"
        self.write(
            index,
            index.read_bytes()
            + b'<link rel="modulepreload" crossorigin href="./assets/vendor-split.js">',
        )
        self.write(self.shell / "assets/previous.js")
        resources = self.root / "Executor Browse.app/Contents/Resources"
        stage(self.root, resources)
        staged = {
            path.relative_to(resources).as_posix(): path.read_bytes()
            for path in resources.rglob("*")
            if path.is_file()
        }
        self.assertNotIn("shell/assets/previous.js", staged)
        self.assertEqual(staged["shell/assets/vendor-split.js"], vendor.read_bytes())
        self.assertIn("shell/assets/reload-worker-hash.js", staged)
        package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        prefix = "Executor Browse/resources/"
        with ZipFile(self.archive) as archive:
            self.assertEqual(
                staged,
                {
                    name[len(prefix):]: archive.read(name)
                    for name in archive.namelist()
                    if name.startswith(prefix + "shell/")
                },
            )
        with self.assertRaisesRegex(ValueError, "already contains"):
            stage(self.root, resources)

    def test_requires_a_local_preload_and_a_separate_module_entry(self):
        resources = self.root / "stage"
        index = self.shell / "index.html"
        original = index.read_bytes()
        preload = b'<link rel="modulepreload" href="./assets/missing.js">'
        for html, error in (
            (original + preload, FileNotFoundError),
            (original + b'<link rel="modulepreload">', ValueError),
            (original + preload.replace(b"./assets", b".."), ValueError),
            (original + preload.replace(b"./assets", b"https://example.org"), ValueError),
            (preload + b'<link rel="stylesheet" href="./assets/ui.css">', ValueError),
        ):
            with self.subTest(html=html):
                self.write(index, html)
                with self.assertRaises(error):
                    package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
                with self.assertRaises(error):
                    stage(self.root, resources)
                self.assertFalse(resources.exists())
                self.assertFalse(self.archive.exists())

    def test_requires_x64_sidecar_and_preserves_previous_zip_on_failure(self):
        self.archive.write_bytes(b"previous")
        image = self.build / "sq.exe"
        valid = image.read_bytes()
        image.unlink()
        with self.assertRaises(FileNotFoundError):
            package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        image.write_bytes(valid.replace(b"PE\0\0\x64\x86", b"PE\0\0\x64\xaa"))
        with self.assertRaisesRegex(ValueError, "x64"):
            package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        self.assertEqual(self.archive.read_bytes(), b"previous")
        invalid = self.root / "sidecar"
        self.write(invalid, b"not a PE image")
        with self.assertRaisesRegex(ValueError, "x64"):
            package(self.build, self.archive, self.root, sidecar=invalid)
        release = self.root / "release/sq.exe"
        self.write(release, valid)
        package(self.build, self.archive, self.root, sidecar=release)
        with ZipFile(self.archive) as archive:
            self.assertEqual(archive.read("Executor Browse/sq.exe"), valid)

    def test_rejects_missing_or_malformed_signing_identity(self):
        for certificate in ("", " ", "0" * 39, "x" * 40):
            with self.subTest(certificate=certificate):
                with self.assertRaisesRegex(ValueError, "thumbprint"):
                    package(
                        self.build, self.archive, self.root,
                        sidecar=self.build / "sq.exe", certificate=certificate,
                    )
                self.assertFalse(self.archive.exists())

    def test_signing_failure_keeps_previous_artifacts_and_inputs(self):
        installer = self.root / "Setup.exe"
        self.write(self.archive, b"old zip")
        self.write(installer, b"old setup")
        source = self.build / "chrome.dll"
        original = source.read_bytes()

        def sign_then_fail(command, **options):
            self.assertEqual(command[:2], ["signtool.exe", "sign"])
            self.assertIn("/tr", command)
            self.assertTrue(options["check"])
            self.assertNotEqual(command[-1], source)
            command[-1].write_bytes(b"partially signed")
            raise subprocess.CalledProcessError(1, command)

        with patch("package_windows.subprocess.run", side_effect=sign_then_fail):
            with self.assertRaises(subprocess.CalledProcessError):
                package(
                    self.build, self.archive, self.root, sidecar=self.build / "sq.exe",
                    installer=installer, certificate="0" * 40,
                )
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual(self.archive.read_bytes(), b"old zip")
        self.assertEqual(installer.read_bytes(), b"old setup")

    def test_setup_failure_does_not_publish_the_new_zip(self):
        installer = self.root / "Setup.exe"
        self.write(self.archive, b"old zip")
        failure = subprocess.CalledProcessError(1, "makensis")
        with patch("package_windows.subprocess.run", side_effect=failure) as run:
            with self.assertRaises(subprocess.CalledProcessError):
                package(
                    self.build, self.archive, self.root,
                    sidecar=self.build / "sq.exe", installer=installer,
                )
            self.assertIn("-DVERSION=1.2.3", run.call_args.args[0])
            self.assertTrue(run.call_args.kwargs["check"])
        self.assertEqual(self.archive.read_bytes(), b"old zip")
        self.assertFalse(installer.exists())

    def test_setup_can_advance_independently_of_the_shipped_sidecar(self):
        installer = self.root / "Setup.exe"
        sidecar = self.build / "sq.exe"

        def build_setup(command, **options):
            self.assertIn("-DVERSION=1.2.4", command)
            output = next(arg[9:] for arg in command if str(arg).startswith("-DOUTPUT="))
            Path(output).write_bytes(b"setup")

        with patch("package_windows.subprocess.run", side_effect=build_setup):
            package(
                self.build, self.archive, self.root, sidecar=sidecar,
                installer=installer, installer_version="1.2.4",
            )
        self.assertEqual(installer.read_bytes(), b"setup")
        with ZipFile(self.archive) as archive:
            self.assertEqual(archive.read("Executor Browse/sq.exe"), sidecar.read_bytes())
        with self.assertRaisesRegex(ValueError, "requires an installer"):
            package(self.build, self.archive, self.root, sidecar=sidecar, installer_version="1.2.4")
        with self.assertRaisesRegex(ValueError, "X.Y.Z"):
            package(
                self.build, self.archive, self.root, sidecar=sidecar,
                installer=installer, installer_version="1.2.4-beta",
            )

    def test_stale_embedded_icons_block_packaging(self):
        for name in ("chrome.exe", "chrome.dll"):
            with self.subTest(name=name):
                image = self.build / name
                original = image.read_bytes()
                image.write_bytes(original.replace(b"small-icon", b"old-icon"))
                with self.assertRaisesRegex(ValueError, f"Stale product icon in {name}"):
                    package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
                self.assertFalse(self.archive.exists())
                image.write_bytes(original)
        self.write(self.icon, self.icon.read_bytes()[:-1])
        with self.assertRaisesRegex(ValueError, "Invalid Chromium icon frame"):
            package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")

    def test_requires_versioned_assembly_manifest(self):
        (self.build / "156.0.1.2.manifest").rename(self.build / "155.0.1.2.manifest")
        with self.assertRaises(FileNotFoundError):
            package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        self.assertFalse(self.archive.exists())

    def test_cross_build_selects_only_the_compiled_snapshot(self):
        self.write(
            self.flags, b"#define BUILDFLAG_INTERNAL_USE_V8_CONTEXT_SNAPSHOT() (0)\n"
        )
        with self.assertRaises(FileNotFoundError):
            package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        self.write(self.build / "snapshot_blob.bin")
        package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        with ZipFile(self.archive) as archive:
            self.assertIn("Executor Browse/snapshot_blob.bin", archive.namelist())
            self.assertNotIn(
                "Executor Browse/v8_context_snapshot.bin", archive.namelist()
            )

    def test_rejects_wrong_cpu_and_incomplete_bundle(self):
        image = self.build / "chrome.exe"
        valid = image.read_bytes()
        image.write_bytes(valid.replace(b"PE\0\0\x64\x86", b"PE\0\0\x64\xaa"))
        with self.assertRaisesRegex(ValueError, "x64"):
            package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        image.write_bytes(valid)
        (self.shell / "licenses.md").unlink()
        with self.assertRaises(FileNotFoundError):
            package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
        self.assertFalse(self.archive.exists())

    def test_rejects_linked_assets(self):
        (self.root / "browser/shell/dist/linked").symlink_to(self.root / "src/LICENSE")
        with self.assertRaisesRegex(ValueError, "link"):
            package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")

    def test_requires_all_referenced_assets(self):
        resources = self.root / "stage"
        for name in (
            "assets/ui.js",
            "assets/ui.css",
            "assets/reload-worker-hash.js",
            "mark.svg",
        ):
            with self.subTest(name=name):
                path = self.shell / name
                data = path.read_bytes()
                path.unlink()
                with self.assertRaises(FileNotFoundError):
                    package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
                with self.assertRaises(FileNotFoundError):
                    stage(self.root, resources)
                self.assertFalse(resources.exists())
                self.assertFalse(self.archive.exists())
                self.write(path, b"")
                with self.assertRaisesRegex(ValueError, "Empty"):
                    stage(self.root, resources)
                self.write(path, data)

    def test_rejects_wrong_entry_point(self):
        index = self.shell / "index.html"
        original = index.read_bytes()
        for html in (
            b"<html></html>",
            original.replace(b"./assets/ui.js", b"../private.js"),
            original.replace(b"./assets/ui.js", b"https://example.com/ui.js"),
        ):
            with self.subTest(html=html):
                self.write(index, html)
                with self.assertRaises(ValueError):
                    package(self.build, self.archive, self.root, sidecar=self.build / "sq.exe")
                self.assertFalse(self.archive.exists())


if __name__ == "__main__":
    unittest.main()
