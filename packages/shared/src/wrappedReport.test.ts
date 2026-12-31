import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { expect, it } from "vite-plus/test";

import { buildWrappedReport } from "./wrappedReport.ts";

it("compares spend with prompts by who made the model, also for unlisted models", () => {
  const since = Date.parse("2026-12-01T12:00:00.000Z");
  // OpenCode ran all 50: 15 on a listed Claude model, 15 on an unlisted one, 20 on GPT.
  const prompt = (index: number): WrappedHistory["prompts"][number] => {
    const at = { t: 0, at: since + index * 60_000, f: "opencode" } as const;
    if (index < 15) return { ...at, m: 0 };
    return index < 30 ? { ...at, mf: "claude" } : { ...at, m: 1 };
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
  expect(report.spend?.totalUsd).toBe(100);
  expect(report.spend?.contrast).toBeUndefined();
});
