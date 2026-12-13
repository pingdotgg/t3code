import {
  collectComposerModelMentions,
  collectComposerModelMentionsForTrailingRestore,
  isComposerModelMentionConfirmed,
  type CollectComposerModelMentionsOptions,
} from "@t3tools/client-runtime/composer-model-mentions";
import type { AssistantCitation } from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  markdownCodeRanges,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerMathRanges,
  type ComposerInlineToken,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "~/markdown/wordsHast";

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

// Like `$skill`, a typed reference waits for a non-slug delimiter so `gpt-6` cannot chip while typing `gpt-6.1`.
function collectModelTokens(
  text: string,
  inlineTokens: ReadonlyArray<ComposerInlineToken>,
  options?: CollectComposerModelMentionsOptions,
) {
  const mentions = collectComposerModelMentions(text, options).filter((mention) =>
    isComposerModelMentionConfirmed(text, mention),
  );
  if (mentions.length === 0) return [];
  const taken = [
    ...inlineTokens,
    ...composerMathRanges(text, markdownMathRanges),
    ...markdownCodeRanges(text),
  ];
  return mentions
    .filter(
      (mention) => !taken.some((range) => mention.start < range.end && mention.end > range.start),
    )
    .map((mention) => ({ ...mention, type: "model" as const }));
}

export function collectComposerPromptInlineTokens(
  text: string,
  options?: CollectComposerModelMentionsOptions,
) {
  const inlineTokens = collectComposerInlineTokens(text, { findMath: markdownMathRanges });
  const models = collectModelTokens(text, inlineTokens, options);
  const tokens =
    models.length === 0
      ? inlineTokens
      : [...inlineTokens, ...models].sort((left, right) => left.start - right.start);
  const citations = collectAssistantCitations(text);
  const references = collectComposerContextReferences(text);
  if (citations.length === 0 && references.length === 0) return tokens;

  // An unfinished @ mention can otherwise consume the start of a link label.
  const links = [
    ...citations.map((match) => ({ ...match, type: "citation" as const })),
    ...references.map((match) => ({ ...match, type: "context-reference" as const })),
  ];
  return [
    ...tokens.filter(
      (token) => !links.some((link) => token.start < link.end && token.end > link.start),
    ),
    ...links,
  ].sort((left, right) => left.start - right.start);
}

/** Confirmed token ranges for `restoreTrailingTokenSpace`. */
export function collectComposerPromptTrailingRestoreTokens(
  text: string,
  options?: CollectComposerModelMentionsOptions & { readonly originalPrompt?: string },
): ReadonlyArray<{ readonly start: number; readonly end: number }> {
  const inlineTokens = collectComposerInlineTokens(text, { findMath: markdownMathRanges });
  const citations = collectAssistantCitations(text);
  const references = collectComposerContextReferences(text);
  const taken = [
    ...inlineTokens,
    ...composerMathRanges(text, markdownMathRanges),
    ...citations,
    ...references,
  ];
  const models = collectComposerModelMentionsForTrailingRestore(text, options).filter(
    // The space probed by restoreTrailingTokenSpace must not confirm an unfinished stashed model.
    (mention) =>
      (options?.originalPrompt === undefined ||
        isComposerModelMentionConfirmed(options.originalPrompt, mention)) &&
      !taken.some((range) => mention.start < range.end && mention.end > range.start),
  );
  return [...inlineTokens, ...models, ...citations, ...references];
}

function splitPromptTextIntoComposerSegments(
  text: string,
  options?: CollectComposerModelMentionsOptions,
): ComposerPromptSegment[] {
  const segments: ComposerPromptSegment[] = [];
  if (!text) {
    return segments;
  }

  const tokenMatches = collectComposerPromptInlineTokens(text, options);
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
    } else {
      segments.push({ type: "skill", name: match.value, source: match.source });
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
  options?: CollectComposerModelMentionsOptions,
): ComposerPromptSegment[] {
  return splitPromptTextIntoComposerSegments(prompt, options);
}
