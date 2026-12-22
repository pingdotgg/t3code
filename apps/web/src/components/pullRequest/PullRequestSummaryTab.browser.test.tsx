import { SourceControlProviderKind } from "@t3tools/contracts";
import { EnvironmentId, ProjectId, type PullRequestDetailView } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  update: vi.fn(),
  canUpdate: true,
  candidateQuery: {},
  reviewerRequested: false,
  timestampFormat: "locale" as "locale" | "12-hour" | "24-hour",
  openLink: vi.fn(async () => {}),
}));

vi.mock(import("~/state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentQuery: ((input: Parameters<typeof actual.useEnvironmentQuery>[0]) => {
      const query = actual.useEnvironmentQuery(input === state.candidateQuery ? null : input);
      return input === state.candidateQuery
        ? {
            ...query,
            data: {
              candidates: [
                {
                  id: "reviewer",
                  login: "reviewer",
                  name: "Reviewer",
                  kind: "user",
                  avatarUrl: null,
                  isRequested: state.reviewerRequested,
                },
              ],
              truncated: false,
            },
            isPending: false,
            error: null,
          }
        : query;
    }) as never,
  };
});
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((_environmentId: unknown, selector: (settings: unknown) => unknown) =>
    selector({ meituanIntegrationEnabled: true, meituanDaxiangEnabled: true })) as never,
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
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      reviewerCandidates: (() => state.candidateQuery) as never,
      update: {
        ...actual.pullRequestEnvironment.update,
        permissionAtom: () => (state.canUpdate ? allowed : denied),
      },
      sendReviewLink: {
        ...actual.pullRequestEnvironment.sendReviewLink,
        permissionAtom: () => allowed,
      },
      requestReviewers: {
        ...actual.pullRequestEnvironment.requestReviewers,
        permissionAtom: () => (state.canUpdate ? allowed : denied),
      },
      assignDefaultReviewers: {
        ...actual.pullRequestEnvironment.assignDefaultReviewers,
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
  state.reviewerRequested = false;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  return {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

import "~/index.css";
import { act, render as renderUi } from "../../../test/render";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { workspaceAreaProps } from "~/lib/workspaceFocus";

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

const tab = (value = detail, revealUrl?: string, onRefresh: () => void = () => {}) => (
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
    onRefresh={onRefresh}
  />
);

async function render(value = detail, onRefresh?: () => void) {
  const screen = await renderUi(tab(value, undefined, onRefresh));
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

it("keeps an unsaved description when collapsed and reopened, and after a failed save", async () => {
  using _settings = setup();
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

it("lists unselected default reviewers and accepts manual MIS without losing failed input", async () => {
  using _settings = setup();
  state.update.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(
      new Error(
        "Some reviewers may already have been added. Check the reviewer list before retrying.",
      ),
    ),
  });
  const value = {
    ...detail,
    provider: SourceControlProviderKind.make("meituan"),
    capabilities: {
      ...detail.capabilities,
      reviewers: { request: true, listCandidates: true, remove: false },
    },
    viewerPermissions: { ...detail.viewerPermissions, requestReviewers: true },
  };
  await using screen = await render(value);
  await userEvent.click(screen.getByRole("combobox", { name: "Request a review" }));
  await expect.element(page.getByRole("option")).toBeEnabled();
  expect(state.update).not.toHaveBeenCalled();
  const input = page.getByRole("combobox", { name: "Reviewer MIS" });
  await expect.element(page.getByRole("button", { name: "Add reviewers" })).toBeDisabled();
  await userEvent.type(input, "liugang59, zhangsan{Enter}");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "Some reviewers may already have been added. Check the reviewer list before retrying.",
    );
  await expect.element(input).toHaveValue("liugang59, zhangsan");
  expect(state.update).toHaveBeenCalledWith({
    environmentId: EnvironmentId.make("environment"),
    input: expect.objectContaining({
      provider: SourceControlProviderKind.make("meituan"),
      reviewers: [
        { id: "liugang59", kind: "user" },
        { id: "zhangsan", kind: "user" },
      ],
      requested: true,
    }),
  });
  await expect
    .element(page.getByRole("button", { name: "Remove review request" }))
    .not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add reviewers" }));
  await expect.element(input).toHaveValue("");
  let finishRequest = (_result: unknown) => {};
  state.update.mockReturnValueOnce(new Promise((resolve) => (finishRequest = resolve)));
  await userEvent.fill(input, "wangwu");
  await userEvent.click(page.getByRole("button", { name: "Add reviewers" }));
  await userEvent.fill(input, "zhaoliu");
  await act(async () => finishRequest({ _tag: "Success", value: undefined }));
  await expect.element(input).toHaveValue("zhaoliu");
  await userEvent.clear(input);
  state.update.mockClear();
  await userEvent.click(page.getByRole("option"));
  await expect.element(page.getByLabelText("Already asked")).toBeVisible();
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("option"));
  await expect.element(page.getByLabelText("Already asked")).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("combobox", { name: "Request a review" }));
  await userEvent.click(page.getByRole("option"));
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(1));
  expect(state.update).toHaveBeenLastCalledWith({
    environmentId: EnvironmentId.make("environment"),
    input: expect.objectContaining({
      reviewers: [{ id: "reviewer", kind: "user" }],
      requested: true,
    }),
  });
  state.reviewerRequested = true;
  await screen.rerender(tab({ ...value }));
  await userEvent.click(screen.getByRole("combobox", { name: "Request a review" }));
  await expect.element(page.getByRole("option")).toBeDisabled();
});

it("ticks a description checkbox placed after an attachment and edits from the ticked body", async () => {
  using _settings = setup();
  let finishSave = (_result: unknown) => {};
  state.update.mockReturnValueOnce(new Promise((resolve) => (finishSave = resolve)));
  const body = "Intro\n\nhttps://example.com/shot.png\n\n## Test plan\n- [ ] First\n- [ ] Second";
  const ticked = body.replace("- [ ] Second", "- [x] Second");
  await using screen = await render({ ...detail, body, observedAt: 1 });
  const boxes = () => screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect([...boxes()].map((box) => box.disabled)).toEqual([false, false]);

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
  using _settings = setup();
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

it("switches the summary language without translating MIS or discarding an edited description", async () => {
  using _settings = setup();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "zh-CN" });
  const value = {
    ...detail,
    provider: SourceControlProviderKind.make("meituan"),
    body: "Summary Timeline Reviewers Merge Check out",
    reviewers: [{ login: "liugang59", name: "刘刚", avatarUrl: null }],
  };
  await using screen = await render(value);
  await expect.element(screen.getByText("评审人", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("liugang59", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(value.body, { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "编辑描述" }).click();
  const editor = screen.getByRole("textbox", { name: "合并请求描述" });
  await userEvent.fill(editor, "Keep this draft: Summary/{count}");

  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  await screen.rerender(tab(value));
  await expect.element(screen.getByText("Reviewers", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("liugang59", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("textbox", { name: "Pull request description" }))
    .toHaveValue("Keep this draft: Summary/{count}");
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();

  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "zh-CN" });
  await screen.rerender(tab(value));
  await expect.element(screen.getByText("评审人", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(value.body, { exact: true })).toBeVisible();
});

it.each(["meituan", "github", "gitlab"])(
  "renders reviewer MIS only for Meituan and avatars for other providers: %s",
  async (provider) => {
    using _settings = setup();
    await using screen = await render({
      ...detail,
      provider: SourceControlProviderKind.make(provider),
      reviewers: [{ login: "reviewer-mis", name: "Reviewer", avatarUrl: null }],
    });
    const login = screen.getByText("reviewer-mis", { exact: true });
    if (provider === "meituan") {
      await expect
        .element(screen.getByRole("button", { name: "Send PR link to reviewer-mis" }))
        .toBeVisible();
      await expect.element(login).not.toHaveClass("sr-only");
    } else {
      await expect.element(login).toHaveClass("sr-only");
      await expect
        .element(screen.getByRole("button", { name: "Send PR link to reviewer-mis" }))
        .not.toBeInTheDocument();
      const avatar = screen.container.querySelector("[aria-hidden].rounded-full");
      expect(avatar).not.toBeNull();
      expect(avatar?.textContent).toBe("R");
    }
  },
);

it("selects reviewer MIS to send the PR link and clears the selection after delivery", async () => {
  using _settings = setup();
  state.update.mockResolvedValue({
    _tag: "Success",
    value: { recipients: [{ mis: "liugang59", status: "sent" }] },
  });
  await using screen = await render({
    ...detail,
    provider: SourceControlProviderKind.make("meituan"),
    reviewers: [{ login: "liugang59", name: "刘刚", avatarUrl: null }],
  });
  const reviewer = screen.getByRole("button", { name: "Send PR link to liugang59", exact: true });
  await expect.element(reviewer).toBeVisible();
  await reviewer.click();
  await expect.element(reviewer).toHaveAttribute("aria-pressed", "true");
  await reviewer.click();
  await expect.element(reviewer).toHaveAttribute("aria-pressed", "false");
  await reviewer.click();
  await screen.getByRole("button", { name: "Send PR link (1)", exact: true }).click();
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "environment",
    input: expect.objectContaining({ reviewerMis: ["liugang59"] }),
  });
  await expect.element(screen.getByRole("status")).toHaveTextContent("PR link sent");
  await expect.element(reviewer).toHaveAttribute("aria-pressed", "false");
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
  using _settings = setup();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    timestampFormat: "24-hour",
  });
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
      await userEvent.click(screen.getByRole("button", { name: "Resolved", exact: true }));
      await userEvent.click(screen.getByRole("button", { name: "Show full comment" }));
      await expect.element(screen.getByRole("button", { name: "Show less" })).toBeVisible();
    }
    {
      // Switching to another right-panel tab unmounts the pull request surface.
      await using screen = await render(value);
      const resolved = screen.getByRole("button", { name: "Resolved", exact: true });
      await expect.element(resolved).toBeVisible();
      expect(resolved.element().getAttribute("aria-expanded")).toBe("true");
      await expect.element(screen.getByRole("button", { name: "Show less" })).toBeVisible();
      await userEvent.click(resolved);
    }
    await using screen = await render(value);
    const resolved = screen.getByRole("button", { name: "Resolved", exact: true });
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
  await using screen = await render(prA);
  const checksButton = () => screen.getByRole("button", { name: "Checks", exact: true });

  await userEvent.click(checksButton());
  await expect.element(checksButton()).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(checksButton());
  await expect.element(checksButton()).toHaveAttribute("aria-expanded", "false");

  await screen.rerender(tab(prB, `${prB.url}/checks`));
  await expect.element(checksButton()).toHaveAttribute("aria-expanded", "true");

  await screen.rerender(tab(prA));
  await expect.element(checksButton()).toHaveAttribute("aria-expanded", "false");
});

it("comes back at the scroll position it left when the right panel remounts the tab", async () => {
  setup();
  const body = Array.from({ length: 80 }, (_, index) => `Paragraph ${index}`).join("\n\n");
  const value = { ...detail, body, url: "https://github.com/owner/repo/pull/2" };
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
  await using screen = await mount({ ...value, body: "Paragraph 0" });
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

it("shows the pending auto-assign reviewer hint and triggers one-click assignment", async () => {
  using _settings = setup();
  state.update.mockResolvedValue({ _tag: "Success", value: { assigned: ["bob", "carol"] } });
  const onRefresh = vi.fn();
  await using screen = await render(
    {
      ...detail,
      provider: SourceControlProviderKind.make("meituan"),
      reviewers: [],
      capabilities: {
        ...detail.capabilities,
        reviewers: { request: true, listCandidates: true, remove: false },
      },
      viewerPermissions: {
        ...detail.viewerPermissions,
        requestReviewers: true,
      },
      defaultReviewers: {
        reviewers: ["bob", "carol"],
        ignoredChecks: [],
        checksPassing: false,
        autoAssignPending: true,
      },
    },
    onRefresh,
  );

  expect(screen.container.textContent).toContain("Auto-assign after checks pass (2)");
  const quickButton = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Add default reviewers now",
  );
  expect(quickButton).toBeDefined();
  await userEvent.click(quickButton!);

  await vi.waitFor(() => {
    expect(state.update).toHaveBeenCalledOnce();
    expect(onRefresh).toHaveBeenCalledOnce();
  });
});
