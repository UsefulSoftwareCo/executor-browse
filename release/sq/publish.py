"""Validate a staged sq site. Add --publish to deploy it using CLOUDFLARE_API_TOKEN."""

import argparse
from contextlib import closing
import hashlib
from http.client import HTTPException, HTTPSConnection
import json
import os
from pathlib import Path
import re
import secrets
import sys

sys.dont_write_bytecode = True
from stage import ASSETS, check_file


ZONE = "squishy.software"
WORKER = "squishy-sq-releases"
ROUTE = {"pattern": ZONE + "/sq/*", "script": WORKER}
BUCKET = "squishy-public-release"
TAG = "sq-release-publisher"


def read_site(site):
    def read(name):
        check_file(site / name)
        return (site / name).read_bytes()

    if site.is_symlink():
        raise ValueError("expected a staged directory")
    files = {"install": read("install"), "stable.txt": read("stable.txt")}
    stable = files["stable.txt"].decode("ascii")
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}\n", stable):
        raise ValueError("invalid stable.txt")
    version = stable.rstrip("\n")
    release = site / version
    if release.is_symlink() or {p.name for p in site.iterdir()} != {*files, version}:
        raise ValueError("unexpected site contents")
    names = {p.name for p in release.iterdir()}
    if names - {"SHA256SUMS", *ASSETS}:
        raise ValueError("unexpected release contents")
    sums = []
    for asset in ASSETS:
        if asset in names:
            name = f"{version}/{asset}"
            files[name] = read(name)
            sums.append(f"{hashlib.sha256(files[name]).hexdigest()}  {asset}\n")
    name = f"{version}/SHA256SUMS"
    files[name] = read(name)
    if not sums or files[name] != "".join(sums).encode():
        raise ValueError("SHA256SUMS does not match staged binaries")
    return files


def content_type(name):
    if Path(name).name in ASSETS:
        return "application/octet-stream"
    return "text/plain; charset=utf-8"


HANDLER = """
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname !== host || !paths.has(url.pathname)) return new Response(null, {status: 404});
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, {status: 405, headers: {Allow: "GET, HEAD"}});
    }
    const [key, type] = paths.get(url.pathname);
    const head = request.method === "HEAD";
    const obj = head ? await env.RELEASES.head(key) : await env.RELEASES.get(key);
    if (!obj) return new Response(null, {status: 404});
    return new Response(head ? null : obj.body, {headers: {
      "Content-Type": type,
      "Content-Length": String(obj.size),
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "ETag": obj.httpEtag,
    }});
  }
};
"""


def worker_upload(prefix, files, previous=None):
    keys = {name: prefix + name for name in files}
    for version, directory in (previous or {}).items():
        if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) or not re.fullmatch(
            r"sq/releases/[0-9a-f]{32}/", directory
        ):
            raise ValueError("invalid archived release")
        for asset in (*ASSETS, "SHA256SUMS"):
            name = f"{version}/{asset}"
            if name in keys:
                raise ValueError(f"duplicate release {version}")
            keys[name] = directory + name
    paths = [("/sq/" + name, [key, content_type(name)]) for name, key in keys.items()]
    source = (
        f"const host = {json.dumps(ZONE)};\n"
        f"const paths = new Map({json.dumps(paths)});\n" + HANDLER
    )
    metadata = {
        "main_module": "worker.mjs",
        "compatibility_date": "2026-12-01",
        "tags": [TAG],
        "bindings": [{"type": "r2_bucket", "name": "RELEASES", "bucket_name": BUCKET}],
    }
    boundary = secrets.token_hex(16)
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n'
        f'Content-Type: application/json\r\n\r\n{json.dumps(metadata)}\r\n'
        f'--{boundary}\r\nContent-Disposition: form-data; name="worker.mjs"; filename="worker.mjs"\r\n'
        f'Content-Type: application/javascript+module\r\n\r\n{source}\r\n'
        f'--{boundary}--\r\n'
    )
    return body.encode(), f"multipart/form-data; boundary={boundary}"


def publish(files, token, *, previous=None, prefix=None, before_promote=None):
    def api(method, path, body=None, mime="application/json"):
        headers = {"Authorization": "Bearer " + token, "Content-Type": mime}
        with closing(HTTPSConnection("api.cloudflare.com", timeout=120)) as conn:
            conn.request(method, "/client/v4/" + path, body, headers)
            response = conn.getresponse()
            data = response.read()
        error = f"Cloudflare {method} {path} failed (HTTP {response.status})"
        if not 200 <= response.status < 300:
            raise ValueError(error)
        # R2 PUT can return a raw object response instead of the v4 envelope.
        if "/r2/buckets/" in path:
            if data.lstrip().startswith(b"{"):
                result = json.loads(data)
                if result.get("success") is False or result.get("errors"):
                    raise ValueError(error)
            return
        result = json.loads(data)
        if result.get("success") is not True or "result" not in result:
            raise ValueError(error)
        return result["result"]

    zones = api("GET", f"zones?name={ZONE}")
    if len(zones) != 1 or zones[0]["name"] != ZONE:
        raise ValueError(f"expected one zone for {ZONE}")
    zone = zones[0]
    account = f"accounts/{zone['account']['id']}"
    routes = f"zones/{zone['id']}/workers/routes"
    scripts = account + "/workers/scripts"
    script = scripts + "/" + WORKER
    routed = False
    for route in api("GET", routes):
        exact = route["pattern"] == ROUTE["pattern"]
        if exact != (route.get("script") == WORKER):
            raise ValueError(f"conflicting route: {route['pattern']}")
        routed |= exact
    for existing in api("GET", scripts):
        if existing["id"] == WORKER and TAG not in (existing.get("tags") or []):
            raise ValueError(f"refusing to replace unrelated Worker {WORKER}")

    prefix = prefix or f"sq/releases/{secrets.token_hex(16)}/"
    worker = worker_upload(prefix, files, previous)
    objects = f"{account}/r2/buckets/{BUCKET}/objects/{prefix}"
    print(f"Uploading to {BUCKET}/{prefix}", flush=True)
    for name, data in files.items():
        api("PUT", objects + name, data, content_type(name))
    if before_promote:
        before_promote()
    api("PUT", script, *worker)
    api("POST", script + "/subdomain", b'{"enabled":false,"previews_enabled":false}')
    if not routed:
        api("POST", routes, json.dumps(ROUTE).encode())
    print("Published https://executor.sh/browse/install")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--site", type=Path, required=True)
    parser.add_argument("--retain", type=Path, action="append", default=[], metavar="SITE",
                        help="Keep a previously staged version available at its pinned URLs")
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    try:
        files = read_site(args.site)
        for previous in args.retain:
            archived = read_site(previous)
            version = archived["stable.txt"].decode("ascii").strip()
            pinned = {name: data for name, data in archived.items() if name.startswith(version + "/")}
            if files.keys() & pinned.keys():
                raise ValueError(f"duplicate release {version}")
            files.update(pinned)
        if not args.publish:
            print(f"Validated {', '.join(files)} for {WORKER} at {ROUTE['pattern']}")
            return
        token = os.environ.get("CLOUDFLARE_API_TOKEN")
        if not token or not token.isascii() or not token.isprintable():
            raise ValueError("--publish requires a valid CLOUDFLARE_API_TOKEN")
        publish(files, token)
    except (OSError, HTTPException, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
