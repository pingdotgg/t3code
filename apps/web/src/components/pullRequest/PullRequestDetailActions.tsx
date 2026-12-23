import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestAction,
  PullRequestMergeMethod,
  PullRequestRef,
  PullRequestUpdateMethod,
} from "@t3tools/contracts/pullRequest";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderGit2Icon,
  GitBranchIcon,
  MessageSquareIcon,
  PlayIcon,
} from "lucide-react";
import { useMessages, msg, part, plural, Select, T, useGT } from "gt-react";
import { useId, useState, type ReactNode } from "react";

import { AnimatedWidth } from "~/components/AnimatedWidth";

import { cn } from "~/lib/utils";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  readableFailure,
  type resolvePullRequestPrimaryControl,
  type WatchDogStatus,
} from "./pullRequestDetail.logic";
import { PullRequestGlyph } from "./pullRequestIcons";
import { ApprovalNote, type resolvePullRequestState } from "./pullRequestPresentation";
import type { PickableEnvironment } from "./pullRequestProjectAssignment.logic";
import {
  pullRequestReviewKey,
  usePendingReviewComments,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import { useInlineActionConfirm } from "./useInlineActionConfirm";

import type { ChangeRequestTermKind } from "./changeRequestTerm";

export type PerformPullRequestAction = (
  action: PullRequestAction,
  method?: PullRequestMergeMethod,
  updateMethod?: PullRequestUpdateMethod,
  options?: { readonly bypassRules?: boolean },
) => Promise<boolean>;

export function ActOnEnvironmentPicker({
  environments,
  value,
  onChange,
  disabled,
}: {
  environments: ReadonlyArray<PickableEnvironment>;
  value: EnvironmentId;
  onChange: (environmentId: EnvironmentId) => void;
  disabled: boolean;
}) {
  return (
    <>
      <MenuSeparator />
      <MenuRadioGroup
        value={value}
        onValueChange={(environmentId) => onChange(environmentId as EnvironmentId)}
      >
        {environments.map((environment) => (
          <MenuRadioItem
            key={environment.environmentId}
            value={environment.environmentId}
            disabled={disabled}
          >
            <span className="flex min-w-0 items-center gap-2">
              <EnvironmentMachineIcon
                kind={environment.machine ?? "server"}
                className="size-3.5 shrink-0"
              />
              <span dir="auto" className="truncate">
                {environment.label}
              </span>
            </span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </>
  );
}

export function PullRequestCheckoutMenu({
  handoff,
  checkoutRoot,
  canPrepareWorktree,
  canCheckoutHere,
  onCheckout,
  pickableEnvironments,
  actingEnvironmentId,
  onActingEnvironmentChange,
  term,
}: {
  handoff: string | null;
  checkoutRoot: string | null;
  canPrepareWorktree: boolean;
  canCheckoutHere: boolean;
  onCheckout: (mode: "worktree" | "local") => void;
  pickableEnvironments: ReadonlyArray<PickableEnvironment>;
  actingEnvironmentId: EnvironmentId;
  onActingEnvironmentChange: (environmentId: EnvironmentId) => void;
  term: ChangeRequestTermKind;
}) {
  const gt = useGT();
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            disabled={handoff !== null || checkoutRoot === null}
            render={
              <Button
                size="xs"
                variant="outline"
                aria-label={handoff?.startsWith("checkout") ? gt`Checking out...` : gt`Check out`}
              >
                <GitBranchIcon aria-hidden className="size-3.5" />
                <span className="@max-[35rem]/pr-header:hidden">
                  {handoff?.startsWith("checkout") ? gt`Checking out...` : gt`Check out`}
                </span>
                <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
              </Button>
            }
          />
        }
        label={
          <>
            <T>
              Check out this{" "}
              <Select value={term} mr="merge request" cr="change request">
                pull request
              </Select>
            </T>
          </>
        }
      />
      <MenuPopup align="end" side="bottom">
        <MenuItem disabled={!canPrepareWorktree} onClick={() => onCheckout("worktree")}>
          <GitBranchIcon className="mt-1 size-3.5 shrink-0 self-start" />
          <span className="flex min-w-0 flex-col">
            <span>
              <T>In a separate worktree</T>
            </span>
            <span className="text-xs text-muted-foreground">
              <T>Its own folder and thread. Nothing you have open moves.</T>
            </span>
          </span>
        </MenuItem>
        <MenuItem disabled={!canCheckoutHere} onClick={() => onCheckout("local")}>
          <FolderGit2Icon className="mt-1 size-3.5 shrink-0 self-start" />
          <span className="flex min-w-0 flex-col">
            <span>
              <T>In this repository</T>
            </span>
            <span className="text-xs text-muted-foreground">
              <T>Switches the branch you are working in.</T>
            </span>
          </span>
        </MenuItem>
        {pickableEnvironments.length > 0 ? (
          <ActOnEnvironmentPicker
            environments={pickableEnvironments}
            value={actingEnvironmentId}
            onChange={onActingEnvironmentChange}
            disabled={handoff !== null}
          />
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function PullRequestResolveConflictsButton({
  handoff,
  unavailable,
  onResolve,
}: {
  handoff: string | null;
  unavailable: boolean;
  onResolve: () => void;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <span className="inline-flex shrink-0">
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={handoff !== null || unavailable}
            onClick={onResolve}
            aria-label={handoff === "conflicts" ? gt`Preparing...` : gt`Resolve conflicts`}
          >
            <PullRequestGlyph.conflicting aria-hidden className="size-3.5" />
            <span className="@max-[30rem]/pr-header:hidden">
              {handoff === "conflicts" ? gt`Preparing...` : gt`Resolve conflicts`}
            </span>
          </Button>
        </span>
      }
      label={handoff === "conflicts" ? gt`Preparing...` : gt`Resolve conflicts`}
    />
  );
}

function watchDogTooltip(status: WatchDogStatus, gt: ReturnType<typeof useGT>): string {
  switch (status.kind) {
    case "clear":
      return gt`All checks pass, no review threads are unresolved, and no review requests changes. Hand this to an agent to watch for later reviews.`;
    case "unknown":
      return gt`Checks or review threads have not fully loaded yet. Hand this to an agent to watch.`;
    case "pending":
      return gt`CI is still running. Hand this to an agent to watch.`;
    case "attention": {
      const parts = [
        status.failedChecks > 0
          ? gt`${plural(
              { count: status.failedChecks },
              {
                one: part`${{ count: status.failedChecks }} failed job`,
                other: part`${{ count: status.failedChecks }} failed jobs`,
              },
            )}`
          : null,
        status.unresolvedThreads > 0
          ? gt`${plural(
              { count: status.unresolvedThreads },
              {
                one: part`${{ count: status.unresolvedThreads }} unresolved thread`,
                other: part`${{ count: status.unresolvedThreads }} unresolved threads`,
              },
            )}`
          : null,
        status.changeRequests > 0
          ? gt`${plural(
              { count: status.changeRequests },
              {
                one: part`${{ count: status.changeRequests }} review requests changes`,
                other: part`${{ count: status.changeRequests }} reviews request changes`,
              },
            )}`
          : null,
        status.conflicting ? gt`merge conflicts` : null,
      ].filter((entry) => entry !== null);
      return gt`${{ parts: parts.join(", ") }}. Hand this to an agent to fix.`;
    }
  }
}

export function PullRequestWatchDogButton({
  handoff,
  unavailable,
  status,
  onWatch,
}: {
  handoff: string | null;
  unavailable: boolean;
  status: WatchDogStatus;
  onWatch: () => void;
}) {
  const gt = useGT();
  const clear = status.kind === "clear";
  const preparing = handoff === "watch-dog";
  const label = preparing ? gt`Preparing...` : clear ? gt`All clear` : gt`Watch Dog`;
  return (
    <SharedTooltipTrigger
      render={
        <span className="inline-flex shrink-0">
          <Button
            size="xs"
            variant={
              clear ? "secondary" : status.kind === "attention" ? "destructive-outline" : "outline"
            }
            disabled={handoff !== null || unavailable}
            onClick={onWatch}
            aria-label={label}
          >
            <span aria-hidden>🐶</span>
            <span className="@max-[30rem]/pr-header:hidden">{label}</span>
          </Button>
        </span>
      }
      label={preparing ? gt`Preparing...` : watchDogTooltip(status, gt)}
    />
  );
}

/** The header's one prominent control, which depends on where the pull request stands. */
export function PullRequestPrimaryAction({
  pullRequestKey,
  primaryAction,
  mergeBlockedReason,
  autoMergeArmed,
  armedAutoMergeLabel,
  pendingAutoMergeLabel,
  selectedMergeMethod,
  selectedMergeMethodLabel,
  statePresentation,
  pendingAction,
  perform,
  resolveConflicts,
}: {
  pullRequestKey: string;
  primaryAction: ReturnType<typeof resolvePullRequestPrimaryControl> | null;
  mergeBlockedReason: string | null;
  autoMergeArmed: boolean;
  armedAutoMergeLabel: string;
  pendingAutoMergeLabel: string;
  selectedMergeMethod: PullRequestMergeMethod;
  selectedMergeMethodLabel: string;
  statePresentation: ReturnType<typeof resolvePullRequestState> | null;
  pendingAction: PullRequestAction | null;
  perform: PerformPullRequestAction;
  resolveConflicts: ReactNode;
}) {
  const gt = useGT();
  const inlineConfirm = useInlineActionConfirm(pullRequestKey);
  const actionPending = pendingAction !== null;
  const autoMergeButtonLabel = gt`Auto-merge`;
  return (
    <>
      {autoMergeArmed && primaryAction !== "auto-merge-armed" ? (
        <SharedTooltipTrigger
          render={
            <Badge size="control" variant="info" role="img" aria-label={armedAutoMergeLabel}>
              <PullRequestGlyph.merged aria-hidden className="size-3.5" />
              <span className="@max-[30rem]/pr-header:hidden">{armedAutoMergeLabel}</span>
            </Badge>
          }
          label={gt`${{ label: armedAutoMergeLabel }}: the host will merge this on its own once its requirements are met`}
        />
      ) : null}
      {primaryAction === "resolve" ? (
        resolveConflicts
      ) : primaryAction === "ready" ? (
        <SharedTooltipTrigger
          render={
            <span className="inline-flex shrink-0">
              <Button
                size="xs"
                variant="default"
                disabled={actionPending}
                onClick={() => void perform("ready")}
                aria-label={gt`Ready for review`}
              >
                <PullRequestGlyph.pullRequest aria-hidden className="size-3.5" />
                <span className="@max-[30rem]/pr-header:hidden">
                  <T>Ready for review</T>
                </span>
              </Button>
            </span>
          }
          label={
            <>
              <T>Ready for review</T>
            </>
          }
        />
      ) : primaryAction === "enable-auto-merge" ? (
        <SharedTooltipTrigger
          render={
            <span className="inline-flex shrink-0">
              <Button
                size="xs"
                variant="default"
                disabled={actionPending}
                aria-disabled={mergeBlockedReason !== null || undefined}
                aria-description={mergeBlockedReason ?? undefined}
                {...(mergeBlockedReason === null
                  ? inlineConfirm.props(
                      "enable-auto-merge",
                      () => void perform("enable-auto-merge", selectedMergeMethod),
                    )
                  : {})}
                aria-label={
                  pendingAction === "enable-auto-merge"
                    ? gt`Enabling...`
                    : inlineConfirm.isArmed("enable-auto-merge")
                      ? gt`Confirm auto-merge?`
                      : pendingAutoMergeLabel
                }
              >
                {inlineConfirm.isArmed("enable-auto-merge") ? (
                  <CheckIcon aria-hidden className="size-3.5" />
                ) : (
                  <PullRequestGlyph.merged aria-hidden className="size-3.5" />
                )}
                <AnimatedWidth className="@max-[30rem]/pr-header:hidden">
                  <span className="grid">
                    <span aria-hidden className="invisible col-start-1 row-start-1">
                      {autoMergeButtonLabel}
                    </span>
                    <span className="col-start-1 row-start-1">
                      {pendingAction === "enable-auto-merge"
                        ? gt`Enabling...`
                        : inlineConfirm.isArmed("enable-auto-merge")
                          ? gt`Confirm auto-merge?`
                          : autoMergeButtonLabel}
                    </span>
                  </span>
                </AnimatedWidth>
              </Button>
            </span>
          }
          label={
            mergeBlockedReason ??
            (pendingAction === "enable-auto-merge"
              ? gt`Enabling...`
              : inlineConfirm.isArmed("enable-auto-merge")
                ? gt`Confirm auto-merge?`
                : pendingAutoMergeLabel)
          }
        />
      ) : primaryAction === "auto-merge-armed" ? (
        <SharedTooltipTrigger
          render={
            <Badge size="control" variant="info" role="img" aria-label={armedAutoMergeLabel}>
              <PullRequestGlyph.merged aria-hidden className="size-3.5" />
              <span className="@max-[30rem]/pr-header:hidden">{armedAutoMergeLabel}</span>
            </Badge>
          }
          label={gt`${{ label: armedAutoMergeLabel }}: the host will merge this on its own once its requirements are met`}
        />
      ) : primaryAction === "merge" ? (
        <SharedTooltipTrigger
          render={
            <span className="inline-flex shrink-0">
              <Button
                size="xs"
                variant="default"
                disabled={actionPending}
                aria-disabled={mergeBlockedReason !== null || undefined}
                aria-description={mergeBlockedReason ?? undefined}
                {...(mergeBlockedReason === null
                  ? inlineConfirm.props("merge", () => void perform("merge", selectedMergeMethod))
                  : {})}
                aria-label={
                  pendingAction === "merge"
                    ? gt`Merging...`
                    : inlineConfirm.isArmed("merge")
                      ? gt`Confirm merge?`
                      : selectedMergeMethodLabel
                }
              >
                {inlineConfirm.isArmed("merge") ? (
                  <CheckIcon aria-hidden className="size-3.5" />
                ) : (
                  <PullRequestGlyph.merged aria-hidden className="size-3.5" />
                )}
                <AnimatedWidth className="@max-[30rem]/pr-header:hidden">
                  <span className="grid">
                    <span aria-hidden className="invisible col-start-1 row-start-1">
                      {selectedMergeMethodLabel}
                    </span>
                    <span className="col-start-1 row-start-1">
                      {pendingAction === "merge"
                        ? gt`Merging...`
                        : inlineConfirm.isArmed("merge")
                          ? gt`Confirm merge?`
                          : selectedMergeMethodLabel}
                    </span>
                  </span>
                </AnimatedWidth>
              </Button>
            </span>
          }
          label={
            mergeBlockedReason ??
            (pendingAction === "merge"
              ? gt`Merging...`
              : inlineConfirm.isArmed("merge")
                ? gt`Confirm merge?`
                : selectedMergeMethodLabel)
          }
        />
      ) : (primaryAction === "merged" || primaryAction === "closed") &&
        statePresentation !== null ? (
        <Badge size="control" variant="outline">
          <span className={cn("flex items-center gap-1", statePresentation.toneClassName)}>
            <statePresentation.Icon className="size-3.5" />
            {statePresentation.label}
          </span>
        </Badge>
      ) : null}
    </>
  );
}

export function PullRequestApproveWorkflowsButton({
  pullRequestKey,
  pendingAction,
  perform,
}: {
  pullRequestKey: string;
  pendingAction: PullRequestAction | null;
  perform: PerformPullRequestAction;
}) {
  const gt = useGT();
  const inlineConfirm = useInlineActionConfirm(pullRequestKey);
  const actionPending = pendingAction !== null;
  return (
    <SharedTooltipTrigger
      render={
        <span className="ml-auto inline-flex shrink-0">
          <Button
            size="xs"
            variant="warning-outline"
            disabled={actionPending}
            {...inlineConfirm.props("approve-workflows", () => void perform("approve-workflows"))}
            aria-label={
              pendingAction === "approve-workflows"
                ? gt`Approving...`
                : inlineConfirm.isArmed("approve-workflows")
                  ? gt`Confirm approve?`
                  : gt`Approve workflows to run`
            }
          >
            <PlayIcon aria-hidden className="size-3.5" />
            <span className="inline-grid">
              <span aria-hidden className="invisible col-start-1 row-start-1">
                <T>Approve workflows to run</T>
              </span>
              <span aria-hidden className="invisible col-start-1 row-start-1">
                <T>Confirm approve?</T>
              </span>
              <span className="col-start-1 row-start-1">
                {pendingAction === "approve-workflows"
                  ? gt`Approving...`
                  : inlineConfirm.isArmed("approve-workflows")
                    ? gt`Confirm approve?`
                    : gt`Approve workflows to run`}
              </span>
            </span>
          </Button>
        </span>
      }
      label={
        pendingAction === "approve-workflows"
          ? gt`Approving...`
          : inlineConfirm.isArmed("approve-workflows")
            ? gt`Confirm approve?`
            : gt`Approve workflows to run`
      }
    />
  );
}

export function PullRequestApproveAction({
  environmentId,
  reference,
  pullRequestKey,
  headSha,
  viewerReview,
  reviewsReadAt,
  emphasized,
  approvalAdvisory,
  onFinishReview,
  onApproved,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  pullRequestKey: string;
  headSha: string | undefined;
  viewerReview: "approve" | "approved";
  reviewsReadAt: number;
  emphasized: boolean;
  approvalAdvisory: boolean;
  onFinishReview: () => void;
  onApproved: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const inlineConfirm = useInlineActionConfirm(pullRequestKey);
  const approvalNoteId = useId();
  const [pending, setPending] = useState(false);
  // Holds the approved state until a subsequent activity read lands or the head moves;
  // `readAt` latches on the first render after completion so mid-flight refreshes do not clear it.
  const [approvedHead, setApprovedHead] = useState<{
    readonly sha: string | undefined;
    readonly readAt: number | null;
  } | null>(null);
  if (approvedHead !== null) {
    if (approvedHead.sha !== headSha || viewerReview === "approved") {
      setApprovedHead(null);
    } else if (approvedHead.readAt === null) {
      setApprovedHead({ sha: approvedHead.sha, readAt: reviewsReadAt });
    } else if (approvedHead.readAt !== reviewsReadAt) {
      setApprovedHead(null);
    }
  }
  const pendingComments = usePendingReviewComments(reference);
  const reviewKey = pullRequestReviewKey(reference);
  const summaryStarted = usePullRequestReviewStore(
    (store) => (store.summaries[reviewKey] ?? "").trim().length > 0,
  );
  const submitReview = useAtomCommand(pullRequestEnvironment.submitReview, {
    reportFailure: false,
  });
  const variant = emphasized ? "default" : "outline";
  const tooltip = (label: string) => {
    if (!approvalAdvisory) return label;
    return (
      <>
        {label}
        <span className="mt-0.5 block text-muted-foreground">
          <ApprovalNote />
        </span>
      </>
    );
  };

  // A started draft is finished in the composer so one-click approve never leaves it behind.
  if (pendingComments.length > 0 || summaryStarted) {
    return (
      <SharedTooltipTrigger
        render={
          <span className="inline-flex shrink-0">
            <Button size="xs" variant={variant} onClick={onFinishReview}>
              <MessageSquareIcon aria-hidden className="size-3.5" />
              <span className="@max-[30rem]/pr-header:sr-only">
                <T>Finish review</T>
              </span>
            </Button>
          </span>
        }
        label={
          <>
            <T>Finish review</T>
          </>
        }
      />
    );
  }

  if (viewerReview === "approved" || approvedHead !== null) {
    const approvedLabel = gt`You approved`;
    return (
      <SharedTooltipTrigger
        key="approved"
        render={
          <Badge
            size="control"
            variant="outline"
            role="img"
            aria-label={approvedLabel}
            tabIndex={approvalAdvisory ? 0 : undefined}
          >
            <CheckIcon aria-hidden className="size-3.5" />
            <span className="@max-[30rem]/pr-header:hidden">{approvedLabel}</span>
          </Badge>
        }
        label={tooltip(approvedLabel)}
      />
    );
  }

  const approve = async () => {
    if (pending) return;
    setPending(true);
    const result = await submitReview({
      environmentId,
      input: {
        ...reference,
        ...(headSha === undefined ? {} : { expectedHeadSha: headSha }),
        verdict: "approve",
        body: "",
        comments: [],
      },
    });
    setPending(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("The review could not be submitted")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("Something went wrong. Try again.")),
        ),
      });
    } else {
      setApprovedHead({ sha: headSha, readAt: null });
      toastManager.add({
        type: "success",
        title: m(msg("Review submitted")),
      });
    }
    onApproved();
  };

  const armed = inlineConfirm.isArmed("approve-review");
  const approveLabel = gt({ context: "review verdict" })`Approve`;
  const label = pending ? gt`Approving...` : armed ? gt`Confirm approve?` : approveLabel;
  return (
    <SharedTooltipTrigger
      render={
        <span className="inline-flex shrink-0">
          <Button
            size="xs"
            variant={variant}
            disabled={pending}
            {...inlineConfirm.props("approve-review", () => void approve())}
            aria-label={label}
            aria-describedby={approvalAdvisory ? approvalNoteId : undefined}
          >
            <CheckIcon aria-hidden className="size-3.5" />
            <AnimatedWidth className={cn(!armed && !pending && "@max-[30rem]/pr-header:hidden")}>
              <span className="grid">
                <span aria-hidden className="invisible col-start-1 row-start-1">
                  {approveLabel}
                </span>
                <span className="col-start-1 row-start-1">{label}</span>
              </span>
            </AnimatedWidth>
          </Button>
          {/* The tooltip anchors to the wrapper for disabled hover, so the button needs its own. */}
          {approvalAdvisory ? (
            <span id={approvalNoteId} hidden>
              <ApprovalNote />
            </span>
          ) : null}
        </span>
      }
      label={tooltip(label)}
    />
  );
}
