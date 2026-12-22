import type { ReactNode } from "react";
import { act } from "react";
import * as React from "react";
import { createRoot } from "react-dom/client";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import { EnvironmentId, ProjectId, WorkspaceRootId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { retargetSavedNewTaskDraft } from "../../state/use-composer-drafts";

const environmentId = EnvironmentId.make("env-1");

function project(id: string, workspaceRoot: string): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: "2026-10-26T00:00:00Z",
    updatedAt: "2026-10-26T00:00:00Z",
  };
}

const regular = project("app", "/repo/app");
const scratch = project("scratch", "/scratch");

const harness = vi.hoisted(() => ({
  platform: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  projects: undefined as readonly EnvironmentProject[] | undefined,
  projectScopes: undefined as
    | ReadonlyArray<{
        key: string;
        title: string;
        representative: EnvironmentProject;
        projects: readonly EnvironmentProject[];
        projectRefs: readonly [];
        pinned: boolean;
        archived: boolean;
      }>
    | undefined,
  selectedEnvironmentId: undefined as EnvironmentId | undefined,
  draftKey: "new-task:live" as string | null,
  hasSecuredKeys: false,
  routeDraft: {
    text: "",
    attachments: [] as const,
    project: undefined as
      | { readonly environmentId: EnvironmentId; readonly projectId: ProjectId }
      | undefined,
  },
  multiRepositoryWorkspaces: false,
  canOperate: true,
  readNewThreadProject: vi.fn((project: EnvironmentProject) => project),
  setProject: vi.fn(),
  openScratch: vi.fn(),
  createProject: vi.fn(),
  waitForProject: vi.fn(),
  selectDetail: vi.fn(),
  navigation: {
    goBack: vi.fn(),
    getState: () => ({
      routeNames: ["Thread", "NewTaskProject"],
      index: 1,
      routes: [{ name: "Thread", params: { draft: {} } }, { name: "NewTaskProject" }],
    }),
    getParent: () => undefined,
    canGoBack: () => true,
    dispatch: vi.fn(),
    navigate: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: harness.platform },
  Keyboard: { dismiss: vi.fn() },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: (props: {
    accessibilityLabel: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    disabled?: boolean;
    onPress: () => void;
    children?: ReactNode;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      role={props.accessibilityRole}
      aria-checked={props.accessibilityState?.checked}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string) => ({ type: "PUSH", name }) },
  useFocusEffect: (effect: () => () => void) => React.useEffect(effect, [effect]),
  useIsFocused: () => true,
  useNavigation: () => harness.navigation,
}));
vi.mock("../../components/ui/NavigationRow", () => ({
  NavigationRow: (props: { title: string; disabled?: boolean; onPress?: () => void }) => (
    <button aria-label={props.title} disabled={props.disabled === true} onClick={props.onPress}>
      {props.title}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={props.disabled || props.loading} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/SearchField", () => ({
  SearchField: (props: { accessibilityLabel: string; onChangeText: (value: string) => void }) => (
    <input
      aria-label={props.accessibilityLabel}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../lib/uuid", () => ({
  uuidv4: vi.fn().mockReturnValueOnce("group-project").mockReturnValue("group-command"),
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (text: string) => text }));
vi.mock("../../lib/useProjectPresentation", () => ({
  useProjectPresentation: () => ({
    capitalizeProjectNames: false,
    showRepositoryIcons: false,
    showGroupIcons: false,
  }),
}));
vi.mock("../connection/environmentStatusText", () => ({ runtimeConnectionErrorText: () => null }));
vi.mock("../../state/entities", () => ({
  useProjects: () => harness.projects ?? [regular, scratch],
  useServerConfigs: () =>
    new Map(
      [environmentId, secondEnvironmentId].map((id) => [
        id,
        {
          scratchWorkspaceRoot: "/scratch",
          environment: {
            capabilities: { multiRepositoryWorkspaces: harness.multiRepositoryWorkspaces },
          },
        },
      ]),
    ),
  waitForProject: harness.waitForProject,
}));
vi.mock("../../state/new-thread-project", () => ({
  readNewThreadProject: (project: EnvironmentProject) => harness.readNewThreadProject(project),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () =>
    new Set(harness.canOperate ? [environmentId, secondEnvironmentId] : []),
  readEnvironmentScope: () => harness.canOperate,
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { openScratch: "scratch", create: "create" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "create" ? harness.createProject : harness.openScratch,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  retargetSavedNewTaskDraft: vi.fn(),
  useComposerDraft: (key: string | null) =>
    key === null ? { text: "", attachments: [], project: undefined } : harness.routeDraft,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnectionStatus: () => ({
    connectedEnvironments: [
      { environmentId, environmentLabel: "Local", connectionState: "connected" },
      {
        environmentId: secondEnvironmentId,
        environmentLabel: "Remote",
        connectionState: "connected",
      },
    ],
  }),
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({ state: { hasReadyEnvironment: true } }),
}));
vi.mock("../sharing/IncomingShareProvider", () => ({
  useIncomingShare: () => ({ getShare: () => null, releaseShareReservation: vi.fn() }),
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => harness.selectDetail,
}));
vi.mock("./new-task-flow-provider", () => ({
  useNewTaskFlow: () => ({
    projectScopes: harness.projectScopes ?? [
      {
        key: "app",
        title: "app",
        representative: regular,
        projects: [regular],
        projectRefs: [],
        pinned: false,
        archived: false,
      },
    ],
    selectedEnvironmentId: harness.selectedEnvironmentId ?? environmentId,
    draftKey: harness.draftKey,
    hasSecuredKeys: harness.hasSecuredKeys,
    setProject: harness.setProject,
  }),
}));

beforeEach(() => {
  harness.draftKey = "new-task:live";
  harness.readNewThreadProject.mockReset().mockImplementation((p: EnvironmentProject) => p);
});

import { NewTaskRouteScreen } from "./NewTaskRouteScreen";

const secondEnvironmentId = EnvironmentId.make("env-2");
const api = project("api", "/repo/api");
const combinedProject = {
  ...project("existing-workspace", regular.workspaceRoot),
  workspaceConfig: {
    version: 1,
    primaryRootId: WorkspaceRootId.make("app"),
    roots: [regular, api].map(({ id, workspaceRoot }) => ({
      id: WorkspaceRootId.make(id),
      alias: id,
      sourcePath: workspaceRoot,
      description: "",
      accessIntent: "write" as const,
      defaultSelected: true,
    })),
  },
};

it("keeps the project picked while No project was still opening", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const opening = Promise.withResolvers<unknown>();
  harness.openScratch.mockReturnValue(opening.promise);

  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  const row = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  act(() => row("No project").click());
  await act(async () => row("app").click());
  await act(async () => opening.resolve({ _tag: "Success", value: scratch }));

  expect(harness.setProject.mock.calls).toEqual([[regular]]);
  expect(harness.navigation.goBack).toHaveBeenCalledTimes(1);
});

function renderWithSavedDraft() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const opening = Promise.withResolvers<unknown>();
  const retargeting = Promise.withResolvers<boolean>();
  harness.openScratch.mockReturnValue(opening.promise);
  vi.mocked(retargetSavedNewTaskDraft)
    .mockReset()
    .mockImplementation((_draftId, target) =>
      target.projectId === scratch.id ? retargeting.promise : Promise.resolve(true),
    );
  harness.selectDetail.mockClear();

  const container = document.createElement("div");
  const root = createRoot(container);
  const route = { params: { draftId: "existing-draft" } } as never;
  act(() => root.render(<NewTaskRouteScreen key="first" route={route} />));
  return {
    opening,
    retargeting,
    root,
    route,
    row: (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!,
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

const appDraftSelection = [
  [
    {
      name: "Thread",
      params: { draft: { environmentId, projectId: regular.id, draftId: "existing-draft" } },
    },
  ],
];

it("keeps the picked project after backing out and reopening while No project is pending", async () => {
  using screen = renderWithSavedDraft();

  act(() => screen.row("No project").click());
  act(() => screen.root.render(null));
  act(() => screen.root.render(<NewTaskRouteScreen key="second" route={screen.route} />));
  await act(async () => screen.row("app").click());
  await act(async () => {
    screen.opening.resolve({ _tag: "Success", value: scratch });
    screen.retargeting.resolve(true);
  });

  expect(harness.selectDetail.mock.calls).toEqual(appDraftSelection);
});

it("cancels the No project draft retarget when another project is picked", async () => {
  using screen = renderWithSavedDraft();

  act(() => screen.row("No project").click());
  await act(async () => screen.opening.resolve({ _tag: "Success", value: scratch }));
  const scratchSignal = vi
    .mocked(retargetSavedNewTaskDraft)
    .mock.calls.find(([, target]) => target.projectId === scratch.id)?.[2];
  expect(scratchSignal?.aborted).toBe(false);
  await act(async () => screen.row("app").click());
  expect(scratchSignal?.aborted).toBe(true);
  await act(async () => screen.retargeting.resolve(true));

  expect(harness.selectDetail.mock.calls).toEqual(appDraftSelection);
});

function renderProjectPicker(options?: {
  readonly projects?: readonly EnvironmentProject[];
  readonly multiRepositoryWorkspaces?: boolean;
  readonly canOperate?: boolean;
  readonly params?: { readonly incomingShareId: string };
}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.projects = options?.projects ?? [regular, api, scratch];
  harness.multiRepositoryWorkspaces = options?.multiRepositoryWorkspaces ?? true;
  harness.canOperate = options?.canOperate ?? true;
  harness.createProject.mockReset();
  harness.waitForProject.mockReset();
  harness.setProject.mockClear();
  harness.navigation.goBack.mockClear();

  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<NewTaskRouteScreen route={{ params: options?.params } as never} />));
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find(
      (row) => row.getAttribute("aria-label") === label || row.textContent === label,
    );
  const checkbox = (prefix: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')).find((row) =>
      row.getAttribute("aria-label")?.startsWith(prefix),
    );
  return {
    button,
    checkbox,
    search(value: string) {
      const input = container.querySelector("input")!;
      input.value = value;
      act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      harness.projects = undefined;
      harness.multiRepositoryWorkspaces = false;
      harness.canOperate = true;
    },
  };
}

if (harness.platform === "android") {
  it("keeps selection across path search, locks to the first environment, and reuses an existing workspace", async () => {
    const remote = [
      { ...project("remote-app", "/remote/app"), environmentId: secondEnvironmentId },
      { ...project("remote-api", "/remote/api"), environmentId: secondEnvironmentId },
    ];
    using screen = renderProjectPicker({
      projects: [regular, api, combinedProject, scratch, ...remote],
    });

    act(() => screen.button("Select multiple projects")!.click());
    expect(screen.checkbox("remote-api")).toBeDefined();
    expect(screen.checkbox("scratch")).toBeUndefined();
    act(() => screen.checkbox("app")!.click());
    expect(screen.checkbox("app")?.getAttribute("aria-checked")).toBe("true");
    expect(screen.checkbox("remote-api")).toBeUndefined();
    screen.search("/repo/api");
    expect(screen.checkbox("app")).toBeUndefined();
    act(() => screen.checkbox("api")!.click());
    screen.search("");
    expect(screen.checkbox("app")?.getAttribute("aria-checked")).toBe("true");

    await act(async () => screen.button("Continue")!.click());
    expect(harness.setProject).toHaveBeenCalledWith(combinedProject);
    expect(harness.createProject).not.toHaveBeenCalled();
  });

  it("discards staged projects on cancel and creates only on confirmation with an idempotent retry", async () => {
    using screen = renderProjectPicker();
    const select = () => {
      act(() => screen.button("Select multiple projects")!.click());
      act(() => screen.checkbox("app")!.click());
      act(() => screen.checkbox("api")!.click());
    };
    select();
    act(() => screen.button("Cancel")!.click());
    expect(harness.createProject).not.toHaveBeenCalled();
    expect(harness.setProject).not.toHaveBeenCalled();

    const response = Promise.withResolvers<unknown>();
    const synchronized = Promise.withResolvers<EnvironmentProject>();
    harness.createProject
      .mockReturnValueOnce(response.promise)
      .mockResolvedValue({ _tag: "Success" });
    harness.waitForProject.mockReturnValue(synchronized.promise);
    select();
    const confirm = () => screen.button("Create workspace and continue")!.click();
    act(() => {
      confirm();
      confirm();
    });
    expect(harness.createProject).toHaveBeenCalledTimes(1);
    await act(async () => response.reject(new Error("Connection lost")));
    expect(harness.setProject).not.toHaveBeenCalled();

    await act(async () => confirm());
    expect(harness.createProject).toHaveBeenCalledTimes(2);
    expect(harness.setProject).not.toHaveBeenCalled();
    expect(harness.createProject.mock.calls[1]).toEqual(harness.createProject.mock.calls[0]);
    expect(harness.createProject.mock.calls[0]?.[0]).toMatchObject({
      environmentId,
      input: {
        createWorkspaceRootIfMissing: false,
        workspaceRoot: "/repo/app",
        workspaceConfig: {
          roots: [{ sourcePath: "/repo/app" }, { sourcePath: "/repo/api" }],
        },
      },
    });
    await act(async () => synchronized.resolve(combinedProject));
    expect(harness.setProject).toHaveBeenCalledWith(combinedProject);
  });

  it.each([
    { multiRepositoryWorkspaces: false },
    { canOperate: false },
    { params: { incomingShareId: "incoming-share" } },
    { projects: [regular, { ...api, environmentId: secondEnvironmentId }] },
  ])("keeps the single-project shortcut when multi-select is unavailable (%o)", async (options) => {
    using screen = renderProjectPicker(options);
    expect(screen.button("Select multiple projects")).toBeUndefined();
    await act(async () => screen.button("app")!.click());
    expect(harness.setProject).toHaveBeenCalledWith(regular);
  });
} else {
  it("keeps the single-project picker on iOS", async () => {
    using screen = renderProjectPicker();
    expect(screen.button("Select multiple projects")).toBeUndefined();
    await act(async () => screen.button("app")!.click());
    expect(harness.setProject).toHaveBeenCalledWith(regular);
  });
}

it("locks project selection and scratch targets to the draft environment when saved secrets are present", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const remoteApp = { ...project("app", "/remote/app"), environmentId: secondEnvironmentId };
  const remoteOnly = {
    ...project("remote-only", "/remote/only"),
    environmentId: secondEnvironmentId,
  };
  harness.projects = [regular, scratch, remoteApp, remoteOnly];
  harness.projectScopes = [
    {
      key: "shared-app",
      title: "app",
      representative: remoteApp,
      projects: [remoteApp, regular],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
    {
      key: "remote-only",
      title: "remote-only",
      representative: remoteOnly,
      projects: [remoteOnly],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  harness.selectedEnvironmentId = secondEnvironmentId;
  harness.routeDraft = {
    text: pastedSecretReference("API_KEY", `/state/secrets/files/${"a".repeat(32)}`),
    attachments: [],
    project: { environmentId, projectId: regular.id },
  };
  harness.setProject.mockClear();
  harness.openScratch.mockReset().mockResolvedValue({ _tag: "Success", value: scratch });
  harness.selectDetail.mockClear();

  const container = document.createElement("div");
  const root = createRoot(container);
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      harness.projects = undefined;
      harness.projectScopes = undefined;
      harness.selectedEnvironmentId = undefined;
      harness.hasSecuredKeys = false;
      harness.routeDraft = { text: "", attachments: [], project: undefined };
    },
  };

  act(() =>
    root.render(<NewTaskRouteScreen route={{ params: { draftId: "secured-draft" } } as never} />),
  );
  expect(container.textContent).toContain(
    "Machine is locked while this draft contains saved secrets. Remove them to switch machines.",
  );
  expect(container.querySelector('[aria-label="remote-only"]')).toBeNull();
  expect(container.querySelector('[aria-label="app"]')).not.toBeNull();

  await act(async () => container.querySelector<HTMLElement>('[aria-label="No project"]')!.click());
  expect(harness.openScratch).toHaveBeenCalledWith({ environmentId, input: {} });

  // Also locks a live draft thread route when flow.hasSecuredKeys is true.
  harness.routeDraft = { text: "", attachments: [], project: undefined };
  harness.selectedEnvironmentId = environmentId;
  harness.hasSecuredKeys = true;
  harness.readNewThreadProject.mockReturnValue(remoteOnly);
  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  expect(container.textContent).toContain(
    "Machine is locked while this draft contains saved secrets. Remove them to switch machines.",
  );
  expect(container.querySelector('[aria-label="remote-only"]')).toBeNull();
  await act(async () => container.querySelector<HTMLElement>('[aria-label="app"]')!.click());
  expect(harness.readNewThreadProject).not.toHaveBeenCalled();
  expect(harness.setProject).toHaveBeenCalledWith(regular);
});

it("drops archived members on the locked machine from cross-machine groups and keeps draft stamp locking", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const archivedLocal = {
    ...project("archived-local", "/repo/archived-local"),
    archivedAt: "2026-10-26T00:00:00Z",
  };
  const openRemote = {
    ...project("archived-local", "/remote/archived-local"),
    environmentId: secondEnvironmentId,
  };
  const openLocalCopy = {
    ...project("mixed-open", "/repo/mixed-open"),
    title: "mixed",
  };
  const archivedLocalCopy = {
    ...project("mixed-archived", "/repo/mixed-archived"),
    title: "mixed",
    archivedAt: "2026-10-26T00:00:00Z",
  };
  harness.projects = [
    regular,
    scratch,
    archivedLocal,
    openRemote,
    openLocalCopy,
    archivedLocalCopy,
  ];
  harness.projectScopes = [
    {
      key: "archived-on-locked",
      title: "archived-local",
      representative: openRemote,
      projects: [openRemote, archivedLocal],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
    {
      key: "mixed-on-locked",
      title: "mixed",
      representative: archivedLocalCopy,
      projects: [archivedLocalCopy, openLocalCopy],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  // selectedEnvironmentId falls back to another machine while the live draft still stamps environmentId.
  harness.selectedEnvironmentId = secondEnvironmentId;
  harness.hasSecuredKeys = true;
  harness.routeDraft = {
    text: pastedSecretReference("API_KEY", `/state/secrets/files/${"b".repeat(32)}`),
    attachments: [],
    project: { environmentId, projectId: regular.id },
  };
  harness.setProject.mockClear();

  const container = document.createElement("div");
  const root = createRoot(container);
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      harness.projects = undefined;
      harness.projectScopes = undefined;
      harness.selectedEnvironmentId = undefined;
      harness.hasSecuredKeys = false;
      harness.routeDraft = { text: "", attachments: [], project: undefined };
    },
  };

  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  expect(container.querySelector('[aria-label="archived-local"]')).toBeNull();
  expect(container.querySelector('[aria-label="mixed"]')).not.toBeNull();
  expect(container.textContent).not.toContain("2 workspaces");

  await act(async () => container.querySelector<HTMLElement>('[aria-label="mixed"]')!.click());
  expect(harness.setProject).toHaveBeenCalledWith(openLocalCopy);
});
