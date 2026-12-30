"""Sites kept on one device, with a real desktop browser on each device.

Usage: python3 tests/local-sites-browser.py target/debug/sq /path/to/unpackaged/chrome

Two headless browsers, each with its own profile and its own sq. The browsers have no network, and
every sign-in is made up. The first device runs as the desktop app's companion, which keeps Google
by default. The second one keeps nothing. A packaged browser starts its own sq, so use a build
without one beside it.
"""
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browsers import Browser, has_database, settled
from devices import Device, pair

SQ, CHROME = (Path(arg).resolve() for arg in sys.argv[1:3])
GOOGLE, SHOP, NOTES = "google.com", "shop.test", "notes.test"


def signed_in(browser, **expected):
    for site, value in ((GOOGLE, expected["google"]), (SHOP, expected["shop"])):
        assert browser.session(site) == value, (browser.device.name, site, browser.session(site))


with tempfile.TemporaryDirectory() as root:
    devices, browsers = [], []
    try:
        for name in ("laptop", "desk"):
            devices.append(Device(root, name, SQ, app=name == "laptop"))
        pair(*devices)
        for device in devices:
            browsers.append(Browser(device, CHROME))
        laptop, desk = browsers

        laptop.sign_in(GOOGLE, "laptop-1")
        laptop.sign_in(SHOP, "laptop-1")
        desk.sees(SHOP, "laptop-1")
        settled(laptop, desk)
        signed_in(desk, google=None, shop="laptop-1")
        assert laptop.device.site(GOOGLE) is None and laptop.device.secrets(GOOGLE) == 0
        laptop.save_database(NOTES, "laptop-1")
        laptop.device.wait(lambda: has_database(laptop.device, NOTES), "no database", 40)
        laptop.save_database(GOOGLE, "laptop-1")
        settled(laptop, desk)
        assert not has_database(laptop.device, GOOGLE)
        print("ok: a shop sign-in syncs, a Google sign-in stays in this browser")

        desk.sign_in(GOOGLE, "desk-1")
        desk.device.sees(GOOGLE, "desk-1")
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-1")
        print("ok: Google from the other device does not replace the one here")

        laptop.device.api("POST", "/v1/hosting/local-sites", {"sites": [SHOP, NOTES]})
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-1")
        signed_in(desk, google="desk-1", shop="laptop-1")
        for site in (SHOP, NOTES):
            assert laptop.device.site(site) is None and laptop.device.secrets(site) == 0
        laptop.sign_in(SHOP, "laptop-2")
        desk.sign_in(SHOP, "desk-2")
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-2")
        signed_in(desk, google="desk-1", shop="desk-2")
        print("ok: another site can be kept, and nobody is signed out")

        laptop.stop()
        laptop.start()
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-2")
        signed_in(desk, google="desk-1", shop="desk-2")
        print("ok: it holds after the browser restarts")

        laptop.device.api("POST", "/v1/hosting/local-sites", {"google": False, "sites": []})
        for site, value in ((GOOGLE, "laptop-1"), (SHOP, "laptop-2")):
            desk.sees(site, value)
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-2")
        for site in (GOOGLE, NOTES):
            laptop.device.wait(lambda: has_database(laptop.device, site), f"no database of {site}", 40)
        print("ok: released sites sync again, and the sign-in used here wins")

        laptop.device.api("POST", "/v1/hosting/local-sites", {"google": True, "sites": [SHOP]})
        settled(laptop, desk)
        for site in (GOOGLE, SHOP):
            laptop.sign_in(site, "laptop-3")
        settled(laptop, desk)
        signed_in(desk, google="laptop-1", shop="laptop-2")
        laptop.stop()
        laptop.device.api("POST", "/v1/hosting/local-sites", {"google": False, "sites": []})
        laptop.start()
        for site in (GOOGLE, SHOP):
            desk.sees(site, "laptop-3")
        settled(laptop, desk)
        signed_in(laptop, google="laptop-3", shop="laptop-3")
        print("ok: so do sites released while the browser was closed")
    finally:
        for running in (*browsers, *devices):
            if running.process.poll() is None:
                running.process.kill()
                running.process.wait()
