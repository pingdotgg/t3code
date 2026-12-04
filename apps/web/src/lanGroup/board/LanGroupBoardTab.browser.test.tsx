import "~/index.css";

import type {
  LanGroupEvent,
  LanGroupId,
  LanGroupStreamItem,
  LanGroupTask,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { createFakeLanGroupClient } from "../client/fakeClient";
import { setLanGroupClientForTesting, useLanGroupView } from "../client/hooks";
import type { LanGroupClient } from "../client/LanGroupClient";
import { LanGroupBoardTab } from "./LanGroupBoardTab";

const GROUP = "group-export" as LanGroupId;
const TESTS = "task-tests" as LanGroupTaskId;
const REVIEW = "task-review" as LanGroupTaskId;

/** Prototype 03: 李四's AI finished the tests and they wait for 李四's review. */
const readyForReview = (task: LanGroupTask): LanGroupTask =>
  task.id === TESTS && task.progress !== null
    ? {
        ...task,
        column: "review",
        progress: {
          ...task.progress,
          stage: "awaiting-review",
          checks: "passing",
          summary: "补齐了空数据、中文表头、金额格式三组测试。",
          screenshots: [
            { id: "att-sheet" as never, name: "订单导出.png", mimeType: "image/png", bytes: 1 },
          ],
        },
      }
    : task.id === REVIEW
      ? { ...task, column: "review" }
      : task;

interface FakeGroup extends Disposable {
  /** The task as the page last heard of it. */
  readonly task: (taskId: LanGroupTaskId) => LanGroupTask;
  /** Delivers a change as if the host had made it. */
  readonly push: (event: LanGroupEvent) => Promise<void>;
}

/**
 * The prototypes' fake group as `who` sees it, the page's client for one test; `atReview` starts
 * it where prototype 03 is.
 */
function fakeGroup(who: "zhangsan" | "lisi", atReview: boolean): FakeGroup {
  localStorage.setItem("t3.lanGroup.fakeAs", who);
  const client = createFakeLanGroupClient();
  const tasks = new Map<string, LanGroupTask>();
  const listeners = new Set<(item: LanGroupStreamItem) => void>();
  let seq = 1_000;
  const watched: LanGroupClient = {
    ...client,
    subscribeGroup: (groupId, onItem, onError) => {
      const deliver = (item: LanGroupStreamItem) => {
        const shown: LanGroupStreamItem =
          item.type === "snapshot" && atReview
            ? {
                ...item,
                snapshot: { ...item.snapshot, tasks: item.snapshot.tasks.map(readyForReview) },
              }
            : item;
        if (shown.type === "snapshot")
          for (const task of shown.snapshot.tasks) tasks.set(task.id, task);
        if (shown.type === "event" && shown.envelope.event.type === "task.upserted") {
          tasks.set(shown.envelope.event.task.id, shown.envelope.event.task);
        }
        onItem(shown);
      };
      listeners.add(deliver);
      const unsubscribe = client.subscribeGroup(groupId, deliver, onError);
      return () => {
        listeners.delete(deliver);
        unsubscribe();
      };
    },
  };
  setLanGroupClientForTesting(watched);
  return {
    task: (taskId) => tasks.get(taskId) as LanGroupTask,
    push: (event) =>
      act(() => {
        seq += 1;
        for (const listener of listeners) listener({ type: "event", envelope: { seq, event } });
      }),
    [Symbol.dispose]() {
      setLanGroupClientForTesting(null);
      localStorage.removeItem("t3.lanGroup.fakeAs");
    },
  };
}

function Board({ initial }: { readonly initial: LanGroupTaskId | null }) {
  const view = useLanGroupView(GROUP);
  const [selected, setSelected] = useState(initial);
  return (
    <div className="flex h-[820px] w-[1180px]">
      <LanGroupBoardTab
        groupId={GROUP}
        view={view}
        selectedTaskId={selected}
        onSelectTask={setSelected}
      />
    </div>
  );
}

describe("LanGroupBoardTab", () => {
  it("draws the board of prototype 02 and opens a task's detail", async () => {
    using _group = fakeGroup("zhangsan", false);
    await page.viewport(1240, 860);
    await using screen = await render(<Board initial={null} />);

    await expect.element(screen.getByText("2 / 4 done")).toBeVisible();
    await expect.element(screen.getByText("Waits for “补导出测试” to finish")).toBeVisible();
    await expect.element(screen.getByText("李四's AI")).toBeVisible();
    await expect.element(screen.getByText("Group AI")).toBeVisible();
    await expect.element(screen.getByText("No earlier tasks")).toBeVisible();
    // 张三 does not review; the open-review hint is the reviewer's.
    expect(screen.container.textContent).not.toContain("Open the review");

    await screen.getByText("补导出测试", { exact: true }).click();
    await expect.element(screen.getByText("Task details")).toBeVisible();
    await expect.element(screen.getByText("#43 · 补导出测试")).toBeVisible();
    await expect.element(screen.getByText("Checks running")).toBeVisible();
    await expect.element(screen.getByText("三组测试都通过")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Pass");
  });

  it("lets the reviewer pass the review of prototype 03", async () => {
    using _group = fakeGroup("lisi", true);
    await page.viewport(1240, 860);
    await using screen = await render(<Board initial={REVIEW} />);

    await expect.element(screen.getByText("Open the review")).toBeVisible();
    await expect.element(screen.getByText("Checks passed")).toBeVisible();
    // Not on the group port's page, so the screenshot shows by name.
    await expect.element(screen.getByText("订单导出.png")).toBeVisible();
    await page.getByRole("button", { name: "Pass", exact: true }).click();

    await expect
      .element(screen.getByText("Passed. The task and the work it checked are done."))
      .toBeVisible();
    await expect.element(screen.getByText("4 / 4 done")).toBeVisible();
    const done = page.getByRole("region", { name: "Done" });
    await expect.element(done.getByText("补导出测试", { exact: true })).toBeInTheDocument();
    await expect.element(done.getByText("验收 Excel 导出", { exact: true })).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Pass", exact: true }))
      .not.toBeInTheDocument();
  });

  it("asks the reviewer for a reason before sending the work back", async () => {
    using group = fakeGroup("lisi", true);
    await page.viewport(1240, 860);
    await using screen = await render(<Board initial={REVIEW} />);

    await page.getByRole("button", { name: "Send back with a reason…" }).click();
    const send = page.getByRole("button", { name: "Send back", exact: true });
    await expect.element(send).toBeDisabled();
    await page.getByRole("textbox").fill("金额没有保留两位小数。");
    await send.click();

    await expect
      .element(screen.getByText("Sent back. The AI gets your reason and starts its next round."))
      .toBeVisible();
    // The AI's work and the review both go back to do; the AI gets the reason.
    const todo = page.getByRole("region", { name: "To do" });
    await expect.element(todo.getByText("补导出测试", { exact: true })).toBeInTheDocument();
    await expect.element(todo.getByText("验收 Excel 导出", { exact: true })).toBeInTheDocument();
    await expect.element(screen.getByText("Sent back, round 2")).toBeVisible();
    await expect
      .element(screen.getByText("Sent back last time: 金额没有保留两位小数。"))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Pass", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();

    // The AI finishes its next round: the review opens again with a fresh form.
    const tests = group.task(TESTS);
    await group.push({
      type: "task.upserted",
      task: {
        ...tests,
        column: "review",
        progress: tests.progress && { ...tests.progress, stage: "awaiting-review" },
      },
    });
    await group.push({ type: "task.upserted", task: { ...group.task(REVIEW), column: "review" } });
    await expect.element(page.getByRole("button", { name: "Pass", exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Sent back. The AI gets your reason");
    await page.getByRole("button", { name: "Send back with a reason…" }).click();
    await expect.element(page.getByRole("textbox")).toHaveValue("");
  });
});
