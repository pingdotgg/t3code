import * as NodeModule from "node:module";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};

const ENVIRONMENT_ID = "environment-1";
const MCP_THREAD_ID = "mcp:7b5c0f3e-2a41-4c8e-9d6b-1f2e3a4b5c6d";

interface WorkspaceSelections {
  readonly threads?: { readonly environmentId: string; readonly threadId: string };
  readonly settings?: string;
}

const mocks = vi.hoisted(() => ({
  bootSnapshot: null as {
    readonly preferences?: { readonly workspaceSelections?: WorkspaceSelections };
  } | null,
  loadPreferences: vi.fn<() => Promise<{ readonly workspaceSelections?: WorkspaceSelections }>>(),
  atomValues: new Map<unknown, unknown>(),
}));

vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("react-native", () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: () => {} })) },
  Dimensions: { get: () => ({ width: 1180, height: 820 }) },
  Platform: { OS: "ios", isPad: true },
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
  getInitialURL: async () => null,
}));
vi.mock("../../../persistence/boot-snapshot", () => ({
  readBootSnapshotSync: () => mocks.bootSnapshot,
  updateBootSnapshot: vi.fn(),
  flushBootSnapshotSync: vi.fn(),
}));
vi.mock("../../../persistence/imperative", () => ({
  loadPreferences: () => mocks.loadPreferences(),
  registerWorkspaceSelectionEnvironmentClearedListener: () => () => {},
  savePreferencesPatch: async () => undefined,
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
    deriveLayout: () => ({ variant: "expanded", usesSplitView: true }),
  };
});
// The environment catalog has not loaded yet, as on a cold start.
vi.mock("../../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: { isReady: false } },
}));
vi.mock("../../../state/presentation", () => ({ environmentPresentations: {} }));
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
// The shell has loaded without a row for the chat: it leaves an idle subagent out.
vi.mock("../../../state/shell", () => ({
  environmentShell: { stateValueAtom: () => ({ removedAt: new Map() }) },
}));
vi.mock("../../../state/threads", () => ({
  environmentThreadShells: { environmentThreadIndexAtom: () => new Map() },
  startOpeningEnvironmentThread: vi.fn(),
}));

import {
  currentWorkspaceSelections,
  hydrateWorkspaceSelections,
  launchWorkspaceURL,
  recordWorkspaceSelections,
  resetWorkspaceSelectionStoreForTests,
} from "./workspace-selection-store";

beforeEach(() => {
  resetWorkspaceSelectionStoreForTests();
  mocks.atomValues.clear();
  mocks.bootSnapshot = null;
  mocks.loadPreferences.mockReset().mockResolvedValue({
    workspaceSelections: { threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID } },
  });
});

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
