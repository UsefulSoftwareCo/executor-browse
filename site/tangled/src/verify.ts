import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Array, Effect, Equal, FileSystem, Path, Schema as S } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse as Response } from "effect/http";
import { openRepo } from "./records.ts";
import { atproto, browser, collection, did, Document, failure, handle, readDocument } from "./shared.ts";

const [head, identity = "", gateway = ""] = process.argv.slice(2);

const origin = (host: string) => (gateway !== "" ? gateway + "/" : "https://") + host;

const snapshot = Effect.fn("Squishy.snapshot")(function* (host: string, service: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const endpoint = "https://" + service;

  const doc =
    identity !== ""
      ? yield* fs
          .readFileString(
            host === handle ? path.join(identity, "publisher.json") : path.join(identity, "browser.json"),
          )
          .pipe(Effect.flatMap(readDocument))
      : yield* HttpClient.get(origin(host) + "/.well-known/did.json").pipe(
          Effect.flatMap(Response.filterStatusOk),
          Effect.flatMap(Response.schemaBodyJson(Document)),
        );

  if (
    doc.id !== "did:web:" + host ||
    !Array.some(doc.service, (s) => s.id === "#atproto_pds" && s.serviceEndpoint === endpoint)
  ) {
    return yield* failure("Wrong DID or service for " + host);
  }

  const rpc = origin(service) + "/xrpc/com.atproto.";

  const data = yield* HttpClient.get(rpc + "sync.getRepo", {
    urlParams: { did: doc.id },
  }).pipe(Effect.flatMap(Response.filterStatusOk));

  const car = yield* data.arrayBuffer.pipe(Effect.map((bytes) => new Uint8Array(bytes)));

  if (identity !== "" && host === handle) {
    const expected = yield* fs.readFile(path.join(identity, "publisher.car"));

    if (!Equal.equals(expected, car)) {
      return yield* failure("Publisher CAR differs from local snapshot");
    }
  }

  const repo = yield* openRepo(car, doc);

  return Effect.fn("Squishy.record")(function* (collection: string, rkey: string) {
    const value = yield* atproto(() => repo.getRecord(collection, rkey));
    const cid = yield* atproto(() => repo.data.get(collection + "/" + rkey));

    const response = yield* HttpClient.get(rpc + "repo.getRecord", {
      urlParams: { repo: doc.id, collection, rkey },
    }).pipe(Effect.flatMap(Response.filterStatusOk));

    const actual = yield* response.json;
    const uri = `at://${doc.id}/${collection}/${rkey}`;

    const json = S.is(S.Struct({ refs: S.Uint8Array }))(value)
      ? { ...value, refs: { $bytes: Buffer.from(value.refs).toString("base64") } }
      : value;

    if (cid === null || !Equal.equals(actual, { uri, cid: cid.toString(), value: json })) {
      return yield* failure("getRecord differs from signed record " + uri);
    }

    return value;
  });
});

const verify = Effect.gen(function* () {
  const owner = yield* snapshot(handle, handle);
  const catalog = yield* snapshot("browser." + handle, "git." + handle);
  const declaration = yield* owner(collection, "browser");
  const manifest = yield* catalog("org.tangled.repo.manifest", "self");
  const branches = yield* catalog("org.tangled.git.refs", "self");

  yield* S.decodeUnknownEffect(S.Struct({ $type: S.Literal(collection), repo: S.Literal(browser) }))(
    declaration,
  );
  yield* S.decodeUnknownEffect(
    S.Struct({
      $type: S.Literal("org.tangled.repo.manifest"),
      declaration: S.Struct({ owner: S.Literal(did), name: S.Literal("browser") }),
    }),
  )(manifest);

  const refs = yield* S.decodeUnknownEffect(
    S.Struct({
      $type: S.Literal("org.tangled.git.refs"),
      defaultBranch: S.Literal("main"),
      refs: S.Uint8Array,
    }),
  )(branches);

  if (!/^[0-9a-f]{40}$/.test(head) || new TextDecoder().decode(refs.refs) !== head + " refs/heads/main\n") {
    return yield* failure("Signed refs do not match the public Git clone");
  }
});

verify.pipe(
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provide([FetchHttpClient.layer, NodeServices.layer]),
  NodeRuntime.runMain,
);
