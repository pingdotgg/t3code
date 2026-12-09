import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PullRequestDetail,
  PullRequestRef,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT } from "gt-react";
import { useState } from "react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";

import { writeHandoffToComposer } from "../pullRequest/usePullRequestActions";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import {
  buildReviewPullRequestPrompt,
  classifyReviewPass,
  shortSha,
  wantsWikiImpactCheck,
  type ReviewPass,
  type ReviewPassState,
} from "./recipes.logic";
import { readReviewPass, setPendingRecipe } from "./recipeStore";

export interface ReviewPullRequestTarget {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
}

type ReviewDetail = Pick<
  PullRequestDetail,
  | "projectId"
  | "projectTitle"
  | "repository"
  | "number"
  | "title"
  | "url"
  | "headBranch"
  | "baseBranch"
  | "headSha"
>;

interface ReviewChoice {
  readonly environmentId: EnvironmentId;
  readonly detail: ReviewDetail;
  readonly state: Exclude<ReviewPassState, { kind: "first" }>;
  /** The earlier review's thread, when it is still there to reopen or continue. */
  readonly passThread: ScopedThreadRef | null;
}

const targetKey = ({ environmentId, reference }: ReviewPullRequestTarget) =>
  `${environmentId}:${reference.repository}#${reference.number}`;

// Older settled threads may not have a shell loaded yet, so only an archived one counts as gone.
function reviewThreadOf(pass: ReviewPass): ScopedThreadRef | null {
  const ref = scopeThreadRef(
    pass.environmentId as EnvironmentId,
    pass.threadId as ScopedThreadRef["threadId"],
  );
  const shell = readThreadShell(ref);
  return shell !== null && shell.archivedAt !== null ? null : ref;
}

/**
 * The Review PR recipe: a thread bound to the pull request with a reviewer-mode prompt in its
 * composer, to read over and send. A repeat review offers what changed since the last pass.
 */
export function useReviewPullRequestRecipe() {
  const newThread = useNewThreadHandler();
  const navigate = useNavigate();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [choice, setChoice] = useState<ReviewChoice | null>(null);

  const openThread = (ref: ScopedThreadRef) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ref.environmentId, threadId: ref.threadId },
    });

  const promptFor = (
    detail: ReviewDetail,
    since?: Parameters<typeof buildReviewPullRequestPrompt>[0]["since"],
  ) =>
    buildReviewPullRequestPrompt({
      number: detail.number,
      title: detail.title,
      url: detail.url,
      headBranch: detail.headBranch,
      baseBranch: detail.baseBranch,
      headSha: detail.headSha,
      wikiImpactCheck: wantsWikiImpactCheck(detail),
      since,
    });

  const reviewPass = (detail: ReviewDetail) =>
    detail.headSha === undefined
      ? {}
      : { reviewPass: { pullRequestUrl: detail.url, headSha: detail.headSha } };

  const startInNewThread = async (
    environmentId: EnvironmentId,
    detail: ReviewDetail,
    since?: { readonly headSha: string; readonly verified: boolean },
  ) => {
    const opened = await newThread(scopeProjectRef(environmentId, detail.projectId)).catch(
      () => null,
    );
    if (opened === null) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not open a thread")),
        description: m(msg("Try again from the project, or open a thread first.")),
      });
      return;
    }
    writeHandoffToComposer(opened.draftId, {
      prompt: promptFor(
        detail,
        since === undefined ? undefined : { ...since, inThisThread: false },
      ),
    });
    setPendingRecipe(scopeThreadRef(environmentId, opened.threadId), {
      linkPullRequestUrl: detail.url,
      ...reviewPass(detail),
    });
    toastManager.add({
      type: "success",
      title: m(msg("Review ready")),
      description: m(msg("The review prompt is in the composer. Read it over, then send.")),
    });
  };

  const continueInThread = (
    thread: ScopedThreadRef,
    detail: ReviewDetail,
    since: { readonly headSha: string; readonly verified: boolean },
  ) => {
    writeHandoffToComposer(thread, {
      prompt: promptFor(detail, { ...since, inThisThread: true }),
    });
    setPendingRecipe(thread, reviewPass(detail));
    openThread(thread);
    toastManager.add({
      type: "success",
      title: m(msg("Follow-up review ready")),
      description: m(
        msg("The prompt is in the earlier review's composer. Read it over, then send."),
      ),
    });
  };

  const readAndReview = async (target: ReviewPullRequestTarget) => {
    const read = await executeAtomQuery(
      appAtomRegistry,
      pullRequestEnvironment.detail({
        environmentId: target.environmentId,
        input: { ...target.reference, allowStale: false },
      }),
    );
    const detail = read._tag === "Success" ? read.value : null;
    if (detail === null) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not read the pull request")),
        description: m(msg("Try again once it loads.")),
      });
      return;
    }
    const pass = readReviewPass(detail.url);
    let commits: ReadonlyArray<{ readonly oid: string }> | null = null;
    if (pass !== undefined && detail.headSha !== undefined && pass.headSha !== detail.headSha) {
      const activity = await executeAtomQuery(
        appAtomRegistry,
        pullRequestEnvironment.activity({
          environmentId: target.environmentId,
          input: target.reference,
        }),
      );
      commits = activity._tag === "Success" ? activity.value.commits : null;
    }
    const state = classifyReviewPass(pass, detail.headSha, commits);
    if (state.kind === "first") {
      await startInNewThread(target.environmentId, detail);
      return;
    }
    setChoice({
      environmentId: target.environmentId,
      detail,
      state,
      passThread: reviewThreadOf(state.pass),
    });
  };

  // React Compiler cannot compile try/finally, so the busy flag clears through the promise.
  const review = async (target: ReviewPullRequestTarget) => {
    const key = targetKey(target);
    if (busyKey !== null) return;
    setBusyKey(key);
    await readAndReview(target).finally(() => setBusyKey(null));
  };

  const close = () => setChoice(null);
  const dialog =
    choice === null ? null : (
      <ReviewPassDialog
        choice={choice}
        onClose={close}
        onOpenThread={(thread) => {
          close();
          openThread(thread);
        }}
        onFullReview={() => {
          close();
          void startInNewThread(choice.environmentId, choice.detail);
        }}
        onFollowUp={(verified) => {
          close();
          const since = { headSha: choice.state.pass.headSha, verified };
          if (choice.passThread !== null) continueInThread(choice.passThread, choice.detail, since);
          else void startInNewThread(choice.environmentId, choice.detail, since);
        }}
      />
    );

  return { review, busyKey, targetKey, dialog };
}

function ReviewPassDialog({
  choice,
  onClose,
  onOpenThread,
  onFullReview,
  onFollowUp,
}: {
  choice: ReviewChoice;
  onClose: () => void;
  onOpenThread: (thread: ScopedThreadRef) => void;
  onFullReview: () => void;
  onFollowUp: (verified: boolean) => void;
}) {
  const gt = useGT();
  const { state, detail, passThread } = choice;
  const previous = shortSha(state.pass.headSha);
  const current = detail.headSha === undefined ? "" : shortSha(detail.headSha);
  const reviewedAt = new Date(state.pass.reviewedAt).toLocaleString();
  const description = (() => {
    switch (state.kind) {
      case "unchanged":
        return gt`No new commits since the last review, which covered ${{ sha: previous }} on ${{ date: reviewedAt }}.`;
      case "incremental":
        return gt`${plural({ count: state.newCommits }, { one: part`${{ count: state.newCommits }} new commit`, other: part`${{ count: state.newCommits }} new commits` })} since the last review, which covered ${{ previous }}. The head is now ${{ current }}.`;
      case "rewritten":
        return gt`History was rewritten (force-pushed) since the last review: ${{ previous }} is no longer in this pull request. The head is now ${{ current }}. A follow-up would compare against code that is gone, so review it in full.`;
      case "unverified":
        return gt`The head moved from ${{ previous }} to ${{ current }}, but it could not be confirmed that ${{ previous }} is still in the history. A follow-up checks that first and stops if the history was rewritten.`;
    }
  })();
  const openLabel = gt`Open the review thread`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Review #${{ number: detail.number }} again`}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
          {passThread === null ? (
            <p className="text-muted-foreground text-sm">
              <T>The earlier review's thread is archived, so a new thread is used.</T>
            </p>
          ) : null}
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost-muted" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {state.kind === "unchanged" ? (
            <>
              <Button type="button" variant="outline" onClick={onFullReview}>
                <T>Review again in full</T>
              </Button>
              {passThread !== null ? (
                <Button type="button" autoFocus onClick={() => onOpenThread(passThread)}>
                  {openLabel}
                </Button>
              ) : null}
            </>
          ) : state.kind === "rewritten" ? (
            <>
              {passThread !== null ? (
                <Button type="button" variant="outline" onClick={() => onOpenThread(passThread)}>
                  {openLabel}
                </Button>
              ) : null}
              <Button type="button" autoFocus onClick={onFullReview}>
                <T>Full review</T>
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={onFullReview}>
                <T>Full review</T>
              </Button>
              <Button
                type="button"
                autoFocus
                onClick={() => onFollowUp(state.kind === "incremental")}
              >
                <T>Review changes since last pass</T>
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
