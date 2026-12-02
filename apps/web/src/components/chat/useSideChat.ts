import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  CommandId,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef } from "react";

import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

// A fork whose reply was lost may exist; the next attempt resends it instead of making another.
// Kept per tab so a reload before the retry still resends it.
const unconfirmedForkKey = (threadRef: ScopedThreadRef) =>
  `t3code:side-chat-unconfirmed-fork:${scopedThreadKey(threadRef)}`;

const UnconfirmedFork = Schema.fromJsonString(
  Schema.Struct({ targetThreadId: ThreadId, commandId: CommandId }),
);
const decodeUnconfirmedFork = Schema.decodeOption(UnconfirmedFork);
const encodeUnconfirmedFork = Schema.encodeSync(UnconfirmedFork);

// Session storage outlives a reload; the in-memory copy covers storage that cannot be written.
const unconfirmedForksInMemory = new Map<string, typeof UnconfirmedFork.Type>();

function readUnconfirmedFork(threadRef: ScopedThreadRef) {
  const key = unconfirmedForkKey(threadRef);
  let stored: string | null = null;
  try {
    stored = window.sessionStorage.getItem(key);
  } catch {}
  return (
    (stored === null ? null : Option.getOrNull(decodeUnconfirmedFork(stored))) ??
    unconfirmedForksInMemory.get(key) ??
    null
  );
}

function writeUnconfirmedFork(
  threadRef: ScopedThreadRef,
  fork: typeof UnconfirmedFork.Type | null,
) {
  const key = unconfirmedForkKey(threadRef);
  if (fork === null) unconfirmedForksInMemory.delete(key);
  else unconfirmedForksInMemory.set(key, fork);
  try {
    if (fork === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, encodeUnconfirmedFork(fork));
  } catch {}
}

const hasStarted = (shell: NonNullable<ReturnType<typeof readThreadShell>>) =>
  shell.latestRun !== null || shell.latestUserMessageAt !== null;

/** A stored fork whose side chat already got a run (say, from a duplicated tab) is not reused. */
function readReusableFork(threadRef: ScopedThreadRef) {
  const stored = readUnconfirmedFork(threadRef);
  if (stored === null) return null;
  const shell = readThreadShell(scopeThreadRef(threadRef.environmentId, stored.targetThreadId));
  if (shell === null || !hasStarted(shell)) return stored;
  writeUnconfirmedFork(threadRef, null);
  return null;
}

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & { readonly titleSeed: string };

/**
 * Starts side chats from `threadRef`, or offers none when it is null. `open` forks the
 * thread's latest stable point, sends `message` there with `readSettings()`, the parent
 * composer's settings, and shows the tab. It resolves false when the side chat did not
 * start, or another one is still starting.
 */
export function useSideChat(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly readSettings: () => {
    readonly runtimeMode: RuntimeMode;
    readonly modelSelection: ModelSelection | undefined;
  };
  readonly onError: (message: string) => void;
}) {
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
    message: SideChatMessage | undefined,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { runtimeMode, modelSelection } = input.readSettings();
    const reused = reuseUnconfirmed ? readReusableFork(threadRef) : null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: newThreadId(),
      commandId: CommandId.make(randomUUID()),
    };
    // Stored before sending so a reload while the fork is in flight still resends it.
    writeUnconfirmedFork(threadRef, { targetThreadId, commandId });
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
    if (!outcomeUnknown) writeUnconfirmedFork(threadRef, null);
    if (fork._tag === "Failure") {
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () =>
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      discard();
      // The resent fork's side chat was deleted since; start a new one instead.
      if (reused !== null) return start(threadRef, message, false);
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      return false;
    }
    const sideChat = readThreadShell(targetRef);
    if (sideChat === null) {
      input.onError(m(msg("The side chat is no longer available.")));
      discard();
      return false;
    }
    // A reused side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && hasStarted(sideChat)) return start(threadRef, message, false);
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
      const { titleSeed, ...content } = message;
      const turn = await startThreadTurn({
        environmentId: threadRef.environmentId,
        input: {
          threadId: targetThreadId,
          message: { messageId: newMessageId(), role: "user", ...content },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          titleSeed,
          runtimeMode,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
        },
      });
      if (turn._tag === "Failure") {
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        discard();
        return false;
      }
    } else if (modelSelection !== undefined) {
      useComposerDraftStore.getState().setModelSelection(targetRef, modelSelection);
    }
    useRightPanelStore.getState().openThread(threadRef, targetThreadId);
    return true;
  };
  const open = async (message?: SideChatMessage) => {
    const { threadRef } = input;
    if (!threadRef || pendingRef.current) return false;
    pendingRef.current = true;
    return start(threadRef, message).finally(() => {
      pendingRef.current = false;
    });
  };
  return { available: input.threadRef !== null, open: useStableCallback(open) };
}
