import { StrictMode } from "react";
import { IsoDateTime, RunId } from "@t3tools/contracts/baseSchemas";
import { threadWorkflowSummary, type ThreadWorkflowState } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";
import { render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";
import { ThreadDetailsWorkflow, ThreadWorkflowStatusBar } from "./ThreadDetailsWorkflow";

const NOW = IsoDateTime.make("2026-12-09T20:15:00.000Z");

function mountStylesheet() {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return {
    [Symbol.dispose]: () => {
      style.remove();
    },
  };
}

function makeBuildWorkflowState(overrides?: Partial<ThreadWorkflowState>): ThreadWorkflowState {
  return {
    stage: "BUILD",
    interruptedStage: null,
    auto: true,
    repairRound: 1,
    ownerRunId: RunId.make("run-main-42"),
    planOnly: false,
    outcome: "Deliver T3 workflow status UI",
    scope: "apps/web thread details surface",
    acceptanceChecks: [
      {
        id: "W1",
        description: "Verify thread status surface shows stage, auto, round, workers, and savings",
        required: true,
        status: "pending",
        owner: "desktop-ui",
        evidence: "Unit tests passing; browser proof running",
        verifiedAt: null,
        verifiedByRunId: null,
        verifiedRound: null,
      },
      {
        id: "W2",
        description: "Verify resume preserves parent stage and owners",
        required: true,
        status: "passed",
        owner: "workflow-backend",
        evidence: "Reconnect invariant test passed",
        verifiedAt: NOW,
        verifiedByRunId: RunId.make("run-main-42"),
        verifiedRound: 0,
      },
    ],
    designDecision: "Integrate workflow section inside ThreadDetailsPanel",
    observations: ["ThreadDetailsCard measures scrollable lists separately"],
    deliverable: "Wire ThreadDetailsWorkflow into ThreadDetailsPanel and ChatView",
    workers: [
      { workerId: "desktop-ui", scope: "apps/web", status: "active", updatedAt: NOW },
      { workerId: "workflow-backend", scope: "apps/server", status: "active", updatedAt: NOW },
      { workerId: "verifier", scope: "apps/server", status: "completed", updatedAt: NOW },
    ],
    acceptedPlans: [],
    satisfiedStages: ["FRAME", "EXPLORE"],
    findings: [],
    blocker: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("ThreadDetailsWorkflow browser rendering", () => {
  it.each([390, 920])(
    "shows actual worker models and separate turn usage at %i px",
    async (width) => {
      using _style = mountStylesheet();
      await page.viewport(width, 780);
      const state = makeBuildWorkflowState({
        workers: [
          {
            workerId: "desktop-ui",
            name: "Aster",
            origin: "app_owned",
            scope: "web",
            role: "review",
            provider: "codex",
            selectedModel: "requested-model",
            workerDecision: {
              source: "jev",
              selector: "ranked",
              thinking: "medium",
              spawnModel: "recommended",
              quota: "available",
            },
            selectedEffort: "medium",
            executedModel: "reported-model",
            status: "active",
            executionStatus: "running",
            updatedAt: NOW,
            usage: { usageStatus: "partial", inputTokens: 310, outputTokens: 20 },
          },
        ],
        usageTurns: [
          {
            turnId: "parent-turn",
            workerId: null,
            usageStatus: "complete",
            inputTokens: 40,
            outputTokens: 2,
          },
        ],
      });
      await using _screen = await render(
        <TooltipProvider>
          <ThreadWorkflowStatusBar workflowState={state} />
        </TooltipProvider>,
      );
      const bar = document.querySelector<HTMLElement>("[data-thread-workflow-status-bar]")!;
      expect(bar.querySelector("[data-workflow-worker-chip]")).toBeNull();
      expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
      expect(bar.getBoundingClientRect().height).toBeLessThanOrEqual(36);
      expect(bar.querySelector("[data-workflow-auto-badge]")).toBeNull();
      await userEvent.click(page.getByRole("button", { name: "Expand workflow details" }));
      const chip = bar.querySelector("[data-workflow-worker-chip]")!;
      expect(chip.textContent).toContain("Aster · reported-model");
      expect(chip.textContent).not.toContain("requested-model");
      expect(chip.textContent).toContain("Running");
      expect(chip.textContent).toContain("W1");
      expect(bar.querySelector("[data-delegation-estimate]")?.textContent).toContain("Unavailable");
      expect(bar.textContent).not.toContain("0 workers");
      expect(bar.querySelector("[data-workflow-token-split]")?.textContent).toContain(
        "Steering: 42 / Workers: 330 (Partial)",
      );
      const row = bar.querySelector("[data-workflow-worker-row]")!;
      expect(row.textContent).toContain("requested-model@medium");
      expect(row.textContent).toContain("codex/reported-model");
      expect(row.textContent).toContain("W1 · Verify thread status");
      expect(row.textContent).toContain("review");
      expect(row.textContent).toContain("Running");
      expect(row.textContent).toContain("OMP · ranked → recommended@medium");
      expect(row.textContent).not.toContain("JEV");
      expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
    },
  );

  it.each([
    { source: "decision2", judge: "google/gemini-decision-2", width: 390 },
    { source: "decision2", judge: "google/gemini-decision-2", width: 920 },
    { source: "jev", judge: "typesafe/jev-1.14.0", width: 390 },
    { source: "jev", judge: "typesafe/jev-1.14.0", width: 920 },
  ] as const)("renders $source evidence at $width px", async ({ source, judge, width }) => {
    using _style = mountStylesheet();
    await page.viewport(width, 780);
    const state = makeBuildWorkflowState({
      workers: [
        {
          workerId: "desktop-ui",
          name: "Assistant",
          origin: "app_owned",
          scope: "audit",
          role: "review",
          provider: "codex",
          selectedProvider: "codex",
          selectedModel: "gpt-6.3-astra",
          selectedEffort: "medium",
          executedModel: "gpt-6.3-astra",
          executedEffort: "medium",
          workerDecision: {
            source,
            selector: "openai-codex/gpt-6.3-astra",
            thinking: "medium",
            spawnModel: "openai-codex/gpt-6.3-astra:medium",
            judge,
            fitJudge: judge,
            quota: "available",
          },
          executionStatus: "completed",
          status: "completed",
          updatedAt: NOW,
          usage: { usageStatus: "complete", inputTokens: 2800, outputTokens: 200 },
          delegationContext: { toolBytes: 4000, handoffBytes: 800 },
        },
      ],
    });
    await using screen = await render(
      <TooltipProvider>
        <ThreadWorkflowStatusBar workflowState={state} />
      </TooltipProvider>,
    );
    const bar = document.querySelector<HTMLElement>("[data-thread-workflow-status-bar]")!;
    expect(bar.querySelector("[data-workflow-worker-chip]")).toBeNull();
    expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
    expect(bar.getBoundingClientRect().height).toBeLessThanOrEqual(36);
    await userEvent.click(screen.getByRole("button", { name: "Expand workflow details" }));
    const chip = bar.querySelector("[data-workflow-worker-chip]")!;
    expect(chip.textContent).toContain("gpt-6.3-astra@medium");
    expect(chip.textContent).toContain("Completed");
    expect(chip.textContent).toContain("W1");
    expect(bar.querySelector("[data-delegation-estimate]")?.textContent).toContain("800 tokens");
    expect(bar.textContent).toContain(judge);
    expect(bar.textContent).toContain(source.toUpperCase() + " · openai-codex/gpt-6.3-astra");
    expect(bar.textContent).toContain("4 bytes per token");
    expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
  });

  it("renders stage, auto, repair round, current task, worker counts, and expands open acceptance check with owner and evidence", async () => {
    using _style = mountStylesheet();
    const screen = await render(
      <StrictMode>
        <TooltipProvider>
          <div className="bg-background p-4 text-foreground">
            <div className="dropdown-glass w-[300px] overflow-hidden rounded-2xl border border-border/70">
              <ThreadDetailsWorkflow workflowState={makeBuildWorkflowState()} compact={false} />
            </div>
          </div>
        </TooltipProvider>
      </StrictMode>,
    );

    await expect.element(page.getByText("BUILD", { exact: true }).first()).toBeVisible();
    await expect.element(page.getByText("Auto on")).toBeVisible();
    await expect.element(page.getByText("Round 2")).toBeVisible();
    expect(
      document.querySelector('[data-workflow-repair-round="1"][data-workflow-display-round="2"]'),
    ).not.toBeNull();
    await expect
      .element(page.getByText("Wire ThreadDetailsWorkflow into ThreadDetailsPanel and ChatView"))
      .toBeVisible();
    await expect.element(page.getByText("2 active · 1 done")).toBeVisible();

    const expandButton = page.getByRole("button", { name: "Expand workflow details" });
    await expect.element(expandButton).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(expandButton);

    await expect
      .element(page.getByRole("button", { name: "Collapse workflow details" }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Open acceptance check")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Verify thread status surface shows stage, auto, round, workers, and savings",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByText("desktop-ui")).toBeVisible();
    await expect.element(page.getByText("Unit tests passing; browser proof running")).toBeVisible();

    await screen.unmount();
  });

  it("renders BLOCKED state with interrupted stage, blocker reason, and resume condition", async () => {
    using _style = mountStylesheet();
    const screen = await render(
      <StrictMode>
        <TooltipProvider>
          <div className="bg-background p-4 text-foreground">
            <div className="dropdown-glass w-[300px] overflow-hidden rounded-2xl border border-border/70">
              <ThreadDetailsWorkflow
                workflowState={makeBuildWorkflowState({
                  stage: "BLOCKED",
                  interruptedStage: "PROVE",
                  auto: false,
                  blocker: {
                    reason: "Waiting for protocol-2 omp-headroom binary",
                    resumeCondition: "Binary built and verified on PATH",
                    blockedAt: NOW,
                  },
                })}
                compact={false}
                defaultExpanded
              />
            </div>
          </div>
        </TooltipProvider>
      </StrictMode>,
    );

    await expect.element(page.getByText("BLOCKED")).toBeVisible();
    await expect.element(page.getByText("Auto off")).toBeVisible();
    await expect.element(page.getByText("Blocked in PROVE")).toBeVisible();
    await expect
      .element(page.getByText("Waiting for protocol-2 omp-headroom binary"))
      .toBeVisible();
    await expect
      .element(page.getByText("Resume when: Binary built and verified on PATH"))
      .toBeVisible();

    await screen.unmount();
  });

  it("renders gracefully for existing threads without workflow state yet", async () => {
    using _style = mountStylesheet();
    const screen = await render(
      <StrictMode>
        <TooltipProvider>
          <div className="bg-background p-4 text-foreground">
            <div className="dropdown-glass w-[300px] overflow-hidden rounded-2xl border border-border/70">
              <ThreadDetailsWorkflow workflowState={null} workflowSummary={null} compact={false} />
            </div>
          </div>
        </TooltipProvider>
      </StrictMode>,
    );

    await expect.element(page.getByText("Starts on first phase")).toBeVisible();
    expect(document.querySelector('[data-workflow-state="uninitialized"]')).not.toBeNull();

    await screen.unmount();
  });

  it("renders the always-visible chat workflow status bar and expands open check details", async () => {
    using _style = mountStylesheet();
    const screen = await render(
      <StrictMode>
        <TooltipProvider>
          <div className="w-[720px] bg-background p-4 text-foreground">
            <div className="overflow-hidden rounded-2xl border border-border/70">
              <ThreadWorkflowStatusBar workflowState={makeBuildWorkflowState()} />
            </div>
          </div>
        </TooltipProvider>
      </StrictMode>,
    );

    const bar = document.querySelector<HTMLElement>("[data-thread-workflow-status-bar]")!;
    expect(bar).not.toBeNull();
    expect(bar.querySelector("[data-workflow-worker-chip]")).toBeNull();
    expect(bar.getBoundingClientRect().height).toBeLessThanOrEqual(36);
    await expect.element(page.getByText("BUILD")).toBeVisible();
    await expect.element(page.getByText("Auto on")).not.toBeInTheDocument();
    await expect.element(page.getByText("Round 2")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Expand workflow details" }));
    expect(document.querySelector("[data-thread-workflow-status-bar-details]")).not.toBeNull();
    await expect
      .element(
        page.getByText(
          "Verify thread status surface shows stage, auto, round, workers, and savings",
        ),
      )
      .toBeVisible();

    await screen.unmount();
  });

  it("never renders Round 0 on initial pass (repairRound=0) and increments to Round 2 on repairRound=1 in both surfaces", async () => {
    using _style = mountStylesheet();
    const initialDoneState = makeBuildWorkflowState({
      stage: "DONE",
      repairRound: 0,
      acceptanceChecks: [
        {
          id: "W1",
          description: "Initial pass check 1",
          required: true,
          status: "passed",
          owner: "desktop-ui",
          evidence: "Passed",
          verifiedAt: NOW,
          verifiedByRunId: RunId.make("run-main-42"),
          verifiedRound: 0,
        },
        {
          id: "W2",
          description: "Initial pass check 2",
          required: true,
          status: "passed",
          owner: "desktop-ui",
          evidence: "Passed",
          verifiedAt: NOW,
          verifiedByRunId: RunId.make("run-main-42"),
          verifiedRound: 0,
        },
      ],
    });
    const repairState = makeBuildWorkflowState({ repairRound: 1 });

    const screen = await render(
      <StrictMode>
        <TooltipProvider>
          <div className="flex flex-col gap-4 bg-background p-4 text-foreground">
            <div data-testid="details-initial">
              <ThreadDetailsWorkflow workflowState={initialDoneState} compact={false} />
            </div>
            <div data-testid="bar-initial">
              <ThreadWorkflowStatusBar workflowState={initialDoneState} />
            </div>
            <div data-testid="details-repair">
              <ThreadDetailsWorkflow workflowState={repairState} compact={false} />
            </div>
            <div data-testid="bar-repair">
              <ThreadWorkflowStatusBar workflowState={repairState} />
            </div>
          </div>
        </TooltipProvider>
      </StrictMode>,
    );

    await expect.element(page.getByText("Round 0")).not.toBeInTheDocument();

    for (const id of ["details-initial", "bar-initial"]) {
      const container = page.getByTestId(id);
      await expect.element(container.getByText("Round 1")).toBeVisible();
      expect(
        document.querySelector(
          `[data-testid="${id}"] [data-workflow-repair-round="0"][data-workflow-display-round="1"]`,
        ),
      ).not.toBeNull();
    }

    for (const id of ["details-repair", "bar-repair"]) {
      const container = page.getByTestId(id);
      await expect.element(container.getByText("Round 2")).toBeVisible();
      expect(
        document.querySelector(
          `[data-testid="${id}"] [data-workflow-repair-round="1"][data-workflow-display-round="2"]`,
        ),
      ).not.toBeNull();
    }

    await screen.unmount();
  });

  it("renders persisted stage from workflowSummary before workflowState hydrates and switches cleanly when full state arrives", async () => {
    using _style = mountStylesheet();
    const buildState = makeBuildWorkflowState();
    const summary = threadWorkflowSummary(buildState)!;
    const doneState = makeBuildWorkflowState({
      stage: "DONE",
      repairRound: 0,
      deliverable: "Verified hydrated workflow transition",
      acceptanceChecks: buildState.acceptanceChecks.map((check) => ({
        ...check,
        status: "passed" as const,
        evidence: "Verified end-to-end",
        verifiedAt: NOW,
        verifiedByRunId: RunId.make("run-main-42"),
        verifiedRound: 0,
      })),
    });

    const renderBoth = (workflowState: ThreadWorkflowState | null) => (
      <StrictMode>
        <TooltipProvider>
          <div className="flex flex-col gap-4 bg-background p-4 text-foreground">
            <div data-testid="summary-details">
              <ThreadDetailsWorkflow
                workflowState={workflowState}
                workflowSummary={summary}
                compact={false}
                defaultExpanded
              />
            </div>
            <div data-testid="summary-bar">
              <ThreadWorkflowStatusBar
                workflowState={workflowState}
                workflowSummary={summary}
                defaultExpanded
              />
            </div>
          </div>
        </TooltipProvider>
      </StrictMode>
    );

    await page.viewport(1080, 720);
    const screen = await render(renderBoth(null));

    await expect.element(page.getByText("Starts on first phase")).not.toBeInTheDocument();
    for (const id of ["summary-details", "summary-bar"]) {
      const container = page.getByTestId(id);
      await expect.element(container.getByText("BUILD").first()).toBeVisible();
      expect(
        document.querySelector(`[data-testid="${id}"] [data-workflow-stage="BUILD"]`),
      ).not.toBeNull();
      if (id === "summary-details") {
        await expect.element(container.getByText("Auto on")).toBeVisible();
      }
      await expect.element(container.getByText("Round 2")).toBeVisible();
      await expect
        .element(
          container.getByText(
            "Verify thread status surface shows stage, auto, round, workers, and savings",
          ),
        )
        .toBeVisible();
    }

    await screen.rerender(renderBoth(doneState));

    for (const id of ["summary-details", "summary-bar"]) {
      const container = page.getByTestId(id);
      await expect.element(container.getByText("DONE")).toBeVisible();
      expect(
        document.querySelector(`[data-testid="${id}"] [data-workflow-stage="DONE"]`),
      ).not.toBeNull();
      await expect.element(container.getByText("Round 1")).toBeVisible();
      await expect
        .element(container.getByText("Verified hydrated workflow transition").last())
        .toBeVisible();
    }

    await screen.unmount();
  });
});
