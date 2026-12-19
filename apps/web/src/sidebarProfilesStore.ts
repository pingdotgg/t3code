import type { ProjectIconColor } from "@t3tools/contracts";
import { isObject } from "effect/Predicate";
import { msg, mSource } from "gt-react";
import { create } from "zustand";

import type { MessageResolver } from "./i18n/messages";
import { randomUUID } from "./lib/utils";
import { PROJECT_ICON_COLORS } from "./projectIconColors";
import { useThreadSelectionStore } from "./threadSelectionStore";
import { useUiStateStore } from "./uiStateStore";

export interface SidebarProfile {
  readonly id: string;
  readonly name: string;
  readonly color: ProjectIconColor;
  readonly projectKeys: readonly string[];
}

interface PersistedProfiles {
  readonly profiles: readonly SidebarProfile[];
  readonly activeProfileId: string | null;
}

interface SidebarProfilesStore extends PersistedProfiles {
  readonly pendingEditProfileId: string | null;
  readonly selectionVersion: number;
  readonly createProfile: (
    projectKeys: readonly string[],
    resolve?: MessageResolver,
  ) => SidebarProfile;
  readonly updateProfile: (id: string, patch: Partial<Omit<SidebarProfile, "id">>) => void;
  readonly deleteProfile: (id: string) => void;
  readonly setActiveProfileId: (
    id: string | null,
    options?: { readonly settleRouteReveal?: boolean },
  ) => void;
  readonly requestEditProfile: (id: string) => void;
  readonly clearPendingEditProfile: () => void;
}

type SidebarProfileScopeMode =
  | { readonly kind: "all" }
  | { readonly kind: "ad-hoc-scope" }
  | { readonly kind: "empty-profile"; readonly profile: SidebarProfile }
  | { readonly kind: "profile"; readonly profile: SidebarProfile };

export function resolveSidebarProfileScopeMode(input: {
  readonly activeProfile: SidebarProfile | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly revealWidensScope: boolean;
}): SidebarProfileScopeMode {
  if (input.revealWidensScope) return { kind: "all" };
  const profile = input.activeProfile;
  if (!profile) {
    return input.scopedProjectKeys === null ? { kind: "all" } : { kind: "ad-hoc-scope" };
  }
  return profile.projectKeys.length === 0
    ? { kind: "empty-profile", profile }
    : { kind: "profile", profile };
}

const STORAGE_KEY = "t3code:sidebar-profiles:v1";
const EMPTY: PersistedProfiles = { profiles: [], activeProfileId: null };
const NEW_COLORS = PROJECT_ICON_COLORS.filter(({ value }) => value !== "gray");

function cleanKeys(keys: unknown): string[] {
  if (!Array.isArray(keys)) return [];
  return [
    ...new Set(
      keys.flatMap((key: unknown) => (typeof key === "string" && key.trim() ? [key.trim()] : [])),
    ),
  ];
}

export function decodeSidebarProfiles(raw: string | null): PersistedProfiles {
  if (!raw) return EMPTY;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return EMPTY;
  }
  if (!isObject(data) || !Array.isArray(data.profiles)) return EMPTY;
  const profiles: SidebarProfile[] = [];
  const ids = new Set<string>();
  for (const entry of data.profiles) {
    if (!isObject(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") {
      continue;
    }
    const id = entry.id.trim();
    const name = entry.name.trim();
    if (!id || !name || ids.has(id)) continue;
    ids.add(id);
    profiles.push({
      id,
      name,
      color: PROJECT_ICON_COLORS.find(({ value }) => value === entry.color)?.value ?? "gray",
      projectKeys: cleanKeys(entry.projectKeys),
    });
  }
  const active = data.activeProfileId;
  return {
    profiles,
    activeProfileId: typeof active === "string" && ids.has(active) ? active : null,
  };
}

function readProfiles() {
  try {
    return typeof window === "undefined"
      ? EMPTY
      : decodeSidebarProfiles(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return EMPTY;
  }
}

export function activeSidebarProfile(state: PersistedProfiles) {
  return state.profiles.find((profile) => profile.id === state.activeProfileId) ?? null;
}

export function effectiveSidebarProjectScopeKeys(
  profileState: PersistedProfiles,
  uiProjectScopeKeys: readonly string[],
): readonly string[] {
  const profile = activeSidebarProfile(profileState);
  return profile ? profile.projectKeys : uiProjectScopeKeys;
}

function resetSidebarScopeViewport(resetScroll = true) {
  useThreadSelectionStore.getState().clearSelection();
  if (resetScroll && typeof document !== "undefined") {
    document
      .querySelector<HTMLElement>('[data-slot="sidebar"] [data-slot="scroll-area-viewport"]')
      ?.scrollTo({ top: 0 });
  }
}

export const useSidebarProfilesStore = create<SidebarProfilesStore>((set, get) => ({
  ...readProfiles(),
  pendingEditProfileId: null,
  selectionVersion: 0,
  createProfile(projectKeys, resolve = mSource) {
    const { profiles, selectionVersion } = get();
    let number = profiles.length + 1;
    let name: string;
    do {
      name = resolve(msg`Profile ${{ number }}`);
      number++;
    } while (profiles.some((profile) => profile.name === name));
    const profile = {
      id: randomUUID(),
      name,
      color: NEW_COLORS[profiles.length % NEW_COLORS.length]?.value ?? "blue",
      projectKeys: cleanKeys(projectKeys),
    };
    set({
      profiles: [...profiles, profile],
      activeProfileId: profile.id,
      selectionVersion: selectionVersion + 1,
    });
    resetSidebarScopeViewport();
    return profile;
  },
  updateProfile(id, patch) {
    const { profiles, activeProfileId, selectionVersion } = get();
    const profile = profiles.find((candidate) => candidate.id === id);
    if (!profile) return;
    const updated = {
      ...profile,
      name: patch.name?.trim() || profile.name,
      color: patch.color ?? profile.color,
      projectKeys: patch.projectKeys ? cleanKeys(patch.projectKeys) : profile.projectKeys,
    };
    const activeScopeChanged = id === activeProfileId && patch.projectKeys !== undefined;
    set({
      profiles: profiles.map((candidate) => (candidate === profile ? updated : candidate)),
      ...(activeScopeChanged ? { selectionVersion: selectionVersion + 1 } : {}),
    });
    if (activeScopeChanged) resetSidebarScopeViewport();
  },
  deleteProfile(id) {
    const { profiles, activeProfileId, pendingEditProfileId, selectionVersion } = get();
    const wasActive = activeProfileId === id;
    set({
      profiles: profiles.filter((profile) => profile.id !== id),
      activeProfileId: wasActive ? null : activeProfileId,
      pendingEditProfileId: pendingEditProfileId === id ? null : pendingEditProfileId,
      ...(wasActive ? { selectionVersion: selectionVersion + 1 } : {}),
    });
    if (wasActive) {
      useUiStateStore.getState().setSidebarProjectScopeKeys([]);
      resetSidebarScopeViewport();
    }
  },
  setActiveProfileId(id, options) {
    const { profiles, activeProfileId, selectionVersion } = get();
    const nextId = profiles.some((profile) => profile.id === id) ? id : null;
    if (nextId === activeProfileId) return;
    set({
      activeProfileId: nextId,
      ...(options?.settleRouteReveal === false ? {} : { selectionVersion: selectionVersion + 1 }),
    });
  },
  requestEditProfile: (id) => set({ pendingEditProfileId: id }),
  clearPendingEditProfile: () => set({ pendingEditProfileId: null }),
}));

let syncingFromStorage = false;

useSidebarProfilesStore.subscribe(({ profiles, activeProfileId }, previous) => {
  if (syncingFromStorage) return;
  if (profiles === previous.profiles && activeProfileId === previous.activeProfileId) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ profiles, activeProfileId }));
  } catch {}
});

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    const next = decodeSidebarProfiles(event.newValue);
    syncingFromStorage = true;
    try {
      const { activeProfileId, pendingEditProfileId, selectionVersion } =
        useSidebarProfilesStore.getState();
      const activeDeleted =
        activeProfileId !== null &&
        !next.profiles.some((profile) => profile.id === activeProfileId);
      useSidebarProfilesStore.setState({
        profiles: next.profiles,
        activeProfileId: activeDeleted ? null : activeProfileId,
        pendingEditProfileId: next.profiles.some((profile) => profile.id === pendingEditProfileId)
          ? pendingEditProfileId
          : null,
        ...(activeDeleted ? { selectionVersion: selectionVersion + 1 } : {}),
      });
      if (activeDeleted) useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    } finally {
      syncingFromStorage = false;
    }
  });
}

export function selectSidebarProfile(
  id: string | null,
  options?: { readonly resetScroll?: boolean; readonly settleRouteReveal?: boolean },
) {
  useSidebarProfilesStore
    .getState()
    .setActiveProfileId(id, { settleRouteReveal: options?.settleRouteReveal ?? true });
  if (id === null) useUiStateStore.getState().setSidebarProjectScopeKeys([]);
  resetSidebarScopeViewport(options?.resetScroll ?? true);
}
