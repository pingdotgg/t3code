import { MessageId, NodeId, PlanId, RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCollapsedProposedPlanPreviewMarkdown,
  resolveActionablePlanRun,
  buildProposedPlanMarkdownFilename,
} from "./proposedPlan";

describe("buildCollapsedProposedPlanPreviewMarkdown", () => {
  it.each(["node smoke-check.mjs"])(
    "keeps an exact-fit preview with %s in the code example",
    (example) => {
      const body = Array.from({ length: 7 }, (_, index) => `Step ${index + 1}`).join("\n");
      const plan = ["```sh", example, "```", "", "# Release plan", "", body].join("\n");
      const displayed = stripDisplayedPlanMarkdown(plan);
      expect(buildCollapsedProposedPlanPreviewMarkdown(plan, { maxLines: 10 })).toBe(displayed);
      expect(
        buildCollapsedProposedPlanPreviewMarkdown(`${plan}\nAnother step`, { maxLines: 10 }),
      ).toBe(`${displayed}\n\n...`);
    },
  );

  it.each([
    {
      name: "closes an indented code block it cuts through",
      plan: ["- Step", "  ```ts", "  const a = 1;", "  const b = 2;", "  ```", "", "Done."],
      maxLines: 3,
      preview: ["- Step", "  ```ts", "  const a = 1;", "  ```"],
    },
    {
      name: "closes a code block opened on a list marker line at the item's indent",
      plan: ["10. ```sh", "    npm i", "    npm test", "    ```", "11. Next"],
      maxLines: 2,
      preview: ["10. ```sh", "    npm i", "    ```"],
    },
    {
      name: "adds no fence after a closed code block opened on a list marker line",
      plan: ["- ```sh", "  npm i", "  ```", "- Next", "- More"],
      maxLines: 4,
      preview: ["- ```sh", "  npm i", "  ```", "- Next"],
    },
    {
      name: "adds no fence after an unclosed code block that ended with its list item",
      plan: ["- ~~~sh", "  npm i", "- Next", "", "Step 1", "Step 2"],
      maxLines: 4,
      preview: ["- ~~~sh", "  npm i", "- Next", "", "Step 1"],
    },
  ])("$name, so the ellipsis stays outside it", ({ plan, maxLines, preview }) => {
    expect(buildCollapsedProposedPlanPreviewMarkdown(plan.join("\n"), { maxLines })).toBe(
      [...preview, "", "..."].join("\n"),
    );
  });

  it("falls back to the title as authored, since the preview renders Markdown", () => {
    expect(buildCollapsedProposedPlanPreviewMarkdown("# Fix \\*.ts\n")).toBe("Fix \\*.ts");
  });
});

describe("buildProposedPlanMarkdownFilename", () => {
  it.each([
    ["# Café Résumé Plan\n", "cafe-resume-plan.md"],
    ["# 修复登录问题\n", "修复登录问题.md"],
    ["# Исправить вход\n", "исправить-вход.md"],
    ["# Σχέδιο για τον Κόσμος\n", "σχέδιο-για-τον-κόσμος.md"],
  ])("keeps the readable title of %j", (markdown, filename) => {
    expect(buildProposedPlanMarkdownFilename(markdown)).toBe(filename);
  });

  it.each([
    ["# CON\n", "con-plan.md"],
    ["# LPT1\n", "lpt1-plan.md"],
    ["# COM³\n", "com³-plan.md"],
    ["# Console\n", "console.md"],
  ])("avoids Windows device names for %j", (markdown, filename) => {
    expect(buildProposedPlanMarkdownFilename(markdown)).toBe(filename);
  });

  it("keeps long English titles whole", () => {
    const title =
      "Improve login security and account recovery with accessible screens and clear validation messages for everyone";
    expect(buildProposedPlanMarkdownFilename(`# ${title}\n`)).toBe(
      `${title.toLowerCase().replaceAll(" ", "-")}.md`,
    );
  });

  it("caps long titles by UTF-8 bytes without splitting a character", () => {
    const filename = buildProposedPlanMarkdownFilename(`# ${"a".repeat(237)}𠮷b\n`);
    expect(filename).toBe(`${"a".repeat(237)}.md`);
  });
});

function fakeRun(
  id: string,
  status: OrchestrationV2Run["status"],
  delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"],
): OrchestrationV2Run {
  return {
    id: RunId.make(id),
    userMessageId: MessageId.make(`msg-${id}`),
    status,
    ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
  } as unknown as OrchestrationV2Run;
}

function fakeCompactionItem(id: string, runId: string): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    runId: RunId.make(runId),
    type: "compaction",
    driver: ProviderDriverKind.make("claude"),
    status: "completed",
  } as unknown as OrchestrationV2TurnItem;
}

function fakeUserMessageItem(
  id: string,
  runId: string,
  text: string,
  attachments: ReadonlyArray<unknown> = [],
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    runId: RunId.make(runId),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments,
  } as unknown as OrchestrationV2TurnItem;
}

function fakeAssistantItem(id: string, runId: string, text: string): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    runId: RunId.make(runId),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming: false,
    status: "completed",
  } as unknown as OrchestrationV2TurnItem;
}

function fakeProposedPlan(id: string, runId: string, status: string) {
  return {
    id: PlanId.make(id),
    runId: RunId.make(runId),
    kind: "proposed_plan",
    status,
  };
}

function fakeDelegatedCompletionMessage(input: {
  readonly id: MessageId;
  readonly runId: RunId | null;
  readonly parentRunId: RunId;
  readonly taskId: NodeId;
}) {
  const delegatedCompletion: NonNullable<
    OrchestrationV2ConversationMessage["delegatedCompletion"]
  > = {
    parentRunId: input.parentRunId,
    generation: 1,
    taskIds: [input.taskId],
  };
  return {
    id: input.id,
    runId: input.runId,
    role: "user",
    text: "Delegated task reached a terminal state.",
    attachments: [],
    delegatedCompletion,
  };
}

describe("resolveActionablePlanRun", () => {
  it("walks past trailing interrupted/failed/cancelled/rolled_back runs to the completed plan run", () => {
    const planRun = fakeRun("run-1", "completed");
    const interrupted = fakeRun("run-2", "interrupted");
    const failed = fakeRun("run-3", "failed");
    const plan = fakeProposedPlan("plan-1", "run-1", "active");

    expect(
      resolveActionablePlanRun({
        runs: [planRun, interrupted, failed],
        plans: [plan],
        interactionMode: "plan",
      }),
    ).toBe(planRun);
  });

  it("keeps an active formal proposed plan actionable even if interactionMode left plan", () => {
    const planRun = fakeRun("run-1", "completed");
    const interruptedAccept = fakeRun("run-2", "interrupted");
    const reactivatedPlan = fakeProposedPlan("plan-1", "run-1", "active");

    expect(
      resolveActionablePlanRun({
        runs: [planRun, interruptedAccept],
        plans: [reactivatedPlan],
        interactionMode: "default",
      }),
    ).toBe(planRun);
  });

  it("hides actions when a newer run is live or when a newer completed run superseded the plan", () => {
    const planRun = fakeRun("run-1", "completed");
    const liveRun = fakeRun("run-2", "running");
    const completedImpl = fakeRun("run-3", "completed");
    const activePlan = fakeProposedPlan("plan-1", "run-1", "active");
    const completedPlan = fakeProposedPlan("plan-1", "run-1", "completed");

    expect(
      resolveActionablePlanRun({
        runs: [planRun, liveRun],
        plans: [activePlan],
        interactionMode: "plan",
      }),
    ).toBeUndefined();

    expect(
      resolveActionablePlanRun({
        runs: [planRun, completedImpl],
        plans: [completedPlan],
        interactionMode: "default",
      }),
    ).toBeUndefined();
  });

  it("preserves hiding plain-Markdown plans when interactionMode is default", () => {
    const plainPlanRun = fakeRun("run-1", "completed");
    expect(
      resolveActionablePlanRun({
        runs: [plainPlanRun],
        plans: [],
        interactionMode: "default",
      }),
    ).toBeUndefined();
  });

  it("skips single or multiple trailing completed compaction-only runs after a plain-Markdown plan", () => {
    const planRun = fakeRun("run-1", "completed");
    const compactRun1 = fakeRun("run-compact-1", "completed");
    const compactRun2 = fakeRun("run-compact-2", "completed");

    expect(
      resolveActionablePlanRun({
        runs: [planRun, compactRun1, compactRun2],
        plans: [],
        turnItems: [
          fakeUserMessageItem("user-1", "run-1", "Propose a plan"),
          fakeAssistantItem("assistant-1", "run-1", "1. Step one"),
          fakeUserMessageItem("msg-run-compact-1", "run-compact-1", "/compact"),
          fakeCompactionItem("compact-1", "run-compact-1"),
          fakeUserMessageItem("msg-run-compact-2", "run-compact-2", "/COMPACT"),
          fakeCompactionItem("compact-2", "run-compact-2"),
        ],
        interactionMode: "plan",
      }),
    ).toBe(planRun);
  });

  it("keeps an active formal proposed_plan actionable after compaction in plan or default mode", () => {
    const planRun = fakeRun("run-1", "completed");
    const compactRun = fakeRun("run-compact", "completed");
    const activePlan = fakeProposedPlan("plan-1", "run-1", "active");
    const turnItems = [
      fakeUserMessageItem("msg-run-compact", "run-compact", "/compact"),
      fakeCompactionItem("compact-1", "run-compact"),
    ];

    expect(
      resolveActionablePlanRun({
        runs: [planRun, compactRun],
        plans: [activePlan],
        turnItems,
        interactionMode: "plan",
      }),
    ).toBe(planRun);

    expect(
      resolveActionablePlanRun({
        runs: [planRun, compactRun],
        plans: [activePlan],
        turnItems,
        interactionMode: "default",
      }),
    ).toBe(planRun);
  });

  it("does not skip completed runs with non-compaction prompts, assistant replies, or mid-turn compaction", () => {
    const planRun = fakeRun("run-1", "completed");
    const normalRun = fakeRun("run-2", "completed");
    const activePlan = fakeProposedPlan("plan-1", "run-1", "active");

    expect(
      resolveActionablePlanRun({
        runs: [planRun, normalRun],
        plans: [activePlan],
        turnItems: [
          fakeUserMessageItem("msg-run-2", "run-2", "Continue"),
          fakeCompactionItem("compact-2", "run-2"),
          fakeAssistantItem("assistant-2", "run-2", "Implemented."),
        ],
        interactionMode: "default",
      }),
    ).toBeUndefined();

    expect(
      resolveActionablePlanRun({
        runs: [planRun, normalRun],
        plans: [activePlan],
        turnItems: [
          fakeUserMessageItem("msg-run-2", "run-2", "/compact"),
          fakeCompactionItem("compact-2", "run-2"),
          fakeAssistantItem("assistant-2", "run-2", "Summary reply"),
        ],
        interactionMode: "default",
      }),
    ).toBeUndefined();

    expect(
      resolveActionablePlanRun({
        runs: [planRun, normalRun],
        plans: [activePlan],
        turnItems: [fakeCompactionItem("compact-2", "run-2")],
        messages: [
          {
            id: normalRun.userMessageId,
            runId: normalRun.id,
            role: "user",
            text: "Continue",
            attachments: [],
          },
        ],
        interactionMode: "default",
      }),
    ).toBeUndefined();

    expect(
      resolveActionablePlanRun({
        runs: [planRun, normalRun],
        plans: [activePlan],
        turnItems: [
          fakeUserMessageItem("msg-run-2", "run-2", "/compact", [{ name: "file.txt" }]),
          fakeCompactionItem("compact-2", "run-2"),
        ],
        interactionMode: "default",
      }),
    ).toBeUndefined();
  });

  it("hides plan actions while compaction is running and restores them once completed", () => {
    const planRun = fakeRun("run-1", "completed");
    const runningCompact = fakeRun("run-compact", "running");
    const activePlan = fakeProposedPlan("plan-1", "run-1", "active");
    const turnItems = [
      fakeUserMessageItem("msg-run-compact", "run-compact", "/compact"),
      fakeCompactionItem("compact-1", "run-compact"),
    ];

    expect(
      resolveActionablePlanRun({
        runs: [planRun, runningCompact],
        plans: [activePlan],
        turnItems,
        interactionMode: "plan",
      }),
    ).toBeUndefined();

    expect(
      resolveActionablePlanRun({
        runs: [planRun, { ...runningCompact, status: "completed" }],
        plans: [activePlan],
        turnItems,
        interactionMode: "plan",
      }),
    ).toBe(planRun);
  });

  it("still shows no plan actions after compaction when the prior turn was a non-plan reply", () => {
    const normalReplyRun = fakeRun("run-1", "completed");
    const compactRun = fakeRun("run-compact", "completed");
    expect(
      resolveActionablePlanRun({
        runs: [normalReplyRun, compactRun],
        plans: [],
        turnItems: [
          fakeUserMessageItem("user-1", "run-1", "Explain X"),
          fakeAssistantItem("assistant-1", "run-1", "X is ..."),
          fakeUserMessageItem("msg-run-compact", "run-compact", "/compact"),
          fakeCompactionItem("compact-1", "run-compact"),
        ],
        interactionMode: "default",
      }),
    ).toBeUndefined();
  });

  it("treats completed delegated-completion cohorts without pending delivery as actionable", () => {
    const completedCohort: NonNullable<OrchestrationV2Run["delegatedCompletion"]> = {
      disposition: "open",
      nextGeneration: 2,
      delivery: null,
    };
    const formalRun = fakeRun("run-formal", "completed", completedCohort);
    const formalPlan = fakeProposedPlan("plan-formal", "run-formal", "active");

    expect(
      resolveActionablePlanRun({
        runs: [formalRun],
        plans: [formalPlan],
        interactionMode: "default",
      }),
    ).toBe(formalRun);

    const plainRun = fakeRun("run-plain", "completed", completedCohort);
    expect(
      resolveActionablePlanRun({
        runs: [plainRun],
        plans: [],
        interactionMode: "plan",
      }),
    ).toBe(plainRun);

    expect(
      resolveActionablePlanRun({
        runs: [plainRun],
        plans: [],
        interactionMode: "default",
      }),
    ).toBeUndefined();
  });

  it("hides plan actions while a completed run still has a pending delegated completion delivery", () => {
    const pendingRun = fakeRun("run-pending", "completed", {
      disposition: "open",
      nextGeneration: 2,
      delivery: {
        generation: 1,
        messageId: MessageId.make("msg-pending-delivery"),
        taskIds: [NodeId.make("task-pending")],
      },
    });
    const activePlan = fakeProposedPlan("plan-pending", "run-pending", "active");

    expect(
      resolveActionablePlanRun({
        runs: [pendingRun],
        plans: [activePlan],
        interactionMode: "default",
      }),
    ).toBeUndefined();

    expect(
      resolveActionablePlanRun({
        runs: [pendingRun],
        plans: [],
        interactionMode: "plan",
      }),
    ).toBeUndefined();
  });

  it("selects a delegated-completion wake-up run's own formal plan over an earlier active plan", () => {
    const earlierRun = fakeRun("run-1", "completed");
    const wakeRun = fakeRun("run-2", "completed");
    const earlierPlan = fakeProposedPlan("plan-1", "run-1", "active");
    const wakePlan = fakeProposedPlan("plan-2", "run-2", "active");

    expect(
      resolveActionablePlanRun({
        runs: [earlierRun, wakeRun],
        plans: [earlierPlan, wakePlan],
        messages: [
          fakeDelegatedCompletionMessage({
            id: wakeRun.userMessageId,
            runId: wakeRun.id,
            parentRunId: earlierRun.id,
            taskId: NodeId.make("task-wake"),
          }),
        ],
        interactionMode: "default",
      }),
    ).toBe(wakeRun);
  });

  it("keeps a delegated-completion wake-up run actionable in plan mode without an earlier active plan", () => {
    const earlierRun = fakeRun("run-1", "completed");
    const wakeRun = fakeRun("run-2", "completed");
    const inactivePlan = fakeProposedPlan("plan-1", "run-1", "completed");

    expect(
      resolveActionablePlanRun({
        runs: [earlierRun, wakeRun],
        plans: [inactivePlan],
        messages: [
          fakeDelegatedCompletionMessage({
            id: wakeRun.userMessageId,
            runId: wakeRun.id,
            parentRunId: earlierRun.id,
            taskId: NodeId.make("task-wake"),
          }),
        ],
        interactionMode: "plan",
      }),
    ).toBe(wakeRun);
  });

  it.each(["userMessageId", "runId"] as const)(
    "skips a trailing delegated-completion wake-up matched by its %s and preserves the earlier formal plan",
    (association) => {
      const planRun = fakeRun("run-1", "completed");
      const wakeRun = fakeRun("run-2", "completed");
      const activePlan = fakeProposedPlan("plan-1", "run-1", "active");
      const wakeMessage = fakeDelegatedCompletionMessage({
        id: association === "userMessageId" ? wakeRun.userMessageId : MessageId.make("msg-other"),
        runId: association === "runId" ? wakeRun.id : null,
        parentRunId: planRun.id,
        taskId: NodeId.make("task-wake"),
      });

      for (const interactionMode of ["plan", "default"] as const) {
        expect(
          resolveActionablePlanRun({
            runs: [planRun, wakeRun],
            plans: [activePlan],
            messages: [wakeMessage],
            interactionMode,
          }),
        ).toBe(planRun);
      }
    },
  );

  it("does not skip a delegated-completion wake-up run that produced a non-proposed plan", () => {
    const earlierRun = fakeRun("run-1", "completed");
    const wakeRun = fakeRun("run-2", "completed");
    const earlierPlan = fakeProposedPlan("plan-1", "run-1", "active");
    const wakeTodo = {
      id: PlanId.make("plan-todo"),
      runId: wakeRun.id,
      kind: "todo_list",
      status: "active",
    };

    expect(
      resolveActionablePlanRun({
        runs: [earlierRun, wakeRun],
        plans: [earlierPlan, wakeTodo],
        messages: [
          fakeDelegatedCompletionMessage({
            id: wakeRun.userMessageId,
            runId: wakeRun.id,
            parentRunId: earlierRun.id,
            taskId: NodeId.make("task-wake"),
          }),
        ],
        interactionMode: "plan",
      }),
    ).toBe(wakeRun);
  });
});
