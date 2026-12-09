import { part, plural, useGT } from "gt-react";

import type { DailyUpdated } from "../daily/dailySummary.logic";

/**
 * My sprint's and Daily's one-line summaries, as parts the rail's labels and tooltips join
 * with commas, so a screen reader hears a pause, not a dot.
 */
export function useFocusSummaries() {
  const gt = useGT();
  return {
    sprint: ({ items, idle }: { readonly items: number; readonly idle: number }) => [
      gt`${plural({ count: items }, { one: part`${{ count: items }} item`, other: part`${{ count: items }} items` })}`,
      ...(idle > 0 ? [gt`${{ idle }} idle`] : []),
    ],
    daily: (updated: DailyUpdated, blocked: number) => [
      updated.kind === "today"
        ? gt`updated ${{ time: updated.at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) }}`
        : updated.kind === "earlier"
          ? gt`updated ${{ date: updated.at.toLocaleDateString(undefined, { month: "short", day: "numeric" }) }}`
          : updated.kind === "day"
            ? gt`saved for ${{ day: updated.day }}`
            : gt`no update yet`,
      ...(blocked > 0 ? [gt`${{ blocked }} blocked`] : []),
    ],
  };
}

export const summaryLabel = (title: string, parts: ReadonlyArray<string>) =>
  [title, ...parts].join(", ");
