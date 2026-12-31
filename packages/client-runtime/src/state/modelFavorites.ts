import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ModelPreferences,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { resolveModelFavoriteSlug, resolveModelPreferences } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { SupervisorConnectionState } from "../connection/model.ts";
import {
  applyModelWrites,
  favoriteModelPatch,
  type ModelPreferenceWrite,
  outstandingModelWrites,
  settleModelWrite,
} from "../providerModels.ts";
import { isLostTransportCause } from "../rpc/client.ts";
import {
  type AtomCommand,
  type AtomCommandResult,
  isEnvironmentRpcUnavailable,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";

type ModelFavorite = ModelPreferences["favorites"][number];

const connectionLost = (result: AtomCommandResult<unknown, unknown>) =>
  result._tag === "Failure" &&
  (isLostTransportCause(result.cause) ||
    isEnvironmentRpcUnavailable(squashAtomCommandFailure(result)));

const starsModel =
  ({ provider, model }: ModelFavorite) =>
  ({ patch }: ModelPreferenceWrite) => {
    const change = patch.setModelFavorites?.[0];
    return change?.provider === provider && change.model === model;
  };

/** The model picker's stars: a choice shows at once and outlives a dropped connection. */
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

  /** Resolves with the generation of a live connection other than the one already `tried`. */
  const nextConnection = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    tried: number | null,
  ) =>
    AtomRegistry.toStream(registry, options.connectionStateAtom(environmentId)).pipe(
      Stream.map((state) => AsyncResult.getOrElse(state, () => null)),
      Stream.map((state) => (state?.phase === "connected" ? state.generation : null)),
      Stream.filter((generation) => generation !== null && generation !== tried),
      Stream.runHead,
      Effect.map((generation) => (generation._tag === "Some" ? generation.value : null)),
      Effect.runPromise,
    );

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
    const { favorites } = resolveModelPreferences(
      applyModelWrites(settings, registry.get(writes)),
      input.legacyFavorites === undefined ? {} : { favorites: input.legacyFavorites },
    );
    const favorited = favorites.some(
      (favorite) =>
        favorite.provider === row.provider &&
        resolveModelFavoriteSlug(providers, favorite) === row.model,
    );
    // The desired state, so two clients adding a favorite do not cancel each other.
    const patch = favoriteModelPatch(
      settings,
      providers,
      favorites,
      row.provider,
      row.model,
      !favorited,
    );
    const replaced = starsModel(row);
    registry.update(writes, (current) => [
      ...outstandingModelWrites(current, settings).filter((write) => !replaced(write)),
      { patch, saved: null },
    ]);
    let tried: number | null = null;
    for (;;) {
      const result = await runAtomCommand(registry, options.updateSettings, {
        environmentId,
        input: { patch },
      });
      if (!connectionLost(result)) {
        const latest = registry.get(options.settingsValueAtom(environmentId)) ?? settings;
        registry.update(writes, (current) =>
          settleModelWrite(current, patch, result._tag === "Success" ? latest : null),
        );
        return result;
      }
      tried = await nextConnection(registry, environmentId, tried);
      if (!registry.get(writes).some((write) => write.patch === patch)) return null;
    }
  };

  return { settingsAtom, toggle };
}
