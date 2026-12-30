"""A site's IndexedDB on two devices, with a real desktop browser on each.

Usage: python3 tests/site-databases-browser.py target/debug/sq /path/to/unpackaged/chrome [older sq]

The browsers have no network, and all data is made up. With an older sq, one device runs it, first
the one that has the database and then the other. Only what still has to work is checked.
"""
import json
from pathlib import Path
import re
import signal
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browsers import Browser, has_database, settled
from devices import Device, pair

SQ, CHROME = (Path(arg).resolve() for arg in sys.argv[1:3])
OLDER = Path(sys.argv[3]).resolve() if len(sys.argv) > 3 else None
APP = "app.test"
# Writes one number to two records at a time. A torn copy would hold two different ones.
WRITER = """new Promise((done, fail) => {
  const open = indexedDB.open("app", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("kv");
  open.onerror = () => fail(open.error);
  open.onsuccess = () => {
    let n = 0;
    window.writes = 0;
    window.writing = setInterval(() => {
      try {
        const write = open.result.transaction("kv", "readwrite");
        write.objectStore("kv").put(++n, "one");
        write.objectStore("kv").put(n, "two");
        write.oncomplete = () => { window.writes = n; };
      } catch (error) { clearInterval(window.writing); window.closed = true; }
    }, 20);
    done();
  };
})"""
LARGE = """new Promise((done, fail) => {
  const open = indexedDB.open("app", 1);
  open.onerror = () => fail(open.error);
  open.onsuccess = () => {
    const write = open.result.transaction("kv", "readwrite", {durability: "strict"});
    for (let n = 0; n < 200; n++) {
      const bytes = new Uint8Array(65536);
      crypto.getRandomValues(bytes);
      write.objectStore("kv").put(bytes, "file " + n);
    }
    write.objectStore("kv").put("large", "v");
    write.oncomplete = () => { open.result.close(); done(); };
    write.onerror = () => fail(write.error);
  };
})"""
VALUE = """new Promise((done, fail) => {
  const open = indexedDB.open("app");
  open.onerror = () => fail(open.error);
  open.onsuccess = () => {
    const kv = open.result.transaction("kv").objectStore("kv");
    const value = kv.get("v"), count = kv.count();
    count.onsuccess = () => { open.result.close(); done([value.result ?? null, count.result]); };
  };
})"""


def reads(browser, value, timeout=60):
    """Looks every few seconds: a browser applies a database once no page of the site comes or goes."""
    browser.device.wait(lambda: time.sleep(3) or browser.database(APP) == value,
                        f"the database is not {value}", timeout)


def halfway(device):
    """Whether some of the files this device waits for are here, and some are not."""
    progress = json.dumps(device.api("GET", "/v1/sync/progress"))
    needed, verified = (max(map(int, re.findall(rf'"{name}": (\d+)', progress)), default=0)
                        for name in ("bytesNeeded", "bytesVerified"))
    return needed / 20 < verified < needed * 0.9


def linked(device, on):
    device.api("POST", "/v1/hosting/enabled", {"enabled": on})


def with_older(here, there):
    """Sign-ins from `here`, which has a database, and back. An older sq does not send its own
    browser's sign-ins for a site whose database it lacks, so those are not expected."""
    here.sign_in(APP, "one")
    here.save_database(APP, "saved here")
    there.sees(APP, "one")
    here.device.wait(lambda: has_database(here.device, APP), "no database", 40)
    settled(here, there)
    if there.device.binary == SQ:
        there.sign_in(APP, "two")
        here.sees(APP, "two")
    here.sign_in(APP, "three")
    there.sees(APP, "three")
    settled(here, there)
    assert here.session(APP) == "three" and here.database(APP) == ["saved here"]


def start(root, *binaries):
    devices = [Device(root, name, sq, app=False) for name, sq in zip(("laptop", "desk"), binaries)]
    pair(*devices)
    return devices, [Browser(device, CHROME) for device in devices]


def stop(*running):
    for r in running:
        if r.process.poll() is None:
            r.process.kill()
            r.process.wait()


if OLDER:
    for binaries, where in (((OLDER, SQ), "with"), ((SQ, OLDER), "without")):
        with tempfile.TemporaryDirectory() as root:
            devices, browsers = start(root, *binaries)
            try:
                with_older(*browsers)
                print(f"ok: an older sq on the device {where} the database: no sign-in or database is lost")
            finally:
                stop(*browsers, *devices)
    sys.exit()

with tempfile.TemporaryDirectory() as root:
    devices, browsers = start(root, SQ, SQ)
    try:
        laptop, desk = browsers
        laptop.sign_in(APP, "one")
        laptop.save_database(APP, "from laptop")
        desk.sees(APP, "one")
        reads(desk, ["from laptop"])
        print("ok: a database arrives with its sign-in")
        desk.save_database(APP, "from desk")
        reads(laptop, ["from desk"])
        desk.sign_in(APP, "two")
        laptop.sees(APP, "two")
        print("ok: a change and a new sign-in go back")

        for device in devices:
            linked(device, False)
        laptop.save_database(APP, "written here")
        laptop.sign_in(APP, "here")
        desk.save_database(APP, "written there")
        desk.sign_in(APP, "there")
        time.sleep(6)
        for device in devices:
            linked(device, True)
        pairs = {"here": ["written here"], "there": ["written there"]}
        settled(laptop, desk)
        laptop.device.wait(
            lambda: laptop.session(APP) == desk.session(APP)
            and laptop.database(APP) == desk.database(APP) == pairs[laptop.session(APP)]
            or time.sleep(0.5), "both sides did not settle on one version", 60)
        kept = [c for d in devices for c in d.api("GET", "/v1/conflicts")["conflicts"]]
        assert kept, "the other version is gone"
        print("ok: when both change, one wins whole and the other is kept as a conflict")

        target, page = laptop.open_page(APP)
        laptop.run(page, WRITER)
        for n in range(4):
            time.sleep(1.5)
            desk.sign_in(APP, f"busy {n}")
        laptop.device.wait(lambda: laptop.run(page, "window.writes") > 50
                           or laptop.run(page, "!!window.closed"), "no writes", 30)
        laptop.run(page, "clearInterval(window.writing)")
        written = laptop.run(page, "window.writes")
        laptop.call("Target.closeTarget", targetId=target)
        settled(laptop, desk)

        def same():
            here, there = laptop.database(APP), desk.database(APP)
            for found in (here, there):
                numbers = [v for v in found if isinstance(v, int)]
                assert len(set(numbers)) <= 1, found
            return here == there or time.sleep(2)
        laptop.device.wait(same, "the databases differ", 60)
        for browser in browsers:
            saved = [v for v in browser.database(APP) if isinstance(v, int)]
            assert saved and saved[0] >= written, f"lost writes: {saved} after {written}"
        print("ok: a database that is written while it syncs keeps every write, never torn")

        before = desk.on_page(APP, VALUE)
        laptop.on_page(APP, LARGE)
        started, whole = time.monotonic(), laptop.on_page(APP, VALUE)
        while not halfway(desk.device):
            assert time.monotonic() < started + 60, "no transfer was seen halfway"
        laptop.device.process.send_signal(signal.SIGKILL)
        laptop.device.process.wait()
        for _ in range(4):
            found = desk.on_page(APP, VALUE)
            assert found in (before, whole), (found, before, whole)
            time.sleep(1)
        print("ok: a transfer cut off halfway shows", "nothing new" if found == before else "all of it")
        laptop.device.start()
        desk.device.wait(lambda: desk.on_page(APP, VALUE) == whole or time.sleep(1),
                         "the rest never came", 90)
        print("ok: it finishes after a restart")
    finally:
        stop(*browsers, *devices)
