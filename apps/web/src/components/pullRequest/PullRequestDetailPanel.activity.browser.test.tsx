import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActivity,
  PullRequestDetail,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";

const harness = vi.hoisted(() => ({
  activityCalls: [] as number[],
  detailAtoms: new Map<
    number,
    Atom.Writable<AsyncResult.AsyncResult<PullRequestDetail, unknown>>
  >(),
  activityAtoms: new Map<
    number,
    Atom.Atom<AsyncResult.AsyncResult<PullRequestActivity, unknown>>
  >(),
  command: vi.fn(),
}));

vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => vi.fn()) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("~/state/sourceControlActions"), async (original) => ({
  ...(await original()),
  usePreparePullRequestThreadAction: (() => ({
    isAllowed: true,
    run: vi.fn(),
    error: null,
  })) as never,
}));
vi.mock(import("~/state/usePullRequestStack"), async (original) => ({
  ...(await original()),
  usePullRequestStack: (() => ({
    data: null,
    isFresh: true,
    isPending: false,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => harness.command) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { AsyncResult: AR, Atom: At } = await import("effect/reactivity");
  const idle = At.make(AR.initial<never, never>(false));
  const allowed = At.make(true);
  const reports = At.make(
    AR.success({
      items: [
        { number: 7, name: "Visual diff", markdown: null, htmlUpdatedAt: "2026-12-15T00:00:00Z" },
      ],
      hasNextPage: false,
    }),
  );
  const source = At.make(
    AR.success({
      html: `<script>fetch("data:,chart").catch(() => parent.parent.postMessage("chart ready", "*"))</script>`,
    }),
  );
  const getDetailAtom = (number: number) => {
    let atom = harness.detailAtoms.get(number);
    if (atom === undefined) {
      atom = At.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(AR.initial(true));
      harness.detailAtoms.set(number, atom);
    }
    return atom;
  };
  const getActivityAtom = (number: number) => {
    let atom = harness.activityAtoms.get(number);
    if (atom === undefined) {
      atom = At.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(AR.initial(true));
      harness.activityAtoms.set(number, atom);
    }
    return atom;
  };
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      detail: ((target: { readonly input: PullRequestRef }) =>
        getDetailAtom(target.input.number)) as never,
      activity: ((target: { readonly input: PullRequestRef }) => {
        harness.activityCalls.push(target.input.number);
        return getActivityAtom(target.input.number);
      }) as never,
      checks: (() => idle) as never,
      artifacts: (({ input }: { input: { html?: { number: number } } }) =>
        input.html?.number === 7 ? source : reports) as never,
      changeBreakdown: (() => idle) as never,
      linkedThreads: (() => idle) as never,
      update: {
        ...actual.pullRequestEnvironment.update,
        permissionAtom: () => allowed,
      },
    },
  };
});

import { PullRequestDetailPanel } from "./PullRequestDetailPanel";

const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project");

const makeDetail = (number: number): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  projectId,
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number,
  title: `Pull request #${number}`,
  body: "Original description",
  url: `https://github.com/owner/repo/pull/${number}`,
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    artifacts: true,
    diff: true,
    comment: true,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: true },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
});

const makeActivity = (body: string): PullRequestActivity => ({
  comments: [
    {
      id: "comment-1",
      kind: "issue-comment",
      author: { login: "author", name: null, avatarUrl: null },
      body,
      createdAt: "2026-09-01T01:00:00Z",
      url: "https://github.com/owner/repo/pull/1#issuecomment-1",
      path: null,
      reviewState: null,
    },
  ],
  commentCount: 1,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  reactions: [],
});

const renderPanel = (number: number, background: boolean) => (
  <BackgroundThreadContext value={background}>
    <PullRequestDetailPanel
      environmentId={environmentId}
      reference={{
        projectId,
        host: "github.com",
        repository: "owner/repo",
        number,
      }}
      context="thread"
      shortcutsEnabled={false}
      getShortcutContext={() => ({
        terminalFocus: false,
        terminalOpen: false,
        previewFocus: false,
        previewOpen: false,
        isWeb: true,
        isDesktop: false,
      })}
    />
  </BackgroundThreadContext>
);

it("requires a preview click to run an HTML report in an isolated frame with connections blocked", async () => {
  harness.detailAtoms.set(
    7,
    Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
      AsyncResult.success(makeDetail(7)),
    ),
  );
  await using screen = await render(renderPanel(7, false));
  await userEvent.click(screen.getByRole("button", { name: "Artifacts" }));
  await userEvent.click(screen.getByRole("button", { name: "Visual diff" }));
  await expect.element(screen.getByText(/<script>fetch/)).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open on GitHub" })).toBeVisible();
  expect(screen.container.querySelector("iframe")).toBeNull();
  const ready = Promise.withResolvers<string>();
  const receive = (event: MessageEvent) => {
    if (event.data === "chart ready") ready.resolve(event.origin);
  };
  window.addEventListener("message", receive);
  try {
    await userEvent.click(screen.getByRole("button", { name: "Preview", exact: true }));
    expect(await ready.promise).toBe("null");
    await userEvent.click(screen.getByRole("button", { name: "Source", exact: true }));
    expect(screen.container.querySelector("iframe")).toBeNull();
  } finally {
    window.removeEventListener("message", receive);
  }
});

it("keeps an open comment editor mounted with its unsaved draft when backgrounding and returning, and clears retained activity on PR change", async () => {
  harness.activityCalls = [];
  harness.detailAtoms.clear();
  harness.activityAtoms.clear();
  harness.command.mockReset();

  const detail1 = makeDetail(1);
  const detail2 = makeDetail(2);
  const activity1 = makeActivity("Original comment body");
  const detailAtom1 = Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
    AsyncResult.success(detail1),
  );
  const detailAtom2 = Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
    AsyncResult.success(detail2),
  );
  const activityAtom1 = Atom.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(
    AsyncResult.success(activity1),
  );
  const activityAtom2 = Atom.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(
    AsyncResult.initial(true),
  );
  harness.detailAtoms.set(1, detailAtom1);
  harness.detailAtoms.set(2, detailAtom2);
  harness.activityAtoms.set(1, activityAtom1);
  harness.activityAtoms.set(2, activityAtom2);

  await using screen = await render(renderPanel(1, false));
  await expect.element(screen.getByText("Original comment body")).toBeVisible();
  expect(harness.activityCalls).toContain(1);

  await userEvent.click(screen.getByRole("button", { name: "Edit comment" }));
  const editor = screen.getByRole("textbox", { name: "Edit comment" });
  await expect.element(editor).toBeVisible();
  const editorElement = editor.element();
  await userEvent.fill(editor, "Original comment body + unsaved draft");
  await expect.element(editor).toHaveValue("Original comment body + unsaved draft");

  // Navigating to Settings/Usage marks the thread as backgrounded (loadActivity becomes false).
  harness.activityCalls = [];
  await screen.rerender(renderPanel(1, true));
  // Network reads stay deferred while backgrounded, yet the editor stays mounted with its draft.
  expect(harness.activityCalls).toEqual([]);
  await expect.element(editor).toBeInTheDocument();
  expect(editor.element()).toBe(editorElement);
  await expect.element(editor).toHaveValue("Original comment body + unsaved draft");

  // Simulate the activity atom restarting as pending when returning to the visible thread.
  await act(() => {
    appAtomRegistry.set(activityAtom1, AsyncResult.initial(true));
  });
  await screen.rerender(renderPanel(1, false));
  expect(harness.activityCalls).toContain(1);
  await expect.element(editor).toBeVisible();
  expect(editor.element()).toBe(editorElement);
  await expect.element(editor).toHaveValue("Original comment body + unsaved draft");

  // Settling the refreshed activity still preserves the mounted editor and draft.
  await act(() => {
    appAtomRegistry.set(activityAtom1, AsyncResult.success(activity1));
  });
  await expect.element(editor).toBeVisible();
  expect(editor.element()).toBe(editorElement);
  await expect.element(editor).toHaveValue("Original comment body + unsaved draft");

  // Switching to a different PR resets retained activity so PR #1's comment never leaks into PR #2.
  await screen.rerender(renderPanel(2, false));
  await expect.element(screen.getByRole("heading", { name: "Pull request #2" })).toBeVisible();
  await expect.element(screen.getByText("Original comment body")).not.toBeInTheDocument();
});

it("shows the header Approve action on GitLab once currentApprovers is confirmed, and hides it when unconfirmed", async () => {
  harness.activityCalls = [];
  harness.detailAtoms.clear();
  harness.activityAtoms.clear();
  harness.command.mockReset();
  harness.command.mockResolvedValue({ _tag: "Success", value: undefined });

  const gitLabDetail: PullRequestDetail = {
    ...makeDetail(11),
    provider: SourceControlProviderKind.make("gitlab"),
    repository: "acme/web",
    title: "GitLab merge request #11",
    url: "https://gitlab.com/acme/web/-/merge_requests/11",
    headSha: "head-sha-1",
    author: { login: "author", name: null, avatarUrl: null },
    viewer: "reviewer",
    capabilities: {
      ...makeDetail(11).capabilities,
      review: {
        inlineComment: true,
        reply: true,
        resolve: true,
        verdicts: ["comment", "approve", "request-changes"],
      },
    },
    viewerPermissions: {
      ...makeDetail(11).viewerPermissions,
      verdicts: ["comment", "approve", "request-changes"],
    },
  };
  const detailAtom = Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
    AsyncResult.success(gitLabDetail),
  );
  const head1Commit = {
    oid: "head-sha-1",
    messageHeadline: "Initial commit",
    committedDate: "2026-12-29T00:00:00Z",
  };
  const head2Commit = {
    oid: "head-sha-2",
    messageHeadline: "Follow-up commit",
    committedDate: "2026-12-29T01:00:00Z",
  };
  let currentActivity: AsyncResult.AsyncResult<PullRequestActivity, unknown> = AsyncResult.success({
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [],
    commits: [head1Commit],
    reactions: [],
  });
  const activityAtom = Atom.readable(() => currentActivity);
  harness.detailAtoms.set(11, detailAtom);
  harness.activityAtoms.set(11, activityAtom);

  const renderGitLabPanel = () => (
    <AppAtomRegistryProvider>
      <BackgroundThreadContext value={false}>
        <PullRequestDetailPanel
          environmentId={environmentId}
          reference={{
            projectId,
            host: "gitlab.com",
            repository: "acme/web",
            number: 11,
          }}
          context="page"
          shortcutsEnabled={false}
          getShortcutContext={() => ({
            terminalFocus: false,
            terminalOpen: false,
            previewFocus: false,
            previewOpen: false,
            isWeb: true,
            isDesktop: false,
          })}
        />
      </BackgroundThreadContext>
    </AppAtomRegistryProvider>
  );

  await using screen = await render(renderGitLabPanel());
  await expect
    .element(screen.getByRole("heading", { name: "GitLab merge request #11" }))
    .toBeVisible();
  // Without confirmed currentApprovers (e.g. GraphQL approval read failed), header approval stays hidden.
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("img", { name: "You approved" })).not.toBeInTheDocument();

  // Confirmed existing approval for the shown head shows "You approved" even without system notes.
  await act(() => {
    currentActivity = AsyncResult.success({
      comments: [],
      commentCount: 0,
      commentsTruncated: true,
      currentApprovers: [{ login: "reviewer", name: null, avatarUrl: null }],
      reviewThreads: [],
      commits: [head1Commit],
      reactions: [],
    });
    appAtomRegistry.refresh(activityAtom);
  });
  await expect.element(screen.getByRole("img", { name: "You approved" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();

  // Advancing shownHeadSha before fresh activity arrives hides the stale approval confirmation.
  await act(() => {
    appAtomRegistry.set(
      detailAtom,
      AsyncResult.success({
        ...gitLabDetail,
        headSha: "head-sha-2",
        updatedAt: "2026-12-29T01:00:00Z",
      }),
    );
  });
  await userEvent.click(screen.getByRole("button", { name: "Load new commits" }));
  await expect.element(screen.getByRole("img", { name: "You approved" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();

  // Confirmed empty approver list for the new head offers Approve and submits against head-sha-2.
  await act(() => {
    currentActivity = AsyncResult.success({
      comments: [],
      commentCount: 0,
      commentsTruncated: true,
      currentApprovers: [],
      reviewThreads: [],
      commits: [head1Commit, head2Commit],
      reactions: [],
    });
    appAtomRegistry.refresh(activityAtom);
  });
  const approveButton = screen.getByRole("button", { name: "Approve" });
  await expect.element(approveButton).toBeVisible();
  await userEvent.click(approveButton);
  const confirmButton = screen.getByRole("button", { name: "Confirm approve?" });
  await expect.element(confirmButton).toBeVisible();
  await userEvent.click(confirmButton);
  await vi.waitFor(() => {
    expect(harness.command).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        input: expect.objectContaining({
          repository: "acme/web",
          number: 11,
          expectedHeadSha: "head-sha-2",
          verdict: "approve",
          body: "",
          comments: [],
        }),
      }),
    );
  });
  await expect.element(screen.getByRole("img", { name: "You approved" })).toBeVisible();
});
