import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as Str from "effect/String";
import { isMarketingPath, serve } from "./public.mjs";

const encoder = new TextEncoder();

const repo = "did:web:browser.squishy.software";

function decrypt(data, generation, masterKey) {
  const secret = Uint8Array.fromBase64(masterKey.trim());

  const params = {
    name: "HKDF",
    hash: "SHA-256",
    salt: encoder.encode(generation),
    info: encoder.encode("squishy-knot-v1"),
  };

  return crypto.subtle
    .importKey("raw", secret, "HKDF", false, ["deriveKey"])
    .then((master) =>
      crypto.subtle.deriveKey(params, master, { name: "AES-GCM", length: 256 }, false, ["decrypt"]),
    )
    .then((key) => crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12) }, key, data.slice(12)));
}

export class Recovery extends WorkerEntrypoint {
  fetch(request) {
    const { generation } = this.ctx.props;

    if (request.url !== "http://recovery.internal/state" || !/^[a-f0-9]{32}$/.test(generation)) {
      return new Response(null, { status: 403 });
    }

    return this.env.STATE.get(generation).then((archive) => {
      if (archive === null) {
        return new Response(null, { status: 404 });
      }

      return archive
        .arrayBuffer()
        .then((bytes) => decrypt(new Uint8Array(bytes), generation, this.env.KNOT_MASTER_KEY))
        .then((tar) => new Response(tar));
    });
  }
}

function check(port, expected, attempts = 30) {
  const origin = "http://git.squishy.software";

  const retry = () => {
    if (attempts === 1) {
      throw new Error("Knot readiness timeout");
    }

    return scheduler.wait(500).then(() => check(port, expected, attempts - 1));
  };

  return port
    .fetch(origin + "/.well-known/did.json")
    .then(
      (res) => (res.ok === true ? res.json() : null),
      () => null,
    )
    .then((doc) => {
      if (doc === null) {
        return retry();
      }

      if (
        doc.id !== "did:web:git.squishy.software" ||
        doc.verificationMethod[0].publicKeyMultibase !== expected.key
      ) {
        throw new Error("Unexpected Knot identity");
      }

      return port
        .fetch(origin + "/xrpc/com.atproto.sync.getLatestCommit?did=" + repo)
        .then((res) => (res.ok === true ? res.json() : null))
        .then((commit) => {
          if (commit === null) {
            return retry();
          }

          if (commit.cid !== expected.cid) {
            throw new Error("Unexpected signed catalog");
          }

          return port
            .fetch(origin + "/" + repo + "/info/refs?service=git-upload-pack")
            .then((res) => (res.ok === true ? res.text() : ""))
            .then((refs) => (Str.includes(refs, expected.head + " refs/heads/main") ? undefined : retry()));
        });
    });
}

export class Knot extends DurableObject {
  started = false;

  start(generation) {
    const container = this.ctx.container;

    const launch = () => {
      if (container.running === true) {
        return;
      }

      const source = this.ctx.exports.Recovery({ props: { generation } });

      return container.interceptOutboundHttp("recovery.internal", source).then(() => {
        container.start({
          image: container.images.base,
          instance: "basic",
          enableInternet: false,
          env: { KNOT_MASTER_KEY: this.env.KNOT_MASTER_KEY },
        });
      });
    };

    return this.env.STATE.get(generation + "/check")
      .then((metadata) => {
        if (metadata === null) {
          throw new Error("Missing recovery metadata");
        }

        return metadata.json();
      })
      .then((expected) =>
        Promise.resolve(launch())
          .then(() => container.setInactivityTimeout(5 * 60 * 1000))
          .then(() => check(container.getTcpPort(17555), expected)),
      )
      .then(() => {
        this.started = true;
      })
      .catch((error) =>
        container.destroy().then(() => {
          throw error;
        }),
      );
  }

  fetch(request) {
    const container = this.ctx.container;

    const forward = () => {
      const url = new URL(request.url);

      url.protocol = "http:";

      const forwarded = new Request(url, request);

      forwarded.headers.delete("X-Generation");

      return container.getTcpPort(17555).fetch(forwarded);
    };

    if (this.started && container.running === true) {
      return forward();
    }

    return this.ctx
      .blockConcurrencyWhile(() => this.start(request.headers.get("X-Generation")))
      .then(forward);
  }
}

function gateway(url, generation) {
  const match = /^\/([a-f0-9]{32})\/((?:browser\.|git\.)?squishy\.software|executor\.sh)(\/.*)$/.exec(url.pathname);

  if (match === null || match[1] !== generation) {
    return false;
  }

  url.hostname = match[2];
  url.pathname = match[3];

  return true;
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);

    if (isMarketingPath(url)) {
      return env.MARKETING.fetch(request);
    }

    const preview = Str.endsWith(url.hostname, ".workers.dev");

    return env.SITE.get(preview ? "preview" : "active")
      .then((pointer) => (pointer === null ? null : pointer.json()))
      .then((pointer) => {
        if (pointer === null) {
          return new Response(null, { status: preview ? 404 : 503 });
        }

        const { generation } = pointer;

        if (preview && !gateway(url, generation)) {
          return new Response(null, { status: 404 });
        }

        const incoming = preview ? new Request(url, request) : request;

        return serve(incoming, env, generation, (read) => {
          read.headers.set("X-Generation", generation);

          return env.KNOT.getByName(generation).fetch(read);
        }).then((response) => {
          response.headers.set("X-Squishy-Origin", "cloudflare");

          return response;
        });
      });
  },
};
