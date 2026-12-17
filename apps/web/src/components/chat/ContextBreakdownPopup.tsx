import { T, useGT } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import {
  contextRows,
  type ContextCategory,
  type ContextRow,
  type FileReadCount,
} from "./contextBreakdown.logic";

const BAR_CELLS = 100;

const KIND_CELL_CLASS: Record<ContextRow["kind"], string> = {
  used: "bg-foreground",
  buffer: "bg-foreground/40",
  free: "bg-foreground/10",
  deferred: "bg-transparent",
};

function barCells(rows: readonly ContextRow[], maxTokens: number): ContextRow["kind"][] {
  const cells: ContextRow["kind"][] = [];
  let cumulative = 0;
  for (const row of rows) {
    if (row.kind === "deferred") continue;
    cumulative += row.tokens;
    const end = Math.min(BAR_CELLS, Math.round((cumulative / maxTokens) * BAR_CELLS));
    while (cells.length < end) cells.push(row.kind);
  }
  return cells;
}

function UsageBar({ cells }: { cells: readonly ContextRow["kind"][] }) {
  return (
    <div className="grid grid-cols-[repeat(25,minmax(0,1fr))] gap-px" aria-hidden="true">
      {Array.from({ length: BAR_CELLS }, (_, index) => (
        <span
          key={index}
          className={cn(
            "aspect-square",
            cells[index] ? KIND_CELL_CLASS[cells[index]] : "bg-foreground/5",
          )}
        />
      ))}
    </div>
  );
}

export function ContextBreakdownPopup({
  usedTokens,
  maxTokens,
  categories,
  autoCompactThreshold,
  fileReads,
}: {
  usedTokens: number;
  maxTokens: number;
  categories: readonly ContextCategory[] | null;
  autoCompactThreshold: number | null;
  fileReads: readonly FileReadCount[];
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const percentFormat = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const rows = categories === null ? null : contextRows(categories, maxTokens);
  const shownRows = rows?.filter((row) => row.kind !== "deferred") ?? [];
  const deferredRows = rows?.filter((row) => row.kind === "deferred") ?? [];
  const cells =
    rows === null
      ? Array.from(
          { length: Math.round((usedTokens / maxTokens) * BAR_CELLS) },
          () => "used" as const,
        )
      : barCells(rows, maxTokens);
  const tokens = (value: number) => formatContextWindowTokens(value, locale);

  return (
    <div className="flex w-72 flex-col gap-3 text-xs" data-context-breakdown>
      <div className="flex items-baseline justify-between">
        <span className="font-medium text-sm">{gt`Context`}</span>
        <span className="tabular-nums text-muted-foreground">
          {gt`${{ used: tokens(usedTokens) }} / ${{ max: tokens(maxTokens) }}`}
        </span>
      </div>
      <UsageBar cells={cells} />
      {rows === null ? (
        <span className="text-muted-foreground">
          <T>Breakdown not available for this provider</T>
        </span>
      ) : (
        <div className="flex flex-col gap-1">
          {shownRows.map((row) => (
            <div key={row.id} className="flex items-center gap-2">
              <span
                className={cn("size-2 shrink-0", KIND_CELL_CLASS[row.kind])}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">{row.name}</span>
              <span className="tabular-nums text-muted-foreground">{tokens(row.tokens)}</span>
              <span className="w-12 text-right tabular-nums text-muted-foreground">
                {row.percent === null ? "–" : `${percentFormat.format(row.percent)}%`}
              </span>
            </div>
          ))}
          {deferredRows.length > 0 ? (
            <>
              <span className="mt-1 text-muted-foreground">{gt`Loaded on demand`}</span>
              {deferredRows.map((row) => (
                <div key={row.id} className="flex items-center gap-2 text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">{row.name}</span>
                  <span className="tabular-nums">{tokens(row.tokens)}</span>
                  <span className="w-12 text-right">–</span>
                </div>
              ))}
            </>
          ) : null}
        </div>
      )}
      {autoCompactThreshold !== null ? (
        <span className="text-muted-foreground">
          {gt`Auto-compact at ${{ tokens: tokens(autoCompactThreshold) }}`}
        </span>
      ) : null}
      {fileReads.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="font-medium">{gt`Files read`}</span>
          <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
            {fileReads.map(({ path, count }) => (
              <div key={path} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono">{path}</span>
                {count >= 2 ? (
                  <span className="shrink-0 text-foreground">{gt`read ${{ count }} times`}</span>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
