import type { ThreadCost } from "@t3tools/client-runtime/state/usage";
import type { ModelTotals, MergedUsage } from "@t3tools/shared/usageMerge";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadDetailsCost } from "./ThreadDetailsCost";

const state = vi.hoisted(() => ({ cost: null as unknown }));

vi.mock(import("~/state/usage"), () => ({
  useThreadCost: () => state.cost as ThreadCost | null,
}));

const categoryCost = { input: 1, cacheRead: 0.5, cacheWrite: 0, output: 0.25, unsplit: 0 };
const model = (name: string, costUsd: number, unpricedRecords = 0) =>
  ({
    model: name,
    provider: "openai",
    costUsd,
    categoryCost,
    records: 1,
    unpricedRecords,
  }) as unknown as ModelTotals;
const usage = {
  costUsd: 1.75,
  totalTokens: 2500,
  records: 2,
  costQuality: { unpricedShare: 0 },
  categoryCost,
  models: [model("model-cheap", 0.25), model("model-expensive", 1.5)],
} as unknown as MergedUsage;
const complete: ThreadCost = {
  status: "complete",
  usage,
  scope: { threads: 2, remoteTasks: 0, inferredTasks: 0, activeThreadIds: [], unreadThreads: 0 },
  gaps: [],
  unpricedShare: 0,
};
const partial: ThreadCost = {
  status: "partial",
  usage: {
    ...usage,
    models: [...usage.models, model("model-unpriced", 0, 1)],
  },
  scope: { threads: 2, remoteTasks: 1, inferredTasks: 0, activeThreadIds: [], unreadThreads: 2 },
  gaps: ["remoteTasks", "unreadThreads", "unreadSources", "unpriced"],
  unpricedShare: 0.2,
};
const unavailable: ThreadCost = { status: "unavailable", reason: "unreadable" };
const visibility = [
  { name: "none", showTotal: false, showPerModel: false },
  { name: "total only", showTotal: true, showPerModel: false },
  { name: "per-model only", showTotal: false, showPerModel: true },
  { name: "both", showTotal: true, showPerModel: true },
] as const;
const states = [
  { name: "Complete", cost: complete },
  { name: "Partial", cost: partial },
  { name: "Unavailable", cost: unavailable },
] as const;

async function expectGapReasonsOnSeparateLines() {
  const remote = page.getByText("Tasks run in linked environments are not included");
  const unread = page.getByText("2 threads' usage can't be read");
  await expect.element(remote).toBeVisible();
  await expect.element(unread).toBeVisible();
  await expect
    .element(page.getByText("Some usage couldn't be read or assigned to this thread"))
    .toBeVisible();
  const remoteBounds = remote.element().getBoundingClientRect();
  const unreadBounds = unread.element().getBoundingClientRect();
  expect(remoteBounds.bottom).toBeLessThan(unreadBounds.top);
}

it.each(states)("shows the $name state for each cost visibility combination", async ({ cost }) => {
  for (const option of visibility) {
    state.cost = cost;
    await using screen = await render(
      <ThreadDetailsCost
        environmentId={"environment" as never}
        threadId={"thread" as never}
        showTotal={option.showTotal}
        showPerModel={option.showPerModel}
      />,
    );
    const enabled = option.showTotal || option.showPerModel;
    const section = screen.container.querySelector('section[aria-label="Cost"]');
    if (!enabled) {
      expect(section).toBeNull();
      continue;
    }
    expect(section).not.toBeNull();

    if (cost.status === "unavailable") {
      expect(section?.textContent).toContain("Unavailable");
      expect(section?.textContent?.match(/Unavailable/g)).toHaveLength(1);
      const row = screen.getByLabelText("Cost: Unavailable");
      await userEvent.hover(row);
      await expect.element(page.getByText("Usage for this thread can't be read")).toBeVisible();
      continue;
    }

    if (option.showTotal) {
      const label = option.showPerModel ? "Total" : "Total cost";
      expect(section?.textContent).toContain(label);
      expect(section?.textContent).toContain("$1.75");
      if (cost.status === "partial") expect(section?.textContent).toContain("Partial");
      const totalRow = screen.getByLabelText(
        cost.status === "partial" ? `${label}: $1.75 · Partial` : `${label}: $1.75`,
      );
      await userEvent.hover(totalRow);
      await expect.element(page.getByText("Includes 2 threads")).toBeVisible();
      if (!option.showPerModel) {
        await expect.element(page.getByText("Cost: $1.75 · API estimate")).toBeVisible();
        await expect.element(page.getByText("Input")).toBeVisible();
      }
      if (cost.status === "partial") {
        await expectGapReasonsOnSeparateLines();
      }
    }
    if (option.showPerModel) {
      expect(section?.textContent).toContain("model-expensive");
      expect(section?.textContent).toContain("model-cheap");
      expect(section?.textContent?.indexOf("model-expensive")).toBeLessThan(
        section?.textContent?.indexOf("model-cheap") ?? 0,
      );
      expect(section?.textContent).toContain("Input $1.00");
      if (cost.status === "partial") {
        expect(section?.textContent).toContain("model-unpriced");
        expect(section?.textContent).toContain("Unpriced");
        expect(section?.textContent).toContain("Partial");
      }
    }
    if (option.showTotal && option.showPerModel) {
      expect(section?.textContent?.indexOf("Total")).toBeGreaterThan(
        section?.textContent?.indexOf("model-cheap") ?? 0,
      );
    }
    if (cost.status === "partial" && option.showPerModel && !option.showTotal) {
      const partialLabel = screen.getByText("Partial", { exact: true });
      await userEvent.hover(partialLabel);
      await expectGapReasonsOnSeparateLines();
      await expect.element(page.getByText("Excludes 20.0% unpriced records")).toBeVisible();
    }
  }
});
