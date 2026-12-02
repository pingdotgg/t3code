import type { ThreadId, WorktreeSetupSnapshot } from "@t3tools/contracts";
import {
  holdWorktreeSetupSnapshot,
  type HeldWorktreeSetup,
} from "@t3tools/client-runtime/worktree-setup";

/** A subscription can close or replay an older value during the setup handoff. */
export function resolveWorktreeSetupSnapshot(
  threadId: ThreadId | null,
  latest: WorktreeSetupSnapshot | null | undefined,
  held: HeldWorktreeSetup | null,
): HeldWorktreeSetup | null {
  const previous = held?.snapshot.threadId === threadId ? held : null;
  if (latest === undefined || (latest !== null && latest.threadId !== threadId)) return previous;
  return holdWorktreeSetupSnapshot(previous, latest);
}

function setupWentWrong(snapshot: WorktreeSetupSnapshot): boolean {
  return (
    snapshot.phase === "failed" ||
    snapshot.phase === "cancelled" ||
    (snapshot.phase === "done" &&
      snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed"))
  );
}

/**
 * Before handoff the full card shows. After it, running setup is a chip on the live Working
 * fold, so the card stays only while no fold carries that chip; setup that went wrong shows a summary.
 */
export function worktreeSetupCardMode(
  snapshot: WorktreeSetupSnapshot,
  handedOff: boolean,
  chipCarried: boolean,
): "card" | "summary" | null {
  if (!handedOff) return "card";
  if (snapshot.phase === "running") return chipCarried ? null : "card";
  return setupWentWrong(snapshot) ? "summary" : null;
}
