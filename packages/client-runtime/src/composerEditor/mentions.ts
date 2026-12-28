import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import { pastedSecretReferences } from "@t3tools/client-runtime/secret-request";
import { extractReferences } from "@t3tools/shared/pipelineReferences";
import type { PipelineReferenceKind } from "@t3tools/contracts/pipelineKnowledge";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  type ComposerContextReferenceOccurrence,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerMathRanges,
  excludeOverlappingRanges,
  type ComposerInlineToken,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "./markdownMath.ts";

export type ComposerPromptSegment =
  | {
      type: "pipeline-reference";
      label: string;
      uri: string;
      kind: PipelineReferenceKind;
      source: string;
    }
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
  return excludeOverlappingRanges(mentions, taken).map((mention) => ({
    ...mention,
    type: "model" as const,
  }));
}

function withPastedSecretFiles(text: string, tokens: ReadonlyArray<ComposerInlineToken>) {
  const files = pastedSecretReferences(text);
  if (files.length === 0) return tokens;
  return [
    ...excludeOverlappingRanges(tokens, files),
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
  const pipeline = extractReferences(text);
  if (citations.length === 0 && references.length === 0 && pipeline.length === 0) return tokens;

  // An unfinished @ mention can otherwise consume the start of a link label.
  const links = [
    ...pipeline.map(({ label, ref, start, end }) => ({
      type: "pipeline-reference" as const,
      label,
      kind: ref.kind,
      uri: ref.uri,
      start,
      end,
      source: text.slice(start, end),
    })),
    ...citations.map((match) => ({ ...match, type: "citation" as const })),
    ...references.map((match) => ({ ...match, type: "context-reference" as const })),
  ];
  return [...excludeOverlappingRanges(tokens, links), ...links].sort(
    (left, right) => left.start - right.start,
  );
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

    if (match.type === "pipeline-reference") {
      const { type, kind, label, source, uri } = match;
      segments.push({ type, kind, label, source, uri });
    } else if (match.type === "citation") {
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
