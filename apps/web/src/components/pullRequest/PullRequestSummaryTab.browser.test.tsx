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
  // Unsaved text outlives the tab, so the next test would open with it.
  await screen.getByRole("button", { name: "Cancel" }).click();
});

it("keeps an unsaved description when the tab is left and reopened, until it is cancelled", async () => {
  setup();
  const value = { ...detail, url: "https://github.com/owner/repo/pull/2", number: 2 };
  {
    await using screen = await render(value);
    await screen.getByRole("button", { name: "Edit description" }).click();
    await userEvent.fill(screen.container.querySelector("textarea")!, "Unsaved description");
  }
  {
    await using other = await render({ ...value, url: "https://github.com/owner/repo/pull/3" });
    expect(other.container.querySelector("textarea")).toBeNull();
  }
  {
    await using screen = await render(value);
    const textarea = screen.container.querySelector("textarea")!;
    expect(textarea.value).toBe("Unsaved description");
    // Coming back to a thread must not take typing away from its composer.
    expect(document.activeElement).not.toBe(textarea);
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(screen.container.querySelector("textarea")).toBeNull();
  }
  await using screen = await render(value);
  expect(screen.container.querySelector("textarea")).toBeNull();
});

it.each([true, false])(
  "settles a description save that finishes after the tab was left (saved: %s)",
  async (saved) => {
    setup();
    const value = { ...detail, url: `https://github.com/owner/repo/pull/settle-${saved}` };
    const answer = Promise.withResolvers<unknown>();
    state.update.mockReturnValue(answer.promise);
    {
      await using screen = await render(value);
      await screen.getByRole("button", { name: "Edit description" }).click();
      await userEvent.fill(screen.container.querySelector("textarea")!, "New description");
      await screen.getByRole("button", { name: "Save" }).click();
    }
    await using screen = await render(value);
    await expect.element(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();
    await act(async () =>
      answer.resolve(
        saved
          ? { _tag: "Success", value: undefined }
          : { _tag: "Failure", cause: new Error("offline") },
      ),
    );
    if (saved) {
      expect(screen.container.querySelector("textarea")).toBeNull();
      return;
    }
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(screen.container.querySelector("textarea")!.value).toBe("New description");
    await screen.getByRole("button", { name: "Cancel" }).click();
  },
);

it.each([true, false])(
  "closes or updates the editor when another window saves the description (typed here: %s)",
  async (typedHere) => {
    setup();
    state.update.mockResolvedValue({ _tag: "Success", value: undefined });
    const value = { ...detail, url: `https://github.com/owner/repo/pull/shared-${typedHere}` };
    await using main = await render(value);
    await main.getByRole("button", { name: "Edit description" }).click();
    if (typedHere) await userEvent.fill(main.container.querySelector("textarea")!, "Draft");
    {
      await using popout = await render(value);
      if (!typedHere) {
        await userEvent.click(popout.container.querySelector('[aria-label="Edit description"]')!);
      }
      await userEvent.fill(popout.container.querySelector("textarea")!, "Saved elsewhere");
      expect(main.container.querySelector("textarea")!.value).toBe("Saved elsewhere");
      await userEvent.click(
        [...popout.container.querySelectorAll("button")].find((b) => b.textContent === "Save")!,
      );
    }
    await main.rerender(tab({ ...value, body: "Saved elsewhere" }));
    // An editor nobody typed in stays open, but must not offer the replaced description.
    expect(main.container.querySelector("textarea")?.value ?? null).toBe(
      typedHere ? null : "Saved elsewhere",
    );
  },
);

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

it("shows placeholders, not zero reviewers and comments, until activity loads", async () => {
  setup();
  await using screen = await renderUi(tab(detail, undefined, true));
  expect(screen.container.innerText).toContain("Comments (…)");
  expect(screen.container.innerText).not.toContain("None");

  await screen.rerender(tab(detail));
  expect(screen.container.innerText).toContain("Comments (0)");
  expect(screen.container.innerText).toContain("None");
});
