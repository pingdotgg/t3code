import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import {
  type BrowserProfileId,
  INCOGNITO_BROWSER_PROFILE_ID,
} from "@t2code/contracts/browserProfile";
import type { PreviewSessionSnapshot } from "@t2code/contracts/preview";

const { readPreparedConnection, entities, settingsHydration } = vi.hoisted(() => ({
  readPreparedConnection: vi.fn<() => { httpBaseUrl: string } | null>(() => null),
  entities: {
    projects: [] as Array<Record<string, unknown>>,
    shellProjectId: null as string | null,
  },
  settingsHydration: {
    hydrated: true,
    finish: () => {},
    promise: Promise.resolve(),
  },
}));

vi.mock("~/state/session", () => ({ readPreparedConnection }));
vi.mock("~/state/entities", () => ({
  readThreadShell: () => (entities.shellProjectId ? { projectId: entities.shellProjectId } : null),
  readProject: (ref: { environmentId: string; projectId: string }) =>
    entities.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    ) ?? null,
  readProjects: () => entities.projects,
  useProjects: () => entities.projects,
  useThreadWorkspace: () => null,
}));
vi.mock("./hooks/useSettings", async () => {
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t2code/contracts/settings");
  return {
    getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
    useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
    isClientSettingsHydrated: () => settingsHydration.hydrated,
    ensureClientSettingsHydrated: () => settingsHydration.promise,
  };
});
vi.mock("~/state/environments", () => ({
  readPrimaryEnvironmentId: () => null,
  usePrimaryEnvironmentId: () => null,
}));

import { useComposerDraftStore } from "./composerDraftStore";
import {
  normalizeHistoryUrl,
  recordVisitForThread,
  resetBrowserHistoryForTests,
  startPreviewTitleRecording,
  upsertHistoryEntry,
  useBrowserHistoryStore,
} from "./browserHistoryStore";
import { applyPreviewServerSnapshot, resetPreviewStateForTests } from "./previewStateStore";

beforeEach(() => {
  readPreparedConnection.mockReturnValue(null);
  entities.projects = [];
  entities.shellProjectId = null;
  settingsHydration.hydrated = true;
  settingsHydration.promise = Promise.resolve();
  useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
});
afterEach(() => vi.restoreAllMocks());

describe("normalizeHistoryUrl", () => {
  it("normalizes bare loopback hosts to http and keeps path/query", () => {
    expect(normalizeHistoryUrl("localhost:3000/admin?tab=1")).toBe(
      "http://localhost:3000/admin?tab=1",
    );
  });

  it("preserves hash routes and strips credentials", () => {
    expect(normalizeHistoryUrl("http://localhost:3000/app#/route")).toBe(
      "http://localhost:3000/app#/route",
    );
    expect(normalizeHistoryUrl("https://user:secret@example.com/")).toBe("https://example.com/");
  });
});

describe("upsertHistoryEntry", () => {
  it("merges wildcard-host visits into the localhost entry", () => {
    const entries = [{ url: "http://localhost:3000/", lastVisitedAt: 1 }];
    expect(upsertHistoryEntry(entries, "http://[::]:3000/", 2)).toEqual([
      { url: "http://localhost:3000/", lastVisitedAt: 2 },
    ]);
    const lanEntries = [{ url: "http://192.168.64.2:3000/", lastVisitedAt: 1 }];
    expect(
      upsertHistoryEntry(lanEntries, "http://[::]:3000/", 2, {
        environmentHostname: "192.168.64.2",
      }),
    ).toEqual([{ url: "http://[::]:3000/", lastVisitedAt: 2 }]);
  });
});

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

let settledAt = 0;

function settle(
  url: string,
  title: string,
  tabId = "tab_a",
  ref = threadRef,
  profileId?: BrowserProfileId,
): void {
  settledAt += 1;
  const snapshot: PreviewSessionSnapshot = {
    threadId: ref.threadId,
    tabId,
    navStatus: { _tag: "Success", url, title },
    canGoBack: false,
    canGoForward: false,
    updatedAt: new Date(settledAt).toISOString(),
    ...(profileId ? { profileId } : {}),
  };
  applyPreviewServerSnapshot(ref, snapshot);
}

function resetStores(): () => void {
  resetBrowserHistoryForTests();
  resetPreviewStateForTests();
  return startPreviewTitleRecording();
}

describe("useBrowserHistoryStore", () => {
  beforeEach(resetStores);

  it("titles only pages already in history when they settle", () => {
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    settle("http://a.test/", "Should not create");
    expect(useBrowserHistoryStore.getState().byProjectKey).toEqual({});
    recordVisitForThread(threadRef, "http://a.test/#/settings", 1);
    settle("http://a.test/#/settings", "My App");
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]?.title).toBe("My App");
  });

  it("never titles history from an Incognito page, whichever settles first", () => {
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    settle("http://a.test/", "Private A", "tab_incognito", threadRef, INCOGNITO_BROWSER_PROFILE_ID);
    recordVisitForThread(threadRef, "http://a.test/", 1);
    recordVisitForThread(threadRef, "http://b.test/", 2);
    settle("http://b.test/", "Private B", "tab_incognito", threadRef, INCOGNITO_BROWSER_PROFILE_ID);
    expect(
      useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.map((entry) => entry.title),
    ).toEqual([undefined, undefined]);
  });

  it("keeps another thread's newer title when an unrelated tab settles", () => {
    const otherThreadRef = { ...threadRef, threadId: ThreadId.make("thread-2") };
    const store = useBrowserHistoryStore.getState();
    store.registerThreadProject(threadRef, "proj-a");
    store.registerThreadProject(otherThreadRef, "proj-a");
    recordVisitForThread(threadRef, "http://a.test/", 1);
    settle("http://a.test/", "Old", "tab_a", threadRef);
    settle("http://a.test/", "New", "tab_a", otherThreadRef);
    settle("http://b.test/", "Unrelated", "tab_b", threadRef);
    expect(
      useBrowserHistoryStore
        .getState()
        .byProjectKey["proj-a"]?.find((e) => e.url === "http://a.test/")?.title,
    ).toBe("New");
  });

  it("keeps another thread's newer title when this thread records a different visit", () => {
    const otherThreadRef = { ...threadRef, threadId: ThreadId.make("thread-2") };
    const store = useBrowserHistoryStore.getState();
    store.registerThreadProject(threadRef, "proj-a");
    store.registerThreadProject(otherThreadRef, "proj-a");
    recordVisitForThread(threadRef, "http://a.test/", 1);
    settle("http://a.test/", "Old", "tab_a", threadRef);
    settle("http://a.test/", "New", "tab_a", otherThreadRef);
    recordVisitForThread(threadRef, "http://b.test/", 2);
    expect(
      useBrowserHistoryStore
        .getState()
        .byProjectKey["proj-a"]?.find((e) => e.url === "http://a.test/")?.title,
    ).toBe("New");
  });

  it("keeps another thread's newer title when this thread's unchanged tab is re-sent", () => {
    const otherThreadRef = { ...threadRef, threadId: ThreadId.make("thread-2") };
    const store = useBrowserHistoryStore.getState();
    store.registerThreadProject(threadRef, "proj-a");
    store.registerThreadProject(otherThreadRef, "proj-a");
    recordVisitForThread(threadRef, "http://a.test/", 1);
    settle("http://a.test/", "Old", "tab_a", threadRef);
    settle("http://a.test/", "New", "tab_a", otherThreadRef);
    // A resize or a list reconcile replaces the session without a new page load.
    settle("http://a.test/", "Old", "tab_a", threadRef);
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]?.title).toBe("New");
  });

  it("keeps another thread's newer title when this thread revisits the same url", () => {
    const otherThreadRef = { ...threadRef, threadId: ThreadId.make("thread-2") };
    const store = useBrowserHistoryStore.getState();
    store.registerThreadProject(threadRef, "proj-a");
    store.registerThreadProject(otherThreadRef, "proj-a");
    recordVisitForThread(threadRef, "http://a.test/", 1);
    settle("http://a.test/", "Old", "tab_a", threadRef);
    settle("http://a.test/", "New", "tab_a", otherThreadRef);
    recordVisitForThread(threadRef, "http://a.test/", 2);
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]?.title).toBe("New");
  });

  it("sets a title against a settled url that differs from the stored one only by a trailing slash", () => {
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    recordVisitForThread(threadRef, "http://a.test/community", 1);
    settle("http://a.test/community/", "Community");
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]).toMatchObject({
      url: "http://a.test/community",
      title: "Community",
    });

    useBrowserHistoryStore.setState({ byProjectKey: {} });
    recordVisitForThread(threadRef, "http://a.test/community/", 1);
    settle("http://a.test/community", "Community");
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]).toMatchObject({
      url: "http://a.test/community/",
      title: "Community",
    });
  });

  it("matches a requested localhost URL to the resolved environment host", () => {
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    recordVisitForThread(threadRef, "http://localhost:5173/app", 1);
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.64.2:3772" });
    settle("http://192.168.64.2:5173/app", "Local App");
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]?.title).toBe("Local App");
  });

  it("deduplicates loopback aliases and the resolved environment host", () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.64.2:3772" });
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    recordVisitForThread(threadRef, "http://localhost:5173/app", 1);
    recordVisitForThread(threadRef, "http://127.0.0.1:5173/app", 2);
    recordVisitForThread(threadRef, "http://192.168.64.2:5173/app", 3);
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]).toEqual([
      { url: "http://localhost:5173/app", lastVisitedAt: 3 },
    ]);

    useBrowserHistoryStore.setState({ byProjectKey: {} });
    recordVisitForThread(threadRef, "http://192.168.64.2:5173/app", 4);
    recordVisitForThread(threadRef, "http://localhost:5173/app", 5);
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]).toEqual([
      { url: "http://localhost:5173/app", lastVisitedAt: 5 },
    ]);
  });
});

const repoProject = {
  environmentId: EnvironmentId.make("env-1"),
  id: ProjectId.make("project-1"),
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  isScratch: false,
};

describe("thread project resolution", () => {
  beforeEach(resetStores);

  it("files a browser tab's visits and titles under the thread's project with no view registering it", () => {
    entities.projects = [repoProject];
    entities.shellProjectId = "project-1";

    recordVisitForThread(threadRef, "http://localhost:5173/", 1);
    settle("http://localhost:5173/", "Dev App");

    expect(useBrowserHistoryStore.getState().byProjectKey).toEqual({
      "env-1:/repo": [{ url: "http://localhost:5173/", lastVisitedAt: 1, title: "Dev App" }],
    });
    expect(useBrowserHistoryStore.getState().pendingVisitsByThreadKey).toEqual({});
  });
});

describe("pendingVisitsByThreadKey", () => {
  beforeEach(resetStores);

  it("queues a visit recorded before registration and drains it in order on registration", () => {
    recordVisitForThread(threadRef, "http://a.test/", 1);
    recordVisitForThread(threadRef, "http://b.test/", 2);
    expect(useBrowserHistoryStore.getState().byProjectKey).toEqual({});
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.map((e) => e.url)).toEqual([
      "http://b.test/",
      "http://a.test/",
    ]);
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]?.lastVisitedAt).toBe(2);
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[1]?.lastVisitedAt).toBe(1);
    expect(useBrowserHistoryStore.getState().pendingVisitsByThreadKey).toEqual({});
  });
});
