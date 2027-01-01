import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import type * as ManagedRelay from "./managedRelay.ts";

/** One item of the platform's secure storage. Each may reject, as while the Keychain is locked. */
export interface ManagedRelayTokenItem {
  readonly key: string;
  readonly get: () => Promise<string | null>;
  readonly set: (value: string) => Promise<void>;
  readonly remove: () => Promise<void>;
}

const MANAGED_RELAY_TOKEN_CACHE_VERSION = 1;

const ManagedRelayAccessTokenCacheEntrySchema = Schema.Struct({
  accountId: Schema.String,
  clientId: Schema.Literals(["t3-mobile", "t3-web"]),
  relayUrl: Schema.String,
  thumbprint: Schema.String,
  scopes: Schema.Array(
    Schema.Literals(["environment:connect", "environment:status", "mobile:registration"]),
  ),
  accessToken: Schema.String,
  expiresAtMillis: Schema.Number,
  device: Schema.optionalKey(
    Schema.Struct({ signInId: Schema.String, issuedAtMillis: Schema.Number }),
  ),
});

const ManagedRelayAccessTokenCacheSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(MANAGED_RELAY_TOKEN_CACHE_VERSION),
    entries: Schema.Array(ManagedRelayAccessTokenCacheEntrySchema),
  }),
);

const decodeManagedRelayAccessTokenCache = Schema.decodeUnknownEffect(
  ManagedRelayAccessTokenCacheSchema,
);
const encodeManagedRelayAccessTokenCache = Schema.encodeEffect(ManagedRelayAccessTokenCacheSchema);

class ManagedRelayTokenStoreError extends Schema.TaggedError<ManagedRelayTokenStoreError>()(
  "ManagedRelayTokenStoreError",
  {
    operation: Schema.Literals(["read", "decode", "encode", "write", "clear"]),
    storageKey: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Managed relay token store operation "${this.operation}" failed for key "${this.storageKey}".`;
  }
}

function logStoreFailure(error: ManagedRelayTokenStoreError) {
  return Effect.logWarning("Managed relay token store operation failed.", {
    operation: error.operation,
    storageKey: error.storageKey,
    ...safeErrorLogAttributes(error),
  });
}

/** Keeps relay tokens and the device credential across launches. A failure only costs the cache. */
export function makeManagedRelayAccessTokenStore(
  item: ManagedRelayTokenItem,
): ManagedRelay.ManagedRelayAccessTokenStore {
  const storeError = (operation: ManagedRelayTokenStoreError["operation"]) => (cause: unknown) =>
    new ManagedRelayTokenStoreError({ operation, storageKey: item.key, cause });
  return {
    load: Effect.gen(function* () {
      const encoded = yield* Effect.tryPromise({ try: item.get, catch: storeError("read") });
      if (encoded === null) return [];
      const cache = yield* decodeManagedRelayAccessTokenCache(encoded).pipe(
        Effect.mapError(storeError("decode")),
      );
      return cache.entries;
    }).pipe(
      Effect.tapError(logStoreFailure),
      Effect.orElseSucceed((): ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> => []),
      Effect.withSpan("ManagedRelayTokenStore.load"),
    ),
    save: Effect.fn("ManagedRelayTokenStore.save")(
      function* (entries) {
        const encoded = yield* encodeManagedRelayAccessTokenCache({
          version: MANAGED_RELAY_TOKEN_CACHE_VERSION,
          entries,
        }).pipe(Effect.mapError(storeError("encode")));
        yield* Effect.tryPromise({ try: () => item.set(encoded), catch: storeError("write") });
      },
      Effect.tapError(logStoreFailure),
      (saving) => Effect.ignore(saving),
    ),
    clear: Effect.tryPromise({ try: item.remove, catch: storeError("clear") }).pipe(
      Effect.tapError(logStoreFailure),
      Effect.ignore,
      Effect.withSpan("ManagedRelayTokenStore.clear"),
    ),
  };
}
