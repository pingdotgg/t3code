import { formatPercent } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, Var } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import type { SandboxUsageSummary as SandboxUsageSummaryData } from "~/state/sandbox.logic";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MAX_BREAKDOWN_ROWS = 5;

const COLOR_YOUR_AWAKE = "var(--color-success)";
const COLOR_YOUR_ASLEEP = "var(--color-warning)";
const COLOR_OTHERS_AWAKE = "var(--color-info)";
const COLOR_OTHERS_ASLEEP = "color-mix(in oklab, var(--color-muted-foreground) 35%, transparent)";

interface BreakdownRowItem {
  readonly key: string;
  readonly label: ReactNode;
  readonly ariaLabel: string;
  readonly badge?: ReactNode;
  readonly awake: number;
  readonly asleep: number;
  readonly total: number;
  readonly awakeColor: string;
  readonly asleepColor: string;
}

function summarizeOverflow<
  T extends { readonly awake: number; readonly asleep: number; readonly total: number },
>(
  rows: ReadonlyArray<T>,
): {
  readonly head: ReadonlyArray<T>;
  readonly overflow: {
    readonly hiddenCount: number;
    readonly awake: number;
    readonly asleep: number;
    readonly total: number;
  } | null;
} {
  if (rows.length <= MAX_BREAKDOWN_ROWS) {
    return { head: rows, overflow: null };
  }
  const head = rows.slice(0, MAX_BREAKDOWN_ROWS - 1);
  const tail = rows.slice(MAX_BREAKDOWN_ROWS - 1);
  let awake = 0;
  let asleep = 0;
  let total = 0;
  for (const row of tail) {
    awake += row.awake;
    asleep += row.asleep;
    total += row.total;
  }
  return {
    head,
    overflow: { hiddenCount: tail.length, awake, asleep, total },
  };
}

function BreakdownCountText({
  awake,
  asleep,
}: {
  readonly awake: number;
  readonly asleep: number;
}) {
  if (awake > 0 && asleep > 0) {
    return (
      <T>
        <Var>{awake}</Var> awake · <Var>{asleep}</Var> asleep
      </T>
    );
  }
  if (awake > 0) {
    return (
      <T>
        <Var>{awake}</Var> awake
      </T>
    );
  }
  return (
    <T>
      <Var>{asleep}</Var> asleep
    </T>
  );
}

function BreakdownSection({
  title,
  listAriaLabel,
  rows,
}: {
  readonly title: ReactNode;
  readonly listAriaLabel: string;
  readonly rows: ReadonlyArray<BreakdownRowItem>;
}) {
  const gt = useGT();
  const maxTotal = Math.max(1, ...rows.map((row) => row.total));

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="font-medium text-2xs text-muted-foreground">{title}</div>
      <ul aria-label={listAriaLabel} className="flex flex-col gap-1.5">
        {rows.map((row) => {
          const widthPercent = (row.total / maxTotal) * 100;
          return (
            <li key={row.key} className="flex min-w-0 items-center gap-2.5 text-xs">
              <div className="flex w-32 shrink-0 items-center gap-1.5 min-w-0">
                <span className="truncate text-foreground">{row.label}</span>
                {row.badge}
              </div>
              <div
                aria-hidden="true"
                className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted/50"
              >
                <div
                  className="flex h-full gap-0.5 overflow-hidden rounded-full"
                  style={{ width: `${widthPercent}%` }}
                >
                  {row.awake > 0 ? (
                    <SharedTooltipTrigger
                      render={
                        <div
                          className="h-full min-w-1 rounded-xs first:rounded-l-full last:rounded-r-full"
                          style={{ flex: `${row.awake} 1 0`, backgroundColor: row.awakeColor }}
                        />
                      }
                      label={gt`${{ name: row.ariaLabel }} · ${{ count: row.awake }} awake`}
                    />
                  ) : null}
                  {row.asleep > 0 ? (
                    <SharedTooltipTrigger
                      render={
                        <div
                          className="h-full min-w-1 rounded-xs first:rounded-l-full last:rounded-r-full"
                          style={{ flex: `${row.asleep} 1 0`, backgroundColor: row.asleepColor }}
                        />
                      }
                      label={gt`${{ name: row.ariaLabel }} · ${{ count: row.asleep }} asleep`}
                    />
                  ) : null}
                </div>
              </div>
              <span className="shrink-0 text-right text-2xs text-muted-foreground tabular-nums">
                <BreakdownCountText awake={row.awake} asleep={row.asleep} />
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function SandboxUsageSummary({
  summary,
  mode,
}: {
  readonly summary: SandboxUsageSummaryData;
  readonly mode: "page" | "panel";
}) {
  const gt = useGT();
  const locale = useLocale();

  if (summary.all.total === 0) {
    return null;
  }

  const showOwnershipSplit = summary.hasKnownOwner && summary.hasOwnedSandboxes;
  const shareSegments = (
    showOwnershipSplit && summary.hasOtherOwners
      ? [
          {
            key: "your-awake",
            label: gt`Your awake`,
            value: summary.yours.awake,
            color: COLOR_YOUR_AWAKE,
          },
          {
            key: "your-asleep",
            label: gt`Your sleeping`,
            value: summary.yours.asleep,
            color: COLOR_YOUR_ASLEEP,
          },
          {
            key: "others-awake",
            label: gt`Others awake`,
            value: summary.others.awake,
            color: COLOR_OTHERS_AWAKE,
          },
          {
            key: "others-asleep",
            label: gt`Others sleeping`,
            value: summary.others.asleep,
            color: COLOR_OTHERS_ASLEEP,
          },
        ]
      : [
          {
            key: "awake",
            label: gt`Awake`,
            value: summary.all.awake,
            color: COLOR_YOUR_AWAKE,
          },
          {
            key: "asleep",
            label: gt`Sleeping`,
            value: summary.all.asleep,
            color: COLOR_YOUR_ASLEEP,
          },
        ]
  ).filter((segment) => segment.value > 0);
  const shareTotal = shareSegments.reduce((sum, segment) => sum + segment.value, 0);

  const showProfilePlot =
    (showOwnershipSplit && summary.yours.total > 0 && summary.byProfile.length > 0) ||
    summary.byProfile.length > 1;
  const showOwnerPlot =
    summary.hasOwnedSandboxes &&
    summary.byOwner.length > 1 &&
    (mode === "page" || !showProfilePlot);

  const profileBreakdown = summarizeOverflow(summary.byProfile);
  const profileRows: BreakdownRowItem[] = [
    ...profileBreakdown.head.map((row) => ({
      key: `profile:${row.profile}`,
      label: row.profile,
      ariaLabel: row.profile,
      awake: row.awake,
      asleep: row.asleep,
      total: row.total,
      awakeColor: COLOR_YOUR_AWAKE,
      asleepColor: COLOR_YOUR_ASLEEP,
    })),
    ...(profileBreakdown.overflow
      ? [
          {
            key: "profile:__overflow__",
            label: gt`+${{ count: profileBreakdown.overflow.hiddenCount }} more`,
            ariaLabel: gt`${{ count: profileBreakdown.overflow.hiddenCount }} more profiles`,
            awake: profileBreakdown.overflow.awake,
            asleep: profileBreakdown.overflow.asleep,
            total: profileBreakdown.overflow.total,
            awakeColor: COLOR_YOUR_AWAKE,
            asleepColor: COLOR_YOUR_ASLEEP,
          },
        ]
      : []),
  ];

  const ownerBreakdown = summarizeOverflow(summary.byOwner);
  const ownerRows: BreakdownRowItem[] = [
    ...ownerBreakdown.head.map((row) => {
      const displayOwner = row.owner ?? gt`Unassigned`;
      return {
        key: `owner:${row.isCurrentUser ? "__you__" : (row.owner?.toLowerCase() ?? "__unassigned__")}`,
        label: row.owner ?? <T>Unassigned</T>,
        ariaLabel: displayOwner,
        badge: row.isCurrentUser ? (
          <Badge size="sm" variant="secondary">
            <T>You</T>
          </Badge>
        ) : undefined,
        awake: row.awake,
        asleep: row.asleep,
        total: row.total,
        awakeColor: row.isCurrentUser ? COLOR_YOUR_AWAKE : COLOR_OTHERS_AWAKE,
        asleepColor: row.isCurrentUser ? COLOR_YOUR_ASLEEP : COLOR_OTHERS_ASLEEP,
      };
    }),
    ...(ownerBreakdown.overflow
      ? [
          {
            key: "owner:__overflow__",
            label: gt`${{ count: ownerBreakdown.overflow.hiddenCount }} others`,
            ariaLabel: gt`${{ count: ownerBreakdown.overflow.hiddenCount }} other owners`,
            awake: ownerBreakdown.overflow.awake,
            asleep: ownerBreakdown.overflow.asleep,
            total: ownerBreakdown.overflow.total,
            awakeColor: COLOR_OTHERS_AWAKE,
            asleepColor: COLOR_OTHERS_ASLEEP,
          },
        ]
      : []),
  ];

  return (
    <section
      aria-label={gt`Sandbox usage summary`}
      className={cn(
        "flex flex-col rounded-xl border border-border bg-card/50",
        mode === "panel" ? "gap-3 p-3" : "gap-3.5 p-4",
      )}
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        {showOwnershipSplit ? (
          <>
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center gap-1.5">
                <span className="font-medium text-xs text-muted-foreground">
                  <T>Your sandboxes</T>
                </span>
                {summary.currentOwnerLabel ? (
                  <span className="truncate font-mono text-2xs text-muted-foreground/80">
                    {summary.currentOwnerLabel}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-baseline gap-2.5">
                <span
                  className={cn(
                    "font-semibold text-foreground tabular-nums leading-none",
                    mode === "panel" ? "text-xl" : "text-2xl",
                  )}
                >
                  {summary.yours.total}
                </span>
                <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground tabular-nums">
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className="size-1.75 rounded-full bg-success" />
                    <T>
                      <Var>{summary.yours.awake}</Var> awake
                    </T>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className="size-1.75 rounded-full bg-warning" />
                    <T>
                      <Var>{summary.yours.asleep}</Var> asleep
                    </T>
                  </span>
                </div>
              </div>
            </div>

            {summary.hasOtherOwners ? (
              <div className="flex flex-col gap-1 sm:items-end">
                <span className="font-medium text-xs text-muted-foreground">
                  <T>All sandboxes</T>
                </span>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                  <span>
                    <T>
                      <Var>{summary.all.awake}</Var> awake · <Var>{summary.all.asleep}</Var> asleep
                      · <Var>{summary.all.total}</Var> total
                    </T>
                  </span>
                  <Badge size="sm" variant="secondary">
                    <T>
                      <Var>{formatPercent(summary.yours.total / summary.all.total, 0, locale)}</Var>{" "}
                      yours
                    </T>
                  </Badge>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="font-medium text-xs text-muted-foreground">
              <T>Sandbox summary</T>
            </span>
            <div className="flex flex-wrap items-baseline gap-2.5">
              <span
                className={cn(
                  "font-semibold text-foreground tabular-nums leading-none",
                  mode === "panel" ? "text-xl" : "text-2xl",
                )}
              >
                {summary.all.total}
              </span>
              <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground tabular-nums">
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-1.75 rounded-full bg-success" />
                  <T>
                    <Var>{summary.all.awake}</Var> awake
                  </T>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-1.75 rounded-full bg-warning" />
                  <T>
                    <Var>{summary.all.asleep}</Var> asleep
                  </T>
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {shareTotal > 0 ? (
        <div className="flex flex-col gap-2">
          <div
            aria-hidden="true"
            className={cn("flex gap-0.5", mode === "panel" ? "h-2" : "h-2.5")}
          >
            {shareSegments.map((segment) => (
              <SharedTooltipTrigger
                key={segment.key}
                render={
                  <div
                    className="h-full min-w-1.5 rounded-xs first:rounded-l-full last:rounded-r-full"
                    style={{ flex: `${segment.value} 1 0`, backgroundColor: segment.color }}
                  />
                }
                label={
                  <>
                    {segment.label} · {segment.value} ·{" "}
                    {formatPercent(segment.value / shareTotal, 0, locale)}
                  </>
                }
              />
            ))}
          </div>
          <ul
            aria-label={gt`Sandbox fleet breakdown`}
            className="flex flex-wrap gap-x-4 gap-y-1 text-xs"
          >
            {shareSegments.map((segment) => (
              <li key={segment.key} className="flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="size-2 rounded-xs"
                  style={{ backgroundColor: segment.color }}
                />
                <span className="text-muted-foreground">{segment.label}</span>{" "}
                <span className="text-foreground tabular-nums">{segment.value}</span>
                <span className="sr-only">
                  , {formatPercent(segment.value / shareTotal, 0, locale)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {showProfilePlot || showOwnerPlot ? (
        <div
          className={cn(
            "border-t border-border/50 pt-3",
            showProfilePlot && showOwnerPlot && mode === "page"
              ? "grid gap-4 lg:grid-cols-2"
              : "flex flex-col gap-3",
          )}
        >
          {showProfilePlot ? (
            <BreakdownSection
              title={
                showOwnershipSplit && summary.yours.total > 0 ? (
                  <T>Your usage by profile</T>
                ) : (
                  <T>Usage by profile</T>
                )
              }
              listAriaLabel={
                showOwnershipSplit && summary.yours.total > 0
                  ? gt`Your usage by profile`
                  : gt`Usage by profile`
              }
              rows={profileRows}
            />
          ) : null}
          {showOwnerPlot ? (
            <BreakdownSection
              title={<T>Usage by owner</T>}
              listAriaLabel={gt`Usage by owner`}
              rows={ownerRows}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
