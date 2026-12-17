import { MemoryBlockstore, Repo, verifyRepoCar } from "@atproto/repo";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path, Schema as S } from "effect";
import { atproto, browser, collection, did, type Document, failure, readDocument } from "./shared.ts";

export const openRepo = Effect.fn("Squishy.openRepo")(function* (car: Uint8Array, doc: typeof Document.Type) {
  const key = "did:key:" + doc.verificationMethod[0].publicKeyMultibase;
  const { commit } = yield* atproto(() => verifyRepoCar(car, doc.id, key));

  return yield* atproto(() => Repo.createFromCommit(new MemoryBlockstore(), commit));
});

export const loadPublisher = Effect.fn("Squishy.loadPublisher")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const car = yield* fs.readFile(path.join(directory, "publisher.car"));
  const docText = yield* fs.readFileString(path.join(directory, "publisher.json"));
  const didDoc = yield* readDocument(docText);

  if (didDoc.id !== did) {
    return yield* failure("Incorrect Squishy publisher DID");
  }

  const repo = yield* openRepo(car, didDoc);
  const raw = yield* atproto(() => repo.getRecord(collection, "browser"));

  const value = yield* S.decodeUnknownEffect(
    S.Struct({ repo: S.Literal(browser), $type: S.Literal(collection), createdAt: S.String }),
  )(raw);

  const cid = yield* atproto(() => repo.data.get(collection + "/browser"));

  if (cid === null) {
    return yield* failure("Incorrect Squishy declaration");
  }

  const record = { uri: `at://${did}/${collection}/browser`, cid: cid.toString(), value };

  return { car, didDoc, head: repo.cid.toString(), rev: repo.commit.rev, record };
});

if (import.meta.main) {
  const printRecords = Effect.gen(function* () {
    const { head, rev, record } = yield* loadPublisher(process.argv[2]);
    const json = yield* S.encodeEffect(S.fromJsonString(S.Json))({ head, rev, record });

    process.stdout.write(json);
  });

  printRecords.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
