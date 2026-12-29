import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  comparePullRequestSummaries,
  indexThreadPullRequestStatuses,
  type ObservedPullRequestStatus,
  pullRequestPendingEditsFor,
  reconcileThreadPullRequestSnapshots,
  type ThreadPullRequestStatuses,
  withNewerPullRequestDraft,
} from "@t3tools/client-runtime/state/pull-requests";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestDetail,
  PullRequestListEntry,
  PullRequestRef,
  PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useCallback, useMemo, useState } from "react";

import { environmentShell } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";

const MAX_OBSERVATIONS = 500;
const NO_LINKS: ReadonlyArray<ThreadPullRequestLink> = [];

type Observations = ReadonlyMap<string, ObservedPullRequestStatus>;

// Keyed by the host's own URL, so checkout selectors and linked references meet on one entry.
const pullRequestObservationsAtom = Atom.make<Observations>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:pull-request-observations"),
);

const observationKey = (
  environmentId: EnvironmentId,
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) => JSON.stringify([environmentId, threadPullRequestKeyOf(link)]);

/** Records a host answer so linked rows and badges show it over an older saved link. */
export function observePullRequestSummary(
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

// Returns `links` itself when nothing applies, so callers keep their identity checks.
function reconcile(
  observations: Observations,
  environmentId: EnvironmentId | null,
  links: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<ThreadPullRequestLink> {
  return environmentId === null || observations.size === 0 || links.length === 0
    ? links
    : reconcileThreadPullRequestSnapshots(links, (link) =>
        observations.get(observationKey(environmentId, link)),
      );
}

/** The links with each saved snapshot overlaid by any newer host answer, as held right now. */
export function reconciledThreadPullRequests(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
): ReadonlyArray<ThreadPullRequestLink> {
  return reconcile(
    appAtomRegistry.get(pullRequestObservationsAtom),
    environmentId,
    links ?? NO_LINKS,
  );
}

/** Like `reconciledThreadPullRequests`, re-rendering when an answer changes one of these links. */
export function useReconciledThreadPullRequests(
  environmentId: EnvironmentId | null,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
): ReadonlyArray<ThreadPullRequestLink> {
  const held = links ?? NO_LINKS;
  // A stable selector: useAtomValue re-runs a new one on every snapshot read, and an overlay
  // would then be a new array each time.
  const select = useCallback(
    (observations: Observations) => reconcile(observations, environmentId, held),
    [environmentId, held],
  );
  return useAtomValue(pullRequestObservationsAtom, select);
}

type Read = <A>(atom: Atom.Atom<A>) => A;

const NO_THREADS: ReadonlyArray<never> = [];
const shellThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const { snapshot } = get(environmentShell.stateValueAtom(environmentId));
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

/** Records a draft change the host accepted without sending the pull request back. */
export function observeAcceptedDraft(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  url: string,
  isDraft: boolean,
): void {
  const known = newestKnownPullRequestStatus((atom) => registry.get(atom), environmentId, url);
  // Keeping the read time ties it with the saved link it changes, and any later read wins.
  if (known !== undefined) {
    observePullRequestSummary(registry, environmentId, { ...known, url, isDraft });
  }
}

/** Held list rows with the draft flag of a newer saved link or host answer. */
export function withKnownPullRequestDrafts<Entry extends PullRequestListEntry>(
  read: Read,
  environmentId: EnvironmentId,
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> {
  return entries.map((entry) =>
    entry.state === "open"
      ? withNewerPullRequestDraft(
          entry,
          newestKnownPullRequestStatus(read, environmentId, entry.url),
        )
      : entry,
  );
}

/**
 * What a pull request screen shows, the `seed` it opened with and then its `detail`, with the
 * draft flag of a newer saved link or host answer, until the user changes that flag here.
 */
export function useNewerPullRequestDraft<
  Seed extends PullRequestListEntry | PullRequestSummary | null | undefined,
>(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  seed: Seed,
  detail: PullRequestDetail | null,
) {
  const url = (detail ?? seed)?.url;
  const known = useAtomValue(
    useMemo(
      () =>
        Atom.make(
          (get) =>
            url === undefined ? undefined : newestKnownPullRequestStatus(get, environmentId, url),
          // Every changed link rebuilds the saved statuses, and most are for other pull requests.
        ).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b))),
      [environmentId, url],
    ),
  );
  const edits = useAtomValue(pullRequestPendingEditsFor(environmentId, reference));
  const pending = edits.findLast((edit) => edit.isDraft !== undefined)?.isDraft;
  const [changed, setChanged] = useState<{ readonly url: string; readonly isDraft: boolean }>();
  if (
    url !== undefined &&
    pending !== undefined &&
    (changed?.url !== url || changed.isDraft !== pending)
  ) {
    setChanged({ url, isDraft: pending });
  }
  // From the click on, `known` must not undo the user's change. A refused change is no longer shown.
  const keepsChange =
    changed !== undefined &&
    changed.url === url &&
    (pending !== undefined || (detail ?? seed)?.isDraft === changed.isDraft);
  const newest = keepsChange ? undefined : known;
  return {
    seed: useMemo(() => seed && withNewerPullRequestDraft(seed, newest), [seed, newest]),
    detail: useMemo(() => detail && withNewerPullRequestDraft(detail, newest), [detail, newest]),
  };
}
