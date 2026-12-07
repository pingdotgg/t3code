import type {
  LanGroupSnapshot,
  LanGroupTaskChangeId,
  LanGroupTaskChangeProposal,
} from "@t3tools/contracts";
import { lanGroupJobId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { setLanGroupClientForTesting, useLanGroupView } from "../client/hooks";
import {
  GROUP,
  groupSnapshot,
  groupTask,
  LISI,
  testLanGroupClient,
  XIAOWANG,
  ZHANGSAN,
} from "./jobRequests.testkit";
import { LanGroupMessageCardView } from "./LanGroupMessageCardView";

const PROPOSAL = "proposal-tests" as LanGroupTaskChangeId;
const CARD = { type: "task-change", proposalId: PROPOSAL } as const;
const AT = "2026-12-04T01:00:00.000Z";

const proposal = (
  fields: Partial<LanGroupTaskChangeProposal> = {},
): LanGroupTaskChangeProposal => ({
  id: PROPOSAL,
  jobId: lanGroupJobId("task-code" as never, 0),
  proposedBy: { type: "member-ai", memberId: LISI },
  taskId: groupTask().id,
  change: {
    kind: "update",
    fields: { title: "补导出和导入测试", assignee: { type: "group-ai" } },
  },
  before: {
    title: "补导出测试",
    details: "",
    acceptanceCriteria: [],
    assignee: { type: "member-ai", memberId: LISI },
  },
  reason: "导入也要测",
  deciders: [ZHANGSAN],
  status: "pending",
  resolvedBy: null,
  declineReason: null,
  staleReason: null,
  createdAt: AT,
  updatedAt: AT,
  ...fields,
});

/** The proposal's chat card, as the group page renders it. */
function Card() {
  const view = useLanGroupView(GROUP);
  return (
    <LanGroupMessageCardView groupId={GROUP} card={CARD} view={view} onOpenTask={() => undefined} />
  );
}

const withClient = (snapshot: LanGroupSnapshot) => {
  const test = testLanGroupClient(snapshot);
  setLanGroupClientForTesting(test.client);
  return { ...test, [Symbol.dispose]: () => setLanGroupClientForTesting(null) };
};

it("shows what would change, before and after, and lets a decider agree", async () => {
  using test = withClient(
    groupSnapshot({ tasks: [groupTask({ column: "todo" })], taskChanges: [proposal()] }),
  );
  await using screen = await render(<Card />);

  await expect.element(screen.getByText("李四's AI proposes changing a task")).toBeVisible();
  await expect.element(screen.getByText("For the task “补导出测试”")).toBeVisible();
  await expect.element(screen.getByText("补导出和导入测试")).toBeVisible();
  await expect.element(screen.getByText("Group AI")).toBeVisible();
  await expect.element(screen.getByText("Why: 导入也要测")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(test.commands).toEqual([
    { type: "task-change.answer", proposalId: PROPOSAL, decision: "approve", reason: null },
  ]);

  test.emit({
    type: "task-change.upserted",
    proposal: proposal({ status: "approved", resolvedBy: ZHANGSAN }),
  });
  await expect.element(screen.getByText(/^张三 agreed/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
});

it("takes a decline with its reason, and shows others only who decides", async () => {
  using test = withClient(
    groupSnapshot({
      taskChanges: [proposal({ change: { kind: "delete" }, deciders: [ZHANGSAN, LISI] })],
    }),
  );
  await using screen = await render(<Card />);

  await expect.element(screen.getByText("李四's AI proposes deleting a task")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Decline…" }));
  await userEvent.fill(screen.getByRole("textbox"), "还要用");
  await userEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
  expect(test.commands.at(-1)).toEqual({
    type: "task-change.answer",
    proposalId: PROPOSAL,
    decision: "decline",
    reason: "还要用",
  });
});

it("shows people who do not decide whom it waits for", async () => {
  using _test = withClient(groupSnapshot({ me: XIAOWANG, taskChanges: [proposal()] }));
  await using screen = await render(<Card />);

  await expect.element(screen.getByText("Waiting for 张三")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
});

it("says when an agreed change could no longer be made", async () => {
  using _test = withClient(
    groupSnapshot({
      taskChanges: [
        proposal({
          status: "stale",
          resolvedBy: ZHANGSAN,
          staleReason: "The task has started or is done.",
        }),
      ],
    }),
  );
  await using screen = await render(<Card />);

  await expect.element(screen.getByText("Not made")).toBeVisible();
  await expect
    .element(screen.getByText("It could not be made: The task has started or is done."))
    .toBeVisible();
});
