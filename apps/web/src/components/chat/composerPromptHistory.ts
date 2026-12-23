import "../../composer-markdown-math";
import {
  recallComposerMessage,
  recallableComposerPrompt,
  type ComposerPromptHistoryMentions,
} from "@t3tools/client-runtime/composer-prompt-recall";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";

export { recallComposerMessage, recallableComposerPrompt, type ComposerPromptHistoryMentions };

type ComposerPromptHistoryMessage = Parameters<typeof resolveUserMessagePresentation>[0] & {
  readonly id: string;
  readonly context?: OrchestrationMessageContext | undefined;
};

const NO_MENTIONS: ComposerPromptHistoryMentions = { threadContexts: [], environmentContexts: [] };

interface ComposerPromptHistoryEntry {
  readonly id: string;
  readonly prompt: string;
  readonly mentions: ComposerPromptHistoryMentions;
}

export interface ComposerPromptHistory {
  readonly entries: ReadonlyArray<ComposerPromptHistoryEntry>;
  readonly earlier: {
    readonly cursor: string;
    readonly load: () => Promise<void>;
  } | null;
}

export interface ComposerPromptHistoryPosition {
  readonly entryId: string;
  readonly recalled: string;
}

function findActive(
  entries: ReadonlyArray<ComposerPromptHistoryEntry>,
  position: ComposerPromptHistoryPosition,
): number {
  const byId = entries.findIndex((entry) => entry.id === position.entryId);
  if (byId >= 0) return byId;
  return entries.findLastIndex((entry) => entry.prompt === position.recalled);
}

interface ComposerPromptHistoryStep {
  readonly position: ComposerPromptHistoryPosition | null;
  readonly prompt: string;
  readonly mentions: ComposerPromptHistoryMentions;
}

export function buildComposerPromptHistoryEntries(
  messages: ReadonlyArray<ComposerPromptHistoryMessage>,
): ComposerPromptHistoryEntry[] {
  const entries: ComposerPromptHistoryEntry[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    // Automations and other agents send user-role messages; recall only what the user typed.
    if (resolveUserMessagePresentation(message).attribution !== null) continue;
    const { prompt, mentions } = recallComposerMessage(message);
    if (prompt.length === 0) continue;
    const entry = { id: message.id, prompt, mentions };
    const previous = entries[entries.length - 1];
    if (previous && previous.prompt === prompt) {
      entries[entries.length - 1] = entry;
      continue;
    }
    entries.push(entry);
  }
  return entries;
}

function recall(entry: ComposerPromptHistoryEntry): ComposerPromptHistoryStep {
  return {
    position: { entryId: entry.id, recalled: entry.prompt },
    prompt: entry.prompt,
    mentions: entry.mentions,
  };
}

export function stepComposerPromptHistory(input: {
  readonly direction: "backward" | "forward";
  readonly entries: ReadonlyArray<ComposerPromptHistoryEntry>;
  readonly position: ComposerPromptHistoryPosition | null;
  readonly currentPrompt: string;
}): ComposerPromptHistoryStep | null {
  const { entries, position, currentPrompt } = input;
  const activeIndex =
    position && position.recalled === currentPrompt ? findActive(entries, position) : -1;

  if (input.direction === "backward") {
    if (activeIndex < 0 && currentPrompt.length > 0) return null;
    const entry = entries[activeIndex < 0 ? entries.length - 1 : activeIndex - 1];
    if (!entry) return null;
    return recall(entry);
  }

  if (activeIndex < 0) return null;
  const entry = entries[activeIndex + 1];
  if (!entry) return { position: null, prompt: "", mentions: NO_MENTIONS };
  return recall(entry);
}
