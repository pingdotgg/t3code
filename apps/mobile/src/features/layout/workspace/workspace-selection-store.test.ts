import * as NodeModule from "node:module";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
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
const mockRegistry = new Map<unknown, unknown>();
vi.mock("../../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => (mockRegistry.has(atom) ? mockRegistry.get(atom) : atom),
    set: (atom: unknown, value: unknown) => {
      mockRegistry.set(atom, value);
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
  forgetWorkspaceThread,
  lastOpenedThreadKeyAtom,
  launchWorkspaceURL,
  recordWorkspaceSelections,
} from "./workspace-selection-store";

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

it("remembers the last opened thread across returning to Home and ignores drafts and sheets", () => {
  mockRegistry.clear();
  const makeState = (routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>) =>
    ({
      index: routes.length - 1,
      key: "stack",
      routeNames: [],
      routes: routes.map((route, index) => ({ key: `${route.name}-${index}`, ...route })),
      stale: false,
      type: "stack",
    }) as Parameters<typeof recordWorkspaceSelections>[0];

  recordWorkspaceSelections(makeState([{ name: "Home" }]));
  expect(mockRegistry.get(lastOpenedThreadKeyAtom)).toBeUndefined();

  recordWorkspaceSelections(
    makeState([
      { name: "Home" },
      { name: "Thread", params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID } },
    ]),
  );
  expect(mockRegistry.get(lastOpenedThreadKeyAtom)).toBe(`${ENVIRONMENT_ID}:${MCP_THREAD_ID}`);

  // Returning to Home preserves the last opened thread so the list row stays highlighted.
  recordWorkspaceSelections(makeState([{ name: "Home" }]));
  expect(mockRegistry.get(lastOpenedThreadKeyAtom)).toBe(`${ENVIRONMENT_ID}:${MCP_THREAD_ID}`);

  // Opening a new-task draft or a row action sheet does not overwrite the last opened thread.
  recordWorkspaceSelections(
    makeState([{ name: "Home" }, { name: "Thread", params: { draft: { requestId: "draft-1" } } }]),
  );
  recordWorkspaceSelections(
    makeState([
      { name: "Home" },
      {
        name: "ThreadGuestShare",
        params: { environmentId: ENVIRONMENT_ID, threadId: "other-thread" },
      },
    ]),
  );
  expect(mockRegistry.get(lastOpenedThreadKeyAtom)).toBe(`${ENVIRONMENT_ID}:${MCP_THREAD_ID}`);

  // Opening a different thread updates the remembered key.
  recordWorkspaceSelections(
    makeState([
      { name: "Home" },
      { name: "Thread", params: { environmentId: ENVIRONMENT_ID, threadId: "thread-2" } },
    ]),
  );
  expect(mockRegistry.get(lastOpenedThreadKeyAtom)).toBe(`${ENVIRONMENT_ID}:thread-2`);

  // Forgetting a different thread keeps the remembered key; forgetting the matching one clears it.
  forgetWorkspaceThread(EnvironmentId.make(ENVIRONMENT_ID), ThreadId.make(MCP_THREAD_ID));
  expect(mockRegistry.get(lastOpenedThreadKeyAtom)).toBe(`${ENVIRONMENT_ID}:thread-2`);
  forgetWorkspaceThread(EnvironmentId.make(ENVIRONMENT_ID), ThreadId.make("thread-2"));
  expect(mockRegistry.get(lastOpenedThreadKeyAtom)).toBeNull();
});
