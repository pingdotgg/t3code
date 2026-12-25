import { RegistryContext } from "@effect/atom-react";
import type {
  DeleteProjectInput,
  UpdateProjectInput,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type {
  ProjectMemoryFile,
  ProjectMemoryWrite,
  ProjectWorker,
} from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import type { Project } from "../../types";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const state = vi.hoisted(() => ({
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  projects: [] as Project[],
  hiddenCoordinator: false,
  update:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: UpdateProjectInput;
      }) => Promise<AsyncResult.Success<void> | AsyncResult.Failure<void, Error>>
    >(),
  delete:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: DeleteProjectInput;
      }) => Promise<AsyncResult.Success<void>>
    >(),
  write: vi.fn<(input: typeof ProjectMemoryWrite.Type) => Promise<ProjectMemoryFile>>(),
  readMemory: vi.fn<() => ProjectMemoryFile>(),
  openExternal: vi.fn(),
  workers: [] as ProjectWorker[],
  candidates: [] as ProjectWorker[],
  confirm: vi.fn<() => Promise<boolean>>(),
  releaseUploads: vi.fn(),
  clearDraft: vi.fn(),
  toast: vi.fn(),
  refreshFavicon: vi.fn(),
}));

// Session grants come from the server; each test drives them through these atoms.
vi.mock(import("@t3tools/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((
      ...args: Parameters<typeof actual.createEnvironmentSessionAtoms>
    ) => ({
      ...actual.createEnvironmentSessionAtoms(...args),
      sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
    })) as typeof actual.createEnvironmentSessionAtoms,
  };
});
vi.mock(import("../../state/assets"), async (original) => ({
  ...(await original()),
  refreshProjectFaviconUrl: state.refreshFavicon,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments })) as never,
  readEnvironment: ((id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id) ?? null) as never,
  usePrimaryEnvironmentId: () => primaryId,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => state.projects) as never,
  readThreadShells: () => [],
  useDestinationThreadShells: (() =>
    projectThreads().filter(
      (thread) => !state.hiddenCoordinator || !thread.id.startsWith("coordinator-"),
    )) as never,
  useQuietThreadShell: ((ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    projectThreads().find(
      (thread) => thread.environmentId === ref?.environmentId && thread.id === ref.threadId,
    ) ?? null) as never,
  useServerConfigs: (() =>
    new Map(
      environments.map((environment) => [environment.environmentId, environment.serverConfig]),
    )) as never,
  useProjectOrganizationEnvironmentIds: (() =>
    new Set(
      environments
        .filter(
          (environment) =>
            environment.serverConfig?.environment.capabilities.projectOrganization === true,
        )
        .map((environment) => environment.environmentId),
    )) as never,
  waitForProjectRemoval: async () => true,
}));
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      update: {
        run: (_registry: unknown, request: Parameters<typeof state.update>[0]) =>
          Effect.promise(() => state.update(request)),
      },
      readMemory: { run: () => Effect.succeed(state.readMemory()) },
      writeMemory: {
        permissionAtom: () => canEdit,
        run: (_registry: unknown, request: { input: typeof ProjectMemoryWrite.Type }) =>
          Effect.promise(() => state.write(request.input)),
      },
      workers: {
        run: (_registry: unknown, { input }: { input: { candidates?: boolean } }) =>
          Effect.succeed({
            workers: input.candidates ? state.candidates : state.workers,
            nextCursor: null,
          }),
      },
      delete: "delete",
    } as unknown as typeof actual.projectEnvironment,
  };
});
vi.mock(import("../../state/linkedThreadView"), async (original) => ({
  ...(await original()),
  readLinkedThreadOpen: async () => "linked" as const,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === "delete" ? state.delete : state.update) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector ? selector(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS) as never,
}));
vi.mock(import("~/localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ shell: { openExternal: state.openExternal } })) as never,
  readLocalApi: (() => ({ dialogs: { confirm: state.confirm } })) as never,
}));
vi.mock(import("~/lib/composerDraftUploads"), async (original) => ({
  ...(await original()),
  releaseProjectDraftUploads: state.releaseUploads,
}));
// No toaster is mounted in these tests; the guard's error toast is read at this seam.
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});
// These sections have separate data sources and their own tests.
vi.mock(import("./ProjectDefaultsSettings"), async (original) => ({
  ...(await original()),
  ProjectDefaultsSettings: (() => null) as never,
}));
vi.mock(import("./ProjectActionsSettings"), async (original) => ({
  ...(await original()),
  ProjectActionsSettings: (() => <div data-testid="project-actions" />) as never,
}));

vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: () => missingProjectFile,
}));

import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { ProjectsSettings } from "./ProjectsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { validateSettingsScopeSearch, type SettingsScopeSearch } from "./settingsScope";
import { retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";

const canEdit = Atom.make(true);
const memoryFile: ProjectMemoryFile = {
  name: "MEMORY.md",
  revision: "1",
  content: "disk",
  storagePath: "/srv/t3/state/project-memory/abcd/MEMORY.md",
  truncated: false,
  topics: [],
};
const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const instanceId = ProviderInstanceId.make("codex");
const environments = [primaryId, remoteId].map((environmentId) => ({
  environmentId,
  label: environmentId,
  connection: { phase: "connected" },
  serverConfig: {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    settings: DEFAULT_SERVER_SETTINGS,
    environment: {
      platform: { machine: "server" },
      capabilities: {
        projectOrganization: true,
        ...(environmentId === primaryId ? { projectCoordinator: true } : {}),
      },
    },
  },
}));
const session = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  scopes,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  },
});
const writable = () => AsyncResult.success(session([AuthOrchestrationOperateScope]));
const missingProjectFile = Atom.make(AsyncResult.initial<never, never>());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function projectThreads() {
  return state.projects.flatMap((project) =>
    [`coordinator-${project.id}`, `duplicate-${project.id}-other`].map((id) => ({
      id: ThreadId.make(id),
      title: `Lead ${project.environmentId}`,
      environmentId: project.environmentId,
      projectId: project.id,
      archivedAt: null,
      deletedAt: null,
      lineage: { relationshipToParent: null },
    })),
  );
}

function setup() {
  vi.clearAllMocks();
  state.hiddenCoordinator = false;
  state.workers = [];
  state.candidates = [];
  state.readMemory.mockReturnValue(memoryFile);
  state.write.mockImplementation(async ({ content }) => ({
    ...memoryFile,
    content,
    revision: "3",
  }));
  state.sessions.clear();
  for (const id of [primaryId, remoteId])
    state.sessions.set(id, Atom.make<SessionResult>(writable()).pipe(Atom.keepAlive));
  state.projects = [primaryId, remoteId].map((environmentId) => ({
    id: ProjectId.make(`project-${environmentId}`),
    environmentId,
    title: "Shared repo",
    workspaceRoot: `/work/${environmentId}`,
    repositoryIdentity: {
      canonicalKey: "github.com/example/shared-repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    },
    defaultModelSelection: { instanceId, model: "gpt-5-codex" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  }));
  state.update.mockImplementation(async ({ environmentId, input }) => {
    const { projectId, ...updates } = input;
    const patch = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    ) as Partial<Project>;
    state.projects = state.projects.map((project) =>
      project.environmentId === environmentId && project.id === projectId
        ? { ...project, ...patch }
        : project,
    );
    return AsyncResult.success(undefined);
  });
  state.delete.mockResolvedValue(AsyncResult.success(undefined));
  state.confirm.mockResolvedValue(true);
  useComposerDraftStore.setState({ clearProjectDraftThreadId: state.clearDraft });
}

function projectKey() {
  return buildSidebarProjectSnapshots({
    projects: state.projects,
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: primaryId,
    resolveEnvironmentLabel: (id) => id,
  })[0]!.projectKey;
}

async function mountPanel(search: Omit<SettingsScopeSearch, "project"> = {}) {
  const key = projectKey();
  const rootRoute = createRootRoute();
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const projectsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "projects",
    component: () => (
      <ProjectSettingsPanel
        projectKey={key}
        environmentId={search.machine ? EnvironmentId.make(search.machine) : null}
        checkoutKey={search.checkout ?? null}
      />
    ),
  });
  const query = new URLSearchParams({ project: key });
  for (const [name, value] of Object.entries(search)) {
    if (value !== undefined) query.set(name, value);
  }
  const router = createRouter({
    routeTree: rootRoute.addChildren([settingsRoute.addChildren([projectsRoute])]),
    history: createMemoryHistory({ initialEntries: [`/settings/projects?${query}`] }),
  });
  await router.load();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    // The panel's own route tree validates settings search params, which the default router lacks.
    await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { router: false },
    ),
  );
  await vi.waitFor(() => expect(nameInput(screen)).not.toBeNull());
  stack.move();
  return { ...screen, router };
}

async function mountSettings(search: SettingsScopeSearch) {
  const searchParams = new URLSearchParams(
    Object.entries(search).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
  );
  const route = createRootRoute({
    validateSearch: validateSettingsScopeSearch,
    component: () => (
      <SettingsScopeProvider
        search={route.useSearch()}
        onChange={(next) => void router.navigate({ to: "/settings/projects", search: () => next })}
      >
        <ProjectsSettings />
      </SettingsScopeProvider>
    ),
  });
  const router = createRouter({
    routeTree: route,
    history: createMemoryHistory({
      initialEntries: [`/settings/projects?${searchParams.toString()}`],
    }),
  });
  await router.load();
  // The settings route tree above validates scope search params, which the default router lacks.
  const screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  return { ...screen, router };
}

const nameInput = (screen: Screen) =>
  screen.container.querySelector<HTMLInputElement>('[aria-label="Project name"]')!;
const removeCheckout = (screen: Screen, root: string) =>
  screen.container.querySelector<HTMLButtonElement>(`[aria-label="Remove checkout ${root}"]`)!;
const removeAll = (screen: Screen) =>
  [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Remove all entries"),
  )!;

async function grant(id: EnvironmentId, result: SessionResult) {
  await act(async () => appAtomRegistry.set(state.sessions.get(id)!, result));
}

async function rename(screen: Screen, title: string) {
  await userEvent.fill(nameInput(screen), title);
  await userEvent.keyboard("{Enter}");
}

// The recheck reports the denial by toast; seeing it proves the recheck ran.
async function expectProjectAccessDeniedToast(title: string) {
  await vi.waitFor(() =>
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title,
        description: "This connection cannot change projects in remote.",
      }),
    ),
  );
  expect(state.toast).toHaveBeenCalledOnce();
}

describe("project overview", () => {
  const button = (name: string) => page.getByRole("button", { name, exact: true }).first();

  it("shows coordinator and memory controls only on capable members of a mixed-version group", async () => {
    setup();
    await using _panel = await mountPanel();
    await expect.element(page.getByRole("combobox", { name: "Project coordinator" })).toBeVisible();
    expect(page.getByRole("combobox", { name: "Project coordinator" }).elements()).toHaveLength(1);
    expect(page.getByRole("button", { name: "MEMORY.md" }).elements()).toHaveLength(1);
  });

  it("identifies the host and file for an oversized index and unlocks it after reload", async () => {
    setup();
    state.readMemory.mockReturnValueOnce({ ...memoryFile, truncated: true });
    await using _panel = await mountPanel();
    await userEvent.click(button("MEMORY.md"));
    const editor = page.getByRole("textbox", { name: "MEMORY.md" });
    await expect.element(editor).toHaveAttribute("readonly");
    const warning = page.getByRole("status").filter({ hasText: "Shorten MEMORY.md" });
    await expect.element(warning).toBeVisible();
    const location = page.getByText("primary · " + memoryFile.storagePath, { exact: true });
    await expect.element(location).toBeVisible();
    await expect.element(button("Save")).toBeDisabled();
    await userEvent.click(button("Reload"));
    await expect.element(editor).not.toHaveAttribute("readonly");
    expect(warning.elements()).toHaveLength(0);
    await expect.element(location).toBeVisible();
    await userEvent.fill(editor, "recovered");
    await userEvent.click(button("Save"));
    await expect.element(button("Reload")).toBeEnabled();
    await expect.element(location).toBeVisible();
    expect(state.write.mock.calls[0]?.[0]).toMatchObject({
      name: "MEMORY.md",
      content: "recovered",
    });
  });

  it("links a coordinator, shows a worker transition and opens the linked worker before unlinking", async () => {
    setup();
    state.projects = state.projects.slice(0, 1);
    const worker = {
      taskId: NodeId.make("task:review"),
      environmentId: remoteId,
      threadId: ThreadId.make("worker"),
      title: "Review work",
    };
    state.workers = [{ ...worker, state: "working", summary: "Reading files" }];
    {
      await using _panel = await mountPanel();
      await userEvent.click(page.getByRole("combobox", { name: "Project coordinator" }));
      await expect
        .element(page.getByRole("option", { name: "ry-other · Lead primary" }))
        .toBeVisible();
      await userEvent.click(page.getByRole("option", { name: "-primary · Lead primary" }));
      await userEvent.fill(
        page.getByRole("spinbutton", { name: "Rollover threshold (tokens)" }),
        "12345",
      );
      await userEvent.click(button("Save coordinator"));
      await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());
      expect(state.update.mock.calls[0]![0].input.coordinator).toEqual({
        threadId: "coordinator-project-primary",
        tokenThreshold: 12345,
        rolloverOnCacheExpiry: false,
      });
    }
    {
      await using panel = await mountPanel();
      await expect.element(page.getByRole("heading", { name: "Working · 1" })).toBeVisible();
      await expect.element(page.getByText("Reading files")).toBeVisible();
      await expect.element(page.getByText("remote / worker")).toBeVisible();
      const pullRequest = "https://github.com/example/repo/pull/42";
      state.workers = [{ ...worker, state: "waiting", summary: "Complete sign-in", pullRequest }];
      await userEvent.click(button("Refresh"));
      await expect.element(page.getByRole("heading", { name: "Waiting on you · 1" })).toBeVisible();
      await expect.element(page.getByText("Complete sign-in")).toBeVisible();
      await userEvent.click(button("Pull request"));
      expect(state.openExternal).toHaveBeenCalledWith(pullRequest);
      state.workers = [{ ...worker, state: "failed", summary: "Upload failed" }];
      await userEvent.click(button("Refresh"));
      await expect.element(page.getByRole("heading", { name: "Failed · 1" })).toBeVisible();
      await userEvent.click(button("Review work"));
      await vi.waitFor(() =>
        expect(panel.router.state.location.pathname).toBe("/linked/primary/remote/worker"),
      );
    }
    {
      await using _panel = await mountPanel();
      await userEvent.click(button("Unlink"));
      await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
      expect(state.update.mock.calls[1]![0].input.coordinator).toBeNull();
    }
  });

  it("keeps the configured coordinator in the picker when its sidebar tag is hidden", async () => {
    setup();
    state.hiddenCoordinator = true;
    state.projects = [
      {
        ...state.projects[0]!,
        coordinator: {
          threadId: ThreadId.make("coordinator-project-primary"),
          tokenThreshold: 1000,
          rolloverOnCacheExpiry: false,
        },
      },
    ];
    await using _panel = await mountPanel();
    const picker = page.getByRole("combobox", { name: "Project coordinator" });
    await expect.element(picker).toHaveTextContent("-primary · Lead primary");
    await userEvent.click(picker);
    await expect
      .element(page.getByRole("option", { name: "-primary · Lead primary" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("option", { name: "ry-other · Lead primary" }))
      .toBeVisible();
  });

  it.each(["approval", "sign-in"])(
    "shows the nested %s owner alongside the worker and opens that thread",
    async (kind) => {
      setup();
      state.projects = [
        {
          ...state.projects[0]!,
          coordinator: {
            threadId: ThreadId.make("coordinator-project-primary"),
            tokenThreshold: 1000,
            rolloverOnCacheExpiry: false,
          },
        },
      ];
      state.workers = [
        {
          threadId: ThreadId.make("worker"),
          environmentId: remoteId,
          title: "Review work",
          state: "waiting",
          ...(kind === "approval"
            ? {
                summary: "Approve tests?",
                pendingDecision: {
                  threadId: ThreadId.make("nested"),
                  requestId: RuntimeRequestId.make("request"),
                  preview: "Approve tests?",
                },
              }
            : {
                summary: "Sign in on the box",
                pendingUserActionOwner: { threadId: ThreadId.make("nested") },
              }),
        },
      ];
      await using panel = await mountPanel();
      await expect.element(page.getByText("remote / worker → remote / nested")).toBeVisible();
      await userEvent.click(button("Review work"));
      await vi.waitFor(() =>
        expect(panel.router.state.location.pathname).toBe("/linked/primary/remote/nested"),
      );
    },
  );

  it("links an existing thread and removes just that worker while keeping its coordinator", async () => {
    setup();
    const coordinator = {
      threadId: ThreadId.make("coordinator-project-primary"),
      tokenThreshold: 12345,
      rolloverOnCacheExpiry: false,
    };
    const project = { ...state.projects[0]!, coordinator };
    state.projects = [project];
    const worker: ProjectWorker = {
      threadId: ThreadId.make("existing"),
      title: "Existing conversation",
      state: "idle",
      summary: "Ready",
    };
    state.candidates = [worker];
    await using _panel = await mountPanel();
    await userEvent.click(button("Link existing thread"));
    await expect.element(button("Existing conversation")).toBeVisible();
    state.workers = [worker];
    state.candidates = [];
    await userEvent.click(button("Link worker"));
    await expect.element(button("Unlink worker")).toBeVisible();
    const link = { coordinatorId: coordinator.threadId, threadId: worker.threadId, linked: true };
    expect(state.update.mock.calls[0]?.[0]).toEqual({
      environmentId: primaryId,
      input: { projectId: project.id, worker: link },
    });
    await act(async () => appAtomRegistry.set(canEdit, false));
    try {
      await expect.element(button("Existing conversation")).toBeVisible();
      expect(page.getByRole("button", { name: "Unlink worker" }).elements()).toHaveLength(0);
      expect(page.getByRole("button", { name: "Link existing thread" }).elements()).toHaveLength(0);
    } finally {
      await act(async () => appAtomRegistry.set(canEdit, true));
    }
    state.workers = [];
    state.candidates = [worker];
    await userEvent.click(button("Unlink worker"));
    await expect.element(page.getByRole("heading", { name: "Idle & Resolved · 0" })).toBeVisible();
    expect(state.update.mock.calls[1]?.[0].input).toEqual({
      projectId: project.id,
      worker: { ...link, linked: false },
    });
    expect(state.delete).not.toHaveBeenCalled();
    await userEvent.click(button("Link existing thread"));
    await expect.element(button("Existing conversation")).toBeVisible();
  });

  it("keeps newer memory edits across navigation when an earlier save finishes", async () => {
    setup();
    state.projects = state.projects.slice(0, 1);
    const response = deferred<ProjectMemoryFile>();
    state.write.mockImplementationOnce(() => response.promise);
    const editor = page.getByRole("textbox", { name: "MEMORY.md" });
    {
      await using _panel = await mountPanel();
      await userEvent.click(button("MEMORY.md"));
      await userEvent.fill(editor, "first draft");
      await userEvent.click(button("Save"));
      await vi.waitFor(() => expect(state.write).toHaveBeenCalledOnce());
    }
    {
      await using _panel = await mountPanel();
      await expect.element(editor).toHaveValue("first draft");
      await userEvent.fill(editor, "newer draft");
      await act(async () => {
        response.resolve({ ...memoryFile, revision: "2", content: "first draft" });
        await response.promise;
      });
      await expect.element(button("Save")).toBeEnabled();
      await expect.element(editor).toHaveValue("newer draft");
    }
    {
      await using _panel = await mountPanel();
      await expect.element(editor).toHaveValue("newer draft");
      await userEvent.click(button("Save"));
      await vi.waitFor(() => expect(state.write).toHaveBeenCalledTimes(2));
      expect(state.write.mock.calls[1]![0]).toMatchObject({
        revision: "2",
        content: "newer draft",
      });
      await expect.element(button("Reload")).toBeEnabled();
    }
  });
});

describe("project organization", () => {
  it("archives the checkout on every machine while one machine is picked", async () => {
    setup();
    await using _screen = await mountPanel({ machine: primaryId });
    await userEvent.click(page.getByRole("button", { name: "Archive" }));
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(
      state.update.mock.calls.map(([request]) => [request.environmentId, request.input.archived]),
    ).toEqual([
      [primaryId, true],
      [remoteId, true],
    ]);
  });
});

describe("project settings permissions", () => {
  it("disables shared edits when any member lacks project access", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([AuthSettingsWriteScope])));
    await using screen = await mountPanel();

    expect(nameInput(screen).disabled).toBe(true);
    expect(removeAll(screen).disabled).toBe(true);
    expect(screen.container.textContent).toContain(
      "Shared settings require permission to change every checkout in this group.",
    );
    expect(state.update).not.toHaveBeenCalled();
  });

  it("renames every member when all have project access without settings access", async () => {
    setup();
    await using screen = await mountPanel();
    await rename(screen, "Renamed");
    expect(state.update.mock.calls.map(([request]) => request.environmentId)).toEqual([
      primaryId,
      remoteId,
    ]);
    expect(nameInput(screen).value).toBe("Renamed");
  });

  it("stops before the next member if its grant is revoked during an earlier update", async () => {
    setup();
    const firstUpdate = deferred<AsyncResult.Success<void>>();
    state.update.mockReturnValueOnce(firstUpdate.promise);
    await using screen = await mountPanel();
    await rename(screen, "Renamed");
    expect(state.update).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      firstUpdate.resolve(AsyncResult.success(undefined));
      await firstUpdate.promise;
    });
    await expectProjectAccessDeniedToast("Failed to rename project");
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update.mock.calls[0]![0].environmentId).toBe(primaryId);
  });

  it("disables removal for a checkout whose project grant is missing", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([])));
    await using screen = await mountPanel();
    expect(removeCheckout(screen, "/work/remote").disabled).toBe(true);
    expect(removeCheckout(screen, "/work/primary").disabled).toBe(false);
  });

  it("removes a writable checkout while removal of the mixed group stays denied", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([])));
    await using screen = await mountPanel();
    const initialHref = screen.router.state.location.href;
    expect(removeAll(screen).disabled).toBe(true);

    await userEvent.click(removeCheckout(screen, "/work/primary"));
    await vi.waitFor(() => expect(state.delete).toHaveBeenCalledOnce());
    expect(state.delete).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { projectId: state.projects[0]!.id, force: true },
    });
    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());
    expect(state.clearDraft).toHaveBeenCalledOnce();
    expect(screen.router.state.location.href).toBe(initialHref);
  });

  it("does not navigate when removal finishes after leaving for another project", async () => {
    setup();
    state.projects = [state.projects[0]!];
    const deletion = deferred<AsyncResult.Success<void>>();
    state.delete.mockReturnValueOnce(deletion.promise);
    await using screen = await mountPanel();

    await userEvent.click(page.getByRole("button", { name: "Remove project" }));
    await vi.waitFor(() => expect(state.delete).toHaveBeenCalledOnce());
    await screen.router.navigate({ to: "/settings/projects", search: { project: "another" } });
    await act(async () => deletion.resolve(AsyncResult.success(undefined)));

    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: "another" }),
    );
  });

  it("moves a draft on the removed checkout to a remaining checkout of the group", async () => {
    setup();
    const draftId = DraftId.make("draft-handed-off");
    const [primaryProject, remoteProject] = state.projects;
    const drafts = useComposerDraftStore.getState();
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(primaryId, primaryProject!.id),
      draftId,
    );
    // "Add to another machine" hands the open draft to the new checkout this way.
    drafts.setDraftThreadContext(draftId, {
      projectRef: scopeProjectRef(remoteId, remoteProject!.id),
      environmentSelection: "manual",
      loadBalancedEnvironmentId: null,
    });
    drafts.setPrompt(draftId, "keep this prompt");
    const groupDraftId = DraftId.make("draft-in-group");
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(remoteId, remoteProject!.id),
      groupDraftId,
      { group: { id: "release", name: "Release work" } },
    );
    drafts.setPrompt(groupDraftId, "keep this group prompt");
    await using screen = await mountPanel();

    await userEvent.click(removeCheckout(screen, "/work/remote"));
    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());

    for (const [id, prompt] of [
      [draftId, "keep this prompt"],
      [groupDraftId, "keep this group prompt"],
    ] as const) {
      expect(useComposerDraftStore.getState().getDraftSession(id)).toMatchObject({
        environmentId: primaryId,
        projectId: primaryProject!.id,
      });
      expect(useComposerDraftStore.getState().getComposerDraft(id)?.prompt).toBe(prompt);
    }
  });

  it("rechecks every removal target after confirmation before deleting or clearing drafts", async () => {
    setup();
    const confirmed = deferred<boolean>();
    state.confirm.mockReturnValueOnce(confirmed.promise);
    await using screen = await mountPanel();
    await userEvent.click(removeAll(screen));
    expect(state.confirm).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      confirmed.resolve(true);
      await confirmed.promise;
    });
    await expectProjectAccessDeniedToast("Failed to remove project");
    expect(state.delete).not.toHaveBeenCalled();
    expect(state.releaseUploads).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
  });

  it("does not save an edit whose grant was revoked mid-edit, and recovers when restored", async () => {
    setup();
    await using screen = await mountPanel();
    await userEvent.fill(nameInput(screen), "Renamed");
    await grant(remoteId, AsyncResult.success(session([])));
    // Chromium takes focus off a newly disabled input without firing blur. Send the
    // focusout so the save attempt runs and hits the same recheck as a real blur.
    await act(async () => {
      nameInput(screen).dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await expectProjectAccessDeniedToast("Failed to rename project");
    expect(state.update).not.toHaveBeenCalled();
    expect(nameInput(screen).disabled).toBe(true);

    await grant(remoteId, writable());
    expect(nameInput(screen).disabled).toBe(false);
    await rename(screen, "Recovered");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(nameInput(screen).value).toBe("Recovered");
  });

  it.each([
    ["loading", () => AsyncResult.initial<AuthSessionState, Error>(), false],
    [
      "failed",
      () => AsyncResult.failure<AuthSessionState, Error>(Cause.fail(new Error("Disconnected"))),
      false,
    ],
    ["refreshing", () => AsyncResult.waiting(writable()), true],
  ] as const)(
    "uses the current grant while a member's session is %s",
    async (_state, result, allowed) => {
      setup();
      await grant(remoteId, result());
      await using screen = await mountPanel();
      expect(nameInput(screen).disabled).toBe(!allowed);
      if (!allowed) return;
      await rename(screen, "Renamed");
      expect(state.update).toHaveBeenCalledTimes(2);
    },
  );
});

describe("project settings scope", () => {
  it("lists only the selected environment's projects and keeps it when one is opened", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    state.projects = [
      primaryProject!,
      {
        ...remoteProject!,
        title: "Remote only",
        repositoryIdentity: null,
      },
    ];
    await using screen = await mountSettings({ machine: primaryId });

    await expect.element(page.getByRole("button", { name: /^Shared repo/ })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /^Remote only/ }))
      .not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: /^Shared repo/ }));
    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({
        project: projectKey(),
        machine: primaryId,
      }),
    );
  });

  it("reaches each checkout on one environment and returns to all of them", async () => {
    setup();
    const [first] = state.projects;
    state.projects = [
      { ...first!, id: ProjectId.make("clone-a"), workspaceRoot: "/work/clone-a" },
      { ...first!, id: ProjectId.make("clone-b"), workspaceRoot: "/work/clone-b" },
    ];
    const key = projectKey();
    await using screen = await mountSettings({ project: key, machine: primaryId });

    await userEvent.click(page.getByRole("button", { name: "Checkout scope: All checkouts" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /clone-b/ }));

    await expect
      .element(page.getByRole("button", { name: "Checkout scope: clone-b" }))
      .toBeVisible();
    expect(screen.router.state.location.search).toMatchObject({
      project: key,
      machine: primaryId,
      checkout: expect.stringContaining("clone-b"),
    });

    await userEvent.click(page.getByRole("button", { name: "Checkout scope: clone-b" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "All checkouts" }));

    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: key, machine: primaryId }),
    );
  });
});
