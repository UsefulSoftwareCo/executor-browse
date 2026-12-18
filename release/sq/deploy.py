"""Trusted release host. Only read staged files as data, never run downloaded code."""

import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import sys
import time
from urllib.request import Request, urlopen
import zipfile

import publish
from stage import ASSETS
from version import git, release_at, STABLE

REPO = "UsefulSoftwareCo/executor-browse"
REPO_ID = 1500883123
WORKFLOW = ".github/workflows/release.yml"
PUBLIC = "https://executor.sh/browse/"
LEGACY = "https://squishy.software/sq/"
LIMIT = 256 * 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def fetch(url, limit=1024 * 1024):
    with urlopen(Request(url, headers={"User-Agent": "Executor Browse release verification"}),
                 timeout=90) as response:
        require(response.status == 200 and response.url == url, "unexpected response")
        data = response.read(limit + 1)
        require(len(data) <= limit, "response too large")
        return data


def github(path, binary=False):
    # gh handles the signed artifact redirect without forwarding its token.
    data = subprocess.check_output(["gh", "api", f"repos/{REPO}/actions/{path}"], timeout=180)
    return data if binary else json.loads(data)


def main_revision():
    git("fetch", "--quiet", "--no-tags", f"https://github.com/{REPO}.git", "main:refs/heads/main")
    return release_at("refs/heads/main")


def eligible(run, heads):
    return (run["event"] == "push" and run["head_branch"] == "main"
            and run["head_sha"] in heads and run["path"] == WORKFLOW
            and run["repository"]["id"] == (run.get("head_repository") or {}).get("id") == REPO_ID
            and run["status"] == "completed" and run["conclusion"] == "success")


def artifact(run_id):
    items = github(f"runs/{run_id}/artifacts?name=release-site")
    require(items["total_count"] == 1, "expected exactly one staged release")
    item, = items["artifacts"]
    require(not item["expired"] and 0 < item["size_in_bytes"] <= LIMIT, "invalid artifact")
    blob = github(f'artifacts/{item["id"]}/zip', binary=True)
    require(item["digest"] == "sha256:" + hashlib.sha256(blob).hexdigest(), "artifact digest mismatch")
    return blob


def unpack(blob, version, installer):
    require(re.fullmatch(STABLE, version), "invalid release version")
    names = {"install", "stable.txt", *(f"{version}/{name}" for name in (*ASSETS, "SHA256SUMS"))}
    with zipfile.ZipFile(io.BytesIO(blob)) as archive, tempfile.TemporaryDirectory() as tmp:
        require(len(archive.namelist()) == len(names) and set(archive.namelist()) == names,
                "unexpected release files")
        require(sum(item.file_size for item in archive.infolist()) <= LIMIT, "release too large")
        root = Path(tmp)
        (root / version).mkdir()
        for name in names:
            (root / name).write_bytes(archive.read(name))
        files = publish.read_site(root)
        require(files["stable.txt"] == (version + "\n").encode(), "incorrect stable version")
        require(files["install"] == installer, "installer differs from source")
        return files


def stable():
    return fetch(LEGACY + "stable.txt").decode("ascii").strip()


def verify(files, previous):
    for root in (LEGACY, PUBLIC + "sq/"):
        for name, data in files.items():
            require(fetch(root + name, len(data)) == data, f"live mismatch for {root}{name}")
        require(fetch(root + previous + "/SHA256SUMS") == fetch(LEGACY + previous + "/SHA256SUMS"),
                "previous release unavailable")
    require(fetch(PUBLIC + "install") == files["install"], "public installer mismatch")


def save(path, obj):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(obj, indent=2) + "\n")
    temp.replace(path)


def deploy(state, revision, version, files, token):
    history = state["prefixes"]
    last = state["version"]
    require(tuple(map(int, version.split("."))) > tuple(map(int, last.split(".")))
            and version not in history, "refusing to replace or downgrade a release")
    pending = Path("pending.json")
    current = stable()
    if current == last:
        require(main_revision() == (revision, version), "newer CLI changes on main")
        prefix = f"sq/releases/{secrets.token_hex(16)}/"
        save(pending, dict(revision=revision, version=version, prefix=prefix))

        def guard():
            require(main_revision() == (revision, version) and stable() == last,
                    "release changed during upload")

        publish.publish(files, token, previous=history, prefix=prefix, before_promote=guard)
    else:
        # A previous invocation may have exited after switching the Worker.
        require(current == version and pending.exists(), "live version differs from release state")
        record = json.loads(pending.read_text())
        require((record["revision"], record["version"]) == (revision, version),
                "unrecognized live release")
        prefix = record["prefix"]
    for attempt in range(5):
        try:
            verify(files, last)
            break
        except (OSError, ValueError):
            if attempt == 4:
                raise
            time.sleep(5 * (attempt + 1))
    save(Path("published.json"), dict(revision=revision, version=version,
                                     prefixes={**history, version: prefix}))
    pending.unlink(missing_ok=True)
    Path("candidate.zip").unlink(missing_ok=True)
    print(f"Verified sq {version} from {revision}")


def candidate(revision):
    # A push may end with a docs commit. Its build is valid only while the CLI inputs match.
    runs = github("workflows/release.yml/runs?event=push&branch=main&per_page=50")
    heads = set(git("rev-list", "--first-parent", f"{revision}..refs/heads/main").splitlines())
    heads.add(revision)
    for run in runs["workflow_runs"]:
        if eligible(run, heads):
            return run["id"]
    return None


def run(check_only=True, probe=False):
    # Keep the vault credential out of all git and GitHub subprocesses.
    token = os.environ.pop("CLOUDFLARE_API_TOKEN", None)
    state = json.loads(Path("published.json").read_text())
    revision, version = main_revision()
    pending = Path("pending.json")
    archive = Path("candidate.zip")
    recovering = pending.exists() and stable() != state["version"]
    if recovering:
        record = json.loads(pending.read_text())
        revision, version = record["revision"], record["version"]
        if probe:
            return True
        blob = archive.read_bytes()
    else:
        if revision == state["revision"]:
            print(f"sq {version} is current")
            return
        run_id = candidate(revision)
        if not run_id:
            print(f"No successful main build for {revision}")
            return
        if probe:
            return True
        blob = artifact(run_id)
    installer = subprocess.check_output(["git", "show", revision + ":release/sq/install"])
    files = unpack(blob, version, installer)
    if check_only:
        print(f"Validated sq {version} from {revision}")
        return
    require(token, "missing deployment credential")
    if not recovering:
        temp = archive.with_suffix(".tmp")
        temp.write_bytes(blob)
        temp.replace(archive)
    deploy(state, revision, version, files, token)


if __name__ == "__main__":
    if sys.argv[1:] == ["--ready"]:
        sys.exit(0 if run(probe=True) else 1)
    require(sys.argv[1:] in ([], ["--publish"]), "expected --publish or no arguments")
    run(check_only=len(sys.argv) == 1)
