import {
  type ModelSelection,
  OrchestratorMcpTaskRole,
  type PlacementPolicy,
  type PlacementProfiles,
} from "@t3tools/contracts";
import { sameEntry } from "@t3tools/shared/placement";

/** The `delegate_task` roles a profile can be the default for. */
export const PLACEMENT_ROLES = OrchestratorMcpTaskRole.literals;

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

export function addPlacementProfile(profiles: PlacementProfiles, label: string) {
  const trimmed = label.trim();
  const id = placementProfileIdFor(trimmed, Object.keys(profiles));
  return { id, profiles: { ...profiles, [id]: { label: trimmed || id, entries: [] } } };
}

/** Removes a profile and every role default that named it. */
export function removePlacementProfile(
  profiles: PlacementProfiles,
  policy: PlacementPolicy,
  id: string,
) {
  const { [id]: _removed, ...rest } = profiles;
  const roleProfiles = Object.fromEntries(
    Object.entries(policy.roleProfiles).filter(([, profileId]) => profileId !== id),
  );
  return { placementProfiles: rest, placementPolicy: { ...policy, roleProfiles } };
}

function updateEntries(
  profiles: PlacementProfiles,
  id: string,
  update: (entries: PlacementProfiles[string]["entries"]) => PlacementProfiles[string]["entries"],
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

/** Appends an account; one the profile already lists stays where it is. */
export function addPlacementEntry(
  profiles: PlacementProfiles,
  id: string,
  selection: ModelSelection,
) {
  return updateEntries(profiles, id, (entries) =>
    entries.some((entry) => sameEntry(entry.selection, selection))
      ? entries
      : [...entries, { selection, enabled: true }],
  );
}

export function replacePlacementEntrySelection(
  profiles: PlacementProfiles,
  id: string,
  index: number,
  selection: ModelSelection,
) {
  return updateEntries(profiles, id, (entries) =>
    entries.some((entry, other) => other !== index && sameEntry(entry.selection, selection))
      ? entries
      : entries.map((entry, at) => (at === index ? { ...entry, selection } : entry)),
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

/** `null` lets the role inherit the parent thread's profile. */
export function setRoleProfile(policy: PlacementPolicy, role: string, profileId: string | null) {
  const { [role]: _previous, ...rest } = policy.roleProfiles;
  return {
    ...policy,
    roleProfiles: profileId === null ? rest : { ...rest, [role]: profileId },
  };
}
