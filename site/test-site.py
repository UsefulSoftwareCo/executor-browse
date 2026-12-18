"""Exercise the release build as an agent consuming the static site."""

import base64
from contextlib import chdir, redirect_stdout
import hashlib
from html.parser import HTMLParser
import io
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urljoin, urlsplit
import zipfile


SITE = Path(__file__).resolve().parent
ROOT = SITE.parent
PAGES = SITE / "pages"
RELEASE = ROOT / "release/browser"
UPDATER = RELEASE / "updater"
HOME = "https://executor.sh/browse"
REPOSITORY = "https://github.com/UsefulSoftwareCo/executor-browse"
SYNC_MESSAGE = "Sync your history, bookmarks, and logins across devices."


PUBLIC_NAMES = {
    "Squishy-Browser.dmg": "Executor-Browse.dmg",
    "squishy-browser-linux.tar.gz": "executor-browse-linux.tar.gz",
    "Squishy-Browser-Setup.exe": "Executor-Browse-Setup.exe",
    "squishy-hub-linux-x64.tar.gz": "executor-browse-hub-linux-x64.tar.gz",
    "source.tar.gz": "source.tar.gz",
}


def public_path(path):
    return str(path.with_name(PUBLIC_NAMES.get(path.name, path.name)))


class Page(HTMLParser):
    def __init__(self, source):
        super().__init__()
        self.ids = []
        self.links = []
        self.tags = []
        self.meta = []
        self.canonicals = []
        self.feed(source)
        self.close()

    def handle_starttag(self, tag, attrs):
        self.tags.append(tag)
        attr = dict(attrs)
        if tag == "meta" and "content" in attr:
            self.meta.append((attr.get("property") or attr.get("name"), attr["content"]))
        if tag == "link" and attr.get("rel") == "canonical":
            self.canonicals.append(attr["href"])
        for key, value in attrs:
            if key == "id":
                self.ids.append(value)
            if key in ("href", "src"):
                self.links.append(value)
            if key in ("for", "aria-labelledby", "aria-describedby"):
                self.links.extend("#" + item for item in value.split())
            self.links.extend(re.findall(r"url\((#[^)]+)\)", value or ""))


class Distribution(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.input = self.root / "builds"
        self.input.mkdir()
        self.site = self.root / "out" / "browser"

    def build(self, *, success=True):
        result = subprocess.run(
            [sys.executable, SITE / "build-site.py", self.input, self.site.parent],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode == 0, success, result.stderr)

    def test_first_visit(self):
        self.build()
        page = (self.site / "index.html").read_text()
        self.assertIn('id="browser-label"', page)
        self.assertIn("No builds have been published", page)
        self.assertIn(f'href="{HOME}/SKILL.md"', page)
        for link in ["releases.json", "native-releases.json"]:
            self.assertIn('href="https://executor.sh/browse/' + link + '"', page)
        skill = (self.site / "SKILL.md").read_text()
        self.assertIn("name: executor-browse", skill)
        self.assertIn("https://executor.sh/browse/releases.json", skill)
        self.assertIn("No installable browser build", skill)
        self.assertNotIn("fetch.py", skill)
        self.assertEqual(json.loads((self.site / "releases.json").read_text()),
                         {"name": "Squishy Browser", "releases": []})

    def test_homepage(self):
        self.build()
        root = self.site.parent
        self.assertEqual({p.name for p in root.iterdir()}, {"index.html", "browser", "chrome", "privacy.html"})
        page = (root / "index.html").read_text()
        self.assertIn("Executor Browse · Your browser, everywhere.", page)
        self.assertIn(f'<p class="lead">{SYNC_MESSAGE}</p>', page)
        self.assertIn("sq history", page)
        self.assertNotIn("sq tabs --synced", page)
        self.assertNotIn("Share your work tabs", page)
        self.assertIn('href="https://executor.sh/browse/SKILL.md"', page)
        self.assertLess(page.index('id="agent-start"'), page.index('id="browser-demo"'))
        self.assertLess(page.index('id="browser-demo"'), page.index('id="downloads"'))
        self.assertEqual(page.count('<article class="choice"'), 3)
        for mode in ("browser", "chrome", "headless"):
            self.assertIn(f'id="{mode}" aria-labelledby="{mode}-label"', page)
        for term in ("Other platforms", "Chrome Extension", "chrome://extensions", "Set up with your agent",
                     'data-copy="agent-prompt"', "one step at a time", "Keep pairing codes and tokens out of chat",
                     "Download extension (.zip)", 'href="https://executor.sh/browse/executor-browse.zip"',
                     "Encrypted P2P", "Separate Identities", 'id="identities"', "Built for agents",
                     "sq mcp", "Executor Browse"):
            self.assertIn(term, page)
        guide = (self.site / "SKILL.md").read_text()
        hero = page.split('id="chrome"')[1].split('</article>')[0]
        self.assertIn('id="chrome-download" href="https://executor.sh/browse/executor-browse.zip" download', hero)
        self.assertIn("Open setup guide", hero)
        self.assertNotIn('class="command"', hero)
        modal = page.split('<dialog id="chrome-setup"')[1].split("</dialog>")[0]
        for os_name in ("macOS", "Linux", "Windows"):
            self.assertIn(f"<option>{os_name}</option>", modal)
        steps = modal.split('<section')[1:]
        self.assertEqual(len(steps), 4)
        self.assertNotIn("Ctrl+V", modal)
        self.assertNotIn("⌘V", modal)
        self.assertNotIn("press <kbd", modal)
        for step, terms in zip(steps, [
            ("Unzip in Finder", "Downloads", "executor-browse.zip", "Download again",
             "~/Downloads/executor-browse.zip", "File Explorer", "Extract All…", 'data-os="Linux"'),
            ("Open your browser’s extensions page", '<code id="chrome-extensions-url">chrome://extensions</code>',
             "Developer mode"),
            ("Load unpacked", "~/Downloads/executor-browse", r"%USERPROFILE%\Downloads\executor-browse"),
            ("Terminal", "WSL", 'id="chrome-install"', "Identity", "Enable Sync"),
        ]):
            for term in terms:
                self.assertIn(term, step)
        for term in ("Load unpacked", "Enable Sync"):
            self.assertIn(term, guide)
            self.assertNotIn(term, hero)
        for term in ("Reload", "before enabling sync"):
            self.assertIn(term, steps[0])
            self.assertIn(term, guide)
        self.assertIn("Exclude sites or start paused", steps[3])
        self.assertIn("Exclude sites or start paused", guide)
        for term in ("Chrome Web Store", "sq serve", "iroh",
                     "sq-pair:...", "Native Messaging", "sq install --extension-id ID", "sq pair --share work"):
            self.assertIn(term, guide)
            self.assertNotIn(term, page)
        self.assertIn("encrypts storage separately for each Identity", guide)
        install = "curl -fsSL https://executor.sh/browse/install | bash"
        headless = install + " -s -- --headless"
        join = headless + " --join &lt;ticket&gt;"
        for name, command in [("chrome-install", install), ("headless-install", headless)]:
            self.assertIn(f'<code id="{name}">{command}</code>', page)
        self.assertEqual(page.count('class="command"'), 9)
        self.assertNotIn(join, page)
        self.assertNotIn("chromewebstore.google.com", page)
        self.assertEqual(page.count("<script"), 2)
        self.assertNotRegex(page, r"(?i)\son\w+\s*=")
        browser = (self.site / "index.html").read_text()
        self.assertEqual(browser, page)
        self.assertIn('href="#install"', page)
        self.assertIn('href="#releases"', page)
        self.assertIn('id="downloads"', page)
        self.assertIn("sq --identity work conflicts", guide)

    def test_homepage_download_uses_latest_native_mac_build(self):
        for version in ("0.2.0", "0.3.0", "0.4.0"):
            directory = self.input / version
            directory.mkdir()
            name = "executor-browse-linux.tar.gz" if version == "0.4.0" else "Executor-Browse.dmg"
            (directory / name).write_bytes(version.encode())
        self.build()
        page = (self.site.parent / "index.html").read_text()
        self.assertIn('href="https://executor.sh/browse/releases/0.3.0/Executor-Browse.dmg"', page)

    def test_extension_download(self):
        self.build()
        download = "chrome/squishy-chrome-extension.zip"
        source = ROOT / "extension"
        files = {}
        for path in source.rglob("*"):
            relative = path.relative_to(source)
            if any(part.startswith(".") or part.lower() in {"__macosx", "thumbs.db", "desktop.ini"}
                   for part in relative.parts):
                continue
            if path.is_file():
                files[relative.as_posix()] = path.read_bytes()
        archive = self.site.parent / download
        with zipfile.ZipFile(archive) as package:
            self.assertEqual(package.namelist(), sorted(files))
            packaged_manifest = json.loads(package.read("manifest.json"))
            source_manifest = json.loads(files["manifest.json"])
            self.assertNotIn("key", source_manifest)
            self.assertEqual(packaged_manifest["manifest_version"], 3)
            key_der = base64.b64decode(packaged_manifest["key"])
            digest = hashlib.sha256(key_der).digest()[:16]
            derived_id = "".join(chr(ord("a") + (b >> 4)) + chr(ord("a") + (b & 0xf)) for b in digest)
            self.assertIn(f'UNPACKED_EXTENSION_ID: &str = "{derived_id}";', (ROOT / "src/install.rs").read_text())
            self.assertIn(derived_id, (self.site.parent / "index.html").read_text())
            self.assertIn(derived_id, (self.site / "SKILL.md").read_text())
            self.assertEqual({k: v for k, v in packaged_manifest.items() if k != "key"}, source_manifest)
            for name, data in files.items():
                if name != "manifest.json":
                    self.assertEqual(package.read(name), data)
                self.assertEqual(package.getinfo(name).date_time, (1980, 1, 1, 0, 0, 0))
        subprocess.run([sys.executable, SITE / "build-site.py", self.input, self.root / "again"], check=True)
        self.assertEqual(archive.read_bytes(), (self.root / "again" / download).read_bytes())

    def test_identity_terminology(self):
        directory = self.input / "0.2.0"
        directory.mkdir()
        for file in ("Executor-Browse.dmg", "executor-browse-linux.tar.gz"):
            (directory / file).write_bytes(b"fixture")
        self.build()
        for page in [*self.site.parent.rglob("*.html"), self.site / "SKILL.md"]:
            self.assertNotRegex(page.read_text(), r"(?i)\bvaults?\b")

    def test_shared_site_layout(self):
        self.build()
        home = (self.site.parent / "index.html").read_text()
        nav, = re.findall(r"<nav>(.*?)</nav>", home, re.S)
        footer, = re.findall(r"<footer>(.*?)</footer>", home, re.S)
        self.assertEqual(Page(nav).links, ["#install", REPOSITORY])
        self.assertEqual(Page(footer).links, ["#releases", "https://executor.sh/browse/SKILL.md", HOME + "/privacy"])
        for path in (self.site / "index.html", self.site.parent / "privacy.html"):
            html = path.read_text()
            self.assertIn((PAGES / "site.css").read_text(), html)
            for tag in ("header", "footer"):
                block, = re.findall(f"<{tag}>.*?</{tag}>", home, re.S)
                if path.name == "privacy.html":
                    block = block.replace('href="#top"', f'href="{HOME}"')
                    for fragment in ("install", "releases"):
                        block = block.replace(f'href="#{fragment}"', f'href="{HOME}#{fragment}"')
                self.assertIn(block, html)
        self.assertNotIn("signed APT setup", (self.site / "index.html").read_text())

    def test_social_cards(self):
        self.build()
        image = (self.site / "squishy.png").read_bytes()
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"))
        self.assertEqual(struct.unpack(">II", image[16:24]), (1200, 630))
        for path, route in (("index.html", ""), ("browser/index.html", ""), ("privacy.html", "/privacy")):
            with self.subTest(path=path):
                head = (self.site.parent / path).read_text().split("</head>")[0]
                page = Page(head)
                self.assertEqual(page.canonicals, [HOME + route])
                meta = dict(page.meta)
                self.assertEqual(len(page.meta), len(meta))
                self.assertEqual(meta["og:url"], HOME + route)
                self.assertEqual(meta["og:type"], "website")
                self.assertEqual(meta["og:site_name"], "Executor Browse")
                self.assertEqual(meta["og:locale"], "en_US")
                self.assertEqual(meta["twitter:card"], "summary_large_image")
                expected = {"": "Executor Browse · Your browser, everywhere.", "/privacy": "Executor Browse Privacy Policy"}
                self.assertTrue(meta["og:title"].startswith(expected[route]))
                self.assertEqual(meta["twitter:title"], meta["og:title"])
                self.assertTrue(meta["description"])
                self.assertIn(SYNC_MESSAGE, meta["og:image:alt"])
                if not route:
                    self.assertTrue(meta["description"].startswith(SYNC_MESSAGE))
                for prefix in ("og:", "twitter:"):
                    self.assertEqual(meta[prefix + "description"], meta["description"])
                    self.assertEqual(meta[prefix + "image"], "https://executor.sh/browse/preview.png")
                self.assertEqual(meta["twitter:image:alt"], meta["og:image:alt"])
                self.assertEqual(meta["og:image:secure_url"], meta["og:image"])
                self.assertEqual(meta["og:image:type"], "image/png")
                self.assertEqual((meta["og:image:width"], meta["og:image:height"]), ("1200", "630"))

    def test_privacy(self):
        self.build()
        for location in (self.site.parent, self.site):
            self.assertIn('href="https://executor.sh/browse/privacy"', (location / "index.html").read_text())
        policy = " ".join((self.site.parent / "privacy.html").read_text().split())
        self.assertNotIn("<script", policy)
        for term in ("Useful Software Company", "mailto:rhys@executor.sh", "Enable Sync", "Decline",
                     "Authentication cookies", "localStorage", "IndexedDB", "OPFS", "private messages",
                     "Tabs, bookmarks and history", "Device and Identity metadata", "end-to-end encryption",
                     "iroh relays", "Pause sync", "per-site exclusions", "Revoke devices and agent tokens",
                     "cannot erase existing copies", "Chrome Web Store User Data Policy",
                     "including the Limited Use requirements", "program-policies/limited-use"):
            self.assertIn(term, policy)

    def test_staged_links_and_assets(self):
        release = self.input / "0.3.0"
        release.mkdir()
        for name in ("Executor-Browse.dmg", "executor-browse-linux.tar.gz", "source.tar.gz"):
            (release / name).write_bytes(b"fixture")
        self.build()
        root = self.site.parent
        pages = {}
        for path in root.rglob("*.html"):
            source = path.read_text()
            self.assertNotIn("<!--", source)
            self.assertNotIn("{{", source)
            page = pages[path] = Page(source)
            self.assertEqual(len(page.ids), len(set(page.ids)), path)
            for tag in ("html", "head", "title", "body", "main", "h1", "footer"):
                self.assertEqual(page.tags.count(tag), 1, (path, tag))
        routes = {
            "https://squishy.software/": root / "index.html",
            "https://squishy.software/browser/": root / "browser/index.html",
            "https://squishy.software/privacy": root / "privacy.html",
            HOME: root / "index.html",
            HOME + "/privacy": root / "privacy.html",
        }
        self.assertEqual(set(routes.values()), set(pages))
        assets = {
            HOME + "/executor-browse.zip": root / "chrome/squishy-chrome-extension.zip",
            HOME + "/SKILL.md": root / "browser/SKILL.md",
            HOME + "/preview.png": root / "browser/squishy.png",
        }
        for url, path in routes.items():
            page = pages[path]
            for link in page.links:
                dest = urlsplit(urljoin(url, link))
                if dest.scheme in ("data", "mailto"):
                    continue
                self.assertEqual(dest.scheme, "https", link)
                if dest.hostname == "github.com":
                    self.assertEqual(link, REPOSITORY)
                    continue
                if dest.hostname in ("git.squishy.software", "developer.chrome.com"):
                    continue
                target = routes.get(dest._replace(fragment="").geturl()) or assets.get(link)
                if target is None:
                    self.assertEqual(dest.hostname, "executor.sh", (url, link))
                    self.assertTrue(dest.path.startswith("/browse/"), link)
                    target = root / "browser" / dest.path.removeprefix("/browse/")
                    if target.parent.parent == root / "browser/releases":
                        names = {name: key for key, name in PUBLIC_NAMES.items()}
                        target = target.with_name(names[target.name])
                self.assertTrue(target.is_file(), (url, link))
                if dest.fragment:
                    self.assertIn(dest.fragment, pages[target].ids, (url, link))

    def test_headless_guidance_precedes_setup(self):
        self.build()
        guide = (self.site / "SKILL.md").read_text()
        before_install = guide[:guide.index("curl -fsSL")]
        for term in ("live view", "approve each action", "two-step verification",
                     "one-time codes", "without pairing"):
            self.assertIn(term, before_install)

    def test_unified_setup_without_browser_artifacts(self):
        self.build()
        guide = (self.site / "SKILL.md").read_text()
        for text in ["Executor Browse for Chrome", "Headless Chromium", "sq serve", "sq mcp", "SQ_TOKEN",
                     "curl -fsSL https://executor.sh/browse/install | bash", "--headless", "sq doctor",
                     "Load unpacked", "Enable Sync", "local.token", "https://executor.sh/browse/privacy",
                     "sq pair --share work", "sq-pair:...", "sq join TICKET", "sq peers", "iroh",
                     "sq identities create Work --id work", "sq --identity work conflicts restore ID",
                     "https://executor.sh/browse/executor-browse.zip", "Native Messaging",
                     "curl -fsSL https://executor.sh/browse/install | bash -s -- --headless --join <ticket>",
                     "sq tokens create coding --allow work", "sq tokens revoke CLIENT_ID", "sq revoke NODE_ID",
                     "browser_devices"]:
            self.assertIn(text, guide)
        self.assertNotIn("/browse/install | sh", guide)
        self.assertIn("Use `executor-browse` as the MCP server key", guide)
        self.assertLess(guide.index("## Unified setup"), guide.index("No installable browser build"))
        example = guide.split("```jsonl\n")[1].split("```")[0]
        calls = [json.loads(line) for line in example.splitlines()]
        self.assertEqual([call["method"] for call in calls], ["tools/call", "tools/call"])
        self.assertEqual([call["params"] for call in calls], [
            {"name": "browser_list_tabs", "arguments": {"identity": "work", "target": "headless"}},
            {"name": "browser_open_tab", "arguments": {
                "identity": "work", "target": "headless", "url": "https://example.com/"}},
        ])

    def test_executor_mark_matches_the_browser(self):
        self.build()
        mark = (ROOT / "browser/shell/public/mark.svg").read_bytes()
        favicon = "data:image/svg+xml;base64," + base64.b64encode(mark).decode()
        for path in self.site.parent.rglob("*.html"):
            html = path.read_text()
            self.assertIn(f'<link rel="icon" type="image/svg+xml" href="{favicon}"', html)
            self.assertIn(f'<image id="executor-mark" width="24" height="24" href="{favicon}"', html)
            self.assertEqual(html.count('id="executor-mark"'), 1)
            self.assertNotRegex(html, r"(?i)\bpip\b|squeeze|stress toy|Executor Browser")
            if path.name == "index.html":
                self.assertGreaterEqual(html.count('href="#executor-mark"'), 6)
                self.assertNotIn("setPointerCapture", html)
                self.assertEqual(html.count("<canvas>"), 3)
        for name in ("tangled/nginx.conf", "cloudflare/public.mjs"):
            self.assertIn("img-src data:;", (SITE / name).read_text())

    def test_build_from_cloudflare_directory(self):
        subprocess.run(
            [sys.executable, "../build-site.py", self.input, self.site.parent],
            cwd=SITE / "cloudflare",
            check=True,
        )
        self.assertIn('id="executor-mark"', (self.site / "index.html").read_text())

    def test_release_build_installs_dependencies_before_vite(self):
        guide = (RELEASE / "README.md").read_text(encoding="utf-8")
        install = guide.index("bun install --frozen-lockfile")
        self.assertLess(install, guide.index("cd browser/shell && bun run build"))
        self.assertLess(install, guide.index("SQ_BIN=/path/to/sq"))
        for legacy in ("packages/sq", "apps/browser", "apps/shell", "scripts/release", "../squishy"):
            self.assertNotIn(legacy, guide)
        runtime = (RELEASE / "bundle-runtime.sh").read_text()
        self.assertLess(runtime.index("sq_source=${SQ_BIN:-"), runtime.index('install -m 0755 "$sq_source" "$bin/sq"'))
        for legacy in ("packages/sq", "apps/browser", "apps/shell", "../squishy", "bun "):
            self.assertNotIn(legacy, runtime)

    def test_guide_uses_utf8_without_a_configured_locale(self):
        for version, files in [
            ("0.1.2", ["executor-browse-linux.tar.gz", "executor-browse-hub-linux-x64.tar.gz"]),
            ("0.2.0", ["executor-browse-linux.tar.gz", "Executor-Browse.dmg"]),
        ]:
            directory = self.input / version
            directory.mkdir()
            for name in files:
                (directory / name).write_bytes(b"package")
        with patch.dict(os.environ, LC_ALL="C", PYTHONUTF8="0", PYTHONCOERCECLOCALE="0"):
            self.build()
        guide = (self.site / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("Native · macOS · Apple silicon", guide)
        self.assertIn("Alpha · Sync hub · Linux x86-64", guide)

    def test_browser_page(self):
        self.build()
        page = (self.site / "index.html").read_text()
        self.assertIn("Your browser, <em>everywhere.</em>", page)
        self.assertIn('id="downloads"', page)
        self.assertIn('id="releases"', page)
        self.assertIn("https://executor.sh/browse/SKILL.md", page)
        head, script = re.findall(r"<script>(.*?)</script>", page, re.S)
        self.assertIn(f"<script>{head}</script>", page.split("</head>")[0])
        self.assertEqual(head, (PAGES / "daylight.js").read_text())
        self.assertEqual(script, "".join((PAGES / name).read_text() for name in ("copy.js", "sky.js", "clouds.js", "browser-demo.js")))
        hashes = [base64.b64encode(hashlib.sha256(src.encode()).digest()).decode() for src in (head, script)]
        self.assertIn('button.classList.add("copied")', script)
        self.assertIn("navigator.clipboard.writeText", script)
        self.assertIn("selectAllChildren", script)
        self.assertEqual(page, (self.site.parent / "index.html").read_text())
        self.assertIn(f"script-src 'sha256-{hashes[0]}' 'sha256-{hashes[1]}';", (SITE / "cloudflare/public.mjs").read_text())
        policy = (SITE / "tangled/nginx.conf").read_text()
        self.assertIn("script-src 'sha256-0+YlKn8T0JBgWs3F32VSzTKoonHqxhP6Wmtu6XQayu4=';", policy)

    def test_rejects_duplicate_archive_under_an_unpublished_name(self):
        directory = self.input / "0.2.0"
        directory.mkdir()
        for name in ("Executor-Browse.dmg", "Squishy-Browser.dmg"):
            (directory / name).write_bytes(b"disk")
        self.build(success=False)

    def test_catalog_signature(self):
        directory = self.input / "0.2.0"
        directory.mkdir()
        (directory / "Executor-Browse.dmg").write_bytes(b"disk")
        self.build()
        signer = self.root / "catalog.py"
        signer.write_bytes((UPDATER / "catalog.py").read_bytes())
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        signing_key = Ed25519PrivateKey.generate()
        key = signing_key.public_key()
        (self.root / "public.key").write_bytes(base64.b64encode(key.public_bytes_raw()))
        manifest = self.site / "native-releases.json"
        out = self.site / "native-updates.json"

        def run(action, secret=signing_key):
            return subprocess.run([sys.executable, signer, action, manifest, out, "--origin", self.site],
                                  capture_output=True,
                                  env={"UPDATE_SEED": base64.b64encode(secret.private_bytes_raw()).decode(),
                                       "PATH": os.environ["PATH"]})

        artifact = self.site / "releases/0.2.0/Squishy-Browser.dmg"
        artifact.write_bytes(b"fake")
        self.assertNotEqual(run("sign").returncode, 0)
        self.assertFalse(out.exists())
        artifact.write_bytes(b"disk")
        self.assertNotEqual(run("sign", Ed25519PrivateKey.generate()).returncode, 0)
        self.assertFalse(out.exists())
        self.assertEqual(run("sign").returncode, 0)
        self.assertEqual(run("verify").returncode, 0)
        from cryptography.exceptions import InvalidSignature
        with self.assertRaises(InvalidSignature):
            key.verify(base64.b64decode(json.loads(out.read_bytes())["signature"]),
                       b"squishy-browser-releases-v1\n" + manifest.read_bytes())
        artifact.write_bytes(b"fake")
        self.assertNotEqual(run("verify").returncode, 0)
        artifact.write_bytes(b"disk")
        manifest.write_bytes(manifest.read_bytes() + b" ")
        self.assertNotEqual(run("verify").returncode, 0)

        native = manifest.read_bytes()
        manifest = self.site / "releases.json"
        out = self.site / "releases/updates.json"
        self.assertNotEqual(run("sign").returncode, 0)
        self.assertFalse(out.exists())
        for payload, status in [(manifest.read_bytes(), 0), (native, 1)]:
            manifest.write_bytes(payload)
            signature = signing_key.sign(b"squishy-browser-releases-v1\n" + payload)
            out.write_text(json.dumps({"payload": base64.b64encode(payload).decode(),
                                       "signature": base64.b64encode(signature).decode()}))
            self.assertEqual(run("verify").returncode, status)

    def test_failed_catalog_push_preserves_website(self):
        self.build()
        (self.site / "releases").mkdir(exist_ok=True)
        live = self.root / ".local/share/squishy/site/browser"
        live.mkdir(parents=True)
        files = ["index.html", "SKILL.md", "releases.json", "native-releases.json"]
        for name in files:
            (live / name).write_text("previous " + name)
        for command, status in [("flock", 0), ("agent-vault", 42)]:
            mock = self.root / command
            mock.write_text(f"#!/bin/sh\nexit {status}\n")
            mock.chmod(0o755)
        # Get past feed signing so the original Git failure case stays covered.
        (live / "releases").mkdir()
        feed = live / "releases/updates.json"
        feed.write_text("previous feed")
        (self.root / "agent-vault").write_text("""#!/bin/bash
echo "$*" >> "$HOME/calls"
if [[ $3 == UPDATE_SEED=* ]]; then
  echo signed > "$9"
  exit 0
fi
if [[ $3 == CLOUDFLARE_API_TOKEN=* && $* == *"release.py restore"* ]]; then exit 0; fi
[[ $3 == PUBLISHER_KEY=* ]] || exit 43
cmp "$HOME/out/chrome/squishy-chrome-extension.zip" "${!#}/site/chrome/squishy-chrome-extension.zip" || exit 44
cmp "$HOME/out/browser/squishy.png" "${!#}/site/browser/squishy.png" || exit 45
exit 42
""")
        script = SITE / "tangled/publish.sh"
        result = subprocess.run(
            [script, self.site],
            env={"HOME": str(self.root), "PATH": f"{self.root}:/usr/bin:/bin",
                 "UPDATE_SEED_REF": "mock:sign", "PUBLISHER_KEY_REF": "mock:publish",
                 "CLOUDFLARE_API_TOKEN_REF": "mock:cloud", "KNOT_MASTER_KEY_REF": "mock:knot"},
        )
        self.assertEqual(result.returncode, 42)
        calls = (self.root / "calls").read_text()
        self.assertIn("/native-releases.json ", calls)
        self.assertIn("/native-updates.json ", calls)
        self.assertNotIn("/releases/updates.json", calls)
        self.assertIn("candidate.py", calls)
        self.assertNotIn("release.py stage", calls)
        self.assertNotIn("release.py promote", calls)
        self.assertEqual(feed.read_text(),"previous feed")
        for name in files:
            self.assertEqual((live / name).read_text(), "previous " + name)

    def test_windows_beta_is_a_verified_platform_specific_download(self):
        for version, name in [("0.2.0", "Executor-Browse.dmg"), ("0.7.7", "Executor-Browse-Setup.exe")]:
            directory = self.input / version
            directory.mkdir()
            (directory / name).write_bytes(name.encode())
        self.build()
        html = (self.site / "index.html").read_text()
        self.assertIn('https://executor.sh/browse/releases/0.2.0/Executor-Browse.dmg', html)
        self.assertIn('Download for Windows', html)
        self.assertIn('Windows 11 · x64 · Beta', html)
        self.assertIn('unknown publisher', html)
        path = 'releases/0.7.7/Squishy-Browser-Setup.exe'
        self.assertIn('https://executor.sh/browse/' + public_path(Path(path)), html)
        digest = hashlib.sha256(b'Executor-Browse-Setup.exe').hexdigest()
        self.assertIn(digest, html)
        release = json.loads((self.site / 'native-releases.json').read_bytes())['releases'][0]
        self.assertEqual(release['artifacts'], [dict(target='windows-x64', url=path,
                          bytes=len(b'Executor-Browse-Setup.exe'), sha256=digest)])
        guide = (self.site / 'SKILL.md').read_text()
        self.assertIn("0.7.7 windows-x64", guide)
        self.assertIn("0.2.0 darwin-arm64", guide)
        self.assertNotIn("no native Windows release", guide)
        self.assertIn("unsigned", guide)

    def test_windows_setup_is_never_an_alpha_artifact(self):
        folder = self.input / "0.1.2"
        folder.mkdir()
        (folder / "Executor-Browse-Setup.exe").write_bytes(b'fixture')
        self.build(success=False)

    def test_newest_compatible_release(self):
        for version in ["0.9.0", "0.10.0"]:
            directory = self.input / version
            directory.mkdir()
            (directory / "Executor-Browse.dmg").write_bytes(version.encode())
        for name in ["executor-browse-linux.tar.gz", "source.tar.gz"]:
            (self.input / "0.9.0" / name).write_bytes(name.encode())
        (self.input / "0.9.0" / "SHA256SUMS").write_text("local only")
        self.build()
        self.assertFalse((self.site / "releases" / "0.9.0" / "SHA256SUMS").exists())
        page = (self.site / "index.html").read_text()
        versions = json.loads((self.site / "native-releases.json").read_text())["releases"]
        self.assertEqual([v["version"] for v in versions], ["0.10.0", "0.9.0"])
        self.assertLess(page.index('id="v0.10.0"'), page.index('id="v0.9.0"'))
        files = [a for version in versions for a in version["artifacts"]]
        self.assertEqual([a["target"] for a in files], ["darwin-arm64", "darwin-arm64", "linux-x64", "source"])
        linux = next(a for a in files if a["target"] == "linux-x64")
        self.assertEqual(linux["url"], "releases/0.9.0/squishy-browser-linux.tar.gz")
        self.assertEqual(files[0]["url"], "releases/0.10.0/Squishy-Browser.dmg")
        latest = page.split('<div class="latest">')[1].split("</div>")[0]
        self.assertEqual(re.findall(r'<a [^>]*href="([^"]+)"', latest),
                         ["https://executor.sh/browse/" + public_path(Path(file["url"])) for file in (files[0], linux)])
        guide = (self.site / "SKILL.md").read_text()
        self.assertIn("python3 fetch.py 0.10.0 darwin-arm64", guide)
        self.assertIn("python3 fetch.py 0.9.0 linux-x64", guide)
        self.assertNotIn("python3 fetch.py 0.10.0 linux-x64", guide)
        self.assertNotIn("python3 fetch.py 0.9.0 darwin-arm64", guide)
        self.assertNotIn("python3 fetch.py 0.9.0 source", guide)
        self.assertEqual({Path(item["url"]).name for item in files}, {
            "Squishy-Browser.dmg", "squishy-browser-linux.tar.gz", "source.tar.gz",
        })
        for artifact in files:
            path = artifact["url"]
            data = (self.site / path).read_bytes()
            self.assertEqual(data, (self.input / Path(path).parent.name / PUBLIC_NAMES[Path(path).name]).read_bytes())
            self.assertEqual(len(data), artifact["bytes"])
            self.assertEqual(hashlib.sha256(data).hexdigest(), artifact["sha256"])
            self.assertIn('href="https://executor.sh/browse/' + public_path(Path(path)) + '"', page)
            self.assertIn(artifact["sha256"], page)
        self.build(success=False)
        self.assertEqual((self.site / files[0]["url"]).read_bytes(), b"0.10.0")

    def test_native_and_alpha_discovery(self):
        for version in ["0.1.99", "0.2.0", "1.0.0"]:
            directory = self.input / version
            directory.mkdir()
            (directory / "executor-browse-linux.tar.gz").write_bytes(version.encode())
        self.build()
        alpha = json.loads((self.site / "releases.json").read_bytes())
        native = json.loads((self.site / "native-releases.json").read_bytes())
        self.assertEqual([r["version"] for r in alpha["releases"]], ["0.1.99"])
        self.assertEqual([r["version"] for r in native["releases"]], ["1.0.0", "0.2.0"])
        page = (self.site / "index.html").read_text()
        self.assertIn("signed APT setup", page)
        self.assertIn("0.1.99 · Alpha", page)
        self.assertIn("0.2.0 · Native", page)
        skill = (self.site / "SKILL.md").read_text()
        self.assertIn("https://executor.sh/browse/native-releases.json", skill)
        self.assertIn("malleable-browser/malleable-browser", skill)
        self.assertIn("run --headless", skill)
        self.assertIn("https://executor.sh/browse/apt/", skill)
        self.assertNotIn("Sparkle", skill)
        self.assertIn((UPDATER / "public.key").read_text().strip(), skill)
        self.assertNotIn("launcher", (page + skill).lower())
        self.assertNotIn("Node.js", page + skill)
        self.assertIn("python3 fetch.py 1.0.0 linux-x64", skill)
        self.assertIn('SQ="$PWD/malleable-browser/executor-browse"', skill)
        self.assertIn('SQ="$PWD/malleable-browser/malleable-browser"', skill)
        self.assertNotIn("Keychain prompt", skill)
        self.assertNotIn("hdiutil", skill)
        self.assertIn("malleable-browser/sq", skill)
        self.assertIn('SQ_ENTRY="/opt/$PACKAGE/sq"', skill)
        self.assertNotIn("Contents/Helpers/sq", skill)
        for text in ["/.well-known/oauth-protected-resource/mcp", "transportReady", "connectedDevices", "mcp token revoke",
                     "http://127.0.0.1:7520/mcp", "service uninstall", "host disable", "contexts[].id",
                     "sq pair --share work", "sq join TICKET", "SQUISHY_PROFILE", "BROWSER_DATA_DIR",
                     "BROWSER_ENCRYPTION_KEY", "new MCP token", "pairedDevices", "host disconnect",
                     "host revoke DEVICE_ID", "remoteRejected: true", "Earlier builds lack these commands",
                     "cookieEncryptionAvailable: false", "revokedAt", "replace local site data",
                     "restoreRequired: true", "host restore", "previously paired devices",
                     "connect HOST --pair-code-stdin", "process listings", "reinstall it from the new path",
                     "host revoke --device-id=-laptop", "Review request", "Connect to a host",
                     "no private pairing method", "customized service"]:
            self.assertIn(text, skill)
        self.assertNotIn("connect HOST --pair-code CODE", skill)
        self.assertNotIn("127.0.0.1:7520:127.0.0.1:7520", skill)
        self.assertNotIn("--host-ip", skill)
        self.assertNotIn("ssh -N", skill)
        self.assertLess(skill.index("no private pairing method"), skill.index('"$SQ" pair'))
        self.assertLess(skill.index('"$OLD_SQ" service uninstall'), skill.index('apt install "$PACKAGE=$VERSION"'))
        self.assertLess(skill.index('apt install "$PACKAGE=$VERSION"'), skill.index('"$SQ" service install'))
        self.assertLess(skill.index('"$OLD_SQ" host status --headless'), skill.index('"$OLD_SQ" service uninstall'))
        self.assertLess(skill.index('apt install "$PACKAGE=$VERSION"'), skill.index('"$SQ" host status --headless'))
        self.assertLess(skill.index('"$SQ" host status --headless'), skill.index('"$SQ" service install'))
        apt = (RELEASE / "apt.md").read_text(encoding="utf-8")
        self.assertLess(apt.index("For a fresh installation only"), apt.index("apt install squishy-browser"))
        self.assertLess(apt.index("updater/README.md#headless-user-services"), apt.index("apt install --only-upgrade"))

        runtime = (UPDATER / "README.md").read_text(encoding="utf-8")
        for text in ["host revoke --device-id=-laptop", "Review request", "Connect to a host",
                     "no private pairing method", "customized service", '"$OLD_SQ" service uninstall']:
            self.assertIn(text, runtime)
        for guide in [skill, runtime]:
            self.assertIn("redirects immediately", guide)
            self.assertIn("reopen the site on the device where you made the change", guide)
            self.assertLess(guide.index("Upgrade both devices"), guide.index('"$OLD_SQ" service uninstall'))
        migration = runtime.split("## Headless user services")[1].split("## Update channels")[0]
        self.assertLess(migration.index('"$OLD_SQ" service uninstall'), migration.index('"$SQ" host status --headless'))
        self.assertLess(migration.index('"$SQ" host status --headless'), migration.rindex('"$SQ" service install'))
        for guide in [skill, migration]:
            before_restart = guide.split("host status --headless")[-1].split('"$SQ" service install')[0]
            self.assertIn("absolute profile path", before_restart)
            self.assertIn("BROWSER_DATA_DIR", before_restart)
            self.assertIn("SQUISHY_PROFILE", before_restart)
            self.assertIn("server/profile", before_restart)
            self.assertIn("desktop/profile", before_restart)
        self.assertNotIn("127.0.0.1:17520", skill)
        example = skill.split("### Connect an agent to an earlier native build")[1].split("```jsonl\n")[1].split("```")[0]
        calls = [json.loads(line) for line in example.splitlines()]
        self.assertEqual([call["method"] for call in calls], ["tools/call", "tools/call"])
        self.assertEqual([call["params"] for call in calls], [
            {"name": "browser_devices", "arguments": {}},
            {"name": "browser_list_tabs", "arguments": {"endpointId": "ENDPOINT_ID"}},
        ])

    def test_only_mac_has_native_release(self):
        for version, artifact in [("0.2.0", "Executor-Browse.dmg"), ("0.1.0", "executor-browse-linux.tar.gz")]:
            directory = self.input / version
            directory.mkdir()
            (directory / artifact).write_bytes(b"test")
        self.build()
        skill = (self.site / "SKILL.md").read_text()
        self.assertIn("https://executor.sh/browse/appcast.xml", skill)
        self.assertIn("LSMinimumSystemVersion", skill)
        for guide in [skill, (UPDATER / "README.md").read_text()]:
            self.assertIn("Keychain prompt", guide)
            self.assertIn("connectedDevices", guide)
            self.assertIn("cookieEncryptionAvailable: false", guide)
        self.assertIn('SQ="$APP/Contents/MacOS/$EXECUTABLE"', skill)
        self.assertIn('SQ_ENTRY="$APP/Contents/Helpers/sq"', skill)
        self.assertNotIn("malleable-browser/sq", skill)
        self.assertNotIn("/opt/squishy-browser/sq", skill)
        self.assertNotIn("APT", skill)
        self.assertIn("python3 fetch.py 0.2.0 darwin-arm64", skill)
        self.assertNotIn("malleable-browser/squishy", skill)
        self.assertNotIn("/usr/bin/squishy", skill)
        self.assertIn('./malleable-browser/malleable-browser --user-data-dir="$ALPHA_HOME/profile"', skill)
        self.assertNotIn('"$SQ" --user-data-dir="$ALPHA_HOME/profile"', skill)
        self.assertLess(skill.index('"$OLD_SQ" service uninstall'), skill.index("Copy the verified app"))
        self.assertLess(skill.index("Copy the verified app"), skill.index('"$SQ" host status --headless'))
        self.assertLess(skill.index('"$SQ" host status --headless'), skill.index('"$SQ" service install'))
        self.assertLess(skill.index("Copy the verified app"), skill.index('"$SQ" service install'))
        for page in [self.site / "index.html", self.site.parent / "index.html"]:
            self.assertIn("Linux x86-64 (alpha)", page.read_text())

    def test_local_alpha_example_follows_the_platform(self):
        for version, name in [("0.1.1", "Executor-Browse.dmg"), ("0.2.0", "executor-browse-linux.tar.gz")]:
            directory = self.input / version
            directory.mkdir()
            (directory / name).write_bytes(b"browser")
        self.build()
        skill = (self.site / "SKILL.md").read_text()
        self.assertIn('"$SQ" --user-data-dir="$ALPHA_HOME/profile"', skill)
        self.assertNotIn('./malleable-browser/malleable-browser --user-data-dir="$ALPHA_HOME/profile"', skill)
        self.assertIn('apt install "$PACKAGE=$VERSION"', skill)
        self.assertNotIn("Sparkle", skill)

    def test_no_native_hub(self):
        directory = self.input / "0.2.0"
        directory.mkdir()
        for name in ["executor-browse-linux.tar.gz", "executor-browse-hub-linux-x64.tar.gz"]:
            (directory / name).write_bytes(b"test")
        self.build(success=False)

    def test_local_alpha_launch_ignores_inherited_sync(self):
        directory = self.input / "0.1.2"
        directory.mkdir()
        for archive in ["Executor-Browse.dmg", "executor-browse-linux.tar.gz"]:
            (directory / archive).write_bytes(b"browser")
        self.build()
        guide = (self.site / "SKILL.md").read_text()
        self.assertNotIn("OLD_SQ", guide)
        for platform, name in [("Apple silicon", "Squishy Browser"),
                               ("Linux x86-64", "malleable-browser/malleable-browser")]:
            with self.subTest(platform=platform):
                section = guide.split("## Install on " + platform)[1].split("\n## ")[0]
                example = section.split("**Local alpha desktop.**")[1].split("```sh\n")[1].split("```")[0]
                cwd = self.root / platform
                browser = cwd / name
                browser.parent.mkdir(parents=True)
                browser.write_text("""#!/bin/sh
set -eu
test -z "${MALLEABLE_SYNC_TOKEN+set}"
printf '%s\\n' "$MALLEABLE_CONFIG" "$@"
""")
                browser.chmod(0o755)
                create = section.split("`ALPHA_HOME=")[1].split("`")[0]
                private = Path(subprocess.check_output(
                    ["sh", "-c", 'ALPHA_HOME=' + create + ' && printf %s "$ALPHA_HOME"'],
                    env=dict(PATH=os.environ["PATH"], HOME=str(cwd)), text=True,
                ))
                self.assertTrue(private.is_absolute())
                private = private.resolve(strict=True)
                self.assertEqual(private.stat().st_mode & 0o777, 0o700)
                config = private / "unused.json"
                env = dict(PATH=os.environ["PATH"], SQ=str(cwd / "Squishy Browser"),
                           ALPHA_HOME=str(private), MALLEABLE_CONFIG="/old/config.json",
                           MALLEABLE_SYNC_TOKEN="inherited")

                def launch():
                    return subprocess.run(["sh", "-c", example], cwd=cwd,
                                          env=env, capture_output=True, text=True)

                result = launch()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.splitlines(),
                                 [str(config), f"--user-data-dir={private}/profile"])
                config.write_text("{}")
                self.assertNotEqual(launch().returncode, 0)
                config.unlink()
                config.symlink_to(private / "missing")
                self.assertNotEqual(launch().returncode, 0)
                env.pop("ALPHA_HOME")
                self.assertNotEqual(launch().returncode, 0)

    def test_server_release(self):
        directory = self.input / "0.1.0"
        directory.mkdir()
        (directory / "executor-browse-hub-linux-x64.tar.gz").write_bytes(b"hub")
        self.build(success=False)
        (directory / "executor-browse-linux.tar.gz").write_bytes(b"browser")
        self.build()
        data = json.loads((self.site / "releases.json").read_text())
        browser, hub = data["releases"][0]["artifacts"]
        self.assertEqual(browser["target"], "linux-x64")
        self.assertEqual(hub["target"], "hub-linux-x64")
        self.assertEqual(hub["url"], "releases/0.1.0/squishy-hub-linux-x64.tar.gz")
        self.assertEqual((self.site / hub["url"]).read_bytes(), b"hub")
        self.assertEqual(hub["sha256"], hashlib.sha256(b"hub").hexdigest())
        self.assertEqual(hub["bytes"], 3)
        html = (self.site / "index.html").read_text()
        self.assertIn("Mac coming soon", html)
        self.assertIn('href="https://executor.sh/browse/' + public_path(Path(hub["url"])) + '"', html)
        skill = (self.site / "SKILL.md").read_text()
        self.assertIn("hub-linux-x64", skill)
        for text in ["Node.js 24", "MALLEABLE_SYNC_TOKEN", "SuccessExitStatus=130", "127.0.0.1:17520:127.0.0.1:7520",
                     "http://127.0.0.1:17520/mcp", "ws://127.0.0.1:17520/v1/sync",
                     "--malleable-device-role=interactive", "--malleable-device-role=headless",
                     "browser_list_tabs", "endpointId"]:
            self.assertIn(text, skill)
        self.assertNotIn("127.0.0.1:7520:127.0.0.1:7520", skill)
        server = skill.split("## Private server for earlier alpha releases only")[1]
        steps = [server.index(text) for text in [
            "ss -H -ltn 'sport = :7520'", "PORT=7520", "ss -H -ltnp 'sport = :7520'",
            "hub PID", "http://127.0.0.1:7520/healthz", "MALLEABLE_SYNC_TOKEN", "--headless=new",
        ]]
        self.assertEqual(steps, sorted(steps))
        self.assertNotIn("SQ_TOKEN", html + skill.split("## Choose one Executor Browse build")[1])
        for unsupported in ["Sparkle", "APT", "mcp token create", "service install", "sq.mjs", "SQ_ENTRY"]:
            self.assertNotIn(unsupported, html + skill)

    def test_optional_sq_session(self):
        directory = self.input / "0.2.0"
        directory.mkdir()
        (directory / "executor-browse-linux.tar.gz").write_bytes(b"browser")
        self.build()
        skill = (self.site / "SKILL.md").read_text()
        self.assertNotIn("ALPHA_HOME", skill)
        section = skill.split("### Optional terminal control with `sq`")[1].split("## Retire an earlier native pairing")[0]
        self.assertNotIn("node ", section)
        self.assertNotIn("sq.mjs", skill)
        for text in ["standalone executable", "browser_action", "tools/list", "SQ_MCP_URL", "SQ_TOKEN", "SQ_SESSION"]:
            self.assertIn(text, section)
        example = section.split("```sh\n")[1].split("```")[0]
        entry = self.root / "path with spaces" / "sq"
        entry.parent.mkdir()
        env = dict(PATH=f"{self.root}:/usr/bin:/bin", SQ_ENTRY=str(entry), SQ_TOKEN="test",
                   TEST_URL="http://127.0.0.1/", EXPECTED_TEXT="Test page", ENDPOINT_ID="device:demo")
        entry.write_text("""#!/bin/sh
set -eu
test "$0" = "$SQ_ENTRY"
test "${#SQ_SESSION}" = 36
printf '%s\\n' "$SQ_SESSION" >> sessions
printf '%s\\n' "$*" >> actions
if [ "$1" = wait ]; then test "$#" = 3 && exit "$WAIT_STATUS"; fi
""")

        def run(status):
            return subprocess.run(["sh", "-c", example], cwd=self.root,
                                  env=dict(env, WAIT_STATUS=str(status)), capture_output=True)

        actions = self.root / "actions"
        self.assertNotEqual(run(0).returncode, 0)
        self.assertFalse(actions.exists())
        entry.chmod(0o755)
        sessions = self.root / "sessions"
        seen = set()
        for status in [0, 1]:
            with self.subTest(status=status):
                result = run(status)
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual(actions.read_text().splitlines(), [
                    "--device device:demo open http://127.0.0.1/", "wait --text Test page",
                    *([] if status else ["snapshot -i"]), "end",
                ])
                ids = sessions.read_text().splitlines()
                self.assertEqual(len(ids), len(actions.read_text().splitlines()))
                self.assertEqual(len(set(ids)), 1)
                self.assertNotIn(ids[0], seen)
                seen.add(ids[0])
                sessions.unlink()
                actions.unlink()

    def test_alpha_server_uses_one_release_even_if_the_desktop_is_newer(self):
        for version in ("0.1.0", "0.1.1"):
            directory = self.input / version
            directory.mkdir()
            (directory / "executor-browse-linux.tar.gz").write_bytes(b"browser")
        (self.input / "0.1.0" / "executor-browse-hub-linux-x64.tar.gz").write_bytes(b"hub")
        self.build()
        skill = (self.site / "SKILL.md").read_text()
        self.assertIn("python3 fetch.py 0.1.1 linux-x64", skill)
        self.assertIn("python3 fetch.py 0.1.0 linux-x64", skill)
        self.assertIn("python3 fetch.py 0.1.0 hub-linux-x64", skill)
        self.assertNotIn("python3 fetch.py 0.1.1 hub-linux-x64", skill)
        self.assertNotIn("browser_devices", skill.split("## Choose one Executor Browse build")[1])

    def test_source_is_not_an_installer(self):
        directory = self.input / "0.2.0"
        directory.mkdir()
        (directory / "source.tar.gz").write_bytes(b"source")
        self.build()
        skill = (self.site / "SKILL.md").read_text()
        self.assertIn("No installable browser build", skill)
        self.assertNotIn("fetch.py", skill)
        self.assertNotIn("run --headless", skill)

    def test_agent_download_example(self):
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        for version in ["0.1.2", "0.2.0"]:
            directory = self.input / version
            directory.mkdir()
            (directory / "executor-browse-linux.tar.gz").write_bytes(b"portable")
        (self.input / "0.2.0" / "Executor-Browse.dmg").write_bytes(b"disk")
        (self.input / "0.1.2" / "executor-browse-hub-linux-x64.tar.gz").write_bytes(b"hub")
        self.build()
        guide = (self.site / "SKILL.md").read_text()
        self.assertNotIn("<!--", guide)
        key = Ed25519PrivateKey.generate()
        public = (UPDATER / "public.key").read_text().strip()
        example = guide.split("```python\n")[1].split("```")[0]
        self.assertIn(public, example)
        code = compile(example.replace(public, base64.b64encode(key.public_key().public_bytes_raw()).decode()),
                       "SKILL.md", "exec")
        responses = {
            public_path(path.relative_to(self.site)): path.read_bytes()
            for path in self.site.rglob("*") if path.is_file()
        }

        def sign(catalog, envelope, domain):
            payload = responses[catalog]
            responses[envelope] = json.dumps({
                "payload": base64.b64encode(payload).decode(),
                "signature": base64.b64encode(key.sign(domain + payload)).decode(),
            }).encode()

        native = "native-releases.json"
        feed = "native-updates.json"
        domain = b"squishy-browser-native-releases-v1\n"
        sign(native, feed, domain)
        sign("releases.json", "releases/updates.json", b"squishy-browser-releases-v1\n")

        def fetch(version, target, *, redirect=None):
            with (
                tempfile.TemporaryDirectory() as directory,
                chdir(directory),
                patch("http.client.HTTPSConnection") as https,
                patch.object(sys, "argv", ["fetch.py", version, target]),
                redirect_stdout(io.StringIO()),
            ):
                conn = https.return_value

                def getresponse():
                    self.assertEqual(https.call_args.args[0], "executor.sh")
                    method, url = conn.request.call_args.args
                    self.assertEqual(method, "GET")
                    self.assertTrue(url.startswith("/browse/"))
                    path = url.removeprefix("/browse/")
                    stream = io.BytesIO(responses[path])
                    stream.status = 302 if path == redirect else 200
                    return stream

                conn.getresponse.side_effect = getresponse
                try:
                    exec(code, {})
                except (InvalidSignature, SystemExit):
                    self.assertEqual(list(Path.cwd().iterdir()), [])
                    raise
                with self.assertRaises(FileExistsError):
                    exec(code, {})
                return {path.name: path.read_bytes() for path in Path.cwd().iterdir()}

        name = "executor-browse-linux.tar.gz"
        path = f"releases/0.2.0/{name}"
        self.assertEqual(fetch("0.2.0", "darwin-arm64"), {"Executor-Browse.dmg": b"disk"})
        self.assertEqual(fetch("0.2.0", "linux-x64"), {name: b"portable"})
        self.assertEqual(fetch("0.1.2", "hub-linux-x64"), {"executor-browse-hub-linux-x64.tar.gz": b"hub"})
        for redirect in [native, feed, path]:
            with self.subTest(redirect=redirect), self.assertRaises(SystemExit):
                fetch("0.2.0", "linux-x64", redirect=redirect)
        for bad in [b"port", b"portable!", b"tampered"]:
            responses[path] = bad
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                fetch("0.2.0", "linux-x64")
        responses[path] = b"portable"
        for version, target in [("0.2.1", "linux-x64"), ("0.2.0", "hub-linux-x64"),
                                ("../0.2.0", "linux-x64"), ("0.2.0", "source")]:
            with self.subTest(version=version, target=target), self.assertRaises(SystemExit):
                fetch(version, target)
        sign(native, feed, b"squishy-browser-releases-v1\n")
        with self.assertRaises(InvalidSignature):
            fetch("0.2.0", "linux-x64")
        sign(native, feed, domain)
        responses[native] += b" "
        with self.assertRaises(SystemExit):
            fetch("0.2.0", "linux-x64")
        original = responses[native].rstrip()
        for invalid in (b"../elsewhere", path.encode()):
            responses[native] = original.replace(b"releases/0.2.0/squishy-browser-linux.tar.gz", invalid)
            self.assertNotEqual(responses[native], original)
            sign(native, feed, domain)
            with self.assertRaises(SystemExit):
                fetch("0.2.0", "linux-x64")

    def test_invalid_inputs_never_publish(self):
        directory = self.input / "1.0.0"
        directory.mkdir()
        self.build(success=False)
        artifact = directory / "Executor-Browse.dmg"
        artifact.touch()
        self.build(success=False)
        artifact.unlink()
        artifact.symlink_to(Path(__file__).resolve())
        self.build(success=False)
        artifact.unlink()
        artifact.write_bytes(b"test")
        (directory / ".env").touch()
        self.build(success=False)
        (directory / ".env").unlink()
        directory.rename(self.input / "<invalid>")
        self.build(success=False)
        self.assertFalse(self.site.parent.exists())


if __name__ == "__main__":
    unittest.main()
