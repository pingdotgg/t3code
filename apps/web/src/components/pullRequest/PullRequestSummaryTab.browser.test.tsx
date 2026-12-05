import {
  DEFAULT_CLIENT_SETTINGS,
  SourceControlProviderKind,
  type ClientSettings,
} from "@t3tools/contracts";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestDetailView,
  type PullRequestReviewThread,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  update: vi.fn(),
  canUpdate: true,
  timestampFormat: "locale" as "locale" | "12-hour" | "24-hour",
  openLink: vi.fn(async () => {}),
}));

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.update) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((select?: (settings: ClientSettings) => unknown) => {
    const settings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: state.timestampFormat };
    return select ? select(settings) : settings;
  }) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      update: {
        ...actual.pullRequestEnvironment.update,
        permissionAtom: () => (state.canUpdate ? allowed : denied),
      },
    },
  };
});

function setup() {
  state.update.mockReset();
  state.update.mockResolvedValue({ _tag: "Success", value: undefined });
  state.canUpdate = true;
  state.timestampFormat = "locale";
  state.openLink.mockClear();
}

import "~/index.css";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { act, fakeTimers, render as renderUi } from "../../../test/render";
import { PullRequestReadinessCard } from "./PullRequestReadinessCard";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "Original description",
  url: "https://github.com/owner/repo/pull/1",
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
  checks: [{ name: "Unit tests", status: "success", description: null, url: null }],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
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
};

// The comment filter persists to localStorage, so tests that touch it start and end empty.

const tab = (value = detail, revealUrl?: string) => (
  <PullRequestSummaryTab
    scrollerRef={() => {}}
    revealUrl={revealUrl}
    environmentId={EnvironmentId.make("environment")}
    threadRef={null}
    reference={value}
    detail={value}
    observedAt={value.observedAt}
    activityPending={false}
    activityError={null}
    onRefresh={() => {}}
  />
);

async function render(value = detail) {
  const screen = await renderUi(tab(value));
  const { container } = screen;
  const heading = (title: string) => {
    const section = container.querySelector(`section[aria-label="${title}"]`);
    expect(section, `section ${title}`).not.toBeNull();
    return [...section!.querySelectorAll("button")].find(
      (button) => button.querySelector("span")?.textContent === title,
    )!;
  };
  return Object.assign(screen, {
    click: (title: string) => act(async () => heading(title).click()),
    expanded: (title: string) => heading(title).getAttribute("aria-expanded"),
    visibleText: () => container.innerText,
  });
}

it("updates comment ages without another panel render", async () => {
  using _timers = fakeTimers({ now: new Date("2026-09-01T00:05:00Z") });
  await using screen = await render({
    ...detail,
    commentCount: 1,
    comments: [
      {
        id: "comment",
        kind: "issue-comment",
        author: detail.author,
        body: "Review comment",
        createdAt: detail.createdAt,
        url: null,
        path: null,
        reviewState: null,
      },
    ],
  });
  const time = screen.container.querySelector("time")!;
  expect(time.textContent).toBe("5m ago");
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(time.textContent).toBe("6m ago");
});

it("grows a collapsed description into the room a sparse summary leaves", async () => {
  const sparse = {
    ...detail,
    body: Array.from({ length: 40 }, (_, index) => `Description paragraph ${index + 1}.`).join(
      "\n\n",
    ),
  };
  const sized = (value: PullRequestDetailView) => <div style={{ height: 600 }}>{tab(value)}</div>;
  await using screen = await renderUi(sized(sparse));
  const clip = () =>
    screen.container.querySelector<HTMLElement>("[data-pr-description] [data-comment-clip]")!;
  const scroller = screen.container.querySelector<HTMLElement>(
    "[data-pull-request-summary-scroll]",
  )!;
  await expect
    .element(screen.getByRole("button", { name: "Read more", exact: true }))
    .toBeVisible();
  await vi.waitFor(() => expect(clip().getBoundingClientRect().height).toBeGreaterThan(300));
  expect(scroller.scrollHeight).toBeLessThanOrEqual(scroller.clientHeight);
  await userEvent.click(screen.getByRole("button", { name: "Read more", exact: true }));
  await expect
    .element(screen.getByText("Description paragraph 40.", { exact: true }))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Show less", exact: true }));
  await expect
    .element(screen.getByRole("button", { name: "Read more", exact: true }))
    .toBeVisible();
  await screen.rerender(
    sized({
      ...sparse,
      commentCount: 12,
      comments: Array.from({ length: 12 }, (_, index) => ({
        id: `comment-${index}`,
        kind: "issue-comment",
        author: detail.author,
        body: `Conversation entry ${index + 1}`,
        createdAt: detail.createdAt,
        url: null,
        path: null,
        reviewState: null,
      })),
    }),
  );
  await vi.waitFor(() => expect(clip().getBoundingClientRect().height).toBe(64));
  await expect
    .element(screen.getByRole("button", { name: "Read more", exact: true }))
    .toBeVisible();
});

it("keeps an unsaved description when collapsed and reopened, and after a failed save", async () => {
  setup();
  state.update.mockResolvedValue({ _tag: "Failure", cause: new Error("offline") });
  await using screen = await render();
  await act(async () =>
    screen.container.querySelector<HTMLButtonElement>('[aria-label="Edit description"]')!.click(),
  );
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Unsaved description");
  await screen.click("Description");
  expect(screen.expanded("Description")).toBe("false");
  await screen.click("Description");
  expect(screen.container.querySelector("textarea")!.value).toBe("Unsaved description");

  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(state.update).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  expect(screen.container.querySelector("textarea")!.value).toBe("Unsaved description");
});

it("ticks a description checkbox placed after an attachment and edits from the ticked body", async () => {
  setup();
  let finishSave = (_result: unknown) => {};
  state.update.mockReturnValueOnce(new Promise((resolve) => (finishSave = resolve)));
  const body = "Intro\n\nhttps://example.com/shot.png\n\n## Test plan\n- [ ] First\n- [ ] Second";
  const ticked = body.replace("- [ ] Second", "- [x] Second");
  await using screen = await renderUi(
    <div style={{ height: 1000 }}>{tab({ ...detail, body, observedAt: 1 })}</div>,
  );
  const boxes = () => screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect([...boxes()].map((box) => box.disabled)).toEqual([false, false]);
  // A collapsed description clips the list that follows the attachment.
  const readMore = screen.getByRole("button", { name: "Read more" });
  if (readMore.query()) await userEvent.click(readMore);

  await userEvent.click(boxes()[1]!);
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "environment",
    input: expect.objectContaining({ number: 1, body: ticked }),
  });
  expect([...boxes()].map((box) => box.checked)).toEqual([false, true]);
  await act(async () => finishSave({ _tag: "Success", value: undefined }));

  // The host has not been read since the save, so the editor starts from the ticked body.
  await act(async () =>
    screen.container.querySelector<HTMLButtonElement>('[aria-label="Edit description"]')!.click(),
  );
  expect(screen.container.querySelector("textarea")!.value).toBe(ticked);
});

it("leaves description checkboxes read-only without the right to edit it", async () => {
  setup();
  const body = "- [ ] First";
  {
    await using screen = await render({ ...detail, body, viewer: "someone-else" });
    expect(
      screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled,
    ).toBe(true);
  }
  state.canUpdate = false;
  await using screen = await render({ ...detail, body });
  expect(screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(
    true,
  );
});

it("fixes an overview thread as its opening remark, since it has no line to attach", async () => {
  setup();
  const author = { login: "reviewer", name: null, avatarUrl: null };
  const note = { author, createdAt: "2026-09-01T00:00:00Z", url: null };
  const remark = {
    ...note,
    id: "10",
    kind: "review-comment" as const,
    body: "Mention the flag in the README",
    path: null,
    reviewState: null,
  };
  const onFixFinding = vi.fn();
  const value: PullRequestDetailView = {
    ...detail,
    comments: [remark],
    overviewThreads: [
      {
        id: "overview",
        path: null,
        line: null,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [{ ...note, id: "10", body: remark.body }],
      },
    ],
  };
  await using screen = await renderUi(
    <PullRequestSummaryTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      threadRef={null}
      reference={value}
      detail={value}
      observedAt={value.observedAt}
      activityPending={false}
      activityError={null}
      onRefresh={() => {}}
      onFixFinding={onFixFinding}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Fix in a thread" }));
  expect(onFixFinding).toHaveBeenCalledWith({ kind: "comment", comment: remark });
});

it("shows a comment's exact time in the chosen 24-hour clock", async () => {
  setup();
  state.timestampFormat = "24-hour";
  const createdAt = "2026-09-01T17:30:00Z";
  const comment = {
    id: "10",
    kind: "review-comment" as const,
    body: "A remark",
    author: { login: "reviewer", name: null, avatarUrl: null },
    createdAt,
    url: null,
    path: null,
    reviewState: null,
  };
  await using screen = await render({ ...detail, comments: [comment], commentCount: 1 });

  await userEvent.hover(screen.container.querySelector(`time[datetime="${createdAt}"]`)!);
  const expected = new Date(createdAt).toLocaleString(undefined, { hour12: false });
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(expected),
  );
});

function openThread(id: string, bot = false): PullRequestReviewThread {
  return {
    id,
    path: `src/${id}.ts`,
    line: 1,
    side: "right",
    isResolved: false,
    isOutdated: false,
    comments: [
      {
        id: `${id}-comment`,
        author: { ...detail.author!, isBot: bot },
        body: `Finding ${id}`,
        createdAt: detail.createdAt,
        url: null,
      },
    ],
  };
}

it.each(["review", "issue-comment", "resolved-reply"] as const)(
  "reveals a linked %s in the summary conversation",
  async (kind) => {
    setup();
    const url = `${detail.url}#${kind === "review" ? "pullrequestreview-123" : kind === "issue-comment" ? "issuecomment-123" : "discussion_r123"}`;
    const linkedDetail: PullRequestDetailView = {
      ...detail,
      comments:
        kind === "resolved-reply"
          ? []
          : [
              {
                id: "linked",
                kind,
                author: detail.author,
                body: "Linked reply",
                createdAt: "2026-10-01T00:00:00Z",
                url,
                path: null,
                reviewState: kind === "review" ? "CHANGES_REQUESTED" : null,
              },
            ],
      reviewThreads:
        kind !== "resolved-reply"
          ? []
          : [
              {
                id: "thread",
                path: "src/test.ts",
                line: 5,
                side: "right",
                isResolved: true,
                isOutdated: false,
                comments: [
                  {
                    id: "root",
                    author: detail.author,
                    body: "Root comment",
                    createdAt: "2026-10-01T00:00:00Z",
                    url: `${detail.url}#discussion_r122`,
                  },
                  {
                    id: "reply",
                    author: detail.author,
                    body: "Linked reply",
                    createdAt: "2026-10-01T00:01:00Z",
                    url,
                  },
                ],
              },
            ],
    };
    const settled = vi.fn();
    await using screen = await renderUi(
      <div style={{ height: 600 }}>
        <PullRequestSummaryTab
          scrollerRef={() => {}}
          detail={linkedDetail}
          observedAt={linkedDetail.observedAt}
          environmentId={EnvironmentId.make("environment")}
          reference={detail}
          threadRef={null}
          activityPending={false}
          activityError={null}
          onRefresh={() => {}}
          revealUrl={url}
          onRevealSettled={settled}
        />
      </div>,
    );
    await expect.element(screen.getByText("Linked reply", { exact: true })).toBeVisible();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
    await screen.rerender(
      <div style={{ height: 600 }}>
        <PullRequestSummaryTab
          scrollerRef={() => {}}
          detail={linkedDetail}
          observedAt={linkedDetail.observedAt}
          environmentId={EnvironmentId.make("environment")}
          reference={detail}
          threadRef={null}
          activityPending={false}
          activityError={null}
          onRefresh={() => {}}
          onRevealSettled={settled}
        />
      </div>,
    );
    await expect.element(screen.getByText("Linked reply", { exact: true })).toBeVisible();
  },
);

it("adds promoted review conversations to chat without requiring review permissions", async () => {
  setup();
  localStorage.removeItem("t3code:pull-request-comment-filter:v1");
  const thread = openThread("finding");
  const onAddToChat = vi.fn();
  const value = { ...detail, reviewThreads: [thread] };
  await using screen = await renderUi(
    <PullRequestSummaryTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      threadRef={null}
      reference={value}
      detail={value}
      observedAt={value.observedAt}
      activityPending={false}
      activityError={null}
      onRefresh={() => {}}
      onAddToChat={onAddToChat}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Add to chat", exact: true }));
  expect(onAddToChat).toHaveBeenCalledWith({ kind: "thread", thread });
});

it("keeps the chosen comment order when the right panel remounts the tab", async () => {
  setup();
  const comment = (id: string, createdAt: string) => ({
    id,
    kind: "review-comment" as const,
    body: `Remark ${id}`,
    author: { login: "reviewer", name: null, avatarUrl: null },
    createdAt,
    url: null,
    path: null,
    reviewState: null,
  });
  const value = {
    ...detail,
    comments: [comment("10", "2026-09-01T10:00:00Z"), comment("11", "2026-09-02T10:00:00Z")],
    commentCount: 2,
  };
  {
    await using screen = await render(value);
    await userEvent.click(screen.getByRole("button", { name: "Show oldest comments first" }));
    await expect
      .element(screen.getByRole("button", { name: "Show newest comments first" }))
      .toBeVisible();
  }
  // Switching to another right-panel tab unmounts the pull request surface.
  await using screen = await render(value);
  await expect
    .element(screen.getByRole("button", { name: "Show newest comments first" }))
    .toBeVisible();
});

let resolvedConversationAttempt = 0;

it("keeps an opened resolved conversation open when the right panel remounts the tab", async () => {
  setup();
  // A fresh pull request per attempt, so a retry does not inherit the remembered open card.
  resolvedConversationAttempt += 1;
  const value: PullRequestDetailView = {
    ...detail,
    url: `https://github.com/owner/repo/pull/resolved-${resolvedConversationAttempt}`,
    reviewThreads: [
      {
        id: "resolved-review",
        path: "README.md",
        line: 1,
        side: "right",
        isResolved: true,
        isOutdated: false,
        comments: [
          {
            id: "review-remark",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: Array.from({ length: 20 }, (_, index) => `Review paragraph ${index}`).join(
              "\n\n",
            ),
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
  };
  localStorage.setItem(
    "t3code:pull-request-comment-filter:v1",
    JSON.stringify({ bots: false, resolved: true }),
  );
  try {
    {
      await using screen = await render(value);
      await userEvent.click(screen.getByRole("button", { name: /1 resolved thread/ }));
      await userEvent.click(
        screen.getByRole("button", { name: /Resolved thread on README\.md:1/ }),
      );
      await userEvent.click(screen.getByRole("button", { name: "Show full comment" }));
      await expect.element(screen.getByRole("button", { name: "Show less" })).toBeVisible();
    }
    {
      // Switching to another right-panel tab unmounts the pull request surface.
      await using screen = await render(value);
      const resolved = screen.getByRole("button", { name: /Resolved thread on README\.md:1/ });
      await expect.element(resolved).toBeVisible();
      expect(resolved.element().getAttribute("aria-expanded")).toBe("true");
      await expect.element(screen.getByRole("button", { name: "Show less" })).toBeVisible();
      await userEvent.click(resolved);
    }
    await using screen = await render(value);
    const resolved = screen.getByRole("button", { name: /Resolved thread on README\.md:1/ });
    await expect.element(resolved).toBeVisible();
    expect(resolved.element().getAttribute("aria-expanded")).toBe("false");
  } finally {
    localStorage.removeItem("t3code:pull-request-comment-filter:v1");
  }
});

it("keeps a collapsed section closed when the right panel remounts the tab", async () => {
  setup();
  const value: PullRequestDetailView = {
    ...detail,
    url: "https://github.com/owner/repo/pull/section-open-state",
  };
  {
    await using screen = await render(value);
    const description = screen.getByRole("button", { name: "Description", exact: true });
    await userEvent.click(description);
    await expect.element(description).toHaveAttribute("aria-expanded", "false");
  }
  await using screen = await render(value);
  await expect
    .element(screen.getByRole("button", { name: "Description", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
});

it("does not replay another pull request's Checks reveal onto a collapsed Checks section", async () => {
  setup();
  const prA: PullRequestDetailView = {
    ...detail,
    number: 1001,
    url: "https://github.com/owner/repo/pull/1001",
  };
  const prB: PullRequestDetailView = {
    ...detail,
    number: 1002,
    url: "https://github.com/owner/repo/pull/1002",
  };
  // The redesign's Checks row sits in the readiness card the detail panel hands the Summary.
  const withChecks = (value: PullRequestDetailView, revealUrl?: string) => (
    <PullRequestSummaryTab
      scrollerRef={() => {}}
      revealUrl={revealUrl}
      environmentId={EnvironmentId.make("environment")}
      threadRef={null}
      reference={value}
      detail={value}
      observedAt={value.observedAt}
      activityPending={false}
      activityError={null}
      onRefresh={() => {}}
      readiness={
        <PullRequestReadinessCard
          revealUrl={revealUrl}
          environmentId={EnvironmentId.make("environment")}
          threadRef={null}
          reference={value}
          detail={value}
          activityPending={false}
          checksState={null}
          checksStale={false}
          checksSummary={null}
          canApproveWorkflows={false}
          approvingWorkflows={false}
          approveWorkflows={{ armed: false, onClick: () => {}, onBlur: () => {} }}
          onRefreshChecks={() => {}}
          pendingFinding={null}
          fixCheckLabel=""
          mergeMethodLabel={null}
          freshness={null}
          actionPending={false}
          onUpdateBranch={() => {}}
          resolveConflicts={null}
          primary={null}
          primaryMenu={null}
        />
      }
    />
  );
  await using screen = await renderUi(withChecks(prA));
  const checksButton = () =>
    screen.container.querySelector<HTMLElement>(
      '[data-pull-request-summary-section="checks"] button[aria-expanded]',
    )!;
  const expanded = (value: string) =>
    vi.waitFor(() => expect(checksButton().getAttribute("aria-expanded")).toBe(value));

  await userEvent.click(checksButton());
  await expanded("true");
  await userEvent.click(checksButton());
  await expanded("false");

  await screen.rerender(withChecks(prB, `${prB.url}/checks`));
  await expanded("true");

  await screen.rerender(withChecks(prA));
  await expanded("false");
});

it("comes back at the scroll position it left when the right panel remounts the tab", async () => {
  setup();
  const body = Array.from({ length: 6 }, (_, index) => `Paragraph ${index}`).join("\n\n");
  const comments = Array.from({ length: 10 }, (_, index) => ({
    id: `comment-${index}`,
    kind: "issue-comment" as const,
    body,
    author: detail.author,
    createdAt: `2026-09-01T00:${String(index).padStart(2, "0")}:00Z`,
    url: null,
    path: null,
    reviewState: null,
  }));
  const value = {
    ...detail,
    comments,
    commentCount: comments.length,
    url: "https://github.com/owner/repo/pull/2",
  };
  const mount = async (shown = value) => {
    const container = document.createElement("div");
    container.className = "flex h-[300px]";
    const screen = await renderUi(tab(shown), { container });
    const scroller = container.querySelector<HTMLElement>("[data-pull-request-summary-scroll]")!;
    return Object.assign(screen, { scroller });
  };
  {
    await using screen = await mount();
    screen.scroller.scrollTop = 500;
    await vi.waitFor(() => expect(screen.scroller.scrollTop).toBe(500));
    await act(async () => screen.scroller.dispatchEvent(new Event("scroll")));
  }
  // The tab can come back before the content that reached that position has loaded.
  await using screen = await mount({ ...value, comments: [], commentCount: 0 });
  await screen.rerender(tab(value));
  await vi.waitFor(() => expect(screen.scroller.scrollTop).toBe(500));
  await screen.unmount();
  await using again = await mount();
  expect(again.scroller.scrollTop).toBe(500);
});

it("scrolls from the keyboard after a click inside it", async () => {
  setup();
  const body = Array.from({ length: 80 }, (_, index) => `Paragraph ${index}`).join("\n\n");
  const container = document.createElement("div");
  container.className = "flex h-[300px]";
  await using screen = await renderUi(
    // The panel area takes focus itself, so a click on plain text lands on it unless the tab can.
    <div {...workspaceAreaProps("panel", 4, "Workspace panel")} className="flex min-w-0 flex-1">
      {tab({ ...detail, body })}
    </div>,
    { container },
  );
  const scroller = container.querySelector<HTMLElement>("[data-pull-request-summary-scroll]")!;
  // The description starts collapsed; read all of it so the summary has something to scroll.
  await userEvent.click(screen.getByRole("button", { name: "Read more" }));
  await userEvent.click(screen.getByText("Paragraph 0", { exact: true }));
  await userEvent.keyboard("{PageDown}");
  await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
});

it("opens comment timestamps through the link-target setting, not a popup", async () => {
  setup();
  const author = { login: "reviewer", name: null, avatarUrl: null };
  const comment = (id: string, reviewState: string | null) => ({
    id,
    kind: "review" as const,
    body: `Remark ${id}`,
    author,
    createdAt: `2026-09-0${id}T00:00:00Z`,
    url: `${detail.url}#review-${id}`,
    path: null,
    reviewState,
  });
  // The dismissed review renders as a collapsed card; show it with the resolved filter on.
  localStorage.setItem(
    "t3code:pull-request-comment-filter:v1",
    JSON.stringify({ bots: false, resolved: true }),
  );
  try {
    await using screen = await render({
      ...detail,
      comments: [comment("1", null), comment("2", "DISMISSED")],
      commentCount: 2,
    });
    // The dismissed review is folded into a quiet row; expand the fold to reach its timestamp link.
    await userEvent.click(screen.getByRole("button", { name: /^1 dismissed review/ }));
    for (const id of ["1", "2"]) {
      const href = `${detail.url}#review-${id}`;
      const link = screen.container.querySelector(`a[href="${href}"]`);
      expect(link, href).not.toBeNull();
      state.openLink.mockClear();
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      link!.dispatchEvent(click);

      expect(click.defaultPrevented).toBe(true);
      expect(state.openLink).toHaveBeenCalledOnce();
      expect(state.openLink).toHaveBeenCalledWith(href, { event: expect.anything() });
    }
  } finally {
    localStorage.removeItem("t3code:pull-request-comment-filter:v1");
  }
});

it("opens a comment author's profile through the link-target setting, not a popup", async () => {
  setup();
  await using screen = await render({
    ...detail,
    comments: [
      {
        id: "1",
        kind: "issue-comment" as const,
        body: "Looks good",
        author: { login: "reviewer", name: null, avatarUrl: null },
        createdAt: "2026-09-01T00:00:00Z",
        url: null,
        path: null,
        reviewState: null,
      },
    ],
    commentCount: 1,
  });
  const link = await vi.waitFor(() => {
    const found = screen.container.querySelector('a[aria-label="Open reviewer\'s profile"]');
    expect(found).not.toBeNull();
    return found!;
  });
  const href = link.getAttribute("href")!;
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  link.dispatchEvent(click);

  expect(click.defaultPrevented).toBe(true);
  expect(state.openLink).toHaveBeenCalledOnce();
  expect(state.openLink).toHaveBeenCalledWith(href, { event: expect.anything() });
});

it("opens a thread's remaining replies through the link-target setting, not a popup", async () => {
  setup();
  await using screen = await render({
    ...detail,
    reviewThreads: [
      {
        id: "thread",
        path: "a.ts",
        line: 3,
        side: "right",
        isResolved: false,
        isOutdated: false,
        commentCount: 3,
        comments: [
          {
            id: "comment",
            body: "Please rename this",
            author: { login: "reviewer", name: null, avatarUrl: null },
            createdAt: "2026-09-01T00:00:00Z",
            url: "https://github.com/owner/repo/pull/1#discussion_r1",
          },
        ],
      },
    ],
  });
  const link = await vi.waitFor(() => {
    const found = [...screen.container.querySelectorAll("a")].find(
      (anchor) => anchor.textContent === "View on host",
    );
    expect(found).toBeDefined();
    return found!;
  });
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  link.dispatchEvent(click);

  expect(click.defaultPrevented).toBe(true);
  expect(state.openLink).toHaveBeenCalledOnce();
  expect(state.openLink).toHaveBeenCalledWith(
    "https://github.com/owner/repo/pull/1#discussion_r1",
    {
      event: expect.anything(),
    },
  );
});

it("folds finished and automatic runs in place, counts primary comments, and reveals linked folded comments", async () => {
  setup();
  localStorage.setItem(
    "t3code:pull-request-comment-filter:v1",
    JSON.stringify({ bots: true, resolved: true }),
  );
  const bot = { login: "coderabbitai", name: null, avatarUrl: null, isBot: true };
  const human = { login: "reviewer", name: null, avatarUrl: null };
  const foldPrUrl = "https://github.com/owner/repo/pull/98";
  const linkedUrl = `${foldPrUrl}#discussion_r99`;
  const value: PullRequestDetailView = {
    ...detail,
    url: foldPrUrl,
    commentCount: 4,
    comments: [
      {
        id: "bot-rev",
        kind: "review",
        author: bot,
        body: "**Actionable comments posted: 1**",
        createdAt: "2026-09-01T10:00:00Z",
        url: `${foldPrUrl}#pullrequestreview-1`,
        path: null,
        reviewState: "COMMENTED",
      },
      {
        id: "bot-walkthrough",
        kind: "issue-comment",
        author: bot,
        body: "Walkthrough summary body",
        createdAt: "2026-09-01T10:02:00Z",
        url: `${foldPrUrl}#issuecomment-bot`,
        path: null,
        reviewState: null,
      },
      {
        id: "human-note",
        kind: "issue-comment",
        author: human,
        body: "Human note stays visible",
        createdAt: "2026-09-01T11:00:00Z",
        url: `${foldPrUrl}#issuecomment-1`,
        path: null,
        reviewState: null,
      },
    ],
    reviewThreads: [
      {
        id: "resolved-thread",
        path: "packages/client-runtime/src/connection/connectionManager.ts",
        line: 42,
        side: "right",
        isResolved: true,
        isOutdated: false,
        comments: [
          {
            id: "rt-1",
            author: bot,
            body: "Resolved folded finding",
            createdAt: "2026-09-01T10:05:00Z",
            url: linkedUrl,
          },
        ],
      },
    ],
  };
  try {
    await using screen = await render(value);
    // Heading counts primary conversations (1 human note), not folded entries.
    const heading = screen.container.querySelector('section[aria-label="Conversation"] button')!;
    expect(heading.textContent).toBe("Conversation1");
    await expect
      .element(screen.getByText("Human note stays visible", { exact: true }))
      .toBeVisible();
    const foldButton = screen.getByRole("button", { name: /^3 resolved or automatic/ });
    await expect.element(foldButton).toBeVisible();
    expect(screen.visibleText()).not.toContain("connectionManager.ts:42");

    // Expanding the fold shows the resolved thread row and keeps the bot plain comment collapsed until clicked.
    await userEvent.click(foldButton);
    await expect
      .element(screen.getByText("connectionManager.ts:42", { exact: true }))
      .toBeVisible();
    expect(screen.visibleText()).not.toContain("Walkthrough summary body");
    const collapsedBotRows = screen.getByRole("button", { name: "Show review text" });
    await userEvent.click(collapsedBotRows.first());
    await expect
      .element(screen.getByText("Walkthrough summary body", { exact: true }))
      .toBeVisible();

    // When only folded entries exist, the heading omits the count (never "Conversation 0").
    await screen.rerender(
      tab({
        ...value,
        comments: value.comments.filter((comment) => comment.id !== "human-note"),
      }),
    );
    expect(
      screen.container.querySelector('section[aria-label="Conversation"] button')!.textContent,
    ).toBe("Conversation");

    // When more than 20 quiet entries exist, one trailing fold pages inside itself at 20.
    const manyQuiet: PullRequestDetailView = {
      ...detail,
      url: "https://github.com/owner/repo/pull/99",
      commentCount: 26,
      comments: [
        {
          id: "human-middle",
          kind: "issue-comment",
          author: human,
          body: "Human note stays above the single fold",
          createdAt: "2026-09-01T12:00:00Z",
          url: null,
          path: null,
          reviewState: null,
        },
        ...Array.from({ length: 25 }, (_, index) => ({
          id: `bot-rev-${index + 1}`,
          kind: "review" as const,
          author: bot,
          body: `Quiet review ${index + 1}`,
          createdAt: `2026-09-01T${String(index % 24).padStart(2, "0")}:${String(index).padStart(2, "0")}:00Z`,
          url: null,
          path: null,
          reviewState: "COMMENTED",
        })),
      ],
    };
    await screen.rerender(tab(manyQuiet));
    expect(screen.container.querySelectorAll("[data-pr-conversation-fold]").length).toBe(1);
    await userEvent.click(screen.getByRole("button", { name: /^25 automatic/ }));
    const showMoreInsideFold = screen.getByRole("button", { name: "Show 5 more" });
    await expect.element(showMoreInsideFold).toBeVisible();
    await userEvent.click(showMoreInsideFold);
    await expect.element(showMoreInsideFold).not.toBeInTheDocument();
  } finally {
    localStorage.removeItem("t3code:pull-request-comment-filter:v1");
  }

  // A link targeting a comment inside a fold opens both the fold and the resolved thread automatically.
  localStorage.setItem(
    "t3code:pull-request-comment-filter:v1",
    JSON.stringify({ bots: true, resolved: true }),
  );
  try {
    const settled = vi.fn();
    await using screen = await renderUi(
      <div style={{ height: 600 }}>
        <PullRequestSummaryTab
          scrollerRef={() => {}}
          environmentId={EnvironmentId.make("environment")}
          threadRef={null}
          reference={value}
          detail={value}
          observedAt={value.observedAt}
          activityPending={false}
          activityError={null}
          onRefresh={() => {}}
          revealUrl={linkedUrl}
          onRevealSettled={settled}
        />
      </div>,
    );
    await expect
      .element(screen.getByText("Resolved folded finding", { exact: true }))
      .toBeVisible();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(linkedUrl));
  } finally {
    localStorage.removeItem("t3code:pull-request-comment-filter:v1");
  }
});
