import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { expect, it } from "vite-plus/test";

import { buildWrappedReport } from "./wrappedReport.ts";

it("counts prompts by provider and compares them with spend by who made the model", () => {
  const since = Date.parse("2026-12-01T12:00:00.000Z");
  // OpenCode ran all 50 over three days: 15 on a listed Claude model, 15 on an unlisted one, 20
  // on GPT.
  const prompt = (index: number): WrappedHistory["prompts"][number] => {
    const at = {
      t: 0,
      at: since + (index % 3) * 86_400_000 + index * 60_000,
      p: "opencode",
    } as const;
    if (index < 15) return { ...at, f: "claude", m: 0 };
    return index < 30 ? { ...at, f: "claude" } : { ...at, f: "codex", m: 1 };
  };
  const report = buildWrappedReport(
    [
      {
        threads: ["thread"],
        models: [
          { name: "Opus 5.5", family: "claude" },
          { name: "GPT-5.5", family: "codex" },
        ],
        prompts: Array.from({ length: 50 }, (_, index) => prompt(index)),
        settled: [],
        turns: [],
        tasks: [],
        spend: {
          since,
          items: [
            { t: 0, m: 0, d: "opencode", usd: 80 },
            { t: 0, m: 1, d: "opencode", usd: 20 },
          ],
        },
        providerFamilies: 1,
      },
    ],
    "UTC",
  );
  expect(report.families?.map(({ shares }) => shares)).toEqual([
    { opencode: 1 },
    { opencode: 1 },
    { opencode: 1 },
  ]);
  expect(report.spend?.totalUsd).toBe(100);
  expect(report.spend?.contrast).toBeUndefined();
});
