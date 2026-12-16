import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestCheck,
  type ScopedThreadRef,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { DraftId } from "~/composerDraftStore";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  title: "Test PR",
  issuesSupported: false,
  issuePortsSupported: false,
  webTargetsSupported: false,
  linkedIssueDetail: vi.fn<(...args: readonly unknown[]) => null>(() => null),
  isDraft: false,
  headSha: "shown-head",
  status: "success" as PullRequestCheck["status"],
  extraStatus: null as PullRequestCheck["status"] | null,
  mergeMethods: ["merge"] as Array<"merge" | "squash" | "rebase">,
  perform: vi.fn(),
  newThread: vi.fn(),
  prepareThread: vi.fn(),
  checkoutError: null as Error | null,
  addToast: vi.fn(),
  updateToast: vi.fn(),
  projects: [] as unknown[],
  pullRequests: [] as unknown[],
  projectMergeMethods: {} as Record<string, "merge" | "squash" | "rebase">,
  serverConfigsAtom: Symbol("serverConfigsAtom"),
}));

function serverConfigs() {
  return new Map([
    [
      EnvironmentId.make("environment"),
      {
        environment: {
          capabilities: {
            pullRequests: true,
            issues: state.issuesSupported,
            githubIssueSourcePorts: state.issuePortsSupported,
            pullRequestWebTargets: state.webTargetsSupported,
          },
        },
      },
    ],
  ]);
}

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => state.perform) as never,
}));

vi.mock(import("~/state/presentation"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      serverConfigsAtom: state.serverConfigsAtom as never,
    },
  };
});
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) => {
      if (atom === state.serverConfigsAtom) {
        const configs = serverConfigs();
        const select = rest[0] as ((value: unknown) => unknown) | undefined;
        return select ? select(configs) : configs;
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest);
    },
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  // Rows render a pull request only with a project, so this does not reach tests that pass none.
  useServerConfigs: (() => serverConfigs()) as never,
  useProjects: (() => state.projects) as never,
  useQuietThreadShell: ((ref: unknown) =>
    ref === null ? null : { branch: null, pullRequests: state.pullRequests }) as never,
}));
vi.mock(import("~/state/issues"), () => ({
  useLinkedIssueDetail: (...args) => state.linkedIssueDetail(...args),
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() =>
        Atom.make({
          environment: { capabilities: { pullRequestWebTargets: state.webTargetsSupported } },
        })) as never,
    },
  };
});

const queryData = () => ({
  projectId: ProjectId.make("project"),
  workspaceRoot: "/workspace",
  url: "https://github.com/owner/repo/pull/1",
  number: 1,
  title: state.title,
  state: "open",
  isDraft: state.isDraft,
  headSha: state.headSha,
  mergeability: "mergeable",
  headBranch: "feature",
  baseBranch: "main",
  changedFiles: 1,
  additions: 1,
  deletions: 0,
  checks: [state.status, ...(state.extraStatus ? [state.extraStatus] : [])].map((status) => ({
    name: `CI-${status}`,
    status,
    description: null,
    url: null,
  })),
  capabilities: { actions: ["merge", "ready"], mergeMethods: state.mergeMethods },
  viewerPermissions: { actions: ["merge", "ready"] },
  mergeCapabilities: {
    merge: state.mergeMethods.includes("merge"),
    squash: state.mergeMethods.includes("squash"),
    rebase: state.mergeMethods.includes("rebase"),
  },
});
vi.mock(import("~/state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuerySelector: ((_atom: unknown, select: (result: unknown) => unknown) =>
    select(AsyncResult.success(queryData()))) as never,
  useEnvironmentQueryIsNewer: () => true,
  useEnvironmentQueryRefresh: () => ({ refresh: vi.fn(), isPending: () => false }),
  useEnvironmentQuery: (() => ({
    data: {
      code: { additions: 1, deletions: 0 },
      tests: { additions: 0, deletions: 0 },
      mocks: { additions: 0, deletions: 0 },
      generated: { additions: 0, deletions: 0 },
      docs: { additions: 7, deletions: 3 },
    },
    isPending: false,
  })) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => {
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts/settings");
  return {
    ...(await original()),
    useEnvironmentSettings: ((
      _environmentId: unknown,
      select: (settings: typeof DEFAULT_SERVER_SETTINGS) => unknown,
    ) =>
      select({
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: Object.fromEntries(
          Object.entries(state.projectMergeMethods).map(([id, method]) => [
            id,
            { pullRequestMergeMethod: method },
          ]),
        ),
      })) as never,
  };
});

vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("~/state/sourceControlActions"), async (original) => ({
  ...(await original()),
  usePreparePullRequestThreadAction: (() => ({
    run: state.prepareThread,
    isAllowed: true,
    error: state.checkoutError,
  })) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.addToast,
      update: state.updateToast,
    } as never,
  };
});

import { act, render as renderUi } from "../../../test/render";
import { useComposerDraftStore } from "~/composerDraftStore";
import { removeThreadDetailsExpanded } from "~/threadDetailsExpandedStore";
import { useUiStateStore } from "~/uiStateStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { ThreadDetailsPrRow } from "./ThreadDetailsPrRow";
import { ThreadDetailsIssueRows } from "./ThreadDetailsIssueRows";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const scratchProject = {
  id: ProjectId.make("scratch"),
  environmentId: EnvironmentId.make("environment"),
  title: "No project",
  workspaceRoot: "/home/user/.t3/scratch",
  scripts: [],
};
const repositoryProject = {
  id: ProjectId.make("repository"),
  environmentId: EnvironmentId.make("environment"),
  title: "repo",
  workspaceRoot: "/work/repo",
  defaultModelSelection: null,
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.com/owner/repo",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/owner/repo.git",
    },
    provider: SourceControlProviderKind.make("github"),
    owner: "owner",
    name: "repo",
    displayName: "owner/repo",
  },
} satisfies EnvironmentProject;

const clickButton = async (scope: ParentNode, label: string) =>
  await act(async () => {
    [...scope.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === label)!
      .click();
  });

it("merges with the last selected merge method", async () => {
  await using screen = await setup();
  const { container } = screen;
  state.mergeMethods = ["merge", "squash"];
  useUiStateStore.getState().setPullRequestMergeMethod("squash");
  const rerender = () =>
    act(async () => {
      await screen.rerender(
        <ThreadDetailsPrRow
          environmentId={EnvironmentId.make("environment")}
          pr={null}
          number={1}
          status={null}
          project={repositoryProject}
          label="Test PR"
          onOpen={vi.fn()}
        />,
      );
    });
  await rerender();
  const clickMerge = async (scope: ParentNode) =>
    await act(async () => {
      [...scope.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "Merge")!
        .click();
    });
  await clickMerge(container);
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain("using squash");
  // A push that a background refresh picks up while the confirmation is open.
  state.headSha = "pushed-head";
  await rerender();
  await clickMerge(dialog);
  expect(state.perform).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        action: "merge",
        mergeMethod: "squash",
        expectedHeadSha: "shown-head",
      }),
    }),
  );
});

async function setup() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  state.perform.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.checkoutError = null;
  state.newThread.mockReset().mockResolvedValue({
    draftId: DraftId.make("new-draft"),
    threadId: ThreadId.make("new-thread"),
  });
  state.prepareThread.mockReset();
  state.addToast.mockReset().mockReturnValue("checkout-toast");
  state.updateToast.mockReset();

  state.issuesSupported = false;
  state.issuePortsSupported = false;
  state.webTargetsSupported = false;
  state.linkedIssueDetail.mockClear();
  state.title = "Test PR";
  state.headSha = "shown-head";
  state.isDraft = false;
  state.status = "success";
  state.extraStatus = null;
  state.mergeMethods = ["merge"];
  state.projects = [];
  state.pullRequests = [];
  state.projectMergeMethods = {};
  useComposerDraftStore.getState().clearComposerContent(threadRef);
  removeThreadDetailsExpanded(threadRef);
  useUiStateStore.getState().setPullRequestMergeMethod("merge");
  return renderUi(null);
}

it("adds the failing checks to a given composer instead of opening a new thread", async () => {
  await using screen = await setup();
  state.status = "failure";
  await act(async () => {
    await screen.rerender(
      <ThreadDetailsPrRow
        environmentId={EnvironmentId.make("environment")}
        pr={null}
        number={1}
        status={null}
        project={repositoryProject}
        label="Test PR"
        onOpen={vi.fn()}
        composerTarget={threadRef}
      />,
    );
  });
  await clickButton(screen.container, "Fix");
  expect(state.newThread).not.toHaveBeenCalled();
  expect(state.prepareThread).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toContain(
    "https://github.com/owner/repo/pull/1",
  );
});

const repositoryClone = {
  ...repositoryProject,
  id: ProjectId.make("clone"),
  workspaceRoot: "/work/clone",
};

const gitlabRepository = {
  ...repositoryProject,
  repositoryIdentity: {
    ...repositoryProject.repositoryIdentity,
    canonicalKey: "gitlab.test/owner/repo",
    provider: SourceControlProviderKind.make("gitlab"),
    locator: {
      ...repositoryProject.repositoryIdentity.locator,
      remoteUrl: "git@gitlab.test:owner/repo.git",
    },
  },
};

const gitlabSibling = {
  ...repositoryClone,
  repositoryIdentity: {
    ...gitlabRepository.repositoryIdentity,
    canonicalKey: "gitlab.test/owner/sibling",
    displayName: "owner/sibling",
    name: "sibling",
    locator: {
      ...gitlabRepository.repositoryIdentity.locator,
      remoteUrl: "http://gitlab.test/owner/sibling.git",
    },
  },
};

it.each([
  {
    name: "the thread's own project when it holds the repository too",
    thread: repositoryClone,
    repository: "owner/repo",
    expected: "merge",
  },
  {
    name: "the thread's project when no project holds the repository",
    thread: scratchProject,
    repository: "owner/other",
    expected: "squash",
  },
  {
    name: "the SSH project holding its repository on a source-aware server",
    thread: scratchProject,
    repository: "owner/repo",
    expected: "rebase",
    gitlab: true,
  },
  {
    name: "the SSH project's preference when borrowing an HTTP sibling for reads",
    thread: scratchProject,
    repository: "owner/repo",
    expected: "rebase",
    gitlab: true,
    sibling: true,
  },
  {
    name: "the thread's clone first in an expanded row",
    thread: repositoryClone,
    repository: "owner/repo",
    expected: "merge",
    expanded: true,
  },
  {
    name: "the thread's preference for an expanded row without a matching checkout",
    thread: scratchProject,
    repository: "owner/other",
    expected: "squash",
    expanded: true,
  },
])(
  "merges a linked pull request with $name",
  async ({ thread, repository, expected, gitlab, sibling, expanded }) => {
    await using screen = await setup();
    state.mergeMethods = ["merge", "squash", "rebase"];
    state.webTargetsSupported = gitlab === true;
    state.projects = gitlab
      ? [scratchProject, gitlabRepository, ...(sibling ? [gitlabSibling] : [])]
      : [scratchProject, repositoryProject, repositoryClone];
    state.projectMergeMethods = { scratch: "squash", repository: "rebase", clone: "merge" };
    useUiStateStore.getState().setPullRequestMergeMethod("squash");
    state.pullRequests = [
      {
        host: gitlab ? "gitlab.test" : "github.com",
        repository,
        number: 1,
        url: gitlab
          ? `http://gitlab.test/${repository}/-/merge_requests/1`
          : `https://github.com/${repository}/pull/1`,
        source: "manual",
        linkedAt: "2026-10-30T00:00:00.000Z",
        snapshot: null,
        stack: null,
      },
    ];
    if (expanded) {
      state.pullRequests.push({
        host: "github.com",
        repository: "owner/repo",
        number: 2,
        url: "https://github.com/owner/repo/pull/2",
        source: "manual",
        linkedAt: "2026-10-31T00:00:00.000Z",
        snapshot: null,
        stack: null,
      });
    }
    await act(async () => {
      await screen.rerender(
        <ThreadDetailsThreadPrRows threadRef={threadRef} project={thread as never} />,
      );
    });
    if (expanded) await clickButton(screen.container, "Show 1 more");
    await clickButton(
      expanded
        ? screen.container.querySelector("[data-thread-details-pr-list]")!
        : screen.container,
      "Merge",
    );
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain(`using ${expected}`);
    await clickButton(dialog, "Merge");
    expect(state.perform).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          action: "merge",
          number: 1,
          mergeMethod: expected,
          ...(sibling ? { projectId: gitlabSibling.id } : {}),
        }),
      }),
    );
  },
);

it("names a linked pull request row by its kind, number and title, not its URL", async () => {
  await using screen = await setup();
  state.projects = [repositoryProject];
  state.pullRequests = [
    {
      host: "github.com",
      repository: "owner/repo",
      number: 1,
      url: "https://github.com/owner/repo/pull/1",
      source: "manual",
      linkedAt: "2026-10-30T00:00:00.000Z",
      snapshot: null,
      stack: null,
    },
  ];
  await act(async () => {
    await screen.rerender(
      <ThreadDetailsThreadPrRows threadRef={threadRef} project={repositoryProject as never} />,
    );
  });
  const row = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Test PR"),
  )!;
  const name = row.getAttribute("aria-label") ?? row.textContent ?? "";
  expect(name).not.toContain("https://");
  expect(name).toMatch(/pull request/i);
  expect(name).toContain("#1");
  expect(name).toContain("Test PR");
  const exposedNumbers = [...screen.container.querySelectorAll("span")].filter(
    (span) =>
      span.textContent?.trim() === "#1" &&
      span.closest("button") === null &&
      span.closest('[aria-hidden="true"]') === null,
  );
  expect(exposedNumbers).toHaveLength(0);
});

it("names the first linked issue and reveals more issues on demand", async () => {
  await using screen = await setup();
  const issue: ThreadIssueLink = {
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "owner/repo",
    key: "123",
    projectId: ProjectId.make("repository"),
    url: "https://github.com/owner/repo/issues/123",
    source: "manual",
    linkedAt: "2026-10-30T00:00:00.000Z",
    displayKey: "#123",
    title: "Sidebar flickers on resize",
  };
  await act(async () => {
    await screen.rerender(
      <ThreadDetailsIssueRows
        links={[
          issue,
          {
            ...issue,
            key: "124",
            displayKey: "#124",
            url: "https://github.com/owner/repo/issues/124",
            title: "Tab list jumps",
          },
        ]}
        threadRef={threadRef}
      />,
    );
  });
  const row = [...screen.container.querySelectorAll("a")].find((anchor) =>
    anchor.textContent?.includes("Sidebar flickers on resize"),
  )!;
  const name = row.getAttribute("aria-label") ?? row.textContent ?? "";
  expect(name).not.toContain("https://");
  expect(name).toMatch(/issue/i);
  expect(name).toContain("#123");
  expect(name).toContain("Sidebar flickers on resize");
  const exposedKeys = [...screen.container.querySelectorAll("span")].filter(
    (span) =>
      span.textContent?.trim() === "#123" &&
      span.closest("a") === null &&
      span.closest('[aria-hidden="true"]') === null,
  );
  expect(exposedKeys).toHaveLength(0);
  const externalClick = new MouseEvent("click", { bubbles: true, cancelable: true });
  await act(async () => {
    row.dispatchEvent(externalClick);
  });
  expect(externalClick.defaultPrevented).toBe(false);
  const extra = screen.getByRole("link", { name: "Issue #124: Tab list jumps" });
  await expect.element(extra).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Show 1 more" }).click();
  await expect.element(extra).toBeVisible();
  // The details card leaves this list out of its density measurement.
  expect(extra.element().closest("[data-thread-details-issue-list]")).not.toBeNull();
  await screen.getByRole("button", { name: "Show less" }).click();
  await expect.element(extra).not.toBeInTheDocument();
});

it.each([
  ["http://github.com/owner/repo/issues/123", "github.com", true, false],
  ["https://github.example:8443/owner/repo/issues/123", "github.example:8443", false, false],
  ["https://github.example:8443/owner/repo/issues/123", "github.example:8443", true, true],
  ["https://github.com:443/owner/repo/issues/123", "github.com:443", false, true],
] as const)(
  "routes the saved issue %s for its server capabilities",
  async (url, host, ports, internal) => {
    await using screen = await setup();
    state.issuesSupported = true;
    state.issuePortsSupported = ports;
    const onOpen = vi.fn();
    const issue: ThreadIssueLink = {
      tracker: IssueTrackerKind.make("github"),
      host,
      scope: "owner/repo",
      key: "123",
      projectId: ProjectId.make("repository"),
      url,
      source: "manual",
      linkedAt: "2026-10-30T00:00:00.000Z",
      displayKey: "#123",
      title: "Saved issue",
    };
    await screen.rerender(
      <ThreadDetailsIssueRows links={[issue]} threadRef={threadRef} onOpen={onOpen} />,
    );
    const row = screen.container.querySelector("a")!;
    expect(row.getAttribute("href")).toBe(url);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(() => {
      row.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(internal);
    expect(onOpen).toHaveBeenCalledTimes(internal ? 1 : 0);
    expect(state.linkedIssueDetail).toHaveBeenLastCalledWith(
      threadRef.environmentId,
      internal ? issue : undefined,
      "thread-details",
    );
  },
);

it("keeps Ready pending when refreshed detail becomes mergeable before the action settles", async () => {
  await using screen = await setup();
  const row = () => (
    <ThreadDetailsPrRow
      environmentId={EnvironmentId.make("environment")}
      pr={null}
      number={1}
      status={null}
      project={repositoryProject}
      label="Test PR"
      onOpen={vi.fn()}
    />
  );
  let finish!: (result: { _tag: "Success"; value: undefined }) => void;
  const result = new Promise<{ _tag: "Success"; value: undefined }>((resolve) => {
    finish = resolve;
  });
  state.perform.mockReturnValueOnce(result);
  state.isDraft = true;
  await screen.rerender(row());
  await clickButton(screen.container, "Ready");
  expect(state.perform).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        projectId: repositoryProject.id,
        repository: "owner/repo",
        number: 1,
        action: "ready",
      }),
    }),
  );
  await expect.element(screen.getByRole("button", { name: "Marking..." })).toBeDisabled();

  state.isDraft = false;
  await screen.rerender(row());
  await expect.element(screen.getByRole("button", { name: "Marking..." })).toBeDisabled();
  await act(async () => {
    finish({ _tag: "Success", value: undefined });
    await result;
  });
  await expect.element(screen.getByRole("button", { name: "Merge", exact: true })).toBeEnabled();
});

it("lays a right-to-left title out right to left in the row's card, so a long one keeps its opening words", async () => {
  await using screen = await setup();
  const title =
    "إصلاح عرض الفواتير في لوحة التحكم عند تغيير العملة وإعادة حساب الضرائب لكل الفواتير المفتوحة في الحساب";
  state.title = title;
  await act(async () => {
    await screen.rerender(
      <ThreadDetailsPrRow
        environmentId={EnvironmentId.make("environment")}
        pr={null}
        number={1}
        status={null}
        project={repositoryProject}
        label="#1"
        onOpen={vi.fn()}
      />,
    );
  });
  await userEvent.hover(screen.getByText(title));
  const label = page.getByText(title, { exact: true }).nth(1);
  await expect.element(label).toBeVisible();
  const element = label.element() as HTMLElement;
  const range = document.createRange();
  range.setStart(element.firstChild!, 0);
  range.setEnd(element.firstChild!, "إصلاح".length);
  const word = range.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  expect(word.left).toBeGreaterThanOrEqual(box.left - 0.5);
  expect(word.right).toBeLessThanOrEqual(box.right + 0.5);
});
