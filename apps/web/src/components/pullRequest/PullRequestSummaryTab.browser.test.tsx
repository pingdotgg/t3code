import { RegistryContext } from "@effect/atom-react";
import {
  pullRequestPendingEditsAtom,
  sentPullRequestCommentIds,
} from "@t3tools/client-runtime/state/pull-requests";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetailView } from "@t3tools/contracts/pullRequest";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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
import { PullRequestComposer } from "./PullRequestComposer";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";
import { PullRequestTimelineTab } from "./PullRequestTimelineTab";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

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
    onAddToChat={() => {}}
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

it("resolves a conversation once on a double-click or a held Enter, and keeps a comment edit when the host refuses", async () => {
  const comment = { id: "reply", author: detail.author, createdAt: detail.createdAt, url: null };
  const value = (isResolved = false, body = "Done"): PullRequestDetailView => ({
    ...detail,
    reviewThreads: [
      {
        id: "thread",
        path: "a.ts",
        line: 3,
        side: "right",
        isResolved,
        isOutdated: false,
        comments: [
          { ...comment, id: "root", author: null, body: "Rename this" },
          { ...comment, body },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, resolve: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, resolve: true },
  });
  const timeline = (isResolved?: boolean, body?: string) => (
    <PullRequestTimelineTab
      scrollerRef={() => {}}
      detail={value(isResolved, body)}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      order="oldest"
      onOpenCommit={() => {}}
      onRefresh={() => {}}
    />
  );
  for (const view of [(isResolved?: boolean) => tab(value(isResolved)), timeline]) {
    setup();
    const page = (isResolved?: boolean) => <div style={{ height: 600 }}>{view(isResolved)}</div>;
    await using screen = await renderUi(page());
    const resolve = screen.getByRole("button", { name: "Resolve", exact: true });
    await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
    await userEvent.fill(screen.getByRole("textbox", { name: "Edit comment" }), "Unsaved text");
    await screen.rerender(page(true));
    await screen.rerender(page());
    await expect
      .element(screen.getByRole("textbox", { name: "Edit comment" }))
      .toHaveValue("Unsaved text");
    await screen.getByRole("button", { name: "Cancel", exact: true }).click();
    await resolve.dblClick();
    expect(state.update).toHaveBeenCalledOnce();
    await userEvent.keyboard("{Enter>3/}");
    expect(state.update).toHaveBeenCalledTimes(2);
  }

  setup();
  const saving = Promise.withResolvers<{ _tag: "Success"; value: undefined }>();
  state.update.mockReturnValueOnce(saving.promise);
  await using screen = await renderUi(<div style={{ height: 600 }}>{timeline()}</div>);
  const remount = async (body?: string) => {
    for (const resolved of [false, true, false])
      await screen.rerender(<div style={{ height: 600 }}>{timeline(resolved, body)}</div>);
  };
  const editor = screen.getByRole("textbox", { name: "Edit comment" });
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  await userEvent.type(editor, "!{Backspace}");
  await remount("Changed on the host");
  await expect.element(editor).not.toBeInTheDocument();
  await remount();
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  await userEvent.fill(editor, "First");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  await remount();
  await userEvent.fill(editor, "Second");
  await act(() => saving.resolve({ _tag: "Success", value: undefined }));
  await remount();
  await expect.element(editor).toHaveValue("Second");
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
});

it("sends a double-clicked comment once and keeps its box locked until the host answers", async () => {
  setup();
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("environment");
  const edits = pullRequestPendingEditsAtom(environmentId);
  const pend = (sending: boolean) => {
    const comment = { threadId: undefined, entry: { sending } as never, known: new Set<string>() };
    registry.set(edits, [{ reference: detail, comment }]);
  };
  let answer = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
  state.update.mockImplementation(() => {
    pend(true);
    return answer.promise;
  });
  const reviewable: PullRequestDetailView = {
    ...detail,
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, verdicts: ["comment"] },
    },
    viewerPermissions: { ...detail.viewerPermissions, verdicts: ["comment"] },
  };
  const pageClick = vi.fn();
  const composer = (key: string) => (
    <RegistryContext.Provider value={registry}>
      <div className="fixed inset-0">
        <button type="button" className="size-full" aria-label="Elsewhere" onClick={pageClick} />
      </div>
      <div className="fixed right-4 bottom-4">
        <PullRequestComposer
          key={key}
          environmentId={environmentId}
          reference={detail}
          detail={reviewable}
          shownHeadSha={undefined}
          actionPending={false}
          onCommentAction={async () => ({ commentPosted: false })}
          onCommented={() => {}}
          onReviewSubmitted={() => {}}
        />
      </div>
    </RegistryContext.Provider>
  );
  await using screen = await renderUi(composer("first"));
  const open = () => screen.getByRole("button", { name: "Comment on pull request" }).click();
  const box = page.getByRole("textbox", { name: "Comment on this pull request" });
  await open();
  await box.fill("Ship it");
  await page.getByRole("button", { name: "Comment", exact: true }).last().dblClick();
  expect(state.update).toHaveBeenCalledOnce();
  expect(pageClick).not.toHaveBeenCalled();
  await expect.element(box).not.toBeInTheDocument();

  await screen.rerender(composer("mounted again"));
  await open();
  await expect.element(box).toHaveValue("Ship it");
  await expect.element(box).toBeDisabled();
  await act(async () => {
    pend(false);
    answer.resolve(AsyncResult.success(undefined));
  });
  await expect.element(box).toHaveValue("");
  await expect.element(box).toBeEnabled();

  usePullRequestReviewStore.getState().setSummary(pullRequestReviewKey(detail), "Started");
  await box.fill("Refused words");
  answer = Promise.withResolvers();
  await page.getByRole("button", { name: "Comment", exact: true }).last().click();
  await page.getByRole("button", { name: "Review pull request" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(box).not.toBeInTheDocument();
  await act(async () => {
    registry.set(edits, []);
    answer.resolve(AsyncResult.failure(Cause.fail("locked")));
  });
  await expect.element(box).toHaveValue("Refused words");
});

it("offers a comment to the chat once the host has it, and keeps its Timeline group open", async () => {
  setup();
  const mine = {
    id: "local:1",
    kind: "issue-comment" as const,
    author: detail.author,
    body: "My words",
    createdAt: "2026-09-02T00:00:00Z",
    url: null,
    path: null,
    reviewState: null,
  };
  const approval = {
    ...mine,
    id: "approval",
    kind: "review" as const,
    body: "",
    createdAt: "2026-09-01T12:00:00Z",
    reviewState: "APPROVED",
  };
  const tabs = (comments: PullRequestDetailView["comments"]) => {
    const value = { ...detail, comments, commentCount: comments.length };
    return (
      <div style={{ height: 600 }}>
        {tab(value)}
        <PullRequestTimelineTab
          scrollerRef={() => {}}
          detail={value}
          environmentId={EnvironmentId.make("sent-comment")}
          reference={detail}
          order="newest"
          onOpenCommit={() => {}}
          onAddToChat={() => {}}
          onRefresh={() => {}}
        />
      </div>
    );
  };
  await using screen = await renderUi(tabs([{ ...mine, sending: true } as typeof mine]));
  const chat = screen.getByRole("button", { name: "Add to chat" });
  await screen.getByText("1 comment", { exact: true }).click();
  await expect.element(screen.getByText("My words").nth(1)).toBeInTheDocument();
  expect(chat.elements()).toHaveLength(0);
  sentPullRequestCommentIds.set("mine", "local:1");
  const accepted = { ...mine, id: "mine" };
  const older = { ...mine, id: "older", body: "Older", createdAt: "2026-09-01T18:00:00Z" };
  await screen.rerender(tabs([approval, older, accepted]));
  await vi.waitFor(() => expect(chat.elements()).toHaveLength(4));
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
