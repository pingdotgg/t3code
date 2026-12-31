import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ModelPreferences,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  modelFavoriteChanges,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { SupervisorConnectionState } from "../connection/model.ts";
import {
  applyModelWrites,
  type ModelPreferenceWrite,
  outstandingModelWrites,
  settleModelWrite,
} from "../providerModels.ts";
import {
  type AtomCommand,
  type AtomCommandResult,
  isEnvironmentRpcUnavailable,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

type ModelFavorite = ModelPreferences["favorites"][number];

/**
 * There was no connection to send on. A connection lost after sending does not count: the
 * environment may have saved the choice, and another device may have changed it since.
 */
const neverSent = (result: AtomCommandResult<unknown, unknown>) => {
  if (result._tag !== "Failure") return false;
  const error = squashAtomCommandFailure(result);
  return isEnvironmentRpcUnavailable(error) && error.outcomeUnknown !== true;
};

/** Not saved for lack of permission, which is also the answer when the grants cannot be read. */
const isRefused = (result: AtomCommandResult<unknown, unknown>) =>
  result._tag === "Failure" && isAuthorizationError(squashAtomCommandFailure(result));

const starsModel =
  ({ provider, model }: ModelFavorite) =>
  ({ patch }: ModelPreferenceWrite) => {
    const change = patch.setModelFavorites?.[0];
    return change?.provider === provider && change.model === model;
  };

/** The model picker's stars: a choice shows at once, and one made while disconnected is sent later. */
export function createModelFavorites<E>(options: {
  readonly updateSettings: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch: ServerSettingsPatch };
    },
    ServerSettings,
    E
  >;
  readonly settingsValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
}) {
  const writesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<ModelPreferenceWrite>>([]).pipe(
      Atom.keepAlive,
      Atom.withLabel(`model-favorite-writes:${environmentId}`),
    ),
  );
  /** The environment's settings with the choices it has not shown yet. */
  const settingsAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get) => {
      if (environmentId === null) return null;
      const settings = get(options.settingsValueAtom(environmentId));
      return settings && applyModelWrites(settings, get(writesAtom(environmentId)));
    }).pipe(Atom.withLabel(`model-favorite-settings:${environmentId}`)),
  );

  const isConnected = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    AsyncResult.getOrElse(registry.get(options.connectionStateAtom(environmentId)), () => null)
      ?.phase === "connected";
  // The state can still say connected once the connection is gone, so each one is tried once.
  const triedGenerations = new Map<EnvironmentId, number>();
  const reconnects = new Map<EnvironmentId, Promise<void>>();
  /** Resolves on the environment's next connection. Every waiting choice shares one subscription. */
  const nextConnection = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    const waiting = reconnects.get(environmentId);
    if (waiting !== undefined) return waiting;
    const reconnect = AtomRegistry.toStream(
      registry,
      options.connectionStateAtom(environmentId),
    ).pipe(
      Stream.map((state) => AsyncResult.getOrElse(state, () => null)),
      Stream.filter(
        (state) =>
          state?.phase === "connected" && state.generation !== triedGenerations.get(environmentId),
      ),
      Stream.take(1),
      Stream.runForEach((state) =>
        Effect.sync(() => {
          if (state !== null) triedGenerations.set(environmentId, state.generation);
        }),
      ),
      Effect.runPromise,
      // The stream can end before the promise is stored below; this runs after that.
      (done) => done.then(() => void reconnects.delete(environmentId)),
    );
    reconnects.set(environmentId, reconnect);
    return reconnect;
  };

  /**
   * Stars or unstars `row`. Resolves with the environment's answer, or null when nothing was
   * sent or a newer choice for the same model replaced this one while it waited.
   */
  const toggle = async (
    registry: AtomRegistry.AtomRegistry,
    input: {
      readonly environmentId: EnvironmentId;
      readonly row: ModelFavorite;
      /** The catalog that resolves favorites saved under an alias. */
      readonly providers: ReadonlyArray<ServerProvider>;
      /** Favorites an older version of the app kept on the device. */
      readonly legacyFavorites?: ModelPreferences["favorites"];
    },
  ): Promise<AtomCommandResult<ServerSettings, E> | null> => {
    const { environmentId, providers, row } = input;
    const settings = registry.get(options.settingsValueAtom(environmentId));
    if (settings === null) return null;
    const writes = writesAtom(environmentId);
    const legacy = input.legacyFavorites === undefined ? {} : { favorites: input.legacyFavorites };
    const { favorites } = resolveModelPreferences(
      applyModelWrites(settings, registry.get(writes)),
      legacy,
    );
    const favorited = favorites.some(
      (favorite) =>
        favorite.provider === row.provider &&
        resolveModelFavoriteSlug(providers, favorite) === row.model,
    );
    // The desired state, so two clients adding a favorite do not cancel each other.
    const patch: ServerSettingsPatch = {
      setModelFavorites: modelFavoriteChanges(providers, favorites, row, !favorited),
      // The first write claims the list. Choices still being saved are left out: they can fail.
      ...(settings.favorites === null
        ? {
            migrateModelPreferences: {
              favorites: resolveModelPreferences(settings, legacy).favorites,
            },
          }
        : {}),
    };
    const replaced = starsModel(row);
    registry.update(writes, (current) => [
      ...outstandingModelWrites(current, settings).filter((write) => !replaced(write)),
      { patch, saved: null },
    ]);
    let recheckedGrants = false;
    for (;;) {
      const result = await runAtomCommand(registry, options.updateSettings, {
        environmentId,
        input: { patch },
      });
      if (!neverSent(result) && (recheckedGrants || !isRefused(result))) {
        const latest = registry.get(options.settingsValueAtom(environmentId)) ?? settings;
        registry.update(writes, (current) =>
          settleModelWrite(current, patch, result._tag === "Success" ? latest : null),
        );
        return result;
      }
      if (isRefused(result)) recheckedGrants = true;
      // The connection can return while the grants are looked up; then there is none to wait for.
      if (!isRefused(result) || !isConnected(registry, environmentId)) {
        await nextConnection(registry, environmentId);
      }
      if (!registry.get(writes).some((write) => write.patch === patch)) return null;
    }
  };

  return { settingsAtom, toggle };
}
