import { foldLatinLowercase } from "@t3tools/shared/path";
import {
  displayedPlanMarkdown,
  planCodeFenceOpenAfterLine,
  proposedPlanTitle,
  proposedPlanTitleMarkdown,
} from "@t3tools/shared/proposedPlanText";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

export function buildCollapsedProposedPlanPreviewMarkdown(
  planMarkdown: string,
  options?: {
    maxLines?: number;
  },
  resolve: MessageResolver = mSource,
): string {
  const maxLines = options?.maxLines ?? 8;
  const { markdown, separatorLine } = displayedPlanMarkdown(planMarkdown);
  const lines = markdown.split(/\r?\n/);
  const previewLines: string[] = [];
  let visibleLineCount = 0;
  let hasMoreContent = false;

  for (const [index, line] of lines.entries()) {
    const isVisibleLine = index !== separatorLine && line.trim().length > 0;
    if (isVisibleLine && visibleLineCount >= maxLines) {
      hasMoreContent = true;
      break;
    }
    previewLines.push(line);
    if (isVisibleLine) {
      visibleLineCount += 1;
    }
  }

  while (previewLines.length > 0 && previewLines.at(-1)?.trim().length === 0) {
    previewLines.pop();
  }

  if (previewLines.length === 0) {
    return proposedPlanTitleMarkdown(planMarkdown) ?? resolve(msg("Plan preview unavailable."));
  }

  if (hasMoreContent) {
    if (previewLines.some((line) => line.includes("```") || line.includes("~~~"))) {
      const closingFence = planCodeFenceOpenAfterLine(markdown, previewLines.length - 1);
      if (closingFence !== null) previewLines.push(closingFence);
    }
    previewLines.push("", "...");
  }

  return previewLines.join("\n");
}

// Leaves room for ".md" and a browser's " (1)" within a 255-byte file name limit.
const MAX_PLAN_FILE_SEGMENT_BYTES = 240;

function truncateUtf8(input: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of input) {
    const codePoint = char.codePointAt(0) ?? 0;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return input.slice(0, end);
}

function sanitizePlanFileSegment(input: string): string {
  const slug = foldLatinLowercase(input)
    .replace(/[`'".,!?()[\]{}\p{Cf}\p{Me}\p{Variation_Selector}]+/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+/, "");
  const sanitized = truncateUtf8(slug, MAX_PLAN_FILE_SEGMENT_BYTES).replace(/-+$/, "");
  // Windows reserves device names even when followed by .md.
  if (/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/.test(sanitized)) return `${sanitized}-plan`;
  return sanitized.length > 0 ? sanitized : "plan";
}

export const PLAN_IMPLEMENTATION_PROMPT_PREFIX = "PLEASE IMPLEMENT THIS PLAN:\n";

export function buildPlanImplementationPrompt(planMarkdown: string): string {
  return `${PLAN_IMPLEMENTATION_PROMPT_PREFIX}${planMarkdown.trim()}`;
}

export function resolvePlanFollowUpSubmission(input: { draftText: string; planMarkdown: string }): {
  text: string;
  interactionMode: "default" | "plan";
} {
  const trimmedDraftText = input.draftText.trim();
  if (trimmedDraftText.length > 0) {
    return {
      text: trimmedDraftText,
      interactionMode: "plan",
    };
  }

  return {
    text: buildPlanImplementationPrompt(input.planMarkdown),
    interactionMode: "default",
  };
}

export function buildPlanImplementationThreadTitle(
  planMarkdown: string,
  resolve: MessageResolver = mSource,
): string {
  const title = proposedPlanTitle(planMarkdown);
  if (!title) {
    return resolve(msg("Implement plan"));
  }
  return resolve(msg`Implement ${{ title }}`);
}

export function buildProposedPlanMarkdownFilename(planMarkdown: string): string {
  const title = proposedPlanTitle(planMarkdown);
  return `${sanitizePlanFileSegment(title ?? "plan")}.md`;
}

export function normalizePlanMarkdownForExport(planMarkdown: string): string {
  return `${planMarkdown.trimEnd()}\n`;
}

export function downloadPlanAsTextFile(filename: string, contents: string): void {
  const blob = new Blob([contents], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}
