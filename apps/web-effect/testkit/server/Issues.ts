import {
  type IssueDetail,
  type IssueListEntry,
  IssueOperationError,
  type IssueTrackerConnectionList,
  WS_METHODS,
} from "@t3tools/contracts";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import { issueDetail, ISSUES } from "../fixtures/Issues.ts";
import type { ServerContext } from "./Context.ts";

/** The issues the server's trackers report. */
export interface IssuesOptions {
  /** The list, newest first; `ISSUES` unless set. */
  readonly entries?: ReadonlyArray<IssueListEntry>;
  /** Each issue's detail by key; built from its list entry unless set. */
  readonly details?: Readonly<Record<string, IssueDetail>>;
  /** Standalone trackers (such as Linear) and their project bindings; none unless set. */
  readonly trackers?: IssueTrackerConnectionList;
}

/** The issue list, each issue's detail, and the trackers settings connects. */
export const install = (ctx: ServerContext, options: IssuesOptions = {}) => {
  const entries = options.entries ?? ISSUES;
  const lists = answer(ctx.host, WS_METHODS.issuesList, ({ state }) => ({
    viewers: {},
    trackers: [],
    entries: entries.filter(
      (entry) => state === undefined || state === "all" || entry.state.category === state,
    ),
    errors: [],
    nextCursors: {},
  }));
  const detailReads = answer(ctx.host, WS_METHODS.issuesDetail, (ref) => {
    const entry = entries.find((candidate) => candidate.key === ref.key);
    if (entry !== undefined) return options.details?.[entry.key] ?? issueDetail(entry);
    ctx.miss(`detail of unknown issue ${ref.scope} ${ref.key}`);
    return Effect.fail(
      new IssueOperationError({
        operation: "detail",
        detail: `Issue ${ref.key} was not found.`,
        reason: "not-found",
      }),
    );
  });
  const trackerReads = answer(
    ctx.host,
    WS_METHODS.issueTrackersList,
    () => options.trackers ?? { trackers: [], bindings: {} },
  );
  return { lists, detailReads, trackerReads };
};

export type FakeIssues = ReturnType<typeof install>;
