import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DraftId } from "../composerDraftStore";
import { render } from "../../test/render";
import { readWorktreeBaseBranch, setWorktreeBaseBranch } from "../worktreeRepositoryChoiceStore";
import { WorktreeRepositoriesControl } from "./WorktreeRepositoriesControl";

const refresh = vi.fn();

vi.mock("../hooks/useWorktreeRepositoryChoices", () => ({
  useWorktreeRepositoryChoices: () => ({
    choices: Array.from({ length: 9 }, (_, index) => ({
      repositoryPath: `/work/repo-${index + 1}`,
      name: `repo-${index + 1}`,
    })),
    tracksGitRepositories: true,
    refresh,
  }),
}));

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

function setup() {
  refresh.mockClear();
  setWorktreeBaseBranch(project, "");
}

it("focuses the repository filter when the menu opens from the keyboard", async () => {
  setup();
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
  setup();
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: /^Repositories in the new worktree/ }));
  const baseBranch = page.getByRole("textbox", { name: "Base branch" });

  await userEvent.fill(baseBranch, "release\u00a0");
  await expect.element(baseBranch).toHaveValue("release\u00a0");
  expect(readWorktreeBaseBranch(project)).toBe("release\u00a0");

  await userEvent.fill(baseBranch, " \t ");
  await expect.element(baseBranch).toHaveValue("");
  expect(readWorktreeBaseBranch(project)).toBe("");

  await userEvent.fill(baseBranch, "  release\u00a0  ");
  await expect.element(baseBranch).toHaveValue("release\u00a0");
  expect(readWorktreeBaseBranch(project)).toBe("release\u00a0");
});
