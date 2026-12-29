import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { useGT, useMessages } from "gt-react";
import { useRef } from "react";

import { newMessageId, newThreadId } from "../lib/utils";
import { readThreadShell, waitForThreadShell } from "../state/entities";
import { readThreadFamily, threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { WIDGET_COPY } from "./widgetCopy";
import { useWidgetLiveStore, widgetKey } from "./widgetLiveStore";
import {
  changeWidget,
  readWidgetPins,
  unreadNotifications,
  type WidgetPin,
} from "./widgetPinsStore";

/** Where a widget's messages go: the thread picked for it, or the one it is pinned to. */
export const widgetThreadRef = (threadRef: ScopedThreadRef, pin: WidgetPin): ScopedThreadRef =>
  pin.linkedThreadId === undefined
    ? threadRef
    : scopeThreadRef(threadRef.environmentId, pin.linkedThreadId);

/** About how long a widget's own news and the end of the turn that caused it lie apart. */
const SAME_NEWS_MS = 60_000;

/** Whether a widget on `threadRef` already tells the user what this thread did: open, or with fresh news. */
export const isThreadShownByWidget = (threadRef: ScopedThreadRef, threadId: ThreadId) => {
  const { slots } = useWidgetLiveStore.getState();
  return readWidgetPins(threadRef).some(
    (pin) =>
      pin.linkedThreadId === threadId &&
      (slots[widgetKey(threadRef, pin.id)] !== undefined ||
        (pin.muted !== true &&
          unreadNotifications(pin).some(({ at }) => Date.now() - Date.parse(at) < SAME_NEWS_MS))),
  );
};

/** Sending from a widget, and starting a thread for it. Both throw a message for the user. */
export function useWidgetThread(threadRef: ScopedThreadRef, pin: WidgetPin) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const failed = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) =>
    new Error(
      (isAtomCommandInterrupted(failure)
        ? undefined
        : thrownErrorMessage(squashAtomCommandFailure(failure), m)) ?? fallback,
    );

  const send = async (text: string) => {
    const target = widgetThreadRef(threadRef, pin);
    // The shell leaves out older settled threads, which can still be sent to.
    let shell: Pick<OrchestrationV2ThreadShell, "runtimeMode"> | null | undefined =
      readThreadShell(target);
    if (shell === null) {
      const family = await readThreadFamily(target);
      if (family === null) throw new Error(gt`Could not send the message.`);
      shell = family.threads.find((row) => row.id === target.threadId);
    }
    if (shell === undefined) throw new Error(gt`The linked thread is gone. Pick another one.`);
    const sharesName = readWidgetPins(threadRef).some(
      ({ id, name }) => id !== pin.id && name === pin.name,
    );
    const result = await startTurn({
      environmentId,
      input: {
        threadId: target.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: `${text}\n\n${WIDGET_COPY.sentFrom(pin.name, sharesName ? pin.id : undefined)}`,
          attachments: [],
        },
        runtimeMode: shell.runtimeMode,
        interactionMode: "default",
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") throw failed(result, gt`Could not send the message.`);
  };

  /**
   * A thread made here that could not be linked, and the one picked at the time. The next try links
   * it instead of making another, unless the user has picked a different thread since.
   */
  const unlinked = useRef<{
    readonly threadId: ThreadId;
    readonly insteadOf: ThreadId | undefined;
  } | null>(null);
  const linkNew = async () => {
    const owner = readThreadShell(threadRef);
    if (owner === null) throw new Error(gt`This thread is not loaded yet.`);
    const retry = unlinked.current?.insteadOf === pin.linkedThreadId ? unlinked.current : null;
    const threadId = retry?.threadId ?? newThreadId();
    const created = retry
      ? null
      : await createThread({
          environmentId,
          input: {
            threadId,
            projectId: owner.projectId,
            title: m(WIDGET_COPY.agentThread(pin.name)),
            modelSelection: owner.modelSelection,
            runtimeMode: owner.runtimeMode,
            interactionMode: "default",
            branch: owner.branch,
            worktreePath: owner.worktreePath,
          },
        });
    if (created?._tag === "Failure") throw failed(created, gt`Could not create the thread.`);
    unlinked.current = { threadId, insteadOf: pin.linkedThreadId };
    await waitForThreadShell(scopeThreadRef(environmentId, threadId));
    const linked = await changeWidget(threadRef, pin.id, { type: "set", linkedThreadId: threadId });
    if (linked._tag === "Failure") throw failed(linked, gt`Could not link the thread.`);
    unlinked.current = null;
  };
  return { send, linkNew };
}
