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
import { releaseOnNewerSettings } from "../settingsSaveQueue.ts";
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
  readonly patch: ServerSettingsPatch;
  /** The saved favorites the user changed. */
  readonly revision: number | null;
  /** Its save lost the connection, so it may or may not have landed. */
  waiting: boolean;
}

/** Kept in the registry because the picker can close before the reply arrives. */
export const pendingModelFavoritesAtom = Atom.family((_id: EnvironmentId | null) =>
  Atom.make<readonly PendingFavorite[]>([]).pipe(Atom.keepAlive),
);

const isRow = (providers: readonly ServerProvider[], row: Row) => (saved: Row) =>
  row.provider === saved.provider && row.model === resolveModelFavoriteSlug(providers, saved);

export function pickerFavorites(
  favorites: Favorites,
  pending: readonly PendingFavorite[],
  providers: readonly ServerProvider[] = [],
): Favorites {
  for (const { row, favorite } of pending) {
    const matches = isRow(providers, row);
    if (!favorite) favorites = favorites.filter((saved) => !matches(saved));
    else if (!favorites.some(matches)) favorites = [...favorites, row];
  }
  return favorites;
}

export const isFavoriteConnectionFailure = (result: AtomCommandResult<unknown, unknown>) =>
  result._tag === "Failure" &&
  (isLostTransportCause(result.cause) ||
    isEnvironmentRpcUnavailable(squashAtomCommandFailure(result)));

interface FavoriteSaves {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly settingsAtom: Atom.Atom<ServerSettings | null>;
  readonly connectionAtom: Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  readonly providers?: readonly ServerProvider[];
  readonly save: (
    patch: ServerSettingsPatch,
  ) => Promise<AtomCommandResult<ServerSettings, unknown> | undefined>;
}

const connectionOf = ({ registry, connectionAtom }: FavoriteSaves) =>
  AsyncResult.getOrElse(registry.get(connectionAtom), () => null);

/** Stars or unstars a row, shown at once and taken back if the save fails. */
export async function togglePickerFavorite({
  legacyFavorites = [],
  row,
  ...saves
}: FavoriteSaves & { readonly legacyFavorites?: Favorites; readonly row: Row }) {
  const { registry, environmentId, settingsAtom, providers = [] } = saves;
  const settings = registry.get(settingsAtom);
  if (!settings) return;
  const atom = pendingModelFavoritesAtom(environmentId);
  const favorites = settings.favorites ?? legacyFavorites;
  const favorite = !pickerFavorites(favorites, registry.get(atom), providers).some(
    isRow(providers, row),
  );
  const choice: PendingFavorite = {
    row,
    favorite,
    patch: favoriteModelPatch(settings, providers, favorites, row.provider, row.model, favorite),
    revision: settings.favoritesRevision,
    waiting: false,
  };
  registry.update(atom, (pending) => [...pending, choice]);
  await saveFavorites(saves, [choice], choice.patch);
}

async function saveFavorites(
  saves: FavoriteSaves,
  choices: readonly PendingFavorite[],
  patch: ServerSettingsPatch,
) {
  const { registry, environmentId, settingsAtom, providers = [], save } = saves;
  const release = () =>
    registry.update(pendingModelFavoritesAtom(environmentId), (pending) =>
      pending.filter((item) => !choices.includes(item)),
    );
  const before = registry.get(settingsAtom);
  const sentOn = connectionOf(saves);
  const resends = choices[0]?.revision != null;
  const wait = () => {
    for (const choice of choices) choice.waiting = true;
    resendOnReconnect(saves, choices, sentOn, release);
  };
  // A save tried before the first connection fails as not permitted, not as disconnected.
  if (resends && sentOn !== null && sentOn.phase !== "connected") return wait();
  const result = await save(patch);
  if (result?._tag === "Success") {
    const saved = result.value.favorites ?? [];
    const wanted = pickerFavorites(saved, choices, providers);
    const landed = choices.every(({ row }) => {
      const matches = isRow(providers, row);
      return saved.some(matches) === wanted.some(matches);
    });
    return landed ? releaseOnNewerSettings(registry, settingsAtom, before, release) : release();
  }
  if (resends && result && isFavoriteConnectionFailure(result)) wait();
  else release();
}

/**
 * A lost save may have landed and been undone by another client since, so the next connection sends
 * it only for the favorites the user changed: the server skips it once any of them has changed.
 */
function resendOnReconnect(
  saves: FavoriteSaves,
  choices: readonly PendingFavorite[],
  sentOn: SupervisorConnectionState | null,
  release: () => void,
) {
  const { registry, environmentId, settingsAtom, connectionAtom } = saves;
  let disconnected = sentOn?.phase !== "connected";
  const check = () => {
    // An earlier choice's reconnect has sent these along.
    if (!choices.some((choice) => choice.waiting)) return stop();
    const state = connectionOf(saves);
    const settings = registry.get(settingsAtom);
    const superseded =
      settings !== null && choices.some(({ revision }) => revision !== settings.favoritesRevision);
    if (superseded || state?.phase === "blocked") {
      stop();
      for (const choice of choices) choice.waiting = false;
      return release();
    }
    if (state?.phase !== "connected") {
      disconnected = true;
      return;
    }
    if (!disconnected && state.generation === sentOn?.generation) return;
    stop();
    // One save for all of them: the first would change the revision the others name.
    const waiting = registry
      .get(pendingModelFavoritesAtom(environmentId))
      .filter((item) => item.waiting && item.revision === choices[0]?.revision);
    for (const item of waiting) item.waiting = false;
    void saveFavorites(saves, waiting, {
      ...waiting[0]?.patch,
      setModelFavorites: waiting.flatMap(({ patch }) => patch.setModelFavorites ?? []),
      ifFavoritesRevision: choices[0]!.revision!,
    });
  };
  const stops = [
    registry.subscribe(connectionAtom, check),
    registry.subscribe(settingsAtom, check),
  ];
  function stop() {
    for (const unsubscribe of stops) unsubscribe();
  }
  check();
}
