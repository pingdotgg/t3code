import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ExpoCrypto from "expo-crypto";
import { msg } from "gt-react-native";

import { MarkedText, translatableError, translatableMessage } from "@t3tools/client-runtime/errors";
import * as SecureStore from "expo-secure-store";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { DpopPublicJwk } from "@t3tools/shared/dpopCommon";
import * as Layer from "effect/Layer";

export class CloudDpopError extends Schema.TaggedError<CloudDpopError>()("CloudDpopError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  cause: Schema.optional(Schema.Defect()),
}) {}

function cloudDpopError(message: string) {
  return (cause: unknown) => new CloudDpopError({ ...translatableMessage(message), cause });
}

const DpopPrivateJwkSchema = Schema.Struct({
  ...DpopPublicJwk.fields,
  d: Schema.String,
});

const StoredDpopKeyJson = Schema.fromJsonString(
  Schema.Struct({
    ...DpopPrivateJwkSchema.fields,
    // Older versions saved keys without this field, and iOS could copy those to another phone.
    // `false` is such a key, since saved for this device only; which phone made it is unknown.
    madeHere: Schema.optionalKey(Schema.Boolean),
    // The older key a pairing replaced. Sessions from before that pairing are bound to it.
    previous: Schema.optionalKey(DpopPrivateJwkSchema),
  }),
);
const decodeStoredDpopKeyJson = Schema.decodeUnknownEffect(StoredDpopKeyJson);
const encodeStoredDpopKeyJson = Schema.encodeEffect(StoredDpopKeyJson);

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

// Hermes has no SubtleCrypto, so Effect's WebCrypto layers cannot back these services.
const digest = (algorithm: Digest.Algorithm, data: Uint8Array) =>
  Effect.promise(async () => {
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
  readonly previous?: DpopPrivateJwk;
}

const DPOP_PROOF_KEY_STORAGE_KEY = "t3code.cloud.dpop-proof-key";

// Android encrypts this storage with a key that never leaves the phone.
const storageCanMoveToAnotherPhone = process.env.EXPO_OS !== "android";

interface NativeDpopKeys {
  /** A 32-byte private scalar followed by its 65-byte uncompressed public point. */
  generateDpopKey(): Promise<Uint8Array>;
  dpopKeyMatches(privateKey: Uint8Array, publicKey: Uint8Array): Promise<boolean>;
  /** ES256 over the signing input, as the raw 64-byte `r‖s` pair. */
  signDpop(privateKey: Uint8Array, signingInput: Uint8Array): Promise<Uint8Array>;
}

// Platform crypto: in Hermes, @noble/curves blocks JS for about a second on its first P-256 key.
// Imported lazily: loading `expo` at module scope breaks Node tests that import this file.
const nativeDpopKeys = async () =>
  (await import("expo")).requireNativeModule<NativeDpopKeys>("T3NativeControls");

function base64UrlToBytes(value: string): Uint8Array {
  return Result.getOrThrow(Base64Url.decode(value));
}

function coordinateBytes(value: string): Uint8Array {
  const bytes = base64UrlToBytes(value);
  if (bytes.length !== 32 || Base64Url.encode(bytes) !== value) {
    throw translatableError(msg("DPoP key coordinate is not 32 canonical bytes."));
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
    throw translatableError(msg("Generated DPoP public key is not an uncompressed P-256 point."));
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
      try: async () => (await nativeDpopKeys()).generateDpopKey(),
      catch: cloudDpopError(msg("Could not generate the DPoP key pair.")),
    });
    const publicJwk = yield* Effect.try({
      try: () => publicJwkFromUncompressedPublicKey(key.slice(32)),
      catch: cloudDpopError(msg("Generated DPoP public key is invalid.")),
    });
    return { privateJwk: privateJwkFromPrivateKey(key.slice(0, 32), publicJwk), publicJwk };
  },
);

const saveDpopKey = Effect.fn("dpop.saveDpopKey")(function* (
  privateJwk: DpopPrivateJwk,
  origin: { readonly madeHere: boolean; readonly previous?: DpopPrivateJwk },
) {
  const encoded = yield* encodeStoredDpopKeyJson({ ...privateJwk, ...origin }).pipe(
    Effect.mapError(cloudDpopError(msg("Could not encode the DPoP proof key."))),
  );
  yield* Effect.tryPromise({
    try: () =>
      SecureStore.setItemAsync(DPOP_PROOF_KEY_STORAGE_KEY, encoded, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      }),
    catch: cloudDpopError(msg("Could not store the DPoP proof key.")),
  });
});

interface StoredDpopKey {
  readonly keyPair: DpopProofKeyPair;
  readonly transferable: boolean;
  readonly mayBeShared: boolean;
}

const loadStoredDpopProofKeyPair = Effect.fn("dpop.loadStoredDpopProofKeyPair")(
  function* (): Effect.fn.Return<StoredDpopKey | null, CloudDpopError> {
    const stored = yield* Effect.tryPromise({
      try: () => SecureStore.getItemAsync(DPOP_PROOF_KEY_STORAGE_KEY),
      catch: cloudDpopError(msg("Could not read the DPoP proof key.")),
    });
    if (!stored) return null;
    const { madeHere, previous, ...storedPrivateJwk } = yield* decodeStoredDpopKeyJson(stored).pipe(
      Effect.mapError(cloudDpopError(msg("Stored DPoP proof key is invalid."))),
    );
    const { d, ...publicJwk } = storedPrivateJwk;
    const matches = yield* Effect.tryPromise({
      try: async () =>
        (await nativeDpopKeys()).dpopKeyMatches(
          base64UrlToBytes(d),
          uncompressedPublicKeyFromJwk(publicJwk),
        ),
      catch: cloudDpopError(msg("Stored DPoP proof key is invalid.")),
    });
    if (!matches) {
      return yield* new CloudDpopError(
        translatableMessage(msg("Stored DPoP proof key is invalid.")),
      );
    }
    const mayBeShared = madeHere !== true && storageCanMoveToAnotherPhone;
    return {
      keyPair: { privateJwk: storedPrivateJwk, publicJwk, ...(previous ? { previous } : {}) },
      transferable: mayBeShared && madeHere === undefined,
      mayBeShared,
    };
  },
);

// Every connection signs with this key, but the connect path first asks for it after its route
// checks, and the read and check then queue behind the launch render (~2 s on a mid-range phone).
let prewarmedKeyPair: Promise<Exit.Exit<StoredDpopKey | null, CloudDpopError>> | null = null;

/** Starts reading the stored key at launch. It only reads; a missing key is created on first use. */
export function prewarmDpopProofKeyPair(): void {
  prewarmedKeyPair ??= Effect.runPromiseExit(loadStoredDpopProofKeyPair());
}

export const loadOrCreateDpopProofKeyPair = Effect.fn("dpop.loadOrCreateDpopProofKeyPair")(
  function* (): Effect.fn.Return<DpopProofKeyPair, CloudDpopError> {
    const prewarmed = prewarmedKeyPair;
    prewarmedKeyPair = null;
    // A launch read can fail where a later one succeeds (iOS keeps the keychain locked until the
    // first unlock), so only its success is used.
    const launchRead = prewarmed === null ? null : yield* Effect.promise(() => prewarmed);
    const stored =
      launchRead !== null && Exit.isSuccess(launchRead)
        ? launchRead.value
        : yield* loadStoredDpopProofKeyPair();
    if (stored !== null) {
      // A failed save leaves the key usable and is tried again on the next launch.
      if (stored.transferable) {
        yield* saveDpopKey(stored.keyPair.privateJwk, { madeHere: false }).pipe(Effect.ignore);
      }
      return stored.keyPair;
    }
    const generated = yield* generateDpopProofKeyPair();
    yield* saveDpopKey(generated.privateJwk, { madeHere: true });
    return generated;
  },
);

const proofKey = Effect.fn("dpop.proofKey")(function* (
  privateJwk: DpopPrivateJwk,
  previous?: DpopProof.DpopProofKey,
) {
  const { d, ...publicJwk } = privateJwk;
  const privateKey = yield* Effect.try({
    try: () => base64UrlToBytes(d),
    catch: cloudDpopError(msg("Could not import DPoP private key.")),
  });
  return {
    publicJwk,
    previous,
    sign: (signingInput) =>
      Effect.tryPromise({
        try: async () => (await nativeDpopKeys()).signDpop(privateKey, signingInput),
        catch: (cause) =>
          new DpopProof.DpopProofError({
            ...translatableMessage(msg("Could not sign DPoP proof.")),
            cause,
          }),
      }),
  } satisfies DpopProof.DpopProofKey;
});

const proofKeyFromPair = Effect.fn("dpop.proofKeyFromPair")(function* (keyPair: DpopProofKeyPair) {
  const previous = keyPair.previous ? yield* proofKey(keyPair.previous) : undefined;
  return yield* proofKey(keyPair.privateJwk, previous);
});

/** The installation's DPoP key, signing with the platform's P-256. */
export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  return yield* proofKeyFromPair(yield* loadOrCreateDpopProofKeyPair());
});

/**
 * The key for a new pairing. One another phone may hold is replaced here, and stays saved as
 * `previous` for the sessions it already signs. T3 Connect moves to the new key at the next launch.
 */
export const loadOrCreatePairingKey = Effect.fn("dpop.loadOrCreatePairingKey")(function* () {
  const stored = yield* loadStoredDpopProofKeyPair();
  if (stored === null) return yield* loadOrCreateProofKey();
  if (!stored.mayBeShared) return yield* proofKeyFromPair(stored.keyPair);
  const { privateJwk, publicJwk } = yield* generateDpopProofKeyPair();
  const previous = stored.keyPair.privateJwk;
  yield* saveDpopKey(privateJwk, { madeHere: true, previous });
  return yield* proofKeyFromPair({ privateJwk, publicJwk, previous });
});
