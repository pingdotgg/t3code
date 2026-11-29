import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeModule from "node:module";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * The OS credential store (Windows Credential Manager, macOS Keychain, Linux
 * Secret Service over dbus). Every failure — a missing native binding, no dbus,
 * headless host — is the single unavailable error: callers fall back to files.
 */
export class OsKeychainUnavailable extends Schema.TaggedError<OsKeychainUnavailable>()(
  "OsKeychainUnavailable",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The OS keychain is not available.";
  }
}

export class OsKeychain extends Context.Service<
  OsKeychain,
  {
    readonly get: (
      account: string,
    ) => Effect.Effect<Option.Option<Uint8Array>, OsKeychainUnavailable>;
    readonly set: (
      account: string,
      value: Uint8Array,
    ) => Effect.Effect<void, OsKeychainUnavailable>;
    readonly remove: (account: string) => Effect.Effect<void, OsKeychainUnavailable>;
  }
>()("simplycode/auth/OsKeychain") {}

const SERVICE = "SimplyCode";

// A single-executable server resolves packages on disk only through `require`,
// and a native binding that fails to load must not take the server down.
const requireExternal = NodeModule.createRequire(import.meta.url);

type KeyringModule = typeof import("@napi-rs/keyring");

const loadKeyring = (): KeyringModule | null => {
  try {
    return requireExternal("@napi-rs/keyring") as KeyringModule;
  } catch {
    return null;
  }
};

const isNoEntry = (cause: unknown): boolean =>
  cause instanceof Error && /no entry|not found|no such/i.test(cause.message);

const make = Effect.sync(() => {
  const keyring = loadKeyring();

  const entry = (account: string) => {
    if (keyring === null) {
      throw new Error("keyring module unavailable");
    }
    return new keyring.AsyncEntry(SERVICE, account);
  };

  const unavailable = (cause: unknown) =>
    new OsKeychainUnavailable({ cause: cause instanceof Error ? cause : undefined });

  const get: OsKeychain["Service"]["get"] = Effect.fn("OsKeychain.get")((account: string) =>
    Effect.tryPromise({
      try: async () => {
        const secret = await entry(account).getSecret();
        return secret === undefined || secret.length === 0
          ? Option.none<Uint8Array>()
          : Option.some(Uint8Array.from(secret));
      },
      catch: unavailable,
    }).pipe(
      Effect.catchIf(
        (error) => isNoEntry(error.cause),
        () => Effect.succeedNone,
      ),
    ),
  );

  const set: OsKeychain["Service"]["set"] = Effect.fn("OsKeychain.set")(
    (account: string, value: Uint8Array) =>
      Effect.tryPromise({
        try: () => entry(account).setSecret(Uint8Array.from(value)),
        catch: unavailable,
      }),
  );

  const remove: OsKeychain["Service"]["remove"] = Effect.fn("OsKeychain.remove")(
    (account: string) =>
      Effect.tryPromise({
        try: async () => {
          await entry(account).deleteCredential();
        },
        catch: unavailable,
      }).pipe(
        Effect.catchIf(
          (error) => isNoEntry(error.cause),
          () => Effect.void,
        ),
      ),
  );

  return OsKeychain.of({ get, set, remove });
});

export const layer = Layer.effect(OsKeychain, make);

/** In-memory keychain for tests and for hosts where no real backend exists. */
export const layerTest = Layer.effect(
  OsKeychain,
  Effect.sync(() => {
    const entries = new Map<string, Uint8Array>();
    return OsKeychain.of({
      get: Effect.fn("OsKeychain.testGet")((account: string) =>
        Effect.succeed(
          entries.get(account) === undefined
            ? Option.none<Uint8Array>()
            : Option.some(entries.get(account)!),
        ),
      ),
      set: Effect.fn("OsKeychain.testSet")((account: string, value: Uint8Array) =>
        Effect.sync(() => {
          entries.set(account, Uint8Array.from(value));
        }),
      ),
      remove: Effect.fn("OsKeychain.testRemove")((account: string) =>
        Effect.sync(() => {
          entries.delete(account);
        }),
      ),
    });
  }),
);
