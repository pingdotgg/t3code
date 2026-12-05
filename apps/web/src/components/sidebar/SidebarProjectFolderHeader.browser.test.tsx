import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectGroupMember,
} from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import {
  SidebarProjectFolderHeader,
  type ProjectFolderMenuActions,
} from "./SidebarProjectFolderHeader";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const repositoryIdentity = {
  canonicalKey: "github.com/example/atlas",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/atlas.git",
  },
};

function project(environmentId: EnvironmentId): Project {
  return {
    id: ProjectId.make(`atlas-${environmentId}`),
    environmentId,
    title: "Atlas",
    workspaceRoot: `/${environmentId}/atlas`,
    repositoryIdentity,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function setup() {
  const labels = new Map([
    [local, "Laptop"],
    [remote, "Build box"],
  ]);
  const [group] = buildSidebarProjectSnapshots({
    projects: [project(local), project(remote)],
    settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: local,
    resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
  });
  const menu = {
    readThreadCount: vi.fn((member: SidebarProjectGroupMember) =>
      member.environmentId === local ? { count: 2, complete: true } : { count: 0, complete: true },
    ),
    canPin: vi.fn(() => true),
    setPinned: vi.fn(),
    copyPath: vi.fn(),
    openSettings: vi.fn(),
    canRemove: vi.fn((_member: SidebarProjectGroupMember) => true),
    remove: vi.fn(),
  } satisfies ProjectFolderMenuActions;
  return { group: group!, menu };
}

describe("project folder menu", () => {
  it("names each environment's checkout and removes only the one picked", async () => {
    const { group, menu } = setup();
    expect(group.memberProjects).toHaveLength(2);
    await using screen = await render(
      <SidebarProjectFolderHeader
        group={group}
        collapsed={false}
        hiddenThreads={[]}
        onToggle={vi.fn()}
        onNewThread={vi.fn()}
        menu={menu}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Atlas", exact: true }), {
      button: "right",
    });
    await expect.element(screen.getByText("2 threads · Laptop")).toBeVisible();
    await expect.element(screen.getByText("0 threads · Build box")).toBeVisible();
    await expect.element(screen.getByText("/remote/atlas")).toBeVisible();

    await userEvent.click(
      screen.getByRole("menuitem", { name: "Remove from T3 Code on Build box…" }),
    );
    expect(menu.remove).toHaveBeenCalledOnce();
    expect(menu.remove.mock.lastCall?.[1]).toMatchObject({
      environmentId: remote,
      id: ProjectId.make("atlas-remote"),
    });
  });

  it("offers removal only for checkouts this connection can change", async () => {
    const { group, menu } = setup();
    menu.canRemove.mockImplementation((member) => member.environmentId === local);
    await using screen = await render(
      <SidebarProjectFolderHeader
        group={group}
        collapsed={false}
        hiddenThreads={[]}
        onToggle={vi.fn()}
        onNewThread={vi.fn()}
        menu={menu}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Atlas" }));
    await expect
      .element(screen.getByRole("menuitem", { name: "Remove from T3 Code on Laptop…" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: "Remove from T3 Code on Build box…" }))
      .not.toBeInTheDocument();
  });
});
