import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { expect, it } from "@effect/vitest";

import { wrappedMachines } from "./wrappedMachines.ts";
import { buildWrappedReport } from "./wrappedReport.ts";

const SINCE = Date.parse("2026-12-01T00:00:00.000Z");

const LUNA = { name: "GPT-6 Luna", family: "codex" } as const;
const DEEPSEEK = { name: "DeepSeek V4 Pro", family: "opencode" } as const;

/** One machine's copy of a thread moved between machines, with what it knows of its cost. */
const copy = (
  models: WrappedHistory["models"],
  items: ReadonlyArray<{ readonly m?: number; readonly usd: number }>,
): WrappedHistory => ({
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
    items: items.map((item) => ({ t: 0, d: "opencode", ...item })),
    byDay: [],
  },
});

const t3Usd = (histories: ReadonlyArray<WrappedHistory>) =>
  wrappedMachines(
    histories.map((history, index) => ({
      environmentId: EnvironmentId.make(`machine-${index}`),
      label: `Machine ${index}`,
      kind: "linux" as const,
      history,
      usage: null,
      hasUnreadAgents: false,
    })),
  )?.t3Usd;

it("counts a moved thread once when only one machine names its model", () => {
  const histories = [copy([], [{ usd: 30 }]), copy([DEEPSEEK], [{ m: 0, usd: 30 }])];

  expect(buildWrappedReport(histories, "UTC").spend).toMatchObject({
    totalUsd: 30,
    models: [{ model: DEEPSEEK, usd: 30 }],
    restUsd: 0,
  });
  expect(t3Usd(histories)).toBe(30);
});

it("counts what each machine alone could price in a moved thread", () => {
  const histories = [
    copy([LUNA], [{ m: 0, usd: 30 }]),
    copy([DEEPSEEK], [{ m: 0, usd: 25 }, { usd: 32 }]),
  ];

  // The second machine's unnamed $32 holds the first one's $30 for Luna.
  expect(buildWrappedReport(histories, "UTC").spend).toMatchObject({ totalUsd: 57, restUsd: 2 });
  expect(t3Usd(histories)).toBe(57);
});
