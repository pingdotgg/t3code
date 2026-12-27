import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { expect, it } from "@effect/vitest";

import { wrappedMachines } from "./wrappedMachines.ts";
import { buildWrappedReport } from "./wrappedReport.ts";

const SINCE = Date.parse("2026-12-01T00:00:00.000Z");

const history = (models: WrappedHistory["models"]): WrappedHistory => ({
  threads: ["moved"],
  models,
  // Enough prompts for a story, a minute apart.
  prompts: Array.from({ length: 20 }, (_, index) => ({
    t: 0,
    at: SINCE + index * 60_000,
    f: "opencode" as const,
  })),
  settled: [],
  turns: [],
  tasks: [],
  spend: {
    since: SINCE,
    items: [{ t: 0, ...(models.length > 0 ? { m: 0 } : {}), d: "opencode", usd: 30 }],
    byDay: [],
  },
});

it("counts a moved thread once when only one machine names its model", () => {
  const named = history([{ name: "DeepSeek V4 Pro", family: "opencode" }]);
  const unnamed = history([]);

  expect(buildWrappedReport([unnamed, named], "UTC").spend).toMatchObject({
    totalUsd: 30,
    models: [{ model: { name: "DeepSeek V4 Pro" }, usd: 30 }],
    restUsd: 0,
  });
  expect(
    wrappedMachines(
      [named, unnamed].map((machine, index) => ({
        environmentId: EnvironmentId.make(`machine-${index}`),
        label: `Machine ${index}`,
        kind: "linux" as const,
        history: machine,
        usage: null,
        hasUnreadAgents: false,
      })),
    )?.t3Usd,
  ).toBe(30);
});
