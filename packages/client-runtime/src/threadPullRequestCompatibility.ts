import type {
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  PullRequestDetail,
  ThreadPullRequestLink,
  ThreadId,
  ThreadPullRequestKey,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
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

export function linkedPrWatchActions(
  thread: EnvironmentThreadShell | null,
  capabilities: ExecutionEnvironmentCapabilities | undefined,
  link: ThreadPullRequestLink,
  m: M,
) {
  if (
    !thread ||
    !capabilities?.threadPullRequestWatch ||
    link.source === "stack-dismissed" ||
    (link.snapshot && link.snapshot.state !== "open")
  )
    return [];
  const { host, repository, number, watch } = link;
  const key = threadPullRequestKeyOf(link);
  const [tracking] = threadPrTrackingActions(thread, capabilities, m, {
    key,
    isDraft: link.snapshot?.isDraft ?? false,
  });
  const input = { threadId: thread.id, host, repository, number, watching: !watch };
  const start = !watch && canStartThreadPullRequestWatch(thread);
  return [
    ...(start && capabilities.threadPullRequestSnooze
      ? [
          {
            id: "snooze",
            title: m(msg("Snooze until next update")),
            icon: "clock",
            input: { ...input, delivery: "snooze" as const },
          },
        ]
      : []),
    ...(tracking
      ? [{ id: tracking.id, title: tracking.label, icon: "bell", input: tracking.input }]
      : []),
    ...((watch && !watch.inbox) || start
      ? [
          {
            id: watch ? "unwatch" : "watch",
            title: watch
              ? m(msg("Stop watching"))
              : capabilities.threadPullRequestInbox
                ? m(msg("Watch with agent"))
                : m(msg("Watch for changes")),
            icon: watch ? "eye.slash" : "eye",
            input,
          },
        ]
      : []),
  ];
}

export function pullRequestTrackingChoices(
  threads: readonly EnvironmentThreadShell[],
  environmentId: EnvironmentId,
  capabilities: ExecutionEnvironmentCapabilities | undefined,
  detail: PullRequestDetail | null,
  m: M,
) {
  if (detail?.state !== "open" || !capabilities?.threadPullRequestInbox) return [];
  const link = sourceControlClients.parseChangeRequestUrl(detail.url)?.link;
  if (!link) return [];
  const target = { key: threadPullRequestKeyOf(link), isDraft: detail.isDraft };
  const matches = threads.flatMap((thread) => {
    if (thread.environmentId !== environmentId || !thread.pullRequests.length) return [];
    const [choice] = threadPrTrackingActions(thread, capabilities, m, target);
    return choice ? [{ choice, thread }] : [];
  });
  return matches.map(({ choice, thread }) => ({
    id: choice.id + ":" + thread.id,
    title: matches.length === 1 ? choice.label : choice.label + " · " + thread.title,
    choice,
  }));
}

export function currentPrTrackingInput(
  thread: EnvironmentThreadShell | null,
  capabilities: ExecutionEnvironmentCapabilities | undefined,
  action: ThreadPrTrackingAction,
  m: M,
) {
  const live = threadPrTrackingActions(thread, capabilities, m, action.target).find(
    (item) => item.id === action.id,
  );
  return live && live.link.watch?.startedAt === action.link.watch?.startedAt ? live.input : null;
}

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
