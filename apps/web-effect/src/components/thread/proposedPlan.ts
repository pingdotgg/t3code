import { foldSearchText } from "@t3tools/shared/path";
import {
  displayedPlanMarkdown,
  proposedPlanTitle,
  proposedPlanTitleMarkdown,
} from "@t3tools/shared/proposedPlanText";
import { msg, type M } from "gt-i18n";

/** apps/web proposedPlan buildCollapsedProposedPlanPreviewMarkdown: the plan's first lines. */
export function collapsedPlanPreview(planMarkdown: string, maxLines: number, resolve: M): string {
  const { markdown, separatorLine } = displayedPlanMarkdown(planMarkdown);
  const lines = markdown.split(/\r?\n/);
  const preview: Array<string> = [];
  let visibleLines = 0;
  let hasMore = false;
  let openFence: { marker: string; indent: string } | null = null;
  for (const [index, line] of lines.entries()) {
    const visible = index !== separatorLine && line.trim().length > 0;
    if (visible && visibleLines >= maxLines) {
      hasMore = true;
      break;
    }
    preview.push(line);
    if (visible) visibleLines += 1;
    const match = /^( {0,3})(?:(`{3,})[^`]*|(~{3,}).*)$/s.exec(line);
    const fence = match?.[2] ?? match?.[3];
    if (match === null || fence === undefined) continue;
    if (openFence === null) {
      openFence = { marker: fence, indent: match[1] ?? "" };
    } else if (
      fence[0] === openFence.marker[0] &&
      fence.length >= openFence.marker.length &&
      line.trim() === fence
    ) {
      openFence = null;
    }
  }
  while (preview.length > 0 && preview.at(-1)?.trim().length === 0) preview.pop();
  if (preview.length === 0) {
    return proposedPlanTitleMarkdown(planMarkdown) ?? resolve(msg("Plan preview unavailable."));
  }
  if (openFence !== null) preview.push(openFence.indent + openFence.marker);
  if (hasMore) preview.push("", "...");
  return preview.join("\n");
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

/** apps/web buildProposedPlanMarkdownFilename. */
export function planFileName(markdown: string): string {
  const slug = foldSearchText(proposedPlanTitle(markdown) ?? "plan")
    .replace(/[`'".,!?()[\]{}\p{Cf}\p{Me}\p{Variation_Selector}]+/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+/, "");
  const sanitized = truncateUtf8(slug, MAX_PLAN_FILE_SEGMENT_BYTES).replace(/-+$/, "");
  return `${sanitized || "plan"}.md`;
}

/** apps/web normalizePlanMarkdownForExport. */
export const planExportMarkdown = (markdown: string) => `${markdown.trimEnd()}\n`;
