import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ModelPreferences,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { SupervisorConnectionState } from "../connection/model.ts";
import { favoriteModelPatch } from "../providerModels.ts";
import { isLostTransportCause } from "../rpc/client.ts";
import { holdSavedChoice } from "../settingsSaveQueue.ts";
import {
  type AtomCommandResult,
  isEnvironmentRpcUnavailable,
  squashAtomCommandFailure,
} from "./runtime.ts";

type Favorites = ModelPreferences["favorites"];
type Row = Favorites[number];
interface PendingFavorite {
  readonly row: Row;
  readonly favorite: boolean;
  readonly echoes: { generation?: number; writes: { favorite: boolean }[] };
  readonly sync: () => Promise<void>;
  readonly dispose: () => void;
}

export const pendingModelFavoritesAtom = Atom.family((_id: EnvironmentId | null) =>
  Atom.make<readonly PendingFavorite[]>([]),
);

function matches(providers: readonly ServerProvider[], row: Row, saved: Row) {
  return (
    row.provider === saved.provider && row.model === resolveModelFavoriteSlug(providers, saved)
  );
}

export function pickerFavorites(
  favorites: Favorites,
  pending: readonly PendingFavorite[],
  providers: readonly ServerProvider[] = [],
): Favorites {
  for (const { row, favorite } of pending) {
    const isRow = (saved: Row) => matches(providers, row, saved);
    if (!favorite) favorites = favorites.filter((saved) => !isRow(saved));
    else if (!favorites.some(isRow)) favorites = [...favorites, row];
  }
  return favorites;
}

export function isFavoriteConnectionFailure(result: AtomCommandResult<unknown, unknown>) {
  return (
    result._tag === "Failure" &&
    (isLostTransportCause(result.cause) ||
      isEnvironmentRpcUnavailable(squashAtomCommandFailure(result)))
  );
}

/** The picker can close before either the write or its config echo arrives. Keep the
 * last choice per row in the environment registry until the server takes over. */
export async function togglePickerFavorite({
  registry,
  environmentId,
  settingsAtom,
  connectionAtom,
  providers = [],
  legacyFavorites = [],
  row,
  save,
}: {
  registry: AtomRegistry.AtomRegistry;
  environmentId: EnvironmentId;
  settingsAtom: Atom.Atom<ServerSettings | null>;
  connectionAtom: Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  providers?: readonly ServerProvider[];
  legacyFavorites?: Favorites;
  row: Row;
  save: (
    patch: ServerSettingsPatch,
  ) => Promise<AtomCommandResult<ServerSettings, unknown> | undefined>;
}) {
  const settings = registry.get(settingsAtom);
  if (!settings) return;
  const atom = pendingModelFavoritesAtom(environmentId);
  const pending = registry.get(atom);
  const previous = pending.find(
    (item) => item.row.provider === row.provider && item.row.model === row.model,
  );
  const favorites = settings.favorites ?? legacyFavorites;
  const hasRow = (list: Favorites) => list.some((saved) => matches(providers, row, saved));
  const favorite = !(previous?.favorite ?? hasRow(favorites));
  const release = registry.mount(atom);
  const echoes = previous?.echoes ?? { writes: [] };
  const choice: PendingFavorite = {
    echoes,
    sync: () => sync(),
    row,
    favorite,
    dispose: () => {
      stopHold?.();
      stopConnection();
      stopSettings();
      release();
    },
  };
  previous?.dispose();
  registry.set(atom, [...pending.filter((item) => item !== previous), choice]);

  const finish = () => {
    choice.dispose();
    registry.set(
      atom,
      registry.get(atom).filter((item) => item !== choice),
    );
  };

  let stopHold: (() => void) | undefined;
  let attemptedGeneration: number | undefined;
  let confirmed = false;
  let sending = false;
  const sync = async (): Promise<void> => {
    const state = AsyncResult.getOrElse(registry.get(connectionAtom), () => null);
    if (state?.phase === "blocked") return finish();
    if (state?.phase !== "connected") return;
    const current = registry.get(settingsAtom);
    if (echoes.generation !== state.generation) {
      // The new session will never deliver the old session's config updates.
      if (confirmed) return finish();
      echoes.generation = state.generation;
      echoes.writes = [];
    }
    // Consume this row's changes in send order, even while a reply is in flight.
    // In a star/unstar/star sequence the first star cannot confirm the last one.
    if (current?.favorites && echoes.writes.length) {
      const starred = hasRow(current.favorites);
      while (echoes.writes[0]?.favorite === starred) echoes.writes.shift();
    }
    if (sending) return;
    if (confirmed) {
      if (echoes.writes.length === 0) finish();
      return;
    }

    // A dropped request may already have landed. Send the desired state once
    // per connection, never toggle the new snapshot.
    if (!current || attemptedGeneration === state.generation) return;
    attemptedGeneration = state.generation;
    sending = true;
    const request = { favorite };
    echoes.writes.push(request);
    const result = await save(
      favoriteModelPatch(
        current,
        providers,
        current.favorites ?? legacyFavorites,
        row.provider,
        row.model,
        favorite,
      ),
    );
    sending = false;
    confirmed =
      result?._tag === "Success" &&
      result.value.favorites !== null &&
      hasRow(result.value.favorites) === favorite;
    if (!confirmed) {
      // A rejected write has no echo, even if another tap has replaced this one.
      echoes.writes = echoes.writes.filter((write) => write !== request);
    }
    const active = registry.get(atom).find((item) => item.echoes === echoes);
    if (active !== choice) return active?.sync();
    if (!confirmed && (!result || !isFavoriteConnectionFailure(result))) return finish();
    if (confirmed && state.generation !== echoes.generation) return finish();
    if (confirmed) stopHold = holdSavedChoice(registry, finish);
    // Config or connection changes may have arrived while awaiting the reply.
    return sync();
  };

  const stopConnection = registry.subscribe(connectionAtom, sync);
  const stopSettings = registry.subscribe(settingsAtom, sync);
  await sync();
}
