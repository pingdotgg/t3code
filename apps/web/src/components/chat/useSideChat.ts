import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  FORGET_SIDE_CHAT_ATTEMPT,
  FORGET_SIDE_CHAT_WARNING,
  SIDE_CHAT_UNCONFIRMED,
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  sideChatTurnKey,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { useRef } from "react";

import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { requestConfirmDialog } from "../../confirmDialog";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { startPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

const unconfirmedForks = makeUnconfirmedSideChatForks(() => window.sessionStorage);

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & {
  readonly titleSeed: string;
  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
};

/** What a new side chat starts with: a message it sends, or a prompt left unsent in its composer. */
type SideChatStart = { readonly message?: SideChatMessage; readonly draft?: string };

/**
 * Starts side chats from `threadRef`, or offers none when it is null. `open` forks the thread,
 * sends `message` with `readSettings()` and shows the tab; it resolves false when the side chat did
 * not start. `openDraft` leaves `draft` unsent in the side chat's composer instead, and returns false
 * at once when another side chat is still starting, so the caller can keep what it would have sent.
 */
export function useSideChat(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly readSettings: () => {
    readonly runtimeMode: RuntimeMode;
    readonly modelSelection: ModelSelection | undefined;
  };
  readonly onError: (message: string) => void;
}) {
  const m = useMessages();
  const pendingRef = useRef(false);
  const confirmSideChatTurn = useAtomCommand(threadEnvironment.confirmSideChatTurn, {
    reportFailure: false,
  });
  const moveQueuedRun = useAtomCommand(threadEnvironment.moveQueuedRunToSideChat, {
    reportFailure: false,
  });
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const reportFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    input.onError(thrownErrorMessage(error, m) ?? fallback);
  };
  const start = async (
    threadRef: ScopedThreadRef,
    content: SideChatStart,
    openPanel: ReturnType<typeof startPanelOpen>,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { message, draft } = content;
    const { runtimeMode, modelSelection } = input.readSettings();
    const readShell = (targetThreadId: ThreadId) =>
      readThreadShell(scopeThreadRef(threadRef.environmentId, targetThreadId));
    const turnKey = message === undefined ? undefined : sideChatTurnKey(message);
    const reused = reuseUnconfirmed
      ? unconfirmedForks.readReusable(threadRef, readShell, turnKey)
      : null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: newThreadId(),
      commandId: CommandId.make(randomUUID()),
    };
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (reused?.messageId !== undefined) {
      const confirmed = await confirmSideChatTurn({
        environmentId: targetRef.environmentId,
        input: { threadId: targetThreadId, messageId: reused.messageId },
      });
      if (isAtomCommandInterrupted(confirmed)) return false;
      if (confirmed._tag === "Failure" || !confirmed.value) {
        const warning = [
          m(SIDE_CHAT_UNCONFIRMED),
          m(FORGET_SIDE_CHAT_WARNING),
          confirmed._tag === "Failure"
            ? thrownErrorMessage(squashAtomCommandFailure(confirmed), m)
            : null,
        ]
          .filter(Boolean)
          .join("\n\n");
        const question = `${m(FORGET_SIDE_CHAT_ATTEMPT)}\n${warning}`;
        const confirmation = requestConfirmDialog(question, { variant: "destructive" });
        if (!confirmation) input.onError(warning);
        void confirmation?.then((forget) => {
          if (forget) unconfirmedForks.clear(threadRef, commandId, turnKey);
        });
        return false;
      }
      unconfirmedForks.clear(threadRef, commandId, turnKey);
      openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
      return true;
    }
    // Stored before sending so a reload while the fork is in flight still resends it.
    unconfirmedForks.write(threadRef, { targetThreadId, commandId });
    const fork = await forkSideChat({
      environmentId: threadRef.environmentId,
      input: {
        commandId,
        sourceThreadId: threadRef.threadId,
        targetThreadId,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the server as the thread title, shared by every viewer
        title: "Side chat",
      },
    });
    if (fork._tag === "Failure") {
      if (!isAtomCommandOutcomeUnknown(fork)) unconfirmedForks.clear(threadRef, commandId);
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    if (!(await waitForThreadShell(targetRef))) {
      if (reused !== null) unconfirmedForks.clear(threadRef, commandId);
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      return false;
    }
    unconfirmedForks.clear(threadRef, commandId);
    const sideChat = readShell(targetThreadId);
    if (sideChat === null || sideChat.archivedAt !== null) {
      input.onError(m(msg("The side chat is no longer available.")));
      return false;
    }
    // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && sideChatHasStarted(sideChat)) {
      return start(threadRef, content, openPanel, false);
    }
    // A recovered fork may belong to another client even if it still has no messages.
    const discard = () => {
      if (reused !== null || readShell(targetThreadId)?.archivedAt !== null) return;
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    };
    if (runtimeMode !== sideChat.runtimeMode) {
      const mode = await setThreadRuntimeMode({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, runtimeMode, createdAt: new Date().toISOString() },
      });
      if (mode._tag === "Failure") {
        reportFailure(mode, m(msg("Could not set the side chat's permission mode.")));
        discard();
        return false;
      }
    }
    // Send before showing the tab: closing a tab whose side chat has no run deletes it.
    if (message) {
      const { titleSeed, draftAttachments: _draftAttachments, ...turnMessage } = message;
      const turnId = CommandId.make(randomUUID());
      const messageId = newMessageId();

      unconfirmedForks.write(threadRef, { targetThreadId, commandId: turnId, messageId }, turnKey);
      const turn = await startThreadTurn({
        environmentId: threadRef.environmentId,
        input: {
          commandId: turnId,
          threadId: targetThreadId,
          message: { messageId, role: "user", ...turnMessage },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          titleSeed,
          runtimeMode,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
          resendAfterSocketLoss: false,
        },
      });
      if (turn._tag === "Failure") {
        if (!isAtomCommandOutcomeUnknown(turn)) {
          unconfirmedForks.clear(threadRef, turnId, turnKey);
          discard();
        }
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        return false;
      }
      unconfirmedForks.clear(threadRef, turnId, turnKey);
    } else {
      const drafts = useComposerDraftStore.getState();
      if (modelSelection !== undefined) drafts.setModelSelection(targetRef, modelSelection);
      if (draft !== undefined) drafts.setPrompt(targetRef, draft);
    }
    openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
    return true;
  };
  const begin = async (content: SideChatStart) => {
    const { threadRef } = input;
    if (!threadRef || pendingRef.current) return false;
    pendingRef.current = true;
    return start(threadRef, content, startPanelOpen()).finally(() => {
      pendingRef.current = false;
    });
  };
  return {
    available: input.threadRef !== null,
    moveQueued: useStableCallback(async (runId: RunId, sideChatId: ThreadId | null) => {
      const { threadRef } = input;
      if (!threadRef) return;
      const openPanel = startPanelOpen();
      const result = await moveQueuedRun({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, runId, sideChatId },
      });
      if (result._tag === "Failure") {
        reportFailure(result, m(msg("Could not move the queued message.")));
        return;
      }
      const targetRef = scopeThreadRef(threadRef.environmentId, result.value);
      if (!(await waitForThreadShell(targetRef))) {
        input.onError(m(msg("The side chat was created, but it did not reach this client.")));
        return;
      }
      openPanel(() => useRightPanelStore.getState().openThread(threadRef, result.value));
    }),
    open: useStableCallback((message?: SideChatMessage) => begin(message ? { message } : {})),
    openDraft: useStableCallback((draft: string) => {
      if (!input.threadRef || pendingRef.current) return false;
      void begin({ draft });
      return true;
    }),
  };
}
