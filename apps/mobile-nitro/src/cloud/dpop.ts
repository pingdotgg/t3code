import { DpopProof } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { markStartupPhase } from "../platform/startupTrace.ts";

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

export class CloudDpopError extends Schema.TaggedError<CloudDpopError>()("CloudDpopError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const cloudDpopError = (message: string) => (cause: unknown) =>
  new CloudDpopError({ message, cause });

const DpopPrivateJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String,
  y: Schema.String,
  d: Schema.String,
});
type DpopPrivateJwk = typeof DpopPrivateJwk.Type;
type DpopPublicJwk = DpopProof.DpopProofKey["publicJwk"];

const DpopPrivateJwkJson = Schema.fromJsonString(DpopPrivateJwk);
const decodePrivateJwk = Schema.decodeUnknownEffect(DpopPrivateJwkJson);
const encodePrivateJwk = Schema.encodeEffect(DpopPrivateJwkJson);

/** Same key as the React Native app, so the format stays interchangeable. */
export const DPOP_PROOF_KEY_STORAGE_KEY = "t3code.cloud.dpop-proof-key";

/** The native surface this port needs; `T3Platform` implements it with CryptoKit / java.security. */
export interface DpopNative {
  getSecureItem(key: string): string | undefined;
  setSecureItem(key: string, value: string): void;
  /** A 32-byte private scalar followed by its 65-byte uncompressed public point. */
  generateDpopKey(): ArrayBuffer;
  dpopKeyMatches(privateKey: ArrayBuffer, publicKey: ArrayBuffer): boolean;
  /** ES256 over the signing input, as the raw 64-byte `r‖s` pair. */
  signDpop(privateKey: ArrayBuffer, signingInput: ArrayBuffer): ArrayBuffer;
}

function coordinateBytes(value: string): Uint8Array {
  const bytes = Result.getOrThrow(Base64Url.decode(value));
  if (bytes.length !== 32 || Base64Url.encode(bytes) !== value) {
    throw new Error("DPoP key coordinate is not 32 canonical bytes.");
  }
  return bytes;
}

function uncompressedPublicKey(jwk: DpopPublicJwk): Uint8Array {
  const point = new Uint8Array(65);
  point[0] = 0x04;
  point.set(coordinateBytes(jwk.x), 1);
  point.set(coordinateBytes(jwk.y), 33);
  return point;
}

function publicJwkFromPoint(point: Uint8Array): DpopPublicJwk {
  if (point.length !== 65 || point[0] !== 0x04) {
    throw new Error("Generated DPoP public key is not an uncompressed P-256 point.");
  }
  return {
    kty: "EC",
    crv: "P-256",
    x: Base64Url.encode(point.slice(1, 33)),
    y: Base64Url.encode(point.slice(33, 65)),
  };
}

const loadOrCreatePrivateJwk = Effect.fn("dpop.loadOrCreatePrivateJwk")(function* (
  native: DpopNative,
) {
  const stored = yield* Effect.try({
    try: () => native.getSecureItem(DPOP_PROOF_KEY_STORAGE_KEY),
    catch: cloudDpopError("Could not read the DPoP proof key."),
  });
  if (stored !== undefined && stored !== "") {
    const jwk = yield* decodePrivateJwk(stored).pipe(
      Effect.mapError(cloudDpopError("Stored DPoP proof key is invalid.")),
    );
    const matches = yield* Effect.try({
      try: () =>
        native.dpopKeyMatches(
          toArrayBuffer(Result.getOrThrow(Base64Url.decode(jwk.d))),
          toArrayBuffer(uncompressedPublicKey(jwk)),
        ),
      catch: cloudDpopError("Stored DPoP proof key is invalid."),
    });
    if (!matches)
      return yield* new CloudDpopError({ message: "Stored DPoP proof key is invalid." });
    return jwk;
  }
  const jwk = yield* Effect.try({
    try: (): DpopPrivateJwk => {
      const key = new Uint8Array(native.generateDpopKey());
      return { ...publicJwkFromPoint(key.slice(32)), d: Base64Url.encode(key.slice(0, 32)) };
    },
    catch: cloudDpopError("Could not generate the DPoP key pair."),
  });
  const encoded = yield* encodePrivateJwk(jwk).pipe(
    Effect.mapError(cloudDpopError("Could not encode the DPoP proof key.")),
  );
  yield* Effect.try({
    try: () => native.setSecureItem(DPOP_PROOF_KEY_STORAGE_KEY, encoded),
    catch: cloudDpopError("Could not store the DPoP proof key."),
  });
  return jwk;
});

export const makeLoadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* (
  native: DpopNative,
) {
  const { d, ...publicJwk } = yield* loadOrCreatePrivateJwk(native);
  const privateKey = yield* Effect.try({
    try: () => toArrayBuffer(Result.getOrThrow(Base64Url.decode(d))),
    catch: cloudDpopError("Could not import the DPoP private key."),
  });
  return {
    publicJwk,
    sign: (signingInput) =>
      Effect.try({
        try: () => {
          markStartupPhase("DPoP signature started");
          try {
            return new Uint8Array(native.signDpop(privateKey, toArrayBuffer(signingInput)));
          } finally {
            markStartupPhase("DPoP signature finished");
          }
        },
        catch: (cause) =>
          new DpopProof.DpopProofError({ message: "Could not sign DPoP proof.", cause }),
      }),
  } satisfies DpopProof.DpopProofKey;
});
