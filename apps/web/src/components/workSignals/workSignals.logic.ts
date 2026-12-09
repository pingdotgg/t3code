import type { WorkSignalsGit } from "@t3tools/contracts";

import type { SidebarThreadSummary } from "../../types";
import { agentBadgeOf } from "../issue/issueAgent.logic";

/** At most this many agent threads go into a prompt, most recently active first. */
export const THREAD_SIGNAL_LIMIT = 30;

export interface ThreadSignal {
  readonly title: string;
  readonly status: "running" | "waiting" | "done" | "idle";
  readonly lastActivity: string;
  readonly items: ReadonlyArray<string>;
}

/** The app's own agent threads linked to Azure DevOps items, as prompt context. */
export function threadSignals(
  threads: ReadonlyArray<SidebarThreadSummary>,
): ReadonlyArray<ThreadSignal> {
  return threads
    .flatMap((thread) => {
      if (thread.archivedAt !== null || thread.deletedAt !== null) return [];
      const items = (thread.issues ?? [])
        .filter((link) => link.tracker === "azure-devops")
        .map((link) => link.displayKey);
      if (items.length === 0) return [];
      return [
        {
          title: thread.title,
          status: agentBadgeOf([thread]) ?? "idle",
          lastActivity: thread.updatedAt,
          items,
        } satisfies ThreadSignal,
      ];
    })
    .toSorted((left, right) => right.lastActivity.localeCompare(left.lastActivity))
    .slice(0, THREAD_SIGNAL_LIMIT);
}

export interface WorkSignals {
  readonly git: WorkSignalsGit | { readonly unavailable: string };
  readonly agentThreads: ReadonlyArray<ThreadSignal>;
}

/** Work signals as compact JSON for a prompt: git facts (or why they are missing) and threads. */
export function workSignalsJson(input: {
  readonly git: WorkSignalsGit | null;
  readonly gitError: string | null;
  readonly threads: ReadonlyArray<SidebarThreadSummary>;
}): string {
  const signals: WorkSignals = {
    git: input.git ?? { unavailable: input.gitError ?? "No project is selected." },
    agentThreads: threadSignals(input.threads),
  };
  return JSON.stringify(signals);
}
