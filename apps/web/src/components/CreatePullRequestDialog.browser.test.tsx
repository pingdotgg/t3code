import "~/index.css";

import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestLabel,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { GitActionsControl } from "./GitActionsControl";

const state = vi.hoisted(() => ({
  status: undefined as VcsStatusResult | undefined,
  labels: [] as ReadonlyArray<PullRequestLabel>,
  run: vi.fn(),
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (query: unknown) => {
    if (query === null || query === undefined) {
      return { data: null, error: null, isPending: false };
    }
    return {
      data: {
        ...state.status,
        sources: [],
        versionControlSystems: [],
        sourceControlProviders: [],
        labels: state.labels,
        repositoryScoped: true,
        authors: [],
        references: [],
        truncated: false,
      },
      error: null,
      isPending: false,
    };
  },
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: state.run }),
  useSourceControlActionRunning: () => false,
  useVcsInitAction: () => ({ isPending: false, run: vi.fn() }),
  useVcsPullAction: () => ({ run: vi.fn() }),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: vi.fn(),
  }),
}));

function setup(overrides: Partial<VcsStatusResult> = {}) {
  state.status = {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feat/pr-labels",
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 1,
    behindCount: 0,
    aheadOfDefaultCount: 1,
    pr: null,
    sourceControlProvider: {
      kind: SourceControlProviderKind.make("github"),
      name: "GitHub",
      baseUrl: "https://github.com",
    },
    ...overrides,
  };
  state.labels = [
    { name: "no-greptile", color: "d73a4a" },
    { name: "enhancement", color: "a2eeef" },
    { name: "bug", color: "b60205" },
  ];
  state.run.mockReset();
  state.run.mockResolvedValue(
    AsyncResult.success({
      action: "create_pr",
      branch: { status: "skipped_not_requested" },
      commit: { status: "skipped_not_requested" },
      push: { status: "pushed" },
      pr: { status: "created", number: 42, url: "https://github.com/acme/app/pull/42" },
      toast: { title: "Created PR #42", cta: { kind: "none" } },
    }),
  );
}

it("lets the user search, preview inline chips, remove, and submit labels when creating a PR", async () => {
  await page.viewport(1024, 768);
  setup();
  await using _screen = await render(
    <GitActionsControl
      threadRef={{
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
      }}
      owner={{
        threadId: ThreadId.make("thread-1"),
        projectId: ProjectId.make("project-1"),
      }}
      target={{ key: "/repo", cwd: "/repo", name: "t3code" }}
      showChanges={false}
    />,
  );

  await page.getByRole("button", { name: "Push & create PR" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();

  const search = page.getByRole("textbox", { name: "Search labels" });
  const firstLabel = page.getByRole("option", { name: "no-greptile" });
  const secondLabel = page.getByRole("option", { name: "enhancement" });
  await search.click();
  await userEvent.keyboard("{Tab}");
  await expect.element(firstLabel).toHaveFocus();
  await userEvent.keyboard(" {ArrowDown} ");
  await expect.element(secondLabel).toHaveFocus();
  await expect.element(secondLabel).toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("listbox", { name: "Repository labels" }))
    .toHaveAttribute("aria-multiselectable", "true");
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();

  await search.fill("enh");
  await expect.element(page.getByRole("option", { name: "enhancement" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "bug" })).not.toBeInTheDocument();

  await expect.element(page.getByRole("list", { name: "Selected labels" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Remove no-greptile" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Remove enhancement" })).toBeVisible();

  await page.getByRole("button", { name: "Remove enhancement" }).click();
  await expect
    .element(page.getByRole("button", { name: "Remove enhancement" }))
    .not.toBeInTheDocument();

  await page.getByRole("dialog").getByRole("button", { name: "Push & create PR" }).click();

  expect(state.run).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "create_pr",
      labels: ["no-greptile"],
    }),
  );
});

it("preserves selected labels across the default-branch confirmation dialog", async () => {
  await page.viewport(1024, 768);
  setup({ isDefaultRef: true, refName: "main" });
  await using _screen = await render(
    <GitActionsControl
      threadRef={{
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
      }}
      owner={{
        threadId: ThreadId.make("thread-1"),
        projectId: ProjectId.make("project-1"),
      }}
      target={{ key: "/repo", cwd: "/repo", name: "t3code" }}
      showChanges={false}
    />,
  );

  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Create PR", exact: true }).click();
  await page.getByRole("option", { name: "no-greptile" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Push & create PR" }).click();

  const confirmDialog = page.getByRole("dialog", { name: "Push & create PR from default ref?" });
  await expect.element(confirmDialog).toBeVisible();
  await confirmDialog.getByRole("button", { name: "Push & create PR" }).click();

  expect(state.run).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "create_pr",
      labels: ["no-greptile"],
    }),
  );
});
