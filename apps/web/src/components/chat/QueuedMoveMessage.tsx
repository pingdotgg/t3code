import { pickOfMove } from "@t3tools/client-runtime/machine-pick";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationV2ThreadHandoff,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT } from "gt-react";
import { MonitorUpIcon, PencilIcon, PlayIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentScope } from "~/state/session";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { restoreMoveMessageToDraft, warnReturnedMessage } from "./restoreMoveMessage";

type MessageMove = Extract<OrchestrationV2ThreadHandoff, { state: "pending" }> & {
  readonly message: NonNullable<
    Extract<OrchestrationV2ThreadHandoff, { state: "pending" }>["message"]
  >;
};

export const isMessageMove = (
  handoff: OrchestrationV2ThreadHandoff | null | undefined,
): handoff is MessageMove => handoff?.state === "pending" && handoff.message !== undefined;

type CancelFailure = Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>;

/** What became of a cancel of a queued move. */
type QueuedMoveCancel =
  /** The thread no longer holds the move, so its message is the caller's. */
  | { readonly status: "cancelled" }
  /** The thread still holds it. */
  | { readonly status: "kept"; readonly failure: CancelFailure }
  /** Neither the cancel's answer nor a read of the thread says which. */
  | { readonly status: "unknown"; readonly failure: CancelFailure };

/**
 * Cancels the move `handoffId` waiting on a thread. When the cancel's answer is lost, the thread
 * as the server has it now decides, since the cancel may have gone through: a move no longer
 * there let its message go.
 */
export function useCancelQueuedMove() {
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const readThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  return async (threadRef: ScopedThreadRef, handoffId: string): Promise<QueuedMoveCancel> => {
    const { environmentId, threadId } = threadRef;
    // Only this move: one another device queued since is not this device's to remove.
    const result = await cancel({ environmentId, input: { threadId, handoffId } });
    if (result._tag !== "Failure") return { status: "cancelled" };
    const family = await readThreadFamily({ environmentId, input: { threadId } });
    if (family._tag !== "Success") return { status: "unknown", failure: result };
    const now = family.value.threads.find((thread) => thread.id === threadId);
    return now !== undefined && now.handoff?.handoffId !== handoffId
      ? { status: "cancelled" }
      : { status: "kept", failure: result };
  };
}

/**
 * The message that moves the thread, waiting last in its queue: nothing can go after it. It can
 * be edited or removed, which keeps the thread here; Stop holds it like any queued message.
 */
export function QueuedMoveMessage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly handoff: MessageMove;
}) {
  const gt = useGT();
  const cancelQueued = useCancelQueuedMove();
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { threadRef, handoff } = props;
  const mayMove = useAtomValue(canMoveThreadsAtom(threadRef.environmentId));
  const mayResume = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const machine = handoff.label;
  const text = isAttachmentOnlyBootstrapPrompt(handoff.message.text)
    ? ""
    : replaceComposerContextReferences(handoff.message.text, (reference) => reference.label).trim();

  const failed = (result: AtomCommandResult<unknown, unknown>, title: string, detail?: string) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    const description = detail ?? (error instanceof Error ? error.message : undefined);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        ...(description === undefined ? {} : { description }),
      }),
    );
  };
  const resumeQueued = async () => {
    setBusy(true);
    const result = await resume({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    setBusy(false);
    failed(result, gt`Could not send the queued message`);
  };
  const remove = async () => {
    setBusy(true);
    const outcome = await cancelQueued(threadRef, handoff.handoffId);
    setBusy(false);
    if (outcome.status !== "cancelled") {
      failed(outcome.failure, gt`Could not remove the queued message`);
    }
  };
  // Editing takes it out of the queue into the composer, beside anything typed meanwhile, and
  // picks its machine and model here, as editing a queued run does, so the next send still goes
  // there.
  const edit = async () => {
    const { message } = handoff;
    setBusy(true);
    const outcome = await cancelQueued(threadRef, handoff.handoffId);
    setBusy(false);
    if (outcome.status === "kept") {
      failed(outcome.failure, gt`Could not remove the queued message`);
      return;
    }
    // A cancel that went through deleted the server's copy, so when no one can say, the message
    // comes back: once per message, and a second send while the move still waits is refused.
    if (outcome.status === "unknown") {
      failed(
        outcome.failure,
        gt`Could not remove the queued message`,
        gt`Your message is back in the composer. The move may still be queued; if it is, remove it from the queue.`,
      );
    }
    const store = useComposerDraftStore.getState();
    store.setMachinePick(threadRef, pickOfMove(handoff));
    if (message.modelSelection !== undefined) {
      store.setModelSelection(threadRef, message.modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    }
    warnReturnedMessage(restoreMoveMessageToDraft(threadRef, message));
  };

  return (
    <section
      aria-label={gt`Queued message that moves this thread to ${{ machine }}`}
      className="relative mx-auto flex w-full max-w-(--chat-content-max-width) flex-col items-end gap-1 pb-4"
    >
      <p className="me-1 flex items-center gap-1 text-2xs text-muted-foreground/70">
        <MonitorUpIcon aria-hidden="true" className="size-3" />
        {gt`Runs on ${{ machine }}`}
      </p>
      {/* Dashed and unfilled: a turn that has not been sent yet. */}
      <div className="flex min-w-0 max-w-[80%] flex-col rounded-2xl border border-muted-foreground/40 border-dashed px-3 py-2 text-muted-foreground text-sm">
        {text ? <p className="whitespace-pre-wrap wrap-anywhere">{text}</p> : null}
        {handoff.message.attachments.length > 0 ? (
          <p className="text-xs">
            {gt`${plural(
              { count: handoff.message.attachments.length },
              {
                one: "1 file attached",
                other: part`${{ count: handoff.message.attachments.length }} files attached`,
              },
            )}`}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-0.5 pe-1 text-muted-foreground text-xs">
        {handoff.held === true && mayResume ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => void resumeQueued()}
          >
            <PlayIcon aria-hidden="true" />
            <T>Resume</T>
          </Button>
        ) : null}
        {mayMove ? (
          <>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Edit queued message`}
                  disabled={busy}
                  onClick={() => void edit()}
                />
              }
              label={gt`Edit in the composer`}
            >
              <PencilIcon aria-hidden="true" />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Remove queued message`}
                  disabled={busy}
                  onClick={() => void remove()}
                />
              }
              label={gt`Remove from queue and keep the thread here`}
            >
              <XIcon aria-hidden="true" />
            </SharedTooltipTrigger>
          </>
        ) : null}
      </div>
    </section>
  );
}
