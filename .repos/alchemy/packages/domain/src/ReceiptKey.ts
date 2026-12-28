import { Random, type RandomProps } from "alchemy/Random";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** A key could not sign a receipt, or check one. */
export class ReceiptKeyError extends Schema.TaggedError<ReceiptKeyError>()("ReceiptKeyError", {
  reason: Schema.String,
}) {
  override get message() {
    return `ReceiptKey: ${this.reason}`;
  }
}

/** What a receipt's signature covers: the stream a command wrote, and its version after it. */
export interface SignedWrite {
  readonly stream: string;
  readonly version: number;
}

/**
 * Signs the receipts an Api answers commands with, and checks the ones a
 * read passes back as `atLeast`. A caller that `validate` refuses waits only
 * for writes whose receipts this key signed: its own. Without a
 * `ReceiptKey`, receipts carry no signature, and a refused caller is refused
 * at once.
 *
 * Provide one Layer: {@link SecretReceiptKey} signs with a secret you
 * supply, and `KmsReceiptKey` in `@alchemy.run/domain/AWS` signs with an
 * AWS KMS key.
 */
export class ReceiptKey extends Context.Service<
  ReceiptKey,
  {
    /** The signature of a write the Api committed. */
    readonly sign: (write: SignedWrite) => Effect.Effect<string, ReceiptKeyError, RuntimeContext>;
    /** Whether `signature` is this key's signature of `write`. */
    readonly verify: (
      write: SignedWrite,
      signature: string,
    ) => Effect.Effect<boolean, ReceiptKeyError, RuntimeContext>;
  }
>()("alchemy/Domain/ReceiptKey") {}

const encoder = new TextEncoder();

/** The bytes a key signs for a write: the same write is the same bytes. @internal */
export const signedBytes = (write: SignedWrite): Uint8Array<ArrayBuffer> =>
  encoder.encode(JSON.stringify([write.stream, write.version]));

const failed = (reason: string) => () => ReceiptKeyError.make({ reason });

const importHmac = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
        "verify",
      ]),
    catch: failed("the key is not an HMAC key"),
  });

const hmac = (key: CryptoKey, write: SignedWrite) =>
  Effect.tryPromise({
    try: () => crypto.subtle.sign("HMAC", key, signedBytes(write)),
    catch: failed("the receipt could not be signed"),
  }).pipe(Effect.map((signature) => new Uint8Array(signature)));

const hmacVerify = (key: CryptoKey, write: SignedWrite, signature: Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () => crypto.subtle.verify("HMAC", key, signature, signedBytes(write)),
    catch: failed("the receipt could not be checked"),
  });

/**
 * Sign receipts with HMAC-SHA256 under a secret: 32 random bytes as text,
 * not a password. Pass a name, and `Alchemy.Random` makes the secret on the
 * first deploy and keeps it in the Stack's state, so the state store is as
 * sensitive as the secret. Or pass a secret you keep yourself. Every process
 * that serves the Api needs the same secret, or a receipt one signs is
 * unsigned to another.
 *
 * ### Signing receipts with a secret
 * **Example:** A secret from the environment
 * ```typescript
 * import * as Domain from "@alchemy.run/domain";
 * import * as Config from "effect/Config";
 *
 * export const Receipts = Domain.SecretReceiptKey(Config.Redacted("RECEIPT_KEY"));
 * ```
 *
 * **Example:** A secret made at deploy
 * ```typescript
 * import * as Domain from "@alchemy.run/domain";
 *
 * // An `Alchemy.Random` named "ReceiptKey": made on the first deploy and kept in the Stack's state.
 * export const Receipts = Domain.SecretReceiptKey("ReceiptKey");
 * ```
 *
 * @layer
 * @provides Domain.ReceiptKey
 */
export function SecretReceiptKey(
  name: string,
  props?: RandomProps,
): ReturnType<typeof randomReceiptKey>;
export function SecretReceiptKey<E = never>(
  secret:
    | Redacted.Redacted<string>
    | Config.Config<Redacted.Redacted<string>>
    | Effect.Effect<Redacted.Redacted<string>, E, RuntimeContext>,
): Layer.Layer<ReceiptKey>;
export function SecretReceiptKey<E = never>(
  secret:
    | string
    | Redacted.Redacted<string>
    | Config.Config<Redacted.Redacted<string>>
    | Effect.Effect<Redacted.Redacted<string>, E, RuntimeContext>,
  props?: RandomProps,
): ReturnType<typeof randomReceiptKey> {
  return typeof secret === "string" ? randomReceiptKey(secret, props) : secretReceiptKey(secret);
}

/** A secret key over an `Alchemy.Random` made at deploy and kept in the Stack's state. */
const randomReceiptKey = (name: string, props?: RandomProps) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const random = yield* Random(name, props);
      return secretReceiptKey(yield* random.text);
    }),
  );

const secretReceiptKey = <E>(
  secret:
    | Redacted.Redacted<string>
    | Config.Config<Redacted.Redacted<string>>
    | Effect.Effect<Redacted.Redacted<string>, E, RuntimeContext>,
): Layer.Layer<ReceiptKey> =>
  Layer.sync(ReceiptKey, () => {
    const read: Effect.Effect<
      Redacted.Redacted<string>,
      unknown,
      RuntimeContext
    > = Redacted.isRedacted(secret) ? Effect.succeed(secret) : secret;
    // Imported once per secret value: the same secret is the same key.
    const imported = new Map<string, CryptoKey>();
    const hmacKey = Effect.gen(function* () {
      const text = Redacted.value(
        yield* read.pipe(Effect.mapError(failed("the secret could not be read"))),
      );
      const known = imported.get(text);
      if (known !== undefined) return known;
      const key = yield* importHmac(encoder.encode(text));
      imported.set(text, key);
      return key;
    });
    return ReceiptKey.of({
      sign: Effect.fn(function* (write) {
        // URL-safe: a published HttpApi takes it as a query parameter.
        return Base64Url.encode(yield* hmac(yield* hmacKey, write));
      }),
      verify: Effect.fn(function* (write, signature) {
        const key = yield* hmacKey;
        const bytes = Base64Url.decode(signature);
        // A signature that is not base64url is not this key's.
        if (Result.isFailure(bytes)) return false;
        return yield* hmacVerify(key, write, new Uint8Array(bytes.success));
      }),
    });
  });

/** How a KMS receipt key keeps the signing keys KMS wraps. */
export interface KeptKeyOptions {
  /**
   * How long a process signs with one key, and keeps each key it has
   * unwrapped. Longer calls KMS less often; shorter cuts a process off from
   * signing and checking sooner once its access to KMS is revoked.
   *
   * @default "15 minutes"
   */
  readonly keep?: Duration.Input;
}

const ENVELOPE = "k1.";

/** Unwrapped signing keys a process holds at most, oldest dropped first. */
const MAX_KEPT = 1000;

/**
 * A {@link ReceiptKey} that calls a key service once per signing key rather
 * than once per receipt. A process makes a signing key, has the service wrap
 * it, and signs locally with it for `keep`. Each signature carries the
 * wrapped key (`k1.<wrapped>.<mac>`), so any process checks it with one call
 * to the service per signing key, and keeps the result for `keep`.
 *
 * @internal
 */
export const keptReceiptKey = (options: {
  readonly keep?: Duration.Input;
  /** A new 32-byte signing key, and what the service wrapped it as. */
  readonly make: Effect.Effect<
    { readonly key: Uint8Array<ArrayBuffer>; readonly wrapped: Uint8Array<ArrayBuffer> },
    ReceiptKeyError
  >;
  /** The signing key inside what the service wrapped. */
  readonly unwrap: (
    wrapped: Uint8Array<ArrayBuffer>,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, ReceiptKeyError>;
}): ReceiptKey["Service"] => {
  const keep = Duration.toMillis(Duration.fromInputUnsafe(options.keep ?? "15 minutes"));
  // The key this process signs with, and the text its signatures start with.
  let current:
    | { readonly prefix: string; readonly key: CryptoKey; readonly until: number }
    | undefined;
  // Every signing key this process has unwrapped, by its wrapped text.
  const kept = new Map<string, { readonly key: CryptoKey; readonly until: number }>();
  const remember = (wrapped: string, key: CryptoKey, until: number) => {
    kept.delete(wrapped);
    kept.set(wrapped, { key, until });
    if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
  };
  const signing = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (current !== undefined && current.until > now) return current;
    const made = yield* options.make;
    const key = yield* importHmac(made.key);
    const wrapped = Base64Url.encode(made.wrapped);
    current = { prefix: `${ENVELOPE}${wrapped}.`, key, until: now + keep };
    remember(wrapped, key, now + keep);
    return current;
  });
  const checking = Effect.fn(function* (wrapped: string) {
    const now = yield* Clock.currentTimeMillis;
    const known = kept.get(wrapped);
    if (known !== undefined && known.until > now) return known.key;
    const bytes = Base64Url.decode(wrapped);
    if (Result.isFailure(bytes)) return yield* failed("the signing key is not base64url")();
    const key = yield* importHmac(yield* options.unwrap(new Uint8Array(bytes.success)));
    remember(wrapped, key, now + keep);
    return key;
  });
  return ReceiptKey.of({
    sign: Effect.fn(function* (write) {
      const { prefix, key } = yield* signing;
      return prefix + Base64Url.encode(yield* hmac(key, write));
    }),
    verify: Effect.fn(function* (write, signature) {
      // Only a signature of this shape reaches the key service.
      const [scheme, wrapped, mac, ...rest] = signature.split(".");
      if (`${scheme}.` !== ENVELOPE || !wrapped || !mac || rest.length > 0) return false;
      const bytes = Base64Url.decode(mac);
      if (Result.isFailure(bytes) || bytes.success.length !== 32) return false;
      const key = yield* checking(wrapped);
      return yield* hmacVerify(key, write, new Uint8Array(bytes.success));
    }),
  });
};
