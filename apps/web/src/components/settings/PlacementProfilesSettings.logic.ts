import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isPlacementProfileEntry,
  placementProfileCycle,
  type PlacementProfiles,
} from "@t3tools/contracts/placement";
import { sameEntry } from "@t3tools/shared/placement";

type Entries = PlacementProfiles[string]["entries"];

const MAX_PROFILE_ID_LENGTH = 40;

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
