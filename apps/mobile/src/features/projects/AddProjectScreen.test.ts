import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { workspaceDetailRouter } from "../layout/workspace/workspace-detail-selection";
import type { NavigationState } from "@react-navigation/native";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  FilesystemBrowseError,
  FilesystemCreateDirectoryError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, Children, createElement, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  scopes: new Set<string>(),
  baseDirectory: "",
  projects: [] as string[],
  existingProjects: [] as {
    environmentId: string;
    id: string;
    title: string;
    workspaceRoot: string;
    repositoryIdentity?: { canonicalKey: string };
  }[],
  cloneDestinations: [] as string[],
  createResult: null as Promise<unknown> | null,
  createNewResult: null as Promise<unknown> | null,
  createNewCalls: [] as unknown[],
  /** Folder names listed under a browsed directory, or the error browsing it fails with. */
  browse: {} as Record<string, readonly string[] | Error>,
  browseLoad: null as Promise<unknown> | null,
  browseRequests: [] as string[],
  createDirectory: vi.fn(),
  prompt: vi.fn(),
  /** New-project roots of hosts other than "environment". */
  otherNewProjectsRoots: {} as Record<string, string>,
  startCloneResult: null as Promise<unknown> | null,
  lookupRepository: vi.fn(),
  connectionStates: {} as Record<string, EnvironmentConnectionPhase>,
  newProjectsRoot: null as string | null,
  waitForProject: vi.fn(),
  dispatch: vi.fn(),
  alert: vi.fn(),
  dismissKeyboard: vi.fn(),
  /** What Android's Back does while the browser has something to fold away. */
  hardwareBack: null as (() => boolean) | null,
  navigationState: undefined as NavigationState | undefined,
  environments: [{ environmentId: "environment", environmentLabel: "Environment" }],
  /** Capabilities every mocked host advertises. */
  capabilities: { filesystemCreateDirectory: true, newProjectParentPath: true } as Record<
    string,
    boolean
  >,
  /** The OS every mocked host reports. */
  os: "linux",
  /** The host's filesystem.places answer. */
  places: null as null | {
    homePath: string;
    places: { id: string; label: string; path: string; kind: string; group: string }[];
  },
  /** filesystem.searchDirectories answers by query, and the requests made. */
  searchResults: {} as Record<
    string,
    { entries: { name: string; fullPath: string; relativePath: string }[]; truncated: boolean }
  >,
  searchRequests: [] as { rootPath: string; query: string }[],
}));

// Mocked UI primitives render a DOM node that keeps their props, so a mounted screen's rows,
// buttons and inputs can be read and pressed without a native renderer.
const hosts = vi.hoisted(() => ({
  component:
    (react: typeof import("react"), name: string) =>
    (props: { readonly children?: import("react").ReactNode }) =>
      react.createElement(
        "div",
        {
          "data-host": name,
          ref: (node: HTMLElement | null) => {
            if (node) Object.assign(node, { hostProps: props });
          },
        },
        props.children,
      ),
}));

function loadRouters() {
  const requireNavigation = NodeModule.createRequire(
    NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  );
  return requireNavigation("@react-navigation/routers") as {
    StackRouter: typeof import("@react-navigation/native").StackRouter;
    StackActions: typeof import("@react-navigation/native").StackActions;
    CommonActions: typeof import("@react-navigation/native").CommonActions;
  };
}

vi.mock("../layout/workspace/useSelectWorkspaceDetail", async () => {
  const { selectWorkspaceDetail } = await import("../layout/workspace/workspace-detail-selection");
  return {
    useSelectWorkspaceDetail: () => (detail: Parameters<typeof selectWorkspaceDetail>[0]) =>
      state.dispatch(selectWorkspaceDetail(detail)),
  };
});
vi.mock("../../native/StackHeader", () => ({
  nativeHeaderScrollEdgeEffects: () => undefined,
}));
vi.mock("../../components/ui/NavigationRow", async () => ({
  NavigationRow: hosts.component(await import("react"), "NavigationRow"),
}));
vi.mock("../../components/ui/Button", async () => ({
  Button: hosts.component(await import("react"), "Button"),
}));
vi.mock("../../components/ui/ScreenScrollView", async () => ({
  ScreenScrollView: hosts.component(await import("react"), "ScrollView"),
}));
vi.mock("../settings/components/SettingsScreen", async () => ({
  SettingsScreen: hosts.component(await import("react"), "SettingsScreen"),
}));
vi.mock("../../components/ui/ThemedSwitch", async () => ({
  ThemedSwitch: hosts.component(await import("react"), "Switch"),
}));
vi.mock("react-native", async () => {
  const react = await import("react");
  return {
    Platform: { OS: "ios" },
    ActivityIndicator: hosts.component(react, "ActivityIndicator"),
    Alert: { alert: state.alert, prompt: state.prompt },
    Keyboard: { dismiss: state.dismissKeyboard },
    Pressable: hosts.component(react, "Pressable"),
    ScrollView: hosts.component(react, "ScrollView"),
    View: hosts.component(react, "View"),
  };
});
vi.mock("@react-navigation/native", () => ({
  useRoute: () => state.navigationState?.routes[state.navigationState.index],
  useNavigation: () => ({
    dispatch: state.dispatch,
    getState: () =>
      state.navigationState ?? {
        index: 4,
        routes: [
          { key: "home", name: "Home" },
          { key: "draft", name: "Thread", params: { draft: {} } },
          { key: "picker", name: "NewTaskProject" },
          { key: "add", name: "AddProject" },
          { key: "local", name: "AddProjectLocal" },
        ],
      },
  }),
  CommonActions: { reset: (input: unknown) => input },
  StackActions: {
    push: (name: string, params: unknown) => ({ type: "PUSH", payload: { name, params } }),
  },
}));
vi.mock("../../lib/backHandler", () => ({
  useHardwareBack: (active: boolean, onBack: () => boolean) => {
    state.hardwareBack = active ? onBack : null;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("../../components/ui/AppSymbol", async () => ({
  SymbolView: hosts.component(await import("react"), "SymbolView"),
}));
vi.mock("../../components/ui/AppText", async () => {
  const react = await import("react");
  return {
    AppText: hosts.component(react, "Text"),
    AppTextInput: hosts.component(react, "TextInput"),
  };
});
vi.mock("../../components/EnvironmentMachineSymbol", async () => ({
  EnvironmentMachineSymbol: hosts.component(await import("react"), "EnvironmentMachineSymbol"),
}));
vi.mock("../../components/ui/ErrorBanner", async () => ({
  ErrorBanner: hosts.component(await import("react"), "ErrorBanner"),
}));
vi.mock("./SourceControlIcon", async () => ({
  SourceControlIcon: hosts.component(await import("react"), "SourceControlIcon"),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "project" }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_environmentId: string, scope: string) => state.scopes.has(scope),
  readEnvironmentScope: (_environmentId: string, scope: string) => state.scopes.has(scope),
  environmentSession: {
    sessionStateAtom: (environmentId: string) => ({ kind: "session", environmentId }),
  },
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => state.existingProjects,
  waitForProject: state.waitForProject,
  useServerConfigs: () =>
    new Map([
      [
        "environment",
        {
          environment: { platform: { os: state.os }, capabilities: state.capabilities },
          newProjectsRoot: state.newProjectsRoot,
          settings: { addProjectBaseDirectory: state.baseDirectory },
        },
      ],
      ...Object.entries(state.otherNewProjectsRoots).map(
        ([environmentId, newProjectsRoot]) =>
          [
            environmentId,
            {
              environment: { platform: { os: state.os }, capabilities: state.capabilities },
              newProjectsRoot,
              settings: { addProjectBaseDirectory: "" },
            },
          ] as const,
      ),
    ]),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteEnvironmentRuntime: () => ({ connectionState: "connected" }),
  useRemoteConnectionStatus: () => ({
    connectedEnvironments: state.environments.map((environment) => ({
      environmentId: environment.environmentId,
      connectionState: state.connectionStates[environment.environmentId] ?? "connected",
    })),
  }),
  useSavedRemoteConnections: () => ({
    savedConnectionsById: Object.fromEntries(
      state.environments.map((environment) => [environment.environmentId, environment]),
    ),
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
// Only filesystem.browse of `~` answers, with the host's home as its parentPath.
vi.mock("../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner:
    () =>
    ({ input }: { input?: { partialPath?: string; repository?: string } }) =>
      input?.repository
        ? state.lookupRepository(input.repository)
        : (state.browseLoad ?? Promise.resolve()).then(() =>
            input?.partialPath === "~"
              ? AsyncResult.success({ parentPath: "/home/tester", entries: [] })
              : undefined,
          ),
}));
// The session grants exactly `state.scopes`, and a browsed directory lists `state.browse`.
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (
    atom: { kind?: string; input?: { partialPath: string } } | null,
  ): { data: unknown; error: string | null; failure: unknown; isPending: boolean } => {
    const idle = { data: null, error: null, failure: null, isPending: false };
    if (atom?.kind === "session") {
      return { ...idle, data: { authenticated: true, permissions: [...state.scopes] } };
    }
    if (atom?.kind === "places") return { ...idle, data: state.places };
    if (atom?.kind === "search") {
      const input = atom.input as unknown as { rootPath: string; query: string };
      state.searchRequests.push(input);
      const result = state.searchResults[input.query];
      return result ? { ...idle, data: { rootPath: input.rootPath, ...result } } : idle;
    }
    if (atom?.kind !== "browse" || !atom.input) return idle;
    const { partialPath } = atom.input;
    state.browseRequests.push(partialPath);
    const listing = state.browse[partialPath] ?? [];
    if (listing instanceof Error) return { ...idle, error: listing.message, failure: listing };
    return {
      ...idle,
      data: {
        parentPath: partialPath,
        entries: listing.map((name) => ({ name, fullPath: `${partialPath}${name}` })),
      },
    };
  },
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../../state/filesystem", () => ({
  filesystemEnvironment: {
    browse: (request: object) => ({ kind: "browse", ...request }),
    places: (request: object) => ({ kind: "places", ...request }),
    searchDirectories: (request: object) => ({ kind: "search", ...request }),
    createDirectory: state.createDirectory,
  },
}));
// Typing settles at once, so a search runs on the render that typed it.
vi.mock("../../state/queries", () => ({ useDebouncedValue: (value: unknown) => value }));
vi.mock("../../state/sourceControl", () => ({
  sourceControlEnvironment: {
    discovery: (input: unknown) => input,
    startProjectClone: async ({ input }: { input: { destinationPath: string } }) => {
      state.cloneDestinations.push(input.destinationPath);
      if (state.startCloneResult) return state.startCloneResult;
      NodeFS.mkdirSync(input.destinationPath);
      return AsyncResult.success(undefined);
    },
  },
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    createNew: (request: unknown) => {
      state.createNewCalls.push(request);
      return state.createNewResult;
    },
    create: ({ input }: { input: { workspaceRoot: string } }) => {
      if (!state.scopes.has(AuthOrchestrationOperateScope)) {
        return Promise.resolve(
          AsyncResult.failure(Cause.fail(new Error("Project creation denied"))),
        );
      }
      state.projects.push(input.workspaceRoot);
      return state.createResult ?? Promise.resolve(AsyncResult.success(undefined));
    },
  },
}));

vi.mock("../../state/use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  createNewTaskDraft: () => "prompt-draft",
  setComposerDraftText: () => {},
}));

import {
  AddProjectNewScreen,
  AddProjectDestinationScreen,
  AddProjectLocalFolderScreen,
  AddProjectRepositoryScreen,
  AddProjectSourceScreen,
} from "./AddProjectScreen";
import { AddProjectSourceRoute } from "./AddProjectSourceRoute";

function findAction(
  node: ReactNode,
  label: string,
  includeDisabled = false,
): (() => unknown) | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const action = findAction(child, label, includeDisabled);
      if (action) return action;
    }
    return null;
  }
  if (
    !isValidElement<{
      label?: string;
      title?: string;
      onPress?: () => unknown;
      disabled?: boolean;
      children?: ReactNode;
    }>(node)
  ) {
    return null;
  }
  if ((node.props.label ?? node.props.title) === label) {
    return node.props.disabled && !includeDisabled ? null : (node.props.onPress ?? null);
  }
  return findAction(node.props.children, label, includeDisabled);
}

const mountedRoots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  for (const root of mountedRoots.splice(0)) act(() => root.unmount());
});
function renderScreen(render: () => ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  mountedRoots.push(root);
  let screen: ReactNode;
  function Observer() {
    screen = render();
    return null;
  }
  act(() => root.render(createElement(Observer)));
  return screen;
}

it.each([
  { name: "Back after two submissions in one render", repeatSubmit: true, unmount: true },
  { name: "Back before the screen unmounts" },
  { name: "editing the repository name", edit: ["example/corrected"] },
  { name: "batched edits back to the original name", edit: ["example/corrected", "example/slow"] },
  { name: "a change to the repository route parameters", changeParams: true },
  { name: "submitting from a render with stale route parameters", replaceBeforeSubmit: true },
])(
  "ignores a pending repository reply after $name",
  async ({ repeatSubmit, unmount, changeParams, replaceBeforeSubmit, edit }) => {
    const repository = AsyncResult.success({
      provider: "github",
      nameWithOwner: "example/slow",
      url: "https://github.com/example/slow",
      sshUrl: "git@github.com:example/slow.git",
    });
    const lookup = Promise.withResolvers<typeof repository>();
    const duplicateLookup = Promise.withResolvers<typeof repository>();
    state.lookupRepository
      .mockReset()
      .mockReturnValueOnce(lookup.promise)
      .mockReturnValue(duplicateLookup.promise);
    state.dispatch.mockReset();
    state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
    state.connectionStates = {};
    const flow = mountProjectFlow(false, false, false, "AddProjectRepository");
    flow.setParams({ environmentId: "environment", source: "github" });
    let screen: ReactNode;
    function RepositoryScreen() {
      screen = AddProjectRepositoryScreen({ environmentId: "environment", source: "github" });
      return null;
    }
    function withRepositoryInput(
      node: ReactNode,
      action: (input: {
        onChangeText: (value: string) => void;
        onSubmitEditing: () => void;
      }) => void,
    ): void {
      Children.forEach(node, (child) => {
        if (
          !isValidElement<{
            children?: ReactNode;
            onChangeText?: (value: string) => void;
            onSubmitEditing?: () => void;
          }>(child)
        ) {
          return;
        }
        const { onChangeText, onSubmitEditing } = child.props;
        if (onChangeText && onSubmitEditing) {
          action({ onChangeText, onSubmitEditing });
        } else {
          withRepositoryInput(child.props.children, action);
        }
      });
    }
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    mountedRoots.push(root);
    await act(() => root.render(createElement(RepositoryScreen)));
    await act(() => withRepositoryInput(screen, (input) => input.onChangeText("example/slow")));
    const submit = findAction(screen, "Lookup repository");
    if (!submit) throw new Error("Repository lookup action missing");
    try {
      if (replaceBeforeSubmit) flow.setParams({ source: "gitlab" });
      await act(() => {
        if (repeatSubmit) {
          withRepositoryInput(screen, (input) => input.onSubmitEditing());
        }
        void submit();
      });
      if (!replaceBeforeSubmit) {
        expect(state.lookupRepository).toHaveBeenCalledWith("example/slow");
        if (edit) {
          await act(() =>
            withRepositoryInput(screen, (input) => {
              for (const value of edit) input.onChangeText(value);
            }),
          );
        } else if (changeParams) {
          flow.setParams({ source: "gitlab" });
        } else {
          flow.back();
        }
      }
      if (unmount) await act(() => root.render(null));
      await act(async () => {
        lookup.resolve(repository);
        duplicateLookup.resolve(repository);
        await lookup.promise;
      });
      expect(state.dispatch).not.toHaveBeenCalled();
      expect(state.lookupRepository).toHaveBeenCalledTimes(replaceBeforeSubmit ? 0 : 1);
      if (edit) {
        const submitCorrected = findAction(screen, "Lookup repository");
        expect(submitCorrected).not.toBeNull();
        await act(async () => {
          await submitCorrected?.();
        });
        expect(state.lookupRepository).toHaveBeenCalledTimes(2);
        expect(state.lookupRepository).toHaveBeenLastCalledWith(edit.at(-1));
      }
    } finally {
      state.navigationState = undefined;
      state.dispatch.mockReset();
    }
  },
);

function cloneAction() {
  const action = findAction(
    renderScreen(() =>
      AddProjectDestinationScreen({
        environmentId: "environment",
        remoteUrl: "https://example.com/owner/repo.git",
        repositoryName: "repo",
      }),
    ),
    "Clone project",
    true,
  );
  if (!action) throw new Error("Clone action missing");
  return action;
}

describe("clone project permissions", () => {
  beforeEach(async () => {
    state.baseDirectory = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "t3-clone-permissions-"),
    );
    state.scopes = new Set([AuthSourceControlWriteScope]);
    state.projects = [];
    state.createResult = null;
  });

  afterEach(async () => {
    await NodeFSP.rm(state.baseDirectory, { recursive: true, force: true });
  });

  it("does not leave a clone on disk when project creation is denied", async () => {
    await cloneAction()();

    expect(NodeFS.existsSync(NodePath.join(state.baseDirectory, "repo"))).toBe(false);
    expect(state.projects).toEqual([]);
  });

  it.each([AuthSourceControlWriteScope, AuthOrchestrationOperateScope])(
    "rechecks %s before a retained clone action creates a directory",
    async (scope) => {
      state.scopes.add(AuthOrchestrationOperateScope);
      const submit = cloneAction();
      state.scopes.delete(scope);
      await submit();

      expect(NodeFS.existsSync(NodePath.join(state.baseDirectory, "repo"))).toBe(false);
      expect(state.projects).toEqual([]);
    },
  );

  it.each([
    [
      "opens the existing project of that repository instead of cloning into its folder",
      "example.com/owner/repo",
      false,
    ],
    ["leaves a folder holding another repository to the clone", "example.com/owner/other", true],
  ])("%s", async (_name, canonicalKey, clones) => {
    state.scopes.add(AuthOrchestrationOperateScope);
    state.cloneDestinations = [];
    state.startCloneResult = Promise.resolve(
      AsyncResult.failure(Cause.fail(new Error("Destination is not empty"))),
    );
    state.existingProjects = [
      {
        environmentId: "environment",
        id: "existing",
        title: "repo",
        workspaceRoot: NodePath.join(state.baseDirectory, "repo"),
        repositoryIdentity: { canonicalKey },
      },
    ];
    try {
      await cloneAction()();

      expect(state.cloneDestinations.length > 0).toBe(clones);
    } finally {
      state.existingProjects = [];
      state.startCloneResult = null;
    }
  });
});

function mountProjectFlow(
  withDraft: boolean,
  withChooser = true,
  withPullRequest = false,
  screenName = "AddProjectLocal",
) {
  const { StackRouter, StackActions, CommonActions } = loadRouters();
  const base = StackRouter({});
  const router = { ...base, ...workspaceDetailRouter(base) };
  const options = {
    routeNames: [
      "Home",
      "Thread",
      "PullRequest",
      "PullRequestFile",
      "NewTaskProject",
      "AddProject",
      "AddProjectRepository",
      "AddProjectLocal",
      "AddProjectNew",
      "AddProjectDestination",
    ],
    routeParamList: {},
    routeGetIdList: {},
  };
  let current = router.getInitialState(options);
  const home = current.routes[0]!;
  const apply = (action: Parameters<typeof router.getStateForAction>[1]) => {
    const next = router.getStateForAction(current, action, options);
    if (!next || next.stale !== false) throw new Error("Navigation action rejected");
    current = next;
    state.navigationState = current;
  };
  if (withPullRequest) {
    apply(StackActions.push("PullRequest", { number: 123 }));
    apply(StackActions.push("PullRequestFile", { path: "file.ts" }));
  }
  const underlyingRoutes = current.routes;
  if (withDraft) {
    apply(StackActions.push("Thread", { draft: { projectId: "previous-project" } }));
  }
  const draftKey = withDraft ? current.routes[current.index]!.key : null;
  for (const name of [...(withChooser ? ["NewTaskProject"] : []), "AddProject", screenName]) {
    apply(StackActions.push(name));
  }
  state.navigationState = current;
  state.dispatch.mockImplementation((action) =>
    apply(
      action.type === "PUSH" || action.type === "SELECT_WORKSPACE_DETAIL"
        ? action
        : CommonActions.reset(action),
    ),
  );
  return {
    home,
    draftKey,
    underlyingRoutes,
    flowRoutes: current.routes.slice(underlyingRoutes.length),
    getState: () => current,
    back: () => apply(StackActions.pop()),
    setParams: (params: object) => apply(CommonActions.setParams(params)),
    push: (name: string) => apply(StackActions.push(name)),
  };
}

describe("add project source environment", () => {
  it("blocks local add on a requested unavailable host until reconnect or manual choice", async () => {
    state.scopes = new Set([AuthOrchestrationOperateScope]);
    state.dispatch.mockReset();
    state.environments = [
      { environmentId: "environment", environmentLabel: "Environment" },
      { environmentId: "another-environment", environmentLabel: "Another environment" },
    ];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    let screen: ReactNode;
    function SourceObserver() {
      screen = AddProjectSourceScreen({ environmentId: "environment" });
      return null;
    }
    try {
      for (const phase of ["available", "offline", "error"] as const) {
        state.connectionStates = { environment: phase };
        await act(() => root.render(createElement(SourceObserver)));
        expect(findAction(screen, "Local folder")).toBeNull();
        expect(state.dispatch).not.toHaveBeenCalled();
      }
      state.connectionStates = {};
      await act(() => root.render(createElement(SourceObserver)));
      const reconnectedLocal = findAction(screen, "Local folder");
      if (!reconnectedLocal) throw new Error("Reconnected local folder action missing");
      reconnectedLocal();
      expect(state.dispatch).toHaveBeenLastCalledWith({
        type: "PUSH",
        payload: { name: "AddProjectLocal", params: { environmentId: "environment" } },
      });
      state.connectionStates = { environment: "offline" };
      await act(() => root.render(createElement(SourceObserver)));
      expect(findAction(screen, "Local folder")).toBeNull();
      const select = findAction(screen, "Another environment");
      if (!select) throw new Error("Connected environment selection missing");
      await act(() => select());
      const local = findAction(screen, "Local folder");
      if (!local) throw new Error("Manually selected local folder action missing");
      local();
      expect(state.dispatch).toHaveBeenLastCalledWith({
        type: "PUSH",
        payload: { name: "AddProjectLocal", params: { environmentId: "another-environment" } },
      });
    } finally {
      await act(() => root.unmount());
      state.connectionStates = {};
      state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
    }
  });

  it("keeps a manual host selection when the requested host finishes connecting", async () => {
    state.scopes = new Set([AuthOrchestrationOperateScope]);
    state.dispatch.mockReset();
    const navigation = mountProjectFlow(false, true, false, "AddProject");
    state.environments = [
      { environmentId: "environment", environmentLabel: "Environment" },
      { environmentId: "another-environment", environmentLabel: "Another environment" },
    ];
    state.connectionStates = { environment: "connecting" };
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    let screen: ReactNode;
    function SourceObserver() {
      screen = AddProjectSourceScreen({ environmentId: "environment" });
      return null;
    }
    try {
      await act(() => root.render(createElement(SourceObserver)));
      expect(findAction(screen, "Local folder")).toBeNull();
      expect(navigation.getState().routes.at(-1)?.name).toBe("AddProject");
      const select = findAction(screen, "Another environment");
      if (!select) throw new Error("Connected environment selection missing");
      await act(() => select());
      state.connectionStates = {};
      await act(() => root.render(createElement(SourceObserver)));
      const local = findAction(screen, "Local folder");
      if (!local) throw new Error("Local folder action missing");
      local();
      expect(navigation.getState().routes.at(-1)).toMatchObject({
        name: "AddProjectLocal",
        params: { environmentId: "another-environment" },
      });
    } finally {
      await act(() => root.unmount());
      state.connectionStates = {};
      state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
    }
  });

  it("follows warm environment requests while preserving manual selection between requests", async () => {
    state.scopes = new Set([AuthOrchestrationOperateScope]);
    state.dispatch.mockReset();
    const navigation = mountProjectFlow(false, true, false, "AddProject");
    state.environments = [
      { environmentId: "environment", environmentLabel: "Environment" },
      { environmentId: "another-environment", environmentLabel: "Another environment" },
    ];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    let actions: { local: () => unknown; selectEnvironment: () => unknown } | undefined;
    function SourceRouteObserver(props: { environmentId?: string | string[] }) {
      const route = AddProjectSourceRoute({ route: { params: props } });
      const screen = AddProjectSourceScreen(route.props);
      const local = findAction(screen, "Local folder");
      const selectEnvironment = findAction(screen, "Environment");
      if (!local || !selectEnvironment) throw new Error("Source actions missing");
      actions = { local, selectEnvironment };
      return null;
    }
    const openLocalFolder = (environmentId: string) => {
      state.dispatch.mockClear();
      actions!.local();
      expect(navigation.getState().routes.at(-1)).toMatchObject({
        name: "AddProjectLocal",
        params: { environmentId },
      });
      navigation.back();
    };
    try {
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: "environment" })),
      );
      openLocalFolder("environment");
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: "another-environment" })),
      );
      openLocalFolder("another-environment");
      await act(() => actions!.selectEnvironment());
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: ["another-environment"] })),
      );
      openLocalFolder("environment");
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: "environment" })),
      );
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: "another-environment" })),
      );
      openLocalFolder("another-environment");
    } finally {
      await act(() => root.unmount());
      state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
    }
  });
});

describe("local project navigation", () => {
  function setup(baseDirectory = "/tmp/t3-mobile-audit-fixture") {
    state.navigationState = undefined;
    state.scopes = new Set([AuthOrchestrationOperateScope]);
    state.baseDirectory = baseDirectory;
    state.projects = [];
    state.dispatch.mockReset();
    state.alert.mockReset();
    state.waitForProject.mockReset();
    const created = Promise.withResolvers<ReturnType<typeof AsyncResult.success<void>>>();
    const projected = Promise.withResolvers<unknown>();
    state.createResult = created.promise;
    state.waitForProject.mockReturnValue(projected.promise);
    const submit = findAction(
      renderScreen(() => AddProjectLocalFolderScreen({ environmentId: "environment" })),
      "Add project",
    );
    if (!submit) throw new Error("Add project action missing");
    return { created, projected, submit };
  }

  it("keeps navigation in place and explains a project projection timeout", async () => {
    const { created, projected, submit } = setup();
    const submission = submit();
    created.resolve(AsyncResult.success(undefined));
    projected.resolve(null);
    await submission;

    expect(state.projects).toEqual(["/tmp/t3-mobile-audit-fixture"]);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.alert).toHaveBeenCalledExactlyOnceWith(
      "Project added",
      "The project was created but has not reached this device yet. It will appear in the project list once the connection catches up.",
    );
  });

  it("opens an existing project typed as a home-relative path instead of creating it", async () => {
    state.existingProjects = [
      {
        environmentId: "environment",
        id: "existing",
        title: "bike-documents",
        workspaceRoot: "/home/tester/projects/bike-documents",
      },
    ];
    try {
      const { created, projected, submit } = setup("~/projects/bike-documents/");
      state.scopes.add(AuthFilesystemReadScope);
      created.resolve(AsyncResult.success(undefined));
      projected.resolve(null);
      await submit();

      expect(state.projects).toEqual([]);
    } finally {
      state.existingProjects = [];
    }
  });

  it("does not replace a reopened flow when the previous submission finishes", async () => {
    const { created, projected, submit } = setup();
    const navigation = mountProjectFlow(false);
    const submission = submit();
    created.resolve(AsyncResult.success(undefined));
    await created.promise;
    navigation.back();
    navigation.push("AddProjectLocal");
    const remaining = navigation.getState();
    projected.resolve({ environmentId: "environment", id: "project" });
    await submission;

    expect(state.projects).toEqual(["/tmp/t3-mobile-audit-fixture"]);
    expect(navigation.getState()).toEqual(remaining);
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("does not replace a warm-linked flow sharing the original route key", async () => {
    const { created, projected, submit } = setup();
    const navigation = mountProjectFlow(false);
    const submission = submit();
    created.resolve(AsyncResult.success(undefined));
    await created.promise;
    const originalKey = navigation.getState().routes.at(-1)!.key;
    navigation.setParams({ environmentId: "other-environment" });
    const remaining = navigation.getState();
    expect(remaining.routes.at(-1)!.key).toBe(originalKey);
    projected.resolve({ environmentId: "environment", id: "project" });
    await submission;

    expect(navigation.getState()).toEqual(remaining);
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("does not redirect a reopened flow when an earlier new project finishes", async () => {
    const { projected } = setup();
    state.newProjectsRoot = "/projects";
    const created = Promise.withResolvers<unknown>();
    const waitingForProject = Promise.withResolvers<void>();
    state.createNewResult = created.promise;
    state.waitForProject.mockImplementation(() => {
      waitingForProject.resolve();
      return projected.promise;
    });
    const navigation = mountProjectFlow(false, true, true, "AddProjectNew");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    let screen: ReactNode;
    function NewProjectObserver() {
      screen = AddProjectNewScreen({ environmentId: "environment" });
      return null;
    }
    function enterName(node: ReactNode): boolean {
      if (Array.isArray(node)) return node.some(enterName);
      if (
        !isValidElement<{
          placeholder?: string;
          onChangeText?: (text: string) => void;
          children?: ReactNode;
        }>(node)
      )
        return false;
      if (node.props.placeholder === "Project name") {
        node.props.onChangeText!("new-project");
        return true;
      }
      return enterName(node.props.children);
    }
    try {
      await act(() => root.render(createElement(NewProjectObserver)));
      await act(() => {
        expect(enterName(screen)).toBe(true);
      });
      const submit = findAction(screen, "Create project");
      if (!submit) throw new Error("Create project action missing");
      await act(async () => {
        submit();
        created.resolve(
          AsyncResult.success({
            projectId: "project",
            workspaceRoot: "/projects/new-project",
          }),
        );
        await waitingForProject.promise;
      });
      navigation.back();
      navigation.push("AddProjectNew");
      const remaining = navigation.getState();
      await act(async () => {
        projected.resolve({ environmentId: "environment", id: "project" });
        await projected.promise;
      });

      expect(navigation.getState()).toEqual(remaining);
      expect(state.dispatch).not.toHaveBeenCalled();
    } finally {
      await act(() => root.unmount());
      state.newProjectsRoot = null;
      state.createNewResult = null;
    }
  });

  it.each([
    { origin: "Thread", withDraft: true, withChooser: true },
    { origin: "NewTaskProject", withDraft: false, withChooser: true },
    { origin: "AddProject", withDraft: false, withChooser: false },
  ])(
    "waits for projection then selects the draft from $origin",
    async ({ withDraft, withChooser }) => {
      const { created, projected, submit } = setup();
      const navigation = mountProjectFlow(withDraft, withChooser, true);
      const before = navigation.getState();
      const submission = submit();
      created.resolve(AsyncResult.success(undefined));
      await created.promise;
      expect(state.projects).toEqual(["/tmp/t3-mobile-audit-fixture"]);
      expect(navigation.getState()).toBe(before);
      projected.resolve({ environmentId: "environment", id: "project" });
      await submission;
      expect(state.dispatch).toHaveBeenCalledTimes(1);
      expect(navigation.getState().routes.map((route) => route.name)).toEqual(["Home", "Thread"]);
      expect(navigation.getState().routes[1]?.params).toEqual({
        draft: {
          environmentId: "environment",
          projectId: "project",
          title: "t3-mobile-audit-fixture",
        },
      });
      navigation.back();
      expect(navigation.getState().routes).toEqual([navigation.home]);
    },
  );
});

describe("local folder path", () => {
  function findPathState(
    node: ReactNode,
  ): { pathInput: string; setPathInput: (value: string) => void } | null {
    if (Array.isArray(node)) {
      for (const child of node) {
        const input = findPathState(child);
        if (input) return input;
      }
      return null;
    }
    if (
      !isValidElement<{
        pathState?: NonNullable<ReturnType<typeof findPathState>>;
        children?: ReactNode;
      }>(node)
    ) {
      return null;
    }
    return node.props.pathState ?? findPathState(node.props.children);
  }

  function mountLocalFolder() {
    state.scopes = new Set([AuthOrchestrationOperateScope]);
    state.baseDirectory = "/work";
    state.connectionStates = {};
    state.environments = [
      { environmentId: "environment", environmentLabel: "Environment" },
      { environmentId: "another-environment", environmentLabel: "Another environment" },
    ];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    const renderedPaths: string[] = [];
    let input: ReturnType<typeof findPathState> = null;
    function LocalFolderObserver(props: { environmentId?: string }) {
      input = findPathState(AddProjectLocalFolderScreen(props));
      if (input) renderedPaths.push(input.pathInput);
      return null;
    }
    return {
      renderedPaths,
      get path() {
        return input?.pathInput;
      },
      type: (value: string) => act(() => input!.setPathInput(value)),
      render: (environmentId?: string) =>
        act(() => root.render(createElement(LocalFolderObserver, { environmentId }))),
      [Symbol.asyncDispose]: async () => {
        await act(() => root.unmount());
        state.connectionStates = {};
        state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
      },
    };
  }

  it("shows the new host's default path on the first render after the host changes", async () => {
    await using screen = mountLocalFolder();
    await screen.render("environment");
    await screen.type("/work/edited");
    screen.renderedPaths.length = 0;

    await screen.render("another-environment");

    expect(screen.renderedPaths).not.toContain("/work/edited");
    expect(screen.path).toBe("~/");
  });

  it("keeps each host's typed path when switching between hosts", async () => {
    await using screen = mountLocalFolder();
    await screen.render("environment");
    await screen.type("/work/a");
    await screen.render("another-environment");
    await screen.type("~/b");

    await screen.render("environment");
    expect(screen.path).toBe("/work/a");
    await screen.render("another-environment");
    expect(screen.path).toBe("~/b");
  });

  it("keeps a typed path when the default host drops out and comes back", async () => {
    await using screen = mountLocalFolder();
    await screen.render();
    expect(screen.path).toBe("~/");
    await screen.type("~/code/app");

    state.connectionStates = { "another-environment": "offline" };
    await screen.render();
    expect(screen.path).toBe("/work/");

    state.connectionStates = {};
    await screen.render();
    expect(screen.path).toBe("~/code/app");
  });
});

type HostNode = HTMLElement & { readonly hostProps: Record<string, unknown> };

/** Mounts a screen for real, so nested components run and their rendered hosts can be used. */
async function mountScreen(element: ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => root.render(element));
  const nodes = (name: string) =>
    Array.from(container.querySelectorAll<HostNode>(`[data-host="${name}"]`));
  const row = (title: string) =>
    nodes("Pressable").find((node) =>
      Array.from(node.querySelectorAll('[data-host="Text"]')).some(
        (text) => text.textContent === title,
      ),
    );
  return {
    nodes,
    render: (next: ReactNode) => act(async () => root.render(next)),
    unmount: () => act(async () => root.unmount()),
    text: () => container.textContent ?? "",
    errors: () => nodes("ErrorBanner").map((node) => node.hostProps.message),
    button: (label: string) =>
      nodes("Button").find((node) => node.hostProps.label === label)?.hostProps as
        | { disabled?: boolean; loading?: boolean; onPress: () => void }
        | undefined,
    row,
    pressRow: (title: string) => act(async () => (row(title)!.hostProps.onPress as () => void)()),
    input: (placeholder: string) =>
      nodes("TextInput").find((node) => node.hostProps.placeholder === placeholder)?.hostProps as
        | { value: string; onChangeText: (value: string) => void; autoFocus?: boolean }
        | undefined,
    /** A control known by its accessibility label, such as an icon button or a place chip. */
    control: (label: string) =>
      nodes("Pressable").find((node) => node.hostProps.accessibilityLabel === label)?.hostProps as
        | { onPress: () => void; accessibilityState?: { selected?: boolean } }
        | undefined,
    pressControl: (label: string) =>
      act(async () =>
        (
          nodes("Pressable").find((node) => node.hostProps.accessibilityLabel === label)!.hostProps
            .onPress as () => void
        )(),
      ),
    /** Lays the browser out at `width`, as its onLayout would on a device. */
    layOut: (width: number) =>
      act(async () =>
        (
          nodes("View").find((node) => node.hostProps.onLayout)!.hostProps.onLayout as (event: {
            nativeEvent: { layout: { width: number } };
          }) => void
        )({ nativeEvent: { layout: { width } } }),
      ),
  };
}

function resetFolderState(scopes: readonly string[]) {
  state.navigationState = undefined;
  state.scopes = new Set(scopes);
  state.baseDirectory = "/work";
  state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
  state.connectionStates = {};
  state.capabilities = { filesystemCreateDirectory: true, newProjectParentPath: true };
  state.os = "linux";
  state.browse = {};
  state.browseLoad = null;
  state.browseRequests = [];
  state.places = null;
  state.searchResults = {};
  state.searchRequests = [];
  state.createDirectory.mockReset();
  state.prompt.mockReset();
  state.dispatch.mockReset();
}

/** Answers the open "New folder" prompt as its Create button would. */
function confirmFolderPrompt(name: string) {
  const buttons = state.prompt.mock.lastCall![2] as { onPress?: (value?: string) => void }[];
  return act(async () => buttons[1]!.onPress!(name));
}

describe("new folder", () => {
  const browseScopes = [AuthOrchestrationOperateScope, AuthFilesystemReadScope];
  const localFolder = () =>
    mountScreen(createElement(AddProjectLocalFolderScreen, { environmentId: "environment" }));

  it.each([
    {
      name: "offers New folder with read and write access",
      scopes: [...browseScopes, AuthFilesystemWriteScope],
      offered: true,
    },
    { name: "hides New folder without filesystem:write", scopes: browseScopes, offered: false },
    {
      name: "hides New folder without filesystem:read",
      scopes: [AuthOrchestrationOperateScope, AuthFilesystemWriteScope],
      offered: false,
    },
  ])("$name", async ({ scopes, offered }) => {
    resetFolderState(scopes);
    const screen = await localFolder();

    expect(screen.button("New folder") !== undefined).toBe(offered);
  });

  it("hides New folder on a host without filesystem.createDirectory", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
    state.capabilities = { newProjectParentPath: true };
    const screen = await localFolder();

    expect(screen.button("New folder")).toBeUndefined();
  });

  it("creates the named folder in the browsed directory and opens it", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
    state.createDirectory.mockResolvedValue(
      AsyncResult.success({ path: "/work/notes", name: "notes" }),
    );
    const screen = await localFolder();

    await act(async () => screen.button("New folder")!.onPress());
    expect(state.prompt.mock.lastCall?.slice(0, 2)).toEqual([
      "New folder",
      "Create a folder in /work/",
    ]);
    await confirmFolderPrompt("  notes  ");

    expect(state.createDirectory).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { parentPath: "/work/", name: "notes" },
    });
    expect(screen.input("~/projects/my-app")?.value).toBe("/work/notes/");
    expect(screen.errors()).toEqual([]);
  });

  it("ignores a blank name and a second confirmation while the first is creating", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
    const creating = Promise.withResolvers<unknown>();
    state.createDirectory.mockReturnValue(creating.promise);
    const screen = await localFolder();

    await act(async () => screen.button("New folder")!.onPress());
    await confirmFolderPrompt("   ");
    expect(state.createDirectory).not.toHaveBeenCalled();

    await confirmFolderPrompt("notes");
    expect(screen.button("New folder")?.loading).toBe(true);
    await confirmFolderPrompt("notes");
    expect(state.createDirectory).toHaveBeenCalledTimes(1);

    await act(async () =>
      creating.resolve(AsyncResult.success({ path: "/work/notes", name: "notes" })),
    );
    expect(screen.button("New folder")?.loading).toBe(false);
  });

  it("holds Add project while a folder is being created", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
    state.projects = [];
    const creating = Promise.withResolvers<unknown>();
    state.createDirectory.mockReturnValue(creating.promise);
    const screen = await localFolder();

    await act(async () => screen.button("New folder")!.onPress());
    await confirmFolderPrompt("notes");
    expect(screen.button("Add project")?.disabled).toBe(true);
    expect(screen.button("New folder")?.disabled).toBe(true);
    await act(async () => screen.button("Add project")!.onPress());
    expect(state.projects).toEqual([]);

    await act(async () =>
      creating.resolve(AsyncResult.success({ path: "/work/notes", name: "notes" })),
    );
    expect(screen.button("Add project")?.disabled).toBe(false);
  });

  it("ignores a confirmation for a folder the path moved away from while the prompt was open", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
    const screen = await localFolder();

    await act(async () => screen.button("New folder")!.onPress());
    await act(async () => screen.input("~/projects/my-app")!.onChangeText("/elsewhere/"));
    await confirmFolderPrompt("notes");

    expect(state.createDirectory).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "the path is edited",
      change: (screen: Awaited<ReturnType<typeof localFolder>>) =>
        act(async () => screen.input("~/projects/my-app")!.onChangeText("/elsewhere/")),
      expectedPath: "/elsewhere/",
      restoredPath: "/elsewhere/",
    },
    {
      name: "another host is chosen",
      change: (screen: Awaited<ReturnType<typeof localFolder>>) =>
        screen.render(
          createElement(AddProjectLocalFolderScreen, { environmentId: "another-environment" }),
        ),
      expectedPath: "~/",
      restoredPath: "/work/",
    },
  ])(
    "does not navigate when $name while a folder is being created",
    async ({ change, expectedPath, restoredPath }) => {
      resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
      state.environments = [
        { environmentId: "environment", environmentLabel: "Environment" },
        { environmentId: "another-environment", environmentLabel: "Another environment" },
      ];
      const creating = Promise.withResolvers<unknown>();
      state.createDirectory.mockReturnValue(creating.promise);
      const screen = await localFolder();

      await act(async () => screen.button("New folder")!.onPress());
      await confirmFolderPrompt("notes");
      await change(screen);
      await act(async () =>
        creating.resolve(AsyncResult.success({ path: "/work/notes", name: "notes" })),
      );
      expect(screen.input("~/projects/my-app")?.value).toBe(expectedPath);
      expect(screen.button("Add project")?.disabled).toBe(false);

      // The original host keeps the folder it was on, not the one being created.
      await screen.render(
        createElement(AddProjectLocalFolderScreen, { environmentId: "environment" }),
      );
      expect(screen.input("~/projects/my-app")?.value).toBe(restoredPath);
    },
  );

  it("lets a folder tapped while a create is pending open, instead of the created folder", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
    state.browse = { "/work/": ["src"] };
    const creating = Promise.withResolvers<unknown>();
    state.createDirectory.mockReturnValue(creating.promise);
    const screen = await localFolder();

    await act(async () => screen.button("New folder")!.onPress());
    await confirmFolderPrompt("notes");
    const opening = Promise.withResolvers<void>();
    state.browseLoad = opening.promise;
    // The tap is still loading, so the path has not moved off /work/ yet.
    await screen.pressRow("src");
    expect(screen.input("~/projects/my-app")?.value).toBe("/work/");

    await act(async () =>
      creating.resolve(AsyncResult.success({ path: "/work/notes", name: "notes" })),
    );
    await act(async () => opening.resolve());
    expect(screen.input("~/projects/my-app")?.value).toBe("/work/src/");
  });

  it("holds Clone project while a folder is being created", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope, AuthSourceControlWriteScope]);
    const creating = Promise.withResolvers<unknown>();
    state.createDirectory.mockReturnValue(creating.promise);
    state.cloneDestinations = [];
    const screen = await mountScreen(
      createElement(AddProjectDestinationScreen, {
        environmentId: "environment",
        remoteUrl: "https://example.com/owner/repo.git",
        repositoryName: "repo",
      }),
    );
    expect(screen.button("Clone project")?.disabled).toBe(false);

    await act(async () => screen.button("New folder")!.onPress());
    await confirmFolderPrompt("notes");
    expect(screen.button("Clone project")?.disabled).toBe(true);
    await act(async () => screen.button("Clone project")!.onPress());
    expect(state.cloneDestinations).toEqual([]);

    await act(async () =>
      creating.resolve(AsyncResult.success({ path: "/work/notes", name: "notes" })),
    );
    expect(screen.button("Clone project")?.disabled).toBe(false);
  });

  it("explains a failed create and drops the message once another folder is browsed", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
    state.createDirectory.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(
          new FilesystemCreateDirectoryError({
            parentPath: "/work/",
            name: "notes",
            failure: "already_exists",
            message: "Directory already exists: /work/notes",
          }),
        ),
      ),
    );
    const screen = await localFolder();

    await act(async () => screen.button("New folder")!.onPress());
    await confirmFolderPrompt("notes");

    expect(screen.errors()).toEqual(["A file or folder with that name already exists."]);
    expect(screen.input("~/projects/my-app")?.value).toBe("/work/");

    await act(async () => screen.input("~/projects/my-app")!.onChangeText("/elsewhere/"));
    expect(screen.errors()).toEqual([]);
  });

  it("does not offer New folder inside a folder that is not there", async () => {
    resetFolderState([...browseScopes, AuthFilesystemWriteScope]);
    state.browse = {
      "/work/": new FilesystemBrowseError({
        partialPath: "/work/",
        failure: "read_directory_failed",
        pathMissing: true,
      }),
    };
    const screen = await localFolder();

    expect(screen.button("New folder")).toBeUndefined();
  });

  it("says a folder has no subfolders instead of drawing an empty card", async () => {
    resetFolderState(browseScopes);
    state.baseDirectory = "/";
    const screen = await localFolder();

    expect(screen.text()).toContain("No subfolders");
  });
});

describe("local folder that does not exist yet", () => {
  const hint = "This folder does not exist yet. Adding the project creates it.";
  const missing = (partialPath: string) =>
    new FilesystemBrowseError({ partialPath, failure: "read_directory_failed", pathMissing: true });

  async function localFolder(path: string) {
    resetFolderState([AuthOrchestrationOperateScope, AuthFilesystemReadScope]);
    state.browse = {
      "/work/": ["app"],
      "/work/new-idea/": missing("/work/new-idea/"),
      "/root/": new FilesystemBrowseError({
        partialPath: "/root/",
        failure: "read_directory_failed",
      }),
    };
    const screen = await mountScreen(
      createElement(AddProjectLocalFolderScreen, { environmentId: "environment" }),
    );
    await act(async () => screen.input("~/projects/my-app")!.onChangeText(path));
    return screen;
  }

  it.each(["/work/new-idea/", "/work/new-idea"])(
    "offers to create %s with a calm hint in place of an error",
    async (path) => {
      const screen = await localFolder(path);

      expect(screen.button("Create & add project")).toBeDefined();
      expect(screen.button("Add project")).toBeUndefined();
      expect(screen.text()).toContain(hint);
      expect(screen.errors()).toEqual([]);
    },
  );

  it.each(["/work/", "/work/app"])("keeps Add project for %s", async (path) => {
    const screen = await localFolder(path);

    expect(screen.button("Add project")).toBeDefined();
    expect(screen.text()).not.toContain(hint);
    expect(screen.errors()).toEqual([]);
  });

  it.each([
    { os: "darwin", creates: false },
    { os: "windows", creates: false },
    { os: "linux", creates: true },
  ])("treats a folder typed in another case as new only on $os when $creates", async (input) => {
    const screen = await localFolder("/work/");
    await act(async () => {
      state.os = input.os;
    });
    await act(async () => screen.input("~/projects/my-app")!.onChangeText("/work/APP"));

    expect(screen.button("Create & add project") !== undefined).toBe(input.creates);
  });

  it("still reports a folder that exists but cannot be read", async () => {
    const screen = await localFolder("/root/");

    expect(screen.button("Add project")).toBeDefined();
    expect(screen.text()).not.toContain(hint);
    expect(screen.errors()).toHaveLength(1);
  });
});

describe("new project location", () => {
  const locationScopes = [
    AuthOrchestrationOperateScope,
    AuthFilesystemReadScope,
    AuthFilesystemWriteScope,
  ];

  async function newProject(
    scopes: readonly string[] = locationScopes,
    capabilities?: Record<string, boolean>,
  ) {
    resetFolderState(scopes);
    if (capabilities) state.capabilities = capabilities;
    state.newProjectsRoot = "/projects";
    state.browse = { "/projects/": ["client"], "/srv/projects/": [] };
    state.createNewCalls = [];
    state.createNewResult = Promise.resolve(
      AsyncResult.success({ projectId: "project", workspaceRoot: "/created" }),
    );
    state.waitForProject.mockReset().mockResolvedValue(null);
    const screen = await mountScreen(
      createElement(AddProjectNewScreen, { environmentId: "environment" }),
    );
    return {
      ...screen,
      name: (value: string) => act(async () => screen.input("Project name")!.onChangeText(value)),
      create: () => act(async () => screen.button("Create project")!.onPress()),
      location: (value: string) => act(async () => screen.input("~/projects")!.onChangeText(value)),
    };
  }

  afterEach(() => {
    state.newProjectsRoot = null;
    state.otherNewProjectsRoots = {};
    state.createNewResult = null;
    state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
  });

  it("keeps Create project above the opened folder browser", async () => {
    const screen = await newProject();
    await screen.name("new-project");
    await screen.pressRow("Location");

    const create = screen
      .nodes("Button")
      .find((node) => node.hostProps.label === "Create project")!;
    const firstFolder = screen.row("client")!;
    expect(create.compareDocumentPosition(firstFolder) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("creates in the host's default folder without sending a parent path", async () => {
    const screen = await newProject();
    await screen.name("new-project");

    expect(screen.row("Location")?.textContent).toBe("Location/projects");
    expect(screen.text()).toContain("Creates /projects/new-project");
    await screen.create();

    expect(state.createNewCalls).toEqual([
      { environmentId: "environment", input: { name: "new-project" } },
    ]);
  });

  it.each([AuthFilesystemReadScope, AuthFilesystemWriteScope])(
    "keeps default creation and hides Location without %s",
    async (missingScope) => {
      const screen = await newProject(locationScopes.filter((scope) => scope !== missingScope));
      await screen.name("new-project");

      expect(screen.row("Location")).toBeUndefined();
      await screen.create();

      expect(state.createNewCalls).toEqual([
        { environmentId: "environment", input: { name: "new-project" } },
      ]);
    },
  );

  it.each<Record<string, boolean>>([{}, { newProjectParentPath: false }])(
    "hides Location on a host that would ignore a parent path (%j)",
    async (capabilities) => {
      const screen = await newProject(locationScopes, {
        filesystemCreateDirectory: true,
        ...capabilities,
      });
      await screen.name("new-project");

      expect(screen.row("Location")).toBeUndefined();
      expect(screen.text()).toContain("Creates /projects/new-project");
      await screen.create();

      expect(state.createNewCalls).toEqual([
        { environmentId: "environment", input: { name: "new-project" } },
      ]);
    },
  );

  it("hides New folder in Location on a host without filesystem.createDirectory", async () => {
    const screen = await newProject(locationScopes, { newProjectParentPath: true });
    await screen.pressRow("Location");

    expect(screen.text()).toContain("Browse folders");
    expect(screen.button("New folder")).toBeUndefined();
  });

  it.each([
    ["./dev/", "Relative paths require an active project in this environment."],
    ["C:\\dev", "Windows-style paths are only supported on Windows environments."],
    ["dev", "Enter an absolute folder path."],
    ["dev/client/", "Enter an absolute folder path."],
  ])("explains and blocks the invalid Location %j", async (path, message) => {
    const screen = await newProject();
    await screen.name("new-project");
    await screen.pressRow("Location");
    await screen.location(path);

    expect(screen.errors()).toEqual([message]);
    expect(screen.button("Create project")?.disabled).toBe(true);
    await screen.create();
    expect(state.createNewCalls).toEqual([]);

    await screen.pressRow("Location");
    expect(screen.errors()).toEqual([message]);
    expect(screen.button("Create project")?.disabled).toBe(true);
  });

  it.each([
    {
      name: "a new name in a listed folder",
      path: "/projects/new-parent",
      hint: "This folder does not exist yet. Create it with New folder first.",
    },
    {
      name: "a folder that is not there",
      path: "/srv/missing/",
      hint: "Open /srv/ first, then use New folder to create missing.",
    },
  ])("explains how to create the missing Location for $name", async ({ path, hint }) => {
    const screen = await newProject();
    await act(async () => {
      state.browse["/srv/missing/"] = new FilesystemBrowseError({
        partialPath: "/srv/missing/",
        failure: "read_directory_failed",
        pathMissing: true,
      });
    });
    await screen.name("new-project");
    await screen.pressRow("Location");
    await screen.location(path);

    expect(screen.text()).toContain(hint);
    expect(screen.errors()).toEqual([]);
    expect(screen.button("Create project")?.disabled).toBe(true);
    await screen.create();
    expect(state.createNewCalls).toEqual([]);

    await screen.location("/projects/client");
    expect(screen.text()).not.toContain(hint);
    expect(screen.button("Create project")?.disabled).toBe(false);
  });

  it("holds Create project while a folder is being created, and releases it when Location closes", async () => {
    const screen = await newProject();
    const creating = Promise.withResolvers<unknown>();
    state.createDirectory.mockReturnValue(creating.promise);
    await screen.name("new-project");
    await screen.pressRow("Location");

    await act(async () => screen.button("New folder")!.onPress());
    await confirmFolderPrompt("fresh");
    expect(screen.button("Create project")?.disabled).toBe(true);
    await screen.create();
    expect(state.createNewCalls).toEqual([]);

    await screen.pressRow("Location");
    expect(screen.button("Create project")?.disabled).toBe(false);
    await act(async () =>
      creating.resolve(AsyncResult.success({ path: "/projects/fresh", name: "fresh" })),
    );
    expect(screen.row("Location")?.textContent).toBe("Location/projects");
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("creates inside a browsed folder, and in the default again after a reset", async () => {
    const screen = await newProject();
    await screen.name("new-project");
    expect(screen.row("client")).toBeUndefined();

    await screen.pressRow("Location");
    expect(screen.button("New folder")).toBeDefined();
    expect(screen.row("Reset to default")).toBeUndefined();
    await screen.pressRow("client");

    expect(screen.row("Location")?.textContent).toBe("Location/projects/client");
    expect(screen.text()).toContain("Creates /projects/client/new-project");
    await screen.create();
    expect(state.createNewCalls).toEqual([
      {
        environmentId: "environment",
        input: { name: "new-project", parentPath: "/projects/client" },
      },
    ]);

    await screen.pressRow("Reset to default");
    expect(screen.row("Location")?.textContent).toBe("Location/projects");
    expect(screen.row("Reset to default")).toBeUndefined();
    // The first create cleared the name when its project did not reach this device.
    await screen.name("second-project");
    await screen.create();
    expect(state.createNewCalls[1]).toEqual({
      environmentId: "environment",
      input: { name: "second-project" },
    });
  });

  it("keeps a browsed folder with its own host when another host is chosen", async () => {
    state.otherNewProjectsRoots = { "another-environment": "/srv/projects" };
    const screen = await newProject();
    await act(async () => {
      state.environments = [
        { environmentId: "environment", environmentLabel: "Environment" },
        { environmentId: "another-environment", environmentLabel: "Another environment" },
      ];
    });
    await screen.name("new-project");
    await screen.pressRow("Location");
    await screen.pressRow("client");

    await screen.pressRow("Another environment");
    expect(screen.row("Location")?.textContent).toBe("Location/srv/projects");
    await screen.create();
    expect(state.createNewCalls).toEqual([
      { environmentId: "another-environment", input: { name: "new-project" } },
    ]);

    await screen.pressRow("Environment");
    expect(screen.row("Location")?.textContent).toBe("Location/projects/client");
  });

  it("discards a folder still opening when the host changes", async () => {
    state.otherNewProjectsRoots = { "another-environment": "/srv/projects" };
    const screen = await newProject();
    state.environments = [
      { environmentId: "environment", environmentLabel: "Environment" },
      { environmentId: "another-environment", environmentLabel: "Another environment" },
    ];
    state.browse["/srv/projects/"] = ["notes"];
    await screen.name("new-project");
    await screen.pressRow("Location");

    const opening = Promise.withResolvers<void>();
    state.browseLoad = opening.promise;
    await screen.pressRow("client");
    expect(screen.button("Create project")?.disabled).toBe(true);

    await screen.pressRow("Another environment");
    await screen.pressRow("Environment");
    expect(screen.button("Create project")?.disabled).toBe(false);

    await screen.pressRow("Another environment");
    await act(async () => opening.resolve());
    expect(screen.row("Location")?.textContent).toBe("Location/srv/projects");
    await screen.pressRow("notes");
    expect(screen.row("Location")?.textContent).toBe("Location/srv/projects/notes");

    await screen.pressRow("Environment");
    expect(screen.row("Location")?.textContent).toBe("Location/projects");
  });

  it("lists nothing until Location opens, and stays calm when the default folder is new", async () => {
    const screen = await newProject();
    const missingRoot = new FilesystemBrowseError({
      partialPath: "/projects/",
      failure: "read_directory_failed",
      pathMissing: true,
    });
    await act(async () => {
      state.browse = { "/projects/": missingRoot };
    });
    expect(screen.text()).not.toContain("Browse folders");
    expect(state.browseRequests).not.toContain("/projects/");

    await screen.pressRow("Location");
    expect(state.browseRequests).toContain("/projects/");

    expect(screen.text()).toContain(
      "This folder does not exist yet. Creating the project creates it.",
    );
    expect(screen.errors()).toEqual([]);
    expect(screen.button("New folder")).toBeUndefined();
  });

  it("holds Create project while a tapped folder is still opening", async () => {
    const screen = await newProject();
    await screen.name("new-project");
    await screen.pressRow("Location");
    const opening = Promise.withResolvers<void>();
    state.browseLoad = opening.promise;

    await screen.pressRow("client");
    expect(screen.button("Create project")?.disabled).toBe(true);
    await act(async () => screen.button("Create project")!.onPress());
    expect(state.createNewCalls).toEqual([]);

    await act(async () => opening.resolve());
    expect(screen.button("Create project")?.disabled).toBe(false);
    expect(screen.row("Location")?.textContent).toBe("Location/projects/client");
  });
});

describe("Finder folder browser", () => {
  const finderScopes = [
    AuthOrchestrationOperateScope,
    AuthFilesystemReadScope,
    AuthFilesystemWriteScope,
  ];
  const place = (id: string, label: string, path: string, kind: string, group: string) => ({
    id,
    label,
    path,
    kind,
    group,
  });

  async function finder(options: { baseDirectory?: string; capabilities?: object } = {}) {
    resetFolderState(finderScopes);
    state.baseDirectory = options.baseDirectory ?? "/work";
    state.capabilities = {
      filesystemCreateDirectory: true,
      newProjectParentPath: true,
      filesystemPlaces: true,
      filesystemSearchDirectories: true,
      ...options.capabilities,
    };
    state.places = {
      homePath: "/home/tester",
      places: [
        place("home", "Home", "/home/tester", "home", "favorites"),
        place("documents", "Documents", "/home/tester/Documents", "documents", "favorites"),
        place("movies", "Videos", "/home/tester/Videos", "movies", "favorites"),
        place("volume:/", "/", "/", "volume", "locations"),
        place("volume:/mnt/archive", "archive", "/mnt/archive", "volume", "locations"),
      ],
    };
    state.browse = {
      "/work/": ["app", "notes"],
      "/work/app/": ["src"],
      "/home/tester/": ["Projects", "zebra"],
      "/home/tester/Projects/Clients/": [],
      "/home/tester/Documents/": ["Clients"],
      "/home/tester/Documents/Clients/": [],
      "/mnt/archive/": ["old"],
    };
    return mountScreen(
      createElement(AddProjectLocalFolderScreen, { environmentId: "environment" }),
    );
  }

  afterEach(() => {
    state.capabilities = { filesystemCreateDirectory: true, newProjectParentPath: true };
    state.places = null;
    state.createResult = null;
    state.startCloneResult = null;
  });

  it("tucks the path behind Edit path and names the folder Add project adds", async () => {
    const screen = await finder();

    expect(screen.input("~/projects/my-app")).toBeUndefined();
    expect(screen.button("Add “work”")).toBeDefined();

    await screen.pressControl("Edit path");
    expect(screen.input("~/projects/my-app")).toMatchObject({ value: "/work/", autoFocus: true });
    await act(async () => screen.input("~/projects/my-app")!.onChangeText("/work/app"));
    expect(screen.button("Add “app”")).toBeDefined();
    await act(async () => screen.input("~/projects/my-app")!.onChangeText("/work/new-idea"));
    expect(screen.button("Create & add project")).toBeDefined();

    await screen.pressControl("Edit path");
    expect(screen.input("~/projects/my-app")).toBeUndefined();
  });

  it("reveals the path field while adding the browsed folder has failed", async () => {
    state.createResult = Promise.resolve(AsyncResult.failure(Cause.fail(new Error("Disk full"))));
    const screen = await finder();
    await act(async () => screen.button("Add “work”")!.onPress());

    expect(screen.errors()).toHaveLength(1);
    expect(screen.input("~/projects/my-app")).toMatchObject({ value: "/work/", autoFocus: false });
  });

  it("jumps to a place chip and lists favorites, recent folders and locations under Places", async () => {
    const screen = await finder();
    await screen.pressRow("app");

    expect(screen.control("Videos")).toBeDefined();
    await screen.pressControl("Documents");
    expect(screen.button("Add “Documents”")).toBeDefined();
    expect(screen.control("Documents")?.accessibilityState?.selected).toBe(true);
    expect(screen.text()).not.toContain("Favorites");

    await screen.pressControl("Places");
    expect(screen.text()).toContain("Favorites");
    expect(screen.text()).toContain("Recent");
    expect(screen.text()).toContain("Locations");
    await screen.pressControl("app");
    expect(screen.button("Add “app”")).toBeDefined();
    expect(screen.text()).not.toContain("Favorites");
  });

  it("keeps a place chip lit inside a recent folder under it", async () => {
    const screen = await finder();
    // Its own folder: visited folders outlive a test, and Clients is the sidebar test's.
    state.browse["/home/tester/Documents/"] = ["Clients", "Drafts"];
    state.browse["/home/tester/Documents/Drafts/"] = [];
    await screen.pressControl("Documents");
    await screen.pressRow("Drafts");

    expect(screen.button("Add “Drafts”")).toBeDefined();
    expect(screen.control("Documents")?.accessibilityState?.selected).toBe(true);
  });

  it("opens Places with the keyboard down, and folds it, then the path field, on Back", async () => {
    const screen = await finder();
    expect(state.hardwareBack).toBeNull();
    state.dismissKeyboard.mockReset();

    await screen.pressControl("Places");
    expect(state.dismissKeyboard).toHaveBeenCalledTimes(1);
    await screen.pressControl("Edit path");
    expect(screen.text()).toContain("Favorites");
    expect(screen.control("Edit path")?.accessibilityState?.selected).toBe(true);

    await act(async () => {
      expect(state.hardwareBack?.()).toBe(true);
    });
    expect(screen.text()).not.toContain("Favorites");
    expect(screen.control("Edit path")?.accessibilityState?.selected).toBe(true);

    await act(async () => {
      expect(state.hardwareBack?.()).toBe(true);
    });
    expect(screen.control("Edit path")?.accessibilityState?.selected).toBe(false);
    expect(state.hardwareBack).toBeNull();
  });

  it("splits into a sidebar when the browser is wide, and folds it away", async () => {
    const screen = await finder({ baseDirectory: "/home/tester/Documents/Clients" });
    expect(screen.control("Places")).toBeDefined();

    await screen.layOut(700);
    expect(screen.control("Places")).toBeUndefined();
    expect(screen.text()).toContain("Favorites");
    expect(screen.text()).toContain("Locations");
    expect(screen.row("Documents")?.hostProps.accessibilityState).toEqual({ selected: true });

    await screen.pressControl("Hide sidebar");
    expect(screen.text()).not.toContain("Favorites");
    await screen.pressControl("Show sidebar");
    expect(screen.text()).toContain("Favorites");
  });

  it("splits on an unfolded Fold's 445dp pane and keeps chips below 430dp", async () => {
    const screen = await finder({ baseDirectory: "/home/tester/Documents/Clients" });

    await screen.layOut(445);
    expect(screen.control("Places")).toBeUndefined();
    expect(screen.text()).toContain("Favorites");
    // The pane beside the sidebar is narrow, so New folder is its icon alone.
    expect(screen.button("New folder")).toBeUndefined();
    expect(screen.control("New folder")).toBeDefined();

    await screen.pressControl("Hide sidebar");
    expect(screen.button("New folder")).toBeDefined();

    await screen.layOut(429);
    expect(screen.control("Places")).toBeDefined();
    expect(screen.text()).not.toContain("Favorites");
  });

  it("drops the keyboard when a folder is opened", async () => {
    const screen = await finder();
    state.dismissKeyboard.mockReset();

    await screen.pressRow("app");
    await screen.pressControl("Enclosing folder");
    await screen.pressControl("Documents");
    expect(state.dismissKeyboard).toHaveBeenCalledTimes(3);
  });

  it("holds Edit path open, not toggling, while an error keeps the path field shown", async () => {
    state.createResult = Promise.resolve(AsyncResult.failure(Cause.fail(new Error("Disk full"))));
    const screen = await finder();
    await act(async () => screen.button("Add “work”")!.onPress());

    expect(
      screen.nodes("Pressable").find((node) => node.hostProps.accessibilityLabel === "Edit path")!
        .hostProps,
    ).toMatchObject({ disabled: true, accessibilityState: { selected: true } });
  });

  it("shows home as Home in the breadcrumbs and goes up from there", async () => {
    const screen = await finder({ baseDirectory: "/home/tester/Documents/Clients" });

    expect(screen.text()).not.toContain("tester");
    await screen.pressControl("Enclosing folder");
    expect(screen.button("Add “Documents”")).toBeDefined();
  });

  it("jumps to the folder of a tapped breadcrumb", async () => {
    const screen = await finder({ baseDirectory: "/work/app" });

    await screen.pressRow("work");
    expect(screen.button("Add “work”")).toBeDefined();
  });

  it("filters the folder, searches below it, and opens a match with the search cleared", async () => {
    const screen = await finder({ baseDirectory: "/home/tester" });
    state.searchResults = {
      cl: {
        entries: [
          {
            name: "Clients",
            fullPath: "/home/tester/Projects/Clients",
            relativePath: "Projects/Clients",
          },
        ],
        truncated: true,
      },
    };
    const search = (query: string) =>
      act(async () => screen.input("Search folders")!.onChangeText(query));

    await search("z");
    expect(state.searchRequests).toEqual([]);
    expect(screen.row("zebra")).toBeDefined();
    expect(screen.row("Projects")).toBeUndefined();

    await search("cl");
    expect(state.searchRequests.at(-1)).toEqual({ rootPath: "/home/tester/", query: "cl" });
    expect(screen.row("Clients")?.textContent).toBe("ClientsProjects/Clients");
    expect(screen.row("Clients")?.hostProps.accessibilityHint).toBe("Projects/Clients");
    expect(screen.text()).toContain("Showing top matches. Refine search to narrow results.");

    await screen.pressRow("Clients");
    expect(screen.button("Add “Clients”")).toBeDefined();
    expect(screen.input("Search folders")?.value).toBe("");

    await search("zz");
    expect(screen.text()).toContain("No matching folders");
  });

  it("says a search cut short found nothing in the folders it reached", async () => {
    const screen = await finder({ baseDirectory: "/home/tester" });
    state.searchResults = { zz: { entries: [], truncated: true } };
    await act(async () => screen.input("Search folders")!.onChangeText("zz"));

    expect(screen.text()).toContain(
      "No matches in searched folders. Try a more specific search or open a subfolder.",
    );
    expect(screen.text()).not.toContain("No matching folders");
  });

  it("keeps the path field and filters one folder on a host without places or search", async () => {
    const screen = await finder({
      capabilities: { filesystemPlaces: false, filesystemSearchDirectories: false },
    });

    expect(screen.input("~/projects/my-app")?.value).toBe("/work/");
    expect(screen.button("Add project")).toBeDefined();
    expect(screen.control("Edit path")).toBeUndefined();
    expect(screen.control("Places")).toBeUndefined();

    await act(async () => screen.input("~/projects/my-app")!.onChangeText("/work/ap"));
    expect(screen.row("app")).toBeDefined();
    expect(screen.row("notes")).toBeUndefined();

    await act(async () => screen.input("Search folders")!.onChangeText("n"));
    expect(state.searchRequests).toEqual([]);
    expect(screen.row("notes")).toBeDefined();
    expect(screen.row("app")).toBeUndefined();
  });

  it("names where a clone goes, since the browser shows only its parent", async () => {
    resetFolderState([...finderScopes, AuthSourceControlWriteScope]);
    state.capabilities = { ...state.capabilities, filesystemPlaces: true };
    state.places = { homePath: "/home/tester", places: [] };
    const screen = await mountScreen(
      createElement(AddProjectDestinationScreen, {
        environmentId: "environment",
        remoteUrl: "https://example.com/owner/repo.git",
        repositoryName: "repo",
      }),
    );

    expect(screen.input("~/projects/my-app")).toBeUndefined();
    expect(screen.text()).toContain("Clones into /work/repo");
  });

  it("clones into a searched folder named after the repository, not repo/repo", async () => {
    resetFolderState([...finderScopes, AuthSourceControlWriteScope]);
    state.cloneDestinations = [];
    state.startCloneResult = Promise.resolve(
      AsyncResult.failure(Cause.fail(new Error("Clone failed"))),
    );
    state.capabilities = {
      ...state.capabilities,
      filesystemPlaces: true,
      filesystemSearchDirectories: true,
    };
    state.places = { homePath: "/home/tester", places: [] };
    state.browse = { "/work/": ["code"], "/work/code/": ["repo"], "/work/code/repo/": [] };
    state.searchResults = {
      rep: {
        entries: [{ name: "repo", fullPath: "/work/code/repo", relativePath: "code/repo" }],
        truncated: false,
      },
    };
    const screen = await mountScreen(
      createElement(AddProjectDestinationScreen, {
        environmentId: "environment",
        remoteUrl: "https://example.com/owner/repo.git",
        repositoryName: "repo",
      }),
    );

    await act(async () => screen.input("Search folders")!.onChangeText("rep"));
    await screen.pressRow("repo");
    expect(screen.text()).toContain("Clones into /work/code/repo");
    expect(screen.text()).not.toContain("repo/repo");
    await act(async () => screen.button("Clone project")!.onPress());

    expect(state.cloneDestinations).toEqual(["/work/code/repo"]);
  });
});
