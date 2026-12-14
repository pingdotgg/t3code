import { createForkInboxAtoms } from "@t3tools/client-runtime/state/fork-bots";
import { MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import * as Dialog from "../components/ui/Dialog";
import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { environmentThreadShells, threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";

export const forkInbox = createForkInboxAtoms(
  connectionAtomRuntime,
  environmentThreadShells.threadShellsAtom,
);

export function refreshForkWaiting(environmentId: EnvironmentId) {
  appAtomRegistry.refresh(forkInbox.questions({ environmentId, input: {} }));
}

export function useForkReply(environmentId: EnvironmentId, threadId: ThreadId) {
  const gt = useGT();
  const start = useAtomCommand(threadEnvironment.startTurn);
  return async (text: string) => {
    const thread = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
    );
    if (!thread || thread.archivedAt !== null) {
      Dialog.alert(gt`Thread unavailable`);
      return false;
    }
    const result = await start({
      environmentId,
      input: {
        threadId,
        message: { messageId: MessageId.make(uuidv4()), role: "user", text, attachments: [] },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "auto",
      },
    });
    if (result._tag === "Failure") {
      Dialog.alert(gt`An error occurred.`, gt`Try again.`);
      return false;
    }
    return true;
  };
}
