import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  scopedProjectKeys: null as ReadonlySet<string> | null,
  scratch: false,
  projectVisible: true,
  projectArchived: false,
  update: vi.fn().mockResolvedValue({ _tag: "Success" }),
  refName: undefined as string | null | undefined,
  worktreePath: null as string | null,
  workspaceRoot: "/repo",
  worktrees: null as null | { worktrees: { path: string; refName: string | null }[] },
}));

vi.mock("../../state/entities", () => ({
  useProjects: () =>
    [
      {
        id: "scratch",
        environmentId: "environment",
        title: "No project",
        workspaceRoot: "/scratch",
      },
      {
        id: "project",
        environmentId: "environment",
        title: "Project",
        workspaceRoot: state.workspaceRoot,
        archivedAt: state.projectArchived ? "2026-03-01T00:00:00.000Z" : null,
      },
    ].filter((project) => project.id === "scratch" || state.projectVisible),
  useThreadShell: () => ({
    projectId: state.scratch ? "scratch" : "project",
    branch: "feature/saved",
    worktreePath: state.worktreePath,
  }),
}));
vi.mock("../../hooks/useSidebarProjectScope", () => ({
  useSidebarProjectScope: () => ({ scopedProjectKeys: state.scopedProjectKeys }),
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.update }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: state.worktrees,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
  useEnvironmentQuerySelector: (_atom: unknown, select: (result: unknown) => unknown) =>
    select(
      state.refName === undefined
        ? AsyncResult.initial()
        : AsyncResult.success({ isRepo: true, refName: state.refName }),
    ),
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { status: () => null, listWorktrees: () => null },
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { updateMetadata: null } }));

import { ThreadWorkspaceControl } from "./ThreadWorkspaceControl";

it("keeps a nested project checkout selected when worktree options refresh", async () => {
  state.scopedProjectKeys = null;
  state.scratch = false;
  state.projectVisible = true;
  state.projectArchived = false;
  state.refName = "main";
  state.worktreePath = null;
  state.workspaceRoot = "/repo";
  state.worktrees = { worktrees: [{ path: "/repo", refName: "main" }] };
  state.update.mockClear();
  const control = () => (
    <ThreadWorkspaceControl
      environmentId={EnvironmentId.make("environment")}
      threadId={ThreadId.make("thread")}
    />
  );
  await using screen = await render(control());
  await screen.getByRole("combobox", { name: "Thread worktree" }).click();
  await expect
    .element(page.getByRole("option", { name: "repo · Project folder", exact: true }))
    .toBeVisible();

  state.workspaceRoot = "/repo/plugin";
  state.worktrees = null;
  await screen.rerender(control());
  state.worktrees = { worktrees: [{ path: "/repo", refName: "main" }] };
  await screen.rerender(control());
  await expect
    .element(page.getByRole("option", { name: "repo · main", exact: true }))
    .toBeVisible();
  expect(state.update).not.toHaveBeenCalled();
  await expect
    .element(page.getByRole("option", { name: "plugin · Project folder", exact: true }))
    .toBeVisible();
  await page.getByRole("option", { name: "repo · main", exact: true }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "environment",
    input: { threadId: "thread", expectedIdle: true, branch: "main", worktreePath: "/repo" },
  });
  state.worktreePath = "/repo";
  state.update.mockClear();
  await screen.rerender(control());
  await screen.getByRole("combobox", { name: "Thread worktree" }).click();
  await page.getByRole("option", { name: "plugin · Project folder", exact: true }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "environment",
    input: { threadId: "thread", expectedIdle: true, branch: null, worktreePath: null },
  });
});

it.each([null, "/repo/worktrees/atlas"])(
  "tracks the live branch for checkout %s without waiting for thread metadata",
  async (worktreePath) => {
    state.scopedProjectKeys = null;
    state.scratch = false;
    state.projectVisible = true;
    state.projectArchived = false;
    state.update.mockClear();
    state.worktreePath = worktreePath;
    state.refName = undefined;
    state.workspaceRoot = "/repo";
    state.worktrees = null;
    const control = () => (
      <ThreadWorkspaceControl
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
      />
    );
    await using screen = await render(control());
    const worktree = screen.getByRole("combobox", { name: "Thread worktree" });
    const checkout = worktreePath === null ? "repo" : "atlas";
    await expect.element(worktree).toHaveTextContent(`${checkout} · feature/saved`);
    state.refName = "development";
    await screen.rerender(control());
    await expect.element(worktree).toHaveTextContent(`${checkout} · development`);
    state.refName = "feature/switched";
    await screen.rerender(control());
    await expect.element(worktree).toHaveTextContent(`${checkout} · feature/switched`);
    state.refName = null;
    await screen.rerender(control());
    await expect.element(worktree).toHaveTextContent(`${checkout} · Detached HEAD`);
  },
);

it("ignores project-list reconciliation after navigation but saves an explicit selection", async () => {
  state.scopedProjectKeys = null;
  state.scratch = true;
  state.projectVisible = true;
  state.projectArchived = false;
  state.refName = undefined;
  state.worktreePath = null;
  state.workspaceRoot = "/repo";
  state.worktrees = null;
  state.update.mockClear();
  const control = (id: string) => (
    <ThreadWorkspaceControl
      environmentId={EnvironmentId.make("environment")}
      threadId={ThreadId.make(id)}
    />
  );
  await using screen = await render(control("scratch-thread"));
  await screen.getByRole("combobox", { name: "Thread project" }).click();
  await expect.element(page.getByRole("option", { name: "No project", exact: true })).toBeVisible();
  state.scratch = false;
  await screen.rerender(control("project-thread"));
  await expect
    .element(screen.getByRole("combobox", { name: "Thread project" }))
    .toHaveTextContent("Project");
  state.projectVisible = false;
  await screen.rerender(control("project-thread"));
  await expect
    .element(screen.getByRole("combobox", { name: "Thread project" }))
    .toHaveTextContent("Choose project");
  expect(state.update).not.toHaveBeenCalled();
  state.projectVisible = true;
  await screen.rerender(control("project-thread"));
  state.projectArchived = true;
  for (const scope of [null, new Set(["environment:project", "environment:scratch"])]) {
    state.scopedProjectKeys = scope;
    await screen.rerender(control("project-thread"));
    await expect
      .element(page.getByRole("option", { name: "Project", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("combobox", { name: "Thread project" }))
      .toHaveTextContent("Project");
    expect(state.update).not.toHaveBeenCalled();
  }
  state.projectArchived = false;
  await screen.rerender(control("project-thread"));
  await expect.element(page.getByRole("option", { name: "Project", exact: true })).toBeVisible();
  state.scopedProjectKeys = new Set(["environment:scratch"]);
  await screen.rerender(control("project-thread"));
  await expect
    .element(page.getByRole("option", { name: "Project", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("combobox", { name: "Thread project" }))
    .toHaveTextContent("Project");
  expect(state.update).not.toHaveBeenCalled();
  state.scopedProjectKeys = new Set();
  await screen.rerender(control("project-thread"));
  await expect
    .element(page.getByRole("option", { name: "No project", exact: true }))
    .not.toBeInTheDocument();
  expect(state.update).not.toHaveBeenCalled();
  state.scopedProjectKeys = new Set(["environment:scratch"]);
  await screen.rerender(control("project-thread"));
  await page.getByRole("option", { name: "No project", exact: true }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "environment",
    input: { threadId: "project-thread", projectId: "scratch" },
  });
});
