import {
  ISSUE_SUMMARY_BATCH_LIMIT,
  type IssueState,
  type ThreadIssueLink,
} from "@t3tools/contracts/issue";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import type { SidebarThread } from "./sidebarLogic.ts";
import { SidebarMessage } from "./sidebarSchema.ts";

export interface WatchedIssueLink {
  readonly environmentId: EnvironmentId;
  readonly link: ThreadIssueLink;
  /** The link's thread, whose badge only needs its links up to the first open one. */
  readonly thread?: string;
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
      : (thread.issues ?? []).map((link) => ({
          environmentId: thread.environmentId,
          link,
          thread: thread.id,
        })),
  );
}

type IssueStateEntries = ReadonlyArray<readonly [string, IssueState]>;

// apps/web's SIDEBAR_PENDING_DETAILS: how many of a thread's issue details one badge reads at once.
const BADGE_DETAIL_WINDOW = 4;

/**
 * Each linked issue's state by `issueLinkKey`, as apps/web reads it. For a tracker in
 * `summaryTrackers` (client-runtime's `linkedIssueSummaryTrackers`), a project's links share one
 * read that skips their discussions; any other issue reads its detail. One that can't be read is left out. With
 * `badges` (links by thread), a thread's details stop after the window with its first open issue.
 */
export const readLinkedIssueStates = (
  api: SourceControlApi.SourceControlApi["Service"],
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink>,
  summaryTrackers: ReadonlyArray<string>,
  badges?: ReadonlyArray<ReadonlyArray<ThreadIssueLink>>,
): Effect.Effect<IssueStateEntries> => {
  const viaSummary = (link: ThreadIssueLink) => summaryTrackers.includes(link.tracker);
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
  const readDetails =
    badges === undefined
      ? Effect.forEach(
          links.filter((link) => !viaSummary(link)),
          readDetail,
          { concurrency: 4 },
        )
      : Effect.gen(function* () {
          const reads = new Map<string, Effect.Effect<IssueStateEntries>>();
          const readOnce = Effect.fnUntraced(function* (link: ThreadIssueLink) {
            const key = issueLinkKey({ environmentId, link });
            let read = reads.get(key);
            if (read === undefined) {
              read = yield* Effect.cached(readDetail(link));
              reads.set(key, read);
            }
            return yield* read;
          });
          const scanBadge = Effect.fnUntraced(function* (badge: ReadonlyArray<ThreadIssueLink>) {
            const found: Array<IssueStateEntries> = [];
            for (const window of Arr.chunksOf(
              badge.filter((link) => !viaSummary(link)),
              BADGE_DETAIL_WINDOW,
            )) {
              const entries = yield* Effect.forEach(window, readOnce, { concurrency: "unbounded" });
              found.push(...entries);
              if (entries.some((entry) => entry.some(([, state]) => state.category === "open"))) {
                break;
              }
            }
            return found.flat();
          });
          return yield* Effect.forEach(badges, scanBadge, { concurrency: 4 });
        });
  return Effect.all([Effect.forEach(batches, readBatch, { concurrency: 2 }), readDetails], {
    concurrency: 2,
  }).pipe(Effect.map(([fromSummaries, fromDetails]) => [...fromSummaries, ...fromDetails].flat()));
};

/** Each linked issue's live state, read per environment; see `readLinkedIssueStates`. */
export const linkedIssueStates = (
  links: ReadonlyArray<WatchedIssueLink>,
  summaryTrackers: ReadonlyMap<EnvironmentId, ReadonlyArray<string>>,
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
              summaryTrackers.get(environmentId) ?? [],
              Object.values(Arr.groupBy(group, (watched) => watched.thread ?? "")).map((links) =>
                links.map((watched) => watched.link),
              ),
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
