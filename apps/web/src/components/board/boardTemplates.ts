import type { BoardCardId, BoardModuleTemplate } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { type EnvironmentBoardCard, mutateBoard, newBoardCardId } from "../../state/board";

export interface TemplateStep {
  readonly title: string;
  readonly executor: "agent" | "human";
}

/** The names of the templates, as the user reads them. */
export function useTemplateLabels(): Record<BoardModuleTemplate, string> {
  const gt = useGT();
  return {
    dev: gt("Development", { $context: "board module template" }),
    research: gt("Research", { $context: "board module template" }),
    learning: gt("Learning", { $context: "board module template" }),
    general: gt("No template", { $context: "board module template" }),
  };
}

/** Each template's steps, one after another. The general template has none. */
export function useTemplateSteps(): Record<BoardModuleTemplate, ReadonlyArray<TemplateStep>> {
  const gt = useGT();
  return {
    dev: [
      { title: gt("Design doc", { $context: "template step" }), executor: "agent" },
      { title: gt("Confirm the design", { $context: "template step" }), executor: "human" },
      { title: gt("Build it", { $context: "template step" }), executor: "agent" },
      { title: gt("Accept it", { $context: "template step" }), executor: "human" },
    ],
    research: [
      { title: gt("Pin down the question", { $context: "template step" }), executor: "human" },
      { title: gt("Gather sources", { $context: "template step" }), executor: "agent" },
      { title: gt("Write the conclusion", { $context: "template step" }), executor: "agent" },
    ],
    learning: [
      { title: gt("Outline", { $context: "template step" }), executor: "agent" },
      { title: gt("Chapter 1", { $context: "template step" }), executor: "human" },
      { title: gt("Review", { $context: "template step" }), executor: "human" },
    ],
    general: [],
  };
}

/** The ids and links a template's steps get: each waits on the one before it. */
export function templatePlan(
  steps: ReadonlyArray<TemplateStep>,
  newId: () => BoardCardId,
): Array<TemplateStep & { readonly cardId: BoardCardId; readonly blockedBy: Array<BoardCardId> }> {
  const plan: Array<TemplateStep & { cardId: BoardCardId; blockedBy: Array<BoardCardId> }> = [];
  for (const step of steps) {
    const previous = plan.at(-1);
    plan.push({
      ...step,
      cardId: newId(),
      blockedBy: previous === undefined ? [] : [previous.cardId],
    });
  }
  return plan;
}

/** Adds a template's steps under a requirement, in order. */
export async function applyTemplate(
  card: EnvironmentBoardCard,
  steps: ReadonlyArray<TemplateStep>,
  failureTitle: string,
): Promise<void> {
  for (const step of templatePlan(steps, newBoardCardId)) {
    const landed = await mutateBoard(
      card.environmentId,
      {
        type: "card.create",
        cardId: step.cardId,
        title: step.title,
        parentCardId: card.id,
        executor: step.executor,
        blockedBy: step.blockedBy,
      },
      failureTitle,
    );
    if (!landed) return;
  }
}
