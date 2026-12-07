import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { forkLaunchBotThread } from "@t3tools/client-runtime/state/fork-bots";
import { useEffect } from "react";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { useThreadShells } from "../../state/entities";

// ponytail: a fixed window stands in for "shells loaded", which mobile has no signal for.
const LAUNCH_WINDOW_MS = 8_000;
const launchedAt = Date.now();
let decided = false;

/**
 * fork: bots. A cold start that lands on the thread list opens the Chief of staff bot's thread
 * once it loads. A link, a reopened chat, or anything the user opened first wins.
 */
export function useForkOpenLaunchBot(
  homeVisible: boolean,
  open: (thread: EnvironmentThreadShell) => void,
) {
  const target = forkLaunchBotThread(useThreadShells(), null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the launch bot once its shell arrives
  useEffect(() => {
    if (decided || target === null) return;
    decided = true;
    const threadOpen =
      rootNavigationRef.isReady() &&
      rootNavigationRef.getRootState()?.routes.some((route) => route.name === "Thread");
    if (!homeVisible || threadOpen || Date.now() - launchedAt > LAUNCH_WINDOW_MS) return;
    open(target);
  }, [homeVisible, open, target]);
}
