import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { forkLaunchBotThread } from "@t3tools/client-runtime/state/fork-bots";
import { useEffect } from "react";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { useThreadShells } from "../../state/entities";
import { launchBotStep } from "./fork-launch-bot";

const launchedAt = Date.now();
let decided = false;
let homeShown = false;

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
    if (homeVisible) homeShown = true;
    if (decided || target === null) return;
    const threadOpen =
      rootNavigationRef.isReady() &&
      (rootNavigationRef.getRootState()?.routes.some((route) => route.name === "Thread") ?? false);
    const step = launchBotStep({
      homeVisible,
      homeShown,
      threadOpen,
      sinceLaunchMs: Date.now() - launchedAt,
    });
    if (step === "wait") return;
    decided = true;
    if (step === "open") open(target);
  }, [homeVisible, open, target]);
}
