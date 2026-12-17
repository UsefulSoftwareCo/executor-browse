import { Effect, Schema as S } from "effect";

export const handle = "squishy.software";

export const did = "did:web:" + handle;

export const browser = "did:web:browser." + handle;

export const knot = "did:web:git." + handle;

export const collection = "org.tangled.repo.declaration";

export const Document = S.Struct({
  "@context": S.Array(S.String),
  id: S.String,
  alsoKnownAs: S.String.pipe(S.Array, S.optional),
  verificationMethod: S.NonEmptyArray(
    S.Struct({
      id: S.String,
      type: S.String,
      controller: S.String,
      publicKeyMultibase: S.String,
    }),
  ),
  service: S.Array(S.Struct({ id: S.String, type: S.String, serviceEndpoint: S.String })),
});

export const readDocument = S.decodeEffect(S.fromJsonString(Document));

export class DistributionError extends S.TaggedError<DistributionError, { readonly brand: unique symbol }>()(
  "DistributionError",
  {
    message: S.String,
    cause: S.optional(S.Unknown),
  },
) {}

export const failure = (message: string) => Effect.fail(DistributionError.make({ message }));

export const atproto = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => DistributionError.make({ message: "AT Protocol operation failed", cause }),
  });
