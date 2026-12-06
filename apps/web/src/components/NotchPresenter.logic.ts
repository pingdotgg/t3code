import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { DesktopNotchThread, DesktopNotchTone } from "@t3tools/contracts";

import { resolveThreadStatusPill, type ThreadStatusInput } from "./Sidebar.logic";

export const NOTCH_MAX_THREADS = 5;
const NOTCH_TEXT_MAX_LENGTH = 200;

// What needs the user leads, then what finished, then what is still going.
const NOTCH_TONE_RANK: Record<DesktopNotchTone, number> = {
  approval: 0,
  input: 1,
  guest: 2,
  failed: 3,
  plan: 4,
  done: 5,
  working: 6,
};

export type NotchThreadShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "title" | "updatedAt" | "archivedAt"
> &
  ThreadStatusInput;

export interface NotchThreadInput {
  readonly thread: NotchThreadShell;
  readonly lastVisitedAt: string | undefined;
  readonly project: string | null;
}

export function buildNotchThreads(
  inputs: ReadonlyArray<NotchThreadInput>,
  translate: (label: string) => string,
): { readonly threads: ReadonlyArray<DesktopNotchThread>; readonly moreCount: number } {
  const entries: Array<{ readonly thread: DesktopNotchThread; readonly updatedAt: string }> = [];
  for (const { thread, lastVisitedAt, project } of inputs) {
    if (thread.archivedAt !== null) continue;
    const pill = resolveThreadStatusPill({ thread: { ...thread, lastVisitedAt } });
    // Waiting threads are blocked on another thread, and offline ones on a connection, not on the user.
    if (pill === null || pill.tone === "waiting" || pill.tone === "offline") continue;
    entries.push({
      updatedAt: thread.updatedAt,
      thread: {
        environmentId: thread.environmentId,
        threadId: thread.id,
        title: thread.title.slice(0, NOTCH_TEXT_MAX_LENGTH),
        project: project?.slice(0, NOTCH_TEXT_MAX_LENGTH) ?? null,
        tone: pill.tone,
        label: translate(pill.label),
      },
    });
  }
  entries.sort(
    (a, b) =>
      NOTCH_TONE_RANK[a.thread.tone] - NOTCH_TONE_RANK[b.thread.tone] ||
      b.updatedAt.localeCompare(a.updatedAt),
  );
  return {
    threads: entries.slice(0, NOTCH_MAX_THREADS).map((entry) => entry.thread),
    moreCount: Math.max(0, entries.length - NOTCH_MAX_THREADS),
  };
}
