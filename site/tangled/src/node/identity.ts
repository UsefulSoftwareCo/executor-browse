import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { loadPublisher } from "../records.ts";
import { collection, did, handle } from "../shared.ts";

const missing = Response.jsonUnsafe({ error: "RecordNotFound" }, { status: 404 });

const routes = Effect.gen(function* () {
  const { car, didDoc, head, rev, record } = yield* loadPublisher(process.argv[2]);

  const get = (method: string, answer: (params: URLSearchParams) => Response.HttpServerResponse) =>
    HttpRouter.add("GET", `/xrpc/com.atproto.${method}`, (req) =>
      Effect.succeed(answer(new URL(req.url, "http://localhost").searchParams)),
    );

  const json = Response.jsonUnsafe;
  const matches = (p: URLSearchParams) => p.get("collection") === collection && p.get("rkey") === "browser";
  const ours = (p: URLSearchParams) => p.get("repo") === did || p.get("repo") === handle;
  const archive = Response.uint8Array(car, { contentType: "application/vnd.ipld.car" });

  return Layer.mergeAll(
    get("identity.resolveHandle", (p) => (p.get("handle") === handle ? json({ did }) : missing)),
    get("server.describeServer", () => json({ did, availableUserDomains: [], inviteCodeRequired: true })),
    get("sync.listRepos", (p) => json({ repos: p.has("cursor") ? [] : [{ did, head, rev, active: true }] })),
    get("sync.getLatestCommit", (p) => (p.get("did") === did ? json({ cid: head, rev }) : missing)),
    get("sync.getRepoStatus", (p) => (p.get("did") === did ? json({ did, active: true, rev }) : missing)),
    get("sync.getRepo", (p) => (p.get("did") === did ? archive : missing)),
    get("sync.getRecord", (p) => (p.get("did") === did && matches(p) ? archive : missing)),
    get("repo.describeRepo", (p) =>
      ours(p) ? json({ did, handle, didDoc, handleIsCorrect: true, collections: [collection] }) : missing,
    ),
    get("repo.listRecords", (p) =>
      ours(p)
        ? json({ records: p.get("collection") === collection && !p.has("cursor") ? [record] : [] })
        : missing,
    ),
    get("repo.getRecord", (p) =>
      ours(p) && matches(p) && (!p.has("cid") || p.get("cid") === record.cid) ? json(record) : missing,
    ),
  );
});

HttpRouter.serve(Layer.unwrap(routes), { disableLogger: true }).pipe(
  Layer.provide([NodeServices.layer, NodeHttpServer.layer(createServer, { port: 17556, host: "127.0.0.1" })]),
  Layer.launch,
  NodeRuntime.runMain,
);
