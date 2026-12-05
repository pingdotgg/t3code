import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import type {
  PullRequestActor,
  PullRequestChangeBreakdown,
  PullRequestCheck,
  PullRequestState,
} from "@t3tools/contracts";
import { T, Var, part as gtPart, plural, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "~/lib/utils";

import { KIND_LABELS } from "./ChangeBreakdownGrid";
import { describePullRequestChecks } from "./pullRequestDetail.logic";
import {
  PullRequestActorAvatar,
  PullRequestCheckStatusIcon,
  PullRequestDiffStat,
  pullRequestChecksState,
  resolvePullRequestState,
} from "./pullRequestPresentation";

export function PullRequestHoverCardContent({
  repository,
  number,
  title,
  state,
  isDraft,
  author,
  createdAt,
  checks,
  conflictingBaseBranch,
  changedFiles,
  additions,
  deletions,
  breakdown,
  subject,
}: {
  repository: string;
  number: number;
  title: string;
  state: PullRequestState;
  isDraft: boolean;
  author?: PullRequestActor | null | undefined;
  createdAt?: string | null | undefined;
  checks?: ReadonlyArray<PullRequestCheck> | undefined;
  conflictingBaseBranch?: string | null | undefined;
  changedFiles?: number | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
  breakdown?: PullRequestChangeBreakdown | undefined;
  subject?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const statePresentation = resolvePullRequestState({ state, isDraft }, m);
  const checksState =
    state === "open" && checks !== undefined ? pullRequestChecksState(checks) : null;
  const authorLabel =
    author === null
      ? "ghost"
      : author?.name && author.name !== author.login
        ? `${author.name} (@${author.login})`
        : (author?.login ?? null);
  const openedAt = createdAt ? <RelativeTime timestamp={createdAt} /> : null;
  const hasDiffStat =
    additions !== undefined && deletions !== undefined && (additions > 0 || deletions > 0);
  const breakdownKinds =
    breakdown === null || breakdown === undefined
      ? []
      : (Object.keys(KIND_LABELS) as Array<keyof typeof KIND_LABELS>).filter(
          (kind) => breakdown[kind].additions > 0 || breakdown[kind].deletions > 0,
        );

  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">{repository}</span>
        <span className="shrink-0">#{number}</span>
        <span aria-hidden>·</span>
        <span className="inline-flex shrink-0 items-center gap-1">
          <statePresentation.Icon
            aria-hidden
            className={cn("size-3", statePresentation.toneClassName)}
          />
          {statePresentation.label}
        </span>
        {checks === undefined || checksState === null ? null : (
          <>
            <span aria-hidden>·</span>
            <span className="inline-flex shrink-0 items-center gap-1 tabular-nums">
              <PullRequestCheckStatusIcon
                status={
                  checksState === "failing"
                    ? "failure"
                    : checksState === "pending"
                      ? "pending"
                      : "success"
                }
              />
              <span aria-hidden>
                {checks.filter((check) => check.status === "success").length}/{checks.length}
              </span>
              <span className="sr-only">{describePullRequestChecks(checks, m)}</span>
            </span>
          </>
        )}
      </div>
      {subject ?? (
        <p className="mt-1 text-sm font-medium leading-snug text-foreground text-pretty">{title}</p>
      )}
      {author === undefined || subject ? null : (
        <div className="mt-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <PullRequestActorAvatar actor={author} className="size-4" />
          <span className="min-w-0 truncate">{authorLabel}</span>
          {openedAt === null ? null : (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0">
                <T>
                  opened <Var>{openedAt}</Var>
                </T>
              </span>
            </>
          )}
        </div>
      )}
      {!subject && conflictingBaseBranch ? (
        <div className="mt-1.5 flex min-w-0 items-center gap-1.5 text-2xs text-destructive">
          <TriangleAlertIcon aria-hidden className="size-3 shrink-0" />
          <span className="min-w-0 truncate">
            <T>
              Merge conflicts with <Var>{conflictingBaseBranch}</Var>
            </T>
          </span>
        </div>
      ) : null}
      {subject || (changedFiles === undefined && !hasDiffStat) ? null : (
        <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
          <span className="inline-flex shrink-0 items-baseline gap-1.5">
            {changedFiles === undefined ? null : (
              <span>
                {gt`${plural(
                  { count: changedFiles },
                  {
                    one: gtPart`${{ formatted: changedFiles.toLocaleString() }} file`,
                    other: gtPart`${{ formatted: changedFiles.toLocaleString() }} files`,
                  },
                )}`}
              </span>
            )}
            {hasDiffStat ? (
              <PullRequestDiffStat additions={additions} deletions={deletions} />
            ) : null}
          </span>
          {breakdown && breakdownKinds.length >= 2 ? (
            <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
              {breakdownKinds.map((kind, index) => (
                <BreakdownEntry
                  key={kind}
                  label={m(KIND_LABELS[kind])}
                  additions={breakdown[kind].additions}
                  deletions={breakdown[kind].deletions}
                  separated={index > 0}
                />
              ))}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}

function BreakdownEntry({
  label,
  additions,
  deletions,
  separated,
}: {
  label: string;
  additions: number;
  deletions: number;
  separated: boolean;
}) {
  return (
    <>
      {separated ? (
        <span aria-hidden className="opacity-60">
          ·
        </span>
      ) : null}
      <span className="inline-flex items-baseline gap-1">
        <span>{label}</span>
        {additions > 0 ? (
          <span className="font-mono tabular-nums text-diff-addition-foreground">
            +{formatDiffCount(additions)}
          </span>
        ) : null}
        {deletions > 0 ? (
          <span className="font-mono tabular-nums text-diff-deletion">
            -{formatDiffCount(deletions)}
          </span>
        ) : null}
      </span>
    </>
  );
}
