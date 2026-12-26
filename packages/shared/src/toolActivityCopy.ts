import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  classifyToolActivity,
  describeDynamicToolTitle,
  dynamicToolTargetTitle,
  searchToolLabelParts,
} from "./toolActivity.ts";

/** @public */
export function dynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
  resolve: M = mSource,
): string | undefined {
  const title = describeDynamicToolTitle(toolName, input, retainedTitle);
  switch (title?.kind) {
    case undefined: {
      if (!toolName) return undefined;
      const untitled = !retainedTitle?.trim() || retainedTitle === toolName;
      if (untitled && classifyToolActivity({ data: { toolName } }) === "search") {
        const search = formatSearchToolLabel({ input }, resolve);
        if (search) return search;
      }
      // Keep identifiers verbatim even before the first arguments arrive.
      return (
        dynamicToolTargetTitle(toolName, input, retainedTitle) ??
        (untitled && toolName.includes("_") ? toolName : undefined)
      );
    }
    case "title":
      return title.title;
    case "computer-use":
      return resolve(msg("Computer use"));
    case "run-javascript":
      return resolve(msg("Run JavaScript"));
    case "skill":
      return resolve(msg`Skill: ${{ name: title.name }}`);
  }
}

/** @public */
export function formatSearchToolLabel(
  data: Record<string, unknown> | undefined,
  resolve: M = mSource,
): string | undefined {
  const { query, glob, target } = searchToolLabelParts(data);
  const scope = target ?? glob;
  if (query && scope) return resolve(msg`Searched ${{ query }} in ${{ target: scope }}`);
  if (glob && target) return resolve(msg`Searched files ${{ glob }} in ${{ target }}`);
  if (glob) return resolve(msg`Searched files ${{ glob }}`);
  if (query) return resolve(msg`Searched ${{ query }}`);
  if (target) return resolve(msg`Searched in ${{ target }}`);
  return undefined;
}

/** @public */
export function formatReadToolLabel(path: string, extraCount = 0, resolve: M = mSource): string {
  const trimmed = path.trim();
  if (!trimmed) {
    return extraCount > 0
      ? resolve(msg`Read file +${{ count: extraCount }} more`)
      : resolve(msg("Read file"));
  }
  return extraCount > 0
    ? resolve(msg`Read ${{ path: trimmed }} +${{ count: extraCount }} more`)
    : resolve(msg`Read ${{ path: trimmed }}`);
}
