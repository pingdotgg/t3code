import {
  EnvironmentId,
  ThreadId,
  type LanGroupPersonalAiState,
  type LanGroupSnapshot,
  type LanGroupTask,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { setLanGroupClientForTesting } from "../client/hooks";
import {
  groupSnapshot,
  groupTask,
  LISI,
  testLanGroupClient,
  XIAOWANG,
  ZHANGSAN,
} from "./jobRequests.testkit";
import { LanGroupBoardPanelTabs } from "./LanGroupThreadTaskPanel";

const LOCAL = EnvironmentId.make("environment-local");
const THREAD = ThreadId.make("thread:lan-group-job:task-tests#0");

vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => LOCAL }));

const personalAi = (snapshot: LanGroupSnapshot): LanGroupPersonalAiState => ({
  settings: { enabled: true, projectId: null, autoAcceptFrom: [] },
  knownMembers: [],
  requests: [
    {
      job: {
        id: "task-tests#0" as never,
        groupId: snapshot.group.id,
        groupName: snapshot.group.name,
        taskId: "task-tests" as LanGroupTask["id"],
        round: 0,
        ai: { type: "member-ai", memberId: LISI },
        requestedBy: { memberId: ZHANGSAN, name: "张三" },
        task: { title: "补导出测试", details: "", acceptanceCriteria: [], requirement: null },
        returnReason: null,
        baseBranch: null,
        offeredAt: "2026-12-04T01:00:00.000Z",
      },
      status: "running",
      threadId: THREAD,
      decidedAt: null,
    },
  ],
});

const withClient = (snapshot: LanGroupSnapshot) => {
  const test = testLanGroupClient(snapshot, personalAi(snapshot));
  setLanGroupClientForTesting(test.client);
  return { ...test, [Symbol.dispose]: () => setLanGroupClientForTesting(null) };
};

const failed = groupTask({
  column: "todo",
  progress: {
    round: 0,
    stage: "failed",
    prUrl: "https://github.com/acme/app/pull/43",
    prTitle: "补导出测试",
    checks: "failing",
    branch: "lan/export-tests",
    summary: null,
    screenshots: [],
    updatedAt: "2026-12-04T01:00:00.000Z",
  },
});

it("shows the thread's group task live and lets its requester retry a failed round", async () => {
  using test = withClient(groupSnapshot({ tasks: [failed] }));
  await using screen = await render(
    <LanGroupBoardPanelTabs
      threadRef={{ environmentId: LOCAL, threadId: THREAD }}
      board={<p>the board</p>}
    />,
  );

  await expect.element(screen.getByRole("tab", { name: "Group task" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "补导出测试" })).toBeVisible();
  await expect.element(screen.getByText("Asked by 张三")).toBeVisible();
  await expect.element(screen.getByText("三组测试都通过")).toBeVisible();
  await expect.element(screen.getByText("#43 · 补导出测试")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));
  expect(test.commands).toEqual([{ type: "task.retry", taskId: "task-tests", expectedRound: 0 }]);

  await userEvent.click(screen.getByRole("tab", { name: "Board" }));
  await expect.element(screen.getByText("the board")).toBeVisible();
});

it("offers my review of the task in place, and nothing to someone who may not act", async () => {
  const review = groupTask({
    id: "task-review" as LanGroupTask["id"],
    title: "验收导出测试",
    kind: "review",
    assignee: { type: "member", memberId: XIAOWANG },
    column: "review",
    waitsOn: ["task-tests" as LanGroupTask["id"]],
    reviews: ["task-tests" as LanGroupTask["id"]],
  });
  const work = groupTask({ column: "review" });
  using test = withClient(groupSnapshot({ me: XIAOWANG, tasks: [work, review] }));
  await using screen = await render(
    <LanGroupBoardPanelTabs
      threadRef={{ environmentId: LOCAL, threadId: THREAD }}
      board={<p>the board</p>}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Send back with a reason…" }));
  await userEvent.fill(screen.getByRole("textbox"), "金额要保留两位小数");
  await userEvent.click(screen.getByRole("button", { name: "Send back", exact: true }));
  expect(test.commands).toEqual([
    { type: "review.return", taskId: "task-review", reason: "金额要保留两位小数" },
  ]);
  await expect
    .element(screen.getByRole("button", { name: "Retry", exact: true }))
    .not.toBeInTheDocument();
});

it("leaves the board alone in threads that do no group task", async () => {
  using _test = withClient(groupSnapshot());
  await using screen = await render(
    <LanGroupBoardPanelTabs
      threadRef={{ environmentId: LOCAL, threadId: ThreadId.make("thread-other") }}
      board={<p>the board</p>}
    />,
  );
  await expect.element(screen.getByText("the board")).toBeVisible();
  await expect.element(screen.getByRole("tab", { name: "Group task" })).not.toBeInTheDocument();
});
