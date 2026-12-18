"""Offline tests for automated standalone releases."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "release/sq"))
import version


class VersionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        version.git("init", "-q", "-b", "main")
        version.git("config", "user.email", "release@example.test")
        version.git("config", "user.name", "Release test")
        self.base = self.commit("Cargo.toml", '[package]\nname = "squishy"\nversion = "1.2.9"\n')

    def commit(self, path, text):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(text)
        version.git("add", path)
        version.git("commit", "-qm", path)
        return version.git("rev-parse", "HEAD")

    def test_only_changes_to_build_inputs_count(self):
        self.commit("README.md", "docs")
        self.commit("extension/popup.js", "extension")
        self.assertEqual(version.release_at("HEAD"), (self.base, "1.2.9"))
        self.commit("src/main.rs", "code")
        change = self.commit("release/sq/install", "new installer")
        self.commit("site/pages/home.html", "site")
        self.assertEqual(version.release_at("HEAD"), (change, "1.2.11"))
        self.assertEqual(version.release_at(change), (change, "1.2.11"))
        bump = self.commit("Cargo.toml", '[package]\nname = "squishy"\nversion = "1.3.0"\n')
        self.assertEqual(version.release_at("HEAD"), (bump, "1.3.0"))

    def test_merge_counts_once_and_stamp_preserves_dependency_versions(self):
        version.git("switch", "-qc", "topic")
        self.commit("src/main.rs", "first")
        self.commit("src/main.rs", "second")
        version.git("switch", "-q", "main")
        version.git("merge", "-q", "--no-ff", "-m", "merge", "topic")
        _, number = version.release_at("HEAD")
        self.assertEqual(number, "1.2.10")
        lock = Path("Cargo.lock")
        lock.write_text('[[package]]\nname = "other"\nversion = "1.2.9"\n'
                        '[[package]]\nname = "squishy"\nversion = "1.2.9"\n')
        version.stamp(number)
        self.assertEqual(tomllib.loads(Path("Cargo.toml").read_text())["package"]["version"], number)
        self.assertEqual([p["version"] for p in tomllib.loads(lock.read_text())["package"]],
                         ["1.2.9", number])
        with self.assertRaises(ValueError):
            version.stamp("../other")


if __name__ == "__main__":
    unittest.main()
