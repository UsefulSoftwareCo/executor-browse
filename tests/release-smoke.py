"""Install a staged release on loopback or verify its published copy, in a fresh home."""
import argparse
import contextlib
import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
from threading import Thread


@contextlib.contextmanager
def site(root):
    if not root:
        yield "https://executor.sh/browse/sq"
        return
    handler = functools.partial(SimpleHTTPRequestHandler, directory=str(root))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield "http://127.0.0.1:%d" % server.server_port
        finally:
            server.shutdown()
            thread.join()


def smoke(base, home, public):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = str(listener.getsockname()[1])
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", SHELL="/bin/bash",
               SQUISHY_P2P_LOOPBACK="1", TOKIO_WORKER_THREADS="2")
    if not public:
        env["SQUISHY_RELEASE_BASE"] = base
    binary = home / ".local/bin/sq"

    def run(*args, **kwargs):
        return subprocess.run(args, env=env, cwd=home, check=True, timeout=120,
                              text=True, stdout=subprocess.PIPE, **kwargs).stdout

    try:
        installer = "https://executor.sh/browse/install" if public else base + "/install"
        script = run("curl", "-fsSL", installer)
        result = run("bash", "-s", "--", "--port", port, "--agent", "codex", input=script)
        assert "Executor Browse is running" in result
        config = (home / ".codex/config.toml").read_text()
        assert "[mcp_servers.executor-browse]" in config and "squishy" not in config
        assert "Executor Browse PATH" in (home / ".bashrc").read_text()
        help_text = run(binary, "--help")
        assert help_text.startswith("Executor Browse ") and "squishy" not in help_text.lower()
        assert json.loads(run(binary, "--port", port, "status"))["ok"]
        health = json.loads(run("curl", "-fsS", f"http://127.0.0.1:{port}/v1/health"))
        assert health == {"ok": True, "protocolVersion": 1, "authRequired": True}, health
        run(binary, "stop")
        request = json.dumps({"jsonrpc":"2.0","id":1,"method":"tools/call",
                              "params":{"name":"browser_status","arguments":{}}})
        reply = json.loads(run(binary, "--port", port, "mcp", input=request + "\n"))
        assert reply["result"]["structuredContent"]["ok"], reply
        init = json.dumps({"jsonrpc":"2.0","id":2,"method":"initialize"})
        info = json.loads(run(binary, "--port", port, "mcp", input=init + "\n"))["result"]["serverInfo"]
        assert info["name"] == "executor-browse" and info["title"] == "Executor Browse", info
        if public:
            assert "up to date" in run(binary, "update")
        print(run(binary, "--version").strip(), "install, CLI, restart and MCP passed")
    finally:
        if binary.exists():
            run(binary, "uninstall")
    assert "executor-browse" not in (home / ".codex/config.toml").read_text()
    assert not binary.exists()
    assert not (home / ".local/share/squishy/service.json").exists()
    assert not (home / ".bashrc").exists()
    print("Uninstall passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--site", type=Path)
    mode.add_argument("--public", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="sq smoke ") as home, site(args.site) as base:
        # On macOS /tmp is a symlink. SQLite opens the profile with SQLITE_OPEN_NOFOLLOW.
        smoke(base, Path(home).resolve(), args.public)
