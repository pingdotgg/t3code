import { DndContext } from "@dnd-kit/core";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { MetaProjectHierarchyTree } from "@t3tools/shared/metaProjectTree.core";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useMetaProjectTree } from "../../state/metaProjects";
import type { EnvironmentQueryView } from "../../state/query";
import {
  MetaProjectSidebarSection,
  type MetaProjectRepositoryActions,
  type MetaProjectRepositoryRef,
} from "./MetaProjectSidebarSection";

vi.mock("../../state/metaProjects", { spy: true });

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

function repository(environmentId: EnvironmentId, label: string, threadCount: number) {
  return {
    environmentId,
    projectId: ProjectId.make("atlas"),
    title: "Atlas",
    workspaceRoot: `/${environmentId}/atlas`,
    environmentBadge: { environmentId, label, isLocal: environmentId === local, online: true },
    threads: Array.from({ length: threadCount }, () => ({}) as never),
  };
}

function setup() {
  const tree: MetaProjectHierarchyTree = {
    metaProjects: [],
    uncategorizedRepositories: [repository(local, "Local", 2), repository(remote, "Build box", 0)],
  };
  vi.mocked(useMetaProjectTree).mockReturnValue({
    data: tree,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  } satisfies EnvironmentQueryView<MetaProjectHierarchyTree>);
  const actions = {
    readPinned: vi.fn(() => false),
    setPinned: vi.fn(),
    copyPath: vi.fn(),
    openSettings: vi.fn(),
    // The tree lists no thread for the remote project; its older threads are not loaded yet.
    readThreadCount: vi.fn((ref: MetaProjectRepositoryRef) =>
      ref.environmentId === local ? { count: 2, complete: true } : { count: 5, complete: false },
    ),
    canRemove: vi.fn(() => true),
    remove: vi.fn(),
  } satisfies MetaProjectRepositoryActions;
  return { actions };
}

describe("workspace repository menu", () => {
  it("acts on the row it was opened from, by button or right-click", async () => {
    const { actions } = setup();
    await using screen = await render(
      <DndContext>
        <MetaProjectSidebarSection environmentId={local} repositoryActions={actions} />
      </DndContext>,
    );

    const buttons = screen.getByRole("button", { name: "Actions for Atlas" });
    await userEvent.click(buttons.nth(1));
    await expect.element(screen.getByText("At least 5 threads · Build box")).toBeVisible();
    await expect.element(screen.getByText("/remote/atlas")).toBeVisible();
    await userEvent.click(screen.getByRole("menuitem", { name: "Remove from T3 Code…" }));
    expect(actions.remove).toHaveBeenCalledExactlyOnceWith({
      environmentId: remote,
      projectId: ProjectId.make("atlas"),
    });

    const localRow = screen.getByRole("button", { name: "Atlas", exact: true }).first();
    await userEvent.click(localRow, { button: "right" });
    await expect.element(screen.getByText("2 threads · Local")).toBeVisible();
    await userEvent.click(screen.getByRole("menuitem", { name: "Project settings" }));
    expect(actions.openSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: local,
      projectId: ProjectId.make("atlas"),
    });
  });

  it("hides removal when the connection cannot change the project", async () => {
    const { actions } = setup();
    actions.canRemove.mockReturnValue(false);
    await using screen = await render(
      <DndContext>
        <MetaProjectSidebarSection environmentId={local} repositoryActions={actions} />
      </DndContext>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Atlas" }).first());
    await expect.element(screen.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: "Remove from T3 Code…" }))
      .not.toBeInTheDocument();
  });
});
