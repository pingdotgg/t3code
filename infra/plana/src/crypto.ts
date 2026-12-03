import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export class SecretCryptoError extends Schema.TaggedError<SecretCryptoError>()(
  "SecretCryptoError",
  {
    operation: Schema.Literals(["derive-key", "encrypt", "decrypt", "hash"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64 = (encoded: string): Uint8Array => {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const deriveAesKey = (kek: Redacted.Redacted<string>) =>
  Effect.tryPromise({
    try: async () => {
      const hash = await crypto.subtle.digest("SHA-256", encoder.encode(Redacted.value(kek)));
      return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, [
        "encrypt",
        "decrypt",
      ]);
    },
    catch: (cause) =>
      new SecretCryptoError({
        operation: "derive-key",
        message: "Failed to derive AES-GCM encryption key.",
        cause,
      }),
  });

export interface EncryptedSecretPayload {
  readonly ciphertext: string;
  readonly iv: string;
}

/** Encrypt a plaintext secret with AES-256-GCM bound to its `(orgId, userId, name)` AAD. */
export const encryptSecret = Effect.fn("PlanaCrypto.encryptSecret")(function* (input: {
  readonly kek: Redacted.Redacted<string>;
  readonly plaintext: Redacted.Redacted<string>;
  readonly aad: string;
}) {
  const key = yield* deriveAesKey(input.kek);
  return yield* Effect.tryPromise({
    try: async (): Promise<EncryptedSecretPayload> => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(input.aad) },
        key,
        encoder.encode(Redacted.value(input.plaintext)),
      );
      return {
        ciphertext: toBase64(new Uint8Array(encrypted)),
        iv: toBase64(iv),
      };
    },
    catch: (cause) =>
      new SecretCryptoError({
        operation: "encrypt",
        message: "Failed to encrypt secret payload.",
        cause,
      }),
  });
});

export const decryptSecret = Effect.fn("PlanaCrypto.decryptSecret")(function* (input: {
  readonly kek: Redacted.Redacted<string>;
  readonly ciphertext: string;
  readonly iv: string;
  readonly aad: string;
}) {
  const key = yield* deriveAesKey(input.kek);
  return yield* Effect.tryPromise({
    try: async (): Promise<Redacted.Redacted<string>> => {
      const ivBytes = new Uint8Array(fromBase64(input.iv));
      const cipherBytes = new Uint8Array(fromBase64(input.ciphertext));
      const decrypted = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: ivBytes,
          additionalData: encoder.encode(input.aad),
        },
        key,
        cipherBytes,
      );
      return Redacted.make(decoder.decode(decrypted));
    },
    catch: (cause) =>
      new SecretCryptoError({
        operation: "decrypt",
        message: "Failed to decrypt secret payload.",
        cause,
      }),
  });
});

/** Compute a strong ETag over the canonical serialized policy JSON. */
export const computePolicyEtag = Effect.fn("PlanaCrypto.computePolicyEtag")(function* (
  payloadJson: string,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const digest = await crypto.subtle.digest("SHA-256", encoder.encode(payloadJson));
      return `"${toHex(new Uint8Array(digest)).slice(0, 24)}"`;
    },
    catch: (cause) =>
      new SecretCryptoError({
        operation: "hash",
        message: "Failed to compute policy ETag.",
        cause,
      }),
  });
});

/** Constant-time string equality via SHA-256 digests so neither length nor prefix leaks. */
export const timingSafeEqual = Effect.fn("PlanaCrypto.timingSafeEqual")(function* (
  left: string,
  right: string,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const [leftHash, rightHash] = await Promise.all([
        crypto.subtle.digest("SHA-256", encoder.encode(left)),
        crypto.subtle.digest("SHA-256", encoder.encode(right)),
      ]);
      const a = new Uint8Array(leftHash);
      const b = new Uint8Array(rightHash);
      let diff = 0;
      for (let i = 0; i < a.length; i += 1) {
        diff |= a[i]! ^ b[i]!;
      }
      return diff === 0;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));
});
