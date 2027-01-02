import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, gitCommandErrorDetail } from "@t3tools/client-runtime/errors";
import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  linkedIssueSummaryTrackers,
  type SidebarIssueSummary,
} from "@t3tools/client-runtime/state/issues";
import {
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
  editHeldPullRequestListEntries,
  patchPullRequestListEntries,
  pullRequestPendingEditsAtom,
  withObservedPullRequestMergeability,
} from "@t3tools/client-runtime/state/pull-requests";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadIssueLink } from "@t3tools/contracts/issue";
import type {
  PullRequestListEntry,
  PullRequestListInput,
  PullRequestRef,
  PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import {
  EMPTY_PULL_REQUEST_STATS_CACHE,
  type PullRequestListPages,
  type PullRequestStatsCache,
  pullRequestListHead,
  readPullRequestStat,
  withAnsweredPullRequestStats,
  withListedPullRequests,
} from "../features/pull-requests/pullRequestList.ts";
import { type MessageResolver, m as mNow } from "../i18n/messages.ts";
import { environmentPresentations, environmentShell } from "./environments.ts";
import { observePullRequestSummary } from "./pullRequestObservations.ts";

export const pullRequestListPagesKey = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestListInput;
}) => JSON.stringify([target.environmentId, target.input]);

// Tracks which listing each pages atom holds so action replies and edits patch pages past the head.
const pullRequestListPagesTargets = new WeakMap<
  object,
  readonly [EnvironmentId, PullRequestListInput]
>();

/** Pages loaded past each listing's head, kept alive across tab switches for 5 minutes. */
export const pullRequestListPagesFamily = Atom.family((key: string) => {
  const atom = Atom.make<PullRequestListPages | null>(null).pipe(Atom.setIdleTTL(5 * 60_000));
  pullRequestListPagesTargets.set(atom, JSON.parse(key));
  return atom;
});

/** Diff stats each environment has answered so far, so rows keep them when scrolling or switching tabs. */
export const pullRequestListStatsFamily = Atom.family((_environmentId: string) =>
  Atom.make<PullRequestStatsCache>(EMPTY_PULL_REQUEST_STATS_CACHE).pipe(
    Atom.setIdleTTL(5 * 60_000),
  ),
);

/** Completed host reads of each pull request's viewed files; a cached answer is not one. */
export const filesViewedReadsFamily = Atom.family((_key: string) =>
  Atom.make(0).pipe(Atom.setIdleTTL(5 * 60_000)),
);

// Spelled field by field so the key does not depend on the order a caller built the reference in.
export const filesViewedReadsKey = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestRef;
}) =>
  JSON.stringify([
    target.environmentId,
    target.input.projectId,
    target.input.host ?? null,
    target.input.repository,
    target.input.number,
  ]);

/** Pull request reads and commands, wired to keep list pages, stats, and viewed-files synced. */
export const pullRequests = createPullRequestEnvironmentAtoms(connectionAtomRuntime, {
  actionReply: (target, reply, registry) =>
    Effect.sync(() => {
      for (const atom of registry.getNodes().keys()) {
        const listing =
          typeof atom === "string" ? undefined : pullRequestListPagesTargets.get(atom);
        if (listing === undefined || listing[0] !== target.environmentId) continue;
        registry.update(atom as Atom.Writable<PullRequestListPages | null>, (pages) => {
          if (pages === null) return pages;
          const entries = patchPullRequestListEntries(
            listing[1],
            pages.entries,
            target.input,
            reply,
            registry.get(pullRequestPendingEditsAtom(target.environmentId)),
          );
          return entries === "refresh" || entries === pages.entries ? pages : { ...pages, entries };
        });
      }
    }),
  acceptedEdit: (target, edit, registry) =>
    Effect.sync(() => {
      for (const atom of registry.getNodes().keys()) {
        const listing =
          typeof atom === "string" ? undefined : pullRequestListPagesTargets.get(atom);
        if (listing === undefined || listing[0] !== target.environmentId) continue;
        registry.update(atom as Atom.Writable<PullRequestListPages | null>, (pages) => {
          if (pages === null) return pages;
          const entries = editHeldPullRequestListEntries(
            listing[1],
            pages.entries,
            () => [edit],
            registry.get(pullRequestPendingEditsAtom(target.environmentId)),
          );
          return entries === pages.entries ? pages : { ...pages, entries };
        });
      }
    }),
  detail: (target, value, registry) =>
    Effect.sync(() => {
      observePullRequestSummary(registry, target.environmentId, value);
      // The head is reconciled where it is cached; pages past it hold their own rows.
      for (const atom of registry.getNodes().keys()) {
        const listing =
          typeof atom === "string" ? undefined : pullRequestListPagesTargets.get(atom);
        if (listing === undefined || listing[0] !== target.environmentId) continue;
        registry.update(atom as Atom.Writable<PullRequestListPages | null>, (pages) => {
          if (pages === null) return pages;
          const entries = withObservedPullRequestMergeability(pages.entries, target.input, value);
          return entries === pages.entries ? pages : { ...pages, entries };
        });
      }
      const previous = AsyncResult.value(registry.get(pullRequests.detail(target)));
      if (Option.isSome(previous) && previous.value.headSha !== value.headSha) {
        registry.refresh(pullRequests.filesViewed(target));
      }
    }),
  filesViewed: (target, _value, registry) =>
    Effect.sync(() =>
      registry.update(filesViewedReadsFamily(filesViewedReadsKey(target)), (reads) => reads + 1),
    ),
  list: (target, value, registry) =>
    Effect.sync(() => {
      const statsAtom = pullRequestListStatsFamily(target.environmentId);
      const { cache, refresh } = withListedPullRequests(registry.get(statsAtom), value.entries);
      registry.set(statsAtom, cache);
      for (const input of refresh) {
        registry.refresh(pullRequests.listStats({ environmentId: target.environmentId, input }));
      }
      if (target.input.cursors === undefined) {
        registry.update(pullRequestListPagesFamily(pullRequestListPagesKey(target)), (previous) =>
          pullRequestListHead(previous, value),
        );
      }
    }),
  listStats: (target, value, registry) =>
    Effect.sync(() =>
      registry.update(pullRequestListStatsFamily(target.environmentId), (previous) =>
        withAnsweredPullRequestStats(previous, target.input, value.stats),
      ),
    ),
});

/** A pull request's stack as its host reports it; `answered` says this session has that answer. */
export const pullRequestStackAtom = createPullRequestStackAtomFamily(
  connectionAtomRuntime,
  pullRequests.refreshes,
);

/**
 * Finds an already-loaded PR summary from list pages or thread shell links so PR detail renders
 * known fields immediately while the full detail query fetches in the background.
 */
export function findCachedPullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  target: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly repository: string;
    readonly number: number;
    readonly host?: string;
  },
): PullRequestListEntry | PullRequestSummary | null {
  const targetHost = target.host?.trim().toLowerCase() || undefined;
  const repoKey = (host: string, repo: string) =>
    sourceControlClients.canonicalRepositoryKey(`${host.trim()}/${repo.trim()}`.toLowerCase());
  const matches = (c: Pick<PullRequestListEntry, "host" | "repository" | "number" | "url">) => {
    if (c.number !== target.number) return false;
    const host = c.host.trim().toLowerCase();
    const want = repoKey(targetHost ?? host, target.repository);
    if (repoKey(host, c.repository) === want) return true;
    const parsed = sourceControlClients.parseChangeRequestUrl(c.url)?.link;
    if (!parsed || parsed.number !== c.number) return false;
    const parsedHost = (parsed.authority ?? parsed.host).toLowerCase();
    const parsedKey = repoKey(parsedHost, parsed.repository);
    return parsedKey === want && (parsedHost === host || parsedKey.startsWith(`${host}/`));
  };
  const stats = registry.get(pullRequestListStatsFamily(target.environmentId)).stats;
  for (const atom of registry.getNodes().keys()) {
    const listing = typeof atom === "string" ? undefined : pullRequestListPagesTargets.get(atom);
    if (listing === undefined || listing[0] !== target.environmentId) continue;
    const pages = registry.get(atom as Atom.Atom<PullRequestListPages | null>);
    if (pages === null) continue;
    const match = pages.entries.find(
      (entry) => entry.projectId === target.projectId && matches(entry),
    );
    if (match !== undefined) {
      const stat = readPullRequestStat(stats, match);
      return stat && match.additions + match.deletions === 0
        ? { ...match, additions: stat.additions, deletions: stat.deletions }
        : match;
    }
  }
  const shell = AsyncResult.getOrElse(
    registry.get(environmentShell.stateAtom(target.environmentId)),
    () => null,
  );
  const snapshot = shell !== null ? Option.getOrNull(shell.snapshot) : null;
  if (snapshot !== null) {
    for (const thread of snapshot.threads) {
      if (thread.projectId !== target.projectId || thread.pullRequests === undefined) continue;
      const link = thread.pullRequests.find(
        (candidate) => candidate.source !== "stack-dismissed" && matches(candidate),
      );
      if (link?.snapshot != null) {
        const snap = link.snapshot;
        return {
          provider: (
            sourceControlClients.findByChangeRequestUrl(link.url) ??
            sourceControlClients.findByPublicDomain(link.host) ??
            sourceControlClients.get(undefined)
          ).kind,
          projectId: target.projectId,
          repository: link.repository,
          number: link.number,
          title: snap.title,
          url: link.url,
          state: snap.state,
          isDraft: snap.isDraft,
          headBranch: snap.headBranch,
          baseBranch: snap.baseBranch,
          updatedAt: snap.updatedAt ?? snap.syncedAt,
          ...(snap.closedAt !== undefined ? { closedAt: snap.closedAt } : {}),
          ...(snap.mergedAt !== undefined ? { mergedAt: snap.mergedAt } : {}),
          ...(snap.author !== undefined ? { author: snap.author } : {}),
          ...(snap.additions !== undefined ? { additions: snap.additions } : {}),
          ...(snap.deletions !== undefined ? { deletions: snap.deletions } : {}),
          ...(snap.changedFiles !== undefined ? { changedFiles: snap.changedFiles } : {}),
          ...(snap.reviewDecision !== undefined ? { reviewDecision: snap.reviewDecision } : {}),
          ...(snap.checksState !== undefined ? { checksState: snap.checksState } : {}),
          ...(snap.mergeability !== undefined ? { mergeability: snap.mergeability } : {}),
          ...(snap.rebaseRequired !== undefined ? { rebaseRequired: snap.rebaseRequired } : {}),
        };
      }
    }
  }
  return null;
}

export const issues = createIssueEnvironmentAtoms(connectionAtomRuntime);

const emptySidebarIssueSummary = Atom.make<SidebarIssueSummary>({
  state: null,
  openIndices: null,
});

export function useSidebarLinkedIssueSummary(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const trackers = useAtomValue(environmentPresentations.serverConfigsAtom, (configs) => {
    const capabilities = links?.length
      ? configs.get(environmentId)?.environment.capabilities
      : undefined;
    return capabilities?.issues === true ? linkedIssueSummaryTrackers(capabilities) : null;
  });
  const aggregate =
    links?.length && trackers
      ? issues.sidebarSummary(environmentId, links, trackers)
      : emptySidebarIssueSummary;
  return useAtomValue(aggregate);
}

/** Components resolving this during render pass their `useMessages()` m. */
export function formatQueryError(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver = mNow,
): string {
  if (Cause.hasInterruptsOnly(cause)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const error = Cause.squash(cause);
  return error instanceof Error
    ? (errorDisplayMessage(error, resolve) ??
        (error.message.trim() || resolve(msg("The environment request failed."))))
    : resolve(msg("The environment request failed."));
}

/** Null on success; otherwise what to tell the person. */
export function commandError(
  result: AtomCommandResult<unknown, unknown>,
  resolve: MessageResolver = mNow,
): string | null {
  if (result._tag !== "Failure") return null;
  if (isAtomCommandInterrupted(result)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const cause = squashAtomCommandFailure(result);
  // A Git failure's own message leads with the internal operation and folder.
  const gitDetail = gitCommandErrorDetail(cause);
  if (gitDetail !== null) return gitDetail;
  return cause instanceof Error
    ? (errorDisplayMessage(cause, resolve) ?? cause.message)
    : resolve(msg("The request failed. Try again."));
}

export const mergedIssueLists = createMergedIssueListAtoms(issues);

/** The labels and people of every scope an issue list filter covers. */
export const mergedIssueCandidates = createMergedIssueCandidatesAtoms(issues.candidates);

export interface ForgeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly pullRequests: boolean;
  readonly pullRequestChecks: boolean;
  readonly issues: boolean;
  readonly issueLinkedThreads: boolean;
}

let lastForgeEnvironments: ReadonlyArray<ForgeEnvironment> = [];

function sameForgeEnvironments(
  a: ReadonlyArray<ForgeEnvironment>,
  b: ReadonlyArray<ForgeEnvironment>,
): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (
      left.environmentId !== right.environmentId ||
      left.label !== right.label ||
      left.connected !== right.connected ||
      left.pullRequests !== right.pullRequests ||
      left.pullRequestChecks !== right.pullRequestChecks ||
      left.issues !== right.issues ||
      left.issueLinkedThreads !== right.issueLinkedThreads
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Each saved environment, with whether its server lists pull requests and issues. Reads persisted
 * server configs too so cached PR queries open immediately before the live handshake finishes.
 */
export const forgeEnvironmentsAtom = Atom.make((get): ReadonlyArray<ForgeEnvironment> => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  const next = [...get(environmentPresentations.presentationsAtom).values()]
    .map((presentation) => {
      const environmentId = presentation.entry.target.environmentId;
      const capabilities = configs.get(environmentId)?.environment.capabilities;
      return {
        environmentId,
        label: presentation.entry.target.label,
        connected: presentation.connection.phase === "connected",
        pullRequests: capabilities?.pullRequests === true,
        pullRequestChecks: capabilities?.pullRequestChecks === true,
        issues: capabilities?.issues === true,
        issueLinkedThreads: capabilities?.issueLinkedThreads === true,
      };
    })
    .toSorted((left, right) => left.environmentId.localeCompare(right.environmentId));
  if (sameForgeEnvironments(lastForgeEnvironments, next)) return lastForgeEnvironments;
  lastForgeEnvironments = next;
  return next;
});

export type PullRequestListTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestListInput;
};
