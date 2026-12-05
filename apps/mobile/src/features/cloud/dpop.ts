import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { requireNativeModule } from "expo";
import * as ExpoCrypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { msg } from "gt-react-native";

import { DpopProof } from "@t3tools/client-runtime/relay";
import { DpopPublicJwk } from "@t3tools/shared/dpopCommon";

import { markPerfProbe } from "../../connection/app-state-wakeups";
import { m } from "../../i18n/messages";

export class CloudDpopError extends Schema.TaggedError<CloudDpopError>()("CloudDpopError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

function lazyCloudDpopError(formatMessage: () => string) {
  return (cause: unknown) => new CloudDpopError({ message: formatMessage(), cause });
}

const DpopPrivateJwkSchema = Schema.Struct({
  ...DpopPublicJwk.fields,
  d: Schema.String,
});

const DpopStoredKeySchema = Schema.Struct({
  ...DpopPublicJwk.fields,
  d: Schema.String,
  verified: Schema.optional(Schema.Boolean),
  thumbprint: Schema.optional(Schema.String),
});

const DpopStoredKeyJson = Schema.fromJsonString(DpopStoredKeySchema);
const decodeDpopStoredKeyJson = Schema.decodeUnknownEffect(DpopStoredKeyJson);
const encodeDpopStoredKeyJson = Schema.encodeEffect(DpopStoredKeyJson);

function toExpoDigestAlgorithm(algorithm: Digest.Algorithm): ExpoCrypto.CryptoDigestAlgorithm {
  switch (algorithm.name) {
    case "MD5":
      return ExpoCrypto.CryptoDigestAlgorithm.MD5;
    case "SHA-1":
      return ExpoCrypto.CryptoDigestAlgorithm.SHA1;
    case "SHA-256":
      return ExpoCrypto.CryptoDigestAlgorithm.SHA256;
    case "SHA-384":
      return ExpoCrypto.CryptoDigestAlgorithm.SHA384;
    case "SHA-512":
      return ExpoCrypto.CryptoDigestAlgorithm.SHA512;
  }
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// Synchronous FIPS 180-4 SHA-256 so DPoP ath/thumbprint hashing never yields across the Expo
// async bridge behind UI mount on cold launch.
function sha256Sync(data: Uint8Array): Uint8Array {
  const length = data.byteLength;
  const paddedLength = (((length + 9 + 63) >> 6) << 6) >>> 0;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[length] = 0x80;
  const bitLength = length * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0Source = w[i - 15]!;
      const s1Source = w[i - 2]!;
      const s0 =
        ((s0Source >>> 7) | (s0Source << 25)) ^
        ((s0Source >>> 18) | (s0Source << 14)) ^
        (s0Source >>> 3);
      const s1 =
        ((s1Source >>> 17) | (s1Source << 15)) ^
        ((s1Source >>> 19) | (s1Source << 13)) ^
        (s1Source >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

// Hermes has no SubtleCrypto, so Effect's WebCrypto layers cannot back these services. SHA-256
// runs synchronously in JS so launch DPoP proof creation never yields behind UI module evaluation.
const digest = (algorithm: Digest.Algorithm, data: Uint8Array) =>
  algorithm.name === "SHA-256"
    ? Effect.sync(() => sha256Sync(data))
    : Effect.promise(async () => {
        const input = new Uint8Array(data.length);
        input.set(data);
        return new Uint8Array(await ExpoCrypto.digest(toExpoDigestAlgorithm(algorithm), input));
      });

export const layer = Layer.mergeAll(
  Layer.succeed(SecureRandom.SecureRandom, SecureRandom.make(ExpoCrypto.getRandomBytes)),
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

type DpopPrivateJwk = typeof DpopPrivateJwkSchema.Type;

export interface DpopProofKeyPair {
  readonly privateJwk: DpopPrivateJwk;
  readonly publicJwk: DpopPublicJwk;
}

const DPOP_PROOF_KEY_STORAGE_KEY = "t3code.cloud.dpop-proof-key";

interface NativeDpopKeys {
  /** A 32-byte private scalar followed by its 65-byte uncompressed public point. */
  generateDpopKey(): Promise<Uint8Array>;
  dpopKeyMatches(privateKey: Uint8Array, publicKey: Uint8Array): Promise<boolean>;
  /** ES256 over the signing input, as the raw 64-byte `r‖s` pair. */
  signDpop(privateKey: Uint8Array, signingInput: Uint8Array): Promise<Uint8Array>;
  /**
   * Synchronous forms, so a launch connect signs in the task that starts it. A native build
   * older than this bundle lacks them.
   */
  dpopKeyMatchesSync?: (privateKey: Uint8Array, publicKey: Uint8Array) => boolean;
  signDpopSync?: (privateKey: Uint8Array, signingInput: Uint8Array) => Uint8Array;
}

// Platform crypto: in Hermes, @noble/curves blocks JS for about a second on its first P-256 key.
let dpopKeys: NativeDpopKeys | undefined;
const nativeDpopKeys = () => (dpopKeys ??= requireNativeModule<NativeDpopKeys>("T3NativeControls"));

function readStoredDpopKey(): Effect.Effect<string | null, CloudDpopError> {
  const onError = lazyCloudDpopError(() => m(msg("Could not read the DPoP proof key.")));
  let getItemSync: ((key: string) => string | null) | null = null;
  try {
    const fn = SecureStore.getItem;
    if (typeof fn === "function") getItemSync = fn;
  } catch {
    getItemSync = null;
  }
  return getItemSync
    ? Effect.try({
        try: () => getItemSync(DPOP_PROOF_KEY_STORAGE_KEY),
        catch: onError,
      })
    : Effect.tryPromise({
        try: () => SecureStore.getItemAsync(DPOP_PROOF_KEY_STORAGE_KEY),
        catch: onError,
      });
}

function base64UrlToBytes(value: string): Uint8Array {
  return Result.getOrThrow(Base64Url.decode(value));
}

function coordinateBytes(value: string): Uint8Array {
  const bytes = base64UrlToBytes(value);
  if (bytes.length !== 32 || Base64Url.encode(bytes) !== value) {
    throw new Error(m(msg("DPoP key coordinate is not 32 canonical bytes.")));
  }
  return bytes;
}

function uncompressedPublicKeyFromJwk(jwk: DpopPublicJwk): Uint8Array {
  const publicKey = new Uint8Array(65);
  publicKey[0] = 0x04;
  publicKey.set(coordinateBytes(jwk.x), 1);
  publicKey.set(coordinateBytes(jwk.y), 33);
  return publicKey;
}

function publicJwkFromUncompressedPublicKey(publicKey: Uint8Array): DpopPublicJwk {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new Error(m(msg("Generated DPoP public key is not an uncompressed P-256 point.")));
  }
  return {
    kty: "EC",
    crv: "P-256",
    x: Base64Url.encode(publicKey.slice(1, 33)),
    y: Base64Url.encode(publicKey.slice(33, 65)),
  };
}

function privateJwkFromPrivateKey(
  privateKey: Uint8Array,
  publicJwk: DpopPublicJwk,
): DpopPrivateJwk {
  return { ...publicJwk, d: Base64Url.encode(privateKey) };
}

export const generateDpopProofKeyPair = Effect.fn("dpop.generateDpopProofKeyPair")(
  function* (): Effect.fn.Return<DpopProofKeyPair, CloudDpopError> {
    const key = yield* Effect.tryPromise({
      try: () => nativeDpopKeys().generateDpopKey(),
      catch: lazyCloudDpopError(() => m(msg("Could not generate the DPoP key pair."))),
    });
    const publicJwk = yield* Effect.try({
      try: () => publicJwkFromUncompressedPublicKey(key.slice(32)),
      catch: lazyCloudDpopError(() => m(msg("Generated DPoP public key is invalid."))),
    });
    return { privateJwk: privateJwkFromPrivateKey(key.slice(0, 32), publicJwk), publicJwk };
  },
);

const invalidStoredKey = () =>
  new CloudDpopError({ message: m(msg("Stored DPoP proof key is invalid.")) });

const requireMatch = (ok: boolean) => (ok ? Effect.void : Effect.fail(invalidStoredKey()));

/** Throws when the stored key cannot be decoded; the returned check fails when it does not match. */
const checkStoredKey = (privateJwk: DpopPrivateJwk): Effect.Effect<void, CloudDpopError> => {
  const { d, ...publicJwk } = privateJwk;
  const privateKey = base64UrlToBytes(d);
  const publicKey = uncompressedPublicKeyFromJwk(publicJwk);
  const keys = nativeDpopKeys();
  // Run legacy unverified key verification off the JS thread; verified keys skip this entirely.
  const matches = keys.dpopKeyMatches(privateKey, publicKey);
  // Observed here so a key that is never verified does not report an unhandled rejection.
  matches.catch(() => undefined);
  return Effect.tryPromise({ try: () => matches, catch: () => invalidStoredKey() }).pipe(
    Effect.flatMap(requireMatch),
  );
};

interface LoadedKeyPairWithMetadata {
  readonly keyPair: DpopProofKeyPair;
  readonly verified: Effect.Effect<void, CloudDpopError>;
  readonly isVerified: boolean;
  readonly cachedThumbprint: string | undefined;
  readonly needsMetadataPersist: boolean;
}

/**
 * Loads the saved key pair or generates a new one. When the persisted entry already carries
 * `verified: true` (written after native P-256 verification or fresh generation) and valid
 * canonical coordinates, cold launch skips `dpopKeyMatchesSync` and reuses any cached thumbprint.
 */
const loadOrCreateUnverifiedKeyPair = Effect.fn("dpop.loadOrCreateUnverifiedKeyPair")(
  function* (): Effect.fn.Return<LoadedKeyPairWithMetadata, CloudDpopError> {
    const stored = yield* readStoredDpopKey();
    if (stored) {
      const decoded = yield* decodeDpopStoredKeyJson(stored).pipe(
        Effect.mapError(lazyCloudDpopError(() => m(msg("Stored DPoP proof key is invalid.")))),
      );
      const {
        verified: storedVerified,
        thumbprint: storedThumbprint,
        ...storedPrivateJwk
      } = decoded;
      const { d: _d, ...publicJwk } = storedPrivateJwk;
      const cachedThumbprint =
        typeof storedThumbprint === "string" && storedThumbprint.length > 0
          ? storedThumbprint
          : undefined;

      if (storedVerified === true) {
        // Still validate canonical 32-byte coordinate lengths in pure JS; skips native EC math.
        yield* Effect.try({
          try: () => {
            coordinateBytes(storedPrivateJwk.d);
            uncompressedPublicKeyFromJwk(publicJwk);
          },
          catch: () => invalidStoredKey(),
        });
        return {
          keyPair: { privateJwk: storedPrivateJwk, publicJwk },
          verified: Effect.void,
          isVerified: true,
          cachedThumbprint,
          needsMetadataPersist: cachedThumbprint === undefined,
        };
      }

      const verified = yield* Effect.try({
        try: () => checkStoredKey(storedPrivateJwk),
        catch: () => invalidStoredKey(),
      });
      return {
        keyPair: { privateJwk: storedPrivateJwk, publicJwk },
        verified,
        isVerified: false,
        cachedThumbprint: undefined,
        needsMetadataPersist: true,
      };
    }

    const generated = yield* generateDpopProofKeyPair();
    const encodedStoredKey = yield* encodeDpopStoredKeyJson({
      ...generated.privateJwk,
      verified: true,
    }).pipe(
      Effect.mapError(lazyCloudDpopError(() => m(msg("Could not encode the DPoP proof key.")))),
    );
    yield* Effect.tryPromise({
      try: () => SecureStore.setItemAsync(DPOP_PROOF_KEY_STORAGE_KEY, encodedStoredKey),
      catch: lazyCloudDpopError(() => m(msg("Could not store the DPoP proof key."))),
    });
    return {
      keyPair: generated,
      verified: Effect.void,
      isVerified: true,
      cachedThumbprint: undefined,
      needsMetadataPersist: true,
    };
  },
);

export const loadOrCreateDpopProofKeyPair = Effect.fn("dpop.loadOrCreateDpopProofKeyPair")(
  function* (): Effect.fn.Return<DpopProofKeyPair, CloudDpopError> {
    const { keyPair, verified } = yield* loadOrCreateUnverifiedKeyPair();
    yield* verified;
    return keyPair;
  },
);

let firstProofMarked = false;
const markFirstProof = Effect.sync(() => {
  if (firstProofMarked) return;
  firstProofMarked = true;
  markPerfProbe("dpop-proof-ready");
});

const signWithNativeKey = (privateKey: Uint8Array, signingInput: Uint8Array) =>
  Effect.try({
    try: nativeDpopKeys,
    catch: (cause) =>
      new DpopProof.DpopProofError({ message: m(msg("Could not sign DPoP proof.")), cause }),
  }).pipe(
    Effect.flatMap((keys) => {
      const signSync = keys?.signDpopSync;
      return typeof signSync === "function"
        ? Effect.try({
            try: () => signSync(privateKey, signingInput),
            catch: (cause) =>
              new DpopProof.DpopProofError({
                message: m(msg("Could not sign DPoP proof.")),
                cause,
              }),
          })
        : Effect.tryPromise({
            try: () => keys.signDpop(privateKey, signingInput),
            catch: (cause) =>
              new DpopProof.DpopProofError({
                message: m(msg("Could not sign DPoP proof.")),
                cause,
              }),
          });
    }),
    Effect.tap(markFirstProof),
  );

export interface LoadedDpopProofKey {
  readonly key: DpopProof.DpopProofKey;
  readonly cachedThumbprint: string | undefined;
  readonly persistMetadata: (thumbprint: string) => void;
}

/**
 * Loads the installation's DPoP proof key along with any cached JWK thumbprint and a helper to
 * persist `{ verified: true, thumbprint }` once verified so subsequent cold starts skip both
 * `dpopKeyMatchesSync` and `ExpoCrypto.digest`.
 */
export const loadOrCreateProofKeyWithMetadata = Effect.fn("dpop.loadOrCreateProofKeyWithMetadata")(
  function* (): Effect.fn.Return<LoadedDpopProofKey, CloudDpopError> {
    const { keyPair, verified, isVerified, cachedThumbprint, needsMetadataPersist } =
      yield* loadOrCreateUnverifiedKeyPair();
    const privateKey = yield* Effect.try({
      try: () => base64UrlToBytes(keyPair.privateJwk.d),
      catch: lazyCloudDpopError(() => m(msg("Could not import DPoP private key."))),
    });
    let metadataPersisted = !needsMetadataPersist;
    let pendingThumbprint: string | undefined = cachedThumbprint;

    const persistIfVerified = (thumbprint: string) => {
      if (metadataPersisted) return;
      metadataPersisted = true;
      const encoded = JSON.stringify({ ...keyPair.privateJwk, verified: true, thumbprint });
      void SecureStore.setItemAsync(DPOP_PROOF_KEY_STORAGE_KEY, encoded).catch(() => undefined);
    };

    const key: DpopProof.DpopProofKey = {
      publicJwk: keyPair.publicJwk,
      sign: (signingInput) =>
        verified.pipe(
          Effect.mapError(
            (cause) => new DpopProof.DpopProofError({ message: cause.message, cause }),
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              if (pendingThumbprint) persistIfVerified(pendingThumbprint);
            }),
          ),
          Effect.andThen(signWithNativeKey(privateKey, signingInput)),
        ),
    };

    return {
      key,
      cachedThumbprint,
      persistMetadata: (thumbprint: string) => {
        pendingThumbprint = thumbprint;
        if (isVerified) {
          persistIfVerified(thumbprint);
        }
      },
    };
  },
);

/**
 * The installation's DPoP key, signing with the platform's P-256. When unverified on disk, the
 * first signature runs the saved key's match check.
 */
export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  const loaded = yield* loadOrCreateProofKeyWithMetadata();
  return loaded.key;
});
