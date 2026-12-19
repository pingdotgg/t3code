import {
  ISSUE_SUMMARY_BATCH_LIMIT,
  type EnvironmentId,
  type IssueState,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import type { SidebarThread } from "./sidebarLogic.ts";
import { SidebarMessage } from "./sidebarSchema.ts";

export interface WatchedIssueLink {
  readonly environmentId: EnvironmentId;
  readonly link: ThreadIssueLink;
}

export const issueLinkKey = ({ environmentId, link }: WatchedIssueLink) =>
  [environmentId, link.projectId, link.tracker, link.host, link.scope, link.key].join("\u0000");

/** The issues linked to threads still in the list, whose badges show their state. */
export function linksToWatch(
  threads: ReadonlyArray<SidebarThread>,
): ReadonlyArray<WatchedIssueLink> {
  return threads.flatMap((thread) =>
    thread.settled === true
      ? []
      : (thread.issues ?? []).map((link) => ({ environmentId: thread.environmentId, link })),
  );
}

type IssueStateEntries = ReadonlyArray<readonly [string, IssueState]>;

/**
 * Each linked issue's state by `issueLinkKey`, as apps/web reads it. With `summaries` (the
 * server's `gitLabIssueSummaries`), a GitLab project's links share one read that skips their
 * discussions; any other issue reads its detail. One that can't be read is left out.
 */
export const readLinkedIssueStates = (
  api: SourceControlApi.SourceControlApi["Service"],
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink>,
  summaries: boolean,
): Effect.Effect<IssueStateEntries> => {
  const viaSummary = (link: ThreadIssueLink) => summaries && link.tracker === "gitlab";
  const batches = Object.values(
    Arr.groupBy(links.filter(viaSummary), (link) =>
      JSON.stringify([link.projectId, link.tracker, link.host, link.scope]),
    ),
  ).flatMap((group) => Arr.chunksOf(group, ISSUE_SUMMARY_BATCH_LIMIT));
  const readBatch = (batch: Arr.NonEmptyReadonlyArray<ThreadIssueLink>) => {
    const { projectId, tracker, host, scope } = batch[0];
    return api
      .issueSummaries({
        environmentId,
        projectId,
        tracker,
        host,
        scope,
        keys: [...new Set(batch.map((link) => link.key))],
      })
      .pipe(
        Effect.map((items): IssueStateEntries => {
          const states = new Map(items.map((item) => [item.key, item.state]));
          return batch.flatMap((link) => {
            const state = states.get(link.key);
            return state === undefined ? [] : [[issueLinkKey({ environmentId, link }), state]];
          });
        }),
        Effect.orElseSucceed((): IssueStateEntries => []),
      );
  };
  const readDetail = (link: ThreadIssueLink) =>
    api
      .issueDetail({
        environmentId,
        projectId: link.projectId,
        tracker: link.tracker,
        host: link.host,
        scope: link.scope,
        key: link.key,
      })
      .pipe(
        Effect.map((detail): IssueStateEntries => [
          [issueLinkKey({ environmentId, link }), detail.state],
        ]),
        Effect.orElseSucceed((): IssueStateEntries => []),
      );
  return Effect.all(
    [
      Effect.forEach(batches, readBatch, { concurrency: 2 }),
      Effect.forEach(
        links.filter((link) => !viaSummary(link)),
        readDetail,
        { concurrency: 4 },
      ),
    ],
    { concurrency: 2 },
  ).pipe(Effect.map(([fromSummaries, fromDetails]) => [...fromSummaries, ...fromDetails].flat()));
};

/** Each linked issue's live state, read per environment; see `readLinkedIssueStates`. */
export const linkedIssueStates = (
  links: ReadonlyArray<WatchedIssueLink>,
  summaryEnvironments: ReadonlySet<EnvironmentId>,
) =>
  Stream.unwrap(
    Effect.map(SourceControlApi.SourceControlApi, (api) =>
      Stream.fromIterable(
        Object.values(Arr.groupBy(links, (watched) => watched.environmentId)),
      ).pipe(
        Stream.mapEffect(
          (group) => {
            const { environmentId } = group[0];
            return readLinkedIssueStates(
              api,
              environmentId,
              group.map((watched) => watched.link),
              summaryEnvironments.has(environmentId),
            );
          },
          { concurrency: 4 },
        ),
        Stream.filter((entries) => entries.length > 0),
        Stream.map((entries) =>
          SidebarMessage.FoundIssueStates({ states: Object.fromEntries(entries) }),
        ),
      ),
    ),
  );

/**
 * apps/web's useSidebarLinkedIssueState: an open issue wins, then one closed as not done, else
 * the first; null until every issue's state is known.
 */
export function linkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink>,
  states: Readonly<Record<string, IssueState>>,
): IssueState | null {
  if (links.length === 0) return null;
  const known = links.map((link) => states[issueLinkKey({ environmentId, link })]);
  const open = known.find((state) => state?.category === "open");
  if (open !== undefined) return open;
  if (known.includes(undefined)) return null;
  return (
    known.find((state) => state?.closeReason && state.closeReason !== "completed") ??
    known[0] ??
    null
  );
}
