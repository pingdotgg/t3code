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
const metricsFixture = vi.hoisted(() => ({
  byWindow: new Map<number, { width: number; height: number } | null>(),
  firstByWindow: new Map<number, { width: number; height: number } | null>(),
}));
vi.mock("../../../native/native-layout-metrics", () => ({
  currentNativeLayoutMetrics: (windowId?: number | null) =>
    windowId === undefined || windowId === null
      ? null
      : (metricsFixture.byWindow.get(windowId) ?? null),
  firstNativeLayoutMetrics: async (windowId: number) =>
    metricsFixture.firstByWindow.get(windowId) ?? null,
}));
vi.mock("../../../native/NativeWorkspaceColumns", () => ({
  NATIVE_METRICS_TIMEOUT_MS: 0,
  nativeWorkspaceColumnsSupportedFor: () => true,
}));
vi.mock("../../../lib/layout", () => ({
  deriveLayout: ({ width }: { readonly width: number }) => ({ usesSplitView: width >= 900 }),
}));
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

import { activateAppWindow, allocateAppWindowId, closeAppWindow } from "../../../lib/appWindows";
import {
  currentWorkspaceSelections,
  launchWorkspaceURL,
  recordWorkspaceSelections,
  settingsLinkPage,
} from "./workspace-selection-store";

it("reopens a remembered chat whose id has reserved characters at that same chat", async () => {
  const windowId = allocateAppWindowId();
  const url = await launchWorkspaceURL(windowId);
  expect(url).not.toBeNull();

  const state = getStateFromPath(url!.replace(/^t3code-dev:\/\//, ""), {
    screens: { Thread: "threads/:environmentId/:threadId" },
  });

  expect(state?.routes.at(-1)).toMatchObject({
    name: "Thread",
    params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
  });
});

it("keeps in-session selections separate per window and respects each window's latest layout", async () => {
  const winA = allocateAppWindowId();
  const winB = allocateAppWindowId();
  activateAppWindow(winA);
  activateAppWindow(winB);
  metricsFixture.byWindow.set(winA, { width: 1180, height: 820 });
  metricsFixture.byWindow.set(winB, null);

  recordWorkspaceSelections(
    {
      index: 1,
      routes: [
        { key: "home-a", name: "Home" },
        {
          key: "thread-a",
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId: "t-a" },
        },
      ],
    } as never,
    winA,
  );
  recordWorkspaceSelections(
    {
      index: 1,
      routes: [
        { key: "home-b", name: "Home" },
        {
          key: "thread-b",
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId: "t-b" },
        },
      ],
    } as never,
    winB,
  );

  expect(currentWorkspaceSelections(winA).threads?.threadId).toBe("t-a");
  expect(currentWorkspaceSelections(winB).threads?.threadId).toBe("t-b");

  // Unknown dimensions in a multi-window session must not borrow shared wide dimensions.
  expect(await launchWorkspaceURL(winB)).toBeNull();
  expect(settingsLinkPage(winB)).toBeUndefined();

  // Resizing compact during hydration skips reopening even if the initial measurement was wide.
  metricsFixture.firstByWindow.set(winB, { width: 1180, height: 820 });
  metricsFixture.byWindow.set(winB, { width: 420, height: 820 });
  expect(await launchWorkspaceURL(winB)).toBeNull();

  // A third window seeded after persistence inherits the latest chat without route keys.
  const winC = allocateAppWindowId();
  expect(currentWorkspaceSelections(winC).threads).toEqual({
    environmentId: ENVIRONMENT_ID,
    threadId: "t-b",
  });

  closeAppWindow(winB);
  closeAppWindow(winA);
});
