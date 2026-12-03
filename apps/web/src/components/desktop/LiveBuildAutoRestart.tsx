import { useAtomValue } from "@effect/atom-react";
import { useEffect } from "react";

import {
  liveBuildAutoRestartAtom,
  restartIntoPendingBuild,
  useDesktopLiveBuildState,
} from "../../state/desktopLiveBuild";
import { restartInterruptedThreadCountAtom } from "../../state/threads";

// A thread between two runs reads as stopped for a moment; the restart waits that out.
const QUIET_BEFORE_RESTART_MS = 3_000;

/** Finishes an upgrade that changes the backend: restarts it as soon as no task runs. */
export function LiveBuildAutoRestart() {
  const armed = useAtomValue(liveBuildAutoRestartAtom);
  const restartWaiting = useDesktopLiveBuildState()?.status === "restart-required";
  // Null while the tasks that run are not known; the restart waits for an answer.
  const idle = useAtomValue(restartInterruptedThreadCountAtom) === 0;
  const due = armed && restartWaiting && idle;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer: the restart starts after a quiet moment and is dropped when a task starts in it
  useEffect(() => {
    if (!due) return;
    const timer = window.setTimeout(() => void restartIntoPendingBuild(), QUIET_BEFORE_RESTART_MS);
    return () => window.clearTimeout(timer);
  }, [due]);
  return null;
}
