import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { SidebarTopStatusKind } from "../components/Sidebar.logic";

/** Upstream's kinds, plus worktree setup and action, which upstream's detailed row labels on its own. */
export type ThreadTopStatusKind = SidebarTopStatusKind | "preparing" | "action";

/** The status a compact thread row or a bot row names, or null for none. */
export function resolveSidebarV2TopStatus(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
}): ThreadTopStatusKind | null {
  if (input.status === "preparing") return "preparing";
  if (input.status === "working") return "working";
  if (input.status === "waiting") return "waiting";
  if (input.status === "approval") return "approval";
  if (input.status === "input" || input.status === "action" || input.status === "request") {
    return input.status;
  }
  if (input.status === "failed" || input.status === "limited") return input.status;
  if (input.isWoke) return "woke";
  return input.isUnread ? "done" : null;
}
