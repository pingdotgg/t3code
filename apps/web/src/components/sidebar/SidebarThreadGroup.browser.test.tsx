import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { SidebarThreadGroup } from "./SidebarThreadGroup";

type Props = Parameters<typeof SidebarThreadGroup>[0];

it("lays a right-to-left group name out right to left, so a long one keeps its opening words", async () => {
  const name = "مراجعة طلبات الدمج الخاصة بلوحة التحكم والفواتير";
  const outline = {
    id: "group:active:group-1",
    group: { id: "group-1", name },
    members: [{ id: "thread-1", environmentId: "environment" }],
    partial: false,
    section: "active",
    differences: {},
    active: false,
    collapsed: false,
    sharedWakeAt: null,
  } as unknown as Props["outline"];
  await using screen = await render(
    <ul style={{ width: 180 }}>
      <SidebarThreadGroup
        outline={outline}
        canEdit
        canSettle
        canPin
        onPin={vi.fn()}
        draggable={false}
        contextDrag={false}
        onToggle={vi.fn()}
        onSettle={vi.fn()}
        timestampFormat="locale"
        snoozeNow="2026-12-01T00:00:00.000Z"
        onSnooze={vi.fn()}
        onWake={vi.fn()}
        onEdit={vi.fn()}
        newThreadDestinations={() => []}
        onNewThread={vi.fn()}
      />
    </ul>,
  );
  const label = screen.getByText(name);
  await expect.element(label).toBeVisible();
  const element = label.element() as HTMLElement;
  const range = document.createRange();
  const text = element.firstChild!;
  range.setStart(text, 0);
  range.setEnd(text, "مراجعة".length);
  const word = range.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  expect(word.left).toBeGreaterThanOrEqual(box.left - 0.5);
  expect(word.right).toBeLessThanOrEqual(box.right + 0.5);
});
