import { RegistryContext } from "@effect/atom-react";
import type {
  DeleteProjectInput,
  UpdateProjectInput,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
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
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import type { Project } from "../../types";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const state = vi.hoisted(() => ({
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  projects: [] as Project[],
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
  confirm: vi.fn<() => Promise<boolean>>(),
  releaseUploads: vi.fn(),
  clearDraft: vi.fn(),
  toast: vi.fn(),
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
  useThreadShells: () => [],
  useServerConfigs: (() =>
    new Map(
      environments.map((environment) => [environment.environmentId, environment.serverConfig]),
    )) as never,
  waitForProjectRemoval: async () => true,
}));
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      update: "update",
      delete: "delete",
    } as unknown as typeof actual.projectEnvironment,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: "update" | "delete") => state[command]) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector ? selector(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS) as never,
}));
vi.mock(import("~/localApi"), async (original) => ({
  ...(await original()),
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
import { assetEnvironment } from "../../state/assets";
import { filesystemEnvironment } from "../../state/filesystem";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { ProjectsSettings } from "./ProjectsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { SettingsBreadcrumb } from "./SettingsBreadcrumb";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { validateSettingsScopeSearch, type SettingsScopeSearch } from "./settingsScope";
import { retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";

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
    environment: { platform: { machine: "server" }, capabilities: { projectOrganization: true } },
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

function setup() {
  vi.clearAllMocks();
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
        <SettingsBreadcrumb pathname="/settings/projects" />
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
    button.textContent?.includes("Remove project"),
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
    await using screen = await mountPanel();

    await userEvent.click(removeCheckout(screen, "/work/remote"));
    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());

    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
      environmentId: primaryId,
      projectId: primaryProject!.id,
    });
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "keep this prompt",
    );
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

describe("project identity reset", () => {
  const scratchIcon = { kind: "lucide", name: "message-square-dashed", color: "gray" } as const;
  const resetButton = (screen: Screen, label: string) =>
    screen.container.querySelector<HTMLButtonElement>(`[aria-label="Reset ${label} to default"]`);
  const asScratch = (project: Project): Project => ({
    ...project,
    isScratch: true,
    title: "Notes",
    workspaceRoot: "/t3/scratch",
    projectIcon: { kind: "emoji", emoji: "📝" },
  });

  it("restores a renamed scratch project's built-in name and icon", async () => {
    setup();
    state.projects = [{ ...asScratch(state.projects[0]!), faviconPath: null, projectIcon: null }];
    await using screen = await mountPanel();

    await userEvent.click(resetButton(screen, "project name")!);
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenCalledWith({
        environmentId: primaryId,
        input: { projectId: state.projects[0]!.id, title: "No project" },
      }),
    );
    const iconReset = resetButton(screen, "project icon")!;
    const iconRow = iconReset.closest('[data-slot="settings-row"]');
    await userEvent.click(iconReset);
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenLastCalledWith({
        environmentId: primaryId,
        input: { projectId: state.projects[0]!.id, faviconPath: null, projectIcon: scratchIcon },
      }),
    );
    expect(document.activeElement).toBe(iconRow);
  });

  it("resets each member of a mixed group to its own default icon", async () => {
    setup();
    const [primary, remote] = state.projects;
    state.projects = [asScratch(primary!), { ...remote!, faviconPath: "logo.png" }];
    await using screen = await mountPanel();

    expect(resetButton(screen, "project name")).toBeNull();
    await userEvent.click(resetButton(screen, "project icon")!);
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(state.update.mock.calls.map(([request]) => request)).toEqual([
      {
        environmentId: primaryId,
        input: { projectId: primary!.id, faviconPath: null, projectIcon: scratchIcon },
      },
      {
        environmentId: remoteId,
        input: { projectId: remote!.id, faviconPath: null, projectIcon: null },
      },
    ]);
  });

  it("refreshes a saved checkout's icon when a later checkout update fails", async () => {
    setup();
    state.projects = state.projects.map((project) => ({ ...project, faviconPath: "logo.png" }));
    let iconExists = false;
    const iconUrl = Atom.make(() =>
      AsyncResult.success({
        expiresAt: 4_000_000_000_000,
        relativeUrl: iconExists ? "/restored-icon.svg" : "/project-favicon-missing",
      }),
    );
    using _mount = { [Symbol.dispose]: appAtomRegistry.mount(iconUrl) };
    const createUrl = assetEnvironment.createUrl;
    using _createUrl = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation((target) =>
        target.environmentId === primaryId ? iconUrl : createUrl(target),
      );
    state.update
      .mockResolvedValueOnce(AsyncResult.success(undefined))
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Save failed"))));
    await using screen = await mountPanel();
    expect(appAtomRegistry.get(iconUrl).value.relativeUrl).toBe("/project-favicon-missing");

    iconExists = true;
    await userEvent.click(resetButton(screen, "project icon")!);

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(iconUrl).value.relativeUrl).toBe("/restored-icon.svg"),
    );
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Failed to update project icon on remote" }),
    );
  });
});

it("opens the fallback search target across all environments from a checkout", async () => {
  setup();
  const root = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => root,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const threads = createRoute({
    getParentRoute: () => settings,
    path: "threads",
    component: () => (
      <SettingsScopeProvider search={settings.useSearch()} onChange={() => {}}>
        <SettingsScopeNotice target="all" targetId="fallback-model">
          Choose all environments to edit the fallback model.
        </SettingsScopeNotice>
      </SettingsScopeProvider>
    ),
  });
  const query = new URLSearchParams({
    project: projectKey(),
    machine: primaryId,
    checkout: "primary:/work/primary",
  });
  const router = createRouter({
    routeTree: root.addChildren([settings.addChildren([threads])]),
    history: createMemoryHistory({ initialEntries: [`/settings/threads?${query}#fallback-model`] }),
  });
  await router.load();
  // This route needs the real scope-retention middleware used by settings search.
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  await userEvent.click(page.getByRole("button", { name: "Open all environments" }));
  await vi.waitFor(() => expect(router.state.location.search).toEqual({}));
  expect(router.state.location.hash).toBe("fallback-model");
});

describe("project settings scope", () => {
  const scopeMenu = () => page.getByRole("button", { name: /^Settings scope:/ });
  const primaryOption = () => page.getByRole("button", { name: /^primary/ });
  const remoteOption = () => page.getByRole("button", { name: /^remote/ });

  it("finds composed project names with decomposed accents", async () => {
    setup();
    state.projects = [
      "Préprod",
      "Pre\u0301vu",
      ...Array.from({ length: 6 }, (_, index) => `Project ${index}`),
    ].map((title, index) => ({
      ...state.projects[0]!,
      id: ProjectId.make(`project-${index}`),
      title,
      workspaceRoot: `/work/project-${index}`,
      repositoryIdentity: null,
    }));
    await using _screen = await mountSettings({});

    // The redesign's scope menu lists projects and environments as buttons under one search.
    await userEvent.click(scopeMenu());
    const match = page.getByRole("button", { name: /^Préprod/ });
    await expect.element(match).toBeVisible();
    await page.getByPlaceholder("Find a project or environment").fill("Pre\u0301prod");

    await expect.element(page.getByRole("button", { name: /^Project 0/ })).not.toBeInTheDocument();
    await expect.element(match).toBeVisible();

    await page.getByPlaceholder("Find a project or environment").fill("Pre");
    await expect.element(page.getByRole("button", { name: /^Pre\u0301vu/ })).toBeVisible();
  });

  it("offers every environment while no project is selected", async () => {
    setup();
    state.projects = state.projects.filter((project) => project.environmentId === primaryId);
    await using _screen = await mountSettings({});

    await userEvent.click(scopeMenu());
    await expect.element(primaryOption()).toBeVisible();
    await expect.element(remoteOption()).toBeVisible();
  });

  it("shows the machine-wide Actions while no project is selected", async () => {
    setup();
    await using _screen = await mountSettings({});

    await expect.element(page.getByTestId("project-actions")).toBeInTheDocument();
  });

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

    await expect
      .element(page.getByRole("button", { name: "Open Shared repo settings" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open Remote only settings" }))
      .not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Open Shared repo settings" }));
    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({
        project: projectKey(),
        machine: primaryId,
      }),
    );
  });

  it("offers only the selected project's checkout environments", async () => {
    setup();
    state.projects = state.projects.filter((project) => project.environmentId === primaryId);
    await using _screen = await mountSettings({ project: projectKey() });

    await expect.element(page.getByRole("textbox", { name: "Project name" })).toBeVisible();
    await userEvent.click(scopeMenu());
    await expect.element(primaryOption()).toBeVisible();
    await expect.element(remoteOption()).not.toBeInTheDocument();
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

    await userEvent.click(scopeMenu());
    await userEvent.click(
      page.getByRole("group", { name: "Checkout" }).getByRole("button", { name: /^clone-b/ }),
    );

    await expect
      .element(
        page.getByRole("button", { name: "Settings scope: Shared repo on primary in clone-b" }),
      )
      .toBeVisible();
    expect(screen.router.state.location.search).toMatchObject({
      project: key,
      machine: primaryId,
      checkout: expect.stringContaining("clone-b"),
    });

    await userEvent.click(scopeMenu());
    const checkouts = page.getByRole("group", { name: "Checkout" });
    await expect
      .element(checkouts.getByRole("button", { name: /^clone-b/ }))
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.click(checkouts.getByRole("button", { name: "All checkouts" }));

    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: key, machine: primaryId }),
    );
  });

  it("keeps an unknown project recoverable from any environment", async () => {
    setup();
    state.projects = state.projects.filter((project) => project.environmentId === primaryId);
    await using screen = await mountSettings({ project: "removed-project" });

    await userEvent.click(scopeMenu());
    await expect.element(primaryOption()).toBeVisible();
    await expect.element(remoteOption()).toBeVisible();
    await userEvent.click(remoteOption());
    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({
        project: "removed-project",
        machine: remoteId,
      }),
    );
  });

  it.each([
    [undefined, "This project has no checkout on this environment."],
    [
      "removed-checkout",
      "This checkout is no longer available in the selected project and environment.",
    ],
  ])("recovers a stale environment link with checkout %s", async (checkout, message) => {
    setup();
    state.projects = state.projects.filter((project) => project.environmentId === primaryId);
    const key = projectKey();
    await using screen = await mountSettings({
      project: key,
      machine: remoteId,
      ...(checkout ? { checkout } : {}),
    });

    await expect.element(page.getByText(message, { exact: true })).toBeVisible();
    await expect
      .element(
        page.getByRole("button", {
          name: `Settings scope: Shared repo on remote${checkout ? " in Unavailable checkout" : ""}`,
        }),
      )
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Show all environments" }));

    await expect
      .element(page.getByRole("textbox", { name: "Project name" }))
      .toHaveValue("Shared repo");
    expect(screen.router.state.location.search).toEqual({ project: key });
    await expect
      .element(page.getByRole("button", { name: "Settings scope: Shared repo", exact: true }))
      .toBeVisible();
    await expect.element(page.getByText(message, { exact: true })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Remove project", exact: true }))
      .toBeEnabled();
  });
});

it("returns to the project overview after removal, clearing the selection but keeping the environment", async () => {
  setup();
  state.projects = [state.projects[1]!];
  await using screen = await mountPanel({ machine: remoteId, checkout: "remote:/work/remote" });
  const removeProject = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Remove project",
  )!;

  await userEvent.click(removeProject);

  await vi.waitFor(() => {
    expect(screen.router.state.location.pathname).toBe("/settings/projects");
    expect(screen.router.state.location.search).toEqual({ machine: remoteId });
  });
});

describe("project name composition", () => {
  it.each([
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ])("does not save a partial name for $isComposing/$keyCode", async (composition) => {
    setup();
    await using screen = await mountPanel();
    const input = nameInput(screen);
    await userEvent.fill(input, "日本");
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...composition }),
      );
    });
    expect(state.update).not.toHaveBeenCalled();
    await expect.element(input).toHaveFocus();

    await userEvent.type(input, "語");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(state.projects.map((project) => project.title)).toEqual(["日本語", "日本語"]);
    await expect.element(nameInput(screen)).toHaveValue("日本語");

    await userEvent.fill(nameInput(screen), "日本語の名前");
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(4));
    expect(state.projects.map((project) => project.title)).toEqual([
      "日本語の名前",
      "日本語の名前",
    ]);
  });
});

it("shows the saved project name again after an empty name is rejected", async () => {
  setup();
  await using screen = await mountPanel();
  const input = nameInput(screen);

  await userEvent.fill(input, "   ");
  await userEvent.keyboard("{Enter}");

  await expect.element(input).toHaveValue("Shared repo");
  expect(state.toast).toHaveBeenCalledWith({
    type: "warning",
    title: "Project title cannot be empty",
  });

  await userEvent.click(input);
  await userEvent.keyboard("{Tab}");
  expect(state.toast).toHaveBeenCalledOnce();
  expect(state.update).not.toHaveBeenCalled();
});

it("returns focus to Add folder after submitting a tracked folder with Enter", async () => {
  setup();
  state.projects = [state.projects[0]!];
  await grant(
    primaryId,
    AsyncResult.success(session([AuthOrchestrationOperateScope, AuthFilesystemReadScope])),
  );
  let listCalls = 0;
  const refreshStarted = deferred<void>();
  const refreshDone = deferred<void>();
  const listFoldersAtom = Atom.make(
    Effect.gen(function* () {
      listCalls += 1;
      if (listCalls === 1) return { folders: [] };
      refreshStarted.resolve();
      yield* Effect.promise(() => refreshDone.promise);
      return { folders: [{ path: "/work/extra", name: "extra", state: "git" as const }] };
    }),
  );
  const emptyScanAtom = Atom.make(AsyncResult.success({ folders: [] }));
  const emptyBrowseAtom = Atom.make(AsyncResult.success({ parentPath: "/work", entries: [] }));
  using _list = vi
    .spyOn(filesystemEnvironment, "listFolders")
    .mockReturnValue(listFoldersAtom as never);
  using _scan = vi
    .spyOn(filesystemEnvironment, "scanFolders")
    .mockReturnValue(emptyScanAtom as never);
  using _browse = vi
    .spyOn(filesystemEnvironment, "browse")
    .mockReturnValue(emptyBrowseAtom as never);

  await using screen = await mountPanel();
  const addFolder = screen.getByRole("button", { name: "Add folder", exact: true });
  await expect.element(addFolder).toBeEnabled();
  await act(() => addFolder.element().focus());
  await userEvent.keyboard("{Enter}");

  const input = page.getByRole("textbox", { name: "Folder path" });
  await expect.element(input).toHaveFocus();
  await userEvent.fill(input, "/work/extra");
  await userEvent.keyboard("{Enter}");

  await refreshStarted.promise;
  refreshDone.resolve();

  await expect.element(addFolder).toHaveFocus();
});
