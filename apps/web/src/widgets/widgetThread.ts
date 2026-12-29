import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";

import { newMessageId, newThreadId } from "../lib/utils";
import { readThreadShell, waitForThreadShell } from "../state/entities";
import { threadEnvironment } from "../state/threads";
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

/** Whether a widget on `threadRef` already tells the user what this thread did: open, or with news. */
export const isThreadShownByWidget = (threadRef: ScopedThreadRef, threadId: ThreadId) => {
  const { slots } = useWidgetLiveStore.getState();
  return readWidgetPins(threadRef).some(
    (pin) =>
      pin.linkedThreadId === threadId &&
      (slots[widgetKey(threadRef, pin.id)] !== undefined || unreadNotifications(pin).length > 0),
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
    const shell = readThreadShell(target);
    if (shell === null) throw new Error(gt`The linked thread is gone. Pick another one.`);
    const result = await startTurn({
      environmentId,
      input: {
        threadId: target.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: `${text}\n\n${WIDGET_COPY.sentFrom(pin.name)}`,
          attachments: [],
        },
        runtimeMode: shell.runtimeMode,
        interactionMode: "default",
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") throw failed(result, gt`Could not send the message.`);
  };

  const linkNew = async () => {
    const owner = readThreadShell(threadRef);
    if (owner === null) throw new Error(gt`This thread is not loaded yet.`);
    const threadId = newThreadId();
    const created = await createThread({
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
    if (created._tag === "Failure") throw failed(created, gt`Could not create the thread.`);
    await waitForThreadShell(scopeThreadRef(environmentId, threadId));
    const linked = await changeWidget(threadRef, pin.id, { type: "set", linkedThreadId: threadId });
    if (linked._tag === "Failure") throw failed(linked, gt`Could not link the thread.`);
  };
  return { send, linkNew };
}
