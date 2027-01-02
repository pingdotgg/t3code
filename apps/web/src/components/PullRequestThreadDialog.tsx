import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useDebouncedValue } from "@tanstack/react-pacer";
import { useId, useRef, useState } from "react";
import { T, useGT, Var, select, part, useMessages } from "gt-react";
import { changeRequestTermKind } from "./pullRequest/changeRequestTerm";

import {
  readCachedPullRequestResolution,
  usePreparePullRequestThreadAction,
  usePullRequestResolutionState,
} from "~/state/sourceControlActions";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import {
  getSourceControlPresentation,
  getSourceControlPresentationForKind,
} from "~/sourceControlPresentation";
import {
  changeRequestSigil,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { useEnvironmentQuery } from "~/state/query";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { vcsEnvironment } from "~/state/vcs";
import { offHeadPullRequestCheckoutToast } from "./pullRequest/pullRequestCheckoutToast";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Spinner } from "./ui/spinner";
import { toastManager } from "./ui/toast";

interface PullRequestThreadDialogProps {
  open: boolean;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  cwd: string | null;
  initialReference: string | null;
  onOpenChange: (open: boolean) => void;
  onPrepared: (input: {
    branch: string;
    worktreePath: string | null;
    pullRequestUrl: string;
  }) => Promise<void> | void;
}

function pullRequestStatusTone(state: string | undefined): string {
  switch (state) {
    case "merged":
      return "text-violet-600 dark:text-violet-300/90";
    case "closed":
      return "text-zinc-500 dark:text-zinc-400/80";
    case "open":
      return "text-emerald-600 dark:text-emerald-300/90";
    default:
      return "text-muted-foreground";
  }
}

export function PullRequestThreadDialog({
  open,
  environmentId,
  threadId,
  cwd,
  initialReference,
  onOpenChange,
  onPrepared,
}: PullRequestThreadDialogProps) {
  const m = useMessages();
  const gt = useGT();
  const referenceInputRef = useRef<HTMLInputElement>(null);
  const validationMessageId = useId();
  const [reference, setReference] = useState(initialReference ?? "");
  const [referenceDirty, setReferenceDirty] = useState(false);
  const [preparingMode, setPreparingMode] = useState<"local" | "worktree" | null>(null);
  const [checkoutError, setCheckoutError] = useState<{ target: string; message: string } | null>(
    null,
  );
  const [debouncedReference, referenceDebouncer] = useDebouncedValue(
    reference,
    { wait: 450 },
    (debouncerState) => ({ isPending: debouncerState.isPending }),
  );
  const { data: gitStatus } = useEnvironmentQuery(
    cwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd },
        }),
  );
  // A pasted URL on another forge's public host (a TanStack Source PR in a GitHub checkout) is
  // resolved by that forge, as the server does.
  const referenceForge = sourceControlClients.parseChangeRequestUrl(
    parsePullRequestReference(reference) ?? "",
  );
  const sourceControlPresentation =
    referenceForge !== null &&
    referenceForge.definition.publicHost === referenceForge.link.host &&
    referenceForge.definition.kind !== gitStatus?.sourceControlProvider?.kind
      ? getSourceControlPresentationForKind(referenceForge.definition.kind)
      : getSourceControlPresentation(gitStatus?.sourceControlProvider);
  const terminology = sourceControlPresentation.terminology;
  const term = changeRequestTermKind(terminology);
  const SourceControlIcon = sourceControlPresentation.Icon;

  const sigil = changeRequestSigil(gitStatus?.sourceControlProvider?.kind);
  const parsedReference = parsePullRequestReference(reference, sigil);
  const parsedDebouncedReference = parsePullRequestReference(debouncedReference, sigil);
  const pullRequestResolution = usePullRequestResolutionState({
    environmentId,
    cwd,
    reference: open ? parsedDebouncedReference : null,
  });
  const cachedPullRequest =
    readCachedPullRequestResolution({
      environmentId,
      cwd,
      reference: parsedReference,
    })?.pullRequest ?? null;
  const preparePullRequestThreadAction = usePreparePullRequestThreadAction({ environmentId, cwd });
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const liveResolvedPullRequest =
    parsedReference !== null && parsedReference === parsedDebouncedReference
      ? (pullRequestResolution.data?.pullRequest ?? null)
      : null;
  const resolvedPullRequest = liveResolvedPullRequest ?? cachedPullRequest;
  const checkoutTarget = JSON.stringify([environmentId, cwd, threadId, parsedReference]);
  const isResolving =
    open &&
    parsedReference !== null &&
    resolvedPullRequest === null &&
    (referenceDebouncer.state.isPending ||
      parsedReference !== parsedDebouncedReference ||
      pullRequestResolution.isPending ||
      pullRequestResolution.isFetching);
  const statusTone = pullRequestStatusTone(resolvedPullRequest?.state);

  const handleConfirm = async (mode: "local" | "worktree") => {
    if (!preparePullRequestThreadAction.isAllowed) return;
    if (
      mode === "worktree" &&
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    if (!parsedReference) {
      setReferenceDirty(true);
      return;
    }
    if (!parsedReference || !resolvedPullRequest || !cwd) {
      return;
    }
    setCheckoutError(null);
    setPreparingMode(mode);
    const result = await preparePullRequestThreadAction.run({
      reference: parsedReference,
      mode,
      ...(mode === "worktree" ? { threadId } : {}),
    });
    setPreparingMode(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setCheckoutError({
          target: checkoutTarget,
          message:
            thrownErrorMessage(error, m) ??
            gt`Failed to prepare ${select(
              { term },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )} thread.`,
        });
      }
      return;
    }
    await onPrepared({
      branch: result.value.branch,
      worktreePath: result.value.worktreePath,
      pullRequestUrl: result.value.pullRequest.url,
    });
    if (!result.value.isOnPullRequestHead) {
      toastManager.add(offHeadPullRequestCheckoutToast(terminology, m));
    }
    onOpenChange(false);
  };

  const validationMessage = !referenceDirty
    ? null
    : reference.trim().length === 0
      ? gt`Paste a ${select(
          { term },
          {
            mr: "merge request",
            cr: "change request",
            other: "pull request",
          },
        )} URL, checkout command, or enter 123 / #123.`
      : parsedReference === null
        ? gt`Use a ${select(
            { term },
            {
              mr: "merge request",
              cr: "change request",
              other: "pull request",
            },
          )} URL, checkout command, 123, or #123.`
        : null;
  const errorMessage =
    (checkoutError?.target === checkoutTarget ? checkoutError.message : null) ??
    (!isResolving && resolvedPullRequest === null ? pullRequestResolution.error : null);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!preparePullRequestThreadAction.isPending) {
          onOpenChange(nextOpen);
        }
      }}
    >
      <DialogPopup
        className="max-w-xl"
        initialFocus={() => {
          referenceInputRef.current?.focus();
          referenceInputRef.current?.select();
          return false;
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center">
            <SourceControlIcon className="me-2 size-4" />
            {gt`Checkout ${select(
              { term },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )}`}
          </DialogTitle>
          <DialogDescription>
            {gt`Resolve a ${{ provider: sourceControlPresentation.providerName }} ${select(
              { term },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )}, then create the draft thread in the main repo or in a dedicated worktree.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div>
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground capitalize">
                {gt({ context: "field label, capitalized by CSS" })`${select(
                  { term },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )}`}
              </span>
              <Input
                ref={referenceInputRef}
                aria-invalid={validationMessage !== null || undefined}
                aria-describedby={validationMessage !== null ? validationMessageId : undefined}
                placeholder={gt`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} URL, checkout command, or #42`}
                value={reference}
                onChange={(event) => {
                  setReferenceDirty(true);
                  setReference(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") {
                    return;
                  }
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    return;
                  }
                  event.preventDefault();
                  if (!isResolving && !preparePullRequestThreadAction.isPending) {
                    void handleConfirm("worktree");
                  }
                }}
              />
            </label>
            <p
              id={validationMessageId}
              aria-live="polite"
              aria-atomic="true"
              className={validationMessage === null ? "sr-only" : "mt-4 text-destructive text-xs"}
            >
              {validationMessage}
            </p>
          </div>

          {resolvedPullRequest ? (
            <div className="rounded-xl border border-border/70 bg-muted/24 p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p
                    className="truncate font-medium text-sm"
                    dir={textDirection(resolvedPullRequest.title)}
                  >
                    {resolvedPullRequest.title}
                  </p>
                  <p className="truncate text-muted-foreground text-xs">
                    <T>
                      #<Var>{resolvedPullRequest.number}</Var> ·{" "}
                      <Var>{resolvedPullRequest.headBranch}</Var> to{" "}
                      <Var>{resolvedPullRequest.baseBranch}</Var>
                    </T>
                  </p>
                </div>
                <span className={cn("shrink-0 text-xs capitalize", statusTone)}>
                  {gt({ context: "pull request state, capitalized by CSS" })`${select(
                    { state: resolvedPullRequest.state },
                    {
                      open: "open",
                      closed: "closed",
                      merged: "merged",
                      other: part`${{ state: resolvedPullRequest.state }}`,
                    },
                  )}`}
                </span>
              </div>
            </div>
          ) : null}

          {isResolving ? (
            <div className="flex items-center gap-2 text-muted-foreground text-xs">
              <Spinner size="sm" />
              {gt`Resolving ${select(
                { term },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )}...`}
            </div>
          ) : null}

          {validationMessage === null && errorMessage ? (
            <p role="alert" className="text-destructive text-xs">
              {errorMessage}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={preparePullRequestThreadAction.isPending}
          >
            {gt`Cancel`}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => handleConfirm("local")}
            disabled={
              !preparePullRequestThreadAction.isAllowed ||
              !cwd ||
              !resolvedPullRequest ||
              isResolving ||
              preparePullRequestThreadAction.isPending
            }
          >
            {preparingMode === "local"
              ? gt`Preparing local...`
              : gt({ context: "checkout in the main repo" })`Local`}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => handleConfirm("worktree")}
            disabled={
              !preparePullRequestThreadAction.isAllowed ||
              !canOperateThread ||
              !cwd ||
              !resolvedPullRequest ||
              isResolving ||
              preparePullRequestThreadAction.isPending
            }
          >
            {preparingMode === "worktree"
              ? gt`Preparing worktree...`
              : gt({ context: "checkout in a new git worktree" })`Worktree`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
