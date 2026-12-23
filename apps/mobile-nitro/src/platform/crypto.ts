import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";

import { t3Platform, toArrayBuffer } from "./native.ts";

const digest = (algorithm: Digest.Algorithm, data: Uint8Array) =>
  Effect.sync(() => new Uint8Array(t3Platform().digest(algorithm.name, toArrayBuffer(data))));

// Hermes has no WebCrypto here, so Effect's WebCrypto layers cannot back these services.
export const layer = Layer.mergeAll(
  Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((length) => new Uint8Array(t3Platform().randomBytes(length))),
  ),
  Layer.succeed(
    Digest.Digest,
    Digest.Digest.of({
      digest,
      digestHex: Effect.fn("Digest.Digest.digestHex")((algorithm, data) =>
        Effect.map(digest(algorithm, data), Hex.encode),
      ),
    }),
  ),
);
