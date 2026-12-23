import { describe, expect, it } from "vite-plus/test";

import { createMcpAppToolApprovals, type McpAppToolAnswer } from "./approvals.ts";

const card = { environmentId: "env", conversationThreadId: "thread", itemId: "item" };
const save = { readOnly: false, canApproveRepeats: true, title: "Save" };

/** Records each question and lets the test answer it. */
function asker() {
  const open: Array<{ canRemember: boolean; answer: (value: McpAppToolAnswer) => void }> = [];
  return {
    open,
    ask: (canRemember: boolean) =>
      new Promise<McpAppToolAnswer>((answer) => {
        open.push({ canRemember, answer });
      }),
  };
}

describe("MCP app tool approvals", () => {
  it("asks once for a tool on a card after an 'always' answer, including calls queued behind it", async () => {
    const approvals = createMcpAppToolApprovals();
    const { open, ask } = asker();
    const call = () => approvals.approve({ card, name: "save", info: save, ask });

    const first = call();
    const queued = call();
    expect(open.map((question) => question.canRemember)).toEqual([true]);
    open[0]!.answer("always");
    expect(await Promise.all([first, queued, call()])).toEqual([true, true, true]);
    expect(open).toHaveLength(1);
  });

  it("asks each queued call in turn after 'once' or 'deny'", async () => {
    const approvals = createMcpAppToolApprovals();
    const answers: Array<McpAppToolAnswer> = ["once", "deny"];
    const ask = () => Promise.resolve(answers.shift()!);
    const call = () => approvals.approve({ card, name: "save", info: save, ask });

    expect(await Promise.all([call(), call()])).toEqual([true, false]);
    expect(answers).toEqual([]);
  });

  it("keeps an answer to its card, conversation, tool and title", async () => {
    const approvals = createMcpAppToolApprovals();
    const always = () => Promise.resolve<McpAppToolAnswer>("always");
    await approvals.approve({ card, name: "save", info: save, ask: always });

    const others = [
      { card: { ...card, itemId: "other" }, name: "save", info: save },
      { card: { ...card, conversationThreadId: "fork" }, name: "save", info: save },
      { card, name: "publish", info: save },
      { card, name: "save", info: { ...save, title: "Delete everything" } },
    ];
    for (const other of others) {
      const { open, ask } = asker();
      void approvals.approve({ ...other, ask });
      expect(open).toHaveLength(1);
    }
  });

  it("never remembers a tool the server does not offer repeats for", async () => {
    const approvals = createMcpAppToolApprovals();
    const asked: Array<boolean> = [];
    const ask = (canRemember: boolean) => {
      asked.push(canRemember);
      return Promise.resolve<McpAppToolAnswer>("always");
    };
    const info = { readOnly: false, title: "Save" };
    await approvals.approve({ card, name: "save", info, ask });
    await approvals.approve({ card, name: "save", info, ask });
    expect(asked).toEqual([false, false]);
  });
});
