// @effect-diagnostics nodeBuiltinImport:off - sync fs in test harness setup only
import { assert, describe, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  OsKeychain,
  OsKeychainUnavailable,
  layerTest as keychainLayerTest,
} from "../auth/OsKeychain.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  TELEGRAM_TOKEN_SECRET_NAME,
  TelegramTokenStore,
  keychainAccount,
  layer as overlayLayer,
} from "./TelegramTokenStore.ts";

const text = (value: string) => new TextEncoder().encode(value);
const asString = (value: Uint8Array) => new TextDecoder().decode(value);

/** In-memory stand-in for the file secret store. */
const makeInner = Effect.sync(() => {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    service: ServerSecretStore.of({
      get: (name: string) =>
        Effect.succeed(
          files.get(name) === undefined ? Option.none() : Option.some(files.get(name)),
        ),
      set: (name: string, value: Uint8Array) =>
        Effect.sync(() => {
          files.set(name, Uint8Array.from(value));
        }),
      remove: (name: string) =>
        Effect.sync(() => {
          files.delete(name);
        }),
      create: (name: string, value: Uint8Array) =>
        Effect.sync(() => {
          files.set(name, Uint8Array.from(value));
        }),
      getOrCreateRandom: () => Effect.die("unused in these tests"),
    } as never),
  };
});

const unavailableKeychain = Layer.succeed(
  OsKeychain,
  OsKeychain.of({
    get: () => Effect.fail(new OsKeychainUnavailable({})),
    set: () => Effect.fail(new OsKeychainUnavailable({})),
    remove: () => Effect.fail(new OsKeychainUnavailable({})),
  }),
);

const makeHarness = (keychainLayer: Layer.Layer<OsKeychain>) =>
  Effect.gen(function* () {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "token-store-"));
    const inner = yield* makeInner;
    const layer = overlayLayer.pipe(
      Layer.provide(Layer.succeed(ServerSecretStore, inner.service)),
      Layer.provide(keychainLayer),
      Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { stateDir } as never)),
    );
    const context = yield* Layer.build(layer);
    return {
      inner,
      store: Context.get(context, ServerSecretStore),
      tokenStore: Context.get(context, TelegramTokenStore),
      stateDir,
      account: keychainAccount(stateDir),
    };
  });

describe("TelegramTokenStore overlay", () => {
  it.effect("an available keychain holds the token and the file copy is removed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness(keychainLayerTest);
        // Seed a file copy; set must move the value into the keychain.
        yield* harness.inner.service.set(TELEGRAM_TOKEN_SECRET_NAME, text("old-file-copy"));
        yield* harness.store.set(TELEGRAM_TOKEN_SECRET_NAME, text("bot-token"));
        assert.isFalse(harness.inner.files.has(TELEGRAM_TOKEN_SECRET_NAME));
        const read = yield* harness.store.get(TELEGRAM_TOKEN_SECRET_NAME);
        assert.isTrue(Option.isSome(read));
        assert.equal(asString(Option.getOrThrow(read)), "bot-token");
        assert.equal(yield* harness.tokenStore.storage, "keychain");
      }),
    ),
  );

  it.effect("an unavailable keychain falls back to the file store", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness(unavailableKeychain);
        yield* harness.store.set(TELEGRAM_TOKEN_SECRET_NAME, text("bot-token"));
        assert.isTrue(harness.inner.files.has(TELEGRAM_TOKEN_SECRET_NAME));
        const read = yield* harness.store.get(TELEGRAM_TOKEN_SECRET_NAME);
        assert.isTrue(Option.isSome(read));
        assert.equal(asString(Option.getOrThrow(read)), "bot-token");
        assert.equal(yield* harness.tokenStore.storage, "file");
      }),
    ),
  );

  it.effect("an existing file token migrates into the keychain on read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness(keychainLayerTest);
        yield* harness.inner.service.set(TELEGRAM_TOKEN_SECRET_NAME, text("legacy-token"));
        const read = yield* harness.store.get(TELEGRAM_TOKEN_SECRET_NAME);
        assert.isTrue(Option.isSome(read));
        assert.equal(asString(Option.getOrThrow(read)), "legacy-token");
        // Migrated: the file is gone and the keychain now reports storage.
        assert.isFalse(harness.inner.files.has(TELEGRAM_TOKEN_SECRET_NAME));
        assert.equal(yield* harness.tokenStore.storage, "keychain");
      }),
    ),
  );

  it.effect("secrets with other names bypass the keychain entirely", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness(keychainLayerTest);
        yield* harness.store.set("some-other-secret", text("value"));
        assert.isTrue(harness.inner.files.has("some-other-secret"));
        assert.equal(yield* harness.tokenStore.storage, "none");
      }),
    ),
  );

  it.effect("remove clears both backends", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness(unavailableKeychain);
        yield* harness.store.set(TELEGRAM_TOKEN_SECRET_NAME, text("bot-token"));
        yield* harness.store.remove(TELEGRAM_TOKEN_SECRET_NAME);
        assert.isFalse(harness.inner.files.has(TELEGRAM_TOKEN_SECRET_NAME));
        assert.equal(yield* harness.tokenStore.storage, "none");
      }),
    ),
  );
});
