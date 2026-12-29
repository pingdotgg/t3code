import {
  displayedPlanMarkdown,
  planCodeFenceOpenAfterLine,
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
  for (const [index, line] of lines.entries()) {
    const visible = index !== separatorLine && line.trim().length > 0;
    if (visible && visibleLines >= maxLines) {
      hasMore = true;
      break;
    }
    preview.push(line);
    if (visible) visibleLines += 1;
  }
  while (preview.length > 0 && preview.at(-1)?.trim().length === 0) preview.pop();
  if (preview.length === 0) {
    return proposedPlanTitleMarkdown(planMarkdown) ?? resolve(msg("Plan preview unavailable."));
  }
  if (hasMore) {
    if (preview.some((line) => line.includes("```") || line.includes("~~~"))) {
      const closingFence = planCodeFenceOpenAfterLine(markdown, preview.length - 1);
      if (closingFence !== null) preview.push(closingFence);
    }
    preview.push("", "...");
  }
  return preview.join("\n");
}

/** apps/web normalizePlanMarkdownForExport. */
export const planExportMarkdown = (markdown: string) => `${markdown.trimEnd()}\n`;
