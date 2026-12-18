#!/usr/bin/env node
/**
 * Resilient-sync multi-protocol auth & sync website lab.
 *
 * A single zero-dependency Node server file that boots 5 real HTTPS websites,
 * each on its own port and its own virtual host (all mapped to 127.0.0.1 via
 * `--host-resolver-rules=MAP *.test 127.0.0.1` and trusted via the SPKI pin).
 *
 *   1. rotate-strict.test  Auth0-style strict rotating session + family revocation
 *   2. rotate-grace.test   Okta/Entra grace-period rotation + multi-session
 *   3. dbsc-strict.test    Strict LATEST-generation-only DBSC vault
 *   4. enterprise.test     Multi-domain SSO redirect + enterprise DBSC (idp.sso.test)
 *   5. workspace.test      Hybrid DBSC + unbound fallback + policy toggles
 *
 * Only this file is created by the lab.
 */
import https from "node:https";
import tls from "node:tls";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { URL } from "node:url";

/* -------------------------------------------------------------------------- */
/* Shared low-level helpers                                                    */
/* -------------------------------------------------------------------------- */

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}

function stripOptionalQuotes(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString("hex");
}

function hostnameOf(host) {
  return (host || "").split(":")[0];
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(html);
}

function attachServer(server) {
  return {
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({ port: addr.port, host });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/* -------------------------------------------------------------------------- */
/* TLS certificate (all 10 SANs, EC P-256 leaf)                                */
/* -------------------------------------------------------------------------- */

export function generateTestTlsCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-lab-tls-"));
  const keyPath = path.join(dir, "leaf.key");
  const certPath = path.join(dir, "leaf.crt");
  const cfgPath = path.join(dir, "openssl.cnf");
  const opensslCfg = `
[req]
distinguished_name = req_distinguished_name
x509_extensions = v3_req
prompt = no

[req_distinguished_name]
CN = sync-lab.test

[v3_req]
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @alt_names

[alt_names]
DNS.1 = localhost
DNS.2 = rotate-strict.test
DNS.3 = rotate-grace.test
DNS.4 = dbsc-strict.test
DNS.5 = enterprise.test
DNS.6 = a.enterprise.test
DNS.7 = b.enterprise.test
DNS.8 = idp.sso.test
DNS.9 = workspace.test
IP.1 = 127.0.0.1
`;
  fs.writeFileSync(cfgPath, opensslCfg);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "7",
      "-nodes",
      "-config",
      cfgPath,
    ],
    { stdio: "pipe" },
  );

  const key = fs.readFileSync(keyPath);
  const cert = fs.readFileSync(certPath);
  const pubkeyDer = crypto
    .createPublicKey(cert)
    .export({ type: "spki", format: "der" });
  const spkiSha256 = crypto.createHash("sha256").update(pubkeyDer).digest("base64");
  fs.rmSync(dir, { recursive: true, force: true });
  return { key, cert, spkiSha256 };
}

/* -------------------------------------------------------------------------- */
/* DBSC (Device Bound Session Credentials) protocol                            */
/* -------------------------------------------------------------------------- */

function p1363ToDer(sig, keyBytes = 32) {
  const encInt = (b) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = b.subarray(i);
    if (v[0] & 0x80) return Buffer.concat([Buffer.from([2, v.length + 1, 0]), v]);
    return Buffer.concat([Buffer.from([2, v.length]), v]);
  };
  const r = encInt(sig.subarray(0, keyBytes));
  const s = encInt(sig.subarray(keyBytes));
  const body = Buffer.concat([r, s]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

function jwkThumbprint(jwk) {
  const canonical =
    jwk.kty === "EC"
      ? JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
      : JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n });
  return crypto.createHash("sha256").update(canonical).digest("base64url").slice(0, 22);
}

function verifyDbscJwt(jwtStr, { expectedChallenge, expectedUrl, existingPublicKey = null }) {
  if (!jwtStr || typeof jwtStr !== "string") {
    return { ok: false, error: "missing_jwt" };
  }
  const parts = jwtStr.trim().split(".");
  if (parts.length !== 3) {
    return { ok: false, error: "malformed_jwt_parts" };
  }
  let header;
  let payload;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString("utf8"));
    payload = JSON.parse(b64urlDecode(parts[1]).toString("utf8"));
  } catch (err) {
    return { ok: false, error: `jwt_json_parse_failed:${err.message}` };
  }

  if (header.typ !== "dbsc+jwt") {
    return { ok: false, error: `unexpected_typ:${header.typ}` };
  }
  const alg = header.alg;
  if (alg !== "ES256" && alg !== "RS256") {
    return { ok: false, error: `unsupported_alg:${alg}` };
  }

  let publicKey = existingPublicKey;
  let thumbprint = null;
  if (!publicKey) {
    if (!header.jwk) {
      return { ok: false, error: "missing_registration_jwk" };
    }
    try {
      publicKey = crypto.createPublicKey({ key: header.jwk, format: "jwk" });
      thumbprint = jwkThumbprint(header.jwk);
    } catch (err) {
      return { ok: false, error: `invalid_jwk:${err.message}` };
    }
  }

  if (expectedChallenge !== undefined && expectedChallenge !== null) {
    if (payload.jti !== expectedChallenge) {
      return {
        ok: false,
        error: "challenge_mismatch",
        expectedChallenge,
        actualChallenge: payload.jti ?? null,
      };
    }
  }

  if (payload.aud && expectedUrl) {
    const cleanExpected = expectedUrl.split("?")[0].split("#")[0];
    if (payload.aud !== cleanExpected) {
      return {
        ok: false,
        error: "audience_mismatch",
        expectedAud: cleanExpected,
        actualAud: payload.aud,
      };
    }
  }

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
  const signature = b64urlDecode(parts[2]);

  let verified = false;
  try {
    if (alg === "ES256") {
      if (signature.length === 64) {
        verified = crypto.verify("sha256", signingInput, publicKey, p1363ToDer(signature, 32));
      }
      if (!verified) {
        verified = crypto.verify("sha256", signingInput, publicKey, signature);
      }
    } else if (alg === "RS256") {
      verified = crypto.verify("sha256", signingInput, publicKey, signature);
    }
  } catch (err) {
    return { ok: false, error: `crypto_verify_error:${err.message}` };
  }

  if (!verified) {
    return { ok: false, error: "invalid_signature" };
  }

  return { ok: true, header, payload, alg, publicKey, thumbprint };
}

function mintDbscToken(state, sid, user, generation, kind = "bound") {
  const nonce = crypto.randomBytes(12).toString("hex");
  const value = `${kind}_${sid}_g${generation}_${nonce}`;
  const expiresAt = Date.now() + (kind === "bound" ? state.ttlSeconds * 1000 : 3600 * 1000);
  state.tokens.set(value, { sid, generation, expiresAt, kind, user });
  return { value, expiresAt };
}

function makeSessionConfig(mode, host, sid, cookieName) {
  const hostOnly = hostnameOf(host);
  if (mode === "enterprise") {
    return {
      session_identifier: sid,
      refresh_url: `https://${host}/dbsc/refresh`,
      scope: {
        include_site: true,
        origin: `https://${host}`,
        scope_specification: [
          { type: "exclude", domain: "*", path: "/favicon.ico" },
          { type: "exclude", domain: "*", path: "/api/audit" },
          { type: "exclude", domain: "*", path: "/api/policy" },
        ],
      },
      credentials: [
        {
          type: "cookie",
          name: "ent_web",
          attributes: "Domain=enterprise.test; Path=/; SameSite=Lax; Secure",
        },
        {
          type: "cookie",
          name: "ent_api",
          attributes: "Domain=enterprise.test; Path=/; SameSite=Lax; Secure",
        },
      ],
      allowed_refresh_initiators: ["*"],
    };
  }

  return {
    session_identifier: sid,
    refresh_url: `https://${host}/dbsc/refresh`,
    scope: {
      include_site: false,
      origin: `https://${host}`,
      scope_specification: [
        { type: "exclude", domain: hostOnly, path: "/favicon.ico" },
        { type: "exclude", domain: hostOnly, path: "/api/audit" },
        { type: "exclude", domain: hostOnly, path: "/api/policy" },
      ],
    },
    credentials: [
      {
        type: "cookie",
        name: cookieName,
        attributes: "Path=/; SameSite=Strict; Secure",
      },
    ],
    allowed_refresh_initiators: ["*"],
  };
}

/* -------------------------------------------------------------------------- */
/* 1. rotate-strict.test — Auth0-style strict rotating session                 */
/* -------------------------------------------------------------------------- */

export function createRotateStrictApp({ ttlSeconds = 3, tls } = {}) {
  const state = {
    mode: "rotate-strict",
    ttlSeconds,
    families: new Map(), // familyId -> { familyId, user, currentGen, revoked, serverDraft, createdAt }
    tokens: new Map(), // cookieValue -> { familyId, generation, user }
    audit: {
      logins: [],
      rotations: [],
      revocations: [],
      draftsSaved: [],
      authenticatedRequests: [],
      rejectedRequests: [],
    },
  };

  function mintCookie(familyId, generation, user) {
    const value = `${familyId}.g${generation}.${randomHex(9)}`;
    state.tokens.set(value, { familyId, generation, user });
    return value;
  }

  function rotateFamily(family) {
    const newGen = family.currentGen + 1;
    const fromGen = family.currentGen;
    family.currentGen = newGen;
    const value = mintCookie(family.familyId, newGen, family.user);
    state.audit.rotations.push({
      familyId: family.familyId,
      from: fromGen,
      to: newGen,
      at: Date.now(),
    });
    return [`rot_session=${value}; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Lax; Secure`];
  }

  // Strict family revocation: presenting ANY older/consumed generation
  // immediately revokes the whole family.
  function getSession(cookies) {
    const val = cookies.rot_session;
    if (!val) return { error: "missing_cookie" };
    const tok = state.tokens.get(val);
    if (!tok) return { error: "unknown_cookie" };
    const family = state.families.get(tok.familyId);
    if (!family) return { error: "unknown_family" };
    if (family.revoked) return { error: "family_revoked", family, tok };
    if (tok.generation < family.currentGen) {
      family.revoked = true;
      state.audit.revocations.push({
        type: "family_revoked",
        familyId: family.familyId,
        presentedGen: tok.generation,
        currentGen: family.currentGen,
        at: Date.now(),
      });
      return { error: "family_revoked", family, tok };
    }
    return { tok, family };
  }

  const server = https.createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    const host = req.headers.host || "rotate-strict.test";
    const fullUrl = new URL(req.url || "/", `https://${host}`);
    const pathname = fullUrl.pathname;
    const cookies = parseCookies(req.headers.cookie);

    if (pathname === "/api/audit") {
      const familiesSummary = {};
      for (const [fid, f] of state.families.entries()) {
        familiesSummary[fid] = {
          user: f.user,
          currentGen: f.currentGen,
          revoked: f.revoked,
          serverDraft: f.serverDraft,
          createdAt: f.createdAt,
        };
      }
      return sendJson(res, 200, {
        mode: state.mode,
        ttlSeconds: state.ttlSeconds,
        families: familiesSummary,
        audit: state.audit,
      });
    }

    if (pathname === "/api/policy") {
      if (req.method === "POST") {
        const raw = await readBody(req);
        let body = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {}
        if (typeof body.ttlSeconds === "number" && body.ttlSeconds >= 1) {
          state.ttlSeconds = body.ttlSeconds;
        }
        return sendJson(res, 200, { ok: true, mode: state.mode, ttlSeconds: state.ttlSeconds });
      }
      return sendJson(res, 200, { ok: true, mode: state.mode, ttlSeconds: state.ttlSeconds });
    }

    if (pathname === "/") {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>rotate-strict.test — strict rotating session</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 760px; margin: 32px auto; padding: 0 16px; background: #0f1115; color: #e6edf3; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 20px; margin: 16px 0; }
    button { background: #238636; color: #fff; border: none; padding: 10px 16px; border-radius: 6px; cursor: pointer; font-weight: 600; margin-right: 8px; }
    button.secondary { background: #30363d; }
    input, textarea { width: 100%; padding: 8px; border-radius: 6px; border: 1px solid #30363d; background: #0d1117; color: #fff; margin: 6px 0; }
    pre { background: #0d1117; padding: 12px; border-radius: 6px; overflow: auto; }
    label { display: block; margin-top: 8px; color: #8b949e; }
  </style>
</head>
<body>
  <h1>rotate-strict.test <small>(strict rotating session)</small></h1>
  <div class="card">
    <form method="POST" action="/login">
      <input name="user" value="alex@rotate-strict.test" />
      <button type="submit">Sign in</button>
    </form>
  </div>
  <div class="card">
    <label>Browser-only draft (localStorage "browser_only_draft")</label>
    <input id="draft-input" value="" placeholder="type here — saved ONLY to localStorage" />
    <label>Server draft (persisted to session family)</label>
    <textarea id="server-draft-input" placeholder="saved via POST /api/draft"></textarea>
    <button onclick="saveServerDraft()">Save server draft</button>
  </div>
  <div class="card">
    <button onclick="checkMe()">Check /api/me</button>
    <button onclick="rotate()">Rotate session</button>
    <button class="secondary" onclick="loadServerDraft()">Load server draft</button>
  </div>
  <div class="card">
    <h3>Status</h3>
    <pre id="status">Not checked yet.</pre>
  </div>
  <script>
    function setLocalDraft(text) { localStorage.setItem("browser_only_draft", text); return text; }
    function getLocalDraft() { return localStorage.getItem("browser_only_draft"); }
    async function checkMe() {
      const r = await fetch('/api/me', { credentials: 'include' });
      const data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
      return { status: r.status, data };
    }
    async function rotate() {
      const r = await fetch('/api/rotate', { method: 'POST', credentials: 'include' });
      const data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
      return { status: r.status, data };
    }
    async function saveServerDraft() {
      const text = document.getElementById('server-draft-input').value;
      const r = await fetch('/api/draft', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draft: text }) });
      const data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
    }
    async function loadServerDraft() {
      const r = await fetch('/api/me', { credentials: 'include' });
      const data = await r.json();
      if (data.ok && data.serverDraft) document.getElementById('server-draft-input').value = data.serverDraft;
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
    }
    var draftInput = document.getElementById('draft-input');
    draftInput.value = getLocalDraft() || '';
    draftInput.addEventListener('input', function () { setLocalDraft(draftInput.value); });
    window.__app = { checkMe: checkMe, rotate: rotate, setLocalDraft: setLocalDraft, getLocalDraft: getLocalDraft };
  </script>
</body>
</html>`;
      return sendHtml(res, 200, html);
    }

    if (pathname === "/login") {
      let user = fullUrl.searchParams.get("user") || "alex@rotate-strict.test";
      if (req.method === "POST") {
        const body = await readBody(req);
        const params = new URLSearchParams(body);
        if (params.get("user")) user = params.get("user");
      }
      const familyId = `fam_${randomHex(8)}`;
      const generation = 1;
      const value = mintCookie(familyId, generation, user);
      state.families.set(familyId, {
        familyId,
        user,
        currentGen: generation,
        revoked: false,
        serverDraft: "",
        createdAt: Date.now(),
      });
      state.audit.logins.push({ familyId, user, generation, at: Date.now() });
      const setCookies = [
        `rot_session=${value}; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Lax; Secure`,
      ];
      if (fullUrl.searchParams.get("format") === "json") {
        return sendJson(
          res,
          200,
          { ok: true, familyId, user, generation },
          { "Set-Cookie": setCookies },
        );
      }
      return sendHtml(
        res,
        200,
        `<!doctype html><html><body>
          <h1 id="logged-in">Signed in as ${user}</h1>
          <p>Family ID: <code id="familyId">${familyId}</code></p>
          <p>Generation: <code id="generation">1</code></p>
          <a href="/">Back to app</a>
          <script>window.__loginFamilyId = ${JSON.stringify(familyId)};</script>
        </body></html>`,
        { "Set-Cookie": setCookies },
      );
    }

    if (pathname === "/api/rotate" && req.method === "POST") {
      const s = getSession(cookies);
      if (s.error) return sendJson(res, 401, { ok: false, error: s.error });
      const setCookies = rotateFamily(s.family);
      return sendJson(
        res,
        200,
        {
          ok: true,
          user: s.family.user,
          familyId: s.family.familyId,
          generation: s.family.currentGen,
          serverDraft: s.family.serverDraft,
        },
        { "Set-Cookie": setCookies },
      );
    }

    if (pathname === "/api/draft" && req.method === "POST") {
      const s = getSession(cookies);
      if (s.error) return sendJson(res, 401, { ok: false, error: s.error });
      const raw = await readBody(req);
      let draft = fullUrl.searchParams.get("draft");
      if (draft === null && raw) {
        try {
          const j = JSON.parse(raw);
          if (typeof j.draft === "string") draft = j.draft;
        } catch {
          const params = new URLSearchParams(raw);
          if (params.get("draft") !== null) draft = params.get("draft");
        }
      }
      if (draft === null) return sendJson(res, 400, { ok: false, error: "missing_draft" });
      s.family.serverDraft = draft;
      state.audit.draftsSaved.push({
        familyId: s.family.familyId,
        length: draft.length,
        at: Date.now(),
      });
      return sendJson(res, 200, {
        ok: true,
        familyId: s.family.familyId,
        serverDraft: s.family.serverDraft,
      });
    }

    if (pathname === "/api/me") {
      const s = getSession(cookies);
      if (s.error) return sendJson(res, 401, { ok: false, error: s.error });
      let setCookies;
      if (fullUrl.searchParams.get("rotate") === "1") {
        setCookies = rotateFamily(s.family);
      }
      const info = {
        ok: true,
        user: s.family.user,
        familyId: s.family.familyId,
        generation: s.family.currentGen,
        serverDraft: s.family.serverDraft,
      };
      state.audit.authenticatedRequests.push({ ...info, path: pathname, at: Date.now() });
      return sendJson(res, 200, info, setCookies ? { "Set-Cookie": setCookies } : undefined);
    }

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found", pathname });
  });

  return { server, state, ...attachServer(server) };
}

/* -------------------------------------------------------------------------- */
/* 2. rotate-grace.test — Okta/Entra grace-period rotation + multi-session     */
/* -------------------------------------------------------------------------- */

export function createRotateGraceApp({ ttlSeconds = 3, graceSeconds = 2, tls } = {}) {
  const state = {
    mode: "rotate-grace",
    ttlSeconds,
    graceSeconds,
    sessions: new Map(), // sid -> { sid, user, currentGen, createdAt }
    tokens: new Map(), // cookieValue -> { sid, generation, user, expiresAt }
    audit: {
      logins: [],
      rotations: [],
      authenticatedRequests: [],
      rejectedRequests: [],
    },
  };

  function mintToken(sid, generation, user) {
    const value = `${sid}.g${generation}.${randomHex(9)}`;
    state.tokens.set(value, {
      sid,
      generation,
      user,
      expiresAt: Date.now() + state.ttlSeconds * 1000,
    });
    return value;
  }

  function getToken(cookies) {
    const val = cookies.rot_grace;
    if (!val) return { error: "missing_cookie" };
    const tok = state.tokens.get(val);
    if (!tok) return { error: "unknown_cookie" };
    const session = state.sessions.get(tok.sid);
    if (!session) return { error: "unknown_session" };
    if (Date.now() >= tok.expiresAt) return { error: "stale_generation_expired", tok, session };
    return { tok, session };
  }

  const server = https.createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    const host = req.headers.host || "rotate-grace.test";
    const fullUrl = new URL(req.url || "/", `https://${host}`);
    const pathname = fullUrl.pathname;
    const cookies = parseCookies(req.headers.cookie);

    if (pathname === "/api/audit") {
      const sessionsSummary = {};
      for (const [sid, s] of state.sessions.entries()) {
        sessionsSummary[sid] = { user: s.user, currentGen: s.currentGen, createdAt: s.createdAt };
      }
      return sendJson(res, 200, {
        mode: state.mode,
        ttlSeconds: state.ttlSeconds,
        graceSeconds: state.graceSeconds,
        sessions: sessionsSummary,
        audit: state.audit,
      });
    }

    if (pathname === "/api/policy") {
      if (req.method === "POST") {
        const raw = await readBody(req);
        let body = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {}
        if (typeof body.ttlSeconds === "number" && body.ttlSeconds >= 1) {
          state.ttlSeconds = body.ttlSeconds;
        }
        if (typeof body.graceSeconds === "number" && body.graceSeconds >= 0) {
          state.graceSeconds = body.graceSeconds;
        }
        return sendJson(res, 200, {
          ok: true,
          mode: state.mode,
          ttlSeconds: state.ttlSeconds,
          graceSeconds: state.graceSeconds,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        mode: state.mode,
        ttlSeconds: state.ttlSeconds,
        graceSeconds: state.graceSeconds,
      });
    }

    if (pathname === "/") {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>rotate-grace.test — grace-period rotation</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 760px; margin: 32px auto; padding: 0 16px; background: #0f1115; color: #e6edf3; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 20px; margin: 16px 0; }
    button { background: #238636; color: #fff; border: none; padding: 10px 16px; border-radius: 6px; cursor: pointer; font-weight: 600; margin-right: 8px; }
    button.secondary { background: #30363d; }
    input, textarea { width: 100%; padding: 8px; border-radius: 6px; border: 1px solid #30363d; background: #0d1117; color: #fff; margin: 6px 0; }
    pre { background: #0d1117; padding: 12px; border-radius: 6px; overflow: auto; }
    label { display: block; margin-top: 8px; color: #8b949e; }
  </style>
</head>
<body>
  <h1>rotate-grace.test <small>(grace-period rotation, multi-session)</small></h1>
  <div class="card">
    <form method="POST" action="/login">
      <input name="user" value="sam@rotate-grace.test" />
      <button type="submit">Start session</button>
    </form>
    <p style="color:#8b949e">Each login creates an independent session (own <code>sid</code>).</p>
  </div>
  <div class="card">
    <label>Compose input (active-typing / unsaved-edit test)</label>
    <input id="compose-input" value="" />
    <label>Notes</label>
    <textarea id="notes-input"></textarea>
    <label>Synced draft (<code>localStorage "sync_draft"</code>)</label>
    <pre id="synced-draft">(empty)</pre>
  </div>
  <div class="card">
    <button onclick="checkMe()">Check /api/me</button>
    <button onclick="rotate()">Rotate session</button>
  </div>
  <div class="card">
    <h3>Status</h3>
    <pre id="status">Not checked yet.</pre>
  </div>
  <script>
    function refreshSyncedDraft() {
      var v = localStorage.getItem("sync_draft") || "";
      document.getElementById('synced-draft').textContent = v ? v : "(empty)";
    }
    async function checkMe() {
      var r = await fetch('/api/me', { credentials: 'include' });
      var data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
      return { status: r.status, data: data };
    }
    async function rotate() {
      var r = await fetch('/api/rotate', { method: 'POST', credentials: 'include' });
      var data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
      return { status: r.status, data: data };
    }
    refreshSyncedDraft();
    window.__graceCheckMe = checkMe;
    window.__graceRotate = rotate;
  </script>
</body>
</html>`;
      return sendHtml(res, 200, html);
    }

    if (pathname === "/login") {
      let user = fullUrl.searchParams.get("user") || "sam@rotate-grace.test";
      if (req.method === "POST") {
        const body = await readBody(req);
        const params = new URLSearchParams(body);
        if (params.get("user")) user = params.get("user");
      }
      const sid = `sid_${randomHex(8)}`;
      const generation = 1;
      const value = mintToken(sid, generation, user);
      state.sessions.set(sid, { sid, user, currentGen: generation, createdAt: Date.now() });
      state.audit.logins.push({ sid, user, generation, at: Date.now() });
      const setCookies = [
        `rot_grace=${value}; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Lax; Secure`,
      ];
      if (fullUrl.searchParams.get("format") === "json") {
        return sendJson(
          res,
          200,
          { ok: true, sid, user, generation },
          { "Set-Cookie": setCookies },
        );
      }
      return sendHtml(
        res,
        200,
        `<!doctype html><html><body>
          <h1 id="logged-in">Signed in as ${user}</h1>
          <p>Session ID: <code id="sid">${sid}</code></p>
          <a href="/">Back to app</a>
          <script>window.__loginSid = ${JSON.stringify(sid)};</script>
        </body></html>`,
        { "Set-Cookie": setCookies },
      );
    }

    if (pathname === "/api/rotate" && req.method === "POST") {
      const s = getToken(cookies);
      if (s.error) return sendJson(res, 401, { ok: false, error: s.error });
      if (s.tok.generation !== s.session.currentGen) {
        return sendJson(res, 401, {
          ok: false,
          error: "cannot_rotate_stale_generation",
          generation: s.tok.generation,
          currentGeneration: s.session.currentGen,
        });
      }
      const now = Date.now();
      // Old generation stays valid for graceSeconds; no revocation.
      for (const [v, t] of state.tokens.entries()) {
        if (t.sid === s.session.sid && t.generation === s.session.currentGen) {
          t.expiresAt = now + state.graceSeconds * 1000;
        }
      }
      const newGen = s.session.currentGen + 1;
      s.session.currentGen = newGen;
      const value = mintToken(s.session.sid, newGen, s.session.user);
      state.audit.rotations.push({
        sid: s.session.sid,
        from: s.tok.generation,
        to: newGen,
        graceSeconds: state.graceSeconds,
        at: now,
      });
      return sendJson(
        res,
        200,
        {
          ok: true,
          user: s.session.user,
          sid: s.session.sid,
          generation: newGen,
          previousGenerationValidFor: state.graceSeconds,
        },
        { "Set-Cookie": [`rot_grace=${value}; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Lax; Secure`] },
      );
    }

    if (pathname === "/api/me") {
      const s = getToken(cookies);
      if (s.error) return sendJson(res, 401, { ok: false, error: s.error });
      const info = {
        ok: true,
        user: s.session.user,
        sid: s.session.sid,
        generation: s.tok.generation,
        currentGeneration: s.session.currentGen,
        isCurrent: s.tok.generation === s.session.currentGen,
      };
      state.audit.authenticatedRequests.push({ ...info, path: pathname, at: Date.now() });
      return sendJson(res, 200, info);
    }

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found", pathname });
  });

  return { server, state, ...attachServer(server) };
}

/* -------------------------------------------------------------------------- */
/* 3. dbsc-strict.test — Strict LATEST-generation-only DBSC vault              */
/* -------------------------------------------------------------------------- */

export function createDbscStrictApp({ ttlSeconds = 3, tls } = {}) {
  const state = {
    mode: "dbsc-strict",
    ttlSeconds,
    pendingRegistrations: new Map(), // sid -> { user, challenge, createdAt }
    sessions: new Map(), // sid -> session record
    tokens: new Map(), // cookieValue -> { sid, generation, expiresAt, kind, user }
    audit: {
      logins: [],
      registrations: [],
      refreshes: [],
      challengesIssued: [],
      terminatedSessions: [],
      authenticatedRequests: [],
      rejectedRequests: [],
      skippedHeadersSeen: [],
      staleGenerationsRejected: [],
    },
  };

  function buildSetCookies(sid, user, generation) {
    const tok = mintDbscToken(state, sid, user, generation, "bound");
    return [`dbsc_auth=${tok.value}; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Strict; Secure`];
  }

  const server = https.createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    const host = req.headers.host || "dbsc-strict.test";
    const fullUrl = new URL(req.url || "/", `https://${host}`);
    const pathname = fullUrl.pathname;
    const cookies = parseCookies(req.headers.cookie);
    const skippedHeader = req.headers["secure-session-skipped"] || null;
    if (skippedHeader) {
      state.audit.skippedHeadersSeen.push({ path: pathname, value: skippedHeader, at: Date.now() });
    }

    if (pathname === "/.well-known/device-bound-sessions") {
      return sendJson(res, 200, {
        registering_origins: [`https://${host}`],
      });
    }

    if (pathname === "/api/audit") {
      const sessionsSummary = {};
      for (const [sid, s] of state.sessions.entries()) {
        sessionsSummary[sid] = {
          user: s.user,
          alg: s.alg,
          keyThumbprint: s.keyThumbprint,
          generation: s.generation,
          refreshCount: s.refreshCount,
          terminated: s.terminated,
          registeredAt: s.registeredAt,
          lastRefreshAt: s.lastRefreshAt,
        };
      }
      return sendJson(res, 200, {
        mode: state.mode,
        ttlSeconds: state.ttlSeconds,
        sessions: sessionsSummary,
        audit: state.audit,
      });
    }

    if (pathname === "/api/policy") {
      if (req.method === "POST") {
        const raw = await readBody(req);
        let body = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {}
        if (typeof body.ttlSeconds === "number" && body.ttlSeconds >= 1) {
          state.ttlSeconds = body.ttlSeconds;
        }
        return sendJson(res, 200, { ok: true, mode: state.mode, ttlSeconds: state.ttlSeconds });
      }
      return sendJson(res, 200, { ok: true, mode: state.mode, ttlSeconds: state.ttlSeconds });
    }

    if (pathname === "/") {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>dbsc-strict.test — latest-generation-only DBSC</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 760px; margin: 32px auto; padding: 0 16px; background: #0f1115; color: #e6edf3; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 20px; margin: 16px 0; }
    button { background: #238636; color: #fff; border: none; padding: 10px 16px; border-radius: 6px; cursor: pointer; font-weight: 600; margin-right: 8px; }
    button.secondary { background: #30363d; }
    input { width: 100%; padding: 8px; border-radius: 6px; border: 1px solid #30363d; background: #0d1117; color: #fff; }
    pre { background: #0d1117; padding: 12px; border-radius: 6px; overflow: auto; }
  </style>
</head>
<body>
  <h1>dbsc-strict.test <small>(TTL=${state.ttlSeconds}s, latest-generation only)</small></h1>
  <div class="card">
    <form method="POST" action="/login">
      <input name="user" value="dev@dbsc-strict.test" />
      <button type="submit">Sign in (DBSC)</button>
    </form>
    <div style="margin-top:12px;">
      <button class="secondary" onclick="checkMe()">Check /api/me</button>
      <button class="secondary" onclick="doLogout()">Log out</button>
    </div>
  </div>
  <div class="card">
    <h3>Status</h3>
    <pre id="status">Not checked yet.</pre>
  </div>
  <script>
    async function checkMe() {
      var r = await fetch('/api/me', { credentials: 'include' });
      var data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
      return { status: r.status, data: data };
    }
    async function doLogout() {
      var r = await fetch('/logout', { method: 'POST', credentials: 'include' });
      var data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
    }
    window.__dbscCheckMe = checkMe;
  </script>
</body>
</html>`;
      return sendHtml(res, 200, html);
    }

    if (pathname === "/login") {
      let user = fullUrl.searchParams.get("user") || "dev@dbsc-strict.test";
      if (req.method === "POST") {
        const body = await readBody(req);
        const params = new URLSearchParams(body);
        if (params.get("user")) user = params.get("user");
      }
      const sid = `sid_${randomHex(8)}`;
      const challenge = `reg_${randomHex(16)}`;
      state.pendingRegistrations.set(sid, { user, challenge, createdAt: Date.now() });
      state.audit.logins.push({ sid, user, mode: state.mode, at: Date.now() });

      const initTok = mintDbscToken(state, sid, user, 0, "initial");
      const setCookies = [
        `dbsc_auth=${initTok.value}; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Strict; Secure`,
      ];
      const regHeader = `(ES256 RS256);challenge="${challenge}";path="/dbsc/register?sid=${sid}"`;
      const headers = {
        "Secure-Session-Registration": regHeader,
        "Set-Cookie": setCookies,
      };
      if (fullUrl.searchParams.get("format") === "json") {
        return sendJson(res, 200, { ok: true, sid, user, challengeIssued: true }, headers);
      }
      return sendHtml(
        res,
        200,
        `<!doctype html><html><body>
          <h1 id="logged-in">Signed in as ${user}</h1>
          <p>Session ID: <code id="sid">${sid}</code></p>
          <a href="/dashboard">Go to dashboard</a>
          <script>window.__loginSid = ${JSON.stringify(sid)};</script>
        </body></html>`,
        headers,
      );
    }

    if (pathname === "/dbsc/register") {
      const sid = fullUrl.searchParams.get("sid");
      const pending = sid ? state.pendingRegistrations.get(sid) : null;
      if (!pending) {
        return sendJson(res, 400, { ok: false, error: "unknown_pending_registration" });
      }
      const jwtStr = req.headers["secure-session-response"];
      const check = verifyDbscJwt(jwtStr, {
        expectedChallenge: pending.challenge,
        expectedUrl: fullUrl.toString(),
      });
      if (!check.ok) {
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: `registration_jwt_failed:${check.error}`,
          at: Date.now(),
        });
        return sendJson(res, 403, { ok: false, error: check.error });
      }

      state.pendingRegistrations.delete(sid);
      const now = Date.now();
      const session = {
        sid,
        user: pending.user,
        alg: check.alg,
        publicKey: check.publicKey,
        keyThumbprint: check.thumbprint,
        generation: 1,
        refreshCount: 0,
        activeChallenge: null,
        terminated: false,
        registeredAt: now,
        lastRefreshAt: null,
      };
      state.sessions.set(sid, session);
      state.audit.registrations.push({
        sid,
        user: pending.user,
        alg: check.alg,
        keyThumbprint: check.thumbprint,
        challenge: pending.challenge,
        signatureVerified: true,
        at: now,
      });

      const setCookies = buildSetCookies(sid, session.user, session.generation);
      const config = makeSessionConfig("strict", host, sid, "dbsc_auth");
      return sendJson(res, 200, config, { "Set-Cookie": setCookies });
    }

    if (pathname === "/dbsc/refresh") {
      const rawSid = req.headers["sec-secure-session-id"] || req.headers["sec-session-id"];
      const sid = stripOptionalQuotes(rawSid);
      const session = sid ? state.sessions.get(sid) : null;
      if (!session) {
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: "unknown_session_id",
          at: Date.now(),
        });
        return sendJson(res, 404, { ok: false, error: "unknown_session" });
      }

      if (session.terminated) {
        return sendJson(res, 200, { session_identifier: sid, continue: false });
      }

      const jwtStr = req.headers["secure-session-response"];
      if (!jwtStr || !session.activeChallenge) {
        const challenge = `chg_${randomHex(16)}`;
        session.activeChallenge = challenge;
        state.audit.challengesIssued.push({ sid, challenge, at: Date.now() });
        return sendJson(
          res,
          403,
          { ok: false, error: "challenge_required" },
          { "Secure-Session-Challenge": `"${challenge}";id="${sid}"` },
        );
      }

      const check = verifyDbscJwt(jwtStr, {
        expectedChallenge: session.activeChallenge,
        expectedUrl: fullUrl.toString(),
        existingPublicKey: session.publicKey,
      });
      if (!check.ok) {
        if (check.error === "challenge_mismatch") {
          const challenge = `chg_${randomHex(16)}`;
          session.activeChallenge = challenge;
          state.audit.challengesIssued.push({
            sid,
            challenge,
            reason: "stale_retry",
            at: Date.now(),
          });
          return sendJson(
            res,
            403,
            { ok: false, error: "challenge_mismatch_retry" },
            { "Secure-Session-Challenge": `"${challenge}";id="${sid}"` },
          );
        }
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: `refresh_jwt_failed:${check.error}`,
          at: Date.now(),
        });
        return sendJson(res, 401, { ok: false, error: check.error });
      }

      const verifiedChallenge = session.activeChallenge;
      session.activeChallenge = null;
      session.generation += 1;
      session.refreshCount += 1;
      session.lastRefreshAt = Date.now();

      state.audit.refreshes.push({
        sid,
        generation: session.generation,
        refreshCount: session.refreshCount,
        alg: session.alg,
        keyThumbprint: session.keyThumbprint,
        challenge: verifiedChallenge,
        signatureVerified: true,
        at: session.lastRefreshAt,
      });

      const setCookies = buildSetCookies(sid, session.user, session.generation);
      const config = makeSessionConfig("strict", host, sid, "dbsc_auth");
      return sendJson(res, 200, config, { "Set-Cookie": setCookies });
    }

    if (pathname === "/logout") {
      const tok = cookies.dbsc_auth ? state.tokens.get(cookies.dbsc_auth) : null;
      if (tok && state.sessions.has(tok.sid)) {
        const s = state.sessions.get(tok.sid);
        s.terminated = true;
        state.audit.terminatedSessions.push({ sid: tok.sid, at: Date.now() });
      }
      return sendJson(
        res,
        200,
        { ok: true, terminated: tok?.sid || null },
        {
          "Set-Cookie": ["dbsc_auth=; Path=/; Max-Age=0; Secure"],
        },
      );
    }

    if (pathname === "/api/me" || pathname === "/dashboard") {
      const now = Date.now();
      const clockSkewGraceMs = 400;

      const tok = cookies.dbsc_auth ? state.tokens.get(cookies.dbsc_auth) : null;
      const session = tok ? state.sessions.get(tok.sid) : null;

      // CRITICAL FIX (evidence.md): accept ONLY the latest generation.
      // Any older generation — EVEN IF UNEXPIRED — is rejected.
      if (tok && session && tok.generation !== session.generation) {
        state.audit.staleGenerationsRejected.push({
          sid: tok.sid,
          presentedGeneration: tok.generation,
          currentGeneration: session.generation,
          unexpired: tok.expiresAt + clockSkewGraceMs >= now,
          skippedHeader,
          at: now,
        });
        return sendJson(res, 401, {
          ok: false,
          error: "stale_generation_rejected",
          presentedGeneration: tok.generation,
          currentGeneration: session.generation,
        });
      }

      const valid =
        tok &&
        tok.expiresAt + clockSkewGraceMs >= now &&
        (!session || !session.terminated);
      if (!valid) {
        state.audit.rejectedRequests.push({
          path: pathname,
          reason: !tok
            ? "missing_cookie"
            : tok.expiresAt + clockSkewGraceMs < now
              ? "expired_cookie"
              : "terminated",
          cookieGeneration: tok?.generation ?? null,
          skippedHeader,
          at: now,
        });
        return sendJson(res, 401, {
          ok: false,
          error: !tok ? "missing_bound_cookie" : "expired_bound_cookie",
          skippedHeader,
        });
      }

      const info = {
        ok: true,
        mode: state.mode,
        user: tok.user,
        sessionId: tok.sid,
        generation: tok.generation,
        dbscRegistered: Boolean(session),
        refreshCount: session?.refreshCount ?? 0,
        keyThumbprint: session?.keyThumbprint ?? null,
      };
      state.audit.authenticatedRequests.push({ ...info, path: pathname, at: now });
      return pathname === "/dashboard"
        ? sendHtml(res, 200, `<pre id="dashboard">${JSON.stringify(info, null, 2)}</pre>`)
        : sendJson(res, 200, info);
    }

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found", pathname });
  });

  return { server, state, ...attachServer(server) };
}

/* -------------------------------------------------------------------------- */
/* 4. enterprise.test + a.enterprise.test + idp.sso.test — SSO + enterprise DBSC */
/* -------------------------------------------------------------------------- */

export function createEnterpriseApp({ ttlSeconds = 3, tls } = {}) {
  const state = {
    mode: "enterprise",
    ttlSeconds,
    codes: new Map(), // code -> { user, used, createdAt }
    pendingRegistrations: new Map(),
    sessions: new Map(),
    tokens: new Map(),
    audit: {
      ssoAuthorizations: [],
      ssoCallbacks: [],
      logins: [],
      registrations: [],
      refreshes: [],
      challengesIssued: [],
      terminatedSessions: [],
      authenticatedRequests: [],
      rejectedRequests: [],
      skippedHeadersSeen: [],
    },
  };

  function buildSetCookies(sid, user, generation) {
    const web = mintDbscToken(state, sid, user, generation, "bound");
    const api = mintDbscToken(state, sid, user, generation, "bound");
    return [
      `ent_web=${web.value}; Domain=enterprise.test; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Lax; Secure`,
      `ent_api=${api.value}; Domain=enterprise.test; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Lax; Secure`,
    ];
  }

  function buildInitialCookies(sid, user) {
    const w = mintDbscToken(state, sid, user, 0, "initial");
    const a = mintDbscToken(state, sid, user, 0, "initial");
    return [
      `ent_web=${w.value}; Domain=enterprise.test; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Lax; Secure`,
      `ent_api=${a.value}; Domain=enterprise.test; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Lax; Secure`,
    ];
  }

  function issueRegistration(user) {
    const sid = `sid_${randomHex(8)}`;
    const challenge = `reg_${randomHex(16)}`;
    state.pendingRegistrations.set(sid, { user, challenge, createdAt: Date.now() });
    return {
      sid,
      challenge,
      header: `(ES256 RS256);challenge="${challenge}";path="/dbsc/register?sid=${sid}"`,
    };
  }

  function subdomainPage(hn) {
    return `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>${hn}</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;background:#0f1115;color:#e6edf3;}</style>
</head>
<body>
  <h1>${hn}</h1>
  <p>Registered enterprise subdomain. Cookies with <code>Domain=enterprise.test</code> apply here.</p>
  <pre id="whoami">loading…</pre>
  <script>
    fetch('/api/me', { credentials: 'include' }).then(function (r) { return r.json(); }).then(function (d) {
      document.getElementById('whoami').textContent = JSON.stringify(d, null, 2);
    }).catch(function (e) { document.getElementById('whoami').textContent = 'error: ' + e.message; });
  </script>
</body>
</html>`;
  }

  const server = https.createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    const host = req.headers.host || "enterprise.test";
    const hn = hostnameOf(host);
    const fullUrl = new URL(req.url || "/", `https://${host}`);
    const pathname = fullUrl.pathname;
    const cookies = parseCookies(req.headers.cookie);
    const skippedHeader = req.headers["secure-session-skipped"] || null;
    if (skippedHeader) {
      state.audit.skippedHeadersSeen.push({ path: pathname, value: skippedHeader, at: Date.now() });
    }

    /* ---- SSO IdP: idp.sso.test ---- */
    if (hn === "idp.sso.test") {
      if (pathname === "/authorize") {
        const user = fullUrl.searchParams.get("user") || "alex@enterprise.test";
        const returnTo =
          fullUrl.searchParams.get("return_to") || `https://enterprise.test:${fullUrl.port}/callback`;
        const code = `sso_${randomHex(16)}`;
        state.codes.set(code, { user, used: false, createdAt: Date.now() });
        state.audit.ssoAuthorizations.push({ code, user, at: Date.now() });
        const idpCookie = `idp_sso=${randomHex(16)}; Domain=sso.test; Path=/; Max-Age=3600; SameSite=Lax; Secure`;
        const callback = `${returnTo}?code=${code}&user=${encodeURIComponent(user)}`;
        res.writeHead(302, {
          Location: callback,
          "Set-Cookie": idpCookie,
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }
      return sendJson(res, 404, { ok: false, error: "not_found", host: hn, pathname });
    }

    /* ---- Registered subdomains: a/b.enterprise.test ---- */
    if (hn === "a.enterprise.test" || hn === "b.enterprise.test") {
      if (pathname === "/") return sendHtml(res, 200, subdomainPage(hn));
      if (pathname === "/api/me") {
        const now = Date.now();
        const clockSkewGraceMs = 400;
        const webTok = cookies.ent_web ? state.tokens.get(cookies.ent_web) : null;
        const apiTok = cookies.ent_api ? state.tokens.get(cookies.ent_api) : null;
        const session = webTok ? state.sessions.get(webTok.sid) : null;
        const valid =
          webTok &&
          apiTok &&
          webTok.sid === apiTok.sid &&
          webTok.expiresAt + clockSkewGraceMs >= now &&
          apiTok.expiresAt + clockSkewGraceMs >= now &&
          (!session || (!session.terminated && webTok.generation === session.generation && apiTok.generation === session.generation));
        if (!valid) {
          state.audit.rejectedRequests.push({
            path: `${hn}${pathname}`,
            reason: !webTok || !apiTok ? "missing_enterprise_cookies" : "expired_or_stale_or_terminated",
            at: now,
          });
          return sendJson(res, 401, { ok: false, error: "unauthorized_enterprise_subdomain" });
        }
        const info = {
          ok: true,
          mode: state.mode,
          host: hn,
          user: webTok.user,
          sessionId: webTok.sid,
          generation: webTok.generation,
          dbscRegistered: Boolean(session),
          refreshCount: session?.refreshCount ?? 0,
          keyThumbprint: session?.keyThumbprint ?? null,
        };
        state.audit.authenticatedRequests.push({ ...info, path: `${hn}${pathname}`, at: now });
        return sendJson(res, 200, info);
      }
      return sendJson(res, 404, { ok: false, error: "not_found", host: hn, pathname });
    }

    /* ---- Main app: enterprise.test ---- */

    if (pathname === "/.well-known/device-bound-sessions") {
      return sendJson(res, 200, {
        registering_origins: [
          `https://${host}`,
          `https://a.enterprise.test:${fullUrl.port}`,
          `https://b.enterprise.test:${fullUrl.port}`,
        ],
      });
    }

    if (pathname === "/api/audit") {
      const sessionsSummary = {};
      for (const [sid, s] of state.sessions.entries()) {
        sessionsSummary[sid] = {
          user: s.user,
          alg: s.alg,
          keyThumbprint: s.keyThumbprint,
          generation: s.generation,
          refreshCount: s.refreshCount,
          terminated: s.terminated,
          registeredAt: s.registeredAt,
          lastRefreshAt: s.lastRefreshAt,
        };
      }
      return sendJson(res, 200, {
        mode: state.mode,
        ttlSeconds: state.ttlSeconds,
        sessions: sessionsSummary,
        audit: state.audit,
      });
    }

    if (pathname === "/sso-login") {
      const user = fullUrl.searchParams.get("user") || "alex@enterprise.test";
      const returnTo = `https://enterprise.test:${fullUrl.port}/callback`;
      const idpUrl = `https://idp.sso.test:${fullUrl.port}/authorize?user=${encodeURIComponent(
        user,
      )}&return_to=${encodeURIComponent(returnTo)}`;
      res.writeHead(302, { Location: idpUrl, "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (pathname === "/callback") {
      const code = fullUrl.searchParams.get("code");
      const entry = code ? state.codes.get(code) : null;
      if (!entry || entry.used) {
        state.audit.rejectedRequests.push({
          path: pathname,
          reason: "invalid_or_reused_code",
          at: Date.now(),
        });
        return sendJson(res, 400, { ok: false, error: "invalid_code" });
      }
      entry.used = true;
      const user = entry.user;
      const reg = issueRegistration(user);
      state.audit.ssoCallbacks.push({ code, sid: reg.sid, user, at: Date.now() });
      const setCookies = buildInitialCookies(reg.sid, user);
      return sendJson(
        res,
        200,
        { ok: true, sid: reg.sid, user, ssoComplete: true },
        { "Set-Cookie": setCookies, "Secure-Session-Registration": reg.header },
      );
    }

    if (pathname === "/login") {
      let user = fullUrl.searchParams.get("user") || "alex@enterprise.test";
      if (req.method === "POST") {
        const body = await readBody(req);
        const params = new URLSearchParams(body);
        if (params.get("user")) user = params.get("user");
      }
      const reg = issueRegistration(user);
      state.audit.logins.push({ sid: reg.sid, user, mode: state.mode, at: Date.now() });
      const setCookies = buildInitialCookies(reg.sid, user);
      const headers = {
        "Secure-Session-Registration": reg.header,
        "Set-Cookie": setCookies,
      };
      if (fullUrl.searchParams.get("format") === "json") {
        return sendJson(res, 200, { ok: true, sid: reg.sid, user, challengeIssued: true }, headers);
      }
      return sendHtml(
        res,
        200,
        `<!doctype html><html><body>
          <h1 id="logged-in">Signed in as ${user}</h1>
          <p>Session ID: <code id="sid">${reg.sid}</code></p>
          <a href="/dashboard">Go to dashboard</a>
          <script>window.__loginSid = ${JSON.stringify(reg.sid)};</script>
        </body></html>`,
        headers,
      );
    }

    if (pathname === "/dbsc/register") {
      const sid = fullUrl.searchParams.get("sid");
      const pending = sid ? state.pendingRegistrations.get(sid) : null;
      if (!pending) {
        return sendJson(res, 400, { ok: false, error: "unknown_pending_registration" });
      }
      const jwtStr = req.headers["secure-session-response"];
      const check = verifyDbscJwt(jwtStr, {
        expectedChallenge: pending.challenge,
        expectedUrl: fullUrl.toString(),
      });
      if (!check.ok) {
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: `registration_jwt_failed:${check.error}`,
          at: Date.now(),
        });
        return sendJson(res, 403, { ok: false, error: check.error });
      }
      state.pendingRegistrations.delete(sid);
      const now = Date.now();
      const session = {
        sid,
        user: pending.user,
        alg: check.alg,
        publicKey: check.publicKey,
        keyThumbprint: check.thumbprint,
        generation: 1,
        refreshCount: 0,
        activeChallenge: null,
        terminated: false,
        registeredAt: now,
        lastRefreshAt: null,
      };
      state.sessions.set(sid, session);
      state.audit.registrations.push({
        sid,
        user: pending.user,
        alg: check.alg,
        keyThumbprint: check.thumbprint,
        challenge: pending.challenge,
        signatureVerified: true,
        at: now,
      });
      const setCookies = buildSetCookies(sid, session.user, session.generation);
      const config = makeSessionConfig("enterprise", host, sid, "ent_web");
      return sendJson(res, 200, config, { "Set-Cookie": setCookies });
    }

    if (pathname === "/dbsc/refresh") {
      const rawSid = req.headers["sec-secure-session-id"] || req.headers["sec-session-id"];
      const sid = stripOptionalQuotes(rawSid);
      const session = sid ? state.sessions.get(sid) : null;
      if (!session) {
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: "unknown_session_id",
          at: Date.now(),
        });
        return sendJson(res, 404, { ok: false, error: "unknown_session" });
      }
      if (session.terminated) {
        return sendJson(res, 200, { session_identifier: sid, continue: false });
      }
      const jwtStr = req.headers["secure-session-response"];
      if (!jwtStr || !session.activeChallenge) {
        const challenge = `chg_${randomHex(16)}`;
        session.activeChallenge = challenge;
        state.audit.challengesIssued.push({ sid, challenge, at: Date.now() });
        return sendJson(
          res,
          403,
          { ok: false, error: "challenge_required" },
          { "Secure-Session-Challenge": `"${challenge}";id="${sid}"` },
        );
      }
      const check = verifyDbscJwt(jwtStr, {
        expectedChallenge: session.activeChallenge,
        expectedUrl: fullUrl.toString(),
        existingPublicKey: session.publicKey,
      });
      if (!check.ok) {
        if (check.error === "challenge_mismatch") {
          const challenge = `chg_${randomHex(16)}`;
          session.activeChallenge = challenge;
          state.audit.challengesIssued.push({
            sid,
            challenge,
            reason: "stale_retry",
            at: Date.now(),
          });
          return sendJson(
            res,
            403,
            { ok: false, error: "challenge_mismatch_retry" },
            { "Secure-Session-Challenge": `"${challenge}";id="${sid}"` },
          );
        }
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: `refresh_jwt_failed:${check.error}`,
          at: Date.now(),
        });
        return sendJson(res, 401, { ok: false, error: check.error });
      }
      const verifiedChallenge = session.activeChallenge;
      session.activeChallenge = null;
      session.generation += 1;
      session.refreshCount += 1;
      session.lastRefreshAt = Date.now();
      state.audit.refreshes.push({
        sid,
        generation: session.generation,
        refreshCount: session.refreshCount,
        alg: session.alg,
        keyThumbprint: session.keyThumbprint,
        challenge: verifiedChallenge,
        signatureVerified: true,
        at: session.lastRefreshAt,
      });
      const setCookies = buildSetCookies(sid, session.user, session.generation);
      const config = makeSessionConfig("enterprise", host, sid, "ent_web");
      return sendJson(res, 200, config, { "Set-Cookie": setCookies });
    }

    if (pathname === "/logout") {
      const boundVal = cookies.ent_web;
      const tok = boundVal ? state.tokens.get(boundVal) : null;
      if (tok && state.sessions.has(tok.sid)) {
        const s = state.sessions.get(tok.sid);
        s.terminated = true;
        state.audit.terminatedSessions.push({ sid: tok.sid, at: Date.now() });
      }
      return sendJson(
        res,
        200,
        { ok: true, terminated: tok?.sid || null },
        {
          "Set-Cookie": [
            "ent_web=; Domain=enterprise.test; Path=/; Max-Age=0; Secure",
            "ent_api=; Domain=enterprise.test; Path=/; Max-Age=0; Secure",
            "idp_sso=; Domain=sso.test; Path=/; Max-Age=0; Secure",
          ],
        },
      );
    }

    if (pathname === "/api/me" || pathname === "/dashboard") {
      const now = Date.now();
      const clockSkewGraceMs = 400;
      const webTok = cookies.ent_web ? state.tokens.get(cookies.ent_web) : null;
      const apiTok = cookies.ent_api ? state.tokens.get(cookies.ent_api) : null;
      const session = webTok ? state.sessions.get(webTok.sid) : null;
      const valid =
        webTok &&
        apiTok &&
        webTok.sid === apiTok.sid &&
        webTok.expiresAt + clockSkewGraceMs >= now &&
        apiTok.expiresAt + clockSkewGraceMs >= now &&
        (!session || (!session.terminated && webTok.generation === session.generation && apiTok.generation === session.generation));
      if (!valid) {
        state.audit.rejectedRequests.push({
          path: pathname,
          reason: !webTok || !apiTok ? "missing_enterprise_cookies" : "expired_or_terminated",
          skippedHeader,
          at: now,
        });
        return sendJson(res, 401, {
          ok: false,
          error: "unauthorized_enterprise",
          skippedHeader,
        });
      }
      const info = {
        ok: true,
        mode: state.mode,
        host,
        user: webTok.user,
        sessionId: webTok.sid,
        generation: webTok.generation,
        dbscRegistered: Boolean(session),
        refreshCount: session?.refreshCount ?? 0,
        keyThumbprint: session?.keyThumbprint ?? null,
      };
      state.audit.authenticatedRequests.push({ ...info, path: pathname, at: now });
      return pathname === "/dashboard"
        ? sendHtml(res, 200, `<pre id="dashboard">${JSON.stringify(info, null, 2)}</pre>`)
        : sendJson(res, 200, info);
    }

    if (pathname === "/") {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>enterprise.test — SSO + enterprise DBSC</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 760px; margin: 32px auto; padding: 0 16px; background: #0f1115; color: #e6edf3; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 20px; margin: 16px 0; }
    button { background: #238636; color: #fff; border: none; padding: 10px 16px; border-radius: 6px; cursor: pointer; font-weight: 600; margin-right: 8px; }
    button.secondary { background: #30363d; }
    input { width: 100%; padding: 8px; border-radius: 6px; border: 1px solid #30363d; background: #0d1117; color: #fff; }
    pre { background: #0d1117; padding: 12px; border-radius: 6px; overflow: auto; }
  </style>
</head>
<body>
  <h1>enterprise.test <small>(multi-domain SSO)</small></h1>
  <div class="card">
    <form method="GET" action="/sso-login">
      <input name="user" value="alex@enterprise.test" />
      <button type="submit">Sign in via idp.sso.test (SSO)</button>
    </form>
    <p style="margin:12px 0 0;color:#8b949e">Fast path — direct login (no SSO redirect):</p>
    <form method="POST" action="/login">
      <input name="user" value="alex@enterprise.test" />
      <button class="secondary" type="submit">Direct sign in</button>
    </form>
  </div>
  <div class="card">
    <button class="secondary" onclick="checkMe()">Check /api/me</button>
  </div>
  <div class="card">
    <h3>Status</h3>
    <pre id="status">Not checked yet.</pre>
  </div>
  <script>
    async function checkMe() {
      var r = await fetch('/api/me', { credentials: 'include' });
      var data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
      return { status: r.status, data: data };
    }
    window.__entCheckMe = checkMe;
  </script>
</body>
</html>`;
      return sendHtml(res, 200, html);
    }

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found", host: hn, pathname });
  });

  return { server, state, ...attachServer(server) };
}

/* -------------------------------------------------------------------------- */
/* 5. workspace.test — Hybrid DBSC + unbound fallback + policy toggles         */
/* -------------------------------------------------------------------------- */

export function createWorkspaceApp({ ttlSeconds = 3, tls } = {}) {
  const state = {
    mode: "workspace",
    ttlSeconds,
    requireDbsc: false,
    requireVerificationOnNewClient: false,
    verifiedClients: new Set(), // user-agent strings that have been verified
    pendingRegistrations: new Map(),
    sessions: new Map(),
    tokens: new Map(),
    audit: {
      logins: [],
      registrations: [],
      refreshes: [],
      challengesIssued: [],
      terminatedSessions: [],
      authenticatedRequests: [],
      rejectedRequests: [],
      skippedHeadersSeen: [],
      clientVerificationRequired: [],
    },
  };

  function buildBoundCookies(sid, user, generation) {
    const tok = mintDbscToken(state, sid, user, generation, "bound");
    return [`ws_bound=${tok.value}; Path=/; Max-Age=${state.ttlSeconds}; SameSite=Strict; Secure`];
  }

  function clientVerificationGate(fullUrl, req) {
    if (!state.requireVerificationOnNewClient) return null;
    const ua = req.headers["user-agent"] || "";
    const isNewParam = fullUrl.searchParams.get("client") === "new";
    if (isNewParam || !state.verifiedClients.has(ua)) {
      state.audit.clientVerificationRequired.push({
        path: fullUrl.pathname,
        userAgent: ua,
        clientParam: isNewParam ? "new" : null,
        at: Date.now(),
      });
      return { ok: false, error: "site_verification_required" };
    }
    return null;
  }

  const server = https.createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    const host = req.headers.host || "workspace.test";
    const fullUrl = new URL(req.url || "/", `https://${host}`);
    const pathname = fullUrl.pathname;
    const cookies = parseCookies(req.headers.cookie);
    const skippedHeader = req.headers["secure-session-skipped"] || null;
    if (skippedHeader) {
      state.audit.skippedHeadersSeen.push({ path: pathname, value: skippedHeader, at: Date.now() });
    }

    if (pathname === "/.well-known/device-bound-sessions") {
      return sendJson(res, 200, {
        registering_origins: [`https://${host}`],
      });
    }

    if (pathname === "/api/audit") {
      const sessionsSummary = {};
      for (const [sid, s] of state.sessions.entries()) {
        sessionsSummary[sid] = {
          user: s.user,
          alg: s.alg,
          keyThumbprint: s.keyThumbprint,
          generation: s.generation,
          refreshCount: s.refreshCount,
          terminated: s.terminated,
          registeredAt: s.registeredAt,
          lastRefreshAt: s.lastRefreshAt,
        };
      }
      return sendJson(res, 200, {
        mode: state.mode,
        ttlSeconds: state.ttlSeconds,
        requireDbsc: state.requireDbsc,
        requireVerificationOnNewClient: state.requireVerificationOnNewClient,
        verifiedClients: [...state.verifiedClients],
        sessions: sessionsSummary,
        audit: state.audit,
      });
    }

    if (pathname === "/api/policy" && req.method === "POST") {
      const raw = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {}
      if (typeof body.requireDbsc === "boolean") state.requireDbsc = body.requireDbsc;
      if (typeof body.requireVerificationOnNewClient === "boolean") {
        state.requireVerificationOnNewClient = body.requireVerificationOnNewClient;
      }
      if (typeof body.ttlSeconds === "number" && body.ttlSeconds >= 1) {
        state.ttlSeconds = body.ttlSeconds;
      }
      return sendJson(res, 200, {
        ok: true,
        requireDbsc: state.requireDbsc,
        requireVerificationOnNewClient: state.requireVerificationOnNewClient,
        ttlSeconds: state.ttlSeconds,
      });
    }

    if (pathname === "/api/policy") {
      return sendJson(res, 200, {
        ok: true,
        requireDbsc: state.requireDbsc,
        requireVerificationOnNewClient: state.requireVerificationOnNewClient,
        ttlSeconds: state.ttlSeconds,
      });
    }

    if (pathname === "/api/verify-client" && req.method === "POST") {
      const raw = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {}
      const client = body.client || req.headers["user-agent"] || "default";
      state.verifiedClients.add(client);
      return sendJson(res, 200, { ok: true, verifiedClients: [...state.verifiedClients] });
    }

    if (pathname === "/") {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>workspace.test — hybrid DBSC + fallback</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 760px; margin: 32px auto; padding: 0 16px; background: #0f1115; color: #e6edf3; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 20px; margin: 16px 0; }
    button { background: #238636; color: #fff; border: none; padding: 10px 16px; border-radius: 6px; cursor: pointer; font-weight: 600; margin-right: 8px; }
    button.secondary { background: #30363d; }
    input { width: 100%; padding: 8px; border-radius: 6px; border: 1px solid #30363d; background: #0d1117; color: #fff; }
    pre { background: #0d1117; padding: 12px; border-radius: 6px; overflow: auto; }
  </style>
</head>
<body>
  <h1>workspace.test <small>(hybrid DBSC + unbound fallback)</small></h1>
  <div class="card">
    <form method="POST" action="/login">
      <input name="user" value="pat@workspace.test" />
      <button type="submit">Sign in (hybrid)</button>
    </form>
  </div>
  <div class="card">
    <button class="secondary" onclick="checkMe()">Check /api/me</button>
    <button class="secondary" onclick="doLogout()">Log out</button>
  </div>
  <div class="card">
    <h3>Status</h3>
    <pre id="status">Not checked yet.</pre>
  </div>
  <script>
    async function checkMe() {
      var r = await fetch('/api/me', { credentials: 'include' });
      var data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
      return { status: r.status, data: data };
    }
    async function doLogout() {
      var r = await fetch('/logout', { method: 'POST', credentials: 'include' });
      var data = await r.json();
      document.getElementById('status').textContent = JSON.stringify({ status: r.status, ...data }, null, 2);
    }
    window.__wsCheckMe = checkMe;
  </script>
</body>
</html>`;
      return sendHtml(res, 200, html);
    }

    if (pathname === "/login") {
      let user = fullUrl.searchParams.get("user") || "pat@workspace.test";
      if (req.method === "POST") {
        const body = await readBody(req);
        const params = new URLSearchParams(body);
        if (params.get("user")) user = params.get("user");
      }
      state.verifiedClients.add(req.headers["user-agent"] || "");
      const sid = `sid_${randomHex(8)}`;
      const challenge = `reg_${randomHex(16)}`;
      state.pendingRegistrations.set(sid, { user, challenge, createdAt: Date.now() });
      state.audit.logins.push({ sid, user, mode: state.mode, at: Date.now() });

      const fb = mintDbscToken(state, sid, user, 0, "unbound");
      const setCookies = [
        `ws_fallback=${fb.value}; Path=/; Max-Age=3600; SameSite=Strict; Secure`,
      ];
      const regHeader = `(ES256 RS256);challenge="${challenge}";path="/dbsc/register?sid=${sid}"`;
      const headers = {
        "Secure-Session-Registration": regHeader,
        "Set-Cookie": setCookies,
      };
      if (fullUrl.searchParams.get("format") === "json") {
        return sendJson(res, 200, { ok: true, sid, user, challengeIssued: true }, headers);
      }
      return sendHtml(
        res,
        200,
        `<!doctype html><html><body>
          <h1 id="logged-in">Signed in as ${user}</h1>
          <p>Session ID: <code id="sid">${sid}</code></p>
          <a href="/dashboard">Go to dashboard</a>
          <script>window.__loginSid = ${JSON.stringify(sid)};</script>
        </body></html>`,
        headers,
      );
    }

    if (pathname === "/dbsc/register") {
      const sid = fullUrl.searchParams.get("sid");
      const pending = sid ? state.pendingRegistrations.get(sid) : null;
      if (!pending) {
        return sendJson(res, 400, { ok: false, error: "unknown_pending_registration" });
      }
      const jwtStr = req.headers["secure-session-response"];
      const check = verifyDbscJwt(jwtStr, {
        expectedChallenge: pending.challenge,
        expectedUrl: fullUrl.toString(),
      });
      if (!check.ok) {
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: `registration_jwt_failed:${check.error}`,
          at: Date.now(),
        });
        return sendJson(res, 403, { ok: false, error: check.error });
      }
      state.pendingRegistrations.delete(sid);
      const now = Date.now();
      const session = {
        sid,
        user: pending.user,
        alg: check.alg,
        publicKey: check.publicKey,
        keyThumbprint: check.thumbprint,
        generation: 1,
        refreshCount: 0,
        activeChallenge: null,
        terminated: false,
        registeredAt: now,
        lastRefreshAt: null,
      };
      state.sessions.set(sid, session);
      state.audit.registrations.push({
        sid,
        user: pending.user,
        alg: check.alg,
        keyThumbprint: check.thumbprint,
        challenge: pending.challenge,
        signatureVerified: true,
        at: now,
      });
      const setCookies = buildBoundCookies(sid, session.user, session.generation);
      const config = makeSessionConfig("workspace", host, sid, "ws_bound");
      return sendJson(res, 200, config, { "Set-Cookie": setCookies });
    }

    if (pathname === "/dbsc/refresh") {
      const rawSid = req.headers["sec-secure-session-id"] || req.headers["sec-session-id"];
      const sid = stripOptionalQuotes(rawSid);
      const session = sid ? state.sessions.get(sid) : null;
      if (!session) {
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: "unknown_session_id",
          at: Date.now(),
        });
        return sendJson(res, 404, { ok: false, error: "unknown_session" });
      }
      if (session.terminated) {
        return sendJson(res, 200, { session_identifier: sid, continue: false });
      }
      const jwtStr = req.headers["secure-session-response"];
      if (!jwtStr || !session.activeChallenge) {
        const challenge = `chg_${randomHex(16)}`;
        session.activeChallenge = challenge;
        state.audit.challengesIssued.push({ sid, challenge, at: Date.now() });
        return sendJson(
          res,
          403,
          { ok: false, error: "challenge_required" },
          { "Secure-Session-Challenge": `"${challenge}";id="${sid}"` },
        );
      }
      const check = verifyDbscJwt(jwtStr, {
        expectedChallenge: session.activeChallenge,
        expectedUrl: fullUrl.toString(),
        existingPublicKey: session.publicKey,
      });
      if (!check.ok) {
        if (check.error === "challenge_mismatch") {
          const challenge = `chg_${randomHex(16)}`;
          session.activeChallenge = challenge;
          state.audit.challengesIssued.push({
            sid,
            challenge,
            reason: "stale_retry",
            at: Date.now(),
          });
          return sendJson(
            res,
            403,
            { ok: false, error: "challenge_mismatch_retry" },
            { "Secure-Session-Challenge": `"${challenge}";id="${sid}"` },
          );
        }
        state.audit.rejectedRequests.push({
          path: pathname,
          sid,
          reason: `refresh_jwt_failed:${check.error}`,
          at: Date.now(),
        });
        return sendJson(res, 401, { ok: false, error: check.error });
      }
      const verifiedChallenge = session.activeChallenge;
      session.activeChallenge = null;
      session.generation += 1;
      session.refreshCount += 1;
      session.lastRefreshAt = Date.now();
      state.audit.refreshes.push({
        sid,
        generation: session.generation,
        refreshCount: session.refreshCount,
        alg: session.alg,
        keyThumbprint: session.keyThumbprint,
        challenge: verifiedChallenge,
        signatureVerified: true,
        at: session.lastRefreshAt,
      });
      const setCookies = buildBoundCookies(sid, session.user, session.generation);
      const config = makeSessionConfig("workspace", host, sid, "ws_bound");
      return sendJson(res, 200, config, { "Set-Cookie": setCookies });
    }

    if (pathname === "/logout") {
      const boundVal = cookies.ws_bound;
      const tok = boundVal ? state.tokens.get(boundVal) : null;
      if (tok && state.sessions.has(tok.sid)) {
        const s = state.sessions.get(tok.sid);
        s.terminated = true;
        state.audit.terminatedSessions.push({ sid: tok.sid, at: Date.now() });
      }
      return sendJson(
        res,
        200,
        { ok: true, terminated: tok?.sid || null },
        {
          "Set-Cookie": [
            "ws_bound=; Path=/; Max-Age=0; Secure",
            "ws_fallback=; Path=/; Max-Age=0; Secure",
          ],
        },
      );
    }

    if (pathname === "/api/me" || pathname === "/dashboard") {
      const gate = clientVerificationGate(fullUrl, req);
      if (gate) {
        return sendJson(res, 403, gate);
      }

      const now = Date.now();
      const clockSkewGraceMs = 400;
      const boundTok = cookies.ws_bound ? state.tokens.get(cookies.ws_bound) : null;
      const fbTok = cookies.ws_fallback ? state.tokens.get(cookies.ws_fallback) : null;
      const boundSession = boundTok ? state.sessions.get(boundTok.sid) : null;
      const fbSession = fbTok ? state.sessions.get(fbTok.sid) : null;
      const boundValid =
        boundTok &&
        boundTok.kind === "bound" &&
        boundSession &&
        !boundSession.terminated &&
        boundTok.generation === boundSession.generation &&
        boundTok.expiresAt + clockSkewGraceMs >= now;
      if (boundValid) {
        const info = {
          ok: true,
          mode: state.mode,
          authMode: "dbsc_verified",
          user: boundTok.user,
          sessionId: boundTok.sid,
          generation: boundTok.generation,
          dbscRegistered: true,
          refreshCount: boundSession.refreshCount,
          keyThumbprint: boundSession.keyThumbprint,
        };
        state.audit.authenticatedRequests.push({ ...info, path: pathname, at: now });
        return sendJson(res, 200, info);
      }
      if (
        !state.requireDbsc &&
        fbTok &&
        fbTok.kind === "unbound" &&
        fbTok.expiresAt >= now &&
        (!fbSession || !fbSession.terminated)
      ) {
        const info = {
          ok: true,
          mode: state.mode,
          authMode: "unbound_fallback",
          user: fbTok.user,
          sessionId: fbTok.sid,
          generation: 0,
          dbscRegistered: false,
          refreshCount: 0,
          keyThumbprint: null,
        };
        state.audit.authenticatedRequests.push({ ...info, path: pathname, at: now });
        return sendJson(res, 200, info);
      }
      state.audit.rejectedRequests.push({
        path: pathname,
        reason: state.requireDbsc ? "dbsc_required_policy" : "missing_or_expired",
        skippedHeader,
        at: now,
      });
      return sendJson(res, state.requireDbsc ? 403 : 401, {
        ok: false,
        error: state.requireDbsc ? "dbsc_required" : "unauthorized",
        skippedHeader,
      });
    }

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found", pathname });
  });

  return { server, state, ...attachServer(server) };
}

/* -------------------------------------------------------------------------- */
/* Main entry: startSyncLab                                                    */
/* -------------------------------------------------------------------------- */

export async function startSyncLab({ ttlSeconds = 3, graceSeconds = 2 } = {}) {
  const tls = generateTestTlsCert();
  const rotateStrict = createRotateStrictApp({ ttlSeconds, tls });
  const rotateGrace = createRotateGraceApp({ ttlSeconds, graceSeconds, tls });
  const dbscStrict = createDbscStrictApp({ ttlSeconds, tls });
  const enterprise = createEnterpriseApp({ ttlSeconds, tls });
  const workspace = createWorkspaceApp({ ttlSeconds, tls });

  const [rs, rg, ds, en, ws] = await Promise.all([
    rotateStrict.listen(0),
    rotateGrace.listen(0),
    dbscStrict.listen(0),
    enterprise.listen(0),
    workspace.listen(0),
  ]);

  return {
    spkiSha256: tls.spkiSha256,
    chromiumTlsFlags: [
      `--ignore-certificate-errors-spki-list=${tls.spkiSha256}`,
      "--host-resolver-rules=MAP *.test 127.0.0.1",
    ],
    rotateStrict: {
      ...rotateStrict,
      port: rs.port,
      origin: `https://rotate-strict.test:${rs.port}`,
      auditUrl: `https://127.0.0.1:${rs.port}/api/audit`,
      policyUrl: `https://127.0.0.1:${rs.port}/api/policy`,
    },
    rotateGrace: {
      ...rotateGrace,
      port: rg.port,
      origin: `https://rotate-grace.test:${rg.port}`,
      auditUrl: `https://127.0.0.1:${rg.port}/api/audit`,
      policyUrl: `https://127.0.0.1:${rg.port}/api/policy`,
    },
    dbscStrict: {
      ...dbscStrict,
      port: ds.port,
      origin: `https://dbsc-strict.test:${ds.port}`,
      auditUrl: `https://127.0.0.1:${ds.port}/api/audit`,
      policyUrl: `https://127.0.0.1:${ds.port}/api/policy`,
    },
    enterprise: {
      ...enterprise,
      port: en.port,
      origin: `https://enterprise.test:${en.port}`,
      subAOrigin: `https://a.enterprise.test:${en.port}`,
      ssoOrigin: `https://idp.sso.test:${en.port}`,
      auditUrl: `https://127.0.0.1:${en.port}/api/audit`,
    },
    workspace: {
      ...workspace,
      port: ws.port,
      origin: `https://workspace.test:${ws.port}`,
      auditUrl: `https://127.0.0.1:${ws.port}/api/audit`,
      policyUrl: `https://127.0.0.1:${ws.port}/api/policy`,
    },
    async closeAll() {
      await Promise.all([
        rotateStrict.close(),
        rotateGrace.close(),
        dbscStrict.close(),
        enterprise.close(),
        workspace.close(),
      ]);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Self-test (node tests/sync-lab/server.mjs --self-test)                      */
/* -------------------------------------------------------------------------- */

function httpsRequest({ host = "127.0.0.1", port, path = "/", method = "GET", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host,
        port,
        path,
        method,
        headers: { Connection: "close", ...headers },
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            setCookies: res.headers["set-cookie"] || [],
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function getPeerCert(port) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: "127.0.0.1", port, rejectUnauthorized: false, servername: "workspace.test" },
      () => {
        const cert = socket.getPeerCertificate(true);
        socket.end();
        resolve(cert);
      },
    );
    socket.on("error", reject);
  });
}

function cookieValue(setCookies, name) {
  if (!Array.isArray(setCookies)) return null;
  for (const sc of setCookies) {
    const idx = sc.indexOf(";");
    const pair = (idx === -1 ? sc : sc.slice(0, idx)).trim();
    const eq = pair.indexOf("=");
    if (eq !== -1 && pair.slice(0, eq) === name) return pair.slice(eq + 1);
  }
  return null;
}

async function selfTest() {
  const lab = await startSyncLab({});
  const failures = [];
  const check = (name, cond, extra = "") => {
    const mark = cond ? "PASS" : "FAIL";
    console.log(`  [${mark}] ${name}${cond ? "" : (extra ? " — " + extra : "")}`);
    if (!cond) failures.push(name);
  };

  console.log("self-test: booting 5 HTTPS lab servers…");

  try {
    // 1. TLS certificate (SPKI + all 10 SANs)
    const peer = await getPeerCert(lab.rotateStrict.port);
    const x509 = new crypto.X509Certificate(peer.raw);
    const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
    const spki = crypto.createHash("sha256").update(spkiDer).digest("base64");
    check("SPKI SHA-256 matches returned spkiSha256", spki === lab.spkiSha256);
    const san = x509.subjectAltName || peer.subjectaltname || "";
    const names = [
      "localhost",
      "127.0.0.1",
      "rotate-strict.test",
      "rotate-grace.test",
      "dbsc-strict.test",
      "enterprise.test",
      "a.enterprise.test",
      "b.enterprise.test",
      "idp.sso.test",
      "workspace.test",
    ];
    const missing = names.filter((n) => !san.includes(n));
    check("TLS cert SAN includes all 10 hosts", missing.length === 0, "missing: " + missing.join(","));
    check(
      "chromiumTlsFlags contains SPKI pin + host-resolver rules",
      lab.chromiumTlsFlags.length === 2 &&
        lab.chromiumTlsFlags[0] === `--ignore-certificate-errors-spki-list=${lab.spkiSha256}` &&
        lab.chromiumTlsFlags[1] === "--host-resolver-rules=MAP *.test 127.0.0.1",
    );

    // 2. /api/audit on all 5 servers
    for (const key of ["rotateStrict", "rotateGrace", "dbscStrict", "enterprise", "workspace"]) {
      const srv = lab[key];
      const r = await httpsRequest({ port: srv.port, path: "/api/audit" });
      let jsonOk = false;
      try {
        JSON.parse(r.body);
        jsonOk = true;
      } catch {}
      check(`${key} /api/audit returns 200 JSON`, r.status === 200 && jsonOk, `status=${r.status}`);
    }

    // 3. rotate-strict: strict family revocation
    {
      const srv = lab.rotateStrict;
      const login = await httpsRequest({ port: srv.port, path: "/login?user=revoke@test&format=json" });
      const gen1 = cookieValue(login.setCookies, "rot_session");
      check("rotate-strict login sets rot_session (gen 1)", Boolean(gen1));
      const rotate = await httpsRequest({
        port: srv.port,
        path: "/api/rotate",
        method: "POST",
        headers: { Cookie: `rot_session=${gen1}` },
      });
      const gen2 = cookieValue(rotate.setCookies, "rot_session");
      check(
        "rotate-strict /api/rotate mints gen 2",
        rotate.status === 200 && Boolean(gen2) && gen2 !== gen1,
        `status=${rotate.status}`,
      );
      const replay = await httpsRequest({
        port: srv.port,
        path: "/api/me",
        headers: { Cookie: `rot_session=${gen1}` },
      });
      check(
        "replayed old generation -> 401 family_revoked",
        replay.status === 401 && replay.body.includes("family_revoked"),
        `status=${replay.status} body=${replay.body.slice(0, 80)}`,
      );
      const audit = JSON.parse((await httpsRequest({ port: srv.port, path: "/api/audit" })).body);
      check(
        "audit.revocations records { type: family_revoked, presentedGen:1, currentGen:2 }",
        Array.isArray(audit.audit.revocations) &&
          audit.audit.revocations.some(
            (r) => r.type === "family_revoked" && r.presentedGen === 1 && r.currentGen === 2,
          ),
      );
      const afterRevoke = await httpsRequest({
        port: srv.port,
        path: "/api/me",
        headers: { Cookie: `rot_session=${gen2}` },
      });
      check(
        "family remains revoked for the newest cookie too",
        afterRevoke.status === 401 && afterRevoke.body.includes("family_revoked"),
      );
    }

    // 4. rotate-grace: grace window (old gen still valid, session NOT revoked)
    {
      const srv = lab.rotateGrace;
      const login = await httpsRequest({ port: srv.port, path: "/login?user=grace@test&format=json" });
      const g1 = cookieValue(login.setCookies, "rot_grace");
      const rotate = await httpsRequest({
        port: srv.port,
        path: "/api/rotate",
        method: "POST",
        headers: { Cookie: `rot_grace=${g1}` },
      });
      const g2 = cookieValue(rotate.setCookies, "rot_grace");
      check("rotate-grace /api/rotate mints gen 2", rotate.status === 200 && Boolean(g2));
      const oldMe = await httpsRequest({
        port: srv.port,
        path: "/api/me",
        headers: { Cookie: `rot_grace=${g1}` },
      });
      let oldJson = null;
      try {
        oldJson = JSON.parse(oldMe.body);
      } catch {}
      check(
        "rotate-grace old gen still valid within grace (isCurrent:false)",
        oldMe.status === 200 && oldJson && oldJson.isCurrent === false && oldJson.currentGeneration === 2,
        `status=${oldMe.status}`,
      );
    }

    // 5. enterprise: multi-domain SSO redirect flow
    {
      const srv = lab.enterprise;
      const sso = await httpsRequest({
        port: srv.port,
        path: "/sso-login?user=alex@enterprise.test",
        headers: { Host: `enterprise.test:${srv.port}` },
      });
      check(
        "sso-login 302 -> idp.sso.test/authorize",
        sso.status === 302 &&
          sso.headers.location.includes("idp.sso.test") &&
          sso.headers.location.includes("/authorize"),
        `location=${sso.headers.location || "none"}`,
      );
      const idpUrl = new URL(sso.headers.location);
      const auth = await httpsRequest({
        port: srv.port,
        path: idpUrl.pathname + idpUrl.search,
        headers: { Host: `idp.sso.test:${srv.port}` },
      });
      check(
        "authorize 302 -> callback?code=…",
        auth.status === 302 && auth.headers.location.includes("/callback?code="),
        `location=${auth.headers.location || "none"}`,
      );
      const idpCookie = cookieValue(auth.setCookies, "idp_sso");
      check("authorize sets idp_sso cookie (Domain=sso.test)", Boolean(idpCookie));
      const cbUrl = new URL(auth.headers.location);
      const cb = await httpsRequest({
        port: srv.port,
        path: cbUrl.pathname + cbUrl.search,
        headers: { Host: `enterprise.test:${srv.port}` },
      });
      check(
        "callback sets ent_web + ent_api + Secure-Session-Registration",
        cb.status === 200 &&
          Boolean(cookieValue(cb.setCookies, "ent_web")) &&
          Boolean(cookieValue(cb.setCookies, "ent_api")) &&
          Boolean(cb.headers["secure-session-registration"]),
        `status=${cb.status}`,
      );
      const reuse = await httpsRequest({
        port: srv.port,
        path: cbUrl.pathname + cbUrl.search,
        headers: { Host: `enterprise.test:${srv.port}` },
      });
      check("SSO code is single-use (replay -> 400 invalid_code)", reuse.status === 400);
    }

    // 6. dbsc-strict: login emits DBSC registration header
    {
      const srv = lab.dbscStrict;
      const login = await httpsRequest({
        port: srv.port,
        path: "/login?user=dbsc@test&format=json",
        headers: { Host: `dbsc-strict.test:${srv.port}` },
      });
      check(
        "dbsc-strict login emits Secure-Session-Registration",
        Boolean(login.headers["secure-session-registration"]) &&
          login.headers["secure-session-registration"].includes("challenge"),
      );
    }

    // 7. workspace: policy toggle + new-client verification
    {
      const srv = lab.workspace;
      const pol = await httpsRequest({
        port: srv.port,
        path: "/api/policy",
        method: "POST",
        body: JSON.stringify({ requireVerificationOnNewClient: true, requireDbsc: false }),
        headers: { "Content-Type": "application/json" },
      });
      let polJson = null;
      try {
        polJson = JSON.parse(pol.body);
      } catch {}
      check(
        "workspace policy toggles requireVerificationOnNewClient",
        pol.status === 200 && polJson && polJson.requireVerificationOnNewClient === true,
      );
      const me = await httpsRequest({
        port: srv.port,
        path: "/api/me?client=new",
        headers: { "User-Agent": "selftest-agent-1" },
      });
      check(
        "workspace new client -> 403 site_verification_required",
        me.status === 403 && me.body.includes("site_verification_required"),
        `status=${me.status}`,
      );
      const audit = JSON.parse((await httpsRequest({ port: srv.port, path: "/api/audit" })).body);
      check(
        "audit.clientVerificationRequired recorded",
        Array.isArray(audit.audit.clientVerificationRequired) &&
          audit.audit.clientVerificationRequired.length >= 1,
      );
    }

    console.log("\nSUMMARY:");
    console.log(
      JSON.stringify(
        {
          rotateStrict: lab.rotateStrict.origin,
          rotateGrace: lab.rotateGrace.origin,
          dbscStrict: lab.dbscStrict.origin,
          enterprise: lab.enterprise.origin,
          subAOrigin: lab.enterprise.subAOrigin,
          ssoOrigin: lab.enterprise.ssoOrigin,
          workspace: lab.workspace.origin,
          spkiSha256: lab.spkiSha256,
          chromiumTlsFlags: lab.chromiumTlsFlags,
        },
        null,
        2,
      ),
    );
    console.log(
      failures.length === 0
        ? "\nALL CHECKS PASSED"
        : `\n${failures.length} CHECK(S) FAILED: ${failures.join(", ")}`,
    );
  } finally {
    await lab.closeAll();
  }

  if (failures.length > 0) process.exit(1);
  process.exit(0);
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    selfTest().catch((err) => {
      console.error("self-test crashed:", err);
      process.exit(1);
    });
  } else {
    const ttlArg = Number(args.find((a) => a.startsWith("--ttl="))?.split("=")[1] || 3);
    const graceArg = Number(args.find((a) => a.startsWith("--grace="))?.split("=")[1] || 2);
    const lab = await startSyncLab({ ttlSeconds: ttlArg, graceSeconds: graceArg });
    console.log(
      JSON.stringify(
        {
          rotateStrict: lab.rotateStrict.origin,
          rotateGrace: lab.rotateGrace.origin,
          dbscStrict: lab.dbscStrict.origin,
          enterprise: lab.enterprise.origin,
          enterpriseSubA: lab.enterprise.subAOrigin,
          sso: lab.enterprise.ssoOrigin,
          workspace: lab.workspace.origin,
          spkiSha256: lab.spkiSha256,
          chromiumTlsFlags: lab.chromiumTlsFlags,
          ttlSeconds: ttlArg,
          graceSeconds: graceArg,
        },
        null,
        2,
      ),
    );
    process.on("SIGINT", async () => {
      await lab.closeAll();
      process.exit(0);
    });
  }
}
