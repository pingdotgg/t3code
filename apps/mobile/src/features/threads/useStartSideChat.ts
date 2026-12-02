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
  CommandId,
  MessageId,
  ThreadId,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react-native";
import { useRef } from "react";
import { m } from "../../i18n/messages";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { waitForThreadShell } from "./threadForkNavigation";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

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
  const gt = useGT();
  // A fork whose reply was lost may exist; the next attempt resends it instead of making another.
  const unconfirmedForkRef = useRef<{
    readonly source: ScopedThreadRef;
    readonly targetThreadId: ThreadId;
    readonly commandId: CommandId;
  } | null>(null);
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
    Dialog.alert(gt("Side chat not started"), errorDisplayMessage(error, m) ?? fallback);
  };

  return async (
    source: ScopedThreadRef,
    message: SideChatMessage,
    settings: { readonly runtimeMode: RuntimeMode; readonly modelSelection: ModelSelection },
  ): Promise<boolean> => {
    const unconfirmed = unconfirmedForkRef.current;
    const { targetThreadId, commandId } =
      unconfirmed !== null &&
      unconfirmed.source.environmentId === source.environmentId &&
      unconfirmed.source.threadId === source.threadId
        ? unconfirmed
        : { targetThreadId: ThreadId.make(uuidv4()), commandId: CommandId.make(uuidv4()) };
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
    unconfirmedForkRef.current = isAtomCommandOutcomeUnknown(fork)
      ? { source, targetThreadId, commandId }
      : null;
    if (fork._tag === "Failure") {
      alertFailure(fork, gt("Could not start a side chat."));
      return false;
    }
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () =>
      void deleteThread({
        environmentId: source.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    const targetRef = scopeThreadRef(source.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      Dialog.alert(
        gt("Side chat not started"),
        gt("The side chat was created, but it did not reach this device."),
      );
      discard();
      return false;
    }
    const sideChat = appAtomRegistry.get(environmentThreadShells.threadShellAtom(targetRef));
    if (sideChat === null) {
      Dialog.alert(gt("Side chat not started"), gt("The side chat is no longer available."));
      discard();
      return false;
    }
    if (settings.runtimeMode !== sideChat.runtimeMode) {
      const mode = await setRuntimeMode({
        environmentId: source.environmentId,
        input: {
          threadId: targetThreadId,
          runtimeMode: settings.runtimeMode,
          createdAt: new Date().toISOString(),
        },
      });
      if (mode._tag === "Failure") {
        alertFailure(mode, gt("Could not set the side chat's permission mode."));
        discard();
        return false;
      }
    }
    const { titleSeed, ...content } = message;
    const turn = await startTurn({
      environmentId: source.environmentId,
      input: {
        threadId: targetThreadId,
        message: { messageId: MessageId.make(uuidv4()), role: "user", ...content },
        modelSelection: settings.modelSelection,
        titleSeed,
        runtimeMode: settings.runtimeMode,
        interactionMode: "default",
        createdAt: new Date().toISOString(),
      },
    });
    if (turn._tag === "Failure") {
      alertFailure(turn, gt("Could not send the side chat message."));
      discard();
      return false;
    }
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: source.environmentId,
      threadTitle: titleSeed || sideChat.title,
      projectTitle:
        appAtomRegistry.get(environmentServerConfigsAtom).get(source.environmentId)?.environment
          .label ?? "AgentVela",
    });
    openLinkedThread({ environmentId: source.environmentId, threadId: targetThreadId });
    return true;
  };
}
