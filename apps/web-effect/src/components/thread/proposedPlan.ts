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

/** apps/web buildProposedPlanMarkdownFilename. */
export function planFileName(markdown: string): string {
  const slug = (proposedPlanTitle(markdown) ?? "plan")
    .toLowerCase()
    .replace(/[`'".,!?()[\]{}]+/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "plan"}.md`;
}

/** apps/web normalizePlanMarkdownForExport. */
export const planExportMarkdown = (markdown: string) => `${markdown.trimEnd()}\n`;
