import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { layerWebcrypto } from "./runtime.ts";

const PATH = "/trial/ml-dsa";
const MAX_SIGNATURES = 500;
const ALGORITHMS = { "ml-dsa-65": Signature.mlDsa65, ed25519: Signature.ed25519 } as const;

const run = Effect.fn("relay.trial.mlDsa")(function* (url: URL) {
  const name = url.searchParams.get("alg") === "ed25519" ? "ed25519" : "ml-dsa-65";
  const requested = Number(url.searchParams.get("n") ?? "1");
  const count = Number.isInteger(requested) ? Math.min(Math.max(requested, 0), MAX_SIGNATURES) : 1;
  const signature = yield* Signature.Signature;
  const keys = yield* signature.generateKeyPair(ALGORITHMS[name]);
  const data = new Uint8Array(700).fill(1);
  let last = yield* signature.sign(keys.privateKey, data);
  // Workers freeze clocks while computing, so the caller times requests with different counts.
  for (let index = 0; index < count; index++) {
    data[0] = index % 256;
    last = yield* signature.sign(keys.privateKey, data);
  }
  const verified = yield* signature.verify(keys.publicKey, last, data);
  return { alg: name, count, signatureBytes: last.length, verified };
}, Effect.provide(layerWebcrypto));

/** Preview-only trial route: signs `n` times with `alg`, for timing ML-DSA in a deployed Worker. */
export const intercept = <E, R>(
  handle: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
    const url = new URL(request.url, "https://relay.invalid");
    if (url.pathname !== PATH) return handle;
    return run(url).pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result)),
      Effect.catch((error) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: String(error) }, { status: 500 })),
      ),
    );
  });
