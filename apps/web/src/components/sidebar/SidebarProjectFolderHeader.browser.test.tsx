import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarProjectFolderHeader } from "./SidebarProjectFolderHeader";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("demo");

const group = {
  environmentId,
  id: projectId,
  title: "demo",
  workspaceRoot: "/projects/demo",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
  projectKey: "demo",
  displayName: "demo",
  groupedProjectCount: 1,
  environmentPresence: "local-only",
  allRemoteMembersAreDesktopLocal: false,
  allRemoteMembersAreWsl: false,
  memberProjects: [],
  memberProjectRefs: [{ environmentId, projectId }],
  remoteEnvironmentLabels: [],
  pinned: false,
  archived: false,
} as SidebarProjectSnapshot;

const hidden = makeThreadFixture({
  environmentId,
  projectId,
  id: ThreadId.make("hidden"),
  title: "hidden",
});
const hiddenKey = scopedThreadKey(scopeThreadRef(environmentId, hidden.id));

const folder = (decisionRowKeys: ReadonlySet<string>) => (
  <ul>
    <SidebarProjectFolderHeader
      group={group}
      collapsed
      hiddenThreads={[hidden]}
      decisionRowKeys={decisionRowKeys}
      onToggle={vi.fn()}
      onNewThread={vi.fn()}
      onContextMenu={vi.fn()}
    />
  </ul>
);

it("dots a closed folder whose hidden thread carries a dispatch decision", async () => {
  await using screen = await render(folder(new Set([hiddenKey])));

  await expect.element(screen.getByText(", needs you")).toBeInTheDocument();
});

it("shows no dot on a closed folder when no hidden thread needs anything", async () => {
  await using screen = await render(folder(new Set()));

  await expect.element(screen.getByText("demo")).toBeVisible();
  await expect.element(screen.getByText(", needs you")).not.toBeInTheDocument();
});
