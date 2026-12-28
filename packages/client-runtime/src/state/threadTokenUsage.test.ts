import { expect, it } from "vite-plus/test";

import { createFinishCounter, presentThreadTokenUsage } from "./threadTokenUsage.ts";

const tokens = (model: string | null, inputTokens: number, outputTokens: number) => ({
  model,
  inputTokens,
  cachedInputTokens: 0,
  outputTokens,
});

it("merges ids that name one model, orders by size and keeps unattributed work", () => {
  const usage = presentThreadTokenUsage(
    {
      models: [
        tokens("claude-haiku-4-5", 100, 0),
        tokens(null, 500, 0),
        tokens("claude-haiku-4-5-20251001", 290, 10),
      ],
    },
    [],
  );
  expect(usage?.totalTokens).toBe(900);
  expect(usage?.rows.map(({ label, totalTokens }) => [label, totalTokens])).toEqual([
    [null, 500],
    ["Claude Haiku 4.5", 400],
  ]);
});

it("keeps different models that share a name apart", () => {
  const models = [
    { slug: "a/large", name: "Large" },
    { slug: "b/large", name: "Large" },
  ];
  const usage = presentThreadTokenUsage(
    { models: [tokens("a/large", 2, 0), tokens("b/large", 1, 0)] },
    [{ models }] as unknown as Parameters<typeof presentThreadTokenUsage>[1],
  );
  expect(usage?.rows.map(({ label }) => label)).toEqual(["a/large", "b/large"]);
});

it("counts a finish for runs, subagents and runless activity, and nothing else", () => {
  type Shell = NonNullable<Parameters<ReturnType<typeof createFinishCounter>>[0]>;
  const shell = (completedAt: string | null, active: boolean, runningSubagentCount = 0) =>
    ({
      latestRun: { completedAt },
      runtime: active ? { status: "running" } : null,
      runningSubagentCount,
    }) as Shell;
  const count = createFinishCounter();
  expect(
    [
      shell("1", false),
      shell(null, true),
      shell(null, true, 2),
      shell(null, true, 1),
      shell("2", false, 1),
      shell("2", false, 1),
      shell("2", false, 0),
    ].map(count),
  ).toEqual([0, 0, 0, 1, 2, 2, 3]);
});
