import type {
  ExecutionEnvironmentCapabilities,
  ProjectId,
  PullRequestWebTarget,
  ThreadId,
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { findArmedAutoMergePullRequest } from "@t3tools/shared/threadPullRequests";
import { findProjectForChangeRequest } from "./changeRequestLinks.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import {
  isThreadPullRequestDismissed,
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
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

export function canWatchLinkedPullRequest({
  capabilities,
  thread,
  project,
  link,
}: {
  capabilities: ExecutionEnvironmentCapabilities | null | undefined;
  thread: Parameters<typeof canStartThreadPullRequestWatch>[0] | null;
  project:
    | Pick<EnvironmentProject, "id" | "environmentId" | "repositoryIdentity">
    | null
    | undefined;
  link: Pick<ThreadPullRequestLink, "url" | "target" | "snapshot" | "watch">;
}): boolean {
  if (capabilities?.threadPullRequestWatch !== true || thread === null) return false;
  if (link.watch !== undefined) return true;
  if (
    !canStartThreadPullRequestWatch(thread) ||
    (link.snapshot !== null && link.snapshot.state !== "open")
  )
    return false;
  if (capabilities.pullRequestWebTargets === true) return true;
  const parsed = sourceControlClients.parseChangeRequestUrl(link.url);
  if (parsed?.definition.kind !== "gitlab") return link.target?.provider !== "gitlab";
  return (
    project != null &&
    findProjectForChangeRequest([project], parsed.link, parsed.definition.kind) !== undefined
  );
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

export interface ThreadAutoMergeTarget {
  readonly url: string;
  readonly number: number;
  readonly repository: string;
  readonly title?: string | undefined;
  readonly host?: string | undefined;
  readonly target?: PullRequestWebTarget | undefined;
  readonly projectId?: ProjectId | undefined;
}

export type ThreadAutoMergeMenuState =
  | {
      readonly mode: "armed";
      readonly link: ThreadPullRequestLink;
    }
  | {
      readonly mode: "available";
      readonly targets: ReadonlyArray<ThreadAutoMergeTarget>;
    };

export function resolveThreadAutoMergeMenuState({
  capabilities,
  thread,
}: {
  capabilities: ExecutionEnvironmentCapabilities | null | undefined;
  thread: Pick<
    EnvironmentThreadShell,
    | "archivedAt"
    | "settledAt"
    | "settledOverride"
    | "lineage"
    | "pullRequests"
    | "branchPullRequest"
    | "linkedPullRequest"
  > | null;
}): ThreadAutoMergeMenuState | null {
  if (capabilities?.threadPullRequestAutoMerge !== true || thread === null) return null;
  const armed = findArmedAutoMergePullRequest(thread.pullRequests);
  if (armed !== null) return { mode: "armed", link: armed };
  if (!canStartThreadPullRequestWatch(thread)) return null;

  const links = thread.pullRequests ?? [];
  const targets: Array<ThreadAutoMergeTarget> = [];
  const seenKeys = new Set<string>();
  for (const link of links) {
    if (link.source === "stack-dismissed") continue;
    if (link.snapshot !== null && link.snapshot.state !== "open") continue;
    const key = threadPullRequestKeyOf(link);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    targets.push({
      url: link.url,
      number: link.number,
      repository: link.repository,
      ...(link.snapshot?.title ? { title: link.snapshot.title } : {}),
      host: link.host,
      ...(link.target !== undefined ? { target: link.target } : {}),
    });
  }

  for (const fallback of [thread.branchPullRequest, thread.linkedPullRequest]) {
    if (!fallback) continue;
    const key = legacyThreadPullRequestKey(fallback);
    if (isThreadPullRequestDismissed(links, fallback.url)) continue;
    // Skip fallback if a synced link already knows this PR is closed or merged.
    if (links.some((link) => threadPullRequestKeysEqual(link, key))) continue;
    const id = threadPullRequestKeyOf(key);
    if (seenKeys.has(id)) continue;
    seenKeys.add(id);
    targets.push({
      url: fallback.url,
      number: fallback.number,
      repository: fallback.repository,
      host: key.host,
      projectId: fallback.projectId,
    });
  }

  if (targets.length === 0) return null;
  return { mode: "available", targets };
}
