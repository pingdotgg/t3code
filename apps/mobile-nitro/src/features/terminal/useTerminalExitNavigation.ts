import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useRef } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import type { DetailRoutes } from "../../routes.ts";

/**
 * apps/mobile's useTerminalExitNavigation: leaves a terminal screen whose shell exited, to another
 * live terminal of the thread, else back. Navigation acts on the top route, so a shell that exits
 * while another screen is on top waits until its own screen is focused again.
 */
export function useTerminalExitNavigation(target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly readFallbackTerminalId: () => string | null;
  readonly onSwitchTerminal?: ((terminalId: string) => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const pendingRef = useRef(false);

  const navigateAway = useEffectEvent(() => {
    const fallbackTerminalId = target.readFallbackTerminalId();
    if (fallbackTerminalId !== null) {
      if (target.onSwitchTerminal !== undefined) {
        target.onSwitchTerminal(fallbackTerminalId);
        return;
      }
      navigation.replace("ThreadTerminal", {
        environmentId: target.environmentId,
        threadId: target.threadId,
        terminalId: fallbackTerminalId,
      });
      return;
    }
    if (target.onClose !== undefined) {
      target.onClose();
      return;
    }
    if (navigation.canGoBack()) navigation.goBack();
  });

  // Focus subscription for the screen's lifetime; an exit behind another screen navigates on return.
  useEffect(
    () =>
      navigation.addListener("focus", () => {
        if (!pendingRef.current) return;
        pendingRef.current = false;
        navigateAway();
      }),
    [navigation],
  );

  return {
    exited: () => {
      if (navigation.isFocused()) {
        navigateAway();
        return;
      }
      pendingRef.current = true;
    },
    /** A shell that runs again before the screen regains focus keeps the screen. */
    restarted: () => {
      pendingRef.current = false;
    },
  };
}
