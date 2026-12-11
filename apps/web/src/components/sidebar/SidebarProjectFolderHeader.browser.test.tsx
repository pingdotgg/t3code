import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { SidebarProjectFolderHeader } from "./SidebarProjectFolderHeader";

it("lays a right-to-left project name out right to left, so a long one keeps its opening words", async () => {
  const name = "مشروع لوحة التحكم الخاصة بإدارة الطلبات والفواتير";
  const group = {
    id: "project",
    environmentId: "environment",
    title: name,
    workspaceRoot: "/repo",
    projectKey: "project-key",
    displayName: name,
    memberProjects: [],
  } as unknown as SidebarProjectSnapshot;
  await using screen = await render(
    <ul style={{ width: 160 }}>
      <SidebarProjectFolderHeader
        group={group}
        collapsed={false}
        hiddenThreads={[]}
        onToggle={vi.fn()}
        onNewThread={vi.fn()}
        onContextMenu={vi.fn()}
      />
    </ul>,
  );
  const label = screen.getByText(name);
  await expect.element(label).toBeVisible();
  const element = label.element() as HTMLElement;
  const range = document.createRange();
  const text = element.firstChild!;
  range.setStart(text, 0);
  range.setEnd(text, "مشروع".length);
  const word = range.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  expect(word.left).toBeGreaterThanOrEqual(box.left - 0.5);
  expect(word.right).toBeLessThanOrEqual(box.right + 0.5);
});
