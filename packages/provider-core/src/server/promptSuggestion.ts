import {
  isCompactionCommandMessage,
  isDelegatedAppThread,
} from "@t3tools/contracts/orchestrationV2";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { causeErrorTag } from "@t3tools/shared/observability";
import { MESSAGE_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

import type { ProviderAdapterTurnInput } from "./ProviderAdapter.ts";

// A delivered steer has its own sender and attachments, with no inline history from the opening prompt.
// A restart continuation is judged by the prompt it is still answering.
export function promptSuggestionSource(
  turn: ProviderAdapterTurnInput,
  steer: ProviderAdapterTurnInput["message"] | undefined,
) {
  const message = steer ?? turn.promptSuggestionMessage;
  if (message === undefined) return turn;
  const { appThread, threadId, runId } = turn;
  return { appThread, threadId, runId, message };
}

// Check the current send. Tasks inherit their author's identity and imports lose the original sender.
export function canSuggestPrompt(turn: {
  readonly appThread: ProviderAdapterTurnInput["appThread"];
  readonly message: Omit<ProviderAdapterTurnInput["message"], "messageId">;
  readonly promptSuggestionMessage?: Omit<ProviderAdapterTurnInput["message"], "messageId">;
  readonly resume?: boolean;
  readonly restartContinuationOfRunId?: ProviderAdapterTurnInput["restartContinuationOfRunId"];
}): boolean {
  const message = turn.promptSuggestionMessage ?? turn.message;
  return (
    !turn.resume &&
    (turn.restartContinuationOfRunId === undefined || turn.promptSuggestionMessage !== undefined) &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    !isDelegatedAppThread(turn.appThread) &&
    !isCompactionCommandMessage({
      role: "user",
      text: message.text,
      attachments: message.attachments,
    })
  );
}

const suggestionInstruction = (role = "") =>
  `Predict the human user's next message in their own words, under 20 words. ${role}Never mimic automatic notifications. If there's no clear follow-up, reply with nothing. Output only the message. Do not use tools.`;

/** Instruction for providers that predict the next prompt by sampling a throwaway turn. */
export const PROMPT_SUGGESTION_INSTRUCTION = suggestionInstruction();

// A captain's brief says its plain text is hidden, so without this it often predicts nothing.
const CAPTAIN_PROMPT_SUGGESTION_INSTRUCTION = suggestionInstruction(
  `This prediction is not a captain turn: write it as your plain reply, without \`${MESSAGE_USER_TOOL_NAME}\`. `,
);

export const promptSuggestionInstruction = (
  appThread: Pick<ProviderAdapterTurnInput["appThread"], "captain">,
) =>
  appThread.captain == null ? PROMPT_SUGGESTION_INSTRUCTION : CAPTAIN_PROMPT_SUGGESTION_INSTRUCTION;

const ATTACHMENT_PLACEHOLDER_OPENING = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.slice(
  0,
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.indexOf("."),
).toLowerCase();

// Suggestions insert only text. A model can echo the placeholder from any earlier upload,
// sometimes cut short, so match its opening rather than the whole string.
export function repeatsAttachmentPrompt(
  turn: Pick<
    ProviderAdapterTurnInput,
    "message" | "promptSuggestionMessage" | "inlineContextLength"
  >,
  suggestion: string,
): boolean {
  const unprefixed = suggestion.replace(/^Ultrathink:\s*/i, "").toLowerCase();
  if (unprefixed.startsWith(ATTACHMENT_PLACEHOLDER_OPENING)) return true;
  const message = turn.promptSuggestionMessage ?? turn.message;
  const inlineContextLength =
    turn.promptSuggestionMessage === undefined ? turn.inlineContextLength : undefined;
  return (
    message.attachments.length > 0 &&
    message.text.slice(inlineContextLength).trim().toLowerCase() === suggestion.toLowerCase()
  );
}

// Models sometimes explain that they have no prediction: "Next step isn't obvious, so no
// suggestion." Real prompts use the same words ("List errors only; no suggestions."), so match
// only the bare phrase and the two reported endings, with no quote or colon before them.
const NO_SUGGESTION_EXPLANATION =
  /^(?:(?:[^:"“‘`]*, so )?no suggestions?|(?:[^:"“‘`]*; )?nothing to suggest)[.!…]*$/i;

/** The trimmed suggestion to offer after `turn`, or null when it is not worth offering. */
export function offerablePromptSuggestion(
  turn: Pick<
    ProviderAdapterTurnInput,
    "message" | "promptSuggestionMessage" | "inlineContextLength"
  > & {
    readonly appThread: Parameters<typeof isDelegatedAppThread>[0];
  },
  suggestion: string,
): string | null {
  const text = suggestion.trim();
  // Delegated threads have no one typing. Delegated completion wakes and PR watch updates
  // arrive as user input, so a prediction can imitate one even after a human turn.
  // Models asked to "reply with nothing" sometimes send a lone dash or ellipsis instead.
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    NO_SUGGESTION_EXPLANATION.test(text) ||
    isDelegatedAppThread(turn.appThread) ||
    text.startsWith("Delegated task") ||
    /^Update on pull request #\d+(?: \(|[,:])/i.test(text) ||
    repeatsAttachmentPrompt(turn, text)
  ) {
    return null;
  }
  return text;
}

/**
 * Runs at most one prediction per thread in `scope`. A newer turn's prediction interrupts the
 * one it supersedes. Pass null to cancel it when the new turn needs no prediction.
 */
export const makeLatestPromptSampler = (scope: Scope.Scope, failureLog: string) => {
  const running = new Map<string, Fiber.Fiber<void>>();
  return Effect.fnUntraced(function* <E>(threadId: string, sample: Effect.Effect<void, E> | null) {
    const previous = running.get(threadId);
    if (previous !== undefined) yield* Fiber.interrupt(previous).pipe(Effect.forkDetach);
    if (sample === null) return;
    const fiber: Fiber.Fiber<void> = yield* sample.pipe(
      // Provider errors can carry response text, so only the tag is logged.
      Effect.catchCause((cause) => Effect.logDebug(failureLog, { error: causeErrorTag(cause) })),
      Effect.ensuring(
        Effect.sync(() => {
          if (running.get(threadId) === fiber) running.delete(threadId);
        }),
      ),
      // Adapters start predictions while settling a turn, often inside uninterruptible regions.
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    running.set(threadId, fiber);
  });
};
