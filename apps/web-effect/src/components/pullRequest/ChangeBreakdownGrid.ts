import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import type { PullRequestChangeBreakdown } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { msg, type M } from "gt-i18n";

import { diffCountsLabel, type DiffLineCounts } from "../../lib/diffStats.ts";

type Breakdown = NonNullable<PullRequestChangeBreakdown>;

const KIND_LABELS = {
  code: msg({ context: "kind of changed file" })`Code`,
  tests: msg({ context: "kind of changed file" })`Tests`,
  mocks: msg({ context: "kind of changed file" })`Mocks`,
  generated: msg({ context: "kind of changed file" })`Generated`,
  docs: msg({ context: "kind of changed file" })`Docs`,
} as const;

const KINDS = ["code", "tests", "mocks", "generated", "docs"] as const;

/** apps/web ChangeBreakdownGrid: changed lines by kind of file, then the total when given. */
export const ChangeBreakdownGrid = <Msg>(
  h: Html.H<Msg>,
  m: M,
  breakdown: Breakdown,
  total?: DiffLineCounts,
) => {
  const row = (label: string, counts: DiffLineCounts) => [
    h.span
      .class("font-sans")
      .children(label, " ", h.span.class("sr-only").children(diffCountsLabel(m, counts))),
    h.span
      .attr("aria-hidden", "true")
      .class("text-right text-diff-addition-foreground")
      .children(`+${formatDiffCount(counts.additions)}`),
    h.span
      .attr("aria-hidden", "true")
      .class("text-right text-diff-deletion")
      .children(`-${formatDiffCount(counts.deletions)}`),
  ];
  return h.div
    .attr("data-change-breakdown", "")
    .class(
      "grid grid-cols-[auto_auto_auto] justify-start gap-x-4 gap-y-1 py-0.5 font-mono tabular-nums",
    )
    .children(
      KINDS.flatMap((kind) => {
        const counts = breakdown[kind];
        return counts.additions === 0 && counts.deletions === 0
          ? []
          : row(m(KIND_LABELS[kind]), counts);
      }),
      total === undefined
        ? null
        : [
            h.div.class("col-span-3 border-t border-border"),
            ...row(m(msg({ context: "sum of changed lines" })`Total`), total),
          ],
    );
};
