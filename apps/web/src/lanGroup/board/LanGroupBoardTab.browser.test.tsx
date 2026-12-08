import "~/index.css";

import type {
  LanGroupCommand,
  LanGroupEvent,
  LanGroupId,
  LanGroupMemberId,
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
  /** Commands the fake host does not act on, as the page sent them. */
  readonly sent: Array<LanGroupCommand>;
}

/** The fake host leaves these to the test: it records them, and adds a task for task.create. */
const RECORDED = new Set([
  "task.create",
  "task.handToAi",
  "task.retry",
  "task.remove",
  "task.update",
  "task.delete",
]);

/**
 * The prototypes' fake group as `who` sees it, the page's client for one test; `atReview` starts
 * it where prototype 03 is, or `shape` changes its tasks some other way.
 */
function fakeGroup(
  who: "zhangsan" | "lisi",
  atReview: boolean,
  shape: (tasks: ReadonlyArray<LanGroupTask>) => ReadonlyArray<LanGroupTask> = (tasks) => tasks,
): FakeGroup {
  localStorage.setItem("t3.lanGroup.fakeAs", who);
  const client = createFakeLanGroupClient();
  const tasks = new Map<string, LanGroupTask>();
  const listeners = new Set<(item: LanGroupStreamItem) => void>();
  const sent: Array<LanGroupCommand> = [];
  let seq = 1_000;
  const push = (event: LanGroupEvent) =>
    act(() => {
      seq += 1;
      for (const listener of listeners) listener({ type: "event", envelope: { seq, event } });
    });
  const watched: LanGroupClient = {
    ...client,
    command: async (groupId, command) => {
      if (!RECORDED.has(command.type)) return client.command(groupId, command);
      sent.push(command);
      if (command.type !== "task.create") return {};
      const created: LanGroupTask = {
        ...tasks.get(TESTS)!,
        id: `task-new-${sent.length}` as LanGroupTaskId,
        title: command.title,
        details: command.details,
        acceptanceCriteria: command.acceptanceCriteria,
        assignee: command.assignee,
        waitsOn: command.waitsOn,
        column: "todo",
        progress: null,
        requirement: null,
      };
      await push({ type: "task.upserted", task: created });
      return { taskIds: [created.id] };
    },
    subscribeGroup: (groupId, onItem, onError) => {
      const deliver = (item: LanGroupStreamItem) => {
        const shown: LanGroupStreamItem =
          item.type === "snapshot"
            ? {
                ...item,
                snapshot: {
                  ...item.snapshot,
                  tasks: shape(
                    atReview ? item.snapshot.tasks.map(readyForReview) : item.snapshot.tasks,
                  ),
                },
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
    push,
    sent,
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

  it("adds a task from the board, and one that comes after it", async () => {
    using group = fakeGroup("zhangsan", false);
    await page.viewport(1240, 860);
    await using screen = await render(<Board initial={null} />);

    await page.getByRole("button", { name: "New task" }).click();
    await page.getByRole("textbox", { name: "Title" }).fill("发布 Excel 导出");
    await page.getByRole("textbox", { name: "Done when" }).fill("打好标签\n\n通知财务");
    await page.getByRole("button", { name: "Add task" }).click();
    expect(group.sent[0]).toEqual({
      type: "task.create",
      title: "发布 Excel 导出",
      details: "",
      acceptanceCriteria: ["打好标签", "通知财务"],
      assignee: { type: "group-ai" },
      waitsOn: [],
    });
    // The new task's detail opens.
    await expect.element(screen.getByRole("heading", { name: "发布 Excel 导出" })).toBeVisible();

    await page.getByRole("button", { name: "Hand on when done…" }).click();
    await expect
      .element(screen.getByText("The new task starts once “发布 Excel 导出” is done."))
      .toBeVisible();
    await page.getByRole("textbox", { name: "Title" }).fill("通知财务");
    await page.getByRole("button", { name: "Add task" }).click();
    expect(group.sent[1]).toMatchObject({
      type: "task.create",
      title: "通知财务",
      waitsOn: ["task-new-1"],
    });
    await expect.element(screen.getByRole("heading", { name: "通知财务" })).toBeVisible();
  });

  it("shows why an AI's round failed and lets its requester retry it", async () => {
    using group = fakeGroup("zhangsan", false, (tasks) =>
      tasks.map((task) =>
        task.id === TESTS && task.progress !== null
          ? {
              ...task,
              column: "todo",
              progress: { ...task.progress, stage: "failed", summary: "测试编译不过。" },
            }
          : task,
      ),
    );
    await page.viewport(1240, 860);
    await using screen = await render(<Board initial={TESTS} />);

    // What the AI said when it stopped is its round's summary.
    await expect.element(screen.getByText("测试编译不过。")).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "The AI could not finish this round. It waits for a retry or to be removed.",
        ),
      )
      .toBeVisible();
    // The review still waits on it, so it cannot be removed.
    await expect
      .element(page.getByRole("button", { name: "Remove", exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    expect(group.sent).toEqual([{ type: "task.retry", taskId: TESTS, expectedRound: 0 }]);
  });

  it("hands my own task to the AI I pick", async () => {
    using group = fakeGroup("lisi", false, (tasks) => [
      ...tasks,
      {
        ...tasks.find((task) => task.id === REVIEW)!,
        id: "task-sign-off" as LanGroupTaskId,
        title: "确认金额格式",
        kind: "work",
        reviews: [],
        waitsOn: [],
      },
    ]);
    await page.viewport(1240, 860);
    await using screen = await render(<Board initial={"task-sign-off" as LanGroupTaskId} />);

    await page.getByRole("button", { name: "Hand to an AI…" }).click();
    // My own AI comes first, with its model settings.
    await expect
      .element(
        screen.getByText("Your AI's settings for this group pick the model and reasoning effort."),
      )
      .toBeVisible();
    await page.getByRole("combobox", { name: "Which AI does the task" }).click();
    await page.getByRole("option", { name: "Group AI" }).click();
    await expect
      .element(
        screen.getByText(
          "The group AI's settings pick the model. The group owner may have to accept the task first.",
        ),
      )
      .toBeVisible();
    await page.getByRole("button", { name: "Hand over", exact: true }).click();
    expect(group.sent).toEqual([
      { type: "task.handToAi", taskId: "task-sign-off", ai: { type: "group-ai" }, aiModel: null },
    ]);
  });

  it("takes back a task I handed to an AI that has not taken it", async () => {
    using group = fakeGroup("lisi", false, (tasks) => [
      ...tasks,
      {
        ...tasks.find((task) => task.id === REVIEW)!,
        id: "task-sign-off" as LanGroupTaskId,
        title: "确认金额格式",
        kind: "work",
        assignee: { type: "group-ai" },
        handedOnBy: "member-lisi" as LanGroupMemberId,
        reviews: [],
        waitsOn: [],
        progress: null,
      },
    ]);
    await page.viewport(1240, 860);
    await using _screen = await render(<Board initial={"task-sign-off" as LanGroupTaskId} />);

    await page.getByRole("button", { name: "Take back", exact: true }).click();
    expect(group.sent).toEqual([
      {
        type: "task.update",
        taskId: "task-sign-off",
        assignee: { type: "member", memberId: "member-lisi" },
      },
    ]);
  });

  it("lets the task's requester edit and delete it before it starts, and nobody else", async () => {
    using group = fakeGroup("zhangsan", false);
    await page.viewport(1240, 860);
    await using screen = await render(<Board initial={REVIEW} />);

    await page.getByRole("button", { name: "Edit…" }).click();
    const title = page.getByRole("textbox", { name: "Title" });
    await expect.element(title).toHaveValue("验收 Excel 导出");
    await title.fill("验收 Excel 和 CSV 导出");
    await page.getByRole("button", { name: "Save" }).click();
    expect(group.sent[0]).toEqual({
      type: "task.update",
      taskId: REVIEW,
      title: "验收 Excel 和 CSV 导出",
      details: "核对文件、字段和金额格式。",
      acceptanceCriteria: [
        "下载的 .xlsx 文件能用 Excel 打开",
        "表头依次为订单号、金额、下单时间",
        "金额保留两位小数，空数据只导出表头",
      ],
    });

    await page.getByRole("button", { name: "Delete…" }).click();
    await expect
      .element(screen.getByText(/^It leaves the group board and never counts as done/))
      .toBeVisible();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    expect(group.sent[1]).toEqual({ type: "task.delete", taskId: REVIEW });
    await expect.element(screen.getByText("Deleted. The task is off the board.")).toBeVisible();
  });

  it("offers no editing once the AI is at work, nor to someone else's task", async () => {
    {
      using _group = fakeGroup("zhangsan", false);
      await page.viewport(1240, 860);
      await using screen = await render(<Board initial={TESTS} />);
      await expect.element(screen.getByText("Checks running")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Edit…" })).not.toBeInTheDocument();
    }
    // 李四 neither asked for the review nor owns the group.
    using _group = fakeGroup("lisi", false);
    await using screen = await render(<Board initial={REVIEW} />);
    await expect.element(screen.getByText("Task details")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Edit…" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Delete…" })).not.toBeInTheDocument();
  });

  it("names what waits on a failed task before deleting it, and keeps who it is for", async () => {
    using group = fakeGroup("zhangsan", false, (tasks) =>
      tasks.map((task) =>
        task.id === TESTS && task.progress !== null
          ? { ...task, column: "todo", progress: { ...task.progress, stage: "failed" } }
          : task,
      ),
    );
    await page.viewport(1240, 860);
    await using screen = await render(<Board initial={TESTS} />);

    await page.getByRole("button", { name: "Delete…" }).click();
    await expect
      .element(
        screen.getByText("It cannot be deleted while other tasks wait on it: “验收 Excel 导出”."),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Delete", exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Edit…" }).click();
    await expect
      .element(page.getByRole("combobox", { name: "Who the task is for" }))
      .toBeDisabled();
    await expect
      .element(screen.getByText("Who it is for can only change before it starts."))
      .toBeVisible();
    expect(group.sent).toEqual([]);
  });
});
