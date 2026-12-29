import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  changeSidebarProfiles,
  cleanupRetiredKanbanStorage,
  projectsInProfile,
  readActiveSidebarProfile,
  type SidebarProfile,
  type SidebarProfiles,
} from "./sidebarProfiles";
import type { Project } from "./types";

const localEnvironmentId = EnvironmentId.make("environment-local");
const remoteEnvironmentId = EnvironmentId.make("environment-remote");
const PROFILES_KEY = "t3code:sidebar:profiles:v1";
const RETIRED_KEYS = [
  "t3code:sidebar:profiles:kanban-seeded:v1",
  "t3code:fork:project-model-policy:v1",
  "t3code:fork:group-quotas:v1",
] as const;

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
  const setItem = vi.fn((key: string, value: string) => {
    store.set(key, value);
  });
  const removeItem = vi.fn((key: string) => {
    store.delete(key);
  });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem,
        removeItem,
      },
    }),
  );
  return { store, setItem, removeItem };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sidebarProfiles", () => {
  const project = scopeProjectRef(localEnvironmentId, ProjectId.make("web"));
  const workProfile: SidebarProfile = {
    id: "work",
    name: "Work",
    color: "red",
    projects: [project],
  };

  it("keeps appearance and interface fields when editing a profile", () => {
    const state: SidebarProfiles = { profiles: [workProfile], activeId: "work" };
    const edited = changeSidebarProfiles(state, {
      type: "edit",
      profile: {
        ...workProfile,
        appearance: { theme: "iris", mode: "light", halves: {} },
      },
    });
    expect(edited.profiles[0]).toEqual({
      ...workProfile,
      appearance: { theme: "iris", mode: "light", halves: {} },
      projects: [project],
    });
  });

  it("filters projects by profile membership and never widens an empty profile", () => {
    const web = makeProject(localEnvironmentId, "web");
    const remote = makeProject(remoteEnvironmentId, "studio");
    const archived = makeProject(localEnvironmentId, "old", "2026-01-01T00:00:00.000Z");
    const projects = [web, remote, archived];

    expect(projectsInProfile(projects, workProfile)).toEqual([web]);
    expect(projectsInProfile(projects, { ...workProfile, projects: [] })).toEqual([]);
    expect(projectsInProfile(projects, null)).toEqual(projects);
  });
});

describe("cleanupRetiredKanbanStorage", () => {
  const project = scopeProjectRef(localEnvironmentId, ProjectId.make("web"));

  it("strips kanban-board and homeView=kanban profiles, resets activeId, and removes retired keys", () => {
    const { store } = stubWindowStorage({
      [PROFILES_KEY]: JSON.stringify({
        profiles: [
          {
            id: "work",
            name: "Work",
            color: "red",
            projects: [project],
            homeView: "threads",
            includeAllProjects: false,
          },
          {
            id: "kanban-board",
            name: "Board",
            color: "sky",
            projects: [],
            homeView: "kanban",
            includeAllProjects: true,
          },
          {
            id: "custom-board",
            name: "My Board",
            color: "violet",
            projects: [],
            homeView: "kanban",
          },
        ],
        activeId: "kanban-board",
      }),
      [RETIRED_KEYS[0]]: "1",
      [RETIRED_KEYS[1]]: JSON.stringify({ version: 1 }),
      [RETIRED_KEYS[2]]: JSON.stringify({ version: 1 }),
    });

    expect(cleanupRetiredKanbanStorage()).toBe(true);
    for (const key of RETIRED_KEYS) {
      expect(store.has(key)).toBe(false);
    }
    const cleaned = JSON.parse(store.get(PROFILES_KEY) ?? "{}") as SidebarProfiles;
    expect(cleaned).toEqual({
      profiles: [{ id: "work", name: "Work", color: "red", projects: [project] }],
      activeId: null,
    });
    expect(readActiveSidebarProfile()).toBeNull();
    expect(cleanupRetiredKanbanStorage()).toBe(false);
  });

  it("preserves activeId when a non-kanban profile is active", () => {
    const { store } = stubWindowStorage({
      [PROFILES_KEY]: JSON.stringify({
        profiles: [
          { id: "work", name: "Work", color: "red", projects: [project] },
          { id: "kanban-board", name: "Board", color: "sky", projects: [] },
        ],
        activeId: "work",
      }),
    });

    expect(cleanupRetiredKanbanStorage()).toBe(true);
    const cleaned = JSON.parse(store.get(PROFILES_KEY) ?? "{}") as SidebarProfiles;
    expect(cleaned).toEqual({
      profiles: [{ id: "work", name: "Work", color: "red", projects: [project] }],
      activeId: "work",
    });
    expect(readActiveSidebarProfile()?.id).toBe("work");
  });

  it("is a zero-write no-op when storage is empty or already clean", () => {
    const emptyStorage = stubWindowStorage();
    expect(cleanupRetiredKanbanStorage()).toBe(false);
    expect(emptyStorage.setItem).not.toHaveBeenCalled();
    expect(emptyStorage.removeItem).not.toHaveBeenCalled();
    expect(emptyStorage.store.has(PROFILES_KEY)).toBe(false);

    const cleanStorage = stubWindowStorage({
      [PROFILES_KEY]: JSON.stringify({
        profiles: [{ id: "work", name: "Work", color: "red", projects: [project] }],
        activeId: "work",
      }),
    });
    expect(cleanupRetiredKanbanStorage()).toBe(false);
    expect(cleanStorage.setItem).not.toHaveBeenCalled();
    expect(cleanStorage.removeItem).not.toHaveBeenCalled();
  });
});
