// @effect-diagnostics nodeBuiltinImport:off - pure sync path-key hash; no Effect service needed.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { OsKeychain } from "../auth/OsKeychain.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";

/**
 * The Telegram bot token prefers the OS keychain over the file secret store.
 * The account keys on the state directory so dev and prod servers on one
 * machine never share an entry.
 */
export const TELEGRAM_TOKEN_SECRET_NAME = "telegram-bot-token";

export const keychainAccount = (stateDir: string): string =>
  `${NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12)}/${TELEGRAM_TOKEN_SECRET_NAME}`;

export class TelegramTokenStore extends Context.Service<
  TelegramTokenStore,
  {
    /** Where the token currently lives; the overlay keeps both backends coherent. */
    readonly storage: Effect.Effect<"keychain" | "file" | "none">;
  }
>()("simplycode/notifications/TelegramTokenStore") {}

const makeOverlay = Effect.gen(function* () {
  const inner = yield* ServerSecretStore;
  const keychain = yield* OsKeychain;
  const config = yield* ServerConfig.ServerConfig;
  const account = keychainAccount(config.stateDir);

  const keychainGet = () => keychain.get(account).pipe(Effect.orElseSucceed(() => Option.none()));

  const get = (name: string) => {
    if (name !== TELEGRAM_TOKEN_SECRET_NAME) return inner.get(name);
    return Effect.gen(function* () {
      const fromKeychain = yield* keychainGet();
      if (Option.isSome(fromKeychain)) return fromKeychain;
      const fromFile = yield* inner.get(name);
      if (Option.isNone(fromFile)) return fromFile;
      // Migrate into the keychain when it can hold the token; failure leaves the file as is.
      yield* keychain
        .set(account, fromFile.value)
        .pipe(Effect.andThen(inner.remove(name)), Effect.ignore);
      return fromFile;
    });
  };

  const set = (name: string, value: Uint8Array) => {
    if (name !== TELEGRAM_TOKEN_SECRET_NAME) return inner.set(name, value);
    return keychain.set(account, value).pipe(
      Effect.andThen(inner.remove(name).pipe(Effect.ignore)),
      Effect.catch(() =>
        inner
          .set(name, value)
          .pipe(
            Effect.andThen(
              Effect.logWarning(
                "telegram bot token stored in a file: no system keychain is available",
              ),
            ),
          ),
      ),
    );
  };

  const remove = (name: string) => {
    if (name !== TELEGRAM_TOKEN_SECRET_NAME) return inner.remove(name);
    return Effect.all([inner.remove(name), keychain.remove(account).pipe(Effect.ignore)]);
  };

  const decorated = ServerSecretStore.of({
    ...inner,
    get,
    set,
    remove,
    // create/getOrCreateRandom are never used for the bot token; pass them through.
    create: inner.create,
    getOrCreateRandom: inner.getOrCreateRandom,
  });

  const storage = Effect.gen(function* () {
    if (Option.isSome(yield* keychainGet())) return "keychain" as const;
    if (
      Option.isSome(
        yield* inner
          .get(TELEGRAM_TOKEN_SECRET_NAME)
          .pipe(Effect.orElseSucceed(() => Option.none())),
      )
    )
      return "file" as const;
    return "none" as const;
  });

  return Context.make(ServerSecretStore, decorated).pipe(
    Context.add(TelegramTokenStore, TelegramTokenStore.of({ storage })),
  );
});

/**
 * Decorates the file secret store with the OS keychain for the bot token only.
 * Requires the undecorated ServerSecretStore, OsKeychain, and ServerConfig in
 * its construction environment; provides the decorated ServerSecretStore plus
 * TelegramTokenStore downstream.
 */
export const layer = Layer.effectContext(makeOverlay);
