import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import type { PullRequestChangeBreakdown } from "@t3tools/contracts";
import { msg, useGT, useMessages, type Msg } from "gt-react";

const KIND_LABELS = {
  code: msg({ context: "kind of changed file" })`Code`,
  tests: msg({ context: "kind of changed file" })`Tests`,
  mocks: msg({ context: "kind of changed file" })`Mocks`,
  generated: msg({ context: "kind of changed file" })`Generated`,
  docs: msg({ context: "kind of changed file" })`Docs`,
} satisfies Record<keyof NonNullable<PullRequestChangeBreakdown>, string | Msg>;

type DiffTotals = { additions: number; deletions: number };

export function ChangeBreakdownGrid({
  breakdown,
  total,
  excludeTestFiles = false,
}: {
  breakdown: NonNullable<PullRequestChangeBreakdown>;
  total?: DiffTotals;
  excludeTestFiles?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="grid grid-cols-[auto_auto_auto] justify-start gap-x-4 gap-y-1 py-0.5 font-mono tabular-nums">
      {(Object.keys(KIND_LABELS) as Array<keyof typeof KIND_LABELS>).map((kind) => {
        if (excludeTestFiles && (kind === "tests" || kind === "mocks")) return null;
        const { additions, deletions } = breakdown[kind];
        return additions === 0 && deletions === 0 ? null : (
          <BreakdownRow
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
            label={
              excludeTestFiles
                ? gt`Total without test files`
                : gt({ context: "sum of changed lines" })`Total`
            }
            additions={total.additions}
            deletions={total.deletions}
          />
        </>
      ) : null}
    </div>
  );
}

function BreakdownRow({ label, additions, deletions }: DiffTotals & { label: string }) {
  const gt = useGT();
  return (
    <>
      <span className="font-sans">
        {label}{" "}
        <span className="sr-only">{gt`${{ additions }} additions, ${{ deletions }} deletions`}</span>
      </span>
      <span aria-hidden="true" className="text-right text-diff-addition-foreground">
        +{formatDiffCount(additions)}
      </span>
      <span aria-hidden="true" className="text-right text-diff-deletion">
        -{formatDiffCount(deletions)}
      </span>
    </>
  );
}
