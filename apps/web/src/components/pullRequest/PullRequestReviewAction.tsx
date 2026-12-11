import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CheckIcon, MessageSquareIcon } from "lucide-react";
import { msg, select, T, useGT } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";

import { AnimatedWidth } from "../AnimatedWidth";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import type { ChangeRequestTermKind } from "./changeRequestTerm";
import { readableFailure } from "./pullRequestDetail.logic";
import { reviewSubmittedTitle } from "./PullRequestReviewForm";
import {
  pullRequestReviewKey,
  usePendingReviewComments,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import { useInlineActionConfirm } from "./useInlineActionConfirm";

/** A reviewer's header control: approve in place, like Merge confirms in place. */
export function PullRequestReviewAction({
  environmentId,
  reference,
  pullRequestKey,
  headSha,
  term,
  viewerReview,
  reviewsReadAt,
  emphasized,
  onFinishReview,
  onApproved,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  pullRequestKey: string;
  headSha: string | undefined;
  term: ChangeRequestTermKind;
  viewerReview: "approve" | "approved";
  /** When the reviews behind `viewerReview` were read. */
  reviewsReadAt: number;
  /** False when an available merge already owns the header's filled button. */
  emphasized: boolean;
  onFinishReview: () => void;
  onApproved: () => void;
}) {
  const gt = useGT();
  const inlineConfirm = useInlineActionConfirm(pullRequestKey);
  const [pending, setPending] = useState(false);
  // The head this viewer just approved, shown as approved until the next reviews read lands.
  const [approvedHead, setApprovedHead] = useState<{
    readonly sha: string | undefined;
    readonly readAt: number;
  } | null>(null);
  if (
    approvedHead !== null &&
    (approvedHead.readAt !== reviewsReadAt || approvedHead.sha !== headSha)
  ) {
    setApprovedHead(null);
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

  // A started draft is finished in the composer, so a one-click approve cannot drop it.
  if (pendingComments.length > 0 || summaryStarted) {
    return (
      <SharedTooltipTrigger
        render={
          <span className="inline-flex shrink-0">
            <Button
              size="xs"
              variant={variant}
              onClick={onFinishReview}
              aria-label={gt`Finish review`}
            >
              <MessageSquareIcon aria-hidden className="size-3.5" />
              <span className="@max-[30rem]/pr-header:hidden">
                <T>Finish review</T>
              </span>
            </Button>
          </span>
        }
        label={gt`Submit the review you started`}
      />
    );
  }

  if (viewerReview === "approved" || approvedHead !== null) {
    return (
      <SharedTooltipTrigger
        render={
          <Badge size="control" variant="success" role="img" aria-label={gt`You approved`}>
            <CheckIcon aria-hidden className="size-3.5" />
            <span className="@max-[30rem]/pr-header:hidden">
              <T>You approved</T>
            </span>
          </Badge>
        }
        label={gt`You approved the newest commits`}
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
          m(msg("The host refused the review.")),
        ),
      });
    } else {
      setApprovedHead({ sha: headSha, readAt: reviewsReadAt });
      toastManager.add({ type: "success", title: reviewSubmittedTitle("approve", term) });
    }
    onApproved();
  };

  const armed = inlineConfirm.isArmed("approve-review");
  const label = pending ? gt`Approving...` : armed ? gt`Confirm approve?` : gt`Approve`;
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
          >
            <CheckIcon aria-hidden className="size-3.5" />
            {/* The confirm prompt stays readable even where the idle label collapses. */}
            <AnimatedWidth className={cn(!armed && !pending && "@max-[30rem]/pr-header:hidden")}>
              <span className="grid">
                <span aria-hidden className="invisible col-start-1 row-start-1">
                  {gt`Approve`}
                </span>
                <span className="col-start-1 row-start-1">{label}</span>
              </span>
            </AnimatedWidth>
          </Button>
        </span>
      }
      label={
        armed || pending
          ? label
          : gt`Approve this ${select(
              { term },
              { mr: "merge request", cr: "change request", other: "pull request" },
            )}`
      }
    />
  );
}
