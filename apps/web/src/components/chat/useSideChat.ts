import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  CommandId,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { useRef } from "react";

import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

const unconfirmedForks = makeUnconfirmedSideChatForks(() => window.sessionStorage);

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & { readonly titleSeed: string };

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
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { message, draft } = content;
    const { runtimeMode, modelSelection } = input.readSettings();
    const readShell = (targetThreadId: ThreadId) =>
      readThreadShell(scopeThreadRef(threadRef.environmentId, targetThreadId));
    const reusable = reuseUnconfirmed ? unconfirmedForks.readReusable(threadRef, readShell) : null;
    if (reusable?._tag === "open") {
      useRightPanelStore.getState().openThread(threadRef, reusable.targetThreadId);
      return true;
    }
    const reused = reusable?.fork ?? null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: newThreadId(),
      commandId: CommandId.make(randomUUID()),
    };
    const pendingTurn = reused?.turn;
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () =>
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    if (pendingTurn === undefined) {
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
      const outcomeUnknown =
        fork._tag === "Failure" &&
        (isAtomCommandOutcomeUnknown(fork) || isAtomCommandInterrupted(fork));
      if (!outcomeUnknown) unconfirmedForks.write(threadRef, null);
      if (fork._tag === "Failure") {
        reportFailure(fork, m(msg("Could not start a side chat.")));
        return false;
      }
    }
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      // A side chat with an unconfirmed turn may already be running; keep it for retry.
      if (pendingTurn !== undefined) {
        input.onError(m(msg("The side chat was created, but it did not reach this client.")));
        return false;
      }
      discard();
      // The resent fork's side chat was deleted since; start a new one instead.
      if (reused !== null) return start(threadRef, content, false);
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      return false;
    }
    const sideChat = readShell(targetThreadId);
    if (sideChat === null) {
      input.onError(m(msg("The side chat is no longer available.")));
      if (pendingTurn === undefined) discard();
      return false;
    }
    if (reused !== null && sideChatHasStarted(sideChat)) {
      if (pendingTurn !== undefined) {
        unconfirmedForks.write(threadRef, null);
        useRightPanelStore.getState().openThread(threadRef, targetThreadId);
        return true;
      }
      // A reused side chat not yet loaded at the retry may turn out to have its own run.
      return start(threadRef, content, false);
    }
    if (pendingTurn === undefined && runtimeMode !== sideChat.runtimeMode) {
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
      const { titleSeed, ...content } = message;
      const turnIdentity = pendingTurn ?? {
        commandId: CommandId.make(randomUUID()),
        messageId: newMessageId(),
      };
      // Stored before sending so a lost reply or reload reuses this turn instead of forking again.
      unconfirmedForks.write(threadRef, { targetThreadId, commandId, turn: turnIdentity });
      const turn = await startThreadTurn({
        environmentId: threadRef.environmentId,
        input: {
          commandId: turnIdentity.commandId,
          threadId: targetThreadId,
          message: { messageId: turnIdentity.messageId, role: "user", ...content },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          titleSeed,
          runtimeMode,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
          // The server confirms a resent command id from its receipt, so a lost reply cannot
          // restore a question it already accepted.
          resendUntilAnswered: true,
        },
      });
      if (turn._tag === "Failure") {
        const turnOutcomeUnknown =
          isAtomCommandOutcomeUnknown(turn) || isAtomCommandInterrupted(turn);
        if (turnOutcomeUnknown) {
          const latestShell = readShell(targetThreadId);
          if (latestShell !== null && sideChatHasStarted(latestShell)) {
            unconfirmedForks.write(threadRef, null);
            useRightPanelStore.getState().openThread(threadRef, targetThreadId);
            return true;
          }
          reportFailure(turn, m(msg("Could not send the side chat message.")));
          return false;
        }
        unconfirmedForks.write(threadRef, null);
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        discard();
        return false;
      }
      unconfirmedForks.write(threadRef, null);
    } else {
      const drafts = useComposerDraftStore.getState();
      if (modelSelection !== undefined) drafts.setModelSelection(targetRef, modelSelection);
      if (draft !== undefined) drafts.setPrompt(targetRef, draft);
    }
    useRightPanelStore.getState().openThread(threadRef, targetThreadId);
    return true;
  };
  const begin = async (content: SideChatStart) => {
    const { threadRef } = input;
    if (!threadRef || pendingRef.current) return false;
    pendingRef.current = true;
    return start(threadRef, content).finally(() => {
      pendingRef.current = false;
    });
  };
  return {
    available: input.threadRef !== null,
    open: useStableCallback((message?: SideChatMessage) => begin(message ? { message } : {})),
    openDraft: useStableCallback((draft: string) => {
      if (!input.threadRef || pendingRef.current) return false;
      void begin({ draft });
      return true;
    }),
  };
}
