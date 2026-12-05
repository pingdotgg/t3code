import * as NodeModule from "node:module";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};

const ENVIRONMENT_ID = "environment-1";
const MCP_THREAD_ID = "mcp:7b5c0f3e-2a41-4c8e-9d6b-1f2e3a4b5c6d";

const mocks = vi.hoisted(() => ({
  isPad: true,
  window: { width: 1180, height: 820 },
  screen: { width: 1180, height: 820 },
  nativeLaunchURLNow: undefined as (() => string | null | undefined) | undefined,
  getInitialURL: vi.fn<() => Promise<string | null>>(async () => null),
  bootSnapshot: null as {
    readonly preferences?: {
      readonly workspaceSelections?: {
        readonly threads?: { readonly environmentId: string; readonly threadId: string };
        readonly settings?: string;
        readonly settingsKey?: string;
      };
    };
  } | null,
  loadPreferences: vi.fn<
    () => Promise<{
      readonly workspaceSelections?: {
        readonly threads?: { readonly environmentId: string; readonly threadId: string };
        readonly settings?: string;
        readonly settingsKey?: string;
      };
    }>
  >(async () => ({
    workspaceSelections: { threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID } },
  })),
  startOpeningEnvironmentThread: vi.fn(),
  updateBootSnapshot: vi.fn(),
  flushBootSnapshotSync: vi.fn(),
  savePreferencesPatch: vi.fn<(patch: unknown) => Promise<void>>(async () => undefined),
  appStateListeners: new Set<(state: string) => void>(),
  atomValues: new Map<unknown, unknown>(),
  catalogReady: false,
  presentations: new Map<string, unknown>(),
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () =>
    mocks.nativeLaunchURLNow ? { launchURLNow: mocks.nativeLaunchURLNow } : null,
}));
vi.mock("react-native", () => ({
  AppState: {
    addEventListener: vi.fn((_type: string, listener: (state: string) => void) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    }),
  },
  Dimensions: {
    get: (which: "window" | "screen") => (which === "screen" ? mocks.screen : mocks.window),
  },
  Platform: {
    OS: "ios",
    get isPad() {
      return mocks.isPad;
    },
  },
}));
// The real createURL, configured as a development build with the dev scheme.
const expoLinking = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const packageJson = createRequire(import.meta.url).resolve("expo-linking/package.json");
  return {
    createURL: packageJson.replace(/package\.json$/, "build/createURL.js"),
    modulesCore: createRequire(packageJson).resolve("expo-modules-core"),
  };
});
vi.mock(expoLinking.modulesCore, () => ({
  Platform: { select: (options: { readonly ios?: unknown }) => options.ios },
}));
vi.mock("expo-constants", () => ({
  default: { executionEnvironment: "bare", expoConfig: { scheme: "t3code-dev" } },
  ExecutionEnvironment: { Bare: "bare", Standalone: "standalone", StoreClient: "storeClient" },
}));
vi.mock("expo/internal/bundle-origin", () => ({ getBundleOrigin: () => null }));
vi.mock("expo-linking", async () => ({
  ...(await import(expoLinking.createURL)),
  getInitialURL: () => mocks.getInitialURL(),
}));
vi.mock("../../../persistence/boot-snapshot", () => ({
  readBootSnapshotSync: () => mocks.bootSnapshot,
  updateBootSnapshot: mocks.updateBootSnapshot,
  flushBootSnapshotSync: mocks.flushBootSnapshotSync,
}));
vi.mock("../../../persistence/imperative", () => ({
  loadPreferences: () => mocks.loadPreferences(),
  registerWorkspaceSelectionEnvironmentClearedListener: () => () => {},
  savePreferencesPatch: (patch: unknown) => mocks.savePreferencesPatch(patch),
}));
// A full-screen iPad: the first layout metrics never come, and the launch must not wait for them.
vi.mock("../../../native/native-layout-metrics", () => ({
  currentNativeLayoutMetrics: () => null,
  firstNativeLayoutMetrics: () => new Promise(() => {}),
}));
vi.mock("../../../native/NativeWorkspaceColumns", () => ({
  NATIVE_METRICS_TIMEOUT_MS: 0,
  nativeWorkspaceColumnsSupportedFor: () => true,
}));
vi.mock("../../../lib/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/layout")>();
  return {
    ...actual,
    deriveLayout: ({ width }: { readonly width: number }) => ({
      variant: width >= 720 ? "expanded" : "compact",
      usesSplitView: width >= 600,
    }),
  };
});
// The environment catalog and the chat's snapshot have not loaded yet, as on a cold start.
vi.mock("../../../connection/catalog", () => ({
  environmentCatalog: {
    catalogValueAtom: {
      get isReady() {
        return mocks.catalogReady;
      },
    },
  },
}));
vi.mock("../../../state/presentation", () => ({
  environmentPresentations: {
    get presentationsAtom() {
      return mocks.presentations;
    },
  },
}));
vi.mock("../../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => {
      if (mocks.atomValues.has(atom)) return mocks.atomValues.get(atom);
      if (typeof atom === "object" && atom !== null && "read" in atom) {
        return {};
      }
      return atom;
    },
    set: (atom: unknown, value: unknown) => {
      mocks.atomValues.set(atom, value);
    },
  },
}));
vi.mock("../../../state/threads", () => ({
  environmentThreadShells: {},
  startOpeningEnvironmentThread: mocks.startOpeningEnvironmentThread,
  threadEnvironment: { snapshotAtom: () => undefined },
}));

import { EnvironmentId } from "@t3tools/contracts";

import {
  recordRemovedComposerDraftEnvironment,
  registerComposerDraftEnvironmentReader,
  resetRemovedComposerDraftEnvironmentsForTests,
} from "../../../state/new-task-draft-key";
import {
  newTaskFlowKey,
  pruneNewTaskFlowStates,
  updateNewTaskFlowState,
} from "../../threads/new-task-flow-state";
import {
  clearLiveWorkspaceSelectionsForEnvironment,
  currentWorkspaceSelections,
  hydrateWorkspaceSelections,
  launchURLNow,
  launchWorkspaceURL,
  readLaunchLink,
  recordWorkspaceSelections,
  resetWorkspaceSelectionStoreForTests,
} from "./workspace-selection-store";

beforeEach(() => {
  resetWorkspaceSelectionStoreForTests();
  resetRemovedComposerDraftEnvironmentsForTests();
  registerComposerDraftEnvironmentReader(null);
  mocks.atomValues.clear();
  mocks.isPad = true;
  mocks.window = { width: 1180, height: 820 };
  mocks.screen = { width: 1180, height: 820 };
  mocks.nativeLaunchURLNow = undefined;
  mocks.bootSnapshot = null;
  mocks.getInitialURL.mockReset().mockResolvedValue(null);
  mocks.loadPreferences.mockReset().mockResolvedValue({
    workspaceSelections: { threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID } },
  });
  mocks.startOpeningEnvironmentThread.mockReset();
  mocks.updateBootSnapshot.mockReset();
  mocks.flushBootSnapshotSync.mockReset();
  mocks.savePreferencesPatch.mockReset().mockResolvedValue(undefined);
  mocks.appStateListeners.clear();
  mocks.catalogReady = false;
  mocks.presentations = new Map();
});

describe("workspace-selection-store", () => {
  it("reopens a remembered chat whose id has reserved characters at that same chat", async () => {
    const url = await launchWorkspaceURL();
    expect(url).not.toBeNull();

    const state = getStateFromPath(url!.replace(/^t3code-dev:\/\//, ""), {
      screens: { Thread: "threads/:environmentId/:threadId" },
    });

    expect(state?.routes.at(-1)).toMatchObject({
      name: "Thread",
      params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
    });
    expect(mocks.startOpeningEnvironmentThread).toHaveBeenCalledTimes(1);
    expect(mocks.startOpeningEnvironmentThread).toHaveBeenCalledWith(ENVIRONMENT_ID, MCP_THREAD_ID);
  });

  it("starts opening the active iPad thread synchronously from boot snapshot without calling launchWorkspaceURL", () => {
    mocks.nativeLaunchURLNow = () => null;
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
        },
      },
    };

    void hydrateWorkspaceSelections();
    // Thread open must start immediately on the synchronous boot path, not wait for async URL resolution.
    expect(mocks.startOpeningEnvironmentThread).toHaveBeenCalledTimes(1);
    expect(mocks.startOpeningEnvironmentThread).toHaveBeenCalledWith(ENVIRONMENT_ID, MCP_THREAD_ID);

    const url = launchURLNow();
    expect(url).toBe(
      `t3code-dev:///threads/${encodeURIComponent(ENVIRONMENT_ID)}/${encodeURIComponent(MCP_THREAD_ID)}`,
    );
    // Deduplicated: calling launchURLNow does not trigger a second open for the same thread.
    expect(mocks.startOpeningEnvironmentThread).toHaveBeenCalledTimes(1);
  });

  it("ignores Expo dev-client bootstrap URLs from native launchURLNow so iPad synchronously reopens the remembered thread", async () => {
    mocks.nativeLaunchURLNow = () =>
      "exp+t3code://expo-development-client/?url=http%3A%2F%2F100.1.2.3%3A8081";
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
        },
      },
    };

    expect(launchURLNow()).toBe(
      `t3code-dev:///threads/${encodeURIComponent(ENVIRONMENT_ID)}/${encodeURIComponent(MCP_THREAD_ID)}`,
    );
    expect(await readLaunchLink()).toBeNull();
  });

  it("keeps real deep links asynchronous so launchURLNow defers to Linking", async () => {
    mocks.nativeLaunchURLNow = () => "t3code-dev:///threads/env-2/thread-9";
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
        },
      },
    };

    expect(launchURLNow()).toBeUndefined();
    expect(await readLaunchLink()).toBe("t3code-dev:///threads/env-2/thread-9");
  });

  it("answers the launch URL synchronously once the link and selections are read asynchronously", async () => {
    await readLaunchLink();
    expect(launchURLNow()).toBe(await launchWorkspaceURL());
    expect(mocks.startOpeningEnvironmentThread).toHaveBeenCalledTimes(1);
  });

  it("falls back to null when Linking.getInitialURL rejects", async () => {
    mocks.getInitialURL.mockRejectedValueOnce(new Error("linking failed"));
    expect(await readLaunchLink()).toBeNull();
    expect(launchURLNow()).toBe(
      `t3code-dev:///threads/${encodeURIComponent(ENVIRONMENT_ID)}/${encodeURIComponent(MCP_THREAD_ID)}`,
    );
  });

  it("does not eagerly open the remembered thread on compact phone windows", () => {
    mocks.isPad = false;
    mocks.window = { width: 393, height: 852 };
    mocks.screen = { width: 393, height: 852 };
    mocks.nativeLaunchURLNow = () => null;
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
        },
      },
    };

    void hydrateWorkspaceSelections();
    expect(mocks.startOpeningEnvironmentThread).not.toHaveBeenCalled();
    expect(launchURLNow()).toBeNull();
  });

  it("lets authoritative loadPreferences beat a stale bootSnapshot seed even after onReady records the boot route", async () => {
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: "stale-thread" },
          settings: "SettingsAppearance",
        },
      },
    };
    mocks.loadPreferences.mockResolvedValueOnce({
      workspaceSelections: {
        threads: { environmentId: ENVIRONMENT_ID, threadId: "fresh-thread" },
        settings: "SettingsKeyboard",
      },
    });

    const hydration = hydrateWorkspaceSelections();
    expect(currentWorkspaceSelections().threads?.threadId).toBe("stale-thread");
    // NavigationContainer onReady reports the boot-restored route before loadPreferences settles.
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [
        { key: "home-1", name: "Home" },
        {
          key: "thread-boot-1",
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId: "stale-thread" },
        },
      ],
      stale: false,
      type: "stack",
    });
    await hydration;

    expect(currentWorkspaceSelections()).toEqual({
      threads: { environmentId: ENVIRONMENT_ID, threadId: "fresh-thread" },
      settings: "SettingsKeyboard",
    });
  });

  it("preserves in-session user navigation over loadPreferences while taking authoritative values for other tabs", async () => {
    let resolvePreferences!: (value: {
      readonly workspaceSelections?: {
        readonly threads?: { readonly environmentId: string; readonly threadId: string };
        readonly settings?: string;
      };
    }) => void;
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: "stale-thread" },
          settings: "SettingsAppearance",
        },
      },
    };
    mocks.loadPreferences.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePreferences = resolve;
      }),
    );

    const hydration = hydrateWorkspaceSelections();
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [
        { key: "home-1", name: "Home" },
        {
          key: "thread-2",
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId: "user-picked-thread" },
        },
      ],
      stale: false,
      type: "stack",
    });

    resolvePreferences({
      workspaceSelections: {
        threads: { environmentId: ENVIRONMENT_ID, threadId: "db-thread" },
        settings: "SettingsKeyboard",
      },
    });
    await hydration;

    expect(currentWorkspaceSelections()).toEqual({
      threads: {
        environmentId: ENVIRONMENT_ID,
        threadId: "user-picked-thread",
        key: "thread-2",
      },
      settings: "SettingsKeyboard",
    });

    // Returning explicitly from B back to boot-seeded A while preferences are pending remembers A.
    resetWorkspaceSelectionStoreForTests();
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: "boot-thread" },
        },
      },
    };
    mocks.loadPreferences.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePreferences = resolve;
      }),
    );
    const secondHydration = hydrateWorkspaceSelections();
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [
        { key: "home-1", name: "Home" },
        {
          key: "thread-b",
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId: "other-thread" },
        },
      ],
      stale: false,
      type: "stack",
    });
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [
        { key: "home-1", name: "Home" },
        {
          key: "thread-a-return",
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId: "boot-thread" },
        },
      ],
      stale: false,
      type: "stack",
    });
    resolvePreferences({
      workspaceSelections: {
        threads: { environmentId: ENVIRONMENT_ID, threadId: "db-thread" },
      },
    });
    await secondHydration;
    expect(currentWorkspaceSelections().threads).toEqual({
      environmentId: ENVIRONMENT_ID,
      threadId: "boot-thread",
      key: "thread-a-return",
    });
  });

  it.each([
    { name: "another thread", threadId: "user-picked-thread" },
    { name: "the boot-seeded thread", threadId: "boot-thread" },
  ])("drops a draft left for $name before loadPreferences resolves", async ({ threadId }) => {
    let resolvePreferences!: (value: {
      readonly workspaceSelections?: {
        readonly threads?: { readonly environmentId: string; readonly threadId: string };
      };
    }) => void;
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: "boot-thread" },
        },
      },
    };
    mocks.loadPreferences.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePreferences = resolve;
      }),
    );
    const showThreadRoute = (key: string, params: object) =>
      recordWorkspaceSelections({
        index: 1,
        key: "stack",
        routeNames: ["Home", "Thread"],
        routes: [
          { key: "home-1", name: "Home" },
          { key, name: "Thread", params },
        ],
        stale: false,
        type: "stack",
      });

    const hydration = hydrateWorkspaceSelections();
    showThreadRoute("draft-1", {
      draft: { environmentId: ENVIRONMENT_ID, projectId: "project-1" },
    });
    showThreadRoute("thread-2", { environmentId: ENVIRONMENT_ID, threadId });
    resolvePreferences({
      workspaceSelections: {
        threads: { environmentId: ENVIRONMENT_ID, threadId: "db-thread" },
      },
    });
    await hydration;

    expect(currentWorkspaceSelections()).toEqual({
      threads: { environmentId: ENVIRONMENT_ID, threadId, key: "thread-2" },
    });
  });

  it("clears removed-environment selections from live state and prevents in-flight hydration from restoring them", async () => {
    let resolvePreferences!: (value: {
      readonly workspaceSelections?: {
        readonly threads?: { readonly environmentId: string; readonly threadId: string };
        readonly settings?: string;
      };
    }) => void;
    mocks.loadPreferences.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePreferences = resolve;
      }),
    );

    const hydration = hydrateWorkspaceSelections();
    clearLiveWorkspaceSelectionsForEnvironment(ENVIRONMENT_ID);

    resolvePreferences({
      workspaceSelections: {
        threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
        settings: "SettingsAppearance",
      },
    });
    await hydration;

    expect(currentWorkspaceSelections()).toEqual({
      settings: "SettingsAppearance",
    });
    expect(mocks.startOpeningEnvironmentThread).not.toHaveBeenCalled();
    expect(mocks.updateBootSnapshot).toHaveBeenCalledWith({
      preferences: {
        workspaceSelections: { settings: "SettingsAppearance" },
      },
    });
  });

  it("ignores underlying routes for a removed environment until re-registered and preserves unsaved settings changes", async () => {
    mocks.catalogReady = true;
    mocks.presentations = new Map([[ENVIRONMENT_ID, {}]]);
    mocks.loadPreferences.mockResolvedValueOnce({
      workspaceSelections: {
        threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
        settings: "SettingsAppearance",
      },
    });
    await hydrateWorkspaceSelections();

    // User changes Settings page (unsaved in SQLite preferences yet).
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Settings", "SettingsKeyboard"],
      routes: [
        { key: "settings-1", name: "Settings" },
        { key: "settings-kb", name: "SettingsKeyboard" },
      ],
      stale: false,
      type: "stack",
    });
    mocks.updateBootSnapshot.mockClear();

    // User removes the environment from a sheet opened over its thread.
    mocks.presentations = new Map();
    clearLiveWorkspaceSelectionsForEnvironment(ENVIRONMENT_ID);

    // Closing the sheet reports the underlying Thread route; it must be skipped.
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [
        { key: "home-1", name: "Home" },
        {
          key: "thread-1",
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
        },
      ],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threads).toBeUndefined();
    expect(mocks.updateBootSnapshot).not.toHaveBeenCalled();

    // Backgrounding must still persist the unsaved Settings page change.
    for (const listener of mocks.appStateListeners) listener("background");
    expect(mocks.savePreferencesPatch).toHaveBeenCalledWith({
      workspaceSelections: {
        settings: "SettingsKeyboard",
        settingsKey: "settings-kb",
      },
    });

    // Re-registering the environment allows recording routes for it again.
    mocks.presentations = new Map([[ENVIRONMENT_ID, {}]]);
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [
        { key: "home-1", name: "Home" },
        {
          key: "thread-2",
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId: "new-thread" },
        },
      ],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threads).toEqual({
      environmentId: ENVIRONMENT_ID,
      threadId: "new-thread",
      key: "thread-2",
    });
  });

  it("clears and skips draft thread routes whose params.draft.environmentId matches a removed environment", () => {
    mocks.catalogReady = true;
    mocks.presentations = new Map([[ENVIRONMENT_ID, {}]]);

    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [
        { key: "home-1", name: "Home" },
        {
          key: "draft-1",
          name: "Thread",
          params: { draft: { environmentId: ENVIRONMENT_ID, projectId: "project-1" } },
        },
      ],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threadsDraft?.key).toBe("draft-1");

    mocks.presentations = new Map();
    clearLiveWorkspaceSelectionsForEnvironment(ENVIRONMENT_ID);
    expect(currentWorkspaceSelections().threadsDraft).toBeUndefined();

    mocks.updateBootSnapshot.mockClear();
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [
        { key: "home-1", name: "Home" },
        {
          key: "draft-1",
          name: "Thread",
          params: { draft: { environmentId: ENVIRONMENT_ID, projectId: "project-1" } },
        },
      ],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threadsDraft).toBeUndefined();
    expect(mocks.updateBootSnapshot).not.toHaveBeenCalled();
  });

  it("clears and skips draftId-only routes (Ask about PR) after their environment is removed", () => {
    const draftId = "new-task:ask-pr-42";
    const liveDraftEnvironments = new Map<string, string>([[draftId, ENVIRONMENT_ID]]);
    registerComposerDraftEnvironmentReader((key) => liveDraftEnvironments.get(key));

    mocks.catalogReady = true;
    mocks.presentations = new Map([[ENVIRONMENT_ID, {}]]);

    const askPrRoute = {
      key: "draft-pr-1",
      name: "Thread",
      params: { draft: { draftId, title: "Ask about #42" } },
    };
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [{ key: "home-1", name: "Home" }, askPrRoute],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threadsDraft?.key).toBe("draft-pr-1");

    // Simulate clearComposerDraftsEnvironment running first and deleting the live draft.
    recordRemovedComposerDraftEnvironment(draftId, ENVIRONMENT_ID);
    liveDraftEnvironments.delete(draftId);
    mocks.presentations = new Map();
    clearLiveWorkspaceSelectionsForEnvironment(ENVIRONMENT_ID);
    expect(currentWorkspaceSelections().threadsDraft).toBeUndefined();

    // Closing an overlay over that draft route must not re-record it.
    mocks.updateBootSnapshot.mockClear();
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [{ key: "home-1", name: "Home" }, askPrRoute],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threadsDraft).toBeUndefined();
    expect(mocks.updateBootSnapshot).not.toHaveBeenCalled();
  });

  it("uses the bound composer draft environment when a draft switches from A to B", () => {
    const ENV_B = "environment-2";
    const draftKey = "new-task:retargeted-1";
    const liveDraftEnvironments = new Map<string, string>([[draftKey, ENV_B]]);
    registerComposerDraftEnvironmentReader((key) => liveDraftEnvironments.get(key));

    mocks.catalogReady = true;
    mocks.presentations = new Map([
      [ENVIRONMENT_ID, {}],
      [ENV_B, {}],
    ]);

    const draftRoute = {
      key: "draft-switched-1",
      name: "Thread",
      params: { draft: { environmentId: ENVIRONMENT_ID, projectId: "project-a" } },
    };
    const flowKey = newTaskFlowKey(draftRoute)!;
    updateNewTaskFlowState(flowKey, {
      draftKey,
      environmentId: EnvironmentId.make(ENV_B),
    });

    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [{ key: "home-1", name: "Home" }, draftRoute],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threadsDraft?.key).toBe("draft-switched-1");

    // Removing A must keep the draft because its bound composer draft belongs to B.
    mocks.presentations = new Map([[ENV_B, {}]]);
    clearLiveWorkspaceSelectionsForEnvironment(ENVIRONMENT_ID);
    expect(currentWorkspaceSelections().threadsDraft?.key).toBe("draft-switched-1");

    // Recording the route again with stale A route params must still keep the B-owned draft.
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [{ key: "home-1", name: "Home" }, draftRoute],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threadsDraft?.key).toBe("draft-switched-1");

    // Removing B clears and filters the draft route.
    recordRemovedComposerDraftEnvironment(draftKey, ENV_B);
    liveDraftEnvironments.delete(draftKey);
    mocks.presentations = new Map();
    clearLiveWorkspaceSelectionsForEnvironment(ENV_B);
    expect(currentWorkspaceSelections().threadsDraft).toBeUndefined();

    mocks.updateBootSnapshot.mockClear();
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [{ key: "home-1", name: "Home" }, draftRoute],
      stale: false,
      type: "stack",
    });
    expect(currentWorkspaceSelections().threadsDraft).toBeUndefined();
    expect(mocks.updateBootSnapshot).not.toHaveBeenCalled();
  });

  it("preserves retargeted draft ownership across workspace tab switches that prune the flow", () => {
    const ENV_B = "environment-2";
    const draftKey = "new-task:retargeted-tab-switch";
    const liveDraftEnvironments = new Map<string, string>([[draftKey, ENV_B]]);
    registerComposerDraftEnvironmentReader((key) => liveDraftEnvironments.get(key));

    mocks.catalogReady = true;
    mocks.presentations = new Map([
      [ENVIRONMENT_ID, {}],
      [ENV_B, {}],
    ]);

    const draftRoute = {
      key: "draft-tab-switch-1",
      name: "Thread",
      params: { draft: { environmentId: ENVIRONMENT_ID, projectId: "project-a" } },
    };
    recordWorkspaceSelections({
      index: 1,
      key: "stack",
      routeNames: ["Home", "Thread"],
      routes: [{ key: "home-1", name: "Home" }, draftRoute],
      stale: false,
      type: "stack",
    });

    // User retargets the draft from A to B.
    const flowKey = newTaskFlowKey(draftRoute)!;
    updateNewTaskFlowState(flowKey, {
      draftKey,
      environmentId: EnvironmentId.make(ENV_B),
    });

    // User switches to Settings on iPad: the workspace still remembers threadsDraft,
    // while navigation prunes the draft route's flow state.
    const settingsState = {
      index: 2,
      key: "stack",
      routeNames: ["Home", "Settings", "SettingsEnvironments"],
      routes: [
        { key: "home-1", name: "Home" },
        { key: "settings-1", name: "Settings" },
        { key: "settings-envs-1", name: "SettingsEnvironments" },
      ],
      stale: false as const,
      type: "stack" as const,
    };
    recordWorkspaceSelections(settingsState);
    pruneNewTaskFlowStates(settingsState);

    // Case 1: Removing A must keep B's remembered draft even though route params still name A.
    mocks.presentations = new Map([[ENV_B, {}]]);
    clearLiveWorkspaceSelectionsForEnvironment(ENVIRONMENT_ID);
    expect(currentWorkspaceSelections().threadsDraft?.key).toBe("draft-tab-switch-1");

    // Case 2: Removing B must clear B's remembered draft even after the flow was pruned.
    recordRemovedComposerDraftEnvironment(draftKey, ENV_B);
    liveDraftEnvironments.delete(draftKey);
    mocks.presentations = new Map();
    clearLiveWorkspaceSelectionsForEnvironment(ENV_B);
    expect(currentWorkspaceSelections().threadsDraft).toBeUndefined();
  });

  it("strips removed environments from the sync boot seed and clears stale boot selections when preferences have none", async () => {
    mocks.bootSnapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
        },
      },
    };
    mocks.loadPreferences.mockResolvedValue({});

    // Environment removed before hydration starts: sync seed must not reopen its thread.
    clearLiveWorkspaceSelectionsForEnvironment(ENVIRONMENT_ID);
    await hydrateWorkspaceSelections();

    expect(mocks.startOpeningEnvironmentThread).not.toHaveBeenCalled();
    expect(currentWorkspaceSelections()).toEqual({});
    expect(mocks.updateBootSnapshot).toHaveBeenCalledWith({
      preferences: { workspaceSelections: {} },
    });
  });
});
