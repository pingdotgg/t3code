import type {
  ExecutionEnvironmentCapabilities,
  ThreadId,
  ThreadPullRequestKey,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { msg, type M } from "gt-i18n";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "./threadPullRequests.ts";

/** "unsupported" until the environment's server config has loaded. */
export function threadPullRequestLinkMode(
  capabilities: ExecutionEnvironmentCapabilities | null | undefined,
) {
  return capabilities ? ("multiple" as const) : ("unsupported" as const);
}

/** The server refuses new watches on settled, archived, and subagent threads. */
export function canStartThreadPullRequestWatch(
  thread: Pick<EnvironmentThreadShell, "archivedAt" | "settledAt" | "settledOverride" | "lineage">,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.settledAt === null &&
    thread.settledOverride !== "settled" &&
    thread.lineage.relationshipToParent !== "subagent"
  );
}

/** Shared by thread menus and PR actions. Bind the key and intended change when the menu opens. */
export function threadPrTrackingActions(
  thread: EnvironmentThreadShell | null | undefined,
  capabilities: ExecutionEnvironmentCapabilities | null | undefined,
  m: M,
  target?: { readonly key: string; readonly isDraft: boolean },
) {
  if (!thread || !capabilities?.threadPullRequestWatch || !capabilities.threadPullRequestInbox)
    return [];
  const canStart = canStartThreadPullRequestWatch(thread);
  const links = visibleThreadPullRequests(thread.pullRequests).filter((link) =>
    target
      ? threadPullRequestKeyOf(link) === target.key
      : link.snapshot === null || link.snapshot.state === "open",
  );
  return links.flatMap((link) => {
    const inbox = link.watch?.inbox;
    if (!inbox && !canStart) return [];
    const draft = target?.isDraft ?? link.snapshot?.isDraft;
    const key = threadPullRequestKeyOf(link);
    const label = inbox?.once
      ? m(msg("Wake thread"))
      : inbox
        ? m(msg("Stop tracking"))
        : link.endedWatch?.inbox && !link.endedWatch.inbox.once
          ? m(msg("Resume tracking"))
          : draft
            ? m(msg("Track when ready"))
            : m(msg("Track & snooze"));
    const { host, repository, number } = link;
    return [
      {
        id: `pr-tracking:${inbox ? "stop" : "start"}:${key}` as const,
        label,
        target,
        key,
        link,
        input: {
          threadId: thread.id,
          host,
          repository,
          number,
          watching: !inbox,
          ...(!inbox && { delivery: "inbox" as const }),
        },
      },
    ];
  });
}

export type ThreadPrTrackingAction = ReturnType<typeof threadPrTrackingActions>[number];

export function planThreadPullRequestMutation({
  capabilities,
  threadId,
  reference,
  linked,
}: {
  capabilities: ExecutionEnvironmentCapabilities | null | undefined;
  threadId: ThreadId;
  reference: ThreadPullRequestKey & { readonly url: string };
  linked: boolean;
}) {
  const key = normalizeThreadPullRequestKey(reference);
  switch (threadPullRequestLinkMode(capabilities)) {
    case "multiple":
      return linked
        ? {
            type: "thread.pull-request.link" as const,
            input: { threadId, ...reference, ...key, source: "manual" as const },
          }
        : {
            type: "thread.pull-request.unlink" as const,
            input: {
              threadId,
              ...key,
            },
          };
    case "unsupported":
      return null;
  }
}
