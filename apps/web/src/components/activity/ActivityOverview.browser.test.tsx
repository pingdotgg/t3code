import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ActivityOverview } from "./ActivityOverview";
import type { ActivityItem } from "./activityOverview.logic";

const items: readonly ActivityItem[] = [
  { id: "agent-1", kind: "subagent", title: "Review diff", status: "running", startedAtMs: 0 },
  { id: "cmd-1", kind: "command", title: "pnpm test", status: "waiting", startedAtMs: 30_000 },
  {
    id: "done-1",
    kind: "monitor",
    title: "Watch build",
    status: "completed",
    startedAtMs: 0,
    finishedAtMs: 5_000,
  },
];

it("lists active work, groups finished work under Previous, and exposes the row actions", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(60_000);
  const onDetails = vi.fn();
  const onStop = vi.fn();
  await using screen = await render(
    <ActivityOverview items={items} onDetails={onDetails} onStop={onStop} />,
    { router: false }, // Presentational component; it uses no routes or navigation hooks.
  );

  await expect.element(screen.getByText("Running work")).toBeVisible();
  await expect.element(screen.getByText("Previous")).toBeVisible();
  await expect.element(screen.getByText("1m 00s")).toBeVisible();
  await expect.element(screen.getByText("30s")).toBeVisible();
  await expect.element(screen.getByText("5s")).toBeVisible();

  const rows = Array.from(screen.container.querySelectorAll("li[data-activity-kind]")).map(
    (row) => ({
      kind: row.getAttribute("data-activity-kind"),
      status: row.getAttribute("data-activity-status"),
    }),
  );
  expect(rows).toEqual([
    { kind: "subagent", status: "running" },
    { kind: "command", status: "waiting" },
    { kind: "monitor", status: "completed" },
  ]);

  await userEvent.click(screen.getByRole("button", { name: "Details for Review diff" }));
  expect(onDetails).toHaveBeenCalledWith(items[0]);

  await userEvent.click(screen.getByRole("button", { name: "Stop Review diff" }));
  expect(onStop).toHaveBeenCalledWith(items[0]);

  const finishedStop = screen.getByRole("button", { name: "Stop Watch build" });
  expect((finishedStop.element() as HTMLButtonElement).disabled).toBe(true);
});
