import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";

const harness = vi.hoisted(() => ({
  activityCalls: [] as number[],
  detailAtoms: new Map<
    number,
    Atom.Writable<AsyncResult.AsyncResult<PullRequestDetail, unknown>>
  >(),
  activityAtoms: new Map<
    number,
    Atom.Writable<AsyncResult.AsyncResult<PullRequestActivity, unknown>>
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

const renderPanelInAppRegistry = (number: number, background: boolean) => (
  <RegistryContext value={appAtomRegistry}>{renderPanel(number, background)}</RegistryContext>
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

it("keeps the read marker across closing the panel and only advances it after comments are rendered", async () => {
  harness.activityCalls = [];
  harness.detailAtoms.clear();
  harness.activityAtoms.clear();
  harness.command.mockReset();

  let activityRefreshes = 0;
  const now = Date.parse("2026-09-02T00:00:00Z");
  using _now = vi.spyOn(Date, "now").mockReturnValue(now);
  const detailV1 = { ...makeDetail(41), updatedAt: "2026-09-02T00:00:00Z" };
  const detailV2 = { ...detailV1, updatedAt: "2026-09-02T01:00:00Z" };
  const detailAtom = Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
    AsyncResult.success(detailV1, { timestamp: now }),
  ).pipe(Atom.keepAlive);
  const activitySource = Atom.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(
    AsyncResult.success(makeActivity("Old comment"), { timestamp: now }),
  ).pipe(Atom.keepAlive);
  const activityAtom = Atom.writable(
    (get) => get(activitySource),
    () => {},
    (refresh) => {
      activityRefreshes += 1;
      refresh(activitySource);
    },
  );
  harness.detailAtoms.set(41, detailAtom);
  harness.activityAtoms.set(41, activityAtom);

  const first = await render(renderPanelInAppRegistry(41, false));
  await expect.element(first.getByText("Old comment")).toBeVisible();
  expect(activityRefreshes).toBe(0);
  await first.unmount();

  // A newer detail revision is already cached while the old activity remains cached too.
  await act(() => {
    appAtomRegistry.set(detailAtom, AsyncResult.success(detailV2, { timestamp: now + 100 }));
  });
  const second = await render(renderPanelInAppRegistry(41, false));
  // Cached comments paint immediately, and the newer revision refreshes activity once.
  await expect.element(second.getByText("Old comment")).toBeVisible();
  expect(activityRefreshes).toBe(1);

  // The refresh fails: the old comments remain rendered, and the read marker does not advance.
  await act(() => {
    appAtomRegistry.set(activitySource, AsyncResult.initial(true));
  });
  await act(() => {
    appAtomRegistry.set(activitySource, AsyncResult.failure(Cause.fail(new Error("offline"))));
  });
  await expect.element(second.getByText("Old comment")).toBeVisible();
  expect(activityRefreshes).toBe(1);
  await second.unmount();

  // Returning retries the failed refresh once, and only rendered success advances the marker.
  const third = await render(renderPanelInAppRegistry(41, false));
  expect(activityRefreshes).toBe(2);
  await act(() => {
    appAtomRegistry.set(activitySource, AsyncResult.initial(true));
  });
  await act(() => {
    appAtomRegistry.set(
      activitySource,
      AsyncResult.success(makeActivity("New comment"), { timestamp: now + 200 }),
    );
  });
  await expect.element(third.getByText("New comment")).toBeVisible();
  await third.unmount();

  const fourth = await render(renderPanelInAppRegistry(41, false));
  await expect.element(fourth.getByText("New comment")).toBeVisible();
  expect(activityRefreshes).toBe(2);
});

it("keeps an in-flight activity read attempt across remount so a newer detail revision refreshes after it settles", async () => {
  harness.activityCalls = [];
  harness.detailAtoms.clear();
  harness.activityAtoms.clear();
  harness.command.mockReset();

  let activityRefreshes = 0;
  const now = Date.parse("2026-09-03T00:00:00Z");
  using _now = vi.spyOn(Date, "now").mockReturnValue(now);
  const detailA = { ...makeDetail(42), updatedAt: "2026-09-03T00:00:00Z" };
  const detailB = { ...detailA, updatedAt: "2026-09-03T01:00:00Z" };
  const detailC = { ...detailA, updatedAt: "2026-09-03T02:00:00Z" };
  const detailAtom = Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
    AsyncResult.success(detailA, { timestamp: now }),
  ).pipe(Atom.keepAlive);
  const activitySource = Atom.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(
    AsyncResult.success(makeActivity("Comment A"), { timestamp: now }),
  ).pipe(Atom.keepAlive);
  const activityAtom = Atom.writable(
    (get) => get(activitySource),
    () => {},
    () => {
      activityRefreshes += 1;
    },
  );
  harness.detailAtoms.set(42, detailAtom);
  harness.activityAtoms.set(42, activityAtom);

  const first = await render(renderPanelInAppRegistry(42, false));
  await expect.element(first.getByText("Comment A")).toBeVisible();
  expect(activityRefreshes).toBe(0);

  // Revision B starts refreshing and remains pending across unmount.
  await act(() => {
    appAtomRegistry.set(detailAtom, AsyncResult.success(detailB, { timestamp: now + 100 }));
  });
  expect(activityRefreshes).toBe(1);
  await act(() => {
    appAtomRegistry.set(
      activitySource,
      AsyncResult.success(makeActivity("Comment A"), { timestamp: now, waiting: true }),
    );
  });
  await first.unmount();

  // Revision C arrives before B settles; remounting must still follow up with a refresh for C.
  await act(() => {
    appAtomRegistry.set(detailAtom, AsyncResult.success(detailC, { timestamp: now + 200 }));
  });
  const second = await render(renderPanelInAppRegistry(42, false));
  await expect.element(second.getByText("Comment A")).toBeVisible();
  expect(activityRefreshes).toBe(1);

  await act(() => {
    appAtomRegistry.set(
      activitySource,
      AsyncResult.success(makeActivity("Comment B"), { timestamp: now + 300 }),
    );
  });
  await expect.element(second.getByText("Comment B")).toBeVisible();
  expect(activityRefreshes).toBe(2);

  await act(() => {
    appAtomRegistry.set(
      activitySource,
      AsyncResult.success(makeActivity("Comment C"), { timestamp: now + 400 }),
    );
  });
  await expect.element(second.getByText("Comment C")).toBeVisible();
  expect(activityRefreshes).toBe(2);
  await second.unmount();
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
