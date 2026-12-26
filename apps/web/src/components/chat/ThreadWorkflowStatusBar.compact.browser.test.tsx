import { StrictMode } from "react";
import { IsoDateTime, RunId } from "@t3tools/contracts/baseSchemas";
import type { ThreadWorkflowState } from "@t3tools/contracts/workflow";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";
import { render } from "../../../test/render";
import { Button } from "../ui/button";
import { TooltipProvider } from "../ui/tooltip";
import { ThreadWorkflowStatusBar } from "./ThreadDetailsWorkflow";

const NOW = IsoDateTime.make("2026-12-19T20:15:00.000Z");

function mountStylesheet() {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return {
    [Symbol.dispose]: () => {
      style.remove();
      vi.restoreAllMocks();
      document.documentElement.classList.remove("dark");
    },
  };
}

function makeWorstCaseWorkflow(overrides?: Partial<ThreadWorkflowState>): ThreadWorkflowState {
  return {
    stage: "BUILD",
    interruptedStage: null,
    auto: true,
    repairRound: 3,
    ownerRunId: RunId.make("run-main-worst"),
    planOnly: false,
    outcome: "Ship single-row workflow bar cleanly",
    scope: "apps/server + apps/web",
    acceptanceChecks: [
      {
        id: "W1",
        description: "Single-row collapsed bar with zero overflow at 390px and 920px",
        owner: "Helium",
        required: true,
        status: "passed",
        evidence: "Verified height <= 36px",
        verifiedAt: NOW,
        verifiedByRunId: RunId.make("run-main-worst"),
        verifiedRound: 3,
      },
      {
        id: "W2",
        description: "Range endpoint serves all 6 allowlisted tracks",
        owner: "Audio",
        required: true,
        status: "pending",
        evidence: null,
        verifiedAt: null,
        verifiedByRunId: null,
        verifiedRound: null,
      },
    ],
    workers: [
      {
        workerId: "w-helium",
        name: "Helium",
        origin: "app_owned",
        scope: "audit",
        role: "review",
        provider: "antigravity",
        selectedProvider: "antigravity",
        selectedModel: "gemini-helium",
        selectedEffort: "high",
        executedModel: "gemini-helium-high",
        executedEffort: "high",
        executionStatus: "completed",
        status: "completed",
        updatedAt: NOW,
        usage: { usageStatus: "complete", inputTokens: 12000, outputTokens: 1800 },
        delegationContext: { toolBytes: 24000, handoffBytes: 3200 },
      },
      {
        workerId: "w-audio",
        name: "Audio",
        origin: "app_owned",
        scope: "server",
        role: "implementation",
        provider: "vault-9router",
        selectedProvider: "vault-9router",
        selectedModel: "deepseek-v4.1-flash-fast",
        selectedEffort: "max",
        executedModel: "deepseek-v4.1-flash-fast",
        executedEffort: "max",
        executionStatus: "running",
        status: "active",
        updatedAt: NOW,
        usage: { usageStatus: "partial", inputTokens: 9000, outputTokens: 1200 },
      },
    ],
    findings: [],
    observations: ["Using single-row hairline layout"],
    acceptedPlans: [],
    satisfiedStages: ["FRAME", "EXPLORE"],
    designDecision: "below_composer_right_dock",
    deliverable: "Compact single-row bar",
    blocker: null,
    createdAt: NOW,
    updatedAt: NOW,
    usageTurns: [
      {
        turnId: "t-parent",
        workerId: null,
        usageStatus: "complete",
        inputTokens: 4500,
        outputTokens: 600,
      },
    ],
    ...overrides,
  };
}

describe("ThreadWorkflowStatusBar compact single-row invariants (INV-WF1, INV-WF2)", () => {
  it.each([
    { width: 390, theme: "dark" },
    { width: 920, theme: "dark" },
    { width: 390, theme: "light" },
    { width: 920, theme: "light" },
  ] as const)(
    "fits one hairline row <= 36px with zero horizontal overflow at $width px ($theme)",
    async ({ width, theme }) => {
      using _style = mountStylesheet();
      document.documentElement.classList.toggle("dark", theme === "dark");
      await page.viewport(width, 640);

      await using screen = await render(
        <StrictMode>
          <TooltipProvider>
            <div className="bg-background p-2 text-foreground">
              <div className="overflow-hidden rounded-xl border border-border/70">
                <ThreadWorkflowStatusBar
                  workflowState={makeWorstCaseWorkflow()}
                  action={
                    <Button variant="ghost-muted" size="micro">
                      Hive
                    </Button>
                  }
                />
              </div>
            </div>
          </TooltipProvider>
        </StrictMode>,
      );

      const bar = document.querySelector<HTMLElement>("[data-thread-workflow-status-bar]")!;
      expect(bar).not.toBeNull();
      expect(bar.getBoundingClientRect().height).toBeLessThanOrEqual(36);
      expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
      expect(bar.querySelector("[data-workflow-stage-badge]")?.textContent).toContain("BUILD");
      expect(bar.querySelector("[data-workflow-auto-badge]")).toBeNull();
      expect(bar.querySelector("[data-workflow-display-round]")?.textContent).toContain("Round 4");
      expect(bar.querySelector("[data-workflow-worker-chip]")).toBeNull();

      await userEvent.click(page.getByRole("button", { name: "Expand workflow details" }));
      const details = document.querySelector<HTMLElement>(
        "[data-thread-workflow-status-bar-details]",
      )!;
      expect(details).not.toBeNull();
      expect(details.querySelector("[data-workflow-worker-chip]")).not.toBeNull();
      expect(details.querySelector("[data-workflow-token-split]")).not.toBeNull();
      expect(details.querySelector("[data-delegation-estimate]")).not.toBeNull();
      expect(details.querySelector("[data-workflow-worker-row]")).not.toBeNull();
      expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);

      await screen.unmount();
    },
  );

  it("INV-D2: marks BUILD step as skipped when planOnly is true", async () => {
    using _style = mountStylesheet();
    await page.viewport(920, 640);
    await using screen = await render(
      <TooltipProvider>
        <ThreadWorkflowStatusBar
          workflowState={makeWorstCaseWorkflow({ stage: "PROVE", planOnly: true })}
        />
      </TooltipProvider>,
    );
    const buildStep = document.querySelector('[data-workflow-step="BUILD"]');
    expect(buildStep?.getAttribute("data-workflow-step-visual")).toBe("skipped");
    await screen.unmount();
  });
});
