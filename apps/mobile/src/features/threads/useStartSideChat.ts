import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import {
  CommandId,
  MessageId,
  ThreadId,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as SecureStore from "expo-secure-store";
import { useMessages, msg, useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { waitForThreadShell } from "./threadForkNavigation";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
// Secure store keys allow only letters, digits, ".", "-" and "_".
const secureKey = (key: string) => key.replace(/[^\w.-]/g, "_");
const unconfirmedForks = makeUnconfirmedSideChatForks(() => ({
  getItem: (key) => SecureStore.getItem(secureKey(key), deviceOnly),
  setItem: (key, value) => SecureStore.setItem(secureKey(key), value, deviceOnly),
  removeItem: (key) => void SecureStore.deleteItemAsync(secureKey(key), deviceOnly),
}));

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & { readonly titleSeed: string };

/**
 * Forks `source` at its latest stable point into a side chat, sends `message` there, and opens
 * it like any linked thread. Resolves false when the side chat did not start. `settings` are
 * what the parent's composer would send, which its thread gets only on its next send.
 */
export function useStartSideChat() {
  const m = useMessages();
  const gt = useGT();
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, { reportFailure: false });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const openLinkedThread = useOpenLinkedThread();

  const alertFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    Dialog.alert(gt`Side chat not started`, errorDisplayMessage(error, m) ?? fallback);
  };

  const start = async (
    source: ScopedThreadRef,
    message: SideChatMessage,
    settings: { readonly runtimeMode: RuntimeMode; readonly modelSelection: ModelSelection },
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const readShell = (threadId: ThreadId) =>
      appAtomRegistry.get(
        environmentThreadShells.threadShellAtom(scopeThreadRef(source.environmentId, threadId)),
      );
    const finishOpen = (targetThreadId: ThreadId, fallbackTitle: string) => {
      unconfirmedForks.write(source, null);
      armAgentAwarenessLiveActivityForLocalWork({
        environmentId: source.environmentId,
        threadTitle: message.titleSeed || fallbackTitle,
        projectTitle:
          appAtomRegistry.get(environmentServerConfigsAtom).get(source.environmentId)?.environment
            .label ?? "T3 Code",
      });
      openLinkedThread({ environmentId: source.environmentId, threadId: targetThreadId });
      return true;
    };
    const reusable = reuseUnconfirmed ? unconfirmedForks.readReusable(source, readShell) : null;
    if (reusable?._tag === "open") {
      return finishOpen(
        reusable.targetThreadId,
        readShell(reusable.targetThreadId)?.title ?? m(msg("Side chat")),
      );
    }
    const reused = reusable?.fork ?? null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: ThreadId.make(uuidv4()),
      commandId: CommandId.make(uuidv4()),
    };
    const pendingTurn = reused?.turn;
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () =>
      void deleteThread({
        environmentId: source.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    if (pendingTurn === undefined) {
      // Stored before sending so an app restart while the fork is in flight still resends it.
      unconfirmedForks.write(source, { targetThreadId, commandId });
      const fork = await forkSideChat({
        environmentId: source.environmentId,
        input: {
          commandId,
          sourceThreadId: source.threadId,
          targetThreadId,
          title: m(msg("Side chat")),
          creationSource: "mobile",
        },
      });
      const outcomeUnknown =
        fork._tag === "Failure" &&
        (isAtomCommandOutcomeUnknown(fork) || isAtomCommandInterrupted(fork));
      if (!outcomeUnknown) unconfirmedForks.write(source, null);
      if (fork._tag === "Failure") {
        alertFailure(fork, gt`Could not start a side chat.`);
        return false;
      }
    }
    const targetRef = scopeThreadRef(source.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      // A side chat with an unconfirmed turn may already be running; keep it for retry.
      if (pendingTurn !== undefined) {
        Dialog.alert(
          gt`Side chat not started`,
          gt`The side chat was created, but it did not reach this device.`,
        );
        return false;
      }
      discard();
      // The resent fork's side chat was deleted since; start a new one instead.
      if (reused !== null) return start(source, message, settings, false);
      Dialog.alert(
        gt`Side chat not started`,
        gt`The side chat was created, but it did not reach this device.`,
      );
      return false;
    }
    const sideChat = readShell(targetThreadId);
    if (sideChat === null) {
      Dialog.alert(gt`Side chat not started`, gt`The side chat is no longer available.`);
      if (pendingTurn === undefined) discard();
      return false;
    }
    if (reused !== null && sideChatHasStarted(sideChat)) {
      if (pendingTurn !== undefined) {
        return finishOpen(targetThreadId, sideChat.title);
      }
      // A reused side chat not yet loaded at the retry may turn out to have its own run.
      return start(source, message, settings, false);
    }
    if (pendingTurn === undefined && settings.runtimeMode !== sideChat.runtimeMode) {
      const mode = await setRuntimeMode({
        environmentId: source.environmentId,
        input: {
          threadId: targetThreadId,
          runtimeMode: settings.runtimeMode,
          createdAt: new Date().toISOString(),
        },
      });
      if (mode._tag === "Failure") {
        alertFailure(mode, gt`Could not set the side chat's permission mode.`);
        discard();
        return false;
      }
    }
    const { titleSeed, ...content } = message;
    const turnIdentity = pendingTurn ?? {
      commandId: CommandId.make(uuidv4()),
      messageId: MessageId.make(uuidv4()),
    };
    // Stored before sending so a lost reply or restart reuses this turn instead of forking again.
    unconfirmedForks.write(source, { targetThreadId, commandId, turn: turnIdentity });
    const turn = await startTurn({
      environmentId: source.environmentId,
      input: {
        commandId: turnIdentity.commandId,
        threadId: targetThreadId,
        message: { messageId: turnIdentity.messageId, role: "user", ...content },
        modelSelection: settings.modelSelection,
        titleSeed,
        runtimeMode: settings.runtimeMode,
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
          return finishOpen(targetThreadId, latestShell.title);
        }
        alertFailure(turn, gt`Could not send the side chat message.`);
        return false;
      }
      unconfirmedForks.write(source, null);
      alertFailure(turn, gt`Could not send the side chat message.`);
      discard();
      return false;
    }
    return finishOpen(targetThreadId, sideChat.title);
  };
  return (
    source: ScopedThreadRef,
    message: SideChatMessage,
    settings: { readonly runtimeMode: RuntimeMode; readonly modelSelection: ModelSelection },
  ) => start(source, message, settings);
}
