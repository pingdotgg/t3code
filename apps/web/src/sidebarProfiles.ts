import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import { ProjectIconColor } from "@t3tools/contracts/project";
import {
  AppearanceContrast,
  ChatWidth,
  EffortDisplay,
  EnvironmentIdentificationMode,
  GlassOpacity,
  HtmlPreviewWidth,
  PanelAnimationDurationMs,
  type ClientSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  useLocalStorage,
  writeLocalStorageValue,
} from "./hooks/useLocalStorage";
import type { Project } from "./types";

const storageKey = "t3code:sidebar:profiles:v1";
const retiredKanbanStorageKeys = [
  "t3code:sidebar:profiles:kanban-seeded:v1",
  "t3code:fork:project-model-policy:v1",
  "t3code:fork:group-quotas:v1",
] as const;
const Appearance = Schema.Struct({
  theme: TrimmedNonEmptyString,
  mode: Schema.Literals(["system", "light", "dark"]),
  halves: Schema.Struct({
    light: Schema.optionalKey(TrimmedNonEmptyString),
    dark: Schema.optionalKey(TrimmedNonEmptyString),
  }),
});
export type SidebarProfileAppearance = typeof Appearance.Type;

// Only device-local fields from Settings > Appearance can follow a profile.
const Interface = Schema.Struct({
  appearanceContrast: Schema.optionalKey(AppearanceContrast),
  glassOpacity: Schema.optionalKey(GlassOpacity),
  sharedPanelWidth: Schema.optionalKey(Schema.Boolean),
  chatWidth: Schema.optionalKey(ChatWidth),
  htmlPreviewWidth: Schema.optionalKey(HtmlPreviewWidth),
  effortDisplay: Schema.optionalKey(EffortDisplay),
  mathRenderingEnabled: Schema.optionalKey(Schema.Boolean),
  panelAnimationDurationMs: Schema.optionalKey(PanelAnimationDurationMs),
  environmentIdentificationMode: Schema.optionalKey(EnvironmentIdentificationMode),
  persistComposerContextStrip: Schema.optionalKey(Schema.Boolean),
});
const Profile = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  color: ProjectIconColor,
  projects: Schema.Array(ScopedProjectRef),
  appearance: Schema.optionalKey(Appearance),
  interface: Schema.optionalKey(Interface),
});
export type SidebarProfile = typeof Profile.Type;
const Profiles = Schema.Struct({
  profiles: Schema.Array(Profile),
  activeId: Schema.NullOr(TrimmedNonEmptyString),
}).check(
  Schema.makeFilter(({ profiles, activeId }) => {
    const ids = new Set(profiles.map((profile) => profile.id));
    return ids.size === profiles.length && (activeId === null || ids.has(activeId));
  }),
);
export type SidebarProfiles = typeof Profiles.Type;
const empty: SidebarProfiles = { profiles: [], activeId: null };
const decodeProfilesOption = Schema.decodeUnknownOption(Profiles);

function isRetiredKanbanProfileEntry(entry: unknown): boolean {
  return (
    typeof entry === "object" &&
    entry !== null &&
    ((entry as { id?: unknown }).id === "kanban-board" ||
      (entry as { homeView?: unknown }).homeView === "kanban")
  );
}

export function cleanupRetiredKanbanStorage(): boolean {
  if (typeof window === "undefined") return false;
  let changed = false;
  for (const key of retiredKanbanStorageKeys) {
    try {
      if (window.localStorage.getItem(key) !== null) {
        window.localStorage.removeItem(key);
        changed = true;
      }
    } catch {}
  }
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(storageKey);
  } catch {
    return changed;
  }
  if (raw === null) return changed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return changed;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { profiles?: unknown }).profiles)
  ) {
    return changed;
  }
  const rawProfiles = (parsed as { profiles: unknown[] }).profiles;
  const keptProfiles = rawProfiles.filter((entry) => !isRetiredKanbanProfileEntry(entry));
  if (keptProfiles.length === rawProfiles.length) return changed;
  const keptIds = new Set(
    keptProfiles.flatMap((entry) =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { id?: unknown }).id === "string"
        ? [(entry as { id: string }).id]
        : [],
    ),
  );
  const rawActiveId = (parsed as { activeId?: unknown }).activeId;
  const nextActiveId =
    typeof rawActiveId === "string" && keptIds.has(rawActiveId) ? rawActiveId : null;
  const decoded = decodeProfilesOption({
    profiles: keptProfiles,
    activeId: nextActiveId,
  });
  if (Option.isSome(decoded)) {
    writeLocalStorageValue(storageKey, decoded.value, empty, Profiles, { keepRejected: true });
    changed = true;
  }
  return changed;
}

function activeProfile(state: SidebarProfiles) {
  return state.profiles.find((profile) => profile.id === state.activeId) ?? null;
}

export function readActiveSidebarProfile() {
  return activeProfile(readLocalStorageValue(storageKey, empty, Profiles));
}

export function subscribeSidebarProfiles(listener: () => void) {
  return subscribeLocalStorageKey(storageKey, listener);
}

function patchActiveProfile(id: string, patch: Pick<SidebarProfile, "appearance" | "interface">) {
  const state = readLocalStorageValue(storageKey, empty, Profiles);
  if (state.activeId !== id) return false;
  return writeLocalStorageValue(
    storageKey,
    { ...state, profiles: state.profiles.map((p) => (p.id === id ? { ...p, ...patch } : p)) },
    empty,
    Profiles,
    { keepRejected: true },
  );
}

export function setSidebarProfileAppearance(
  profileId: string,
  appearance: SidebarProfileAppearance,
) {
  return patchActiveProfile(profileId, { appearance });
}

export function routeProfileSettings(patch: ClientSettingsPatch): ClientSettingsPatch {
  const entries = Object.entries(patch);
  const local = entries.filter(([key]) => Object.hasOwn(Interface.fields, key));
  if (!local.length) return patch;
  const profile = readActiveSidebarProfile();
  if (!profile) return patch;
  patchActiveProfile(profile.id, {
    interface: { ...profile.interface, ...Object.fromEntries(local) },
  });
  return Object.fromEntries(entries.filter(([key]) => !Object.hasOwn(Interface.fields, key)));
}

export function useSidebarProfiles() {
  const [state] = useLocalStorage(storageKey, empty, Profiles);
  return { ...state, active: activeProfile(state) };
}

export type ProfileAction =
  | { type: "select"; id: string | null }
  | { type: "create" | "edit"; profile: SidebarProfile }
  | { type: "delete"; id: string };

export function changeSidebarProfiles(
  state: SidebarProfiles,
  action: ProfileAction,
): SidebarProfiles {
  switch (action.type) {
    case "select":
      return action.id === null || state.profiles.some((p) => p.id === action.id)
        ? { ...state, activeId: action.id }
        : state;
    case "create":
      return { profiles: [...state.profiles, action.profile], activeId: action.profile.id };
    case "edit":
      return {
        ...state,
        profiles: state.profiles.map((p) =>
          p.id === action.profile.id ? { ...p, ...action.profile } : p,
        ),
      };
    case "delete":
      return {
        profiles: state.profiles.filter((p) => p.id !== action.id),
        activeId: state.activeId === action.id ? null : state.activeId,
      };
  }
}

export function updateSidebarProfiles(action: ProfileAction) {
  writeLocalStorageValue(
    storageKey,
    (state) => changeSidebarProfiles(state, action),
    empty,
    Profiles,
    { keepRejected: true },
  );
}

export function adjacentProfileId(state: SidebarProfiles, step: -1 | 1) {
  const count = state.profiles.length + 1;
  const index = state.profiles.findIndex((p) => p.id === state.activeId) + 1;
  return state.profiles[((index + step + count) % count) - 1]?.id ?? null;
}

// Filter physical checkouts before repository grouping can expand a selected member to its siblings.
export function projectsInProfile(projects: readonly Project[], profile: SidebarProfile | null) {
  if (profile === null) return projects;
  const keys = new Set(profile.projects.map(scopedProjectKey));
  return projects.filter(
    (project) =>
      isPickableProjectMember(project) &&
      keys.has(scopedProjectKey(scopeProjectRef(project.environmentId, project.id))),
  );
}
