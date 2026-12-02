import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DraftId } from "../composerDraftStore";
import { render } from "../../test/render";
import { readWorktreeBaseBranch, setWorktreeBaseBranch } from "../worktreeRepositoryChoiceStore";
import { WorktreeRepositoriesControl } from "./WorktreeRepositoriesControl";

const refresh = vi.fn();
const nineChoices = Array.from({ length: 9 }, (_, index) => ({
  repositoryPath: `/work/repo-${index + 1}`,
  name: `repo-${index + 1}`,
}));
let choices: ReadonlyArray<{ repositoryPath: string; name: string }> = nineChoices;

vi.mock("../hooks/useWorktreeRepositoryChoices", () => ({
  useWorktreeRepositoryChoices: () => ({ choices, tracksGitRepositories: true, refresh }),
}));

function withChoices(next: typeof choices) {
  choices = next;
  refresh.mockClear();
  return { [Symbol.dispose]: () => (choices = nineChoices) };
}

const project = {
  id: ProjectId.make("project"),
  environmentId: EnvironmentId.make("environment"),
  title: "work",
  workspaceRoot: "/work",
  defaultModelSelection: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  scripts: [],
} satisfies EnvironmentProject;

it("focuses the repository filter when the menu opens from the keyboard", async () => {
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );

  screen
    .getByRole("button", { name: /^Repositories in the new worktree/ })
    .element()
    .focus();
  await userEvent.keyboard("{Enter}");
  const filter = page.getByPlaceholder("Filter repositories");
  await expect.element(filter).toHaveFocus();
  // A repository may have had its first commit since the folders were read.
  expect(refresh).toHaveBeenCalledOnce();
  await userEvent.keyboard("repo-9");
  await expect.element(filter).toHaveValue("repo-9");
  await expect.element(page.getByRole("menuitemcheckbox")).toHaveTextContent("repo-9");
});

it("keeps Unicode whitespace in the base branch while trimming ASCII padding", async () => {
  setWorktreeBaseBranch(project, "");
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: /^Repositories in the new worktree/ }));
  const baseBranch = page.getByRole("textbox", { name: "Base branch" });

  await userEvent.fill(baseBranch, "  release\u00a0  ");
  await expect.element(baseBranch).toHaveValue("release\u00a0");
  expect(readWorktreeBaseBranch(project)).toBe("release\u00a0");
});

it("re-reads the folders when offered with no repository that has a commit", async () => {
  using _choices = withChoices([]);
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );

  // The hidden picker has no menu to open, so a first commit made since is read now.
  expect(refresh).toHaveBeenCalledOnce();
  expect(screen.container.textContent).toBe("");
});

it("leaves an offered picker's folders to its menu", async () => {
  using _choices = withChoices(nineChoices);
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );

  await expect
    .element(screen.getByRole("button", { name: /^Repositories in the new worktree/ }))
    .toBeVisible();
  expect(refresh).not.toHaveBeenCalled();
});
