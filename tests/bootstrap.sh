#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Serve a complete fake release on an ephemeral loopback port.
exec python3 -I - "$BASH" <<'PY'
import hashlib
import http.server
import os
from pathlib import Path
import pty
import shutil
import subprocess
import sys
import tempfile
import threading

script = Path("release/sq/install").read_bytes()
assert b"curl -fsSL https://executor.sh/browse/install" in script
assert b"${SQUISHY_RELEASE_BASE-https://executor.sh/browse/sq}" in script
binary = b'''#!/bin/sh
printf '%s\\0' "$@" > "$HOME/args"
if [ -t 0 ]; then echo tty > "$HOME/tty"; fi
exit "$INSTALL_STATUS"
'''
digest = hashlib.sha256(binary).hexdigest()
targets = {
    ("Linux", "x86_64"): "sq-linux-x64",
    ("Linux", "aarch64"): "sq-linux-arm64",
    ("Darwin", "arm64"): "sq-darwin-arm64",
    ("Darwin", "x86_64"): "sq-darwin-x64",
}
manifest = "".join(f"{digest}  {name}\n" for name in targets.values()).encode()
stable = "/sq/stable.txt"
sums = "/sq/1.2.3/SHA256SUMS"
asset = "/sq/1.2.3/sq-linux-x64"
files = {stable: b"1.2.3\n", sums: manifest,
         **{f"/sq/1.2.3/{name}": binary for name in targets.values()}}
requests = []

class Release(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        requests.append(self.path)
        body = files.get(self.path)
        if self.path == "/redirect/stable.txt":
            self.send_response(302)
            self.send_header("Location", base + "/stable.txt")
            self.end_headers()
        elif body is None:
            self.send_error(404)
        else:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(body)

    def log_message(self, *args):
        pass

with http.server.HTTPServer(("127.0.0.1", 0), Release) as server, tempfile.TemporaryDirectory(prefix="sq test ") as root:
    base = f"http://127.0.0.1:{server.server_port}/sq"
    threading.Thread(target=server.serve_forever, daemon=True).start()
    tools = Path(root, "bin")
    tools.mkdir()
    uname = tools / "uname"
    uname.write_text('#!/bin/sh\ncase "$1" in -s) echo "$OS";; -m) echo "$ARCH";; *) exit 1;; esac\n')
    uname.chmod(0o700)
    checksum = "shasum" if shutil.which("shasum") else "sha256sum"
    for tool in ("curl", "mktemp", "cmp", "tr", "awk", "chmod", "rm", checksum):
        (tools / tool).symlink_to(shutil.which(tool))

    def run(*args, platform=("Linux", "x86_64"), url=base, fails=False, status=0, tty=False):
        requests.clear()
        with tempfile.TemporaryDirectory(dir=root) as home:
            tmp = Path(home, "tmp dir")
            tmp.mkdir()
            env = dict(HOME=home, TMPDIR=str(tmp), PATH=str(tools), OS=platform[0],
                       ARCH=platform[1], INSTALL_STATUS=str(status), SQUISHY_RELEASE_BASE=url)
            cmd = [sys.argv[1], "-s", "--", *args]
            if tty:
                reader, writer = os.pipe()
                pid, fd = pty.fork()
                if pid == 0:
                    os.close(writer)
                    os.dup2(reader, 0)
                    os.execve(cmd[0], cmd, env)
                os.close(reader)
                with os.fdopen(writer, "wb") as stream:
                    stream.write(script)
                _, result = os.waitpid(pid, 0)
                os.close(fd)
                assert result == 0, result
            else:
                proc = subprocess.run(cmd, input=script, env=env, capture_output=True, timeout=10)
                if fails:
                    assert proc.returncode > 0 and b"Executor Browse installer:" in proc.stderr, proc
                else:
                    assert proc.returncode == status, proc
            assert not list(tmp.iterdir()), list(tmp.iterdir())
            assert Path(home, "tty").exists() == tty
            record = Path(home, "args")
            if fails:
                assert not record.exists(), record.read_bytes()
                return proc
            else:
                return record.read_bytes()

    for platform, name in targets.items():
        assert run(platform=platform) == b"install\0"
        assert requests == [stable, sums, f"/sq/1.2.3/{name}"], requests
    (tools / checksum).unlink()
    run(fails=True)
    assert requests == [stable, sums, asset]
    (tools / checksum).symlink_to(shutil.which(checksum))
    if checksum == "shasum" and shutil.which("sha256sum"):
        (tools / "sha256sum").symlink_to(shutil.which("sha256sum"))
    assert run("--headless", "--version", "1.2.3", "--agent", "codex", "--agent", "a b", "*", "",
               url=base + "/", status=23) == b"install\0--headless\0--agent\0codex\0--agent\0a b\0*\0\0"
    assert requests == [sums, asset]
    # One command installs and pairs: --join reaches sq install unchanged, in either form.
    code = "sq-pair:eyJub2RlSWQiOiJhYmMifQ"
    assert run("--headless", "--join", code) == b"install\0--headless\0--join\0" + code.encode() + b"\0"
    assert requests == [stable, sums, asset], requests
    assert run("--join=" + code, "--agent", "none") == (
        b"install\0--join\0" + code.encode() + b"\0--agent\0none\0")
    assert run("--version", "1.2.3", "--join", code) == b"install\0--join\0" + code.encode() + b"\0"
    assert requests == [sums, asset], requests
    files[stable] = b"1.2.3"
    assert run() == b"install\0"
    files[stable] = b"1.2.3\n"
    assert run("--version=1.2.3") == b"install\0"
    assert requests == [sums, asset]
    assert run(tty=True) == b"install\0"

    for args in [("--version",), ("--version=",), ("--version", "../bad"),
                 ("--version", "1.2.3", "--version", "1.2.3"),
                 ("--join",), ("--join=",), ("--join", "sq-pair:"), ("--join", "pair:secret-code"),
                 ("--join", "--headless"), ("--headless", "--join=secret-code")]:
        proc = run(*args, fails=True)
        assert not requests, requests
        assert b"secret-code" not in proc.stderr, proc.stderr
    for platform in [("Darwin", "i386"), ("FreeBSD", "arm64")]:
        run(platform=platform, fails=True)
        assert not requests, requests
    run(url=base.replace("/sq", "/redirect"), fails=True)
    assert requests == ["/redirect/stable.txt"], requests
    port = server.server_port
    for url in [f"http://example.invalid@127.0.0.1:{port}/sq", f"http://127.0.0.1@127.0.0.1:{port}/sq",
                f"http://localhost.bad@127.0.0.1:{port}/sq", "file:///tmp"]:
        run(url=url, fails=True)
        assert not requests, requests

    for path, cases in [
        (stable, [None, b"1.2.3\n2.0.0", b"1.2.3\n\n", b"1.2.3\x00", b"1.2.3/../4.5.6", b"01.2.3", b"1.2.3-rc.1", b""]),
        (sums, [None, b"", manifest * 2, manifest.replace(b"  ", b" "),
                manifest.replace(b"sq-linux-x64", b"sq-linux-x64.bak"),
                manifest.replace(b"sq-linux-x64", b"./sq-linux-x64"),
                manifest.replace(b"sq-linux-x64", b"sq-linux-x64\x00"),
                manifest.replace(digest.encode(), digest.upper().encode()),
                manifest + b"bogus  sq-linux-x64\n"]),
        (asset, [None, binary + b"# tampered\n"]),
    ]:
        original = files[path]
        for body in cases:
            files[path] = body
            run(fails=True)
            assert requests[-1] == path, (requests, body)
        files[path] = original
    files[asset] = b""
    files[sums] = manifest.replace(digest.encode(), hashlib.sha256(b"").hexdigest().encode())
    run(fails=True)
    server.shutdown()
print("Executor Browse bootstrap tests passed")
PY
