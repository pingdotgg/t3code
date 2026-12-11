import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isListedThreadLineage,
  type CrossReviewLoopId,
  type CrossReviewScope,
  type CrossReviewStartInput,
  type EnvironmentId,
  type OrchestrationV2AppThreadLineage,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { registerThreadOverlay } from "../components/chat/threadOverlayRetention";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

/** Whether `environmentId` runs cross-reviews and this client may start one there. */
export const canCrossReviewAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .crossReview === true &&
      get(serverEnvironment.startCrossReview.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`cross-review:available:${environmentId}`)),
);

/** Whether `environmentId` also runs full audits; older servers would review changes instead. */
export const canFullAuditAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(canCrossReviewAtom(environmentId)) &&
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .fullAudit === true,
  ).pipe(Atom.withLabel(`cross-review:full-audit:${environmentId}`)),
);

export type CrossReviewDialog =
  | {
      readonly view: "start";
      readonly threadRef: ScopedThreadRef;
      readonly scope?: CrossReviewScope;
    }
  | {
      readonly view: "details";
      readonly threadRef: ScopedThreadRef;
      readonly loopId: CrossReviewLoopId;
    };

/** The open cross-review dialog. Menus close as their command runs, so the root renders it. */
export const crossReviewDialogAtom = Atom.make<CrossReviewDialog | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("cross-review:dialog"),
);

registerThreadOverlay((threadKey) => {
  const current = appAtomRegistry.get(crossReviewDialogAtom);
  if (current !== null && scopedThreadKey(current.threadRef) !== threadKey) {
    appAtomRegistry.set(crossReviewDialogAtom, null);
  }
});

export function openCrossReviewDialog(dialog: CrossReviewDialog): void {
  appAtomRegistry.set(crossReviewDialogAtom, dialog);
}

export function closeCrossReviewDialog(): void {
  appAtomRegistry.set(crossReviewDialogAtom, null);
}

/** Side chats, subagents and workflow steps belong to another thread's review. */
export function crossReviewable(thread: {
  readonly lineage: OrchestrationV2AppThreadLineage;
}): boolean {
  return isListedThreadLineage(thread.lineage);
}

export function readCanCrossReview(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canCrossReviewAtom(environmentId));
}

export function readCanFullAudit(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canFullAuditAtom(environmentId));
}

/** Starts a cross-review of the thread; what the input leaves out comes from settings. */
export async function startCrossReview(
  threadRef: ScopedThreadRef,
  input: Omit<CrossReviewStartInput, "threadId"> = {},
): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.startCrossReview,
    { environmentId: threadRef.environmentId, input: { ...input, threadId: threadRef.threadId } },
    { reportFailure: false },
  );
  if (result._tag !== "Failure") return true;
  if (!isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          input.scope === "project"
            ? m(msg("Could not start the full audit"))
            : m(msg("Could not start the cross-review")),
        ...(error instanceof Error ? { description: error.message } : {}),
      }),
    );
  }
  return false;
}
