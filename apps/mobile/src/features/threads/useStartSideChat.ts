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
  readSideChatForRetry,
  sideChatRuntimeMode,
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
  removeItem: (key) => SecureStore.deleteItemAsync(secureKey(key), deviceOnly),
}));

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & {
  readonly titleSeed: string;
  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
};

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
    const turnKey = sideChatTurnKey(message);
    const reused = reuseUnconfirmed
      ? unconfirmedForks.readReusable(source, readShell, turnKey)
      : null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: ThreadId.make(uuidv4()),
      commandId: CommandId.make(uuidv4()),
    };
    const retry = reused?.messageId !== undefined;
    if (!retry) {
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
      if (!isAtomCommandOutcomeUnknown(fork)) unconfirmedForks.clear(source, commandId);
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
    if (!retry && !(await waitForThreadShell(targetRef))) {
      discard();
      if (reused !== null) return start(source, message, settings, false);
      Dialog.alert(
        gt`Side chat not started`,
        gt`The side chat was created, but it did not reach this device.`,
      );
      return false;
    }
    const sideChat = retry
      ? await readSideChatForRetry(appAtomRegistry, orchestrationEnvironment, targetRef)
      : readShell(targetThreadId);
    if (sideChat === "removed") {
      unconfirmedForks.clear(source, commandId, turnKey);
      return start(source, message, settings, false);
    }
    if (sideChat === null || sideChat.archivedAt !== null) {
      if (!retry) discard();
      Dialog.alert(gt`Side chat not started`, gt`The side chat is no longer available.`);
      return false;
    }
    const wasAlreadyStarted = sideChatHasStarted(sideChat);
    // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
    if (!retry && reused !== null && wasAlreadyStarted) {
      return start(source, message, settings, false);
    }
    const runtimeMode = sideChatRuntimeMode(settings.runtimeMode, sideChat.runtimeMode, retry);
    if (runtimeMode === null) {
      Dialog.alert(gt`Side chat not started`, gt`Could not set the side chat's permission mode.`);
      return false;
    }
    if (!retry && runtimeMode !== sideChat.runtimeMode) {
      const mode = await setRuntimeMode({
        environmentId: source.environmentId,
        input: {
          threadId: targetThreadId,
          runtimeMode,
          createdAt: new Date().toISOString(),
        },
      });
      if (mode._tag === "Failure") {
        alertFailure(mode, gt`Could not set the side chat's permission mode.`);
        discard();
        return false;
      }
    }
    const { titleSeed, draftAttachments: _draftAttachments, ...content } = message;
    const turnId = retry ? commandId : CommandId.make(uuidv4());
    const messageId = reused?.messageId ?? MessageId.make(uuidv4());
    if (!retry)
      unconfirmedForks.write(source, { targetThreadId, commandId: turnId, messageId }, turnKey);
    const turn = await startTurn({
      environmentId: source.environmentId,
      input: {
        commandId: turnId,
        threadId: targetThreadId,
        message: { messageId, role: "user", ...content },
        modelSelection: settings.modelSelection,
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
      if (!isAtomCommandOutcomeUnknown(turn, retry)) {
        unconfirmedForks.clear(source, turnId, turnKey);
        discard();
      }
      alertFailure(turn, gt`Could not send the side chat message.`);
      return false;
    }
    unconfirmedForks.clear(source, turnId, turnKey);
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
