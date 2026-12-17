"""Compare an Executor Browse deployment with a local public release, without credentials."""

import argparse
from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import quote, urlsplit

SITE_ROOT = Path(__file__).resolve().parents[1]
RELEASE = Path(__file__).resolve().parents[2] / "release/browser"
sys.dont_write_bytecode = True
sys.path.insert(0, str(RELEASE))
from updater.catalog import ALPHA, FEEDS, NATIVE, verify

DOWNLOADS = json.loads(Path(__file__).with_name("downloads.json").read_text())
SITE = "squishy.software"
BROWSER = "browser." + SITE
GIT = "git." + SITE
ALIASES = [SITE + "/browser", "did:web:" + BROWSER]
TYPES = {".exe": "application/octet-stream", ".html": "text/html", ".png": "image/png", ".json": "application/json", ".md": "text/markdown",
         ".xml": "application/xml", ".deb": "application/vnd.debian.binary-package",
         ".zip": "application/zip", ".gz": "application/gzip", ".dmg": "application/x-apple-diskimage"}


def expect(actual, expected, where):
    if actual != expected:
        raise SystemExit(f"{where}: expected {expected!r}, got {actual!r}")


class Deployment:
    def __init__(self, gateway, browser):
        self.files = ["SKILL.md", ALPHA]
        if (browser / NATIVE).exists():
            self.files.insert(1, NATIVE)
        self.prefix = gateway + "/" if gateway else "https://"
        digests = []
        for page in (browser / "index.html", browser.parent / "index.html"):
            if not page.exists():
                continue
            for script in re.findall(rb"<script>(.*?)</script>", page.read_bytes(), re.S):
                digest = f"'sha256-{b64encode(hashlib.sha256(script).digest()).decode()}'"
                if digest not in digests:
                    digests.append(digest)
        self.csp = ("default-src 'none'; img-src data:; style-src 'unsafe-inline'; "
                    f"script-src {' '.join(digests)}; frame-ancestors 'none'")

    @contextmanager
    def request(self, host, path, status=200, *, mime=None, method="GET", span=None):
        url = self.prefix + host + path
        parts = urlsplit(url)
        headers = {"Accept": "*/*"}
        if span:
            headers["Range"] = "bytes=" + span
        with closing(HTTPSConnection(parts.netloc, timeout=60)) as conn:
            conn.request(method, parts.path + ("?" + parts.query if parts.query else ""), headers=headers)
            with conn.getresponse() as response:
                expect(response.status, status, f"{method} {url}")
                for key, value in [("Content-Security-Policy", self.csp), ("X-Content-Type-Options", "nosniff"),
                                   ("Access-Control-Allow-Origin", "*")]:
                    expect(response.headers.get(key), value, f"{url} {key}")
                if mime:
                    expect(response.headers.get_content_type(), mime, f"{url} Content-Type")
                yield response

    def exact(self, host, path, mime, expected):
        with self.request(host, path, mime=mime) as response:
            if response.read(len(expected) + 1) != expected:
                raise SystemExit(f"{host}{path} differs from local release")

    def archive(self, path, file):
        size = file.stat().st_size
        mime = TYPES[file.suffix]
        with self.request(SITE, path, method="HEAD", mime=mime) as response:
            expect(response.headers.get("Content-Length"), str(size), path)
            expect(response.headers.get("Accept-Ranges"), "bytes", path)
            expect(response.read(), b"", path)
        start, end = size // 2, min(size // 2 + 1023, size - 1)
        with file.open("rb") as src:
            digest = hashlib.file_digest(src, "sha256").hexdigest()
            src.seek(start)
            part = src.read(end - start + 1)
        if file.name in DOWNLOADS and file.parent.parent.name == "releases":
            name = DOWNLOADS[file.name]
            url = f"/browse/releases/{file.parent.name}/{name}"
            with self.request("executor.sh", url, method="HEAD", mime=mime) as response:
                expect(response.headers.get("Content-Length"), str(size), url)
                expect(response.headers.get("Content-Disposition"), f'attachment; filename="{name}"', url)
            with self.request("executor.sh", url, 206, mime=mime, span=f"{start}-{end}") as response:
                expect(response.read(len(part) + 1), part, url)
        with self.request(SITE, path, 206, mime=mime, span=f"{start}-{end}") as response:
            expect(response.headers.get("Content-Range"), f"bytes {start}-{end}/{size}", path)
            expect(response.headers.get("Content-Length"), str(len(part)), path)
            expect(response.read(len(part) + 1), part, path)
        with self.request(SITE, path, 416, span=f"{size}-") as response:
            expect(response.headers.get("Content-Range"), f"bytes */{size}", path)
        with self.request(SITE, path, mime=mime) as response:
            sha = hashlib.sha256()
            count = 0
            while chunk := response.read(1024 * 1024):
                sha.update(chunk)
                count += len(chunk)
            expect(count, size, path)
            expect(sha.hexdigest(), digest, path)
        print(f"Verified {path} ({size} bytes)", flush=True)

    def discovery(self, identity):
        with self.request(SITE, "/browser", 301) as response:
            expect(response.headers.get("Location"), "/browser/", SITE)
        redirects = [(BROWSER, "/"), (GIT, "/")] + [(GIT, "/" + alias) for alias in ALIASES]
        for host, path in redirects:
            with self.request(host, path, 302) as response:
                expect(response.headers.get("Location"), "https://" + SITE + "/browser/", host + path)
        self.exact(SITE, "/.well-known/atproto-did", "text/plain", ("did:web:" + SITE).encode())
        for host, name in [(SITE, "publisher.json"), (BROWSER, "browser.json")]:
            self.exact(host, "/.well-known/did.json", "application/json", (identity / name).read_bytes())
        with self.request(GIT, "/.well-known/did.json", mime="application/json") as response:
            knot = json.load(response)
            expect(knot["id"], "did:web:" + GIT, GIT)
            browser = json.loads((identity / "browser.json").read_bytes())
            expect(knot["verificationMethod"][0]["publicKeyMultibase"],
                   browser["verificationMethod"][0]["publicKeyMultibase"], GIT)
        self.exact(SITE, "/xrpc/com.atproto.sync.getRecord?did=did:web:" + SITE +
                   "&collection=org.tangled.repo.declaration&rkey=browser",
                   "application/vnd.ipld.car", (identity / "publisher.car").read_bytes())

    def git(self, alias, browser):
        with tempfile.TemporaryDirectory() as work:
            env = dict(PATH=os.environ["PATH"], HOME=work, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")

            def git(*args):
                return subprocess.check_output(["git", "-c", "http.followRedirects=false", *args],
                                               cwd=work, env=env, timeout=90)

            url = self.prefix + GIT + "/" + alias
            git("clone", "--quiet", "--bare", url, "catalog")
            head = git("-C", "catalog", "rev-parse", "HEAD").decode().strip()
            expect(git("-C", "catalog", "symbolic-ref", "HEAD"), b"refs/heads/main\n", url)
            expect(git("-C", "catalog", "show-ref"), f"{head} refs/heads/main\n".encode(), url)
            git("-C", "catalog", "fetch", "--quiet", "origin", "main")
            expect(git("-C", "catalog", "rev-parse", "FETCH_HEAD"), (head + "\n").encode(), url)
            expect(git("-C", "catalog", "ls-tree", "-r", "--name-only", "HEAD"),
                   ("\n".join(self.files) + "\n").encode(), url)
            for name in self.files:
                if git("-C", "catalog", "show", "HEAD:" + name) != (browser / name).read_bytes():
                    raise SystemExit(f"Git {name} differs from local release")
            return head


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path, metavar="BASE")
    parser.add_argument("--gateway", help="Staging HTTPS origin routing /<public-hostname>/<path>")
    args = parser.parse_args()
    gateway = args.gateway
    if gateway is not None:
        url = urlsplit(gateway)
        if url.scheme != "https" or not url.hostname or url.username is not None or url.query or url.fragment:
            parser.error("--gateway must be an HTTPS URL without credentials, query or fragment")
        gateway = gateway.rstrip("/")
    site = args.base.resolve() / "site"
    identity = args.base.resolve() / "identity"
    browser = site / "browser"
    target = Deployment(gateway, browser)
    for manifest in target.files[1:]:
        verify(browser / manifest, browser / FEEDS[manifest], browser)
    target.discovery(identity)
    primary, *aliases = [alias + suffix for alias in ALIASES for suffix in ("", ".git")]
    head = target.git(primary, browser)
    subprocess.run(["node", SITE_ROOT / "tangled/src/verify.ts", head, identity, gateway or ""], check=True, timeout=90)
    target.exact("executor.sh", "/browse", "text/html", (site / "index.html").read_bytes())
    target.exact("executor.sh", "/browse?utm_source=launch", "text/html", (site / "index.html").read_bytes())
    target.exact("executor.sh", "/browse/privacy", "text/html", (site / "privacy.html").read_bytes())
    target.exact("executor.sh", "/browse/SKILL.md", "text/markdown", (browser / "SKILL.md").read_bytes())
    target.exact("executor.sh", "/browse/preview.png", "image/png", (browser / "squishy.png").read_bytes())
    target.exact("executor.sh", "/browse/executor-browse.zip", "application/zip",
                 (site / "chrome/squishy-chrome-extension.zip").read_bytes())
    target.exact(SITE, "/privacy", "text/html", (site / "privacy.html").read_bytes())
    target.exact(SITE, "/browser/", "text/html", (browser / "index.html").read_bytes())

    feeds = {"browser/" + name for name in (ALPHA, NATIVE, *FEEDS.values(), "appcast.xml")}

    def check_file(file):
        if file.is_file():
            relative = file.relative_to(site).as_posix()
            path = "/" if relative == "index.html" else "/" + quote(relative)
            if file.suffix in (".gz", ".dmg", ".deb", ".zip", ".exe"):
                target.archive(path, file)
            else:
                target.exact(SITE, path, TYPES.get(file.suffix, "application/octet-stream"), file.read_bytes())
            if relative.startswith("browser/apt/") or relative in feeds:
                url = "/browse/" + relative.removeprefix("browser/")
                mime = TYPES.get(file.suffix, "application/octet-stream")
                if file.suffix == ".deb":
                    with target.request("executor.sh", url, method="HEAD", mime=mime) as response:
                        expect(response.headers.get("Content-Length"), str(file.stat().st_size), url)
                else:
                    target.exact("executor.sh", url, mime, file.read_bytes())

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(check_file, sorted(site.rglob("*"))))
    for alias in aliases:
        expect(target.git(alias, browser), head, alias)
    print(f"Verified public files, signed feed, publisher, browser repository and Git aliases at {head}.")


if __name__ == "__main__":
    try:
        main()
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as error:
        sys.exit(str(error))
