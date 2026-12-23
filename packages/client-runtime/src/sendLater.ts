import type { OrchestrationV2CreationSource, ScheduledTaskUpsertInput } from "@t3tools/contracts";
import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";

import { isSkillReloadCommand } from "./providerSkills.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { parseCodexFeedbackCommand } from "./state/threadFeedback.ts";

const TITLE_MAX_CHARS = 60;

export type SendLaterBlock = "empty" | "context" | "command" | "model";

/**
 * Why a draft cannot be sent later: scheduled tasks hold plain text, clients do not run them, and
 * they use the thread's own model, which a pick on another provider only changes with a sent message.
 */
export function sendLaterBlock(draft: {
  readonly prompt: string;
  readonly hasContext: boolean;
  /** The composer shows a model that is not on the thread yet. */
  readonly modelPending: boolean;
}): SendLaterBlock | null {
  if (draft.hasContext) return "context";
  const { prompt } = draft;
  if (prompt.trim().length === 0) return "empty";
  return isClearComposerCommand(prompt) ||
    isForkComposerCommand(prompt) ||
    parseSideChatCommand(prompt) !== null ||
    isUsageLimitsCommand(prompt) ||
    isSkillReloadCommand(prompt) ||
    parseCodexFeedbackCommand(prompt) !== null
    ? "command"
    : draft.modelPending
      ? "model"
      : null;
}

/** A one-time task that posts the draft in its thread. The server deletes it once it is answered. */
export function sendLaterTask(input: {
  readonly prompt: string;
  readonly runAt: string;
  readonly thread: Pick<
    EnvironmentThreadShell,
    "id" | "projectId" | "modelSelection" | "runtimeMode" | "interactionMode"
  >;
  /** `/clear` is armed, so the message starts a fresh session. */
  readonly freshSession: boolean;
  readonly creationSource: OrchestrationV2CreationSource;
}): ScheduledTaskUpsertInput {
  const { thread } = input;
  const prompt = input.prompt.trim();
  const firstLine = Array.from(prompt.split("\n", 1)[0]!.trim());
  return {
    title:
      firstLine.length > TITLE_MAX_CHARS
        ? `${firstLine
            .slice(0, TITLE_MAX_CHARS - 1)
            .join("")
            .trimEnd()}…`
        : firstLine.join(""),
    prompt,
    enabled: true,
    schedule: { type: "once", runAt: input.runAt },
    projectId: thread.projectId,
    threadId: thread.id,
    threadMode: input.freshSession ? "fresh_session" : "continue",
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    creationSource: input.creationSource,
  };
}
