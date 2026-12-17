import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


RELEASE = Path(__file__).resolve().parents[1] / "release" / "sq"
ASSETS = ("sq-darwin-arm64", "sq-darwin-x64", "sq-linux-arm64", "sq-linux-x64")


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="sq release ")
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / "input"
        self.source.mkdir()
        self.output = Path(temp.name) / "site"

    def stage(self, *flags, version="0.4.0", error=None):
        result = subprocess.run(
            [
                sys.executable, RELEASE / "stage.py", "--input", self.source,
                "--output", self.output, "--version", version, *flags,
            ],
            cwd=self.source, capture_output=True, text=True,
        )
        if error is None:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
            self.assertNotIn("Traceback", result.stderr)

    def fixtures(self, names=ASSETS):
        for name in names:
            (self.source / name).write_bytes(b"\x00\xff" + name.encode())

    def check_site(self, names):
        self.assertEqual(
            {p.name for p in self.output.iterdir()}, {"install", "stable.txt", "0.4.0"}
        )
        self.assertEqual((self.output / "stable.txt").read_bytes(), b"0.4.0\n")
        self.assertEqual(
            (self.output / "install").read_bytes(), (RELEASE / "install").read_bytes()
        )
        version = self.output / "0.4.0"
        self.assertEqual({p.name for p in version.iterdir()}, {"SHA256SUMS", *names})
        sums = ""
        for name in names:
            data = (self.source / name).read_bytes()
            self.assertEqual((version / name).read_bytes(), data)
            sums += f"{hashlib.sha256(data).hexdigest()}  {name}\n"
        self.assertEqual((version / "SHA256SUMS").read_bytes(), sums.encode())

    def test_complete_release_only_includes_expected_assets(self):
        self.fixtures()
        self.fixtures(["sq-linux-unknown", "install", "profile.db", "extension.zip"])
        self.stage()
        self.check_site(ASSETS)

    def test_partial_is_explicit_and_never_fills_missing_targets(self):
        names = ASSETS[2:]
        self.fixtures(names)
        self.stage(error="sq-darwin-arm64")
        self.assertFalse(self.output.exists())
        self.output.mkdir()
        self.stage("--partial")
        self.check_site(names)

    def test_partial_requires_a_supported_binary(self):
        self.fixtures(["sq-unknown"])
        self.stage("--partial", error="at least one supported")
        self.assertFalse(self.output.exists())

    def test_refuses_to_mix_releases(self):
        self.fixtures()
        self.output.mkdir()
        marker = self.output / "stable.txt"
        marker.write_text("0.3.0\n")
        self.stage(error="empty or nonexistent directory")
        self.assertEqual(list(self.output.iterdir()), [marker])
        self.assertEqual(marker.read_text(), "0.3.0\n")

    def test_only_stable_versions(self):
        self.fixtures()
        for version in ("../other", "v0.4.0", "0.4", "0.04.0", "0.4.0-rc.1", "0.4.0\n"):
            with self.subTest(version=version):
                self.stage(version=version, error="stable version")
                self.assertFalse(self.output.exists())

    def test_refuses_empty_or_linked_binaries(self):
        asset = self.source / ASSETS[0]
        asset.touch()
        self.stage("--partial", error="nonempty regular file")
        self.assertFalse(self.output.exists())
        asset.unlink()
        self.fixtures(["profile.db"])
        asset.symlink_to("profile.db")
        self.stage("--partial", error="nonempty regular file")
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
