import type { LanGroupSnapshot } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { setLanGroupClientForTesting, useLanGroupView } from "../client/hooks";
import {
  GROUP,
  groupSnapshot,
  jobRequest,
  LISI,
  testLanGroupClient,
  XIAOWANG,
  ZHANGSAN,
} from "./jobRequests.testkit";
import { LanGroupMessageCardView } from "./LanGroupMessageCardView";

const CARD = { type: "job-request", jobId: jobRequest().jobId, requestId: "r-cmd" } as const;

/** The request's chat card, as the group page renders it. */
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

it("lets a decider approve what the AI wants to do, and shows who did it", async () => {
  using test = withClient(groupSnapshot());
  await using screen = await render(<Card />);

  await expect.element(screen.getByText("李四's AI asks to go ahead")).toBeVisible();
  await expect.element(screen.getByText("pnpm test --filter export")).toBeVisible();
  await expect.element(screen.getByText("Run the export tests before pushing")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(test.commands).toEqual([
    {
      type: "job-request.answer",
      jobId: CARD.jobId,
      requestId: "r-cmd",
      decision: "approve",
      reason: null,
      answers: {},
    },
  ]);
  await expect.element(screen.getByText("Sent. The AI takes it in its thread.")).toBeVisible();

  test.upsert(jobRequest({ status: "approved", resolvedBy: ZHANGSAN }));
  await expect.element(screen.getByText(/^张三 approved it/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
});

it("sends a decline with its reason", async () => {
  using test = withClient(groupSnapshot());
  await using screen = await render(<Card />);

  await userEvent.click(screen.getByRole("button", { name: "Decline…" }));
  await userEvent.fill(screen.getByRole("textbox"), "先别跑全量测试");
  await userEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
  expect(test.commands.at(-1)).toMatchObject({ decision: "decline", reason: "先别跑全量测试" });
});

it("only names who may settle it for everyone else", async () => {
  using _test = withClient(groupSnapshot({ me: XIAOWANG }));
  await using screen = await render(<Card />);

  await expect.element(screen.getByText("Waiting for 李四 or 张三")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
});

it("takes answers to the AI's questions", async () => {
  using test = withClient(
    groupSnapshot({
      jobRequests: [
        jobRequest({
          kind: "question",
          title: "",
          detail: "",
          questions: [
            {
              id: "format",
              question: "Which file format?",
              options: ["xlsx", "csv"],
              multiSelect: false,
              allowCustom: false,
            },
            {
              id: "note",
              question: "Anything else?",
              options: [],
              multiSelect: false,
              allowCustom: true,
            },
          ],
        }),
      ],
    }),
  );
  await using screen = await render(<Card />);

  await expect.element(screen.getByText("李四's AI has a question")).toBeVisible();
  const send = screen.getByRole("button", { name: "Send answer" });
  await expect.element(send).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "xlsx" }));
  await userEvent.fill(
    screen.getByRole("textbox", { name: "Your answer to: Anything else?" }),
    "加表头",
  );
  await userEvent.click(send);
  expect(test.commands.at(-1)).toMatchObject({
    decision: "answer",
    answers: { format: ["xlsx"], note: ["加表头"] },
  });

  test.upsert(
    jobRequest({
      ...groupSnapshot().jobRequests![0],
      kind: "question",
      questions: [],
      status: "closed",
    }),
  );
  await expect.element(screen.getByText(/^Settled in the AI's own thread/)).toBeVisible();
});

it("lets the AI's owner settle on their own machine, not through the group", async () => {
  using test = withClient(groupSnapshot({ me: LISI }));
  await using screen = await render(<Card />);

  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(test.answered).toEqual([
    { jobId: CARD.jobId, requestId: "r-cmd", decision: "approve", reason: null, answers: {} },
  ]);
  expect(test.commands).toEqual([]);
});
