import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { sourceControlClients } from "../sourceControlClients.ts";
import { threadPullRequestKeyOf } from "../threadPullRequests.ts";
import {
  comparePullRequestSummaries,
  indexThreadPullRequestStatuses,
  type ObservedPullRequestStatus,
  type PullRequestPendingEdit,
  reconcileThreadPullRequestSnapshots,
  type ThreadPullRequestStatuses,
  withNewerPullRequestDraft,
} from "./pullRequests.ts";
import type { EnvironmentShellState } from "./shell.ts";

const MAX_OBSERVATIONS = 500;
const NO_THREADS: ReadonlyArray<never> = [];

type Read = <A>(atom: Atom.Atom<A>) => A;
type Observations = ReadonlyMap<string, ObservedPullRequestStatus>;

const observationKey = (
  environmentId: EnvironmentId,
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) => JSON.stringify([environmentId, threadPullRequestKeyOf(link)]);

/** Host answers held beside the links saved on threads, for the mobile clients. */
export function createPullRequestObservations(
  shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>,
) {
  // Keyed by the host's own URL, so checkout selectors and linked references meet on one entry.
  const pullRequestObservationsAtom = Atom.make<Observations>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel("pull-request-observations"),
  );
  const shellThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const { snapshot } = get(shellStateValueAtom(environmentId));
      return Option.isSome(snapshot) ? snapshot.value.threads : NO_THREADS;
    }),
  );
  const savedPullRequestStatusesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      indexThreadPullRequestStatuses(
        get(shellThreadsAtom(environmentId)),
        Option.getOrNull(get.self<ThreadPullRequestStatuses>()),
      ),
    ).pipe(Atom.setIdleTTL(5 * 60_000)),
  );

  /** Records a host answer so linked rows, counts and badges show it over an older saved link. */
  function observePullRequestSummary(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    summary: ObservedPullRequestStatus & Pick<PullRequestSummary, "url">,
  ): void {
    const link = sourceControlClients.parseChangeRequestUrl(summary.url)?.link;
    if (link === undefined) return;
    const key = observationKey(environmentId, link);
    const { state, isDraft, title, updatedAt, observedAt } = summary;
    registry.update(pullRequestObservationsAtom, (current) => {
      const previous = current.get(key);
      // A late answer read before a merge must not reopen it.
      if (previous !== undefined && comparePullRequestSummaries(previous, summary) < 0) {
        return current;
      }
      const next = new Map(current);
      next.delete(key);
      next.set(key, { state, isDraft, title, updatedAt, observedAt });
      for (const oldest of next.keys()) {
        if (next.size <= MAX_OBSERVATIONS) break;
        next.delete(oldest);
      }
      return next;
    });
  }

  /** The newest status held for the pull request at `url`: a thread's saved link or a host answer. */
  function newestKnownPullRequestStatus(
    read: Read,
    environmentId: EnvironmentId,
    url: string,
  ): ObservedPullRequestStatus | undefined {
    const link = sourceControlClients.parseChangeRequestUrl(url)?.link;
    if (link === undefined) return undefined;
    const saved = read(savedPullRequestStatusesAtom(environmentId)).statuses.get(
      threadPullRequestKeyOf(link),
    );
    const observed = read(pullRequestObservationsAtom).get(observationKey(environmentId, link));
    if (saved === undefined || observed === undefined) return saved ?? observed;
    return comparePullRequestSummaries(saved, observed) >= 0 ? observed : saved;
  }

  return {
    pullRequestObservationsAtom,
    observePullRequestSummary,

    /**
     * The status that may correct the draft flag shown for the pull request at `url`. What is shown
     * carries a change in flight, so nothing may correct it until that change settles.
     */
    newestPullRequestDraftAtom: (
      environmentId: EnvironmentId,
      url: string | undefined,
      pendingEdits: Atom.Atom<ReadonlyArray<PullRequestPendingEdit>>,
    ) =>
      Atom.make(
        (get) =>
          url === undefined || get(pendingEdits).some((edit) => edit.isDraft !== undefined)
            ? undefined
            : newestKnownPullRequestStatus(get, environmentId, url),
        // Every changed link rebuilds the saved statuses, and most are for other pull requests.
      ).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b))),

    /** Selects `links` with each saved snapshot overlaid by any newer host answer, or `links` itself. */
    reconcileObservedPullRequests:
      (environmentId: EnvironmentId | null, links: ReadonlyArray<ThreadPullRequestLink>) =>
      (observations: Observations): ReadonlyArray<ThreadPullRequestLink> =>
        environmentId === null || observations.size === 0 || links.length === 0
          ? links
          : reconcileThreadPullRequestSnapshots(links, (link) =>
              observations.get(observationKey(environmentId, link)),
            ),

    /** Records a draft change the host accepted without sending the pull request back. */
    observeAcceptedDraft: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      url: string,
      isDraft: boolean,
    ): void => {
      const known = newestKnownPullRequestStatus((atom) => registry.get(atom), environmentId, url);
      // Keeping the read time ties it with the saved link it changes, and any later read wins.
      if (known !== undefined) {
        observePullRequestSummary(registry, environmentId, { ...known, url, isDraft });
      }
    },

    /** Held list rows with the draft flag of a newer saved link or host answer. */
    withKnownPullRequestDrafts: <Entry extends PullRequestListEntry>(
      read: Read,
      environmentId: EnvironmentId,
      entries: ReadonlyArray<Entry>,
    ): ReadonlyArray<Entry> =>
      entries.map((entry) =>
        entry.state === "open"
          ? withNewerPullRequestDraft(
              entry,
              newestKnownPullRequestStatus(read, environmentId, entry.url),
            )
          : entry,
      ),
  };
}
