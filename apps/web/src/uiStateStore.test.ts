import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { markThreadUnread, markThreadVisited, parsePersistedState, PERSISTED_STATE_KEY, type PersistedUiState, persistState, reorderProjects, type UiState } from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [],
    threadLastVisitedAtById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
    ...overrides,
  };
}

describe("uiStateStore pure functions", () => {
  it("stores server timestamps without moving visit state backwards", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState();
    const visited = markThreadVisited(initialState, threadId, "2026-02-25T12:30:00.700Z");

    expect(visited.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:30:00.700Z");
    expect(markThreadVisited(visited, threadId, "2026-02-25T12:30:00.000Z")).toBe(visited);
    expect(markThreadVisited(visited, threadId, "not-a-date")).toBe(visited);
  });

  it("marks a completed thread unread using the server completion timestamp", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [threadId]: "2026-02-25T12:35:00.000Z",
      },
    });

    const next = markThreadUnread(initialState, threadId, "2026-02-25T12:30:00.000Z");

    expect(next.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:29:59.999Z");
    expect(markThreadUnread(next, threadId, null)).toBe(next);
  });

  it("moves grouped project members together", () => {
    const group = (workspaceRoot: string, ...environments: string[]) => ({
      memberProjects: environments.map((env) => ({
        physicalProjectKey: `${env}:${workspaceRoot}`,
        workspaceRoot,
      })),
    });
    const groups = [group("a", "local", "remote"), group("b", "local"), group("c", "local")];

    const next = reorderProjects(makeUiState(), groups, 0, 2);

    expect(next.projectOrder).toEqual(["local:b", "local:c", "local:a", "remote:a"]);
  });

  it("does not reorder missing or identical groups", () => {
    const currentOrder = ["env-local:proj-a", "env-local:proj-b"];
    const state = makeUiState();

    expect(reorderProjects(state, currentOrder, ["env-local:missing"], ["env-local:proj-b"])).toBe(
      state,
    );
    expect(reorderProjects(state, currentOrder, ["env-local:proj-a"], ["env-local:proj-a"])).toBe(
      state,
    );
  });

  it("stores explicit changed-file expansion choices", () => {
    const threadId = ThreadId.make("thread-1");
    const collapsed = setThreadChangedFilesExpanded(makeUiState(), threadId, "turn-1", false);

    expect(collapsed.threadChangedFilesExpandedById).toEqual({
      [threadId]: {
        "turn-1": false,
      },
    });
    expect(
      setThreadChangedFilesExpanded(collapsed, threadId, "turn-1", true)
        .threadChangedFilesExpandedById,
    ).toEqual({
      [threadId]: {
        "turn-1": true,
      },
    });
  });

  it("stores the endpoint preference by stable key", () => {
    const next = setDefaultAdvertisedEndpointKey(makeUiState(), "desktop-core:lan:http");

    expect(next.defaultAdvertisedEndpointKey).toBe("desktop-core:lan:http");
    expect(setDefaultAdvertisedEndpointKey(next, "desktop-core:lan:http")).toBe(next);
    expect(setDefaultAdvertisedEndpointKey(next, "")).toMatchObject({
      defaultAdvertisedEndpointKey: null,
    });
  });

  it("stores the sidebar project scope and resets it to all projects", () => {
    const scoped = setSidebarProjectScopeKey(makeUiState(), "github.com/pingdotgg/t3code");

    expect(scoped.sidebarProjectScopeKey).toBe("github.com/pingdotgg/t3code");
    expect(setSidebarProjectScopeKey(scoped, "github.com/pingdotgg/t3code")).toBe(scoped);
    expect(setSidebarProjectScopeKey(scoped, null).sidebarProjectScopeKey).toBeNull();
    expect(setSidebarProjectScopeKey(scoped, "").sidebarProjectScopeKey).toBeNull();
  });
});

describe("parsePersistedState", () => {
  it("hydrates raw UI-owned state without server entities", () => {
    const parsed = parsePersistedState({
      sidebarExcludedEnvironmentIds: ["studio", "", " ", "offline-host", "studio"],
      projectExpandedById: {
        logical: false,
        invalid: "no" as unknown as boolean,
      },
      projectOrder: ["physical-b", "", "physical-a", "physical-b"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
        invalid: "not-a-date",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    expect(parsed).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: ["studio", "offline-host"],
      pullRequestMergeMethod: "merge",
    });
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps another tab's preferences and visits when flushing local changes", async () => {
    const tab = Object.assign(new EventTarget(), { localStorage: localStorageStub });
    vi.stubGlobal("window", tab);
    vi.resetModules();
    const { useUiStateStore } = await import("./uiStateStore");
    const local = useUiStateStore.getState();
    const earlier = "2026-02-25T12:30:00.000Z";
    const later = "2026-02-25T12:35:00.000Z";
    local.setProjectExpanded("local", false);
    local.markThreadVisited("local", earlier);
    local.markThreadVisited("shared", earlier);
    local.markThreadUnread("unread", earlier);

    persistState(
      makeUiState({
        pullRequestMergeMethod: "squash",
        projectExpandedById: { other: false },
        threadLastVisitedAtById: { other: later, shared: later, unread: later },
      }),
    );
    tab.dispatchEvent(new Event("beforeunload"));

    expect(JSON.parse(localStorageStub.getItem(PERSISTED_STATE_KEY)!)).toMatchObject({
      pullRequestMergeMethod: "squash",
      projectExpandedById: { local: false, other: false },
      threadLastVisitedAtById: {
        local: earlier,
        other: later,
        shared: later,
        unread: "2026-02-25T12:29:59.999Z",
      },
    });
  });

  it("restores each tab's own project filter after a reload", async () => {
    const openTab = () =>
      Object.assign(new EventTarget(), {
        localStorage: localStorageStub,
        sessionStorage: createLocalStorageStub(),
      });
    const load = async (tab: ReturnType<typeof openTab>) => {
      vi.stubGlobal("window", tab);
      vi.stubGlobal("sessionStorage", tab.sessionStorage);
      vi.resetModules();
      return (await import("./uiStateStore")).useUiStateStore;
    };
    const tabA = openTab();
    const tabB = openTab();

    (await load(tabA)).getState().setSidebarProjectScopeKeys(["project-a"]);
    tabA.dispatchEvent(new Event("beforeunload"));
    (await load(tabB)).getState().setSidebarProjectScopeKeys(["project-b"]);
    tabB.dispatchEvent(new Event("beforeunload"));

    expect((await load(tabB)).getState().sidebarProjectScopeKeys).toEqual(["project-b"]);
    expect((await load(tabA)).getState().sidebarProjectScopeKeys).toEqual(["project-a"]);
  });

  it("persists raw UI preferences including thread visit markers", () => {
    const state = makeUiState({
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("studio")],
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarProjectScopeKey: null,
      sidebarExcludedEnvironmentIds: ["studio"],
      pullRequestMergeMethod: "merge",
    });
    expect(parsePersistedState(persisted)).toEqual({
      ...state,
    });
  });
});
