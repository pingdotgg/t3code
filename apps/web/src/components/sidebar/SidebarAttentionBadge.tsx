import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, useGT } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentThreadShells } from "../../state/threads";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { resolveThreadStatusPresentation } from "./SidebarThreadRow";

/** Most urgent first; the badge takes the color of the first kind with any threads. */
const KINDS = ["approval", "input", "request", "failed", "done"] as const;
type AttentionKind = (typeof KINDS)[number];

export type SidebarAttention = Readonly<Record<AttentionKind, number>> & {
  readonly total: number;
  readonly kind: AttentionKind | null;
};

/**
 * Threads the sidebar would flag for you: waiting on an approval, an answer or a guest request,
 * or finished (or failed) since you last opened them. Snoozed, settled and nested threads stay
 * quiet there, so they do here too.
 */
export function useSidebarAttention(): SidebarAttention {
  const delegatedUnderParent = useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
  return useThreadAttention((thread) => {
    const ref = { environmentId: thread.environmentId, threadId: thread.id };
    return !isShownUnderParent(ref, thread.lineage, delegatedUnderParent);
  });
}

/**
 * The same flags for one thread's side chats, which the sidebar nests out of sight: the thread
 * details toggle carries them instead. Subagents and non-side-chat forks stay out.
 */
export function useChildThreadAttention(parent: ScopedThreadRef | null): SidebarAttention {
  return useThreadAttention(
    (thread) =>
      parent !== null &&
      thread.environmentId === parent.environmentId &&
      thread.lineage.parentThreadId === parent.threadId &&
      thread.lineage.sideChat === true,
  );
}

function useThreadAttention(include: (thread: EnvironmentThreadShell) => boolean) {
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const localVisits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const now = useNowMinute();
  const counts: Record<AttentionKind, number> = {
    approval: 0,
    input: 0,
    request: 0,
    failed: 0,
    done: 0,
  };
  for (const thread of threads) {
    if (
      thread.archivedAt !== null ||
      thread.settledOverride === "settled" ||
      effectiveSnoozed(thread, { now }) ||
      !include(thread)
    ) {
      continue;
    }
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localVisits[threadKey({ environmentId: thread.environmentId, threadId: thread.id })],
    );
    const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
    if (
      status === "approval" ||
      status === "input" ||
      status === "request" ||
      status === "failed"
    ) {
      counts[status] += 1;
    } else if (hasUnseenCompletion({ ...thread, lastVisitedAt })) {
      counts.done += 1;
    }
  }
  const total = KINDS.reduce((sum, kind) => sum + counts[kind], 0);
  return { ...counts, total, kind: KINDS.find((kind) => counts[kind] > 0) ?? null };
}

/** "1 needs approval, 2 finished": what the badge counts, for its tooltip and label. */
export function useSidebarAttentionSummary(attention: SidebarAttention): string | null {
  const gt = useGT();
  if (attention.total === 0) return null;
  const parts: Array<string> = [];
  if (attention.approval > 0) {
    parts.push(gt`${{ count: attention.approval }} awaiting approval`);
  }
  if (attention.input > 0) {
    parts.push(
      gt`${plural(
        { count: attention.input },
        {
          one: part`${{ count: attention.input }} needs your input`,
          other: part`${{ count: attention.input }} need your input`,
        },
      )}`,
    );
  }
  if (attention.request > 0) {
    parts.push(gt`${{ count: attention.request }} with a guest request`);
  }
  if (attention.failed > 0) parts.push(gt`${{ count: attention.failed }} failed`);
  if (attention.done > 0) parts.push(gt`${{ count: attention.done }} finished`);
  return parts.join(", ");
}

/** A count on the corner of a panel toggle, so a closed panel still tells you. */
export function SidebarAttentionBadge({
  attention,
  surface = "page",
}: {
  attention: SidebarAttention;
  /** What the badge sits on, for the ring that sets it off the icon. */
  surface?: "page" | "sidebar";
}) {
  const gt = useGT();
  // Pop only when the count grows while you're looking: a new thread is worth a glance, but
  // collapsing the sidebar (often by shortcut) or opening a thread shouldn't move anything.
  const [seen, setSeen] = useState({ total: attention.total, arrivals: 0 });
  if (attention.total !== seen.total) {
    setSeen({
      total: attention.total,
      arrivals: attention.total > seen.total ? seen.arrivals + 1 : seen.arrivals,
    });
  }
  if (attention.kind === null) return null;
  // The exact color of the matching status icon on a sidebar row or group heading.
  const color = resolveThreadStatusPresentation(gt, {
    status: attention.kind === "done" ? "ready" : attention.kind,
    goal: false,
    woke: false,
    unread: attention.kind === "done",
  })?.className;
  return (
    <span
      key={seen.arrivals}
      aria-hidden="true"
      data-sidebar-attention={attention.kind}
      className={cn(
        "pointer-events-none absolute top-0 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 font-semibold text-3xs tabular-nums leading-none ring-2",
        // On the rail it stays with the icon, whatever the width of the button around it.
        surface === "sidebar" ? "left-1/2 ml-0.5 ring-sidebar" : "right-0 ring-background",
        // Grows out of the icon's corner; reduced motion keeps only the fade.
        seen.arrivals > 0 &&
          "origin-bottom-left transition-[opacity,scale] duration-180 ease-drawer starting:opacity-0 starting:scale-75 motion-reduce:transition-opacity",
        // Filled with the status color; the count is cut out of it in the background color.
        "bg-current",
        color,
      )}
    >
      <span className="text-background">{attention.total > 9 ? "9+" : attention.total}</span>
    </span>
  );
}
