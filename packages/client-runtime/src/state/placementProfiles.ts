import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isPlacementProfileEntry,
  placementProfileCycle,
  type PlacementProfiles,
} from "@t3tools/contracts/placement";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { getProviderOptionCurrentLabel, getProviderOptionDescriptors } from "@t3tools/shared/model";
import { sameEntry } from "@t3tools/shared/placement";

import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";

type Entries = PlacementProfiles[string]["entries"];
export type PlacementProfileListEntry = Entries[number];

const MAX_PROFILE_ID_LENGTH = 40;

/**
 * The profiles of every selected environment as one list, so saving it to all of them drops none.
 * Of two with the same id, the first environment's counts.
 */
export function unifiedPlacementProfiles(
  settings: ReadonlyArray<Pick<ServerSettings, "placementProfiles">>,
): PlacementProfiles {
  let unified: PlacementProfiles = {};
  for (const { placementProfiles } of settings) {
    for (const [id, profile] of Object.entries(placementProfiles)) {
      if (Object.hasOwn(unified, id)) continue;
      const next = { ...unified, [id]: profile };
      // Profiles of two environments can list each other, which no server would save.
      unified =
        placementProfileCycle(next) === null
          ? next
          : {
              ...unified,
              [id]: {
                ...profile,
                entries: profile.entries.filter((entry) => !isPlacementProfileEntry(entry)),
              },
            };
    }
  }
  return unified;
}

/** The name of a listed account's model or profile, and the provider and options behind it. */
export function describePlacementEntry(
  entry: PlacementProfileListEntry,
  profiles: PlacementProfiles,
  providers: ReadonlyArray<ServerProvider>,
): { readonly title: string; readonly detail: string | null } {
  if (isPlacementProfileEntry(entry)) {
    return { title: profiles[entry.profile]?.label ?? entry.profile, detail: null };
  }
  const { selection } = entry;
  const ofInstance = providers.filter(({ instanceId }) => instanceId === selection.instanceId);
  const model = ofInstance
    .flatMap(({ models }) => models)
    .find(({ slug, aliases }) => slug === selection.model || aliases?.includes(selection.model));
  const options = getProviderOptionDescriptors({
    caps: model?.capabilities ?? {},
    selections: selection.options,
  })
    .filter(
      ({ id, type }) => type === "select" && selection.options?.some((option) => option.id === id),
    )
    .flatMap((descriptor) => getProviderOptionCurrentLabel(descriptor, selection) ?? []);
  const provider = ofInstance[0];
  return {
    title: model?.name ?? selection.model,
    detail: [
      provider === undefined ? selection.instanceId : resolveProviderInstanceDisplayName(provider),
      ...options,
    ].join(" · "),
  };
}

/** A profile id from its label: lowercase letters, digits and dashes, unique among `taken`. */
export function placementProfileIdFor(label: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    label
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_PROFILE_ID_LENGTH)
      .replace(/-+$/, "") || "profile";
  if (!used.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const tail = `-${suffix}`;
    const candidate = `${base.slice(0, MAX_PROFILE_ID_LENGTH - tail.length)}${tail}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Adds an empty profile named "<base> <n>" with the first number no profile uses yet. */
export function addPlacementProfile(profiles: PlacementProfiles, base: string) {
  const labels = new Set(Object.values(profiles).map((profile) => profile.label));
  let number = Object.keys(profiles).length + 1;
  while (labels.has(`${base} ${number}`)) number += 1;
  const label = `${base} ${number}`;
  const id = placementProfileIdFor(label, Object.keys(profiles));
  return { id, profiles: { ...profiles, [id]: { label, entries: [] } } };
}

/** Removes a profile and every listing of it in other profiles. */
export function removePlacementProfile(profiles: PlacementProfiles, id: string) {
  const { [id]: _removed, ...rest } = profiles;
  return Object.fromEntries(
    Object.entries(rest).map(([otherId, profile]) => [
      otherId,
      profile.entries.some((entry) => isPlacementProfileEntry(entry) && entry.profile === id)
        ? {
            ...profile,
            entries: profile.entries.filter(
              (entry) => !(isPlacementProfileEntry(entry) && entry.profile === id),
            ),
          }
        : profile,
    ]),
  );
}

function updateEntries(
  profiles: PlacementProfiles,
  id: string,
  update: (entries: Entries) => Entries,
): PlacementProfiles {
  const profile = profiles[id];
  if (profile === undefined) return profiles;
  return { ...profiles, [id]: { ...profile, entries: update(profile.entries) } };
}

export function renamePlacementProfile(profiles: PlacementProfiles, id: string, label: string) {
  const profile = profiles[id];
  const trimmed = label.trim();
  if (profile === undefined || trimmed.length === 0) return profiles;
  return { ...profiles, [id]: { ...profile, label: trimmed } };
}

const listsAccount = (entries: Entries, selection: ModelSelection, except?: number) =>
  entries.some(
    (entry, at) =>
      at !== except && !isPlacementProfileEntry(entry) && sameEntry(entry.selection, selection),
  );

/** Appends an account; one the profile already lists stays where it is. */
export function addPlacementEntry(
  profiles: PlacementProfiles,
  id: string,
  selection: ModelSelection,
) {
  return updateEntries(profiles, id, (entries) =>
    listsAccount(entries, selection) ? entries : [...entries, { selection, enabled: true }],
  );
}

/** The profiles `id` can list: not itself, not one it lists already, none that would loop. */
export function listablePlacementProfiles(profiles: PlacementProfiles, id: string) {
  const listed = new Set(
    (profiles[id]?.entries ?? []).flatMap((entry) =>
      isPlacementProfileEntry(entry) ? [entry.profile] : [],
    ),
  );
  return Object.keys(profiles).filter(
    (candidate) =>
      candidate !== id &&
      !listed.has(candidate) &&
      placementProfileCycle(addPlacementProfileEntry(profiles, id, candidate)) === null,
  );
}

/** Appends another profile, whose accounts are then tried at that place in the list. */
export function addPlacementProfileEntry(profiles: PlacementProfiles, id: string, profile: string) {
  return updateEntries(profiles, id, (entries) =>
    entries.some((entry) => isPlacementProfileEntry(entry) && entry.profile === profile)
      ? entries
      : [...entries, { profile, enabled: true }],
  );
}

export function replacePlacementEntrySelection(
  profiles: PlacementProfiles,
  id: string,
  index: number,
  selection: ModelSelection,
) {
  return updateEntries(profiles, id, (entries) =>
    listsAccount(entries, selection, index)
      ? entries
      : entries.map((entry, at) =>
          at === index && !isPlacementProfileEntry(entry) ? { ...entry, selection } : entry,
        ),
  );
}

/** Puts `selection` where `previous` is listed, or last when it is not. */
export function putPlacementEntry(
  profiles: PlacementProfiles,
  id: string,
  previous: ModelSelection | null,
  selection: ModelSelection,
) {
  const index =
    previous === null
      ? -1
      : (profiles[id]?.entries ?? []).findIndex(
          (entry) => !isPlacementProfileEntry(entry) && sameEntry(entry.selection, previous),
        );
  return index === -1
    ? addPlacementEntry(profiles, id, selection)
    : replacePlacementEntrySelection(profiles, id, index, selection);
}

export function setPlacementEntryEnabled(
  profiles: PlacementProfiles,
  id: string,
  index: number,
  enabled: boolean,
) {
  return updateEntries(profiles, id, (entries) =>
    entries.map((entry, at) => (at === index ? { ...entry, enabled } : entry)),
  );
}

export function movePlacementEntry(
  profiles: PlacementProfiles,
  id: string,
  index: number,
  delta: -1 | 1,
) {
  return updateEntries(profiles, id, (entries) => {
    const to = index + delta;
    if (to < 0 || to >= entries.length) return entries;
    const next = [...entries];
    const [moved] = next.splice(index, 1);
    next.splice(to, 0, moved!);
    return next;
  });
}

export function removePlacementEntry(profiles: PlacementProfiles, id: string, index: number) {
  return updateEntries(profiles, id, (entries) => entries.filter((_, at) => at !== index));
}
