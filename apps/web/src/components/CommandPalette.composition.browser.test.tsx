import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SourceControlProviderKind,
  type ServerProvider,
  type SourceControlDiscoveryResult,
  type SourceControlRepositoryListResult,
  type SourceControlRepositorySearchResult,
  type SourceControlRepositorySummary,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, render, stubGlobal } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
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

const scopes = vi.hoisted(() => ({
  denied: undefined as string | undefined,
  sourceControl: undefined as unknown,
  isBrowsePending: false,
  lookupRepository: vi.fn(),
  listRepositories:
    vi.fn<
      (target: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly provider: SourceControlProviderKind; readonly limit?: number };
      }) => Promise<
        | { readonly _tag: "Success"; readonly value: SourceControlRepositoryListResult }
        | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> }
      >
    >(),
  searchRepositories: vi.fn<
    (target: {
      readonly environmentId: EnvironmentId;
      readonly input: {
        readonly provider: SourceControlProviderKind;
        readonly query: string;
        readonly limit?: number;
      };
    }) => Promise<
      | { readonly _tag: "Success"; readonly value: SourceControlRepositorySearchResult }
      | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> }
    >
  >(),
  offeredProviders: undefined as Readonly<Record<string, boolean>> | undefined,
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
}));
const setup = (deniedScope?: string, sourceControl?: unknown, isBrowsePending = false) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.offeredProviders = undefined;
  scopes.lookupRepository.mockReset();
  scopes.listRepositories.mockReset();
  scopes.searchRepositories.mockReset();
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
    family === sourceControlEnvironment.repository
      ? scopes.lookupRepository
      : family === sourceControlEnvironment.repositories
        ? scopes.listRepositories
        : family === sourceControlEnvironment.searchRepositories
          ? scopes.searchRepositories
          : scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: {
            addProjectBaseDirectory: "/workspace/",
            ...(scopes.offeredProviders
              ? { offeredSourceControlProviders: scopes.offeredProviders }
              : {}),
          },
          newProjectsRoot: "/workspace/",
          providers: [],
        },
      },
      ...(scopes.hasRemote
        ? [
            {
              environmentId: "remote",
              label: "Build machine",
              connection: { phase: "connected" },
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
  }),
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
    const remoteBrowse = (partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make("remote"),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote && atom === remoteBrowse("/remote/")
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === remoteBrowse("/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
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

const githubProvider = SourceControlProviderKind.make("github");
const gitlabProvider = SourceControlProviderKind.make("gitlab");

function makeSourceControlDiscovery(account = "SHKinsem"): SourceControlDiscoveryResult {
  return {
    versionControlSystems: [],
    sourceControlProviders: [
      {
        kind: githubProvider,
        label: "GitHub",
        status: "available",
        version: Option.some("2.81.0"),
        installHint: "Install gh",
        detail: Option.none(),
        auth: {
          status: "authenticated",
          account: Option.some(account),
          host: Option.some("github.com"),
          detail: Option.none(),
        },
      },
      {
        kind: gitlabProvider,
        label: "GitLab",
        status: "available",
        version: Option.some("1.50.0"),
        installHint: "Install glab",
        detail: Option.none(),
        auth: {
          status: "authenticated",
          account: Option.some(account),
          host: Option.some("gitlab.com"),
          detail: Option.none(),
        },
      },
    ],
  };
}

function makeRepositorySummary(
  nameWithOwner: string,
  options?: {
    readonly provider?: SourceControlProviderKind;
    readonly description?: string;
    readonly visibility?: "private" | "public";
  },
): SourceControlRepositorySummary {
  const provider = options?.provider ?? githubProvider;
  const host = provider === gitlabProvider ? "gitlab.com" : "github.com";
  return {
    provider,
    nameWithOwner,
    url: `https://${host}/${nameWithOwner}`,
    sshUrl: `git@${host}:${nameWithOwner}.git`,
    ...(options?.description ? { description: options.description } : {}),
    ...(options?.visibility ? { visibility: options.visibility } : {}),
  };
}

it("preloads recent repositories, fuzzy-matches multi-word queries, and supports keyboard selection", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true, gitlab: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      account: "SHKinsem",
      host: "github.com",
      repositories: [
        makeRepositorySummary("SHKinsem/t3code", { description: "AI workspace" }),
        makeRepositorySummary("SHKinsem/plan-puzzle", {
          description: "Schedule puzzle solver",
          visibility: "private",
        }),
        makeRepositorySummary("SHKinsem/PlanPuzzle", { description: "Mobile companion" }),
      ],
    },
  });

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();

  await expect.element(page.getByText("SHKinsem/t3code")).toBeVisible();
  await expect.element(page.getByText("SHKinsem/plan-puzzle")).toBeVisible();

  const input = page.getByRole("combobox");
  await userEvent.fill(input, "plan puzzle");

  await expect.element(page.getByText("SHKinsem/t3code")).not.toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: /SHKinsem\/plan-puzzle/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /SHKinsem\/PlanPuzzle/ })).toBeVisible();
  await expect.element(page.getByText("Private")).toBeVisible();

  await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");

  await expect.element(page.getByText("SHKinsem/PlanPuzzle")).toBeVisible();
  await expect.element(page.getByRole("combobox")).toHaveValue("/workspace/PlanPuzzle");
  expect(scopes.lookupRepository).not.toHaveBeenCalled();
});

it("selects the top fuzzy match directly on Enter without requiring ArrowDown", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      account: "SHKinsem",
      host: "github.com",
      repositories: [
        makeRepositorySummary("SHKinsem/t3code"),
        makeRepositorySummary("SHKinsem/plan-puzzle"),
      ],
    },
  });

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();
  await expect.element(page.getByText("SHKinsem/plan-puzzle")).toBeVisible();

  await userEvent.fill(page.getByRole("combobox"), "plan puzzle");
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByRole("combobox")).toHaveValue("/workspace/plan-puzzle");
  expect(scopes.lookupRepository).not.toHaveBeenCalled();
});

it("falls back to remote search on local miss and ignores stale responses from superseded queries", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      account: "SHKinsem",
      host: "github.com",
      repositories: [makeRepositorySummary("SHKinsem/t3code")],
    },
  });

  const firstSearch = Promise.withResolvers<{
    readonly _tag: "Success";
    readonly value: SourceControlRepositorySearchResult;
  }>();
  const secondSearch = Promise.withResolvers<{
    readonly _tag: "Success";
    readonly value: SourceControlRepositorySearchResult;
  }>();

  scopes.searchRepositories.mockImplementation((target) =>
    target.input.query === "first query" ? firstSearch.promise : secondSearch.promise,
  );

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();
  await expect.element(page.getByText("SHKinsem/t3code")).toBeVisible();

  const input = page.getByRole("combobox");
  await userEvent.fill(input, "first query");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(scopes.searchRepositories).toHaveBeenCalledTimes(1));

  await userEvent.fill(input, "second query");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(scopes.searchRepositories).toHaveBeenCalledTimes(2));

  await act(async () => {
    secondSearch.resolve({
      _tag: "Success",
      value: { supported: true, repositories: [makeRepositorySummary("org/second-hit")] },
    });
    await secondSearch.promise;
  });
  await expect.element(page.getByRole("option", { name: /org\/second-hit/ })).toBeVisible();

  await act(async () => {
    firstSearch.resolve({
      _tag: "Success",
      value: { supported: true, repositories: [makeRepositorySummary("org/stale-first-hit")] },
    });
    await firstSearch.promise;
  });

  await expect.element(page.getByRole("option", { name: /org\/second-hit/ })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /org\/stale-first-hit/ }))
    .not.toBeInTheDocument();
});

it("gracefully falls back to exact repository lookup for unsupported providers", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true, gitlab: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: { supported: false, repositories: [] },
  });
  scopes.lookupRepository.mockResolvedValue({
    _tag: "Success",
    value: makeRepositorySummary("group/project", { provider: gitlabProvider }),
  });

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitLab repository", { exact: true }).click();

  await expect
    .element(page.getByText("Enter a repository path and press Enter to look it up."))
    .toBeVisible();

  await userEvent.fill(page.getByRole("combobox"), "group/project");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(scopes.lookupRepository).toHaveBeenCalledWith({
      environmentId,
      input: { provider: gitlabProvider, repository: "group/project" },
    }),
  );
  await expect.element(page.getByRole("combobox")).toHaveValue("/workspace/project");
});

it("keeps direct owner/repo lookup working even when preloading fails", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("GitHub API rate limit exceeded.")),
  });
  scopes.lookupRepository.mockResolvedValue({
    _tag: "Success",
    value: makeRepositorySummary("SHKinsem/plan-puzzle"),
  });

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();

  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect
    .element(page.getByText("Enter a repository path and press Enter to look it up."))
    .toBeVisible();

  await userEvent.fill(page.getByRole("combobox"), "SHKinsem/plan-puzzle");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(scopes.lookupRepository).toHaveBeenCalledWith({
      environmentId,
      input: { provider: githubProvider, repository: "SHKinsem/plan-puzzle" },
    }),
  );
  await expect.element(page.getByRole("combobox")).toHaveValue("/workspace/plan-puzzle");
});

it("disables Enter and submit button while remote search is in-flight or settled with zero results", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      account: "SHKinsem",
      host: "github.com",
      repositories: [makeRepositorySummary("SHKinsem/t3code")],
    },
  });

  const remoteSearch = Promise.withResolvers<{
    readonly _tag: "Success";
    readonly value: SourceControlRepositorySearchResult;
  }>();
  scopes.searchRepositories.mockImplementation(() => remoteSearch.promise);

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();
  await expect.element(page.getByText("SHKinsem/t3code")).toBeVisible();

  // Wait for the 300ms debounced auto-search (also verifies qualifier queries like `org:acme puzzle`).
  await userEvent.fill(page.getByRole("combobox"), "org:acme puzzle");
  await vi.waitFor(() =>
    expect(scopes.searchRepositories).toHaveBeenCalledWith({
      environmentId,
      input: { provider: githubProvider, query: "org:acme puzzle", limit: 25 },
    }),
  );

  // While remote search is loading, submit button must be disabled and Enter must not call lookupRepository.
  await expect.element(page.getByRole("button", { name: /Search \(Enter\)/ })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(scopes.lookupRepository).not.toHaveBeenCalled();

  // Once remote search settles with 0 results, submit button remains disabled and Enter must not call lookupRepository.
  await act(async () => {
    remoteSearch.resolve({ _tag: "Success", value: { supported: true, repositories: [] } });
    await remoteSearch.promise;
  });
  await expect
    .element(
      page.getByText(
        "No matching repositories found. Enter owner/repo or a Git URL to look it up.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: /Lookup \(Enter\)/ })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(scopes.lookupRepository).not.toHaveBeenCalled();
});

it("falls back to the first matching repository on Enter after triggering the highlighted remote-search row", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      account: "SHKinsem",
      host: "github.com",
      repositories: [makeRepositorySummary("SHKinsem/plan-puzzle")],
    },
  });
  scopes.searchRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      repositories: [makeRepositorySummary("community/plan-puzzle-extra")],
    },
  });

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();
  await expect.element(page.getByText("SHKinsem/plan-puzzle")).toBeVisible();

  await userEvent.fill(page.getByRole("combobox"), "plan puzzle");
  await expect.element(page.getByRole("option", { name: /SHKinsem\/plan-puzzle/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Search GitHub for/ })).toBeVisible();

  // Highlight the second row ("Search GitHub for …") and press Enter so that row disappears.
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  await vi.waitFor(() => expect(scopes.searchRepositories).toHaveBeenCalledTimes(1));
  await expect
    .element(page.getByRole("option", { name: /community\/plan-puzzle-extra/ }))
    .toBeVisible();

  // Pressing Enter now must select the first repository instead of calling lookupRepository.
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("combobox")).toHaveValue("/workspace/plan-puzzle");
  expect(scopes.lookupRepository).not.toHaveBeenCalled();
});

it("keeps direct lookup at the top when pasting a cross-host URL with the same owner/repo", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      account: "SHKinsem",
      host: "github.com",
      repositories: [makeRepositorySummary("acme/app")],
    },
  });
  scopes.lookupRepository.mockResolvedValue({
    _tag: "Success",
    value: {
      provider: githubProvider,
      nameWithOwner: "acme/app",
      url: "https://ghe.corp.com/acme/app",
      sshUrl: "git@ghe.corp.com:acme/app.git",
    },
  });

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();
  await expect.element(page.getByText("acme/app")).toBeVisible();

  const gheUrl = "https://ghe.corp.com/acme/app.git";
  await userEvent.fill(page.getByRole("combobox"), gheUrl);
  await expect
    .element(page.getByRole("option", { name: /Look up https:\/\/ghe\.corp\.com\/acme\/app\.git/ }))
    .toBeVisible();

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(scopes.lookupRepository).toHaveBeenCalledWith({
      environmentId,
      input: { provider: githubProvider, repository: gheUrl },
    }),
  );
  await expect.element(page.getByText("https://ghe.corp.com/acme/app")).toBeVisible();
});

it("clears prior remote search state when navigating Back and re-entering the same provider", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      account: "SHKinsem",
      host: "github.com",
      repositories: [makeRepositorySummary("SHKinsem/t3code")],
    },
  });
  scopes.searchRepositories
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Temporary search outage")),
    })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { supported: true, repositories: [makeRepositorySummary("org/fresh-hit")] },
    });

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();
  await expect.element(page.getByText("SHKinsem/t3code")).toBeVisible();

  await userEvent.fill(page.getByRole("combobox"), "missing repo");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Temporary search outage")).toBeVisible();

  // Navigate Back to source selection via Escape, then re-enter GitHub repository.
  await userEvent.keyboard("{Escape}");
  await page.getByText("GitHub repository", { exact: true }).click();
  await expect.element(page.getByText("SHKinsem/t3code")).toBeVisible();

  // Re-typing the same query must not replay the stale error from the previous visit.
  await userEvent.fill(page.getByRole("combobox"), "missing repo");
  await expect.element(page.getByText("Temporary search outage")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(scopes.searchRepositories).toHaveBeenCalledTimes(2));
  await expect.element(page.getByRole("option", { name: /org\/fresh-hit/ })).toBeVisible();
});

it("resets remote search loading state when a search request is interrupted", async () => {
  setup(undefined, makeSourceControlDiscovery());
  scopes.offeredProviders = { github: true };
  scopes.listRepositories.mockResolvedValue({
    _tag: "Success",
    value: {
      supported: true,
      account: "SHKinsem",
      host: "github.com",
      repositories: [makeRepositorySummary("SHKinsem/t3code")],
    },
  });
  scopes.searchRepositories
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.interrupt(),
    })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { supported: true, repositories: [makeRepositorySummary("org/retried-hit")] },
    });

  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("GitHub repository", { exact: true }).click();
  await expect.element(page.getByText("SHKinsem/t3code")).toBeVisible();

  await userEvent.fill(page.getByRole("combobox"), "interrupted query");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(scopes.searchRepositories).toHaveBeenCalledTimes(1));

  // Loading state must clear so the user can retry searching immediately.
  await expect
    .element(page.getByRole("option", { name: /Search GitHub for “interrupted query”/ }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(scopes.searchRepositories).toHaveBeenCalledTimes(2));
  await expect.element(page.getByRole("option", { name: /org\/retried-hit/ })).toBeVisible();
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
