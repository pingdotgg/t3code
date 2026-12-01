import * as Linking from "expo-linking";
import * as NodeModule from "node:module";
import { expect, it, vi } from "vite-plus/test";

const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};

const ENVIRONMENT_ID = "environment-1";
const MCP_THREAD_ID = "mcp:7b5c0f3e-2a41-4c8e-9d6b-1f2e3a4b5c6d";

vi.mock("react-native", () => ({
  AppState: { addEventListener: vi.fn() },
  Dimensions: { get: () => ({ width: 1180, height: 820 }) },
  Platform: { OS: "android" },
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
  getInitialURL: vi.fn<() => Promise<string | null>>(),
}));
const persistence = vi.hoisted(() => ({
  savePreferencesPatch: vi.fn<(patch: unknown) => Promise<void>>(async () => undefined),
}));
vi.mock("../../../persistence/imperative", () => ({
  loadPreferences: async () => ({
    workspaceSelections: {
      threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
      threadOpen: true,
    },
  }),
  savePreferencesPatch: persistence.savePreferencesPatch,
}));
vi.mock("../../../native/native-layout-metrics", () => ({
  currentNativeLayoutMetrics: () => null,
  firstNativeLayoutMetrics: async () => null,
}));
vi.mock("../../../native/NativeWorkspaceColumns", () => ({
  NATIVE_METRICS_TIMEOUT_MS: 0,
  nativeWorkspaceColumnsSupportedFor: () => true,
}));
vi.mock("../../../lib/layout", () => ({ deriveLayout: () => ({ usesSplitView: true }) }));
// The environment catalog and the chat's snapshot have not loaded yet, as on a cold start.
vi.mock("../../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: { isReady: false } },
}));
vi.mock("../../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("../../../state/atom-registry", () => ({
  appAtomRegistry: { get: (atom: unknown) => atom },
}));
vi.mock("../../../state/threads", () => ({
  environmentThreadShells: {},
  startOpeningEnvironmentThread: vi.fn(),
  threadEnvironment: { snapshotAtom: () => undefined },
}));

import {
  currentWorkspaceSelections,
  launchWorkspaceURL,
  recordWorkspaceSelections,
  shouldReopenWorkspaceThread,
} from "./workspace-selection-store";

it.each([null, "t3code-dev://expo-development-client/?url=http%3A%2F%2F10.0.2.2%3A8081"])(
  "restores the same open Android thread after launch with %s",
  async (initialUrl) => {
    vi.mocked(Linking.getInitialURL).mockResolvedValueOnce(initialUrl);
    const url = await launchWorkspaceURL(false);
    expect(url).not.toBeNull();

    const state = getStateFromPath(url!.replace(/^t3code-dev:\/\//, ""), {
      screens: { Thread: "threads/:environmentId/:threadId" },
    });

    expect(state?.routes.at(-1)).toMatchObject({
      name: "Thread",
      params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
    });
  },
);

it("opens a requested thread link even when another thread was saved", async () => {
  const initialUrl = "t3code-dev://threads/environment-1/requested-thread";
  vi.mocked(Linking.getInitialURL).mockResolvedValueOnce(initialUrl);
  expect(await launchWorkspaceURL(false)).toBe(initialUrl);
});

it("decides when to reopen a saved thread across compact Android and iOS split-view launches", () => {
  expect(
    shouldReopenWorkspaceThread({ platform: "android", hasColumns: false, threadOpen: true }),
  ).toBe(true);
  expect(
    shouldReopenWorkspaceThread({ platform: "android", hasColumns: false, threadOpen: false }),
  ).toBe(false);
  expect(
    shouldReopenWorkspaceThread({ platform: "android", hasColumns: false, threadOpen: undefined }),
  ).toBe(false);
  expect(
    shouldReopenWorkspaceThread({ platform: "ios", hasColumns: true, threadOpen: false }),
  ).toBe(true);
  expect(
    shouldReopenWorkspaceThread({ platform: "ios", hasColumns: false, threadOpen: true }),
  ).toBe(true);
  expect(
    shouldReopenWorkspaceThread({ platform: "ios", hasColumns: false, threadOpen: false }),
  ).toBe(false);
});

it("records threadOpen only when a saved thread is the active workspace route", () => {
  recordWorkspaceSelections({
    index: 1,
    key: "root",
    routeNames: ["Home", "Thread"],
    routes: [
      { key: "home", name: "Home" },
      {
        key: "thread-1",
        name: "Thread",
        params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
      },
    ],
    stale: false,
    type: "stack",
  });
  expect(currentWorkspaceSelections().threadOpen).toBe(true);

  recordWorkspaceSelections({
    index: 0,
    key: "root",
    routeNames: ["Home", "Thread"],
    routes: [{ key: "home", name: "Home" }],
    stale: false,
    type: "stack",
  });
  expect(currentWorkspaceSelections().threadOpen).toBe(false);
  expect(currentWorkspaceSelections().threads).toMatchObject({
    environmentId: ENVIRONMENT_ID,
    threadId: MCP_THREAD_ID,
  });
});

it("saves a thread opened by a launch link before the saved selections finish loading", async () => {
  vi.resetModules();
  const store = await import("./workspace-selection-store");
  persistence.savePreferencesPatch.mockClear();

  store.recordWorkspaceSelections({
    index: 1,
    key: "root",
    routeNames: ["Home", "Thread"],
    routes: [
      { key: "home", name: "Home" },
      {
        key: "thread-linked",
        name: "Thread",
        params: { environmentId: ENVIRONMENT_ID, threadId: "linked-thread" },
      },
    ],
    stale: false,
    type: "stack",
  });
  expect(persistence.savePreferencesPatch).not.toHaveBeenCalled();

  await store.hydrateWorkspaceSelections();

  expect(persistence.savePreferencesPatch).toHaveBeenLastCalledWith({
    workspaceSelections: expect.objectContaining({
      threads: expect.objectContaining({
        environmentId: ENVIRONMENT_ID,
        threadId: "linked-thread",
      }),
      threadOpen: true,
    }),
  });
});
