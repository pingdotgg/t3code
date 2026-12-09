import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";

import { takePendingRecipe, useReviewPassStore } from "./recipeStore";
import { useReviewPullRequestRecipe } from "./useReviewPullRequestRecipe";

const state = vi.hoisted(() => ({
  newThread: vi.fn(),
  navigate: vi.fn(),
  query: vi.fn(),
  readThreadShell: vi.fn(),
}));
vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: (() => state.navigate) as never,
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  executeAtomQuery: ((_registry: unknown, atom: unknown) => state.query(atom)) as never,
}));
vi.mock(import("~/state/pullRequests"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    pullRequestEnvironment: {
      ...original.pullRequestEnvironment,
      detail: ((target: unknown) => ({ read: "detail", target })) as never,
      activity: ((target: unknown) => ({ read: "activity", target })) as never,
    },
  };
});
vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  readThreadShell: ((ref: unknown) => state.readThreadShell(ref)) as never,
}));

const environmentId = EnvironmentId.make("environment");
const url = "https://github.com/acme/project-vantage/pull/42";
const reviewThread = scopeThreadRef(environmentId, ThreadId.make("review-thread"));
const detail = {
  projectId: ProjectId.make("project"),
  projectTitle: "Vantage",
  repository: "acme/project-vantage",
  number: 42,
  title: "Add the export",
  url,
  headBranch: "feature/export",
  baseBranch: "develop",
  headSha: "new0000000",
};

function Harness() {
  const recipe = useReviewPullRequestRecipe();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          void recipe.review({
            environmentId,
            reference: { projectId: detail.projectId, repository: detail.repository, number: 42 },
          })
        }
      >
        Review
      </button>
      {recipe.dialog}
    </>
  );
}

function answer(commits: ReadonlyArray<string>) {
  state.query.mockImplementation(async (atom: { read: string }) =>
    atom.read === "detail"
      ? { _tag: "Success", value: detail }
      : { _tag: "Success", value: { commits: commits.map((oid) => ({ oid })) } },
  );
}

function rememberPass(headSha: string) {
  useReviewPassStore.getState().record(url, {
    headSha,
    environmentId: reviewThread.environmentId,
    threadId: reviewThread.threadId,
    reviewedAt: "2026-11-30T10:00:00.000Z",
  });
}

function setup() {
  state.newThread.mockReset();
  state.navigate.mockReset();
  state.query.mockReset();
  state.readThreadShell.mockReset();
  state.readThreadShell.mockReturnValue({ archivedAt: null });
  useReviewPassStore.setState({ passes: {} });
  takePendingRecipe(reviewThread);
}

it("opens a first review in a new thread bound to the pull request on send", async () => {
  setup();
  answer([]);
  const draftId = DraftId.make("draft-review");
  const threadId = ThreadId.make("new-thread");
  state.newThread.mockResolvedValue({ draftId, threadId });
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Review" }));

  await vi.waitFor(() => expect(state.newThread).toHaveBeenCalledTimes(1));
  const prompt = useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "";
  expect(prompt).toContain("gh-pr-review skill in reviewer mode");
  expect(prompt).toContain("wiki-impact-check skill");
  expect(prompt).toContain("Do not post anything to the pull request");
  expect(takePendingRecipe(scopeThreadRef(environmentId, threadId))).toEqual({
    linkPullRequestUrl: url,
    reviewPass: { pullRequestUrl: url, headSha: "new0000000" },
  });
  // Nothing reads the commits on a first review.
  expect(state.query).toHaveBeenCalledTimes(1);
});

it("offers to reopen the review thread when the head has not moved", async () => {
  setup();
  answer([]);
  rememberPass("new0000000");
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Review" }));

  const dialog = page.getByRole("dialog", { name: "Review #42 again" });
  await expect.element(dialog).toBeInTheDocument();
  await expect.element(page.getByText(/^No new commits since the last review/)).toBeInTheDocument();
  const open = page.getByRole("button", { name: "Open the review thread" });
  await expect.element(open).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId, threadId: reviewThread.threadId },
  });
  expect(state.newThread).not.toHaveBeenCalled();
});

it("continues in the earlier review thread with the changes since its head", async () => {
  setup();
  answer(["old0000000", "mid0000000", "new0000000"]);
  rememberPass("old0000000");
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Review" }));

  await expect
    .element(page.getByText(/^2 new commits since the last review, which covered old0000\./))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Review changes since last pass" }))
    .toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const prompt = useComposerDraftStore.getState().getComposerDraft(reviewThread)?.prompt ?? "";
  expect(prompt).toContain("files changed in `old0000000..new0000000`");
  expect(prompt).toContain("earlier review in this thread");
  expect(state.navigate).toHaveBeenCalledTimes(1);
  expect(takePendingRecipe(reviewThread)).toEqual({
    reviewPass: { pullRequestUrl: url, headSha: "new0000000" },
  });
});

it("still offers an earlier review thread whose shell is not loaded", async () => {
  setup();
  answer([]);
  rememberPass("new0000000");
  state.readThreadShell.mockReturnValue(null);
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Review" }));

  await expect.element(page.getByRole("button", { name: "Open the review thread" })).toHaveFocus();
  await expect.element(page.getByText(/archived/)).not.toBeInTheDocument();
});

it("says the history was rewritten and leads with a full review", async () => {
  setup();
  answer(["other00000", "new0000000"]);
  rememberPass("old0000000");
  const draftId = DraftId.make("draft-full");
  state.newThread.mockResolvedValue({ draftId, threadId: ThreadId.make("full-thread") });
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Review" }));

  await expect
    .element(page.getByText(/^History was rewritten \(force-pushed\) since the last review/))
    .toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Full review" })).toHaveFocus();
  await expect
    .element(page.getByRole("button", { name: "Review changes since last pass" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(state.newThread).toHaveBeenCalledTimes(1));
  const prompt = useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "";
  expect(prompt).not.toContain("follow-up");
});

it("closes the choice with Escape and starts nothing", async () => {
  setup();
  answer([]);
  rememberPass("new0000000");
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Review" }));
  await expect.element(page.getByRole("dialog")).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.newThread).not.toHaveBeenCalled();
});
