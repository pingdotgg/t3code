import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { toastManager } from "../../ui/toast";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";

/** Conversations on screen, which keep to themselves what a person marked unread by hand. */
const onScreen = new Set<(environmentId: EnvironmentId) => void>();

/** Runs `clear` in a conversation on screen when its server is asked to mark everything read. */
export function useOnPingMarkAllRead(environmentId: EnvironmentId, clear: () => void) {
  const onMark = useEffectEvent((marked: EnvironmentId) => {
    if (marked === environmentId) clear();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the menu and the key that mark everything read live outside this conversation
  useEffect(() => {
    const listener = (marked: EnvironmentId) => onMark(marked);
    onScreen.add(listener);
    return () => void onScreen.delete(listener);
  }, []);
}

/** Marks every channel and direct message read. Only while the `shortcuts` flag is on. */
export function usePingMarkAllRead(environmentId: EnvironmentId) {
  const gt = useGT();
  const act = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging",
    reportFailure: false,
  });
  return () => {
    for (const clear of onScreen) clear(environmentId);
    void act({ environmentId, input: { _tag: "markAllRead" } }).then((result) => {
      if (result._tag !== "Success")
        toastManager.add({
          type: "error",
          title: gt`Couldn't mark everything read`,
          description: teamRelayFailure(squashAtomCommandFailure(result)) ?? undefined,
        });
    });
  };
}
