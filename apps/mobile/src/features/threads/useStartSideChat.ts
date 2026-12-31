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
  FORGET_SIDE_CHAT_ATTEMPT,
  FORGET_SIDE_CHAT_WARNING,
  SIDE_CHAT_UNCONFIRMED,
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  sideChatTurnKey,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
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
  removeItem: (key) => SecureStore.deleteItemAsync(secureKey(key), deviceOnly),
}));

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & {
  readonly titleSeed: string;
  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
};

type SideChatSettings = {
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection: ModelSelection;
  /** Called when the message leaves. Until then only this client has its text. */
  readonly onSent?: () => void;
};

/**
 * Forks `source` at its latest stable point into a side chat, sends `message` there, and opens
 * it like any linked thread. Resolves false when the side chat did not start. `settings` are
 * what the parent's composer would send, which its thread gets only on its next send.
 */
export function useStartSideChat() {
  const m = useMessages();
  const gt = useGT();
  const confirmSideChatTurn = useAtomCommand(threadEnvironment.confirmSideChatTurn, {
    reportFailure: false,
  });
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
    settings: SideChatSettings,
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
    const targetRef = scopeThreadRef(source.environmentId, targetThreadId);
    const armActivity = (title: string) =>
      armAgentAwarenessLiveActivityForLocalWork({
        environmentId: source.environmentId,
        threadTitle: title,
        projectTitle:
          appAtomRegistry.get(environmentServerConfigsAtom).get(source.environmentId)?.environment
            .label ?? "T3 Code",
      });

    if (reused?.messageId !== undefined) {
      const confirmed = await confirmSideChatTurn({
        environmentId: targetRef.environmentId,
        input: { threadId: targetThreadId, messageId: reused.messageId },
      });
      if (isAtomCommandInterrupted(confirmed)) return false;
      if (confirmed._tag === "Failure" || !confirmed.value) {
        void Dialog.confirm({
          title: m(FORGET_SIDE_CHAT_ATTEMPT),
          message: [
            m(SIDE_CHAT_UNCONFIRMED),
            m(FORGET_SIDE_CHAT_WARNING),
            confirmed._tag === "Failure"
              ? errorDisplayMessage(squashAtomCommandFailure(confirmed), m)
              : null,
          ]
            .filter(Boolean)
            .join("\n\n"),
          confirmText: gt`Confirm`,
          destructive: true,
          onConfirm: () => unconfirmedForks.clear(source, commandId, turnKey),
        });
        return false;
      }
      unconfirmedForks.clear(source, commandId, turnKey);
      const shell = readShell(targetThreadId);
      if (shell && threadRuntimeIsActive(shell.runtime))
        armActivity(message.titleSeed || shell.title);
      openLinkedThread(targetRef);
      return true;
    }
    // Stored before sending so an app restart while the fork is in flight still resends it.
    await unconfirmedForks.write(source, { targetThreadId, commandId });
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
    if (fork._tag === "Failure") {
      if (!isAtomCommandOutcomeUnknown(fork)) unconfirmedForks.clear(source, commandId);
      alertFailure(fork, gt`Could not start a side chat.`);
      return false;
    }
    if (!(await waitForThreadShell(targetRef))) {
      if (reused !== null) unconfirmedForks.clear(source, commandId);
      Dialog.alert(
        gt`Side chat not started`,
        gt`The side chat was created, but it did not reach this device.`,
      );
      return false;
    }
    unconfirmedForks.clear(source, commandId);
    const sideChat = readShell(targetThreadId);
    if (sideChat === null || sideChat.archivedAt !== null) {
      Dialog.alert(gt`Side chat not started`, gt`The side chat is no longer available.`);
      return false;
    }
    // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && sideChatHasStarted(sideChat)) {
      return start(source, message, settings, false);
    }
    // A recovered fork may belong to another client even if it still has no messages.
    const discard = () => {
      if (reused !== null || readShell(targetThreadId)?.archivedAt !== null) return;
      void deleteThread({
        environmentId: source.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    };
    const { runtimeMode } = settings;
    if (runtimeMode !== sideChat.runtimeMode) {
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
    const turnId = CommandId.make(uuidv4());
    const messageId = MessageId.make(uuidv4());

    await unconfirmedForks.write(source, { targetThreadId, commandId: turnId, messageId }, turnKey);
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
        resendAfterSocketLoss: false,
        ...(settings.onSent && { onSent: settings.onSent }),
      },
    });
    if (turn._tag === "Failure") {
      if (!isAtomCommandOutcomeUnknown(turn)) {
        unconfirmedForks.clear(source, turnId, turnKey);
        discard();
      }
      alertFailure(turn, gt`Could not send the side chat message.`);
      return false;
    }
    unconfirmedForks.clear(source, turnId, turnKey);
    armActivity(titleSeed || sideChat.title);
    openLinkedThread(targetRef);
    return true;
  };
  return (source: ScopedThreadRef, message: SideChatMessage, settings: SideChatSettings) =>
    start(source, message, settings);
}
