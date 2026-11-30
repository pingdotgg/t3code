import {
  AuthDiagnosticsReadScope,
  USAGE_CONTRACT_VERSION,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useUsage } from "../../state/usage";
import { UsageModelDialog } from "./UsageModelDialog";

const monthSummary = {
  contractVersion: USAGE_CONTRACT_VERSION,
  buckets: [
    {
      day: "2026-11-10",
      provider: "claude",
      model: "claude-fable-5",
      totals: {
        uncachedInputTokens: 1160,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: 10,
      records: 1,
      unpricedRecords: 0,
    },
  ],
  sources: [
    {
      fingerprint: { hostId: "h", provider: "claude", resolvedHomePath: "/h", volumeId: "v" },
      status: "ok",
      distinctSessions: 1,
    },
  ],
} as unknown as UsageSummary;
const month = {
  sinceDay: "2026-11-01",
  untilDay: "2026-11-30",
  timeZone: "UTC",
} as UsageSummaryInput;
const week = { ...month, sinceDay: "2026-11-24" } as UsageSummaryInput;
// The 7-day reply never arrives, so the page keeps showing the 30-day window.
const summaryAtoms = {
  "2026-11-01": Atom.make(AsyncResult.success(monthSummary)),
  "2026-11-24": Atom.make(AsyncResult.initial<UsageSummary>(true)),
};

vi.mock("../../state/presentation", async () => ({
  environmentPresentations: {
    presentationsAtom: (await import("effect/reactivity")).Atom.make(
      new Map([
        ["local", { connection: { phase: "connected" }, entry: { target: { label: "Local" } } }],
      ]),
    ),
  },
}));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  environmentSession: {
    sessionStateAtom: () =>
      Atom.make(AsyncResult.success({ authenticated: true, scopes: [AuthDiagnosticsReadScope] })),
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    usageSummary: ({ input }: { readonly input: UsageSummaryInput }) =>
      summaryAtoms[input.sinceDay as keyof typeof summaryAtoms],
    usageModelFilterAtom: () => Atom.make(undefined),
    configValueAtom: () => Atom.make(null),
  },
}));

function RetainedModelDialog({ window }: { readonly window: UsageSummaryInput }) {
  const { shown, selectedEnvironments } = useUsage(window);
  const model = shown?.merged.models[0];
  if (model === undefined) return null;
  return (
    <UsageModelDialog
      model={model}
      environments={shown?.environments ?? selectedEnvironments}
      metric="cost"
      chartWindow={{
        days: ["2026-11-10"],
        hours: [],
        resolution: "day",
        timeZone: "UTC",
        referenceTime: undefined,
        hour12: false,
      }}
      onSetPrice={() => {}}
      onClose={() => {}}
    />
  );
}

describe("UsageModelDialog", () => {
  it("exposes each stat as its own label and value to screen readers", async () => {
    await using _screen = await render(
      <UsageModelDialog
        model={{
          model: "claude-sonnet-4-5",
          provider: "claude",
          costUsd: 2,
          totalTokens: 1_000_000,
          tokens: {
            uncachedInputTokens: 100_000,
            cachedInputTokens: 900_000,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          records: 1,
          unpricedRecords: 0,
          unpricedTokens: 0,
          costShare: 1,
          tokenShare: 1,
        }}
        environments={[]}
        metric="cost"
        chartWindow={{
          days: [],
          hours: [],
          resolution: "day",
          timeZone: "UTC",
          referenceTime: undefined,
          hour12: false,
        }}
        onSetPrice={() => {}}
        onClose={() => {}}
      />,
    );

    const dialog = page.getByRole("dialog");
    for (const [label, value] of [
      ["Cost", "$2.00"],
      ["Tokens", "1M"],
      ["Per 1M tokens", "$2.00"],
      ["Cache hit", "90.0%"],
    ] as const) {
      await expect
        .element(dialog.getByRole("term").getByText(label, { exact: true }))
        .toBeVisible();
      await expect
        .element(dialog.getByRole("definition").getByText(value, { exact: true }).first())
        .toBeVisible();
    }
  });

  it("keeps the trend and cost breakdown on the retained window while the next one loads", async () => {
    await using screen = await render(<RetainedModelDialog window={month} />, { router: false });
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("cell", { name: "$10.00" })).toBeVisible();
    await screen.rerender(<RetainedModelDialog window={week} />);
    await expect.element(dialog.getByRole("cell", { name: "$10.00" })).toBeVisible();
  });
});
