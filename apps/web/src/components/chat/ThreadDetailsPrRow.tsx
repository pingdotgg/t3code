import { resolvePullRequestDetailChecks } from "@t3tools/client-runtime/pull-request-checks";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../pullRequest/changeRequestTerm";
import { T, useGT, useMessages, Var, select, plural, part as gtPart } from "gt-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { PullRequestChangeBreakdownRows } from "../pullRequest/PullRequestChangeBreakdownStat";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { preloadPullRequestDetailPanel } from "./rightPanelSurfacePreload";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestChecksState,
  PullRequestRef,
} from "@t3tools/contracts";
import {
  ArrowUpRightIcon,
  EyeIcon,
  EyeOffIcon,
  FileDiffIcon,
  GitBranchIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { useState, type MouseEvent as ReactMouseEvent } from "react";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { usePullRequestChecksRefresh } from "~/hooks/usePullRequestChecksRefresh";
import { cn } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useUiStateStore } from "~/uiStateStore";
import {
  useEnvironmentQueryIsNewer,
  useEnvironmentQueryOnce,
  useEnvironmentQueryRefresh,
  useEnvironmentQuerySelector,
} from "~/state/query";

import {
  buildFixFindingsHandoff,
  buildResolveConflictsPrompt,
  classifyPullRequestChecks,
  describePullRequestChecks,
  isPullRequestConflicting,
  resolvePullRequestMergeMethod,
  resolveThreadPanelPullRequestAction,
} from "../pullRequest/pullRequestDetail.logic";
import { allowedPullRequestMergeMethods } from "@t3tools/client-runtime/pull-request-actions";
import { PullRequestChecksPopover } from "../pullRequest/PullRequestChecksPopover";
import {
  pullRequestChecksState,
  PullRequestCheckStatusIcon,
  PullRequestDiffStat,
  resolvePullRequestState,
} from "../pullRequest/pullRequestPresentation";
import {
  usePullRequestActionRunner,
  usePullRequestDefaultMergeMethodResolver,
  usePullRequestHandoffs,
  writeHandoffToComposer,
  type PullRequestThreadTask,
} from "../pullRequest/usePullRequestActions";
import {
  ChangeRequestStatusIcon,
  type PrStatusIndicator,
  type ThreadPr,
} from "../ThreadStatusIndicators";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

// A null checks response is settled; polling cannot find checks.
const isSettledWithoutChecks = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag === "Success" && result.value === null;

type FormatCount = (value: number) => string;

function PullRequestFileStats({
  formatCount,
  environmentId,
  reference,
  detail,
}: {
  formatCount: FormatCount;
  environmentId: EnvironmentId;
  reference: PullRequestRef | null;
  detail: { readonly changedFiles: number; readonly additions: number; readonly deletions: number };
}) {
  const gt = useGT();
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <FileDiffIcon className="size-3 shrink-0 stroke-muted-foreground" />
        <div className="min-w-0 flex items-baseline gap-1 truncate text-foreground/75">
          {gt`${plural(
            { count: detail.changedFiles },
            {
              one: gtPart`${{ formatted: formatCount(detail.changedFiles) }} file`,
              other: gtPart`${{ formatted: formatCount(detail.changedFiles) }} files`,
            },
          )}`}
          <PullRequestDiffStat
            formatCount={formatCount}
            additions={detail.additions}
            deletions={detail.deletions}
          />
        </div>
      </div>
      {reference !== null && (detail.additions > 0 || detail.deletions > 0) ? (
        <PullRequestChangeBreakdownRows
          formatCount={formatCount}
          environmentId={environmentId}
          reference={reference}
          className="pl-5 text-foreground/75"
        />
      ) : null}
    </>
  );
}

// Rendered by the tooltip, so a merged or closed pull request is read only while it is looked at.
function EndedPullRequestFileStats({
  formatCount,
  environmentId,
  reference,
}: {
  formatCount: FormatCount;
  environmentId: EnvironmentId;
  reference: PullRequestRef;
}) {
  const detail = useEnvironmentQuerySelector(
    pullRequestEnvironment.detail({ environmentId, input: reference }),
    selectEnvironmentQueryData,
  );
  return detail === null ? null : (
    <PullRequestFileStats
      formatCount={formatCount}
      environmentId={environmentId}
      reference={reference}
      detail={detail}
    />
  );
}

export function ThreadDetailsPrRow({
  environmentId,
  pr,
  checksState: storedChecksState = null,
  number,
  reference: linkedReference,
  status,
  project,
  label,
  onOpen,
  onActed,
  onStopWatching,
  composerTarget,
}: {
  environmentId: EnvironmentId;
  pr: ThreadPr;
  /** The checks result stored with the pull request, shown while it is merged or closed. */
  checksState?: PullRequestChecksState | null;
  number: number;
  reference?: Pick<PullRequestRef, "host" | "repository" | "number"> | null;
  status: PrStatusIndicator | null;
  project: EnvironmentProject | null;
  label: string;
  onOpen: (event: ReactMouseEvent<HTMLElement>) => void;
  onActed?: () => void;
  onStopWatching?: (() => void) | undefined;
  /** Fix and Resolve write here instead of checking the pull request out in a new thread. */
  composerTarget?: ComposerThreadTarget | undefined;
}) {
  const gt = useGT();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const m = useMessages();
  const serverConfigs = useServerConfigs();
  const supportsPullRequests = serverConfigs.get(environmentId) !== undefined;
  const repository = sourceControlClients.repositorySelector(project?.repositoryIdentity);
  const reference: PullRequestRef | null =
    supportsPullRequests && project !== null
      ? linkedReference
        ? { ...linkedReference, projectId: project.id as ProjectId }
        : repository !== null
          ? { projectId: project.id as ProjectId, repository, number }
          : null
      : null;
  // A merged or closed pull request shows what is stored; its tooltip and checks read the host.
  const ended = reference !== null && pr !== null && pr.state !== "open" ? pr : null;
  const detailInput = reference === null ? null : { ...reference, allowStale: false };
  const detailAtom =
    detailInput === null || ended !== null
      ? null
      : pullRequestEnvironment.detail({ environmentId, input: detailInput });
  // The server stops re-reading a link a day after it closed, so a closed row asks once whether
  // the pull request was reopened; the answer reaches the stored state this row renders from.
  useEnvironmentQueryOnce(
    ended?.state === "closed" && detailInput !== null
      ? pullRequestEnvironment.detail({ environmentId, input: detailInput })
      : null,
  );
  // Select query parts because polling rebuilds unchanged results.
  const detailData = useEnvironmentQuerySelector(detailAtom, selectEnvironmentQueryData);
  const detailQuery = useEnvironmentQueryRefresh(detailAtom);
  const supportsChecks =
    serverConfigs.get(environmentId)?.environment.capabilities.pullRequestChecks === true;
  const checksAtom =
    supportsChecks && reference !== null && detailData !== null
      ? pullRequestEnvironment.checks({ environmentId, input: reference })
      : null;
  const checksData = useEnvironmentQuerySelector(checksAtom, selectEnvironmentQueryData);
  const checksSettledEmpty = useEnvironmentQuerySelector(checksAtom, isSettledWithoutChecks);
  const checksQuery = useEnvironmentQueryRefresh(checksAtom);
  const checksAreNewer = useEnvironmentQueryIsNewer(checksAtom, detailAtom);
  const detail = resolvePullRequestDetailChecks(detailData, checksData, checksAreNewer);
  const terminology = sourceControlClients.get(
    detail?.provider ?? project?.repositoryIdentity?.provider,
  ).changeRequest;
  const term = changeRequestTermKind(terminology);
  const open = reference !== null && (detail?.state ?? pr?.state) === "open";
  const refreshKey = `${environmentId}:${project?.id}:${reference?.host}:${reference?.repository}:${number}`;
  useLiveRefresh(
    () => {
      if (!detailQuery.isPending()) detailQuery.refresh();
    },
    { enabled: open, key: `workspace-pr:${refreshKey}`, intervalMs: 10 * 60_000 },
  );
  usePullRequestChecksRefresh({
    refresh: () => {
      if (!checksQuery.isPending() && !detailQuery.isPending()) checksQuery.refresh();
    },
    enabled: open && supportsChecks && !checksSettledEmpty,
    key: `workspace-pr-checks:${refreshKey}`,
    checks: detail?.checks ?? [],
  });

  const [armedMergeHead, setArmedMergeHead] = useState<string>();
  const { actionPending, pendingAction, perform } = usePullRequestActionRunner({
    environmentId,
    reference,
    // The row shows no diff, so a merge lands the head it had when the confirmation opened.
    headSha: armedMergeHead ?? detail?.headSha,
    terminology,
    onSuccess: () => {
      checksQuery.refresh();
      onActed?.();
    },
    // A refused merge usually means the row is stale, so show what the host has now.
    onFailure: () => detailQuery.refresh(),
  });
  const { handoff, startHandoff } = usePullRequestHandoffs({ environmentId, detail });
  const lastSelectedMergeMethod = useUiStateStore((state) => state.pullRequestMergeMethod);
  const resolveProjectDefaultMergeMethod = usePullRequestDefaultMergeMethodResolver(
    environmentId,
    (project?.id as ProjectId | undefined) ?? null,
  );
  const [confirmingMerge, setConfirmingMerge] = useState(false);

  const rowAction =
    pendingAction === "ready" || pendingAction === "merge"
      ? pendingAction
      : resolveThreadPanelPullRequestAction(detail);
  if (confirmingMerge && rowAction !== "merge") {
    setConfirmingMerge(false);
  }
  const conflicting = isPullRequestConflicting(detail);
  const checksState = detail === null ? "none" : classifyPullRequestChecks(detail.checks);
  const checksRollup =
    detail === null
      ? // Nothing re-reads an ended pull request, so a stored "pending" may have finished since.
        ended === null || storedChecksState === "pending"
        ? null
        : storedChecksState
      : pullRequestChecksState(detail.checks);
  const selectedMergeMethod = resolvePullRequestMergeMethod(
    detail ? allowedPullRequestMergeMethods(detail) : [],
    null,
    resolveProjectDefaultMergeMethod(),
    lastSelectedMergeMethod,
  );
  const mergeMethodKey =
    selectedMergeMethod === "fast-forward" ? "fastForward" : selectedMergeMethod;

  const handOff = (kind: "conflicts" | "findings", task: PullRequestThreadTask) => {
    if (composerTarget === undefined) {
      void startHandoff(kind, task);
      return;
    }
    writeHandoffToComposer(composerTarget, task);
    toastManager.add({
      type: "success",
      title: gt`Added to the composer`,
      description: gt`The task is in the composer. Read it over, then send.`,
    });
  };

  const startResolveConflicts = () => {
    if (detail === null) return;
    handOff("conflicts", {
      prompt: buildResolveConflictsPrompt({
        number: detail.number,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        inThisThread: composerTarget !== undefined,
      }),
    });
  };

  const startFixChecks = () => {
    if (detail === null) return;
    handOff(
      "findings",
      buildFixFindingsHandoff({
        number: detail.number,
        title: detail.title,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        state: detail.state,
        isDraft: detail.isDraft,
        reviewThreads: [],
        comments: [],
        checks: detail.checks,
        commentsTruncated: false,
        inThisThread: composerTarget !== undefined,
      }),
    );
  };

  const shown =
    detail ??
    (ended === null
      ? null
      : {
          title: ended.title,
          number: ended.number,
          state: ended.state,
          isDraft: ended.isDraft === true,
          baseBranch: ended.baseRef,
          headBranch: ended.headRef,
        });
  const statePresentation =
    shown === null
      ? null
      : resolvePullRequestState({ state: shown.state, isDraft: shown.isDraft }, m);
  const icon = statePresentation ? (
    <statePresentation.Icon
      aria-hidden
      className={cn("size-4 shrink-0", statePresentation.toneClassName)}
    />
  ) : pr && status ? (
    <ChangeRequestStatusIcon
      state={pr.state}
      className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, status.colorClass)}
    />
  ) : (
    <PullRequestGlyph.pullRequest className={THREAD_DETAILS_PANEL_ICON_CLASS} />
  );

  const stateLabel = (
    statePresentation ??
    (pr ? resolvePullRequestState({ state: pr.state, isDraft: pr.isDraft === true }, m) : null)
  )?.label.toLowerCase();
  const title = (detail?.title ?? pr?.title)?.trim();
  const openAriaLabel =
    stateLabel && title
      ? gt`${select(
          { term },
          {
            mr: "Merge request",
            cr: "Change request",
            other: "Pull request",
          },
        )} #${{ number }}, ${{ state: stateLabel }}: ${{ title }}`
      : stateLabel
        ? gt`${select(
            { term },
            {
              mr: "Merge request",
              cr: "Change request",
              other: "Pull request",
            },
          )} #${{ number }}, ${{ state: stateLabel }}`
        : title
          ? gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} #${{ number }}: ${{ title }}`
          : gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} #${{ number }}`;

  const rowTooltip =
    shown === null || statePresentation === null
      ? {
          label:
            status?.tooltip ??
            gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} #${{ number }}`,
        }
      : ({
          align: "start",
          sideOffset: 4,
          variant: "glass",
          className: "max-w-80 text-left whitespace-normal",
          label: (
            <div className="flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2">
              <div className="flex min-w-0 items-baseline gap-1.5 text-xs leading-none">
                <span
                  className="min-w-0 truncate font-medium text-foreground"
                  dir={textDirection(shown.title)}
                >
                  {shown.title}
                </span>
                <span className="shrink-0 text-muted-foreground">#{shown.number}</span>
              </div>
              <div className="grid gap-1.5 pl-0.5 text-xs text-muted-foreground">
                <div className="flex min-w-0 items-center gap-2">
                  <statePresentation.Icon
                    aria-hidden
                    className={cn("size-3 shrink-0", statePresentation.toneClassName)}
                  />
                  <div className="min-w-0 truncate text-foreground/75">
                    {statePresentation.label}
                  </div>
                </div>
                <div className="flex min-w-0 items-center gap-2">
                  <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
                  <div dir="ltr" className="min-w-0 truncate text-foreground/75">
                    {shown.baseBranch} ← {shown.headBranch}
                  </div>
                </div>
                {detail !== null && detail.state === "open" && checksState !== "none" ? (
                  <div className="flex min-w-0 items-center gap-2">
                    <PullRequestCheckStatusIcon
                      status={
                        checksState === "failing"
                          ? "failure"
                          : checksState === "pending"
                            ? "pending"
                            : "success"
                      }
                    />
                    <div className="min-w-0 truncate text-foreground/75">
                      {describePullRequestChecks(detail.checks, m)}
                    </div>
                  </div>
                ) : null}
                {detail !== null && detail.isDraft && conflicting ? (
                  <div className="flex min-w-0 items-start gap-2 text-destructive">
                    <TriangleAlertIcon
                      aria-hidden
                      className="mt-0.5 size-3 shrink-0 stroke-current"
                    />
                    <div className="min-w-0 flex-1 wrap-break-word">
                      <T>
                        Merge conflicts with <Var>{shown.baseBranch}</Var>
                      </T>
                    </div>
                  </div>
                ) : null}
                {detail !== null ? (
                  <PullRequestFileStats
                    formatCount={formatCount}
                    environmentId={environmentId}
                    reference={reference}
                    detail={detail}
                  />
                ) : detailInput !== null ? (
                  <EndedPullRequestFileStats
                    formatCount={formatCount}
                    environmentId={environmentId}
                    reference={detailInput}
                  />
                ) : null}
              </div>
            </div>
          ),
        } as const);

  const newThreadSuffix =
    composerTarget === undefined ? (
      <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
    ) : null;
  const trailingAction =
    rowAction === "resolve"
      ? {
          label: gt({ context: "verb, resolves merge conflicts" })`Resolve`,
          pendingLabel: gt`Preparing...`,
          pending: handoff === "conflicts",
          destructive: true,
          suffix: newThreadSuffix,
          tooltip:
            composerTarget === undefined
              ? gt`Check the branch out and resolve the conflicts in a new thread`
              : gt`Resolve the conflicts in this thread`,
          onClick: startResolveConflicts,
        }
      : rowAction === "ready"
        ? {
            label: gt({ context: "verb, marks a draft pull request ready for review" })`Ready`,
            pendingLabel: gt`Marking...`,
            pending: actionPending,
            destructive: false,
            suffix: null,
            tooltip: gt`Mark this ${select(
              { term },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )} as ready for review`,
            onClick: () => void perform("ready"),
          }
        : rowAction === "fix"
          ? {
              label: gt({ context: "verb, fixes failing checks" })`Fix`,
              pendingLabel: gt({ context: "verb, fixes failing checks" })`Fix`,
              pending: handoff === "findings",
              destructive: true,
              suffix:
                handoff === "findings" ? (
                  <Spinner size="xs" aria-label={gt`Preparing fix`} />
                ) : (
                  newThreadSuffix
                ),
              tooltip:
                composerTarget === undefined
                  ? gt`Fix the failing checks in a new thread`
                  : gt`Fix the failing checks in this thread`,
              onClick: startFixChecks,
            }
          : rowAction === "merge"
            ? {
                label: gt({ context: "verb, merges a pull request" })`Merge`,
                pendingLabel: gt`Merging...`,
                pending: actionPending,
                destructive: false,
                suffix: null,
                tooltip: gt`Merge this ${select(
                  { term },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )} (${select(
                  { method: mergeMethodKey },
                  {
                    merge: "merge",
                    squash: "squash",
                    rebase: "rebase",
                    fastForward: "fast-forward",
                    other: "merge",
                  },
                )})`,
                onClick: () => {
                  setArmedMergeHead(detail?.headSha);
                  setConfirmingMerge(true);
                },
              }
            : null;

  const watching =
    onStopWatching !== undefined && (detail?.state ?? pr?.state ?? "open") === "open";
  const watchControl = (part: "secondary" | "icon") =>
    watching ? (
      <SharedTooltipTrigger
        render={
          <ThreadDetailsControl
            type="button"
            variant="ghost"
            size="sm"
            part={part}
            className="group/watch"
            aria-label={gt`Stop watching #${{ number }}`}
            onClick={onStopWatching}
          />
        }
        label={
          <>
            <T>
              Watching: the agent wakes when checks finish, someone comments, or the branch
              conflicts. Click to stop.
            </T>
          </>
        }
      >
        <EyeIcon
          aria-hidden
          className={cn(part === "icon" ? "size-3.5" : "size-4", "group-hover/watch:hidden")}
        />
        <EyeOffIcon
          aria-hidden
          className={cn(part === "icon" ? "size-3.5" : "size-4", "hidden group-hover/watch:block")}
        />
      </SharedTooltipTrigger>
    ) : null;

  // The title row wraps to two lines; a conventional-commit prefix eats most of one line.
  const openRow = (text: string, part: "row" | "primary", wrap = false) => (
    <SharedTooltipTrigger
      {...rowTooltip}
      render={
        <ThreadDetailsControl
          type="button"
          variant="ghost"
          size="sm"
          part={wrap ? "title" : part}
          aria-label={openAriaLabel}
          onPointerEnter={preloadPullRequestDetailPanel}
          onFocus={preloadPullRequestDetailPanel}
          onClick={onOpen}
          onAuxClick={onOpen}
        />
      }
    >
      {icon}
      <span
        className={cn(
          "min-w-0 flex-1 text-left",
          wrap
            ? "line-clamp-2 wrap-anywhere whitespace-normal leading-4.5"
            : cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
        )}
        dir={wrap ? textDirection(text) : undefined}
      >
        {text}
      </span>
    </SharedTooltipTrigger>
  );

  const showChecks = shown !== null && checksRollup !== null && !conflicting && !shown.isDraft;

  return (
    <>
      {shown !== null && (showChecks || trailingAction !== null || watching) ? (
        <div className="pb-1.5">
          {openRow(shown.title, "row", true)}
          <div className="flex h-5 min-w-0 items-center gap-0.5 ps-9 pe-2.5 text-xs text-muted-foreground pointer-coarse:h-8">
            <span aria-hidden className="me-1 shrink-0 tabular-nums">
              #{number}
            </span>
            {showChecks && checksRollup !== null ? (
              <PullRequestChecksPopover
                checksState={checksRollup}
                {...(detail !== null
                  ? { checks: detail.checks }
                  : detailInput !== null
                    ? { environmentId, reference: detailInput }
                    : {})}
                variant="count"
                render={
                  <ThreadDetailsControl
                    part="checks"
                    tone={checksRollup === "failing" ? "destructive" : "default"}
                  />
                }
              />
            ) : null}
            {watchControl("icon")}
            <span className="flex-1" />
            {trailingAction ? (
              <SharedTooltipTrigger
                render={
                  <ThreadDetailsControl
                    type="button"
                    variant="ghost"
                    size="sm"
                    part="meta"
                    tone={trailingAction.destructive ? "destructive" : "primary"}
                    disabled={actionPending || handoff !== null}
                    onClick={trailingAction.onClick}
                  />
                }
                label={trailingAction.tooltip}
              >
                {trailingAction.pending ? trailingAction.pendingLabel : trailingAction.label}
                {trailingAction.suffix}
              </SharedTooltipTrigger>
            ) : null}
          </div>
        </div>
      ) : watching ? (
        <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
          {openRow(label, "primary")}
          <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
          {watchControl("secondary")}
        </div>
      ) : (
        openRow(label, "row")
      )}
      {rowAction === "merge" ? (
        <AlertDialog open={confirmingMerge} onOpenChange={(open) => setConfirmingMerge(open)}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {gt`Merge ${select(
                  { term },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {gt`This merges #${{ number }} using ${select(
                  { method: mergeMethodKey },
                  {
                    merge: "merge",
                    squash: "squash",
                    rebase: "rebase",
                    fastForward: "fast-forward",
                    other: "merge",
                  },
                )}.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" size="sm" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                size="sm"
                disabled={actionPending}
                onClick={() => {
                  setConfirmingMerge(false);
                  void perform("merge", selectedMergeMethod);
                }}
              >
                <T context="verb, merges a pull request">Merge</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </>
  );
}
