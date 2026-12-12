import type { EnvironmentId, IssueState, ThreadIssueLink } from "@t3tools/contracts";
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

/**
 * Each linked issue's live state, as apps/web's sidebar reads it through the issue detail. An
 * issue that can't be read (no tracker access, no issues capability) keeps the muted badge.
 */
export const linkedIssueStates = (links: ReadonlyArray<WatchedIssueLink>) =>
  Stream.unwrap(
    Effect.map(SourceControlApi.SourceControlApi, (api) =>
      Stream.fromIterable(links).pipe(
        Stream.mapEffect(
          (watched) =>
            api
              .issueDetail({
                environmentId: watched.environmentId,
                projectId: watched.link.projectId,
                tracker: watched.link.tracker,
                host: watched.link.host,
                scope: watched.link.scope,
                key: watched.link.key,
              })
              .pipe(
                Effect.map((detail) => ({ [issueLinkKey(watched)]: detail.state })),
                Effect.orElseSucceed(() => ({}) as Record<string, IssueState>),
              ),
          { concurrency: 4 },
        ),
        Stream.filter((states) => Object.keys(states).length > 0),
        Stream.map((states) => SidebarMessage.FoundIssueStates({ states })),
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
