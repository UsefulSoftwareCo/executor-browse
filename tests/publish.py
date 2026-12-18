import contextlib
from email import policy
from email.parser import BytesParser
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "release" / "sq"))
import publish
import stage


ROUTES = "/client/v4/zones/zone/workers/routes"
SCRIPTS = "/client/v4/accounts/account/workers/scripts"
WORKER = SCRIPTS + "/squishy-sq-releases"
OBJECTS = "/client/v4/accounts/account/r2/buckets/squishy-public-release/objects/"
ROUTE = {"pattern": "squishy.software/sq/*", "script": "squishy-sq-releases"}
ASSETS = ("sq-darwin-arm64", "sq-linux-x64")


class PublishTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="sq publish ")
        self.addCleanup(temp.cleanup)
        source = Path(temp.name)
        self.site = source / "site"
        for name in ASSETS:
            (source / name).write_bytes(b"\x00\xff" + name.encode())
        stage.stage(source, self.site, "0.4.0", partial=True)
        self.files = {
            p.relative_to(self.site).as_posix(): p.read_bytes()
            for p in self.site.rglob("*") if p.is_file()
        }
        self.routes = [{"pattern": "squishy.software/*", "script": "squishy-distribution"}]
        self.scripts = [{"id": "squishy-distribution"}]
        self.results = {
            "/client/v4/zones?name=squishy.software": [
                {"name": "squishy.software", "id": "zone", "account": {"id": "account"}}
            ],
            ROUTES: self.routes,
            SCRIPTS: self.scripts,
        }
        self.writes = []
        self.failure = None
        self.status = 200
        connection = patch.object(publish, "HTTPSConnection")
        self.connect = connection.start()
        self.addCleanup(connection.stop)
        self.conn = self.connect.return_value
        self.conn.request.side_effect = self.request

    def request(self, method, path, body=None, headers=None):
        self.assertEqual(headers["Authorization"], "Bearer fixture")
        if method != "GET":
            self.writes.append((method, path, body, headers["Content-Type"]))
        response = self.conn.getresponse.return_value
        response.status = self.status
        response.read.return_value = json.dumps({
            "success": self.failure != path,
            "result": self.results[path] if method == "GET" else {},
        }).encode()
        if path.startswith(OBJECTS) and self.failure != path:
            response.read.return_value = b'{"size": 12}' if path.endswith("install") else b""

    def run_cli(self, *flags, token="fixture", error=None):
        env = {"CLOUDFLARE_API_TOKEN": token} if token else {}
        with patch.dict("os.environ", env, clear=True), patch.object(
            sys, "argv", ["publish.py", "--site", str(self.site), *flags]
        ), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            if error is None:
                publish.main()
            else:
                with self.assertRaises(SystemExit):
                    publish.main()
                self.assertIn(error, err.getvalue())
                self.assertNotIn("fixture", err.getvalue())

    def test_requires_explicit_publish_and_token(self):
        self.run_cli(token=None)
        self.run_cli()
        self.run_cli("--pub", error="unrecognized arguments")
        self.run_cli("--publish", token=None, error="CLOUDFLARE_API_TOKEN")
        self.connect.assert_not_called()

    def test_rejects_unsafe_or_inconsistent_site_before_network(self):
        for name, data in (("stable.txt", b"../bad\n"), ("0.4.0/sq-linux-x64", b"bad"),
                           ("0.4.0/SHA256SUMS", b"bad"), ("install", b"")):
            with self.subTest(name=name):
                (self.site / name).write_bytes(data)
                self.run_cli("--publish", error="error:")
                (self.site / name).write_bytes(self.files[name])
        (self.site / "0.4.0/private").write_bytes(b"private")
        self.run_cli("--publish", error="unexpected")
        (self.site / "0.4.0/private").unlink()
        (self.site / "install").unlink()
        (self.site / "install").symlink_to(stage.INSTALLER)
        self.run_cli("--publish", error="regular file")
        self.connect.assert_not_called()

    def test_zone_lookup_fails_closed(self):
        self.status = 403
        self.run_cli("--publish", error="HTTP 403")
        self.status = 200
        zones = self.results["/client/v4/zones?name=squishy.software"]
        zones.append(zones[0])
        self.run_cli("--publish", error="expected one zone")
        zones.clear()
        self.run_cli("--publish", error="expected one zone")
        self.assertEqual(self.writes, [])

    def test_conflicts_stop_before_upload(self):
        self.routes.append(dict(ROUTE, script="another"))
        self.run_cli("--publish", error="route")
        self.routes[-1] = dict(ROUTE, pattern="squishy.software/other/*")
        self.run_cli("--publish", error="route")
        self.routes.pop()
        self.scripts.append({"id": ROUTE["script"]})
        self.run_cli("--publish", error="Worker")
        self.assertEqual(self.writes, [])

    def test_failure_never_promotes_partial_upload(self):
        with patch.object(publish.secrets, "token_hex", return_value="abc"):
            self.failure = OBJECTS + "sq/releases/abc/0.4.0/sq-linux-x64"
            self.run_cli("--publish", error="PUT")
        self.assertTrue(self.writes)
        self.assertTrue(all(path.startswith(OBJECTS) for _, path, _, _ in self.writes))
        self.failure = WORKER
        self.run_cli("--publish", error="PUT")
        self.assertEqual(self.writes[-1][:2], ("PUT", WORKER))

    def test_retained_downloads_cannot_override_the_current_installer(self):
        old = self.site.parent / "previous"
        stage.stage(self.site.parent, old, "0.3.0", partial=True)
        (old / "install").write_bytes(b"previous installer")
        self.run_cli("--retain", str(old), "--publish")
        uploaded = {path.split("/")[-1]: data for _, path, data, _ in self.writes if path.startswith(OBJECTS)}
        self.assertEqual(uploaded["install"], self.files["install"])
        self.assertEqual(uploaded["stable.txt"], b"0.4.0\n")
        self.assertIn(b"/sq/0.3.0/sq-linux-x64", self.writes[-3][2])
        self.assertIn(b"/sq/0.4.0/sq-linux-x64", self.writes[-3][2])
        self.writes.clear()
        self.run_cli("--retain", str(self.site), "--publish", error="duplicate release")
        (old / "0.3.0/sq-linux-x64").write_bytes(b"changed")
        self.run_cli("--retain", str(old), "--publish", error="SHA256SUMS")
        self.assertFalse(self.writes)

    def test_archived_releases_stay_at_their_original_keys(self):
        archive = "sq/releases/" + "a" * 32 + "/"
        prefix = "sq/releases/" + "b" * 32 + "/"
        publish.publish(self.files, "fixture", previous={"0.3.0": archive}, prefix=prefix)
        keys = [path for _, path, _, _ in self.writes if path.startswith(OBJECTS)]
        self.assertCountEqual(keys, [OBJECTS + prefix + name for name in self.files])
        body = self.writes[-3][2]
        for name in (*publish.ASSETS, "SHA256SUMS"):
            self.assertIn((archive + "0.3.0/" + name).encode(), body)
        self.assertNotIn((archive + "install").encode(), body)
        with self.assertRaisesRegex(ValueError, "duplicate release"):
            publish.worker_upload(prefix, self.files, {"0.4.0": archive})
        with self.assertRaisesRegex(ValueError, "invalid archived"):
            publish.worker_upload(prefix, self.files, {"0.3.0": "../private/"})

    def test_guard_stops_a_superseded_upload_before_worker_changes(self):
        def stop():
            raise ValueError("source changed")
        with self.assertRaisesRegex(ValueError, "source changed"):
            publish.publish(self.files, "fixture", before_promote=stop)
        self.assertEqual(len(self.writes), len(self.files))
        self.assertTrue(all(path.startswith(OBJECTS) for _, path, _, _ in self.writes))

    def test_partial_publish_and_republish(self):
        self.run_cli("--publish")
        self.assertEqual(self.connect.call_args.args[0], "api.cloudflare.com")
        self.assertEqual(len(self.writes), len(self.files) + 3)
        prefix = self.writes[0][1].removeprefix(OBJECTS).rsplit("/", 1)[0] + "/"
        self.assertRegex(prefix, r"^sq/releases/[0-9a-f]{32}/$")
        self.assertEqual(
            {(method, path): data for method, path, data, _ in self.writes[:-3]},
            {("PUT", OBJECTS + prefix + name): data for name, data in self.files.items()},
        )
        method, path, body, content_type = self.writes[-3]
        self.assertEqual((method, path), ("PUT", WORKER))
        message = BytesParser(policy=policy.default).parsebytes(
            f"Content-Type: {content_type}\r\n\r\n".encode() + body
        )
        metadata, module = message.iter_parts()
        self.assertEqual(metadata.get_param("name", header="content-disposition"), "metadata")
        config = json.loads(metadata.get_payload(decode=True))
        self.assertEqual(config["main_module"], module.get_filename())
        self.assertEqual(module.get_content_type(), "application/javascript+module")
        self.assertEqual(config["bindings"], [
            {"type": "r2_bucket", "name": "RELEASES", "bucket_name": "squishy-public-release"}
        ])
        self.assertEqual(
            [(method, path, json.loads(data)) for method, path, data, _ in self.writes[-2:]],
            [("POST", WORKER + "/subdomain", {"enabled": False, "previews_enabled": False}),
             ("POST", ROUTES, ROUTE)],
        )
        self.check_worker(module.get_payload(decode=True).decode(), prefix)

        self.routes.append(ROUTE)
        self.scripts.append({"id": ROUTE["script"], "tags": config["tags"]})
        self.writes.clear()
        self.run_cli("--publish")
        self.assertNotIn(prefix, self.writes[0][1])
        self.assertFalse(any(path == ROUTES for _, path, _, _ in self.writes))

    def check_worker(self, module, prefix):
        subprocess.run(
            ["node", "--input-type=module", "-", prefix, json.dumps(list(self.files)), module],
            check=True, input=r"""
import assert from "node:assert/strict";
const [prefix, names, source] = process.argv.slice(2);
const {default: worker} = await import("data:text/javascript," + encodeURIComponent(source));
const base = "https://squishy.software/sq/";
const calls = [];
const lookup = (method, key) => {
  calls.push([method, key]);
  return {body: "test", size: 4, httpEtag: '"abc"'};
};
const env = {RELEASES: {get: k => lookup("get", k), head: k => lookup("head", k)}};
const request = (url, method = "GET") => worker.fetch(new Request(url, {method}), env);
for (const name of JSON.parse(names)) {
  for (const method of ["GET", "HEAD"]) {
    const response = await request(base + name, method);
    assert.equal(response.status, 200);
    assert.deepEqual(calls.pop(), [method.toLowerCase(), prefix + name]);
    assert.equal(await response.text(), method === "GET" ? "test" : "");
    assert.equal(response.headers.get("Content-Length"), "4");
    assert.equal(response.headers.get("Content-Type"), name.includes("/sq-")
      ? "application/octet-stream" : "text/plain; charset=utf-8");
    if (!name.includes("/")) assert.equal(response.headers.get("Cache-Control"), "no-cache");
  }
}
for (const name of ["", "install/", "%69nstall", "0.4.0/sq-linux-arm64", "0.4.1/SHA256SUMS",
                    "0.4.0/sq-linux-x64.zip", "constructor", "../browser/foo", "//stable.txt"]) {
  assert.equal((await request(base + name)).status, 404);
}
assert.equal((await request("https://other.example/sq/install")).status, 404);
assert.equal((await request(base + "install", "POST")).status, 405);
assert.deepEqual(calls, []);
env.RELEASES.get = () => null;
assert.equal((await request(base + "install")).status, 404);
""", text=True,
        )


if __name__ == "__main__":
    unittest.main()
