import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import type { KnownServerConfig } from "./persistence.ts";
import { carryServerConfigDigest, serverConfigDigest } from "./serverConfigDigest.ts";

/**
 * App start and every connect load the same stored config, so its last decode is reused while the
 * stored text is unchanged. Storage stays authoritative: callers pass the text they just read.
 * Every machine keeps one: launch reads them all before any connects, so a cap below the number of
 * saved machines reuses none.
 */
export function makeServerConfigReuse() {
  const retained = new Map<
    EnvironmentId,
    { readonly raw: string; readonly config: Option.Option<ServerConfig> }
  >();
  return {
    load: Effect.fnUntraced(function* <E, R>(
      environmentId: EnvironmentId,
      raw: string,
      decode: (raw: string) => Effect.Effect<Option.Option<ServerConfig>, E, R>,
    ) {
      const previous = retained.get(environmentId);
      const config = previous?.raw === raw ? previous.config : yield* decode(raw);
      if (Option.isSome(config)) retained.set(environmentId, { raw, config });
      else retained.delete(environmentId);
      return config;
    }),
    forget: (environmentId: EnvironmentId) => {
      retained.delete(environmentId);
    },
  };
}

/**
 * For storage that only this app writes, where `revision` goes up by one when a write or clear of
 * an environment's config is asked for and again when it ends. Readers that ask together share one
 * read, and each reconnect gets that config again without a read until the revision changes.
 * `clears` goes up when a clear of the environment is asked for.
 */
export function makeSharedServerConfigs<E>(
  revision: (environmentId: EnvironmentId) => number,
  clears: (environmentId: EnvironmentId) => number,
) {
  type Found = Option.Option<ServerConfig>;
  const shared = new Map<
    EnvironmentId,
    { readonly revision: number; readonly config: Effect.Effect<Found, E>; value?: ServerConfig }
  >();
  /** What hosts sent, which storage gets seconds later. */
  const live = new Map<EnvironmentId, { readonly clears: number; readonly config: ServerConfig }>();
  return {
    /** See `EnvironmentCacheStore.keepServerConfigs`. */
    keep: (environmentId: EnvironmentId) => {
      const before = clears(environmentId);
      return (config: ServerConfig) => {
        if (clears(environmentId) === before) live.set(environmentId, { clears: before, config });
      };
    },
    /** The last config a host sent since the environment was last cleared. */
    known: (environmentId: EnvironmentId): KnownServerConfig | undefined => {
      const held = live.get(environmentId);
      if (held === undefined || held.clears !== clears(environmentId)) return undefined;
      const saved = shared.get(environmentId)?.value;
      if (saved !== undefined) carryServerConfigDigest(saved, held.config);
      return {
        digest: serverConfigDigest(held.config),
        // The host can answer after a sign-out, which must win then too.
        load: Effect.sync(() =>
          live.has(environmentId) && held.clears === clears(environmentId)
            ? Option.some(held.config)
            : Option.none(),
        ),
      };
    },
    load: Effect.fn("SharedServerConfigs.load")(function* <R>(
      environmentId: EnvironmentId,
      read: Effect.Effect<Found, E, R>,
    ) {
      const held = shared.get(environmentId);
      if (held?.revision === revision(environmentId)) return yield* held.config;
      const context = yield* Effect.context<R>();
      const result = Deferred.makeUnsafe<Found, E>();
      const entry: NonNullable<typeof held> = {
        revision: revision(environmentId),
        config: Deferred.await(result),
      };
      shared.set(environmentId, entry);
      // Detached, so a reader that stops waiting does not end the read for the others.
      Effect.runForkWith(context)(
        read.pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit) && Option.isSome(exit.value)) entry.value = exit.value.value;
            else if (shared.get(environmentId) === entry) shared.delete(environmentId);
            return Deferred.done(result, exit);
          }),
        ),
      );
      return yield* entry.config;
    }),
    /**
     * Keeps the written config, so the next reconnect does not read it back. `write` returns false
     * when it wrote nothing, as for an environment that was cleared meanwhile.
     */
    save: Effect.fn("SharedServerConfigs.save")(function* <E2, R>(
      environmentId: EnvironmentId,
      config: ServerConfig,
      write: Effect.Effect<boolean, E2, R>,
    ) {
      const before = revision(environmentId);
      const written = yield* write;
      // Otherwise a clear or another write came too, and storage can hold something else.
      if (written && revision(environmentId) === before + 2) {
        shared.set(environmentId, {
          revision: before + 2,
          config: Effect.succeedSome(config),
          value: config,
        });
      }
    }),
    /** The last config read or written, for comparison only: storage can hold a newer one. */
    last: (environmentId: EnvironmentId) => shared.get(environmentId)?.value,
    /** For an environment that is signed out or removed. */
    forget: (environmentId: EnvironmentId) => {
      shared.delete(environmentId);
      live.delete(environmentId);
    },
  };
}
