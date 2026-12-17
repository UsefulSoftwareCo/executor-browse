import downloads from "./downloads.json" with { type: "json" };
import * as Str from "effect/String";

const handle = "squishy.software";

const did = "did:web:" + handle;

const catalog = "/did:web:browser.squishy.software";

const collection = "org.tangled.repo.declaration";

const landing = "https://squishy.software/browser/";

const documentPath = "/.well-known/did.json";

const types = new Map([
  ["html", "text/html"],
  ["png", "image/png"],
  ["md", "text/markdown"],
  ["json", "application/json"],
  ["gz", "application/gzip"],
  ["zip", "application/zip"],
  ["xml", "application/xml"],
  ["deb", "application/vnd.debian.binary-package"],
  ["dmg", "application/x-apple-diskimage"],
  ["car", "application/vnd.ipld.car"],
]);

function empty(status, headers) {
  return new Response(null, { status, headers });
}

function text(value, type, status = 200) {
  const body = new TextEncoder().encode(value);

  return new Response(body, {
    status,
    headers: { "Content-Type": type, "Content-Length": String(body.length) },
  });
}

function json(value, status = 200) {
  const response = Response.json(value, { status });

  return response.arrayBuffer().then((body) => {
    response.headers.set("Content-Length", String(body.byteLength));

    return new Response(body, response);
  });
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);

  if (match === null) {
    return null;
  }

  const [, start, end] = match;
  const offset = start !== "" ? Number(start) : Math.max(0, size - Number(end));
  const last = start !== "" && end !== "" ? Math.min(Number(end), size - 1) : size - 1;

  return offset <= last ? { offset, length: last - offset + 1 } : null;
}

function file(request, bucket, key) {
  const head = request.method === "HEAD";
  const header = request.headers.get("Range");
  const hasRange = header !== null && header !== "";
  const read = head || hasRange ? bucket.head(key) : bucket.get(key);

  return read.then((object) => {
    if (object === null) {
      return empty(404);
    }

    const headers = new Headers({
      "Content-Type": types.get(key.split(".").pop()) ?? "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Content-Length": String(object.size),
    });

    if (!hasRange) {
      return new Response(head ? null : object.body, { headers });
    }

    const range = byteRange(header, object.size);

    if (range === null) {
      return empty(416, { "Content-Range": "bytes */" + object.size });
    }

    const { offset, length } = range;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set("Content-Length", String(length));

    if (head) {
      return new Response(null, { status: 206, headers });
    }

    return bucket
      .get(key, { range })
      .then((part) => (part !== null ? new Response(part.body, { status: 206, headers }) : empty(404)));
  });
}

function missing() {
  return json({ error: "RecordNotFound" }, 404);
}

function matchesRecord(p) {
  return p.get("collection") === collection && p.get("rkey") === "browser";
}

function isPublisher(p) {
  return p.get("repo") === did || p.get("repo") === handle;
}

function publisher(request, url, bucket, identity) {
  const method = url.pathname.slice("/xrpc/com.atproto.".length);
  const p = url.searchParams;

  if (method === "identity.resolveHandle") {
    return p.get("handle") === handle ? json({ did }) : missing();
  }

  if (method === "server.describeServer") {
    return json({ did, availableUserDomains: [], inviteCodeRequired: true });
  }

  if (method === "sync.getRepo" || method === "sync.getRecord") {
    return p.get("did") === did && (method === "sync.getRepo" || matchesRecord(p))
      ? file(request, bucket, identity + "publisher.car")
      : missing();
  }

  if (method === "repo.describeRepo") {
    if (!isPublisher(p)) {
      return missing();
    }

    return bucket.get(identity + "publisher.json").then((doc) => {
      if (doc === null) {
        return missing();
      }

      return doc
        .json()
        .then((didDoc) => json({ did, handle, didDoc, handleIsCorrect: true, collections: [collection] }));
    });
  }

  return snapshot(method, p, bucket, identity);
}

function snapshot(method, p, bucket, identity) {
  if (method === "sync.getLatestCommit" || method === "sync.getRepoStatus") {
    if (p.get("did") !== did) {
      return missing();
    }
  } else if (method === "repo.getRecord" || method === "repo.listRecords") {
    if (!isPublisher(p)) {
      return missing();
    }
  } else if (method !== "sync.listRepos") {
    return empty(404);
  }

  return bucket.get(identity + "records.json").then((records) => {
    if (records === null) {
      return missing();
    }

    return records.json().then(({ head, rev, record }) => {
      if (method === "sync.listRepos") {
        return json({ repos: p.has("cursor") === true ? [] : [{ did, head, rev, active: true }] });
      }

      if (method === "sync.getLatestCommit") {
        return json({ cid: head, rev });
      }

      if (method === "sync.getRepoStatus") {
        return json({ did, active: true, rev });
      }

      if (method === "repo.listRecords") {
        return json({
          records: p.get("collection") === collection && p.has("cursor") === false ? [record] : [],
        });
      }

      return matchesRecord(p) && (p.has("cid") === false || p.get("cid") === record.cid)
        ? json(record)
        : missing();
    });
  });
}

function forward(request, path, knot) {
  const headers = new Headers();

  for (const name of ["Accept", "Content-Type", "Content-Encoding", "Git-Protocol", "Range"]) {
    const value = request.headers.get(name);

    if (value !== null && value !== "") {
      headers.set(name, value);
    }
  }

  return knot(
    new Request("https://git.squishy.software" + path, {
      method: request.method,
      headers,
      body: request.body,
      credentials: "omit",
      duplex: "half",
      redirect: "manual",
    }),
  );
}

function git(request, { pathname, search }, knot) {
  const read = request.method === "GET" || request.method === "HEAD";

  if (pathname === "/" || pathname === catalog || pathname === "/squishy.software/browser") {
    return read ? empty(302, { Location: landing }) : empty(405);
  }

  if (pathname === documentPath || /^\/xrpc\/[a-zA-Z0-9.-]+$/.test(pathname)) {
    return read ? forward(request, pathname + search, knot) : empty(pathname === documentPath ? 403 : 405);
  }

  const match =
    /^\/(?:did:web:browser\.squishy\.software|squishy\.software\/browser)(?:\.git)?\/(info\/refs|git-upload-pack)$/.exec(
      pathname,
    );

  if (match === null) {
    return empty(404);
  }

  if (match[1] === "info/refs") {
    if (request.method !== "GET") {
      return empty(405);
    }

    return search === "?service=git-upload-pack"
      ? forward(request, catalog + "/info/refs" + search, knot)
      : empty(403);
  }

  return request.method === "POST" ? forward(request, catalog + "/git-upload-pack", knot) : empty(405);
}

export function isMarketingPath(url) {
  return url.hostname === "executor.sh" && url.pathname !== "/browse" && !Str.startsWith(url.pathname, "/browse/");
}

const signedNames = new Map(Object.entries(downloads).map(([signed, name]) => [name, signed]));
const feeds = new Set(["native-releases.json", "native-updates.json", "releases.json", "releases/updates.json", "appcast.xml"]);

function browseDownload(request, bucket, generation, sq, path) {
  if (path === "install" || /^sq\/(?:stable\.txt|install|\d+\.\d+\.\d+\/(?:SHA256SUMS|sq-(?:darwin|linux)-(?:arm64|x64)))$/.test(path)) {
    const url = "https://squishy.software/" + (path === "install" ? "sq/install" : path);
    return sq.fetch(new Request(url, { method: request.method, redirect: "manual" }));
  }

  if (feeds.has(path) || /^apt\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(path)) {
    const base = Str.startsWith(path, "apt/pool/") ? "site" : generation + "/site";
    return file(request, bucket, base + "/browser/" + path);
  }

  const match = /^releases\/(\d+\.\d+\.\d+)\/([^/]+)$/.exec(path);
  if (!match || !signedNames.has(match[2])) return empty(404);
  const [, version, name] = match;
  return file(request, bucket, "site/browser/releases/" + version + "/" + signedNames.get(name)).then((response) => {
    if (response.ok) response.headers.set("Content-Disposition", 'attachment; filename="' + name + '"');
    return response;
  });
}

function route(request, bucket, generation, knot, sq) {
  const url = new URL(request.url);
  const { hostname, pathname } = url;

  if (request.headers.has("Upgrade") === true) {
    return empty(403);
  }

  if (hostname === "git.squishy.software") {
    return git(request, url, knot);
  }

  if (hostname === "executor.sh") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return empty(405);
    }
    if (pathname === "/browse" || pathname === "/browse/") {
      return file(request, bucket, generation + "/site/index.html").then((response) => homepage(request, response));
    }
    if (pathname === "/browse/executor-browse.zip") {
      return file(request, bucket, generation + "/site/chrome/squishy-chrome-extension.zip").then((response) => {
        if (response.ok) response.headers.set("Content-Disposition", 'attachment; filename="executor-browse.zip"');
        return response;
      });
    }
    if (pathname === "/browse/SKILL.md") {
      return file(request, bucket, generation + "/site/browser/SKILL.md");
    }
    if (pathname === "/browse/preview.png") {
      return file(request, bucket, generation + "/site/browser/squishy.png");
    }
    if (pathname === "/browse/privacy" || pathname === "/browse/privacy/") {
      return file(request, bucket, generation + "/site/privacy.html");
    }
    return Str.startsWith(pathname, "/browse/")
      ? browseDownload(request, bucket, generation, sq, pathname.slice("/browse/".length))
      : empty(404);
  }

  if (hostname !== handle && hostname !== "browser.squishy.software") {
    return empty(404);
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return empty(405);
  }

  const identity = generation + "/identity/";

  if (pathname === documentPath) {
    return file(request, bucket, identity + (hostname === handle ? "publisher.json" : "browser.json"));
  }

  if (hostname !== handle) {
    return pathname === "/" ? empty(302, { Location: landing }) : empty(404);
  }

  return site(request, url, bucket, generation, identity);
}

function coordinate(value, limit) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const number = Number(value);
  return Math.abs(number) <= limit ? Math.round(number) : null;
}

function homepage(request, response) {
  response.headers.set("Vary", "Sec-Fetch-Mode");
  if (request.headers.get("Sec-Fetch-Mode") !== "navigate" || request.method !== "GET" || response.status !== 200) {
    return response;
  }

  const latitude = coordinate(request.cf?.latitude, 90);
  const longitude = coordinate(request.cf?.longitude, 180);
  if (latitude === null || longitude === null) return response;

  const html = `<html lang="en" data-sky-latitude="${latitude}" data-sky-longitude="${longitude}">`;
  return response.text().then((body) => {
    const page = text(Str.replace(body, '<html lang="en">', html), "text/html");
    page.headers.set("Vary", "Sec-Fetch-Mode");
    page.headers.set("Cache-Control", "private, no-store");
    return page;
  });
}

function site(request, url, bucket, generation, identity) {
  const { pathname } = url;

  if (pathname === "/.well-known/atproto-did") {
    return text(did, "text/plain");
  }

  if (Str.startsWith(pathname, "/xrpc/com.atproto.")) {
    return publisher(request, url, bucket, identity);
  }

  if (pathname === "/privacy" || pathname === "/privacy.html" || pathname === "/privacy/") {
    return file(request, bucket, generation + "/site/privacy.html");
  }

  if (pathname === "/chrome/squishy-chrome-extension.zip") {
    return file(request, bucket, generation + "/site" + pathname);
  }

  if (pathname === "/browser") {
    return empty(301, { Location: "/browser/" });
  }

  if (pathname === "/" || Str.startsWith(pathname, "/browser/")) {
    const archive =
      Str.startsWith(pathname, "/browser/apt/pool/") ||
      (Str.startsWith(pathname, "/browser/releases/") && pathname !== "/browser/releases/updates.json");

    const key = (archive ? "site" : generation + "/site") + pathname;

    const result = file(request, bucket, Str.endsWith(pathname, "/") ? key + "index.html" : key);
    return pathname === "/" || pathname === "/browser/" || pathname === "/browser/index.html"
      ? result.then((response) => homepage(request, response))
      : result;
  }

  return empty(404);
}

export function serve(request, env, generation, knot) {
  return Promise.resolve()
    .then(() => route(request, env.SITE, generation, knot, env.SQ_RELEASES))
    .then((result) => {
      const response = new Response(request.method === "HEAD" ? null : result.body, result);
      response.headers.delete("Set-Cookie");
      response.headers.set("X-Content-Type-Options", "nosniff");
      if (response.headers.get("Cache-Control") !== "private, no-store") {
        response.headers.set("Access-Control-Allow-Origin", "*");
      }
      // Keep edge HTML rewrites from adding scripts outside the pinned policy.
      if (response.headers.get("Content-Type") === "text/html") {
        response.headers.append("Cache-Control", "no-transform");
      }
      response.headers.set(
        "Content-Security-Policy",
        "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'sha256-yd1vqzwyDg1DPhlAwbJZ0yDMiRMD4FcPXHhlztD1FGw=' 'sha256-DAoOxH6Xk0NCTg/DxpQ7oGKCeYpVmc0mkyFmbJFpMVE='; frame-ancestors 'none'",
      );

      return response;
    });
}
