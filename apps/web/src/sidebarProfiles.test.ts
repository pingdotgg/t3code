import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  changeSidebarProfiles,
  ensureDefaultKanbanProfileOnce,
  isKanbanProfile,
  profileIncludesAllProjects,
  projectsInProfile,
  readActiveSidebarProfile,
  updateSidebarProfiles,
  type SidebarProfile,
  type SidebarProfiles,
} from "./sidebarProfiles";
import type { Project } from "./types";

const localEnvironmentId = EnvironmentId.make("environment-local");
const remoteEnvironmentId = EnvironmentId.make("environment-remote");
const KANBAN_SEED_KEY = "t3code:sidebar:profiles:kanban-seeded:v1";

function makeProject(
  environmentId: typeof localEnvironmentId,
  id: string,
  archivedAt: string | null = null,
): Project {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/${id}`,
    archivedAt,
  } as unknown as Project;
}

function stubWindowStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    }),
  );
  return store;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("kanban dashboard profiles", () => {
  const project = scopeProjectRef(localEnvironmentId, ProjectId.make("web"));
  const legacyProfile: SidebarProfile = {
    id: "work",
    name: "Work",
    color: "red",
    projects: [project],
  };

  it("treats omitted homeView and includeAllProjects as normal profile defaults", () => {
    expect(isKanbanProfile(null)).toBe(false);
    expect(isKanbanProfile(legacyProfile)).toBe(false);
    expect(isKanbanProfile({ ...legacyProfile, homeView: "threads" })).toBe(false);
    expect(isKanbanProfile({ ...legacyProfile, homeView: "kanban" })).toBe(true);
    expect(profileIncludesAllProjects(null)).toBe(true);
    expect(profileIncludesAllProjects(legacyProfile)).toBe(false);
    expect(profileIncludesAllProjects({ ...legacyProfile, includeAllProjects: true })).toBe(true);
  });

  it("keeps appearance, interface and home view fields when editing a profile", () => {
    const state: SidebarProfiles = { profiles: [legacyProfile], activeId: "work" };
    const edited = changeSidebarProfiles(state, {
      type: "edit",
      profile: {
        ...legacyProfile,
        homeView: "kanban",
        includeAllProjects: true,
        appearance: { theme: "iris", mode: "light", halves: {} },
      },
    });
    expect(edited.profiles[0]).toEqual({
      ...legacyProfile,
      homeView: "kanban",
      includeAllProjects: true,
      appearance: { theme: "iris", mode: "light", halves: {} },
      projects: [project],
    });
  });

  it("shows every pickable project only when includeAllProjects is set", () => {
    const web = makeProject(localEnvironmentId, "web");
    const remote = makeProject(remoteEnvironmentId, "studio");
    const archived = makeProject(localEnvironmentId, "old", "2026-01-01T00:00:00.000Z");
    const projects = [web, remote, archived];

    expect(projectsInProfile(projects, legacyProfile)).toEqual([web]);
    expect(projectsInProfile(projects, { ...legacyProfile, projects: [] })).toEqual([]);
    expect(
      projectsInProfile(projects, { ...legacyProfile, projects: [], includeAllProjects: true }),
    ).toEqual(projects);
    expect(projectsInProfile(projects, null)).toEqual(projects);
  });

  it("seeds a default Board profile once, preserving the active profile", () => {
    stubWindowStorage();
    updateSidebarProfiles({ type: "create", profile: legacyProfile });
    expect(readActiveSidebarProfile()?.id).toBe("work");

    expect(ensureDefaultKanbanProfileOnce()).toBe(true);
    const seeded = readActiveSidebarProfile();
    expect(seeded?.id).toBe("work");
    const state = JSON.parse(
      window.localStorage.getItem("t3code:sidebar:profiles:v1") ?? "{}",
    ) as SidebarProfiles;
    expect(state.profiles.map((profile) => profile.id)).toEqual(["work", "kanban-board"]);
    expect(state.profiles[1]).toMatchObject({
      id: "kanban-board",
      name: "Board",
      color: "sky",
      projects: [],
      homeView: "kanban",
      includeAllProjects: true,
    });
    expect(window.localStorage.getItem(KANBAN_SEED_KEY)).toBe("1");

    expect(ensureDefaultKanbanProfileOnce()).toBe(false);
    expect(
      JSON.parse(window.localStorage.getItem("t3code:sidebar:profiles:v1") ?? "{}").profiles,
    ).toHaveLength(2);
  });

  it("does not duplicate an existing Kanban profile", () => {
    stubWindowStorage();
    const kanbanProfile: SidebarProfile = {
      id: "existing-board",
      name: "My board",
      color: "violet",
      projects: [],
      homeView: "kanban",
    };
    updateSidebarProfiles({ type: "create", profile: kanbanProfile });

    expect(ensureDefaultKanbanProfileOnce()).toBe(false);
    const state = JSON.parse(
      window.localStorage.getItem("t3code:sidebar:profiles:v1") ?? "{}",
    ) as SidebarProfiles;
    expect(state.profiles).toEqual([kanbanProfile]);
    expect(window.localStorage.getItem(KANBAN_SEED_KEY)).toBe("1");
  });

  it("leaves the empty state untouched when the seed flag is set", () => {
    stubWindowStorage({ [KANBAN_SEED_KEY]: "1" });
    expect(ensureDefaultKanbanProfileOnce()).toBe(false);
    expect(window.localStorage.getItem("t3code:sidebar:profiles:v1")).toBeNull();
  });
});
