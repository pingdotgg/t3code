import "./composer-markdown-math";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import type { ComposerTaskCommand } from "./components/chat/composerTaskCommand";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { composerRequiresModifier } from "@t3tools/client-runtime/composer-shortcut-context";
import type { ComposerPathSearchTarget } from "@t3tools/client-runtime/state/threads";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import type { ComposerContextReferenceOccurrence } from "@t3tools/shared/composerContextReferences";
import { detectComposerTrigger, type ComposerTrigger } from "@t3tools/shared/composerTrigger";
import {
  splitPromptIntoComposerSegments,
  type ComposerPromptSegment,
} from "@t3tools/client-runtime/composer-editor/mentions";

import {
  resolveShortcutCommand,
  type ShortcutEventLike,
  type ShortcutMatchContext,
} from "./keybindings";

export {
  detectComposerTrigger,
  type ComposerTrigger,
  type ComposerTriggerKind,
} from "@t3tools/shared/composerTrigger";
export type ComposerSlashCommand =
  | "model"
  | "secret"
  | "side"
  | "btw"
  | "clear"
  | "fork"
  | ComposerTaskCommand
  | "wrapped";
export type ComposerSubmissionIntent =
  | "foreground"
  | "background"
  | "next"
  | "alternate"
  | "fastest";

export function fastestSendModifiers(
  event: Pick<ShortcutEventLike, "shiftKey" | "ctrlKey" | "metaKey" | "altKey">,
  platform: string,
) {
  return (
    event.shiftKey &&
    !event.altKey &&
    (isMacPlatform(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
  );
}

/** Past a space, an `@` search that no name fits may be prose, so it shows no menu and owns no keys. */
export function isComposerMenuShown(trigger: ComposerTrigger | null, itemCount: number): boolean {
  return (
    trigger !== null && (itemCount > 0 || trigger.kind !== "path" || !/\s/u.test(trigger.query))
  );
}

export function isPathSuggestionCurrent(
  searchTarget: ComposerPathSearchTarget,
  trigger: ComposerTrigger | null,
  environmentId: EnvironmentId | null,
  cwd: string | null,
) {
  return (
    trigger?.kind === "path" &&
    searchTarget.environmentId === environmentId &&
    searchTarget.cwd === cwd &&
    // Past a space the menu only offers names that contain the query, whichever search found them.
    (searchTarget.query === trigger.query.trim() || /\s/u.test(trigger.query))
  );
}

export function formatAssistantCitationForComposer(citation: AssistantCitation, comment = "") {
  return `${serializeAssistantCitation(withAssistantCitationComment(citation, comment))} `;
}

export { composerRequiresModifier };

/**
 * What else a send-and-next chord means in the same thread. A key bound only to send-and-next
 * means nothing else and always leaves.
 */
export function sendAndNextChordMeanings(
  input: Parameters<typeof composerSubmissionIntentForKey>[0],
): { readonly sendsQueuedMessage: boolean; readonly followsUp: boolean } {
  const sendsQueuedMessage =
    resolveShortcutCommand(input.event, input.keybindings, {
      ...(input.platform === undefined ? {} : { platform: input.platform }),
      // The queued row resolves the chord it shows with this same context. Left out, editableFocus
      // would be read from the focused composer.
      context: { terminalFocus: false, editableFocus: false },
    }) === "thread.steerQueuedMessage";
  return {
    sendsQueuedMessage,
    followsUp:
      sendsQueuedMessage ||
      composerSubmissionIntentForKey({ ...input, isRunning: true }) === "alternate",
  };
}

export function composerSubmissionIntentForKey(input: {
  event: ShortcutEventLike & { isComposing?: boolean; keyCode?: number; repeat?: boolean };
  keybindings: ResolvedKeybindingsConfig;
  /** The when-clause context ChatView's shortcut listeners see, so both resolve Enter alike. */
  context: Partial<ShortcutMatchContext> | (() => Partial<ShortcutMatchContext>);
  platform?: string;
  isSoftwareKeyboardOpen: boolean;
  /** Whether the client can show a software keyboard at all, open or not. */
  hasSoftwareKeyboard: boolean;
  isDraftThread: boolean;
  isRunning?: boolean;
  sendShortcut?: ClientSettings["sendShortcut"];
  prompt?: string;
}): ComposerSubmissionIntent | null {
  const { event } = input;
  if (event.isComposing || event.keyCode === 229 || event.repeat) return null;
  // A software keyboard's Enter has no physical key behind it, so its `code` is empty. Android
  // resizes both viewports for the keyboard, which the viewport check reads as a window resize.
  // Dictation and macro tools on a computer inject Enter with an empty `code` too, and theirs sends.
  const isSoftwareKeyboardEnter =
    input.isSoftwareKeyboardOpen || (input.hasSoftwareKeyboard && event.code === "");
  if (isSoftwareKeyboardEnter && event.key === "Enter" && !event.metaKey && !event.ctrlKey)
    return null;
  const command = resolveShortcutCommand(event, input.keybindings, {
    ...(input.platform === undefined ? {} : { platform: input.platform }),
    ...(event.key === "Enter"
      ? {}
      : {
          matchCommand: (candidate) =>
            candidate === "composer.sendAlternate" ||
            candidate === "composer.sendFastest" ||
            candidate === "composer.sendBackground" ||
            candidate === "composer.sendAndNewThread" ||
            candidate === "composer.sendAndNextThread",
        }),
    readContext: () => ({
      ...(typeof input.context === "function" ? input.context() : input.context),
      composerFocus: true,
      editableFocus: true,
      draftThreadRoute: input.isDraftThread,
      turnRunning: input.isRunning === true,
      composerRequiresModifier: composerRequiresModifier(input.sendShortcut, input.prompt ?? ""),
    }),
  });
  if (command === "composer.sendAlternate" && input.isRunning) return "alternate";
  if (command === "composer.sendFastest") return "fastest";
  if (command === "composer.sendBackground" && input.isDraftThread) return "background";
  if (command === "composer.sendAndNewThread" && !input.isDraftThread) return "background";
  if (command === "composer.sendAndNextThread" && !input.isDraftThread) return "next";
  // `useChatShortcuts` consumes `thread.steerQueuedMessage` whenever a queued message exists,
  // so reaching here means the queue is empty.
  if (
    (command !== null && command !== "thread.steerQueuedMessage") ||
    event.key !== "Enter" ||
    event.shiftKey ||
    event.altKey
  )
    return null;
  if (
    composerRequiresModifier(input.sendShortcut, input.prompt ?? "") &&
    !event.metaKey &&
    !event.ctrlKey
  )
    return null;
  return "foreground";
}

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

export function expandCollapsedComposerCursor(
  text: string,
  cursorInput: number,
  literalText = false,
): number {
  if (literalText) return clampCursor(text, cursorInput);
  const collapsedCursor = clampCursor(text, cursorInput);
  const segments = splitPromptIntoComposerSegments(text);
  if (segments.length === 0) {
    return collapsedCursor;
  }

  let remaining = collapsedCursor;
  let expandedCursor = 0;

  for (const segment of segments) {
    if (segment.type !== "text") {
      const expandedLength = segment.source.length;
      if (remaining <= 1) {
        return expandedCursor + (remaining === 0 ? 0 : expandedLength);
      }
      remaining -= 1;
      expandedCursor += expandedLength;
      continue;
    }

    const segmentLength = segment.text.length;
    if (remaining <= segmentLength) {
      return expandedCursor + remaining;
    }
    remaining -= segmentLength;
    expandedCursor += segmentLength;
  }

  return expandedCursor;
}

function collapsedSegmentLength(segment: ComposerPromptSegment): number {
  if (segment.type === "text") {
    return segment.text.length;
  }
  return 1;
}

function clampCollapsedComposerCursorForSegments(
  segments: ReadonlyArray<ComposerPromptSegment>,
  cursorInput: number,
): number {
  const collapsedLength = segments.reduce(
    (total, segment) => total + collapsedSegmentLength(segment),
    0,
  );
  if (!Number.isFinite(cursorInput)) {
    return collapsedLength;
  }
  return Math.max(0, Math.min(collapsedLength, Math.floor(cursorInput)));
}

export function clampCollapsedComposerCursor(
  text: string,
  cursorInput: number,
  literalText = false,
): number {
  if (literalText) return clampCursor(text, cursorInput);
  return clampCollapsedComposerCursorForSegments(
    splitPromptIntoComposerSegments(text),
    cursorInput,
  );
}

export function collapseExpandedComposerCursor(
  text: string,
  cursorInput: number,
  literalText = false,
  contextReferences?: ReadonlyArray<ComposerContextReferenceOccurrence>,
): number {
  if (literalText) return clampCursor(text, cursorInput);
  const expandedCursor = clampCursor(text, cursorInput);
  const segments = splitPromptIntoComposerSegments(text, contextReferences);
  if (segments.length === 0) {
    return expandedCursor;
  }

  let remaining = expandedCursor;
  let collapsedCursor = 0;

  for (const segment of segments) {
    if (segment.type !== "text") {
      const expandedLength = segment.source.length;
      if (remaining === 0) {
        return collapsedCursor;
      }
      if (remaining <= expandedLength) {
        return collapsedCursor + 1;
      }
      remaining -= expandedLength;
      collapsedCursor += 1;
      continue;
    }

    const segmentLength = segment.text.length;
    if (remaining <= segmentLength) {
      return collapsedCursor + remaining;
    }
    remaining -= segmentLength;
    collapsedCursor += segmentLength;
  }

  return collapsedCursor;
}

export function pastedPathQueryLength(
  lineBefore: string,
  pasted: string,
  pathQueryActive = true,
): number {
  if (!pathQueryActive) return 0;
  if (detectComposerTrigger(lineBefore, lineBefore.length)?.kind !== "path") return 0;
  return /^\S*/.exec(pasted)![0].length;
}

export function composerStateAtPromptEnd(
  text: string,
  literalText = false,
): {
  cursor: number;
  trigger: ComposerTrigger | null;
} {
  const cursor = collapseExpandedComposerCursor(text, text.length, literalText);
  return {
    cursor,
    trigger: literalText ? null : detectComposerTrigger(text, text.length),
  };
}

/**
 * A replacement ending in a space swallows one space already after the range, so inserting
 * `@file ` before existing text does not leave a double space.
 */
export function extendReplacementRangeForTrailingSpace(
  text: string,
  rangeEnd: number,
  replacement: string,
): number {
  if (!replacement.endsWith(" ")) {
    return rangeEnd;
  }
  return text[rangeEnd] === " " ? rangeEnd + 1 : rangeEnd;
}

export { replaceTextRange } from "@t3tools/shared/composerTrigger";
