import type {
  EnvironmentId,
  PullRequestRef,
  PullRequestStack,
  PullRequestMergeMethod,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { ChevronDownIcon, ClockIcon, RefreshCwIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { msg, T, useGT, Var, plural, part, select } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { useAtomCommand } from "~/state/use-atom-command";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuTrigger, MenuItem, MenuGroup, MenuSeparator } from "../ui/menu";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import type { ChangeRequestTerminology } from "~/sourceControlPresentation";
import { PullRequestStackLayers } from "./PullRequestStackLayers";
import { PullRequestStackHeader } from "./PullRequestStackHeader";
import { PullRequestStackLayerContent } from "./PullRequestStackLayerContent";
import { PullRequestGlyph } from "./pullRequestIcons";
import { mergeHeadPin, readableFailure } from "./pullRequestDetail.logic";

import { changeRequestTermKind } from "./changeRequestTerm";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function PullRequestStackMenu({
  hostLabel,
  terminology,
  stack,
  reference,
  environmentId,
  shownHeadSha,
  stale,
  canMerge,
  conflictsWith = null,
  canRebase,
  canAutoMerge,
  preferAutoMerge,
  autoMergeArmed,
  canCancelAutoMerge,
  mergeMethod,
  onSelect,
  onActed,
  notice,
  onRetry,
  syncedAt,
  display = "both",
}: {
  hostLabel: string;
  terminology: ChangeRequestTerminology;
  notice?: string | null;
  /** Epoch milliseconds of the last successful stack read. */
  syncedAt?: number | undefined;
  /**
   * The stack trigger, the "Merge stack" button, or both. The panel header shows the
   * trigger beside the branch and the readiness card shows the merge button.
   */
  display?: "trigger" | "merge-button" | "both";
  onRetry?: (() => void) | undefined;
  stack: PullRequestStack;
  reference: PullRequestRef;
  environmentId: EnvironmentId;
  /** The head of `reference` the reader was shown; the stack read can run ahead of it. */
  shownHeadSha: string | undefined;
  stale: boolean;
  canMerge: boolean;
  /** The base branch this pull request conflicts with; the stack cannot merge through it. */
  conflictsWith?: string | null;
  canRebase: boolean;
  /** The host can arm auto-merge for this layer and the open layers below it. */
  canAutoMerge: boolean;
  /** Checks are still running, so arming auto-merge leads over merging now. */
  preferAutoMerge: boolean;
  /** This layer carries a stack auto-merge request, which covers the layers below it. */
  autoMergeArmed: boolean;
  canCancelAutoMerge: boolean;
  mergeMethod: PullRequestMergeMethod;
  onSelect?: ((reference: PullRequestRef) => void) | undefined;
  onActed: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<
    "merge" | "enable-auto-merge" | "update-branch" | null
  >(null);
  const [pending, setPending] = useState(false);
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, { reportFailure: false });
  const top = stack.layers.at(-1);
  const unmerged = stack.layers.filter((layer) => layer.state !== "merged");
  const hasClosed = unmerged.some((layer) => layer.state !== "open");
  const position = stack.layers.findIndex((layer) => layer.number === reference.number) + 1;
  const mergeLayers = stack.layers.slice(0, position).filter((layer) => layer.state !== "merged");
  const selectedLayer = stack.layers[position - 1];
  const mergeHasClosed = mergeLayers.some((layer) => layer.state !== "open");
  const expectedStackHeads = unmerged.flatMap((layer) =>
    layer.headSha ? [{ number: layer.number, headSha: layer.headSha }] : [],
  );
  const hasUnknownHead = expectedStackHeads.length !== unmerged.length;
  const mergeDisabled =
    pending ||
    stale ||
    conflictsWith !== null ||
    selectedLayer?.state !== "open" ||
    mergeLayers.some((layer) => !layer.headSha) ||
    mergeHasClosed ||
    mergeLayers.length === 0 ||
    mergeLayers.some((layer) => layer.isDraft);
  const staleReason = notice ?? gt`Checking the stack with the host…`;
  const rebaseDisabled = pending || stale || hasUnknownHead || hasClosed || unmerged.length === 0;
  const run = async () => {
    if (
      pending ||
      !confirmation ||
      (confirmation === "merge"
        ? !canMerge || mergeDisabled
        : confirmation === "enable-auto-merge"
          ? !canAutoMerge || autoMergeArmed || mergeDisabled
          : !canRebase || rebaseDisabled)
    )
      return;
    const action = confirmation;
    const merging = action !== "update-branch";
    const target = merging ? selectedLayer : top;
    if (!target?.headSha) return;
    const actionHeads = (merging ? mergeLayers : unmerged).flatMap((layer) =>
      layer.headSha ? [{ number: layer.number, headSha: layer.headSha }] : [],
    );
    setPending(true);
    setConfirmation(null);
    const toastId = toastManager.add({
      type: "loading",
      title:
        action === "merge"
          ? m(msg("Merging stack..."))
          : action === "enable-auto-merge"
            ? m(msg("Enabling stack auto-merge..."))
            : m(msg("Rebasing stack...")),
    });
    const result = await runAction({
      environmentId,
      input: {
        ...reference,
        number: target.number,
        stackNumber: stack.number,
        expectedStackHeads: actionHeads,
        ...mergeHeadPin(action, shownHeadSha),
        action,
        ...(merging ? { mergeMethod } : { updateMethod: "rebase" }),
      },
    });
    setPending(false);
    onActed();
    if (result._tag === "Failure") {
      toastManager.update(toastId, {
        type: "error",
        title:
          action === "merge"
            ? m(msg("Could not merge the stack"))
            : action === "enable-auto-merge"
              ? m(msg("Could not enable stack auto-merge"))
              : m(msg("Could not rebase the stack")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          merging
            ? m(
                msg(
                  "The host refused the merge. Check that you have write access, that the checks it requires have passed, and that the branch is not conflicting.",
                ),
              )
            : m(
                msg(
                  "The host refused the rebase. A rebase stops at the first commit that does not apply cleanly.",
                ),
              ),
        ),
      });
    } else {
      toastManager.update(toastId, {
        type: "success",
        title:
          action === "merge"
            ? m(msg("Stack merge request completed"))
            : action === "enable-auto-merge"
              ? m(msg("Stack auto-merge enabled"))
              : m(msg("Stack rebased")),
        description:
          action === "merge"
            ? m(msg`${{ host: hostLabel }} merged the stack or added it to its merge queue.`)
            : action === "enable-auto-merge"
              ? m(
                  msg`${{ host: hostLabel }} merges the stack through #${{ number: reference.number }} once its requirements are met.`,
                )
              : undefined,
      });
    }
  };
  const cancelAutoMerge = async () => {
    if (pending || !canCancelAutoMerge) return;
    setPending(true);
    const result = await runAction({
      environmentId,
      input: { ...reference, stackNumber: stack.number, action: "disable-auto-merge" },
    });
    setPending(false);
    onActed();
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not cancel stack auto-merge")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The host refused to cancel auto-merge. Refresh and try again.")),
        ),
      });
    }
  };
  const confirmationLayers = confirmation === "update-branch" ? unmerged : mergeLayers;
  const leadsWithAutoMerge = canAutoMerge && preferAutoMerge;
  return (
    <>
      {display !== "merge-button" ? (
        <Menu open={open} onOpenChange={setOpen}>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    variant="success-outline"
                    size="chip"
                    aria-label={gt`Stack ${{ number: stack.number }}, layer ${{ position }} of ${{ size: stack.layers.length }}`}
                  />
                }
              >
                <PullRequestGlyph.stack aria-hidden className="size-3.5" /> {position}/
                {stack.layers.length}
                <ChevronDownIcon aria-hidden className="size-3" />
                {onRetry ? <TriangleAlertIcon aria-hidden className="size-3 text-warning" /> : null}
              </MenuTrigger>
            }
            label={
              <span className="flex flex-col gap-0.5">
                <span>
                  <T>
                    View stack #<Var>{stack.number}</Var>, layer <Var>{position}</Var> of{" "}
                    <Var>{stack.layers.length}</Var>
                  </T>
                </span>
                {notice ? <span>{notice}</span> : null}
              </span>
            }
          />
          <MenuPopup align="start" className="w-[437px] max-w-[calc(100vw-2rem)]">
            <MenuGroup>
              <PullRequestStackHeader
                number={stack.number}
                onClose={() => setOpen(false)}
                terminology={terminology}
                size={stack.layers.length}
                notice={notice}
                stale={!!onRetry}
              />
              {onRetry ? (
                <MenuItem onClick={onRetry}>
                  <T>Retry stack refresh</T>
                </MenuItem>
              ) : null}
              <PullRequestStackLayers
                stack={stack}
                terminology={terminology}
                reference={reference}
                pending={pending}
                syncedAt={syncedAt}
                onSelect={
                  onSelect
                    ? (target) => {
                        setOpen(false);
                        onSelect(target);
                      }
                    : undefined
                }
              />
            </MenuGroup>
            {canMerge || canRebase || canAutoMerge || canCancelAutoMerge ? (
              <>
                <MenuSeparator />
                {canMerge && !autoMergeArmed ? (
                  <MenuItem disabled={mergeDisabled} onClick={() => setConfirmation("merge")}>
                    <span className="flex size-4 shrink-0 items-center">
                      <PullRequestGlyph.merged aria-hidden className="size-4" />
                    </span>
                    <T>
                      Merge stack (<Var>{mergeLayers.length}</Var>)
                    </T>
                  </MenuItem>
                ) : null}
                {canAutoMerge && !autoMergeArmed ? (
                  <MenuItem
                    disabled={mergeDisabled}
                    onClick={() => setConfirmation("enable-auto-merge")}
                  >
                    <span className="flex size-4 shrink-0 items-center">
                      <ClockIcon aria-hidden className="size-4" />
                    </span>
                    <T>
                      Auto-merge stack (<Var>{mergeLayers.length}</Var>)
                    </T>
                  </MenuItem>
                ) : null}
                {autoMergeArmed && canCancelAutoMerge ? (
                  <MenuItem disabled={pending} onClick={() => void cancelAutoMerge()}>
                    <span className="flex size-4 shrink-0 items-center">
                      <XIcon aria-hidden className="size-4" />
                    </span>
                    <T>Cancel stack auto-merge</T>
                  </MenuItem>
                ) : null}
                {canRebase ? (
                  <MenuItem
                    disabled={rebaseDisabled}
                    onClick={() => setConfirmation("update-branch")}
                  >
                    <span className="flex size-4 shrink-0 items-center">
                      <RefreshCwIcon aria-hidden className="size-4" />
                    </span>
                    <T>Rebase stack</T>
                  </MenuItem>
                ) : null}
                {conflictsWith !== null ? (
                  <p className="px-2 py-1 text-meta text-muted-foreground">
                    <T>
                      Resolve the conflicts with <Var>{conflictsWith}</Var> before merging.
                    </T>
                  </p>
                ) : mergeHasClosed || mergeLayers.some((layer) => layer.isDraft) ? (
                  <p className="px-2 py-1 text-meta text-muted-foreground">
                    <T>Every layer being merged must be open and ready for review.</T>
                  </p>
                ) : null}
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      ) : null}
      {display !== "trigger" &&
      (leadsWithAutoMerge || canMerge) &&
      !autoMergeArmed &&
      conflictsWith === null &&
      selectedLayer?.state === "open" ? (
        <SharedTooltipTrigger
          render={
            <span className={display === "merge-button" ? "flex w-full" : "inline-flex"}>
              <Button
                variant="default"
                className={display === "merge-button" ? "flex-1" : undefined}
                size={display === "merge-button" ? "sm" : "xs"}
                disabled={mergeDisabled && !stale}
                aria-disabled={mergeDisabled || undefined}
                aria-description={stale ? staleReason : undefined}
                onClick={
                  mergeDisabled
                    ? undefined
                    : () => setConfirmation(leadsWithAutoMerge ? "enable-auto-merge" : "merge")
                }
              >
                {leadsWithAutoMerge ? (
                  <ClockIcon aria-hidden className="size-3.5" />
                ) : (
                  <PullRequestGlyph.merged aria-hidden className="size-3.5" />
                )}
                {leadsWithAutoMerge ? <T>Auto-merge stack</T> : <T>Merge stack</T>}
              </Button>
            </span>
          }
          label={
            stale
              ? staleReason
              : gt`${plural(
                  { count: mergeLayers.length },
                  {
                    one: part`Merge stack through #${{ number: reference.number }} into ${{ base: stack.base }} (${{ count: mergeLayers.length }} ${select(
                      { term: changeRequestTermKind(terminology) },
                      {
                        mr: "merge request",
                        cr: "change request",
                        other: "pull request",
                      },
                    )})`,
                    other: part`Merge stack through #${{ number: reference.number }} into ${{ base: stack.base }} (${{ count: mergeLayers.length }} ${select(
                      { term: changeRequestTermKind(terminology) },
                      {
                        mr: "merge requests",
                        cr: "change requests",
                        other: "pull requests",
                      },
                    )})`,
                  },
                )}`
          }
        />
      ) : null}
      <Dialog
        open={confirmation !== null}
        onOpenChange={(value) => {
          if (!value) setConfirmation(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {confirmation === "merge"
                ? gt`${plural(
                    { count: mergeLayers.length },
                    {
                      one: part`Merge ${{ count: mergeLayers.length }} ${select(
                        { term: changeRequestTermKind(terminology) },
                        {
                          mr: "merge request",
                          cr: "change request",
                          other: "pull request",
                        },
                      )}?`,
                      other: part`Merge ${{ count: mergeLayers.length }} ${select(
                        { term: changeRequestTermKind(terminology) },
                        {
                          mr: "merge requests",
                          cr: "change requests",
                          other: "pull requests",
                        },
                      )}?`,
                    },
                  )}`
                : confirmation === "enable-auto-merge"
                  ? gt`${plural(
                      { count: mergeLayers.length },
                      {
                        one: part`Auto-merge ${{ count: mergeLayers.length }} ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge request",
                            cr: "change request",
                            other: "pull request",
                          },
                        )}?`,
                        other: part`Auto-merge ${{ count: mergeLayers.length }} ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge requests",
                            cr: "change requests",
                            other: "pull requests",
                          },
                        )}?`,
                      },
                    )}`
                  : gt`${plural(
                      { count: unmerged.length },
                      {
                        one: part`Rebase ${{ count: unmerged.length }} ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge request",
                            cr: "change request",
                            other: "pull request",
                          },
                        )}?`,
                        other: part`Rebase ${{ count: unmerged.length }} ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge requests",
                            cr: "change requests",
                            other: "pull requests",
                          },
                        )}?`,
                      },
                    )}`}
            </DialogTitle>
            <DialogDescription>
              {confirmation === "merge"
                ? gt`Merge #${{ number: reference.number }} and its unmerged layers below into ${{ base: stack.base }} using ${{ method: mergeMethod }}. ${{ host: hostLabel }} checks their rules before merging or queueing them and rebases the remaining stack after merging.`
                : confirmation === "enable-auto-merge"
                  ? gt`Merge #${{ number: reference.number }} and its unmerged layers below into ${{ base: stack.base }} using ${{ method: mergeMethod }} once every one of them meets the requirements on ${{ host: hostLabel }}. This may happen immediately.`
                  : gt`Rebase the remote branches from bottom to top onto ${{ base: stack.base }}. This rewrites branch history and may restart checks. If a layer fails, earlier updates remain.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <ul className="max-h-48 space-y-1 overflow-y-auto text-body">
              {confirmationLayers.map((layer) => (
                <li
                  key={layer.number}
                  className="flex items-center gap-2 rounded-row surface-selected-soft px-3 py-2"
                >
                  <PullRequestStackLayerContent layer={layer} terminology={terminology} compact />
                </li>
              ))}
            </ul>
          </DialogPanel>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setConfirmation(null)}>
              <T>Cancel</T>
            </Button>
            <Button onClick={() => void run()}>
              {confirmation === "merge"
                ? gt`Merge stack`
                : confirmation === "enable-auto-merge"
                  ? gt`Enable auto-merge`
                  : gt`Rebase stack`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
