import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import type { PullRequestChangeBreakdown } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";

const KIND_LABELS = {
  code: msg("Code", { $context: "kind of changed file" }),
  tests: msg("Tests", { $context: "kind of changed file" }),
  mocks: msg("Mocks", { $context: "kind of changed file" }),
  generated: msg("Generated", { $context: "kind of changed file" }),
  docs: msg("Docs", { $context: "kind of changed file" }),
} satisfies Record<keyof NonNullable<PullRequestChangeBreakdown>, string>;

type DiffTotals = { additions: number; deletions: number };

export function ChangeBreakdownGrid({
  formatCount = formatDiffCount,
  breakdown,
  total,
}: {
  formatCount?: typeof formatDiffCount;
  breakdown: NonNullable<PullRequestChangeBreakdown>;
  total?: DiffTotals;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="grid grid-cols-[auto_auto_auto] justify-start gap-x-4 gap-y-1 py-0.5 font-mono tabular-nums">
      {(Object.keys(KIND_LABELS) as Array<keyof typeof KIND_LABELS>).map((kind) => {
        const { additions, deletions } = breakdown[kind];
        return additions === 0 && deletions === 0 ? null : (
          <BreakdownRow
            formatCount={formatCount}
            key={kind}
            label={m(KIND_LABELS[kind])}
            additions={additions}
            deletions={deletions}
          />
        );
      })}
      {total ? (
        <>
          <div className="col-span-3 border-t border-border" />
          <BreakdownRow
            formatCount={formatCount}
            label={gt("Total", { $context: "sum of changed lines" })}
            additions={total.additions}
            deletions={total.deletions}
          />
        </>
      ) : null}
    </div>
  );
}

function BreakdownRow({
  label,
  additions,
  deletions,
  formatCount,
}: DiffTotals & { label: string; formatCount: typeof formatDiffCount }) {
  const gt = useGT();
  return (
    <>
      <span className="font-sans">
        {label}{" "}
        <span className="sr-only">
          {gt("{additions} additions, {deletions} deletions", { additions, deletions })}
        </span>
      </span>
      <span aria-hidden="true" className="text-right text-diff-addition-foreground">
        +{formatCount(additions)}
      </span>
      <span aria-hidden="true" className="text-right text-diff-deletion">
        -{formatCount(deletions)}
      </span>
    </>
  );
}
