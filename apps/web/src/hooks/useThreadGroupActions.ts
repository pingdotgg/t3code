import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { HomeId, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { threadGroupChoices } from "../lib/homeGroups";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { homeEnvironment, homeEnvironmentIdAtom, homesAtom } from "../state/home";
import { useAtomCommand } from "../state/use-atom-command";

const ADD_PREFIX = "add-to-group:";
const REMOVE_PREFIX = "remove-from-group:";

/** "Hand to Home group" and "Remove from Home group" on a thread's menu, run on the Home environment. */
export function useThreadGroupActions() {
  const watch = useAtomCommand(homeEnvironment.watch, { reportFailure: false });
  const unwatch = useAtomCommand(homeEnvironment.unwatch, { reportFailure: false });

  const readGroups = (threadRef: ScopedThreadRef) =>
    threadGroupChoices(appAtomRegistry.get(homesAtom), {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
    });

  /** Runs a group menu action. False when the action is not a group action. */
  const runGroupAction = async (action: string, threadRef: ScopedThreadRef): Promise<boolean> => {
    const adding = action.startsWith(ADD_PREFIX);
    if (!adding && !action.startsWith(REMOVE_PREFIX)) return false;
    const homeId = HomeId.make(action.slice((adding ? ADD_PREFIX : REMOVE_PREFIX).length));
    const homeEnvironmentId = appAtomRegistry.get(homeEnvironmentIdAtom);
    if (homeEnvironmentId === null) return true;
    const input = {
      homeId,
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
    };
    const result = adding
      ? await watch({ environmentId: homeEnvironmentId, input })
      : await unwatch({ environmentId: homeEnvironmentId, input });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: adding ? m(msg("Could not add to group")) : m(msg("Could not remove from group")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
    return true;
  };

  return { readGroups, runGroupAction };
}
