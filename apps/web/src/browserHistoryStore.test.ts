import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  type BrowserProfileId,
  EnvironmentId,
  INCOGNITO_BROWSER_PROFILE_ID,
  type PreviewSessionSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";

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
  useQuietThreadShell: () => null,
}));
vi.mock("./hooks/useSettings", async () => {
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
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
  type BrowserHistoryEntry,
  normalizeHistoryUrl,
  recordVisitForThread,
  resetBrowserHistoryForTests,
  startPreviewTitleRecording,
  upsertHistoryEntry,
  useBrowserHistoryStore,
} from "./browserHistoryStore";
import { applyPreviewServerSnapshot, resetPreviewStateForTests } from "./previewStateStore";

function entry(overrides: Partial<BrowserHistoryEntry> = {}): BrowserHistoryEntry {
  return { url: "http://localhost:3000/", lastVisitedAt: 1000, ...overrides };
}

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

it.each([false, true])(
  "keeps fallback visits written during an IndexedDB commit (existing legacy snapshot: %s)",
  async (hasLegacySnapshot) => {
    resetBrowserHistoryForTests();
    const storageKey = "t3code:browser-history:v1";
    const legacy = entry({ url: "http://legacy.test/", lastVisitedAt: 1 });
    const fallback = entry({ url: "http://fallback.test/", lastVisitedAt: 2 });
    const online = entry({ url: "http://online.test/", lastVisitedAt: 3 });
    const initialProjects: Record<string, BrowserHistoryEntry[]> = hasLegacySnapshot
      ? { legacy: [legacy] }
      : {};
    const serialize = (byProjectKey: Record<string, BrowserHistoryEntry[]>) =>
      JSON.stringify({ state: { byProjectKey, projectKeyByThreadKey: {} }, version: 1 });
    let localSnapshot: string | null = hasLegacySnapshot ? serialize(initialProjects) : null;
    const newerSnapshot = serialize({ ...initialProjects, fallback: [fallback] });
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => (key === storageKey ? localSnapshot : null),
        removeItem: (key: string) => {
          if (key === storageKey) localSnapshot = null;
        },
      },
    });
    let saved: unknown;
    let beforeCommit: (() => void) | undefined = () => {
      localSnapshot = newerSnapshot;
    };
    const database = {
      close: () => undefined,
      onversionchange: undefined as (() => void) | undefined,
      transaction: () => {
        const request = { result: saved, onsuccess: undefined as (() => void) | undefined };
        let next = saved;
        const transaction = {
          objectStore: () => ({
            get: () => request,
            put: (history: unknown) => {
              next = structuredClone(history);
            },
          }),
          oncomplete: undefined as (() => void) | undefined,
        };
        queueMicrotask(() => {
          request.onsuccess?.();
          // A document using the fallback writes after the read, before the commit.
          beforeCommit?.();
          beforeCommit = undefined;
          saved = next;
          transaction.oncomplete?.();
        });
        return transaction;
      },
    };
    vi.stubGlobal("indexedDB", {
      open: () => {
        const request = { result: database, onsuccess: undefined as (() => void) | undefined };
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
    });
    const recordVisit = async () => {
      const updated = Promise.withResolvers<void>();
      const unsubscribe = useBrowserHistoryStore.subscribe(() => updated.resolve());
      try {
        useBrowserHistoryStore.getState().recordVisit("online", online.url, online.lastVisitedAt);
        await updated.promise;
      } finally {
        unsubscribe();
      }
    };
    try {
      await recordVisit();
      expect(saved).toEqual({
        byProjectKey: { ...initialProjects, online: [online] },
        projectKeyByThreadKey: {},
      });
      expect(localSnapshot).toBe(newerSnapshot);

      await recordVisit();
      expect(saved).toEqual({
        byProjectKey: { ...initialProjects, online: [online], fallback: [fallback] },
        projectKeyByThreadKey: {},
      });
      expect(localSnapshot).toBeNull();
    } finally {
      database.onversionchange?.();
      vi.unstubAllGlobals();
      resetBrowserHistoryForTests();
    }
  },
);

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
