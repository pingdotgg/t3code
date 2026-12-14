import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { SidebarProjectFolderHeader } from "./SidebarProjectFolderHeader";

function projectGroup(overrides: Partial<SidebarProjectSnapshot> = {}): SidebarProjectSnapshot {
  const environmentId = EnvironmentId.make("env-local");
  const id = ProjectId.make("project-alpha");
  const base = {
    id,
    environmentId,
    title: "alpha",
    workspaceRoot: "/workspace/alpha",
    faviconPath: null,
    projectIcon: null,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    ...base,
    projectKey: "alpha",
    displayName: "alpha",
    groupedProjectCount: 1,
    environmentPresence: "local-only",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    memberProjects: [
      {
        ...base,
        physicalProjectKey: "env-local:project-alpha",
        environmentLabel: null,
      },
    ],
    memberProjectRefs: [{ environmentId, projectId: id }],
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
    ...overrides,
  };
}

it("shows a pin icon on pinned project folders and omits it on unpinned folders", async () => {
  const pinnedGroup = projectGroup({
    projectKey: "pinned",
    displayName: "Pinned App",
    pinned: true,
  });
  const unpinnedGroup = projectGroup({
    projectKey: "open",
    displayName: "Open App",
    pinned: false,
  });

  await using screen = await render(
    <ul>
      <SidebarProjectFolderHeader
        group={pinnedGroup}
        collapsed={false}
        hiddenThreads={[]}
        onDragProject={undefined}
        draggedProject={undefined}
        onDropProject={vi.fn()}
        onToggle={vi.fn()}
        onNewThread={vi.fn()}
        onContextMenu={vi.fn()}
      />
      <SidebarProjectFolderHeader
        group={unpinnedGroup}
        collapsed={false}
        hiddenThreads={[]}
        onDragProject={undefined}
        draggedProject={undefined}
        onDropProject={vi.fn()}
        onToggle={vi.fn()}
        onNewThread={vi.fn()}
        onContextMenu={vi.fn()}
      />
    </ul>,
  );

  const folders = screen.container.querySelectorAll('[data-testid="sidebar-project-folder"]');
  expect(folders).toHaveLength(2);
  expect(folders[0]?.querySelector('[role="img"][aria-label="Pinned"]')).not.toBeNull();
  expect(folders[1]?.querySelector('[role="img"][aria-label="Pinned"]')).toBeNull();
});
