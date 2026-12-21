import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import type { AssistantCitation } from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  type ComposerContextReferenceOccurrence,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerMathRanges,
  type ComposerInlineToken,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "./markdownMath.ts";

export type ComposerPromptSegment =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "mention";
      path: string;
      source: string;
    }
  | {
      type: "secret";
      name: string;
      source: string;
    }
  | {
      type: "skill";
      name: string;
      source: string;
    }
  | {
      type: "model";
      instanceId: string;
      model: string;
      source: string;
    }
  | {
      type: "bot";
      botId: string;
      botName: string;
      source: string;
    }
  | {
      type: "citation";
      citation: AssistantCitation;
      source: string;
    }
  | {
      type: "context-reference";
      kind: string;
      contextId: string;
      label: string;
      source: string;
    };

type ContextReferences = ReadonlyArray<ComposerContextReferenceOccurrence>;

function rangeIncludesIndex(start: number, end: number, index: number): boolean {
  return start <= index && index < end;
}

function pushTextSegment(segments: ComposerPromptSegment[], text: string): void {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.type === "text") {
    last.text += text;
    return;
  }
  segments.push({ type: "text", text });
}

function forEachPromptTextSlice(
  prompt: string,
  visitor: (text: string, promptOffset: number) => boolean | void,
): boolean {
  return prompt.length > 0 && visitor(prompt, 0) === true;
}

function forEachMentionMatch(
  prompt: string,
  visitor: (
    match: Extract<ComposerInlineToken, { type: "mention" }>,
    promptOffset: number,
  ) => boolean | void,
): boolean {
  return forEachPromptTextSlice(prompt, (text, promptOffset) => {
    for (const match of collectComposerPromptInlineTokens(text)) {
      if (match.type !== "mention") {
        continue;
      }
      if (visitor(match, promptOffset) === true) {
        return true;
      }
    }
    return false;
  });
}

// Like `$skill`, a typed reference waits for whitespace so `gpt-6` cannot chip while typing `gpt-6.1`.
function collectModelTokens(
  text: string,
  inlineTokens: ReadonlyArray<{ start: number; end: number }>,
  references: ContextReferences,
) {
  const mentions = collectComposerModelMentions(text).filter((mention) =>
    /\s/.test(text[mention.end] ?? ""),
  );
  if (mentions.length === 0) return [];
  const taken = [
    ...inlineTokens,
    ...composerMathRanges(text, markdownMathRanges, undefined, references),
  ];
  return mentions
    .filter(
      (mention) => !taken.some((range) => mention.start < range.end && mention.end > range.start),
    )
    .map((mention) => ({ ...mention, type: "model" as const }));
}

const BOT_MENTION_PATTERN = /\[@([^[\]\r\n]{1,200}?) \(botId: ([^\s)\]]{1,200})\)\]/gu;

/** Inline prompt token naming a bot and its exact id so agents can call `t3_bot_message` directly. */
export function formatComposerBotMention(botId: string, botName: string): string {
  const cleanName =
    botName
      .replace(/[[\]\r\n]/g, " ")
      .replace(/\s+/g, " ")
      .trim() || "Bot";
  const cleanId = botId.trim();
  return `[@${cleanName} (botId: ${cleanId})]`;
}

/** Replaces inline `[@<name> (botId: <id>)]` prompt tokens with rendered text or synthetic markers. */
export function replaceComposerBotMentions(
  text: string,
  replacer: (mention: { readonly botId: string; readonly botName: string }) => string,
): string {
  if (!text.includes("(botId:")) return text;
  BOT_MENTION_PATTERN.lastIndex = 0;
  return text.replace(BOT_MENTION_PATTERN, (_source, rawName: string, rawId: string) =>
    replacer({ botId: rawId.trim(), botName: rawName.trim() }),
  );
}

function collectBotMentions(text: string) {
  if (!text.includes("(botId: ")) return [];
  const occurrences: Array<{
    readonly type: "bot";
    readonly botId: string;
    readonly botName: string;
    readonly source: string;
    readonly start: number;
    readonly end: number;
  }> = [];
  for (const match of text.matchAll(BOT_MENTION_PATTERN)) {
    const botName = match[1]!.trim();
    const botId = match[2]!;
    if (botName.length === 0 || botId.length === 0) continue;
    const start = match.index;
    const source = match[0];
    occurrences.push({
      type: "bot",
      botId,
      botName,
      source,
      start,
      end: start + source.length,
    });
  }
  return occurrences;
}

function withPastedSecretFiles(text: string, tokens: ReadonlyArray<ComposerInlineToken>) {
  const files = pastedSecretReferenceFiles(text);
  if (files.length === 0) return tokens;
  return [
    ...tokens.filter(
      (token) => !files.some((file) => token.start < file.end && token.end > file.start),
    ),
    ...files.map((file) => ({
      type: "secret" as const,
      value: file.name,
      source: text.slice(file.start, file.end),
      start: file.start,
      end: file.end,
    })),
  ].sort((left, right) => left.start - right.start);
}

/** `references` must be the context references collected from this exact `text`. */
export function collectComposerPromptInlineTokens(
  text: string,
  references: ContextReferences = collectComposerContextReferences(text),
) {
  const inlineTokens = withPastedSecretFiles(
    text,
    collectComposerInlineTokens(text, {
      findMath: markdownMathRanges,
      contextReferences: references,
    }),
  );
  const models = collectModelTokens(text, inlineTokens, references);
  const tokens =
    models.length === 0
      ? inlineTokens
      : [...inlineTokens, ...models].sort((left, right) => left.start - right.start);
  const citations = collectAssistantCitations(text);
  const bots = collectBotMentions(text);
  if (citations.length === 0 && references.length === 0 && bots.length === 0) return tokens;

  // An unfinished @ mention can otherwise consume the start of a link label.
  const links = [
    ...citations.map((match) => ({ ...match, type: "citation" as const })),
    ...references.map((match) => ({ ...match, type: "context-reference" as const })),
    ...bots,
  ];
  return [
    ...tokens.filter(
      (token) => !links.some((link) => token.start < link.end && token.end > link.start),
    ),
    ...links,
  ].sort((left, right) => left.start - right.start);
}

function splitPromptTextIntoComposerSegments(
  text: string,
  references?: ContextReferences,
): ComposerPromptSegment[] {
  const segments: ComposerPromptSegment[] = [];
  if (!text) {
    return segments;
  }

  const tokenMatches = collectComposerPromptInlineTokens(text, references);
  let cursor = 0;
  for (const match of tokenMatches) {
    if (match.start < cursor) {
      continue;
    }

    if (match.start > cursor) {
      pushTextSegment(segments, text.slice(cursor, match.start));
    }

    if (match.type === "citation") {
      segments.push({ type: "citation", citation: match.citation, source: match.source });
    } else if (match.type === "context-reference") {
      segments.push({
        type: "context-reference",
        kind: match.kind,
        contextId: match.contextId,
        label: match.label,
        source: match.source,
      });
    } else if (match.type === "mention") {
      segments.push({
        type: "mention",
        path: match.value,
        source: match.source,
      });
    } else if (match.type === "model") {
      segments.push({
        type: "model",
        instanceId: match.instanceId,
        model: match.model,
        source: match.source,
      });
    } else if (match.type === "bot") {
      segments.push({
        type: "bot",
        botId: match.botId,
        botName: match.botName,
        source: match.source,
      });
    } else {
      segments.push({ type: match.type, name: match.value, source: match.source });
    }

    cursor = match.end;
  }

  if (cursor < text.length) {
    pushTextSegment(segments, text.slice(cursor));
  }

  return segments;
}

export function selectionTouchesMentionBoundary(
  prompt: string,
  start: number,
  end: number,
): boolean {
  if (!prompt || start >= end) {
    return false;
  }

  return forEachMentionMatch(prompt, (match, promptOffset) => {
    const mentionStart = promptOffset + match.start;
    const mentionEnd = promptOffset + match.end;
    const beforeMentionIndex = mentionStart - 1;
    const afterMentionIndex = mentionEnd;

    if (
      beforeMentionIndex >= 0 &&
      /\s/.test(prompt[beforeMentionIndex] ?? "") &&
      rangeIncludesIndex(start, end, beforeMentionIndex)
    ) {
      return true;
    }

    if (
      afterMentionIndex < prompt.length &&
      /\s/.test(prompt[afterMentionIndex] ?? "") &&
      rangeIncludesIndex(start, end, afterMentionIndex)
    ) {
      return true;
    }
    return false;
  });
}

export function splitPromptIntoComposerSegments(
  prompt: string,
  references?: ContextReferences,
): ComposerPromptSegment[] {
  return splitPromptTextIntoComposerSegments(prompt, references);
}
