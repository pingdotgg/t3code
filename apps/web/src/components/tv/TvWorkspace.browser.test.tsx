import { createBrowserHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthFilesystemReadScope,
  DEFAULT_SERVER_SETTINGS,
  RuntimeRequestId,
  EnvironmentId,
  IssueTrackerKind,
  NodeId,
  ProjectId,
  ThreadId,
  type OrchestrationV2Subagent,
  type ScopedThreadRef,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { AsyncResult } from "effect/reactivity";
import { threadEnvironment } from "~/state/threads";
import { TvQuestionCard } from "./TvPendingRequests";
import "~/index.css";
import { TvShell } from "./TvShell";
import { TvWorkspace } from "./TvWorkspace";
import { TvButton } from "./TvControls";
import { useTvPreferences } from "./tvPreferences";
import {
  expectDarkTvPopup,
  expectInside,
  tvTestId,
  tvTestProjects,
  tvTestProvider,
  tvTestThread,
  tvTestViewport,
} from "./tvTestFixtures";
import { refreshTheme } from "~/hooks/useTheme";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "~/test-fixtures";
import { applyThemeColorPreview, getStandardThemeColors } from "~/themePalette";

const workspace = vi.hoisted(() => ({
  withThread: false,
  canAddProject: false,
  projects: [] as EnvironmentProject[],
  children: [] as ReturnType<typeof tvTestThread>[],
  subagents: [] as OrchestrationV2Subagent[],
  createProject: vi.fn(),
  bindProject: vi.fn(),
  startTurn: vi.fn(),
  dismiss: vi.fn(),
  watchPr: vi.fn(),
  unlinkPr: vi.fn(),
  linkPr: vi.fn(),
  unlinkIssue: vi.fn(),
  linkedPrs: [] as ThreadPullRequestLink[],
  linkedIssues: [] as ThreadIssueLink[],
}));

const projectHosts = [
  {
    environmentId: EnvironmentId.make("tv-test-secondary"),
    label: "Workshop host",
    entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: "connected" },
  },
  {
    environmentId: tvTestId,
    label: "Living room host",
    entry: { enabled: true, target: { _tag: "RemoteConnectionTarget" } },
    connection: { phase: "connected" },
  },
];

const linkedTestConfig = {
  settings: DEFAULT_SERVER_SETTINGS,
  environment: { capabilities: { threadPullRequestWatch: true }, platform: { os: "darwin" } },
};

function threadScenario() {
  workspace.withThread = true;
  return {
    [Symbol.dispose]() {
      workspace.withThread = false;
      workspace.children = [];
      workspace.subagents = [];
      workspace.linkedPrs = [];
      workspace.linkedIssues = [];
    },
  };
}

const scratchProject = {
  ...tvTestProjects[0]!,
  id: ProjectId.make("scratch"),
  title: "Scratch workspace",
  isScratch: true as const,
};
const sidebarProjects = [
  ...tvTestProjects.map((project, index) => ({
    ...project,
    projectIcon: { kind: "monogram", text: ["Y3", "MT", "CR"][index]!, color: "blue" } as const,
  })),
  scratchProject,
];
const sidebarThreads = [
  { ...tvTestThread(0), title: "Oldest but pinned", pinnedAt: "2026-09-01T07:00:00Z" },
  { ...tvTestThread(1), title: "Review the release", latestUserMessageAt: "2026-09-03T07:00:00Z" },
  {
    ...tvTestThread(2),
    title: "Reconnect after wake",
    latestUserMessageAt: "2026-09-02T07:00:00Z",
  },
  { ...tvTestThread(3), title: "Unattached work", projectId: scratchProject.id },
  ...Array.from({ length: 36 }, (_, index) => ({
    ...tvTestThread(index + 4),
    projectId: tvTestProjects[1]!.id,
    title: `Closed task ${index}`,
    settledOverride: "settled" as const,
    settledAt: new Date(Date.UTC(2026, 8, 3, 7, -index)).toISOString(),
  })),
];

vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useProjects: () => [...(workspace.withThread ? sidebarProjects : []), ...workspace.projects],
  useHiddenThreadKeys: () => new Set(),
  useQuietThreadShells: () =>
    workspace.withThread ? [...sidebarThreads, ...workspace.children] : [],
  useQuietThreadShell: (ref: ScopedThreadRef | null) =>
    ref
      ? { ...tvTestThread(), pullRequests: workspace.linkedPrs, issues: workspace.linkedIssues }
      : null,
  useThreadStatus: () => "empty",
  useQuietThreadProjection: (ref: ScopedThreadRef | null) => {
    if (!ref) return null;
    return {
      projection: {
        ...makeThreadProjectionFixture(),
        subagents: workspace.subagents,
        providerTurns: [
          {
            tokenUsage: {
              usedTokens: 187_000,
              maxTokens: 1_000_000,
              updatedAt: "2026-09-01T07:00:00.000Z",
            },
          },
        ],
      },
    };
  },
  useThreadHistory: () => ({ hasMoreHistory: false }),
  useThreadVisibleTurnItems: (ref: ScopedThreadRef | null) =>
    ref
      ? makeStreamingTimelineFixture(
          'The TV workspace stays on the current thread when it reconnects.\n\n```ts\nconst surface = "tv";\n```',
        ).visibleTurnItems
      : [],
}));
vi.mock("../ThreadRouteView", () => ({ useOpenThreadFamily: () => {} }));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironments: () => ({ environments: workspace.canAddProject ? projectHosts : [] }),
  useConnectedEnvironmentIds: () => [],
  useEnvironment: () => ({ label: "Living room host", serverConfig: linkedTestConfig }),
  useEnvironmentIdentities: () => [{ environmentId: tvTestId, label: "Living room host" }],
  useEnvironmentProviders: () => new Map([[tvTestId, [tvTestProvider]]]),
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: (_id: unknown, scope: string) =>
    workspace.withThread && scope !== AuthFilesystemReadScope,
  readEnvironmentScope: () => workspace.withThread,
  useEnvironmentsWithScope: () =>
    new Set(workspace.canAddProject ? projectHosts.map(({ environmentId }) => environmentId) : []),
}));
vi.mock("~/hooks/useT3ProjectFileScripts", () => ({
  useT3ProjectFileState: () => ({ status: "missing", file: null, scripts: [] }),
}));
vi.mock("~/state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/server")>();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(() => linkedTestConfig);
  return {
    ...original,
    environmentServerConfigsAtom: Atom.make(() => new Map([[tvTestId, linkedTestConfig]])),
    serverEnvironment: { ...original.serverEnvironment, configValueAtom: () => config },
  };
});
vi.mock("~/state/vcs", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/vcs")>();
  return { ...original, vcsEnvironment: { ...original.vcsEnvironment, status: () => "checkout" } };
});
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (input: unknown) => ({
    data:
      input === "checkout"
        ? ({
            isRepo: true,
            hasPrimaryRemote: true,
            isDefaultRef: false,
            refName: "feat/mate-tv-remote",
            hasWorkingTreeChanges: true,
            workingTree: {
              files: [{ path: "view.tsx", insertions: 56, deletions: 12 }],
              insertions: 56,
              deletions: 12,
            },
            hasUpstream: true,
            aheadCount: 0,
            behindCount: 0,
            pr: null,
          } satisfies VcsStatusResult)
        : null,
    isPending: false,
    refresh: () => {},
  }),
}));
vi.mock("~/state/projects", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/projects")>();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...original,
    projectEnvironment: {
      ...original.projectEnvironment,
      createNew: { ...original.projectEnvironment.createNew, permissionAtom: () => allowed },
    },
  };
});
vi.mock("~/state/use-atom-command", async () => {
  const { projectEnvironment } = await import("~/state/projects");
  return {
    useAtomCommand: (command: unknown) =>
      new Map<unknown, ReturnType<typeof vi.fn>>([
        [threadEnvironment.startTurn, workspace.startTurn],
        [threadEnvironment.dismissUserInput, workspace.dismiss],
        [threadEnvironment.watchPullRequest, workspace.watchPr],
        [threadEnvironment.unlinkPullRequest, workspace.unlinkPr],
        [threadEnvironment.linkPullRequest, workspace.linkPr],
        [threadEnvironment.unlinkIssue, workspace.unlinkIssue],
        [projectEnvironment.createNew, workspace.createProject],
        [projectEnvironment.create, workspace.bindProject],
      ]).get(command) ?? vi.fn(),
  };
});
vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({}),
  useVcsInitAction: () => ({}),
  useVcsPullAction: () => ({}),
  useSourceControlActionRunning: () => false,
  useSourceControlPublishRepositoryAction: () => ({ isAllowed: false }),
}));
vi.mock("~/speech/useEnvironmentSpeechInput", () => ({
  useEnvironmentSpeechInput: ({ readDraft }: { readDraft: () => { text: string } }) => ({
    state: { phase: "idle" },
    setup: { open: false },
    submitAfterDictation: (submit: (text: string) => void) => submit(readDraft().text),
  }),
}));
vi.mock("~/state/issues", () => ({
  useIssueList: () => ({ answers: [] }),
  useLinkedIssueDetail: () => ({ state: { category: "open", name: "In progress" } }),
}));
vi.mock("~/state/pullRequests", () => ({
  usePullRequestHostList: (targets: readonly { input: { projectId?: ProjectId } }[]) => ({
    data: targets.some(({ input }) => input.projectId)
      ? {
          entries: [
            {
              projectId: tvTestProjects[0]!.id,
              environmentId: tvTestId,
              number: 23,
              title: "Release notes",
              url: "https://github.com/example/tv/pull/23",
            },
          ],
        }
      : null,
  }),
}));
vi.mock("../chat/ThreadAutomationsPanel", () => ({ ThreadAutomationsPanel: () => null }));

it("keeps the active draft when a previous draft finishes starting", async () => {
  using _thread = threadScenario();
  const started = Promise.withResolvers<AsyncResult.AsyncResult<undefined>>();
  workspace.startTurn.mockReset().mockReturnValueOnce(started.promise);
  await using screen = await render(
    <TvShell>
      <TvWorkspace />
    </TvShell>,
    { router: "/tv" },
  );
  const draft = screen.getByRole("textbox", { name: "Enter a prompt" });
  async function newDraft(project: string, prompt: string) {
    await screen.getByRole("button", { name: "New thread", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Choose a project" })
      .getByRole("button", { name: project, exact: false })
      .click();
    await draft.fill(prompt);
  }
  await newDraft("Y3 Code", "Launch draft A");
  await screen.getByRole("button", { name: "Send", exact: true }).click();
  expect(workspace.startTurn).toHaveBeenCalledTimes(1);
  await newDraft("MateTV", "Keep draft B");
  await act(() => started.resolve(AsyncResult.success(undefined)));
  expect(screen.router?.state.location.pathname).toBe("/tv");
  await expect.element(draft).toHaveValue("Keep draft B");
});

it("dismisses a dismissible question without choosing an answer", async () => {
  workspace.dismiss.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const thread = scopeThreadRef(tvTestId, ThreadId.make("question-thread"));
  const request = {
    requestId: RuntimeRequestId.make("question"),
    createdAt: "2026-09-01T07:00:00.000Z",
    responseCapability: "live" as const,
    questions: [
      {
        id: "choice",
        header: "Choice",
        question: "Continue?",
        options: [],
        allowCustomAnswer: false,
        multiSelect: false,
      },
    ],
  };
  await using screen = await render(
    <TvQuestionCard thread={thread} canOperate request={{ ...request, dismissible: false }} />,
  );
  const dismiss = screen.getByRole("button", { name: "Dismiss", exact: true });
  await expect.element(dismiss).not.toBeInTheDocument();
  await screen.rerender(
    <TvQuestionCard thread={thread} canOperate request={{ ...request, dismissible: true }} />,
  );
  await expect.element(screen.getByRole("button", { name: "Send answers" })).toBeDisabled();
  await dismiss.click();
  expect(workspace.dismiss).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: { threadId: thread.threadId, requestId: request.requestId },
  });
});

it("shows linked changes and issues, watches the PR and opens it through the thread's host", async () => {
  using _thread = threadScenario();
  await using _viewport = await tvTestViewport();
  const project = tvTestProjects[0]!;
  const threadId = tvTestThread().id;
  const time = "2026-09-01T07:00:00.000Z";
  const url = "https://github.com/example/tv/pull/17";
  const pull: ThreadPullRequestLink = {
    host: "github.com",
    repository: "example/tv",
    number: 17,
    url,
    source: "manual",
    linkedAt: time,
    stack: null,
    snapshot: {
      title: "Ship MateTV",
      state: "open",
      headBranch: "ship-tv",
      baseBranch: "main",
      isDraft: false,
      updatedAt: time,
      syncedAt: time,
      additions: 43,
      deletions: 17,
      reviewDecision: "approved",
      checksState: "passing",
    },
  };
  const issue: ThreadIssueLink = {
    projectId: project.id,
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "example/tv",
    key: "12",
    displayKey: "#12",
    title: "TV screenshots",
    url: "https://github.com/example/tv/issues/12",
    source: "manual",
    linkedAt: time,
  };
  workspace.linkedPrs = [pull];
  workspace.linkedIssues = [issue];
  workspace.watchPr.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  workspace.unlinkPr.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  workspace.unlinkIssue.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const view = () => (
    <TvShell>
      <TvWorkspace selected={scopeThreadRef(tvTestId, threadId)} />
    </TvShell>
  );
  await using screen = await render(view(), { router: "/tv" });
  const linkedTab = screen.getByRole("tab", { name: "Linked items 2", exact: true });
  await linkedTab.click();
  const prs = screen.getByRole("region", { name: "Pull requests", exact: true });
  await expect.element(prs.getByText("Ship MateTV", { exact: false })).toBeVisible();
  await expect.element(prs.getByText("ship-tv → main")).toBeVisible();
  await expect.element(prs.getByText("Approved")).toBeVisible();
  await expect.element(prs.getByText("All checks have passed")).toBeVisible();
  await expect.element(prs.getByText("+43")).toBeVisible();
  const issues = screen.getByRole("region", { name: "Linked issues", exact: true });
  await expect.element(issues.getByText("#12 · TV screenshots")).toBeVisible();
  await expect.element(issues.getByText("In progress")).toBeVisible();
  const issueLink = new URL(
    (issues.getByRole("link", { name: "Open issue" }).element() as HTMLAnchorElement).href,
  );
  expect(issueLink.pathname).toBe("/tv/issues");
  expect(issueLink.searchParams.get("environmentId")).toBe(tvTestId);
  expect(JSON.parse(issueLink.searchParams.get("issue") ?? "{}")).toMatchObject({
    projectId: project.id,
    key: "12",
  });

  const command = { threadId, host: pull.host, repository: pull.repository, number: pull.number };
  await prs.getByRole("button", { name: "Watch for changes" }).click();
  expect(workspace.watchPr).toHaveBeenLastCalledWith({
    environmentId: tvTestId,
    input: { ...command, watching: true },
  });
  workspace.linkedPrs = [
    {
      ...pull,
      watch: {
        startedAt: time,
        headSha: null,
        failedChecks: [],
        passedChecks: [],
        passed: false,
        remarksThrough: time,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      },
    },
  ];
  await screen.rerender(view());
  await expect.element(prs.getByText("Watching", { exact: true })).toBeVisible();
  await prs.getByRole("button", { name: "Stop watching" }).click();
  expect(workspace.watchPr).toHaveBeenLastCalledWith({
    environmentId: tvTestId,
    input: { ...command, watching: false },
  });
  await prs.getByRole("button", { name: "Unlink", exact: true }).click();
  expect(workspace.unlinkPr).toHaveBeenCalledWith({ environmentId: tvTestId, input: command });
  await issues.getByRole("button", { name: "Unlink", exact: true }).click();
  expect(workspace.unlinkIssue).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: {
      threadId,
      tracker: issue.tracker,
      host: issue.host,
      scope: issue.scope,
      key: issue.key,
    },
  });
  await prs.getByRole("link", { name: "View PR" }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/tv/pull-requests"));
  expect(screen.router?.state.location.search).toEqual({
    selectedUrl: url,
    environmentId: tvTestId,
    projectId: project.id,
  });
});

it("links a PR from the TV modal and dismisses it on Back without focusing the URL input", async () => {
  using _thread = threadScenario();
  await using _viewport = await tvTestViewport();
  workspace.linkPr.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const threadId = tvTestThread().id;
  await using screen = await render(
    <TvShell>
      <TvWorkspace selected={scopeThreadRef(tvTestId, threadId)} />
    </TvShell>,
    { router: "/tv" },
  );
  await screen.getByRole("tab", { name: "Linked items", exact: true }).click();
  const open = screen.getByRole("button", { name: "Link pull request", exact: true });
  const dialog = page.getByRole("dialog", { name: "Link pull request" });
  await open.click();
  const input = dialog.getByRole("textbox", { name: "Pull request URL or #42" });
  await expect.element(input).not.toHaveFocus();
  expect(window.y3TvBack?.()).toBe(true);
  await expect.element(dialog).not.toBeInTheDocument();
  await open.click();
  await dialog.getByRole("combobox", { name: "Choose an open pull request" }).click();
  await page.getByRole("option", { name: "#23 · Release notes" }).click();
  await expect.element(input).toHaveValue("https://github.com/example/tv/pull/23");
  await dialog.getByRole("button", { name: "Link pull request" }).click();
  expect(workspace.linkPr).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: expect.objectContaining({ threadId, number: 23, source: "manual" }),
  });
  await expect.element(dialog).not.toBeInTheDocument();
});

it("opens the workbench with the active conversation and project next to Git actions", async () => {
  using _thread = threadScenario();
  await using _viewport = await tvTestViewport();
  const thread = tvTestThread();
  const selected = scopeThreadRef(thread.environmentId, thread.id);
  await using screen = await render(
    <TvShell>
      <TvWorkspace selected={selected} />
    </TvShell>,
    {
      router: `/tv/${selected.environmentId}/${selected.threadId}`,
    },
  );
  const link = screen.getByRole("link", { name: "Files and Git workbench" });
  const url = new URL(link.element().getAttribute("href")!, window.location.origin);
  expect(url.pathname).toBe("/tv/files");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    tvEnvironmentId: selected.environmentId,
    tvThreadId: selected.threadId,
    tvProjectId: thread.projectId,
  });
  await link.click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/tv/files"));
});

it("dismisses the model picker without leaving the current TV route", async () => {
  using _thread = threadScenario();
  await using _viewport = await tvTestViewport();
  await page.viewport(1920, 1080);
  const previousUrl = window.location.href;
  const previousState = window.history.state;
  window.history.replaceState(null, "", "/tv/pull-requests");
  const history = createBrowserHistory();
  using _history = {
    [Symbol.dispose]() {
      history.destroy();
      window.history.replaceState(previousState, "", previousUrl);
    },
  };
  const thread = tvTestThread();
  await using screen = await render(
    <TvShell>
      <TvWorkspace selected={scopeThreadRef(thread.environmentId, thread.id)} />
    </TvShell>,
    { router: history },
  );
  const router = screen.router!;
  await screen.getByRole("link", { name: "Threads" }).click();
  await expect
    .element(screen.getByRole("link", { name: "Threads" }))
    .toHaveAttribute("aria-current", "page");
  const url = window.location.href;
  const state = window.history.state;
  const prs = screen.getByRole("link", { name: "PRs" }).element();
  const trigger = screen.getByRole("button", { name: /Codex.*GPT/ });
  const picker = page.getByRole("dialog", { name: "Choose an agent model and effort" });
  async function openPicker() {
    await trigger.click();
    await expect.element(picker).toBeVisible();
  }
  async function expectDismissedOnCurrentRoute() {
    await expect.element(picker).not.toBeInTheDocument();
    await vi.waitFor(() => expect(window.location.href).toBe(url));
    expect(router.state.location.pathname).toBe("/tv");
    expect(window.history.state).toEqual(state);
  }

  await openPicker();
  window.history.back();
  await expectDismissedOnCurrentRoute();

  await openPicker();
  expect(window.y3TvBack?.()).toBe(true);
  await expectDismissedOnCurrentRoute();
  expect(window.y3TvBack?.()).toBe(false);

  await openPicker();
  const bounds = prs.getBoundingClientRect();
  const position = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  const backdrop = document.elementFromPoint(position.x, position.y);
  expect(backdrop?.hasAttribute("data-tv-modal-backdrop")).toBe(true);
  backdrop?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
  await expect.element(picker).toBeVisible();
  await page.elementLocator(backdrop!).click({ position });
  await expectDismissedOnCurrentRoute();

  await openPicker();
  await picker.getByRole("button", { name: "Close" }).click();
  await expectDismissedOnCurrentRoute();

  window.history.back();
  await expect
    .element(screen.getByRole("link", { name: "PRs" }))
    .toHaveAttribute("aria-current", "page");
  expect(window.location.pathname).toBe("/tv/pull-requests");
});

it("keeps the workspace, highlighted code, portaled menus, and model picker dark over a light app theme", async () => {
  using _thread = threadScenario();
  await using _viewport = await tvTestViewport();
  applyThemeColorPreview(getStandardThemeColors("light"), "light", undefined);
  using _theme = { [Symbol.dispose]: () => refreshTheme() };
  await getSyntaxHighlighterPromise("ts");
  const root = document.documentElement;
  const originalColorScheme = root.style.colorScheme;
  const thread = tvTestThread();
  await using screen = await render(
    <TvShell>
      <TvWorkspace selected={scopeThreadRef(thread.environmentId, thread.id)} />
    </TvShell>,
    { router: "/tv" },
  );

  const shell = screen.getByRole("main").element();
  expect(screen.container.querySelector("select")).toBeNull();
  expect(root.classList.contains("dark")).toBe(true);
  expect(root.dataset.tvSurface).toBe("true");
  expect(root.style.colorScheme).toBe("dark");
  expect(getComputedStyle(shell).backgroundImage).toContain("radial-gradient");
  const codeBlock = screen.container.querySelector('.chat-markdown-codeblock[data-language="ts"]')!;
  expect(getComputedStyle(codeBlock).backgroundColor).toBe("rgb(14, 10, 28)");
  await vi.waitFor(() => {
    const pre = codeBlock.querySelector(".chat-markdown-shiki pre");
    expect(pre && getComputedStyle(pre).color).toBe("rgb(250, 250, 250)");
  });
  const tokenColors = new Set(
    [...codeBlock.querySelectorAll(".chat-markdown-shiki code span[style]")].map(
      (token) => getComputedStyle(token).color,
    ),
  );
  expect(tokenColors.size).toBeGreaterThan(1);
  const details = screen.getByRole("complementary", { name: "Thread details" });
  const changes = details.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toBeVisible();
  const ink = "rgb(245, 241, 255)";
  expect(getComputedStyle(changes.element()).color).toBe(ink);
  const git = details.getByRole("button", { name: /Commit.*push/i });
  expect(getComputedStyle(git.element()).color).toBe(ink);
  await details.getByRole("button", { name: "Git action options" }).click();
  const gitMenu = page.getByRole("menu");
  await expect.element(gitMenu).toBeVisible();
  expectDarkTvPopup(gitMenu.element());
  expect(getComputedStyle(gitMenu.element()).getPropertyValue("--popover-foreground").trim()).toBe(
    "#f5f1ff",
  );
  await userEvent.keyboard("{Escape}");
  await expect.element(gitMenu).not.toBeInTheDocument();
  expect(window.y3TvBack?.()).toBe(false);
  const context = details.getByRole("heading", { name: "Context window" });
  expectInside(context.element(), details.element());
  expectInside(details.getByRole("meter", { name: "Context window" }).element(), details.element());
  const weekly = details.getByRole("meter", { name: "Weekly quota" });
  expectInside(weekly.element(), details.element());
  expect(weekly.element().childElementCount).toBe(20);

  const archived = screen.getByRole("button", { name: "Archived threads" }).element();
  const archiveList = screen.getByRole("navigation", { name: "Project threads" }).element();
  expect(archiveList.getBoundingClientRect().bottom).toBeLessThan(
    archived.getBoundingClientRect().top,
  );
  expect(getComputedStyle(archiveList).scrollbarColor).not.toBe("auto");
  const display = details.getByRole("button", { name: "Display items" });
  await display.click();
  const displayMenu = page.getByRole("dialog", { name: "Display items" });
  await expect.element(displayMenu).toBeVisible();
  expectDarkTvPopup(displayMenu.element());
  expect(window.y3TvBack?.()).toBe(true);
  await expect.element(displayMenu).not.toBeInTheDocument();

  const model = screen.getByRole("button", { name: /Codex · GPT-6.2 Sol · Low/ });
  const quick = screen.getByRole("button", { name: "Continue" }).element();
  expect(quick.getBoundingClientRect().top).toBeCloseTo(
    model.element().getBoundingClientRect().top,
    0,
  );
  await model.click();

  const dialog = page.getByRole("dialog", { name: "Choose an agent model and effort" });
  await expect.element(dialog).toBeVisible();
  expectInside(dialog.element());
  expect(getComputedStyle(dialog.element()).colorScheme).toBe("dark");
  for (const locator of [
    dialog.getByRole("heading", { name: "Choose an agent model and effort" }),
    dialog.getByRole("button", { name: "Close" }),
    dialog.getByRole("button", { name: /Codex$/ }),
    dialog.getByText("Reasoning", { exact: true }),
    dialog.getByRole("button", { name: "Standard" }),
  ]) {
    expect(getComputedStyle(locator.element()).color).toBe(ink);
  }
  const low = dialog
    .getByText("Low", { exact: true })
    .elements()
    .find((element) => getComputedStyle(element).backgroundImage.includes("linear-gradient"));
  expect(low).toBeDefined();
  expect(getComputedStyle(low!).color).toBe("rgb(36, 17, 46)");
  expect(getComputedStyle(dialog.getByRole("radio", { name: "Medium" }).element()).color).toBe(
    "rgb(184, 174, 208)",
  );
  await screen.unmount();
  expect(root.classList.contains("dark")).toBe(false);
  expect(root.dataset.tvSurface).toBeUndefined();
  expect(root.style.colorScheme).toBe(originalColorScheme);
});

it("shows live and completed subagent status with provider brands and navigable rows", async () => {
  using _thread = threadScenario();
  await using _viewport = await tvTestViewport();
  const parent = tvTestThread();
  const ref = scopeThreadRef(parent.environmentId, parent.id);
  const live = tvTestThread(99);
  workspace.children = [
    {
      ...live,
      title: "Working agent",
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: parent.id,
        relationshipToParent: "subagent",
      },
      source: { ...live.source, activityRunStatus: "starting" },
    },
  ];
  const completed = ThreadId.make("completed-child");
  workspace.subagents = [
    {
      id: NodeId.make("finished-agent"),
      threadId: parent.id,
      parentNodeId: NodeId.make("parent-agent"),
      runId: null,
      origin: "app_owned",
      createdBy: "agent",
      driver: tvTestProvider.driver,
      providerInstanceId: tvTestProvider.instanceId,
      providerThreadId: null,
      childThreadId: completed,
      nativeTaskRef: null,
      prompt: "Run the checks",
      title: "Finished agent",
      model: null,
      status: "completed",
      result: null,
      startedAt: null,
      completedAt: live.source.updatedAt,
      updatedAt: live.source.updatedAt,
    },
  ];
  await using screen = await render(
    <TvShell>
      <TvWorkspace selected={ref} />
    </TvShell>,
    { router: "/tv" },
  );
  const list = screen.getByRole("navigation", { name: "Project threads" });
  const parentCard = list.getByRole("link", { name: /Oldest but pinned/ });
  const childBadge = parentCard.getByRole("img", { name: "1 active subagent" });
  await expect.element(childBadge).toBeVisible();
  expectInside(childBadge.element(), parentCard.element());
  await expect.element(parentCard.getByRole("img", { name: "Idle" })).not.toBeInTheDocument();
  await expect.element(list.getByRole("link", { name: /Working agent/ })).not.toBeInTheDocument();

  const details = screen.getByRole("complementary", { name: "Thread details" });
  await details.getByText("1 active · 2 total").click();
  const running = details.getByRole("link", { name: /Working agent/ });
  const done = details.getByRole("link", { name: /Finished agent/ });
  await expect.element(running.getByRole("img", { name: "Codex" })).toBeVisible();
  await expect.element(done.getByRole("img", { name: "Codex" })).toBeVisible();
  const runningBadge = running.getByText("Running", { exact: true });
  const doneBadge = done.getByText("Done", { exact: true });
  await expect.element(runningBadge).toBeVisible();
  await expect.element(doneBadge).toBeVisible();
  expect(getComputedStyle(runningBadge.element()).color).not.toBe(
    getComputedStyle(doneBadge.element()).color,
  );
  await done.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/tv/tv-test/completed-child"),
  );
  const child = workspace.children[0]!;
  workspace.children = [{ ...child, hasPendingUserInput: true }];
  await screen.rerender(
    <TvShell>
      <TvWorkspace selected={ref} />
    </TvShell>,
  );
  const inputBadge = parentCard.getByRole("img", { name: "Subagent needs input" });
  await expect.element(inputBadge).toBeVisible();
  await expect.element(childBadge).not.toBeInTheDocument();
  workspace.children = [
    { ...child, source: { ...child.source, activityRunStatus: null, status: "completed" } },
  ];
  await screen.rerender(
    <TvShell>
      <TvWorkspace selected={ref} />
    </TvShell>,
  );
  await expect.element(inputBadge).not.toBeInTheDocument();
  await expect.element(parentCard.getByRole("img", { name: "Idle" })).toBeVisible();
});

it("lists threads flat by pin and activity, filters by project icon, and pages the settled shelf", async () => {
  using _thread = threadScenario();
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvWorkspace />
    </TvShell>,
    { router: "/tv" },
  );
  const list = screen.getByRole("navigation", { name: "Project threads" });
  const currentLinks = list.getByRole("link");
  await expect.element(currentLinks).toHaveLength(4);
  expect(currentLinks.elements().map((element) => element.getAttribute("href"))).toEqual([
    "/tv/tv-test/thread-0",
    "/tv/tv-test/thread-1",
    "/tv/tv-test/thread-2",
    "/tv/tv-test/thread-3",
  ]);
  await expect.element(list.getByRole("heading")).not.toBeInTheDocument();
  const release = list.getByRole("link", { name: /Review the release/ });
  await expect.element(release.getByText("MT", { exact: true })).toBeVisible();
  await expect.element(release.getByRole("img", { name: "Codex" })).toBeVisible();
  await expect.element(release.getByText("Living room host")).toBeVisible();

  const filter = screen.getByRole("button", { name: "Filter by project" });
  await filter.click();
  const popover = page.getByRole("dialog", { name: "Filter by project" });
  await expect.element(popover).toBeVisible();
  expectDarkTvPopup(popover.element());
  await expect
    .element(popover.getByRole("button", { name: /Scratch workspace/ }))
    .not.toBeInTheDocument();
  const allProjects = popover.getByRole("button", { name: "All projects" });
  await expect.element(allProjects).toHaveAttribute("aria-pressed", "true");
  await expect.element(allProjects).toHaveFocus();
  const search = popover.getByRole("searchbox", { name: "Search projects" });
  await expect.element(search).not.toHaveFocus();
  await search.click();
  await expect.element(search).toHaveFocus();
  await search.fill("mate");
  await expect.element(popover.getByRole("button", { name: /cine-relay/ })).not.toBeInTheDocument();
  const option = popover.getByRole("button", { name: /MateTV/ });
  await expect.element(option.getByText("MT", { exact: true })).toBeVisible();
  await option.click();
  await expect.element(currentLinks).toHaveLength(1);
  await expect.element(release).toBeVisible();
  expect(filter.element().querySelector("[data-tv-project-filter-active]")).not.toBeNull();

  const settled = list.getByRole("button", { name: /Settled.*36/ });
  await expect.element(settled).toHaveAttribute("aria-expanded", "false");
  await settled.click();
  await expect.element(currentLinks).toHaveLength(11);
  await expect
    .element(list.getByRole("link", { name: /Closed task 0/ }).getByText("MT", { exact: true }))
    .toBeVisible();
  await list.getByRole("button", { name: "Show 25 more" }).click();
  await expect.element(currentLinks).toHaveLength(36);
  await settled.click();
  await expect.element(currentLinks).toHaveLength(1);

  const threadSearch = screen.getByRole("searchbox", { name: "Search threads" });
  await threadSearch.fill("reconnect");
  await expect.element(currentLinks).not.toBeInTheDocument();
  await filter.click();
  await expect
    .element(popover.getByRole("button", { name: /MateTV/ }))
    .toHaveAttribute("aria-pressed", "true");
  await popover.getByRole("button", { name: "All projects" }).click();
  await expect.element(list.getByRole("link", { name: /Reconnect after wake/ })).toBeVisible();
  expect(filter.element().querySelector("[data-tv-project-filter-active]")).toBeNull();

  await threadSearch.fill("");
  await filter.click();
  await popover.getByRole("button", { name: "No project", exact: true }).click();
  await expect.element(currentLinks).toHaveLength(1);
  await expect.element(list.getByRole("link", { name: /Unattached work/ })).toBeVisible();
});

it("adds a project from the filter using the active host or a selected host folder", async () => {
  using _thread = threadScenario();
  await using _viewport = await tvTestViewport();
  workspace.canAddProject = true;
  using _projects = {
    [Symbol.dispose]() {
      workspace.canAddProject = false;
      workspace.projects = [];
      workspace.createProject.mockReset();
      workspace.bindProject.mockReset();
    },
  };
  const managed = {
    ...tvTestProjects[0]!,
    id: ProjectId.make("project-orbit"),
    title: "Orbit",
    workspaceRoot: "/repo/orbit",
    projectIcon: { kind: "monogram", text: "OR", color: "blue" } as const,
  };
  workspace.createProject.mockImplementation(async () => {
    workspace.projects = [managed];
    return {
      _tag: "Success",
      value: { projectId: managed.id, workspaceRoot: managed.workspaceRoot },
    };
  });
  workspace.bindProject.mockImplementation(async ({ environmentId, input }) => {
    const bound = {
      ...managed,
      environmentId,
      id: input.projectId,
      title: input.title,
      workspaceRoot: input.workspaceRoot,
    };
    workspace.projects = [...workspace.projects, bound];
    return { _tag: "Success", value: bound };
  });
  const thread = tvTestThread();
  const tv = () => (
    <TvShell>
      <TvWorkspace selected={scopeThreadRef(thread.environmentId, thread.id)} />
    </TvShell>
  );
  await using screen = await render(tv(), { router: "/tv" });
  const filter = screen.getByRole("button", { name: "Filter by project" });
  const popover = page.getByRole("dialog", { name: "Filter by project" });
  const add = popover.getByRole("button", { name: "Add project" });
  const modal = page.getByRole("dialog", { name: "Add project" });
  await filter.click();
  await expect.element(add).toBeVisible();
  expect(window.y3TvBack?.()).toBe(true);
  await expect.element(popover).not.toBeInTheDocument();
  await filter.click();
  expect(add.element().nextElementSibling).toBe(
    popover.getByRole("button", { name: "All projects" }).element(),
  );
  await add.click();
  await expect.element(modal).toBeVisible();
  const host = modal.getByRole("combobox", { name: "Host" });
  const title = modal.getByRole("textbox", { name: "Project name" });
  const path = modal.getByRole("textbox", { name: "Host folder path" });
  const submit = modal.getByRole("button", { name: "Create project" });
  await expect.element(host).toHaveTextContent("Living room host");
  await host.click();
  const listbox = page.getByRole("listbox", { name: "Host" });
  await expect.element(listbox).toBeVisible();
  expect(window.y3TvBack?.()).toBe(true);
  await expect.element(listbox).not.toBeInTheDocument();
  await expect.element(modal).toBeVisible();
  await expect.element(submit).toBeDisabled();
  expectInside(modal.element());
  expect(getComputedStyle(modal.element()).backgroundColor).toBe("rgb(25, 19, 39)");
  await title.fill(" Orbit ");
  await submit.click();
  await expect.element(modal).not.toBeInTheDocument();
  expect(workspace.createProject).toHaveBeenCalledExactlyOnceWith({
    environmentId: tvTestId,
    input: { name: "Orbit" },
  });
  await screen.rerender(tv());
  await filter.click();
  const orbit = popover.getByRole("button", { name: /Orbit/ });
  await expect.element(orbit).toHaveAttribute("aria-pressed", "true");
  await expect.element(orbit.getByText("OR", { exact: true })).toBeVisible();
  await add.click();
  await host.click();
  await page.getByRole("option", { name: "Workshop host" }).click();
  await title.fill("Existing folder");
  await path.fill("/mnt/projects/attached");
  await submit.click();
  await expect.element(modal).not.toBeInTheDocument();
  expect(workspace.bindProject).toHaveBeenCalledExactlyOnceWith({
    environmentId: projectHosts[0]!.environmentId,
    input: {
      projectId: expect.any(String),
      title: "Existing folder",
      workspaceRoot: "/mnt/projects/attached",
    },
  });
});

function ZoomControl() {
  const [prefs, setPrefs] = useTvPreferences();
  return <TvButton onClick={() => setPrefs({ ...prefs, tvScale: 130 })}>Zoom to 130%</TvButton>;
}

it("keeps TV navigation available with no threads and restores TV zoom after remounting", async () => {
  const key = "t3.tv.display.v1";
  const previous = localStorage.getItem(key);
  localStorage.removeItem(key);
  using _preferences = {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    },
  };
  await using screen = await render(
    <TvShell>
      <TvWorkspace />
      <ZoomControl />
    </TvShell>,
    { router: "/tv" },
  );
  await expect.element(screen.getByRole("navigation", { name: "TV navigation" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "New thread" })).toBeDisabled();
  const original = screen.container
    .querySelector<HTMLElement>("[data-tv-root]")
    ?.style.getPropertyValue("--tv-font");
  await userEvent.click(screen.getByRole("button", { name: "Zoom to 130%" }));
  await screen.rerender(null);
  await screen.rerender(
    <TvShell>
      <TvWorkspace />
    </TvShell>,
  );
  await expect.element(screen.getByRole("heading", { name: "TV workspace" })).toBeVisible();
  const zoomed = screen.container
    .querySelector<HTMLElement>("[data-tv-root]")
    ?.style.getPropertyValue("--tv-font");
  expect(zoomed).not.toBe(original);
  expect(zoomed).toContain("1.3");
});
