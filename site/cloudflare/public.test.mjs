import assert from "node:assert/strict";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { isString } from "effect/Predicate";
import test from "node:test";
import * as Str from "effect/String";
import { isMarketingPath, serve } from "./public.mjs";

const site = "https://squishy.software";

const browser = "https://browser.squishy.software";

const git = "https://git.squishy.software";

const did = "did:web:squishy.software";

const catalog = "did:web:browser.squishy.software";

const collection = "org.tangled.repo.declaration";

const record = {
  uri: `at://${did}/${collection}/browser`,
  cid: "record",
  value: { $type: collection, repo: catalog },
};

const metadata = { head: "commit", rev: "abc", record };

const bytes = Uint8Array.of(0xff, 0, 3, 2, 0x80);

const extension = "/chrome/squishy-chrome-extension.zip";

const archive = "/browser/releases/1.2.3/source.tar.gz";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const publisherJson = await Effect.runPromise(encodeJson({ id: did }));

const browserJson = await Effect.runPromise(encodeJson({ id: catalog }));

const recordsJson = await Effect.runPromise(encodeJson(metadata));

const csp = await Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const nginx = yield* fs.readFileString(import.meta.dirname + "/../tangled/nginx.conf");
  const match = /Content-Security-Policy "([^"]+)"/.exec(nginx);
  assert.ok(match);

  const scriptHash = (names) =>
    Effect.gen(function* () {
      const scripts = yield* Effect.forEach(names, (name) => fs.readFileString(import.meta.dirname + "/../pages/" + name));
      const source = scripts.join("");
      const bytes = new TextEncoder().encode(source);
      const hash = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", bytes));
      const digest = yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(new Uint8Array(hash));

      return "'sha256-" + digest + "'";
    });

  const daylight = yield* scriptHash(["daylight.js"]);
  const digest = yield* scriptHash(["copy.js", "sky.js", "clouds.js", "browser-demo.js"]);

  return Str.replace(match[1], /script-src 'sha256-[^']+'/, "script-src " + daylight + " " + digest);
}).pipe(Effect.provide(NodeFileSystem.layer), Effect.runPromise);

function fixture() {
  const files = new Map([
    ["v2/site/index.html", "home"],
    ["v2/site/privacy.html", "policy"],
    ["v2/site" + extension, bytes],
    ["v2/site/chrome/private.zip", "private"],
    ["v2/site/browser/index.html", "browser"],
    ["v2/site/browser/squishy.png", "card"],
    ["v2/site/browser/SKILL.md", "install"],
    ["v2/site/browser/releases.json", "[]\n"],
    ["v2/site/browser/releases/updates.json", "alpha"],
    ["v2/site/browser/native-releases.json", "native"],
    ["v2/site/browser/native-updates.json", "signed native"],
    ["v2/site/browser/appcast.xml", "appcast"],
    ["v2/site/browser/apt/dists/stable/InRelease", "signed apt"],
    ["site/browser/apt/pool/main/s/squishy-browser/squishy-browser_0.2.0_amd64.deb", "package"],
    ["site/browser/releases/launcher/0.1.0/squishy-linux-x64.tar.gz", "original"],
    ["site/browser/releases/updates.json", "stale"],
    ["site" + archive, bytes],
    ["v2/identity/publisher.car", bytes],
    ["v2/identity/browser.json", browserJson],
    ["v2/identity/publisher.json", publisherJson],
    ["v2/identity/records.json", recordsJson],
  ]);

  const reads = [];

  const SITE = {
    head(key) {
      const value = files.get(key);

      return Promise.resolve(value === undefined ? null : { size: value.length });
    },
    get(key, { range } = {}) {
      reads.push({ key, range });
      const value = files.get(key);

      if (value === undefined) {
        return Promise.resolve(null);
      }

      const bytes = isString(value) ? new TextEncoder().encode(value) : value;
      const data = range === undefined ? bytes : bytes.slice(range.offset, range.offset + range.length);
      const response = new Response(data);

      return Promise.resolve({ size: bytes.length, body: response.body, json: () => response.json() });
    },
  };

  function* request(url, init, knot = () => assert.fail("unexpected knot request")) {
    const response = yield* Effect.promise(() => serve(new Request(url, init), { SITE }, "v2", knot));
    assert.equal(response.headers.get("content-security-policy"), csp);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");

    return response;
  }

  return { request, reads, SITE, files };
}

await test("campaign links reach Browse while similar paths stay with marketing", () => {
  for (const path of ["/browse", "/browse?utm_source=launch", "/browse/", "/browse/privacy?from=app"]) {
    assert.equal(isMarketingPath(new URL(path, "https://executor.sh")), false);
  }
  for (const path of ["/browser", "/browse-other", "/browse.html", "/"]) {
    assert.equal(isMarketingPath(new URL(path, "https://executor.sh")), true);
  }
  assert.equal(isMarketingPath(new URL(site + "/browser/")), false);
});

await test("public sites expose only their own files and redirects", () =>
  Effect.gen(function* () {
    const { request } = fixture();

    yield* Effect.forEach(
      [
        ["https://executor.sh/browse", "home", "text/html"],
        ["https://executor.sh/browse/", "home", "text/html"],
        ["https://executor.sh/browse?utm_source=launch", "home", "text/html"],
        ["https://executor.sh/browse/preview.png", "card", "image/png"],
        ["https://executor.sh/browse/SKILL.md", "install", "text/markdown"],
        ["https://executor.sh/browse/privacy", "policy", "text/html"],
        ["https://executor.sh/browse/privacy/", "policy", "text/html"],
        [site + "/", "home", "text/html"],
        [site + "/privacy", "policy", "text/html"],
        [site + "/privacy/", "policy", "text/html"],
        [site + "/privacy.html", "policy", "text/html"],
        [site + "/browser/", "browser", "text/html"],
        [site + "/browser/squishy.png", "card", "image/png"],
        [site + "/browser/SKILL.md", "install", "text/markdown"],
        [site + "/browser/releases.json", "[]\n", "application/json"],
        [site + "/browser/releases/updates.json", "alpha", "application/json"],
        [site + "/browser/native-releases.json", "native", "application/json"],
        [site + "/browser/native-updates.json", "signed native", "application/json"],
        [site + "/browser/appcast.xml", "appcast", "application/xml"],
        [site + "/browser/apt/dists/stable/InRelease", "signed apt", "application/octet-stream"],
        [
          site + "/browser/apt/pool/main/s/squishy-browser/squishy-browser_0.2.0_amd64.deb",
          "package",
          "application/vnd.debian.binary-package",
        ],
        [site + "/browser/releases/launcher/0.1.0/squishy-linux-x64.tar.gz", "original", "application/gzip"],
        [site + "/.well-known/atproto-did", did, "text/plain"],
        [site + "/.well-known/did.json", publisherJson, "application/json"],
        [browser + "/.well-known/did.json", browserJson, "application/json"],
      ],
      ([url, body, type]) =>
        Effect.gen(function* () {
          const response = yield* request(url);
          assert.equal(response.status, 200, url);
          assert.equal(response.headers.get("content-type"), type);
          const responseBody = yield* Effect.promise(() => response.text());
          assert.equal(responseBody, body);
        }),
      { concurrency: 1, discard: true },
    );

    const landing = site + "/browser/";

    yield* Effect.forEach(
      [
        [site + "/browser", 301, "/browser/"],
        [browser + "/", 302, landing],
        [git + "/", 302, landing],
        [git + "/" + catalog, 302, landing],
        [git + "/squishy.software/browser", 302, landing],
      ],
      ([url, status, location]) =>
        Effect.gen(function* () {
          const response = yield* request(url);
          assert.equal(response.status, status);
          assert.equal(response.headers.get("location"), location);
        }),
      { concurrency: 1, discard: true },
    );

    yield* Effect.forEach(
      [
        "https://executor.sh/browse/identity/records.json",
        "https://executor.sh/browse/browser/native-releases.json",
        "https://executor.sh/browse/other",
        "https://executor.sh/browser",
        "https://executor.sh/",
        site + "/identity/records.json",
        site + "/index.html",
        site + "/privacy/private",
        site + "/chrome/private.zip",
        browser + extension,
        git + extension,
        browser + "/privacy",
        git + "/privacy",
        site + "/browser/missing",
        browser + "/browser/",
        "https://elsewhere.example/",
      ],
      (url) =>
        Effect.gen(function* () {
          assert.equal((yield* request(url)).status, 404, url);
        }),
      { concurrency: 1, discard: true },
    );
  }).pipe(Effect.runPromise));

await test("Chrome download serves the selected generation as a ZIP", () =>
  Effect.gen(function* () {
    const { request, reads } = fixture();
    const branded = "https://executor.sh/browse/executor-browse.zip";
    const download = yield* request(branded, { method: "HEAD" });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-disposition"), 'attachment; filename="executor-browse.zip"');
    assert.equal((yield* request(branded, { method: "POST" })).status, 405);
    const url = site + extension;
    const head = yield* request(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "application/zip");
    assert.equal(head.headers.get("content-length"), String(bytes.length));
    assert.equal(head.body, null);
    assert.deepEqual(reads, []);
    const response = yield* request(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/zip");
    assert.deepEqual(yield* Effect.promise(() => response.bytes()), bytes);
    const zip = yield* request(branded);
    assert.deepEqual(yield* Effect.promise(() => zip.bytes()), bytes);
    const part = yield* request(url, { headers: { range: "bytes=1-2" } });
    assert.equal(part.status, 206);
    assert.deepEqual(yield* Effect.promise(() => part.bytes()), bytes.slice(1, 3));
    assert.equal((yield* request(url, { method: "POST" })).status, 405);
  }).pipe(Effect.runPromise));

await test("archive GET streams bytes, HEAD uses only metadata, single ranges read only requested bytes", () =>
  Effect.gen(function* () {
    const { request, reads } = fixture();
    const url = site + archive;
    const head = yield* request(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get("content-length"), "5");
    assert.equal(head.headers.get("content-type"), "application/gzip");
    assert.equal(head.headers.get("accept-ranges"), "bytes");
    const partialHead = yield* request(url, { method: "HEAD", headers: { range: "bytes=1-2" } });
    assert.equal(partialHead.status, 206);
    assert.equal(partialHead.body, null);
    assert.equal(partialHead.headers.get("content-length"), "2");
    assert.equal(partialHead.headers.get("content-range"), "bytes 1-2/5");
    assert.deepEqual(reads, []);
    const response = yield* request(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-length"), "5");
    const responseBody = yield* Effect.promise(() => response.bytes());
    assert.deepEqual(responseBody, bytes);

    yield* Effect.forEach(
      [
        ["1-3", 1, 3],
        ["3-", 3, 2],
        ["-2", 3, 2],
        ["-9", 0, 5],
        ["4-9", 4, 1],
      ],
      ([spec, offset, length]) =>
        Effect.gen(function* () {
          const part = yield* request(url, { headers: { range: "bytes=" + spec } });
          assert.equal(part.status, 206);
          assert.equal(part.headers.get("content-length"), String(length));
          assert.equal(part.headers.get("content-range"), `bytes ${offset}-${offset + length - 1}/5`);
          const partBody = yield* Effect.promise(() => part.bytes());
          assert.deepEqual(partBody, bytes.slice(offset, offset + length));
          assert.deepEqual(reads.at(-1), { key: "site" + archive, range: { offset, length } });
        }),
      { concurrency: 1, discard: true },
    );

    yield* Effect.forEach(
      ["5-", "-0", "3-1", "0-1,3-4", "-"],
      (spec) =>
        Effect.gen(function* () {
          const invalid = yield* request(url, { headers: { range: "bytes=" + spec } });
          assert.equal(invalid.status, 416);
          assert.equal(invalid.headers.get("content-range"), "bytes */5");
        }),
      { concurrency: 1, discard: true },
    );
  }).pipe(Effect.runPromise));

await test("publisher discovery, record filters, cursors and CAR reproduce the signed snapshot", () =>
  Effect.gen(function* () {
    const { request } = fixture();
    const rpc = (path, init) => request(site + "/xrpc/com.atproto." + path, init);
    const key = `collection=${collection}&rkey=browser`;

    yield* Effect.forEach(
      [
        ["identity.resolveHandle?handle=squishy.software", { did }],
        ["server.describeServer", { did, availableUserDomains: [], inviteCodeRequired: true }],
        ["sync.listRepos", { repos: [{ did, head: "commit", rev: "abc", active: true }] }],
        ["sync.listRepos?cursor=", { repos: [] }],
        ["sync.getLatestCommit?did=" + did, { cid: "commit", rev: "abc" }],
        ["sync.getRepoStatus?did=" + did, { did, active: true, rev: "abc" }],
        [
          "repo.describeRepo?repo=" + did,
          {
            did,
            handle: "squishy.software",
            didDoc: { id: did },
            handleIsCorrect: true,
            collections: [collection],
          },
        ],
        [`repo.listRecords?repo=squishy.software&collection=${collection}`, { records: [record] }],
        [`repo.listRecords?repo=${did}&${key}&cursor=end`, { records: [] }],
        [`repo.listRecords?repo=${did}&collection=other`, { records: [] }],
        [`repo.getRecord?repo=${did}&${key}&cid=record`, record],
      ],
      ([path, body]) =>
        Effect.gen(function* () {
          const response = yield* rpc(path);
          assert.equal(response.status, 200, path);
          const responseBody = yield* Effect.promise(() => response.json());
          assert.deepEqual(responseBody, body);
          const head = yield* rpc(path, { method: "HEAD" });
          assert.equal(head.body, null);
          const expected = yield* encodeJson(body);
          assert.equal(head.headers.get("content-length"), String(expected.length));
        }),
      { concurrency: 1, discard: true },
    );

    yield* Effect.forEach(
      [`sync.getRepo?did=${did}`, `sync.getRecord?did=${did}&${key}`],
      (path) =>
        Effect.gen(function* () {
          const car = yield* rpc(path);
          assert.equal(car.headers.get("content-type"), "application/vnd.ipld.car");
          const carBody = yield* Effect.promise(() => car.bytes());
          assert.deepEqual(carBody, bytes);
        }),
      { concurrency: 1, discard: true },
    );

    assert.equal((yield* rpc("repo.createRecord")).status, 404);

    yield* Effect.forEach(
      [
        "identity.resolveHandle?handle=other",
        "sync.getRepo?did=other",
        `sync.getRecord?did=${did}`,
        `repo.getRecord?repo=${did}&${key}&cid=wrong`,
        `repo.getRecord?repo=other&${key}`,
      ],
      (path) =>
        Effect.gen(function* () {
          const response = yield* rpc(path);
          assert.equal(response.status, 404);
          const responseBody = yield* Effect.promise(() => response.json());
          assert.deepEqual(responseBody, { error: "RecordNotFound" });
        }),
      { concurrency: 1, discard: true },
    );
  }).pipe(Effect.runPromise));

function cloneResponse(upstream, method, suffix, headers) {
  assert.equal(upstream.url, git + "/" + catalog + suffix);
  assert.equal(upstream.method, method);
  assert.equal(upstream.redirect, "manual");
  assert.equal(upstream.credentials, "omit");
  assert.equal(upstream.headers.get("git-protocol"), "version=2");

  for (const name of ["authorization", "cookie", "x-forwarded-host"]) {
    assert.equal(upstream.headers.has(name), false);
  }

  const response = new Response(bytes, { headers: { "content-length": "5", "set-cookie": "private" } });

  if (method === "POST") {
    assert.equal(upstream.headers.get("content-type"), headers["content-type"]);
    assert.equal(upstream.headers.get("content-encoding"), "gzip");

    return upstream.bytes().then((body) => {
      assert.deepEqual(body, bytes);

      return response;
    });
  }

  return Promise.resolve(response);
}

await test("only the four clone aliases reach the canonical DID, preserving Git framing and filtering headers", () =>
  Effect.gen(function* () {
    const { request } = fixture();

    yield* Effect.forEach(
      [catalog, catalog + ".git", "squishy.software/browser", "squishy.software/browser.git"],
      (alias) =>
        Effect.forEach(
          [
            ["GET", "/info/refs?service=git-upload-pack"],
            ["POST", "/git-upload-pack"],
          ],
          ([method, suffix]) =>
            Effect.gen(function* () {
              const headers = {
                "Git-Protocol": "version=2",
                authorization: "private",
                cookie: "private",
                "x-forwarded-host": "other",
              };

              if (method === "POST") {
                headers["content-type"] = "application/x-git-upload-pack-request";
                headers["content-encoding"] = "gzip";
              }

              const response = yield* request(
                git + "/" + alias + suffix,
                { method, headers, body: method === "POST" ? bytes : null },
                (upstream) => cloneResponse(upstream, method, suffix, headers),
              );

              assert.equal(response.headers.has("set-cookie"), false);
              assert.equal(response.headers.get("content-length"), "5");
              const responseBody = yield* Effect.promise(() => response.bytes());
              assert.deepEqual(responseBody, bytes);
            }),
          { concurrency: 1, discard: true },
        ),
      { concurrency: 1, discard: true },
    );
  }).pipe(Effect.runPromise));

await test("knot discovery and XRPC preserve queries and HEAD without allowing writes or upgrades", () =>
  Effect.gen(function* () {
    const { request } = fixture();
    const xrpc = "/xrpc/com.atproto.sync.getRepo?did=" + encodeURIComponent(catalog);

    yield* Effect.forEach(
      ["/.well-known/did.json", xrpc],
      (path) =>
        Effect.gen(function* () {
          const response = yield* request(git + path, { method: "HEAD" }, (upstream) => {
            assert.equal(upstream.url, git + path);
            assert.equal(upstream.method, "HEAD");

            return Promise.resolve(new Response(null, { headers: { "content-length": "123" } }));
          });

          assert.equal(response.body, null);
          assert.equal(response.headers.get("content-length"), "123");
        }),
      { concurrency: 1, discard: true },
    );

    const refs = "/info/refs?service=git-upload-pack";

    yield* Effect.forEach(
      [
        [site + "/", "POST", 405],
        [browser + "/.well-known/did.json", "PUT", 405],
        [git + xrpc, "POST", 405],
        [git + "/" + catalog + refs, "HEAD", 405],
        [git + "/" + catalog + "/info/refs?service=git-receive-pack", "GET", 403],
        [git + "/" + catalog + refs + "&extra=1", "GET", 403],
        [git + "/" + catalog + "/git-receive-pack", "POST", 404],
        [git + "/" + catalog + "/git-upload-pack", "GET", 405],
        [git + "/other.example/browser" + refs, "GET", 404],
        [git + "/" + catalog + ".git.git" + refs, "GET", 404],
        [git + "/xrpc/%2e%2e%2fadmin", "GET", 404],
      ],
      ([url, method, status]) =>
        Effect.gen(function* () {
          assert.equal((yield* request(url, { method })).status, status, url);
        }),
      { concurrency: 1, discard: true },
    );

    const upgrade = yield* request(git + "/xrpc/com.atproto.sync.subscribeRepos", {
      headers: { Upgrade: "websocket" },
    });

    assert.equal(upgrade.status, 403);
  }).pipe(Effect.runPromise));

await test("only homepage navigations receive rounded, private sky coordinates", async () => {
  const { SITE, files } = fixture();
  const source = '<html lang="en"><head><script>init()</script></head><body>☀</body></html>';
  files.set("v2/site/index.html", source);
  files.set("v2/site/browser/index.html", source);
  const cf = { latitude: "37.776", longitude: "-122.452" };
  function visit(path, location = cf, mode = "navigate") {
    const request = new Request(site + path, { headers: { "Sec-Fetch-Mode": mode } });
    return serve(Object.assign(request, { cf: location }), { SITE }, "v2");
  }

  for (const path of ["/", "/browser/", "/browser/index.html"]) {
    const response = await visit(path);
    assert.equal(response.headers.get("cache-control"), "private, no-store, no-transform");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.equal(response.headers.get("vary"), "Sec-Fetch-Mode");
    assert.equal(response.headers.get("content-security-policy"), csp);
    const body = await response.text();
    assert.equal(body, source.replace('lang="en"', 'lang="en" data-sky-latitude="38" data-sky-longitude="-122"'));
    assert.equal(response.headers.get("content-length"), String(new TextEncoder().encode(body).length));
  }
  for (const latitude of ["", "NaN", "-91", "9\">", undefined]) {
    assert.equal(await (await visit("/", { ...cf, latitude })).text(), source);
  }
  assert.equal(await (await visit("/", cf, "cors")).text(), source);
  const privacy = await visit("/privacy");
  assert.equal(privacy.headers.get("cache-control"), "no-transform");
  assert.equal(await privacy.text(), "policy");
  assert.equal((await visit(archive)).headers.get("cache-control"), null);
  assert.deepEqual(new Uint8Array(await (await visit(archive)).arrayBuffer()), bytes);
});

await test("Browse downloads preserve signed bytes and provide public filenames", async () => {
  const { SITE, files } = fixture();
  const get = (path, init) => serve(new Request("https://executor.sh/browse/" + path, init), { SITE }, "v2");
  const path = "releases/0.2.4/Executor-Browse.dmg";
  files.set("site/browser/releases/0.2.4/Squishy-Browser.dmg", bytes);
  const range = await get(path, { headers: { Range: "bytes=1-3" } });
  assert.equal(range.status, 206);
  assert.deepEqual(new Uint8Array(await range.arrayBuffer()), bytes.slice(1, 4));
  assert.equal(range.headers.get("Content-Disposition"), 'attachment; filename="Executor-Browse.dmg"');
  assert.equal((await get(path, { method: "HEAD" })).headers.get("Content-Length"), "5");
  assert.equal((await get(path, { method: "POST" })).status, 405);
  assert.equal((await get("releases/0.2.4/Squishy-Browser.dmg")).status, 404);
  assert.equal(await (await get("releases/updates.json")).text(), "alpha");
  assert.equal(await (await get("native-updates.json")).text(), "signed native");
  assert.equal(await (await get("apt/dists/stable/InRelease")).text(), "signed apt");
  assert.equal(await (await get("apt/pool/main/s/squishy-browser/squishy-browser_0.2.0_amd64.deb")).text(), "package");
});

await test("Browse installer forwards only public CLI reads to the release service", async () => {
  const calls = [];
  const SQ_RELEASES = { fetch(request) {
    calls.push([request.url, request.method, [...request.headers]]);
    return new Response("ok");
  } };
  const get = (path, method = "GET") => serve(new Request("https://executor.sh/browse/" + path, {
    method, headers: { Cookie: "ignored", Authorization: "ignored" },
  }), { SQ_RELEASES }, "v2");
  assert.equal(await (await get("install?ignored=1")).text(), "ok");
  assert.equal((await get("sq/stable.txt", "HEAD")).status, 200);
  assert.equal((await get("sq/0.7.8/sq-darwin-arm64")).status, 200);
  assert.equal((await get("sq/0.7.8/private")).status, 404);
  assert.equal((await get("install", "POST")).status, 405);
  assert.deepEqual(calls, [
    [site + "/sq/install", "GET", []],
    [site + "/sq/stable.txt", "HEAD", []],
    [site + "/sq/0.7.8/sq-darwin-arm64", "GET", []],
  ]);
});
