"""Real headless browsers on made-up data, each with its own sq. They have no network."""
import json
import os
import subprocess
import time

from client_socket import ClientSocket

SAVE = """new Promise((done, fail) => {
  const open = indexedDB.open("app", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("kv");
  open.onerror = () => fail(open.error);
  open.onsuccess = () => {
    const write = open.result.transaction("kv", "readwrite", {durability: "strict"});
    write.objectStore("kv").put(%s, "v");
    write.onerror = () => fail(write.error);
    write.oncomplete = () => { open.result.close(); done(); };
  };
})"""
READ = """(async () => {
  const saved = await indexedDB.databases();
  if (!saved.some(({name}) => name === "app")) return null;
  return new Promise((done, fail) => {
    const open = indexedDB.open("app");
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const read = open.result.transaction("kv").objectStore("kv").getAll();
      read.onerror = () => fail(read.error);
      read.onsuccess = () => { open.result.close(); done(read.result); };
    };
  });
})()"""


class Browser:
    def __init__(self, device, chrome):
        self.device, self.chrome, self.calls = device, chrome, 0
        self.profile = device.dir / "browser"
        self.start()

    def start(self):
        port_file = self.profile / "DevToolsActivePort"
        port_file.unlink(missing_ok=True)
        flags = ["--no-sandbox"] if os.environ.get("SQUISHY_E2E_NO_SANDBOX") == "1" else []
        self.log = open(self.device.dir / "browser.log", "ab")
        self.process = subprocess.Popen(
            [self.chrome, "--headless=new", "--disable-gpu", "--no-first-run",
             "--no-default-browser-check", "--disable-background-networking",
             # Without a visible page, startup only ends after minutes, and with it file writes wait.
             "--enable-features=ImprovedStartupBestEffortDelay:StartupDelayFailsafeTimeout/2s",
             "--password-store=basic", "--use-mock-keychain", "--remote-debugging-port=0",
             "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
             f"--user-data-dir={self.profile}", "--malleable-device-role=interactive",
             f"--malleable-device-id={self.device.name}",
             f"--malleable-sync-url=http://127.0.0.1:{self.device.port}", *flags, "about:blank"],
            env=dict(HOME=str(self.device.dir), PATH="/usr/bin:/bin",
                     MALLEABLE_CONFIG=str(self.device.dir / "no-config.json"),
                     MALLEABLE_SYNC_TOKEN=self.device.token_file.read_text().strip()),
            stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log)
        deadline = time.monotonic() + 60
        while not (port_file.exists() and "\n" in port_file.read_text()):
            log = (self.device.dir / "browser.log").read_text()[-1500:]
            assert self.process.poll() is None and time.monotonic() < deadline, log
            time.sleep(0.1)
        port, path = port_file.read_text().split("\n")[:2]
        self.cdp = ClientSocket(port, path=path)

    def call(self, method, page=None, **params):
        self.calls += 1
        call = self.calls
        message = {"id": call, "method": method, "params": params}
        self.cdp.send(dict(message, sessionId=page) if page else message)
        while (reply := self.cdp.receive()).get("id") != call:
            if reply.get("method") == "Fetch.requestPaused":
                # Every page of every site is this empty one.
                self.calls += 1
                self.cdp.send({"id": self.calls, "method": "Fetch.fulfillRequest",
                               "sessionId": reply["sessionId"],
                               "params": {"requestId": reply["params"]["requestId"],
                                          "responseCode": 200, "body": ""}})
        assert "error" not in reply, reply
        return reply["result"]

    def open_page(self, site):
        """An empty page of the site: `(target, session)`."""
        target = self.call("Target.createTarget", url="about:blank")["targetId"]
        page = self.call("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        self.call("Fetch.enable", page)
        self.call("Page.navigate", page, url=f"https://{site}/")
        return target, page

    def run(self, page, script):
        result = self.call("Runtime.evaluate", page, awaitPromise=True, returnByValue=True,
                           expression=script)
        assert "exceptionDetails" not in result, result
        return result["result"].get("value")

    def on_page(self, site, script):
        target, page = self.open_page(site)
        value = self.run(page, script)
        self.call("Target.closeTarget", targetId=target)
        return value

    def save_database(self, site, value):
        """A page of the site saves `value` in IndexedDB."""
        self.on_page(site, SAVE % json.dumps(value))

    def database(self, site):
        """What a page of the site finds in IndexedDB."""
        return self.on_page(site, READ)

    def stop(self):
        self.call("Browser.close")
        self.process.wait(20)
        self.log.close()

    def sign_in(self, site, value):
        self.call("Storage.setCookies", cookies=[{
            "name": "session", "value": value, "domain": "." + site, "path": "/", "secure": True,
            "httpOnly": True, "expires": time.time() + 86400}])

    def session(self, site):
        return next((c["value"] for c in self.call("Storage.getCookies")["cookies"]
                     if c["domain"] == "." + site and c["name"] == "session"), None)

    def sees(self, site, value):
        self.device.wait(lambda: self.session(site) == value, f"browser: {site} is not {value}", 40)


def settled(*browsers):
    """Everything sent before this point has arrived: a marker went from each browser to all."""
    stamp = str(time.monotonic())
    for browser in browsers:
        marker = f"marker-{browser.device.name}.test"
        browser.sign_in(marker, stamp)
        for other in browsers:
            other.sees(marker, stamp)


def has_database(device, site):
    """Whether this device's sq has the site's IndexedDB, with every file it names."""
    hashes = [f["sha256"] for origin in (device.site(site) or {}).get("origins", [])
              for f in (origin.get("nativeIndexedDb") or {}).get("files", [])]
    return bool(hashes) and not device.api("POST", "/v1/blobs/missing", {"hashes": hashes})["missing"]
