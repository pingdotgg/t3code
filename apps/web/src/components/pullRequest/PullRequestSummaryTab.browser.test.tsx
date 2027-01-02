import { createRef } from "react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetailView } from "@t3tools/contracts/pullRequest";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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
import { act, render as renderUi } from "../../../test/render";
import { PullRequestCommentForm, type PullRequestQuoteRequest } from "./PullRequestCommentForm";
import { usePullRequestReviewStore } from "./pullRequestReviewStore";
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

const tab = (value = detail, revealUrl?: string, activityPending = false) => (
  <PullRequestSummaryTab
    scrollerRef={() => {}}
    revealUrl={revealUrl}
    environmentId={EnvironmentId.make("environment")}
    threadRef={null}
    reference={value}
    detail={value}
    observedAt={value.observedAt}
    activityPending={activityPending}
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

it("keeps an unsent reply when a resolved conversation is collapsed and reopened", async () => {
  setup();
  const note = {
    author: { login: "reviewer", name: null, avatarUrl: null },
    createdAt: "2026-09-01T00:00:00Z",
    url: null,
  };
  const body = "Rename this helper";
  const filterKey = "t3code:pull-request-comment-filter:v1";
  localStorage.setItem(filterKey, JSON.stringify({ bots: false, resolved: true }));
  using _filter = { [Symbol.dispose]: () => localStorage.removeItem(filterKey) };
  await using screen = await render({
    ...detail,
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, reply: true },
    },
    comments: [
      { ...note, id: "10", kind: "review-comment", body, path: "src/a.ts", reviewState: null },
    ],
    reviewThreads: [
      {
        id: "thread",
        path: "src/a.ts",
        line: 3,
        side: "right",
        isResolved: true,
        isOutdated: false,
        comments: [{ ...note, id: "10", body }],
      },
    ],
  });
  const status = screen.getByRole("button", { name: "Resolved" });

  await userEvent.click(status);
  await userEvent.click(screen.getByRole("button", { name: "Reply" }));
  await userEvent.type(screen.getByLabelText("Reply to this conversation"), "Unsent reply");
  await userEvent.click(status);
  await expect.element(screen.getByLabelText("Reply to this conversation")).not.toBeInTheDocument();
  await userEvent.click(status);

  await expect
    .element(screen.getByLabelText("Reply to this conversation"))
    .toHaveValue("Unsent reply");
});

it("adds a quote that arrives as posting settles along with the ones queued before it", async () => {
  setup();
  usePullRequestReviewStore.setState({ commentBodies: {} });
  const form = (actionPending: boolean, quoteRequest: PullRequestQuoteRequest) => (
    <PullRequestCommentForm
      environmentId={EnvironmentId.make("environment")}
      active
      reference={detail}
      detail={detail}
      actionPending={actionPending}
      textareaRef={createRef()}
      quoteRequest={quoteRequest}
      onCommentAction={vi.fn()}
      onCommented={vi.fn()}
      onClose={vi.fn()}
      onQuoted={vi.fn()}
    />
  );
  await using screen = await renderUi(form(true, { text: "> first" }));
  await screen.rerender(form(true, { text: "> second" }));
  await screen.rerender(form(false, { text: "> third" }));
  await expect.element(screen.getByRole("textbox")).toHaveValue("> second\n\n> third");
  await expect.element(screen.getByRole("textbox")).toHaveFocus();
});

it("keeps an unsaved comment when paging to recent conversations and back", async () => {
  setup();
  const comments = Array.from({ length: 11 }, (_, index) => ({
    id: String(index),
    kind: "issue-comment" as const,
    author: detail.author,
    body: `Comment ${index}`,
    createdAt: new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString(),
    url: null,
    path: null,
    reviewState: null,
    canEdit: index === 0,
  }));
  await using screen = await render({ ...detail, comments, commentCount: comments.length });
  const showOlder = () =>
    userEvent.click(screen.getByRole("button", { name: /older conversation/ }));
  const edit = () => userEvent.click(screen.getByRole("button", { name: "Edit comment" }));
  const editor = screen.getByRole("textbox", { name: "Edit comment" });

  await showOlder();
  await edit();
  await userEvent.fill(editor, "Unsaved revision");
  await userEvent.click(screen.getByRole("button", { name: /Show only 10 recent/ }));
  await expect.element(editor).not.toBeInTheDocument();
  await showOlder();
  await expect.element(editor).toHaveValue("Unsaved revision");

  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await edit();
  await expect.element(editor).toHaveValue("Comment 0");
  expect(state.update).not.toHaveBeenCalled();
});

it("keeps another comment editor open when an earlier comment finishes saving", async () => {
  setup();
  const saved = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
  state.update.mockReturnValueOnce(saved.promise);
  const firstComment = {
    id: "comment-1",
    kind: "issue-comment" as const,
    author: detail.author,
    body: "First comment",
    createdAt: "2026-09-01T00:00:00Z",
    url: null,
    path: null,
    reviewState: null,
  };
  const secondComment = {
    ...firstComment,
    id: "comment-2",
    body: "Second comment",
    createdAt: "2026-09-01T00:01:00Z",
  };
  await using screen = await render({
    ...detail,
    comments: [firstComment, secondComment],
    commentCount: 2,
  });
  const editButtonFor = (body: string) => {
    const article = [...screen.container.querySelectorAll("article")].find((node) =>
      node.textContent?.includes(body),
    );
    expect(article, `comment ${body}`).not.toBeUndefined();
    return article!.querySelector<HTMLButtonElement>('[aria-label="Edit comment"]')!;
  };

  await userEvent.click(editButtonFor("First comment"));
  const firstTextarea = screen.container.querySelector("textarea")!;
  await userEvent.clear(firstTextarea);
  await userEvent.type(firstTextarea, "Updated first comment");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());

  await userEvent.click(editButtonFor("Second comment"));
  const secondTextarea = screen.container.querySelector("textarea")!;
  await expect.element(secondTextarea).toHaveValue("Second comment");
  await expect.element(secondTextarea).toBeDisabled();

  await act(async () => saved.resolve(AsyncResult.success(undefined)));
  await expect.element(screen.container.querySelector("textarea")!).toHaveValue("Second comment");
  await expect.element(screen.container.querySelector("textarea")!).toBeEnabled();
});

it("shows placeholders, not zero reviewers and comments, until activity loads", async () => {
  setup();
  await using screen = await renderUi(tab(detail, undefined, true));
  expect(screen.container.innerText).toContain("Comments (…)");
  expect(screen.container.innerText).not.toContain("None");

  await screen.rerender(tab(detail));
  expect(screen.container.innerText).toContain("Comments (0)");
  expect(screen.container.innerText).toContain("None");
});
