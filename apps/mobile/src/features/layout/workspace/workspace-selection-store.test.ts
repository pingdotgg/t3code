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
  Platform: { OS: "ios" },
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
vi.mock("expo-linking", () => import(expoLinking.createURL));
vi.mock("../../../persistence/imperative", () => ({
  loadPreferences: async () => ({
    workspaceSelections: { threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID } },
  }),
  savePreferencesPatch: async () => undefined,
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
// The environment catalog has not loaded yet, as on a cold start.
vi.mock("../../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: { isReady: false } },
}));
vi.mock("../../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("../../../state/atom-registry", () => ({
  appAtomRegistry: { get: (atom: unknown) => atom },
}));
// The shell has loaded without a row for the chat: it leaves an idle subagent out.
vi.mock("../../../state/shell", () => ({
  environmentShell: { stateValueAtom: () => ({ removedAt: new Map() }) },
}));
vi.mock("../../../state/threads", () => ({
  environmentThreadShells: { environmentThreadIndexAtom: () => new Map() },
  startOpeningEnvironmentThread: vi.fn(),
}));

import { launchWorkspaceURL, workspaceCoveredByRoute } from "./workspace-selection-store";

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

it("counts a sheet over the workspace as covering it, and a pushed page as not", () => {
  const navigation = (...names: string[]) => ({
    dispatch: () => {},
    getParent: () => undefined,
    getState: () => ({
      key: "root",
      type: "stack",
      stale: false as const,
      index: names.length - 1,
      routeNames: names,
      routes: names.map((name) => ({ key: name, name })),
    }),
  });

  expect(workspaceCoveredByRoute(navigation("Home", "Thread", "ThreadAgents"))).toBe(true);
  expect(workspaceCoveredByRoute(navigation("Home", "Thread", "ThreadFiles"))).toBe(false);
  // A thread opened from a sheet is the screen on top, not a covered one.
  expect(workspaceCoveredByRoute(navigation("Home", "Thread", "ThreadAgents", "Thread"))).toBe(
    false,
  );
});
