"""Offline tests for automated standalone releases."""

import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch
import zipfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "release/sq"))
import deploy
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


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        self.state = {"version": "1.0.9", "revision": "old", "prefixes": {"1.0.9": "sq/releases/" + "a" * 32 + "/"}}
        self.rev = ("new", "1.0.10")
        self.files = {"stable.txt": b"1.0.10\n", "install": b"installer"}
        for asset in deploy.ASSETS:
            self.files["1.0.10/" + asset] = asset.encode()
        self.files["1.0.10/SHA256SUMS"] = "".join(
            f"{hashlib.sha256(asset.encode()).hexdigest()}  {asset}\n"
            for asset in deploy.ASSETS
        ).encode()

    def archive(self):
        blob = io.BytesIO()
        with zipfile.ZipFile(blob, "w") as z:
            for key, value in self.files.items():
                z.writestr(key, value)
        return blob.getvalue()

    def test_only_successful_main_push_from_the_project_and_expected_workflow(self):
        repo = {"id": deploy.REPO_ID}
        run = dict(event="push", head_branch="main", head_sha="current", path=deploy.WORKFLOW,
                   status="completed", conclusion="success", repository=repo, head_repository=repo)
        self.assertTrue(deploy.eligible(run, {"current"}))
        for key, value in (("head_branch", "topic"), ("head_sha", "old"), ("event", "pull_request"),
                           ("event", "workflow_dispatch"), ("head_repository", {"id": 3}),
                           ("path", "other.yml"), ("status", "queued"), ("conclusion", "failure")):
            with self.subTest(key=key, value=value):
                self.assertFalse(deploy.eligible({**run, key: value}, {"current"}))

    def test_release_requires_exact_installer_four_binaries_and_valid_hashes(self):
        def unpack():
            return deploy.unpack(self.archive(), "1.0.10", b"installer")
        self.assertEqual(unpack(), self.files)
        for name, data in (("../outside", b"x"), ("install", b"changed"), ("stable.txt", b"1.0.9\n"),
                           ("1.0.10/sq-linux-x64", b"changed")):
            with self.subTest(name=name), patch.dict(self.files, {name: data}):
                with self.assertRaises(ValueError):
                    unpack()
        del self.files["1.0.10/sq-linux-arm64"]
        with self.assertRaises(ValueError):
            unpack()

    def test_artifact_must_match_github_digest(self):
        item = dict(id=1, size_in_bytes=100, expired=False, digest="sha256:bad")
        with patch.object(deploy, "github", side_effect=[
            dict(total_count=1, artifacts=[item]), self.archive(),
        ]), self.assertRaisesRegex(ValueError, "digest"):
            deploy.artifact(1)

    def test_stale_or_out_of_order_build_cannot_promote(self):
        def upload(files, token, **options):
            options["before_promote"]()
            self.fail("promoted obsolete release")

        with patch.object(deploy, "stable", return_value="1.0.9"), \
             patch.object(deploy, "main_revision", side_effect=[self.rev, ("newer", "1.0.11")]), \
             patch.object(deploy.publish, "publish", side_effect=upload) as publish:
            for version in ("1.0.8", "1.0.9"):
                with self.assertRaisesRegex(ValueError, "downgrade"):
                    deploy.deploy(self.state, "old", version, self.files, "test")
            publish.assert_not_called()
            with self.assertRaisesRegex(ValueError, "changed during upload"):
                deploy.deploy(self.state, *self.rev, self.files, "test")
        self.assertFalse(Path("published.json").exists())

    def test_recover_after_switch_without_republishing(self):
        with patch.object(deploy, "stable", side_effect=["1.0.9", "1.0.10"]), \
             patch.object(deploy, "main_revision", return_value=self.rev), \
             patch.object(deploy.publish, "publish") as publish, \
             patch.object(deploy, "verify", side_effect=[InterruptedError(), None]), \
             patch.object(deploy.time, "sleep", side_effect=InterruptedError()):
            with self.assertRaises(InterruptedError):
                deploy.deploy(self.state, *self.rev, self.files, "test")
            self.assertFalse(Path("published.json").exists())
            deploy.deploy(self.state, *self.rev, self.files, "test")
            publish.assert_called_once()
        self.assertFalse(Path("pending.json").exists())
        result = json.loads(Path("published.json").read_text())
        self.assertEqual(result["version"], "1.0.10")
        self.assertEqual(result["prefixes"]["1.0.9"], self.state["prefixes"]["1.0.9"])
        self.assertEqual(result["prefixes"]["1.0.10"], publish.call_args.kwargs["prefix"])

    def test_unchanged_main_needs_no_artifact_or_credentials(self):
        deploy.save(Path("published.json"), self.state)
        with patch.object(deploy, "main_revision", return_value=("old", "1.0.9")), \
             patch.object(deploy, "github") as github, patch.object(deploy.publish, "publish") as publish:
            deploy.run(check_only=False)
            github.assert_not_called()
            publish.assert_not_called()


if __name__ == "__main__":
    unittest.main()
