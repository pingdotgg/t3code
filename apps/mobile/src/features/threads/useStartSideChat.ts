import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  confirmThreadRemovedViaFamily,
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  sideChatTurnKey,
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
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentShell } from "../../state/shell";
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
    const isRemoved = (threadId: ThreadId) => {
      const shell = appAtomRegistry.get(environmentShell.stateValueAtom(source.environmentId));
      return shell.status === "live" && shell.removedAt.has(threadId);
    };
    const isGoneOnServer = (targetThreadId: ThreadId) =>
      confirmThreadRemovedViaFamily({
        registry: appAtomRegistry,
        familyAtom: orchestrationEnvironment.threadFamily({
          environmentId: source.environmentId,
          input: { threadId: targetThreadId },
        }),
        targetThreadId,
      });
    const payloadKey = sideChatTurnKey(message);
    const reused = reuseUnconfirmed
      ? unconfirmedForks.readReusable(source, readShell, { payloadKey, isRemoved })
      : null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: ThreadId.make(uuidv4()),
      commandId: CommandId.make(uuidv4()),
    };
    const pendingTurn = reused?.turn;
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
      if (!outcomeUnknown) unconfirmedForks.clear(source, commandId);
      if (fork._tag === "Failure") {
        alertFailure(fork, gt`Could not start a side chat.`);
        return false;
      }
    }
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () =>
      void deleteThread({
        environmentId: source.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    const targetRef = scopeThreadRef(source.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      // A side chat with an unconfirmed turn may already be running; retire it only once confirmed gone.
      if (pendingTurn === undefined) {
        discard();
        // The resent fork's side chat was deleted since; start a new one instead.
        if (reused !== null) return start(source, message, settings, false);
      } else if (isRemoved(targetThreadId) || (await isGoneOnServer(targetThreadId))) {
        unconfirmedForks.clear(source, commandId);
        return start(source, message, settings, false);
      }
      Dialog.alert(
        gt`Side chat not started`,
        gt`The side chat was created, but it did not reach this device.`,
      );
      return false;
    }
    const sideChat = readShell(targetThreadId);
    if (sideChat === null || sideChat.archivedAt !== null) {
      if (pendingTurn === undefined) {
        discard();
      } else if (
        sideChat?.archivedAt != null ||
        isRemoved(targetThreadId) ||
        (await isGoneOnServer(targetThreadId))
      ) {
        unconfirmedForks.clear(source, commandId);
        return start(source, message, settings, false);
      }
      Dialog.alert(gt`Side chat not started`, gt`The side chat is no longer available.`);
      return false;
    }
    const wasAlreadyStarted = sideChatHasStarted(sideChat);
    // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
    if (pendingTurn === undefined && reused !== null && wasAlreadyStarted) {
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
        if (pendingTurn === undefined) discard();
        return false;
      }
    }
    const { titleSeed, ...content } = message;
    const turnIdentity = pendingTurn ?? {
      commandId: CommandId.make(uuidv4()),
      messageId: MessageId.make(uuidv4()),
      payloadKey,
    };
    // Stored before sending so a lost reply or restart replays this turn by receipt instead of forking again.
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
      if (!isAtomCommandOutcomeUnknown(turn) && !isAtomCommandInterrupted(turn)) {
        unconfirmedForks.clear(source, commandId);
        discard();
      }
      alertFailure(turn, gt`Could not send the side chat message.`);
      return false;
    }
    unconfirmedForks.clear(source, commandId);
    const latestShell = readShell(targetThreadId);
    if (!wasAlreadyStarted || threadRuntimeIsActive(latestShell?.runtime)) {
      armAgentAwarenessLiveActivityForLocalWork({
        environmentId: source.environmentId,
        threadTitle: titleSeed || sideChat.title,
        projectTitle:
          appAtomRegistry.get(environmentServerConfigsAtom).get(source.environmentId)?.environment
            .label ?? "T3 Code",
      });
    }
    openLinkedThread({ environmentId: source.environmentId, threadId: targetThreadId });
    return true;
  };
  return (
    source: ScopedThreadRef,
    message: SideChatMessage,
    settings: { readonly runtimeMode: RuntimeMode; readonly modelSelection: ModelSelection },
  ) => start(source, message, settings);
}
