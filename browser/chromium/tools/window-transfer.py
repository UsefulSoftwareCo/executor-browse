#!/usr/bin/env python3
"""Time native window handoff in a disposable Executor Browse profile on loopback.

Run window-transfer.py /path/to/browser [--rounds 3] [--warm 2] [-- FLAGS...].
Each round opens a fresh window, moves two live drafts there and back, then
repeats the trip --warm times using a reusable OS Mode window. Use --warm 0
to test normal windows that close with their last tab.

RESULT values are cumulative milliseconds from the first move. "ready" is
the first inline script's window.getState reply in a minimal shell. "visible"
and "returned" require both drafts to report visible in sequence and retain
their identity and selection. These are not compositor paint timestamps.
"""

import argparse
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from urllib.parse import urlsplit

PAGE = r"""<!doctype html><title>Draft</title>
<style>body{background:#202632;color:white;font:16px system-ui}textarea{width:90%;height:70px}</style>
<label>Window transfer test<br><textarea></textarea></label>
<script>
const nonce = crypto.randomUUID(),
  field = document.querySelector("textarea");
field.value = "Unsaved " + nonce;
field.setSelectionRange(2, 6);
const bus = new BroadcastChannel("transfer");
bus.onmessage = ({ data }) => {
  if (data.inspect !== location.pathname) return;
  const reply = () =>
    bus.postMessage({
      ticket: data.ticket,
      nonce,
      draft: field.value,
      start: field.selectionStart,
      end: field.selectionEnd,
      bridge: !!window.__malleableShell,
    });
  if (!document.hidden) reply();
  else
    document.addEventListener("visibilitychange", function visible() {
      if (!document.hidden) {
        document.removeEventListener("visibilitychange", visible);
        reply();
      }
    });
};
document.title = nonce;
</script>"""

SHELL = r"""<!doctype html><meta charset="utf-8"><title>Window handoff</title>
<style>body{margin:8px;background:#202632;color:white;font:15px system-ui}</style>
<body>Testing window handoff
<script>
const now = () => performance.timeOrigin + performance.now();
const child = location.pathname === "/child",
  query = new URLSearchParams(location.search);
const report = (event, info = {}) => fetch("/event", { method: "POST", body: JSON.stringify([event, info]) });
const check = (ok, msg) => {
  if (!ok) throw Error(msg);
};
const call = (method, p = {}) =>
  window.__malleableShell.invoke(method, p).catch((e) => {
    throw Error(method + " " + JSON.stringify(p) + " " + e);
  });
const fail = (e) => report("error", String(e) + " " + e.stack);
const bus = new BroadcastChannel("transfer");
function listen(test) {
  return new Promise((resolve) => {
    function got({ data }) {
      if (test(data)) {
        bus.removeEventListener("message", got);
        resolve(data);
      }
    }
    bus.addEventListener("message", got);
  });
}
async function send(data) {
  const ticket = crypto.randomUUID(),
    response = listen((x) => x.ticket === ticket);
  bus.postMessage({ ...data, ticket });
  return response;
}
async function show(tabId) {
  await call("tabs.focus", { tabId });
  await call("shell.setLayout", {
    panes: [
      {
        tabId,
        windowId: "test",
        bounds: { x: 5, y: 38, width: 410, height: 160 },
        visible: true,
        zIndex: 1,
        cornerRadius: 0,
        shadow: false,
      },
    ],
    overlayRects: [],
  });
}
function loaded(id) {
  return new Promise((resolve, reject) => {
    async function update() {
      const tab = (await call("tabs.list")).find((t) => t.id === id);
      if (tab?.title.length === 36) {
        stop();
        resolve(tab);
      }
    }
    const stop = window.__malleableShell.subscribe(() => update().catch(reject));
    update().catch(reject);
  });
}
async function inspect(tab) {
  const r = await send({ inspect: new URL(tab.url).pathname });
  check(
    !r.bridge && r.nonce === tab.title && r.draft === "Unsaved " + tab.title && r.start === 2 && r.end === 6,
    "Document, bridge isolation or selection changed",
  );
}
async function run() {
  const state = await call("window.getState");
  if (child) {
    const at = now();
    bus.addEventListener("message", ({ data }) => {
      if (data.child !== state.windowId) return;
      const job = data.show ? show(data.show) : call("tabs.focus", { tabId: data.focus });
      job.then(() => bus.postMessage({ ticket: data.ticket })).catch(fail);
    });
    bus.postMessage({ ready: state.windowId, at });
    return;
  }
  const home = state.windowId,
    tabs = [];
  const windows = [home];
  for (const path of ["/draft-a", "/draft-b"]) {
    const t = await call("tabs.create", { url: location.origin + path, active: true });
    await show(t.id);
    const tab = await loaded(t.id);
    await inspect(tab);
    tabs.push(tab);
  }
  for (let i = 0; i < ROUNDS; i++) {
    const ready = listen((x) => x.ready);
    const start = now();
    const dest = await call("window.create", {
      tabId: tabs[0].id,
      shellUrl: location.origin + "/child",
      bounds: { x: 610, y: 80, width: 450, height: 270 },
    });
    const created = now() - start;
    const childReady = await ready;
    check(childReady.ready === dest.windowId, "Unexpected destination");
    const child = dest.windowId;
    windows.push(child);

    async function verify(target) {
      const all = await call("tabs.list", { allWindows: true });
      const moved = all.filter((x) => tabs.some((t) => t.id === x.id));
      check(
        moved.length === 2 &&
          moved.every(
            (t, i) =>
              t.windowId === target &&
              t.id === tabs[i].id &&
              t.contextId === tabs[i].contextId &&
              t.active === (i === 1),
          ),
        "Tab order, selection or context changed",
      );
      for (const tab of tabs) {
        if (target === home) await show(tab.id);
        else await send({ child, show: tab.id });
        await inspect(tab);
      }
    }
    for (let j = 0; j <= WARM; j++) {
      const t = j ? now() : start;
      if (j) await call("tabs.attach", { tabId: tabs[0].id, targetWindowId: child });
      await call("tabs.attach", { tabId: tabs[1].id, targetWindowId: child });
      if (j) await call("tabs.focus", { tabId: tabs[1].id });
      const attached = now() - t;
      await verify(child);
      const visible = now() - t;
      for (const tab of tabs) await call("tabs.attach", { tabId: tab.id, targetWindowId: home });
      if (WARM) await send({ child, focus: tabs[1].id });
      else await call("tabs.focus", { tabId: tabs[1].id });
      await verify(home);
      check((await call("window.getState")).focused, "Desktop did not regain focus");
      const returned = now() - t;
      if (!WARM) {
        const deadline = now() + 5000;
        while ((await call("window.list")).some((w) => w.windowId === child)) {
          check(now() < deadline, "Empty child window did not close");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      await report("result", {
        round: i + 1,
        reused: j,
        ...(j ? {} : { created, ready: childReady.at - t }),
        attached,
        visible,
        returned,
      });
    }
  }
  await report("pass", windows);
}
if (!query.has("layer")) run().catch(fail);
else
  Promise.resolve()
    .then(() => call("window.getState"))
    .then((s) => report("overlayReady", s.windowId))
    .catch(fail);
</script>"""


def benchmark(exe, rounds, warm, flags):
    done = threading.Event()
    events = []
    lock = threading.Lock()
    expected = set()
    overlays = set()

    def record(event, details=None):
        with lock:
            events.append(event)
            if event == "overlayReady":
                overlays.add(details)
            if event == "pass":
                expected.update(details)
            if event == "result":
                print(
                    "RESULT",
                    json.dumps({k: round(v) for k, v in details.items()}),
                    flush=True,
                )
            if event == "error":
                print(details, flush=True)
                done.set()
            elif expected and overlays == expected:
                done.set()

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            path = urlsplit(self.path).path
            if path in ("/", "/child"):
                body = SHELL.replace("ROUNDS", str(rounds)).replace("WARM", str(warm))
            elif path in ("/draft-a", "/draft-b"):
                record("draft", path)
                body = PAGE
            else:
                body = ""
            data = body.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            self.send_response(204)
            record(*payload)
            self.end_headers()

    with (
        http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server,
        tempfile.TemporaryDirectory() as tmp,
    ):
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith(("MALLEABLE_", "EXECUTOR_", "SQUISHY_", "BROWSER_"))
        }
        env["HOME"] = tmp
        env["XDG_DATA_HOME"] = tmp + "/data"
        env["MALLEABLE_CONFIG"] = tmp + "/no-config.json"
        with tempfile.TemporaryFile() as log:
            args = [
                exe,
                "--user-data-dir=" + tmp + "/profile",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-sync",
                "--use-mock-keychain",
                f"--malleable-shell=http://127.0.0.1:{server.server_port}/",
                *(["--malleable-os-mode"] if warm else []),
                "--window-size=450,270",
                "--window-position=80,80",
                *flags,
                "about:blank",
            ]
            proc = subprocess.Popen(
                args, env=env, stdout=log, stderr=log, stdin=subprocess.DEVNULL
            )
            print("PID", proc.pid, flush=True)
            try:
                threading.Thread(
                    target=lambda: (proc.wait(), done.set()), daemon=True
                ).start()
                finished = done.wait(30 + rounds * (25 + warm * 5))
                if (
                    not finished
                    or "pass" not in events
                    or "error" in events
                    or len(expected) != rounds + 1
                    or overlays != expected
                ):
                    log.seek(0)
                    print(
                        "".join(
                            x
                            for x in log.read()
                            .decode(errors="replace")
                            .splitlines(True)
                            if "FATAL" in x or "CONSOLE" in x
                        )[-1200:]
                    )
                    raise RuntimeError("Transfer failed or timed out")
                if events.count("result") != rounds * (warm + 1):
                    raise RuntimeError("Missing transfer measurements")
                if events.count("draft") != 2:
                    raise RuntimeError("Unexpected navigation")
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
                server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("exe", type=Path)
    parser.add_argument("--rounds", type=int, default=2)
    parser.add_argument("--warm", type=int, default=1)
    split = sys.argv.index("--") if "--" in sys.argv else len(sys.argv)
    opts = parser.parse_args(sys.argv[1:split])
    if opts.rounds < 1 or opts.warm < 0:
        parser.error("--rounds must be positive and --warm nonnegative")
    flags = sys.argv[split + 1 :]
    if any(arg.startswith(("--user-data-dir", "--malleable-shell")) for arg in flags):
        parser.error("the fixture supplies its own profile and shell")
    benchmark(opts.exe.resolve(), opts.rounds, opts.warm, flags)
