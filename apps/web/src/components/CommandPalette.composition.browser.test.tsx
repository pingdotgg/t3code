import "~/index.css";

import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, render, stubGlobal } from "../../test/render";
import { CommandPalette } from "./CommandPaletteHost";
import { toastManager } from "./ui/toast";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId } from "../composerDraftStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { filesystemEnvironment } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";

const createdProject = {
  _tag: "Success",
  value: { projectId: "project-created", workspaceRoot: "/workspace/new-project" },
} as const;

const scopes = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let envVersion = 0;
  return {
    denied: undefined as string | undefined,
    sourceControl: undefined as unknown,
    isBrowsePending: false,
    localConnected: true,
    remoteConnected: true,
    subscribeEnvironments: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getEnvironmentVersion: () => envVersion,
    notifyEnvironments: () => {
      envVersion += 1;
      for (const listener of listeners) listener();
    },
    lookupRepository: vi.fn(),
    hasRemote: false,
    projects: [] as EnvironmentProject[],
    remoteProviders: [] as ServerProvider[],
    browse: vi.fn().mockResolvedValue({ _tag: "Success", value: { entries: [] } }),
    moveWorkspace: vi.fn().mockResolvedValue({ _tag: "Success" }),
    createNewProject: vi.fn<() => Promise<typeof createdProject>>(),
    openDraft: vi.fn<(projectRef?: ReturnType<typeof scopeProjectRef>) => Promise<void>>(),
    addProject:
      vi.fn<
        (command?: {
          readonly environmentId: EnvironmentId;
          readonly input: { readonly projectId: ProjectId; readonly workspaceRoot: string };
        }) => Promise<{ _tag: "Success"; value: Partial<EnvironmentProject> }>
      >(),
    waitForProject: vi.fn<() => Promise<EnvironmentProject | undefined>>(),
  };
});
const setup = (deniedScope?: string, sourceControl?: unknown, isBrowsePending = false) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.hasRemote = false;
  scopes.projects = [];
  scopes.remoteProviders = [];
  scopes.browse.mockClear();
  scopes.moveWorkspace.mockClear();
  scopes.createNewProject.mockReset().mockResolvedValue(createdProject);
  scopes.openDraft.mockReset().mockResolvedValue(undefined);
  scopes.addProject.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { id: ProjectId.make("project-cloned") },
  });
  scopes.isBrowsePending = isBrowsePending;
  scopes.localConnected = true;
  scopes.remoteConnected = true;
  scopes.waitForProject.mockReset().mockResolvedValue(undefined);
};

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom ? DEFAULT_RESOLVED_KEYBINDINGS : [],
}));
vi.mock("./ProjectFavicon", async (original) => ({
  ...(await original<typeof import("./ProjectFavicon")>()),
  ProjectFavicon: () => null,
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
  }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: scopes.openDraft,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  // The add-project destination step starts a clone and follows its project id.
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.createNew
      ? scopes.createNewProject
      : command === projectEnvironment.create
        ? scopes.addProject
        : command === projectEnvironment.moveThreadWorkspace
          ? scopes.moveWorkspace
          : async () => ({ _tag: "Success", value: { projectId: "project-cloned" } }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  // Doubles as the add-project folder scan, which finds nothing to track.
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository ? scopes.lookupRepository : scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => {
    useSyncExternalStore(scopes.subscribeEnvironments, scopes.getEnvironmentVersion);
    return {
      environments: [
        {
          environmentId: "local",
          label: "Local",
          connection: { phase: scopes.localConnected ? "connected" : "disconnected" },
          entry: { target: { _tag: "PrimaryConnectionTarget" } },
          serverConfig: {
            environment: {
              platform: { os: "linux" },
              capabilities: { projectCloneTracking: true },
            },
            settings: { addProjectBaseDirectory: "/workspace/" },
            newProjectsRoot: "/workspace/",
            providers: [],
          },
        },
        ...(scopes.hasRemote
          ? [
              {
                environmentId: "remote",
                label: "Build machine",
                connection: { phase: scopes.remoteConnected ? "connected" : "disconnected" },
                entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
                serverConfig: {
                  environment: { platform: { os: "linux" }, capabilities: {} },
                  settings: { addProjectBaseDirectory: "/remote/" },
                  providers: scopes.remoteProviders,
                },
              },
            ]
          : []),
      ],
    };
  },
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () =>
    new Map([
      ["local", []],
      ["remote", scopes.remoteProviders],
    ]),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => scopes.projects,
  usePaletteThreadShells: () => [],
  readVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
  useProjectOrganizationEnvironmentIds: () => new Set(),
  waitForProject: scopes.waitForProject,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
    isSettled: true,
    failed: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) => scope !== scopes.denied,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const browse = (id: string, partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make(id),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote &&
      (atom === browse("remote", "/remote/") ||
        atom === browse("remote", "/") ||
        atom === browse("remote", "~/"))
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === browse("remote", "/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
          : scopes.hasRemote &&
              (atom === browse("local", "/workspace/") ||
                atom === browse("local", "/") ||
                atom === browse("local", "~/"))
            ? {
                parentPath: "/workspace",
                entries: [{ name: "local-only", fullPath: "/workspace/local-only" }],
              }
            : scopes.sourceControl;
    return { data, isLoading: false, isPending: scopes.isBrowsePending };
  },
}));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

async function submitProjectAdd(source: string, input: string, draftId?: DraftId) {
  await act(() => openCommandPalette({ open: "add-project", ...(draftId && { draftId }) }));
  await page.getByText(source, { exact: true }).click();
  await page.getByRole("combobox").fill(input);
  await userEvent.keyboard("{Enter}");
}

const environmentId = EnvironmentId.make("local");

it("rejects a picked POSIX folder whose name ends in a space instead of adding its sibling", async () => {
  setup();
  scopes.projects = [
    {
      id: ProjectId.make("demo"),
      environmentId,
      title: "demo",
      workspaceRoot: "/workspace/demo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    },
  ];
  using _bridge = stubGlobal("desktopBridge", {
    getWslState: async () => null,
    pickFolder: async () => "/workspace/demo ",
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  using toast = vi.spyOn(toastManager, "add");
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Local folder", { exact: true }).click();
  await act(() =>
    (page.getByRole("button", { name: /Open in/ }).element() as HTMLButtonElement).click(),
  );

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description:
          "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
      }),
    ),
  );
  expect(scopes.addProject).not.toHaveBeenCalled();
  expect(scopes.openDraft).not.toHaveBeenCalled();
});

it.each([
  {
    submits: ["next", "right"],
    replies: [
      ["next", 0],
      ["right", 1],
    ],
    opens: "right",
  },
] as const)("opens only the newest folder when replies arrive %j", async (row) => {
  setup();
  const pending = new Map<string, PromiseWithResolvers<void>>();
  scopes.addProject.mockImplementation(async (command) => {
    if (!command) throw new Error("Missing create command");
    const reply = Promise.withResolvers<void>();
    pending.set(command.input.workspaceRoot, reply);
    await reply.promise;
    return { _tag: "Success", value: { id: command.input.projectId } };
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const [first, ...rest] = row.submits;
  await submitProjectAdd("Local folder", `/workspace/${first}`);
  for (const name of rest) {
    await page.getByRole("combobox").fill(`/workspace/${name}`);
    await userEvent.keyboard("{Enter}");
  }
  for (const [name, opens] of row.replies) {
    await act(async () => {
      const reply = pending.get(`/workspace/${name}`);
      reply?.resolve();
      await reply?.promise;
    });
    expect(scopes.openDraft).toHaveBeenCalledTimes(opens);
  }
  const creates = scopes.addProject.mock.calls.map(([command]) => command);
  expect(creates.map((command) => [command?.environmentId, command?.input.workspaceRoot])).toEqual([
    [environmentId, "/workspace/next"],
    [environmentId, "/workspace/right"],
  ]);
  const opened = creates.find(
    (command) => command?.input.workspaceRoot === `/workspace/${row.opens}`,
  );
  expect(scopes.openDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId, projectId: opened?.input.projectId }),
  );
});

it("starts a grouped project's thread on the checkout whose machine has a usable provider", async () => {
  setup();
  scopes.hasRemote = true;
  scopes.remoteProviders = [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ];
  const checkout = {
    id: ProjectId.make("demo-local"),
    environmentId,
    title: "demo",
    workspaceRoot: "/workspace/demo",
    repositoryIdentity: {
      canonicalKey: "github.com/example/demo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/demo.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  } satisfies EnvironmentProject;
  const usable = {
    ...checkout,
    id: ProjectId.make("demo-remote"),
    environmentId: EnvironmentId.make("remote"),
    workspaceRoot: "/remote/demo",
  };
  scopes.projects = [checkout, usable];
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "new-thread-in" }));
  await page.getByRole("option", { name: /demo/ }).click();

  await vi.waitFor(() => expect(scopes.openDraft).toHaveBeenCalledOnce());
  expect(scopes.openDraft).toHaveBeenCalledWith(scopeProjectRef(usable.environmentId, usable.id));
});

it.each([
  { intent: "new-thread-in", typed: "/", submitPath: "/remote/new-app" },
  { intent: "add-project", typed: "~/", submitPath: "/remote/from-add" },
] as const)(
  "switches environments while browsing folders from $intent",
  async ({ intent, typed, submitPath }) => {
    setup();
    scopes.hasRemote = true;
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: intent }));
    const combobox = page.getByRole("combobox");
    await combobox.fill(typed);

    const switcher = page.getByRole("group", { name: "Environments" });
    await expect.element(switcher).toBeVisible();
    await expect
      .element(switcher.getByRole("button", { name: "This device" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(switcher.getByRole("button", { name: "Build machine" }))
      .toHaveAttribute("aria-pressed", "false");
    await expect.element(page.getByRole("option", { name: "local-only" })).toBeVisible();

    await switcher.getByRole("button", { name: "Build machine" }).click();
    await expect
      .element(switcher.getByRole("button", { name: "Build machine" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByRole("option", { name: "app" })).toBeVisible();
    await expect.element(combobox).toHaveFocus();

    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: "app" }))
      .toHaveAttribute("data-highlighted", "");

    await combobox.fill(submitPath);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(scopes.addProject).toHaveBeenCalledOnce());
    expect(scopes.addProject).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: EnvironmentId.make("remote"),
        input: expect.objectContaining({ workspaceRoot: submitPath }),
      }),
    );
  },
);

it("hides the browse environment switcher when only one environment is connected", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "new-thread-in" }));
  await page.getByRole("combobox").fill("/");
  await expect.element(page.getByRole("group", { name: "Environments" })).not.toBeInTheDocument();
});

it("reuses an in-flight add after switching environments away and back", async () => {
  setup();
  scopes.hasRemote = true;
  const reply = Promise.withResolvers<void>();
  scopes.addProject.mockImplementation(async (command) => {
    if (!command) throw new Error("Missing create command");
    await reply.promise;
    return { _tag: "Success", value: { id: command.input.projectId } };
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  const combobox = page.getByRole("combobox");
  await combobox.fill("/workspace/slow");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(scopes.addProject).toHaveBeenCalledOnce());

  const switcher = page.getByRole("group", { name: "Environments" });
  await switcher.getByRole("button", { name: "Build machine" }).click();
  await expect
    .element(switcher.getByRole("button", { name: "Build machine" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(combobox).toHaveValue("/workspace/slow");

  await switcher.getByRole("button", { name: "This device" }).click();
  await expect
    .element(switcher.getByRole("button", { name: "This device" }))
    .toHaveAttribute("aria-pressed", "true");
  await combobox.fill("/workspace/slow");
  await userEvent.keyboard("{Enter}");
  expect(scopes.addProject).toHaveBeenCalledOnce();

  await act(async () => {
    reply.resolve();
    await reply.promise;
  });
  await vi.waitFor(() => expect(scopes.openDraft).toHaveBeenCalledOnce());
  expect(scopes.openDraft).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId,
      projectId: scopes.addProject.mock.calls[0]?.[0]?.input.projectId,
    }),
  );
});

it.each(["switch", "clear"] as const)(
  "does not open or close when an in-flight add resolves after %s leaves the environment",
  async (mode) => {
    setup();
    scopes.hasRemote = true;
    const reply = Promise.withResolvers<void>();
    scopes.addProject.mockImplementation(async (command) => {
      if (!command) throw new Error("Missing create command");
      await reply.promise;
      return { _tag: "Success", value: { id: command.input.projectId } };
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    const combobox = page.getByRole("combobox");
    const switcher = page.getByRole("group", { name: "Environments" });
    if (mode === "switch") {
      await combobox.fill("/workspace/slow-off-view");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(scopes.addProject).toHaveBeenCalledOnce());

      await switcher.getByRole("button", { name: "Build machine" }).click();
      await expect
        .element(switcher.getByRole("button", { name: "Build machine" }))
        .toHaveAttribute("aria-pressed", "true");
      await expect.element(combobox).toHaveValue("/workspace/slow-off-view");
    } else {
      await combobox.fill("/");
      await switcher.getByRole("button", { name: "Build machine" }).click();
      await expect
        .element(switcher.getByRole("button", { name: "Build machine" }))
        .toHaveAttribute("aria-pressed", "true");
      await combobox.fill("/remote/slow-clear");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(scopes.addProject).toHaveBeenCalledOnce());

      await combobox.fill("");
      await combobox.fill("/");
      await expect
        .element(switcher.getByRole("button", { name: "This device" }))
        .toHaveAttribute("aria-pressed", "true");
    }

    await act(async () => {
      reply.resolve();
      await reply.promise;
    });
    await expect.element(combobox).toBeVisible();
    expect(scopes.openDraft).not.toHaveBeenCalled();
  },
);

it("swaps an untouched Local folder default on switch, but preserves an explicitly retyped path", async () => {
  setup();
  scopes.hasRemote = true;
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByRole("option", { name: /This device/ }).click();
  await page.getByText("Local folder", { exact: true }).click();
  const combobox = page.getByRole("combobox");
  await expect.element(combobox).toHaveValue("/workspace/");

  const switcher = page.getByRole("group", { name: "Environments" });
  await switcher.getByRole("button", { name: "Build machine" }).click();
  await expect.element(combobox).toHaveValue("/remote/");

  await combobox.fill("/remote/sub");
  await combobox.fill("/remote/");
  await switcher.getByRole("button", { name: "This device" }).click();
  await expect.element(combobox).toHaveValue("/remote/");
});

it("does not silently redirect a browse add when the default environment disconnects", async () => {
  setup();
  scopes.hasRemote = true;
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "new-thread-in" }));
  const combobox = page.getByRole("combobox");
  await combobox.fill("/workspace/new-app");

  const switcher = page.getByRole("group", { name: "Environments" });
  await expect
    .element(switcher.getByRole("button", { name: "This device" }))
    .toHaveAttribute("aria-pressed", "true");

  scopes.localConnected = false;
  await act(() => scopes.notifyEnvironments());

  await expect
    .element(switcher.getByRole("button", { name: "This device" }))
    .not.toBeInTheDocument();
  await expect
    .element(switcher.getByRole("button", { name: "Build machine" }))
    .toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByRole("button", { name: "Add (Enter)" })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(scopes.addProject).not.toHaveBeenCalled();

  await switcher.getByRole("button", { name: "Build machine" }).click();
  await expect.element(switcher).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(scopes.addProject).toHaveBeenCalledOnce());
  expect(scopes.addProject).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: EnvironmentId.make("remote"),
      input: expect.objectContaining({ workspaceRoot: "/workspace/new-app" }),
    }),
  );
});

it("does not silently redirect when browsing activates on reconnect and then disconnects", async () => {
  setup();
  scopes.hasRemote = true;
  scopes.localConnected = false;
  scopes.remoteConnected = false;
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "new-thread-in" }));
  const combobox = page.getByRole("combobox");
  await combobox.fill("/workspace/new-app");

  scopes.localConnected = true;
  await act(() => scopes.notifyEnvironments());
  await expect.element(page.getByRole("button", { name: /Create & Add/ })).toBeEnabled();

  scopes.localConnected = false;
  scopes.remoteConnected = true;
  await act(() => scopes.notifyEnvironments());

  const switcher = page.getByRole("group", { name: "Environments" });
  await expect
    .element(switcher.getByRole("button", { name: "This device" }))
    .not.toBeInTheDocument();
  await expect
    .element(switcher.getByRole("button", { name: "Build machine" }))
    .toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByRole("button", { name: "Add (Enter)" })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(scopes.addProject).not.toHaveBeenCalled();

  await switcher.getByRole("button", { name: "Build machine" }).click();
  await expect.element(switcher).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(scopes.addProject).toHaveBeenCalledOnce());
  expect(scopes.addProject).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: EnvironmentId.make("remote"),
      input: expect.objectContaining({ workspaceRoot: "/workspace/new-app" }),
    }),
  );
});
