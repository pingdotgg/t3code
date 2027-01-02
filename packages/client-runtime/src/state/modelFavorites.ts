import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ModelPreferences,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { favoriteModelPatch } from "../providerModels.ts";
import { releaseOnNewerSettings } from "../settingsSaveQueue.ts";
import type { AtomCommandResult } from "./runtime.ts";

type Favorites = ModelPreferences["favorites"];
type Row = Favorites[number];
interface PendingFavorite {
  readonly row: Row;
  readonly favorite: boolean;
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

/** Stars or unstars a row, shown at once and taken back if the save fails. */
export async function togglePickerFavorite({
  registry,
  environmentId,
  settingsAtom,
  providers = [],
  legacyFavorites = [],
  row,
  save,
}: {
  registry: AtomRegistry.AtomRegistry;
  environmentId: EnvironmentId;
  settingsAtom: Atom.Atom<ServerSettings | null>;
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
  const favorites = settings.favorites ?? legacyFavorites;
  const favorite = !pickerFavorites(favorites, registry.get(atom), providers).some(
    isRow(providers, row),
  );
  const choice: PendingFavorite = { row, favorite };
  registry.update(atom, (pending) => [...pending, choice]);
  const release = () =>
    registry.update(atom, (pending) => pending.filter((item) => item !== choice));
  const result = await save(
    favoriteModelPatch(settings, providers, favorites, row.provider, row.model, favorite),
  );
  if (result?._tag === "Success") releaseOnNewerSettings(registry, settingsAtom, settings, release);
  else release();
}
