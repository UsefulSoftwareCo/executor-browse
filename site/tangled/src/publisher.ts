import { Secp256k1Keypair } from "@atproto/crypto";
import { getFullRepo, WriteOpAction, MemoryBlockstore, Repo, verifyRepoCar } from "@atproto/repo";
import { createServiceJwt } from "@atproto/xrpc-server";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import {
  Config,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Path,
  Redacted,
  Schema as S,
  String as Str,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest as Request,
  HttpClientResponse as Response,
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  atproto,
  failure,
  browser,
  collection,
  did,
  Document,
  handle,
  knot,
  readDocument,
} from "./shared.ts";

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [command, directory, port = "17555"] = process.argv.slice(2);

  if (!/^[0-9]{1,5}$/.test(port)) {
    return yield* failure("Invalid local Knot port");
  }

  const local = "http://127.0.0.1:" + port;
  const file = (name: string) => path.join(directory, name);
  const secret = yield* Config.Redacted("PUBLISHER_KEY");

  const keypair = yield* atproto(() =>
    Secp256k1Keypair.import(Buffer.from(Redacted.value(secret), "base64")),
  );

  const token = (lxm: string) => atproto(() => createServiceJwt({ iss: did, aud: knot, lxm, keypair }));

  if (command === "bootstrap") {
    const response = yield* HttpClient.get(local + "/.well-known/did.json");
    const identity = yield* Response.schemaBodyJson(Document)(response);

    if (identity.id !== knot) {
      return yield* failure("Unexpected knot identity");
    }

    const publisher: typeof Document.Type = {
      "@context": identity["@context"],
      id: did,
      verificationMethod: [
        {
          id: did + "#atproto",
          type: "Multikey",
          controller: did,
          publicKeyMultibase: Str.slice(keypair.did(), 8),
        },
      ],
      service: [
        { id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://" + handle },
      ],
      alsoKnownAs: ["at://" + handle],
    };

    const repoDoc: typeof Document.Type = {
      ...identity,
      id: browser,
      verificationMethod: [
        { ...identity.verificationMethod[0], controller: browser, id: browser + "#atproto" },
      ],
    };

    const storage = new MemoryBlockstore();
    const now = yield* DateTime.now;
    const record = { $type: collection, repo: browser, createdAt: DateTime.formatIso(now) };

    const repo = yield* atproto(() =>
      Repo.create(storage, did, keypair, [
        { action: WriteOpAction.Create, collection, rkey: "browser", record },
      ]),
    );

    const chunks = yield* atproto(() => Array.fromAsync(getFullRepo(storage, repo.cid)));
    const car = Buffer.concat(chunks);
    const encode = S.encodeEffect(S.fromJsonString(Document));

    yield* atproto(() => verifyRepoCar(car, did, keypair.did()));
    yield* fs.makeDirectory(directory);
    const authorJson = yield* encode(publisher);
    const repoJson = yield* encode(repoDoc);
    yield* fs.writeFileString(file("publisher.json"), authorJson);
    yield* fs.writeFileString(file("browser.json"), repoJson);
    yield* fs.writeFile(file("publisher.car"), car);

    return;
  }

  if (command === "create") {
    const docText = yield* fs.readFileString(file("browser.json"));
    const doc = yield* readDocument(docText);

    const procedure = (name: string, body: Record<string, string>) =>
      Effect.gen(function* () {
        const lxm = "org.tangled.repo." + name;
        const auth = yield* token(lxm);

        const request = Request.post(local + "/xrpc/" + lxm).pipe(
          Request.bearerToken(Redacted.make(auth)),
          Request.bodyJsonUnsafe(body),
        );

        const response = yield* HttpClient.execute(request);

        return yield* Response.filterStatusOk(response);
      });

    const reserve = yield* procedure("reserveKey", { repo: browser });
    const reservation = yield* Response.schemaBodyJson(S.Struct({ key: S.String }))(reserve);

    if (reservation.key !== doc.verificationMethod[0].publicKeyMultibase) {
      return yield* failure("Knot key changed");
    }

    const created = yield* procedure("createRepo", {
      name: "browser",
      did: browser,
      defaultBranch: "main",
      description: "Squishy Browser installation instructions and release catalog",
      website: "https://squishy.software/browser/",
    });

    yield* Response.schemaBodyJson(S.Struct({ did: S.Literal(browser) }))(created);

    return;
  }

  if (command !== "publish") {
    return yield* failure("Expected bootstrap, create or publish and a directory");
  }

  // Extend only the public catalog's own history. Never push the caller's checkout.
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "squishy-catalog-" });
  const remote = local + "/" + browser;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const executablePath = yield* Config.NonEmptyString("PATH");

  const git = (args: string[], header?: Redacted.Redacted<string>) =>
    spawner
      .exitCode(
        ChildProcess.make("git", args, {
          cwd: scratch,
          forceKillAfter: Duration.seconds(5),
          stderr: "inherit",
          env: {
            PATH: executablePath,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_AUTHOR_NAME: "Squishy Software",
            GIT_AUTHOR_EMAIL: "publisher@squishy.software",
            GIT_COMMITTER_NAME: "Squishy Software",
            GIT_COMMITTER_EMAIL: "publisher@squishy.software",
            GIT_CONFIG_COUNT: header === undefined ? "0" : "1",
            GIT_CONFIG_KEY_0: "http.extraHeader",
            GIT_CONFIG_VALUE_0: header,
          },
        }),
      )
      .pipe(
        Effect.flatMap((code) =>
          Number(code) === 0 || (args[0] === "diff" && Number(code) === 1)
            ? Effect.succeed(Number(code))
            : failure("git " + args[0] + " failed"),
        ),
      );

  yield* git(["clone", "--quiet", "--no-tags", remote, "."]);
  const names = ["SKILL.md", "native-releases.json", "releases.json"];

  yield* Effect.forEach(
    names,
    (name) =>
      Effect.gen(function* () {
        if ((yield* fs.lstat(file(name))).type !== "File") {
          return yield* failure("Expected a regular file: " + name);
        }

        yield* fs.copyFile(file(name), path.join(scratch, name));
      }),
    { concurrency: 2 },
  );
  yield* git(["add", "--", ...names]);
  const clean = yield* git(["diff", "--cached", "--quiet"]);

  if (clean === 0) {
    return;
  }

  yield* git(["commit", "-q", "-m", "Update browser installation instructions and releases"]);
  const jwt = yield* token("org.tangled.git.receivePack");

  const header = Redacted.make(
    "Authorization: Basic " + Buffer.from("x-tangled-token:" + jwt).toString("base64"),
  );

  yield* git(["push", "--quiet", remote, "HEAD:main"], header);
});

main.pipe(
  Effect.scoped,
  Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
  NodeRuntime.runMain,
);
