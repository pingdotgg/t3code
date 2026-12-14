import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { WorkspaceSearchTab } from "./workspace-tabs-state";

/**
 * fork: bots-tab. The Bots tab draws the same Home list as Chats, which reads and writes the
 * `threads` search, so both tabs share one search: writes go to `threads`, and `bots` mirrors it.
 */
export function forkBotsSearchTab<Tab extends WorkspaceSearchTab>(tab: Tab) {
  return tab === "bots" ? "threads" : tab;
}

export function forkMirrorBotsSearch<Tabs extends { readonly threads: unknown }>(tabs: Tabs): Tabs {
  return { ...tabs, bots: tabs.threads };
}

export type ForkBotsTabView = "bots" | "chats" | "all";

/** fork: bots-tab. Bots lists bot threads; Chats lists the rest, and its search finds both. */
export function forkBotsTabThreads<Thread extends Pick<EnvironmentThreadShell, "botId">>(
  threads: ReadonlyArray<Thread>,
  view: ForkBotsTabView,
): ReadonlyArray<Thread> {
  if (view === "all") return threads;
  return threads.filter((thread) => (thread.botId != null) === (view === "bots"));
}
