import { describe, expect, it } from "@effect/vitest";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";

import { buildWrappedReport } from "./wrappedReport.ts";

const since = Date.parse("2026-12-01T12:00:00Z");

function history(promptModel: number | undefined): WrappedHistory {
  return {
    threads: ["thread"],
    models: [
      { name: "GPT", family: "codex" },
      { name: "Opus", family: "claude" },
    ],
    prompts: Array.from({ length: 20 }, (_, index) => ({
      t: 0,
      at: since + index * 3_000,
      f: "opencode",
      ...(promptModel === undefined ? {} : { m: promptModel }),
    })),
    settled: [],
    turns: [],
    tasks: [],
    spend: { since, items: [{ t: 0, m: 0, usd: 30 }] },
    providerFamilies: 1,
  };
}

describe("Wrapped spend comparison", () => {
  it("compares known model families even when a different provider ran them", () => {
    const report = buildWrappedReport([history(1)], "UTC");
    expect(report.spend?.contrast).toEqual({
      promptFamily: "claude",
      spendFamily: "codex",
      spendShare: 1,
    });
  });

  it("does not compare a provider family with a model family when the model is missing", () => {
    const report = buildWrappedReport([history(undefined)], "UTC");
    expect(report.spend?.contrast).toBeUndefined();
  });
});
