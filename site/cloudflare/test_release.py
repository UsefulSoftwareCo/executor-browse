import base64
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from image.restore import restore
from release import cipher, preserve_alpha, preserve_native, put_pointer, snapshot, stage_privacy, update_channels, upload_archive


class Recovery(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.state = self.root / "state"
        (self.state / "lfs").mkdir(parents=True)
        for name in ["br/owser", "gi/t"]:
            repo = self.state / ("repos/web/" + name + ".squishy.software")
            repo.mkdir(parents=True)
            (repo / "HEAD").write_text("ref: refs/heads/main")
        for name in ["sealed-keys", "ssh_host_key", "ssh_host_key.ssh-mldsa44-ed25519"]:
            (self.state / name).write_bytes(b"fixture")

    def test_catalog_staging_includes_current_privacy_policy(self):
        stage_privacy(self.root)
        policy = self.root / "privacy.html"
        site = Path(__file__).resolve().parents[1]
        builds = self.root / "builds"
        builds.mkdir()
        subprocess.run([sys.executable, site / "build-site.py", builds, self.root / "public"], check=True)
        self.assertEqual(policy.read_bytes(), (self.root / "public/privacy.html").read_bytes())
        self.assertIn((site / "pages/privacy.html").read_text().split("<main>")[1].split("</main>")[0],
                      policy.read_text())
        stage_privacy(self.root)
        policy.write_text("different policy")
        with self.assertRaisesRegex(ValueError, "Privacy policy"):
            stage_privacy(self.root)

    def test_recovery_binds_generation_and_checks_keys(self):
        with patch.dict(os.environ, KNOT_MASTER_KEY=base64.b64encode(os.urandom(32)).decode()):
            nonce = os.urandom(12)
            archive = cipher("first").encrypt(nonce, snapshot(self.state), None)
            with self.assertRaises(InvalidTag):
                cipher("second").decrypt(nonce, archive, None)
            with self.assertRaises(InvalidTag):
                cipher("first").decrypt(nonce, archive[:-1], None)
            data = cipher("first").decrypt(nonce, archive, None)
        restored = self.root / "restored"
        restore(io.BytesIO(data), restored)
        for file in self.state.rglob("*"):
            if file.is_file():
                self.assertEqual((restored / file.relative_to(self.state)).read_bytes(), file.read_bytes())
        (self.state / "sealed-keys").unlink()
        with self.assertRaises(FileNotFoundError):
            restore(io.BytesIO(snapshot(self.state)), self.root / "broken")

    def test_unstable_or_linked_state_is_rejected(self):
        lock = self.state / "HEAD.lock"
        lock.touch()
        with self.assertRaises(ValueError):
            snapshot(self.state)
        lock.unlink()
        lock.symlink_to(self.root)
        with self.assertRaises(ValueError):
            snapshot(self.state)

    def test_alpha_manifest_is_frozen_and_signature_reused(self):
        bucket = Mock()
        files = {
            "current/site/browser/releases.json": b"original catalog",
            "current/site/browser/releases/updates.json": b"original signature",
        }
        bucket.get_object.side_effect = lambda Bucket, Key: {"Body": io.BytesIO(files[Key])}
        active = {"generation": "current"}
        (self.root / "releases").mkdir()
        manifest = self.root / "releases.json"
        feed = self.root / "releases/updates.json"
        manifest.write_bytes(b"changed catalog")
        with self.assertRaisesRegex(ValueError, "Alpha"):
            preserve_alpha(bucket, active, self.root)
        self.assertFalse(feed.exists())
        manifest.write_bytes(b"original catalog")
        preserve_alpha(bucket, active, self.root)
        self.assertEqual(feed.read_bytes(), b"original signature")
        with self.assertRaises(FileExistsError):
            preserve_alpha(bucket, active, self.root)
        bucket.put_object.assert_not_called()

    def test_native_releases_cannot_disappear_on_later_promotions(self):
        active = dict(generation="current")
        bucket = Mock()
        bucket.exceptions.NoSuchKey = FileNotFoundError
        bucket.get_object.side_effect = FileNotFoundError
        preserve_native(bucket, active, self.root)
        previous = dict(releases=[dict(version="0.2.1", artifacts=[dict(target="darwin-arm64")])])
        bucket.get_object.side_effect = lambda **_: dict(Body=io.BytesIO(json.dumps(previous).encode()), ETag="etag")
        catalog = self.root / "native-releases.json"
        catalog.write_text(json.dumps(previous))
        preserve_native(bucket, active, self.root)
        catalog.write_text(json.dumps(dict(releases=[])))
        with self.assertRaisesRegex(ValueError, "native releases"):
            preserve_native(bucket, active, self.root)

    def test_mac_channel_matches_the_newest_native_dmg(self):
        url = "releases/0.2.1/Squishy-Browser.dmg"
        artifact = dict(target="darwin-arm64", url=url, bytes=3)
        manifest = dict(releases=[dict(version="0.2.1", artifacts=[artifact])])
        (self.root / "native-releases.json").write_text(json.dumps(manifest))
        feed = self.root / "appcast.xml"
        with self.assertRaisesRegex(ValueError, "appcast"):
            update_channels(self.root)
        key = Ed25519PrivateKey.generate()
        public = base64.b64encode(key.public_key().public_bytes_raw()).decode()
        dmg = self.root / url
        dmg.parent.mkdir(parents=True)
        dmg.write_bytes(b"dmg")

        def sign(data):
            return base64.b64encode(key.sign(data)).decode()

        def signed(text):
            data = text.encode()
            return data + f"<!-- sparkle-signatures:\nedSignature: {sign(data)}\nlength: {len(data)}\n-->\n".encode()

        xml = f"""<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel>
          <sparkle:bundleIdentifier>dev.malleable.browser</sparkle:bundleIdentifier>
          <item><sparkle:version>0.2.1</sparkle:version>
          <enclosure url="https://squishy.software/browser/{url}" length="3" sparkle:edSignature="{sign(dmg.read_bytes())}"/>
          </item></channel></rss>"""
        with patch.dict(os.environ, SPARKLE_PUBLIC_ED_KEY=public):
            feed.write_text(xml)
            with self.assertRaisesRegex(ValueError, "feed signature"):
                update_channels(self.root)
            feed.write_bytes(signed(xml).replace(b"0.2.1", b"0.2.0"))
            with self.assertRaisesRegex(ValueError, "feed signature"):
                update_channels(self.root)
            feed.write_bytes(signed(xml.replace("0.2.1", "0.2.0")))
            with self.assertRaisesRegex(ValueError, "version"):
                update_channels(self.root)
            feed.write_bytes(signed(xml))
            self.assertEqual(update_channels(self.root), ({"appcast.xml"}, set()))
            dmg.write_bytes(b"bad")
            with self.assertRaisesRegex(ValueError, "DMG signature"):
                update_channels(self.root)

    def test_apt_channel_checks_signatures_indexes_and_packages(self):
        home = self.root / "gpg"
        home.mkdir(mode=0o700)
        env = {"PATH": os.environ["PATH"], "GNUPGHOME": str(home)}
        self.addCleanup(subprocess.run, ["gpgconf", "--kill", "gpg-agent"], env=env)

        def run(*args):
            return subprocess.check_output(args, env=env, stderr=subprocess.PIPE)

        run("gpg", "--batch", "--passphrase", "", "--quick-gen-key",
            "Disposable <test@example.invalid>", "ed25519", "sign", "1d")
        keys = run("gpg", "--batch", "--with-colons", "--list-keys").decode()
        primary = next(line.split(":")[9] for line in keys.splitlines() if line.startswith("fpr:"))
        releases = []
        for version in ["0.2.1", "0.2.0"]:
            root = self.root / version
            (root / "DEBIAN").mkdir(parents=True)
            (root / "DEBIAN").chmod(0o755)
            (root / "DEBIAN/control").write_text(
                f"Package: squishy-browser\nVersion: {version}\nMaintainer: Test <test@example.invalid>\n"
                "Architecture: amd64\nDescription: test\n")
            run("dpkg-deb", "--build", root, root.with_name(version + ".deb"))
            releases.append(dict(version=version, artifacts=[dict(target="linux-x64")]))
        (self.root / "native-releases.json").write_text(json.dumps(dict(releases=releases)))
        run(Path(__file__).resolve().parents[2] / "release/browser/apt-repo.sh", "--out", self.root / "apt",
            "--fingerprint", primary, *self.root.glob("*.deb"))
        with patch.dict(os.environ, SQUISHY_APT_FINGERPRINT="0" * 40):
            with self.assertRaisesRegex(ValueError, "signature"):
                update_channels(self.root)
        with patch.dict(os.environ, SQUISHY_APT_FINGERPRINT=primary):
            files, packages = update_channels(self.root)
            self.assertEqual(len(packages), 2)
            branded = self.root / "apt/executor-browse.gpg"
            key = branded.read_bytes()
            branded.write_bytes(key + b"!")
            with self.assertRaisesRegex(ValueError, "signing keys differ"):
                update_channels(self.root)
            branded.write_bytes(key)
            sources = self.root / "apt/squishy-browser.sources"
            original = sources.read_bytes()
            sources.write_bytes(original + b"Trusted: yes\n")
            with self.assertRaisesRegex(ValueError, "source definition"):
                update_channels(self.root)
            sources.write_bytes(original)
            ring = self.root / "apt/squishy-browser.gpg"
            original = ring.read_bytes()
            run("gpg", "--batch", "--passphrase", "", "--quick-gen-key",
                "Unexpected <second@example.invalid>", "ed25519", "sign", "1d")
            ring.write_bytes(run("gpg", "--export"))
            with self.assertRaisesRegex(ValueError, "one trusted primary"):
                update_channels(self.root)
            ring.write_bytes(original)
            private = self.root / "apt/private.key"
            private.write_bytes(b"fixture")
            with self.assertRaisesRegex(ValueError, "Unexpected update file"):
                update_channels(self.root)
            private.unlink()
            for name in packages | {file for file in files if "Packages" in file}:
                path = self.root / name
                data = path.read_bytes()
                path.write_bytes(data + b"!")
                with self.assertRaisesRegex(ValueError, "signed APT metadata"):
                    update_channels(self.root)
                path.write_bytes(data)

    def test_immutable_archives_and_pointer_conditions(self):
        bucket = Mock()
        bucket.head_object.return_value = {"Metadata": {"sha256": "different"}, "ContentLength": 7}
        with self.assertRaises(ValueError):
            upload_archive(bucket, self.state / "ssh_host_key", "test.bin")
        bucket.put_object.assert_not_called()
        put_pointer(bucket, "active", {"generation": "a"}, None)
        self.assertEqual(bucket.put_object.call_args.kwargs["IfNoneMatch"], "*")
        put_pointer(bucket, "active", {"generation": "b"}, '"abc"')
        self.assertEqual(bucket.put_object.call_args.kwargs["IfMatch"], '"abc"')
