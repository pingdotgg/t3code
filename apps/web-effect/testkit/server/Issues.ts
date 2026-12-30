import {
  type IssueDetail,
  IssueOperationError,
  type IssueTrackerConnectionList,
  IssueTrackerConnectionError,
  type IssueTrackerScope,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import { answer } from "@t3tools/client-runtime/testkit/Wire";

import {
  actor,
  GITHUB_TRACKER,
  type MemoryIssue,
  memoryLabelCandidates,
  toggleReaction,
} from "../fixtures/SourceControl.ts";
import type { ServerContext } from "./Context.ts";
import type { FakeShell } from "./Shell.ts";

/** The issues the server's trackers report. */
export interface IssuesOptions {
  /** Issues the tracker holds whole (`fixtures/SourceControl.ts`); none unless set. */
  readonly hosted?: ReadonlyArray<MemoryIssue>;
  /** Standalone trackers (such as Linear) and the projects bound to them; none unless set. */
  readonly trackers?: IssueTrackerConnectionList;
  /** Who a key for each tracker signs in as, and the scopes it reaches; any key is refused unless set. */
  readonly credentials?: Readonly<
    Record<string, { readonly account: string; readonly scopes: ReadonlyArray<IssueTrackerScope> }>
  >;
  /** The people the tracker can assign, by login; julius, theo and maria unless set. */
  readonly people?: ReadonlyArray<string>;
  /** The tracker lists people this many at a time and searches the rest; all at once unless set. */
  readonly peoplePage?: number;
}

const VIEWER = "julius";
// What the viewer writes is stamped after the hosted data, as the tracker stamps it now.
const NOW = "2026-11-27T00:00:00.000Z";

/**
 * The tracker's issues as the server relays them: listed, read whole, and changed by the viewer's
 * comments, edits, state changes and reactions. `failReads` makes every later read fail, as a
 * tracker that went offline.
 */
export const install = (ctx: ServerContext, shell: FakeShell, options: IssuesOptions = {}) => {
  const hosted = new Map((options.hosted ?? []).map((issue) => [issue.detail.key, issue.detail]));
  let failing = false;
  let ids = 0;
  const read = <A>(ref: { readonly key: string }, f: (issue: IssueDetail) => A) => {
    const issue = hosted.get(ref.key);
    if (failing || issue === undefined) {
      if (!failing) ctx.miss(`issue ${ref.key}, which the tracker does not hold`);
      return Effect.fail(
        new IssueOperationError({ operation: "issueDetail", detail: "tracker offline" }),
      );
    }
    return Effect.succeed(f(issue));
  };
  const edit = (ref: { readonly key: string }, f: (issue: IssueDetail) => IssueDetail) =>
    read(ref, (issue) => void hosted.set(ref.key, f(issue)));

  const lists = answer(ctx.host, WS_METHODS.issuesList, (input) => {
    const query = input.query?.toLowerCase() ?? "";
    const issues = [...hosted.values()];
    const entries = issues
      .map(
        ({
          writable: _writable,
          capabilities: _capabilities,
          viewerPermissions: _viewerPermissions,
          states: _states,
          viewer: _viewer,
          body: _body,
          reactions: _reactions,
          comments: _comments,
          commentsCursor: _commentsCursor,
          events: _events,
          linkedPullRequests: _linkedPullRequests,
          ...entry
        }) => entry,
      )
      .filter((entry) => input.state === "all" || entry.state.category === input.state)
      // A tracker that can't search lists everything; the client narrows it.
      .filter(
        (entry) =>
          query.length === 0 ||
          issues[0]?.capabilities.search !== true ||
          `${entry.displayKey} ${entry.title}`.toLowerCase().includes(query),
      )
      .filter(
        (entry) =>
          input.labels === undefined ||
          input.labels.every((name) => entry.labels.some((label) => label.name === name)),
      );
    return {
      viewers: { "github.com": VIEWER },
      trackers:
        issues.length === 0
          ? []
          : [
              {
                tracker: GITHUB_TRACKER,
                host: "github.com",
                projectCount: 1,
                capabilities: issues[0]!.capabilities,
                configured: true,
                detail: null,
              },
            ],
      entries,
      errors: [],
      nextCursors: {},
      scopes: issues.slice(0, 1).map((issue) => ({
        projectId: issue.projectId,
        tracker: issue.tracker,
        host: issue.host,
        scope: issue.scope,
      })),
    };
  });
  const details = answer(ctx.host, WS_METHODS.issuesDetail, (ref) => read(ref, (issue) => issue));
  let trackers: IssueTrackerConnectionList = options.trackers ?? { trackers: [], bindings: {} };
  answer(ctx.host, WS_METHODS.issueTrackersList, () => trackers);
  // A key connects the tracker as the account it signs in as; a null key disconnects it.
  const connects = answer(ctx.host, WS_METHODS.issueTrackersConnect, (input) => {
    const known = trackers.trackers.find((entry) => entry.tracker === input.tracker);
    if (known === undefined) {
      ctx.miss(`a connect to ${input.tracker}, which the story listed no tracker for`);
      return Effect.fail(
        new IssueTrackerConnectionError({
          tracker: input.tracker,
          reason: "unknown-tracker",
          detail: "Unknown tracker.",
        }),
      );
    }
    const credential = options.credentials?.[input.tracker];
    const connected =
      input.token === null || credential === undefined
        ? { ...known, connected: false, account: null, scopes: [] }
        : { ...known, connected: true, account: credential.account, scopes: credential.scopes };
    trackers = {
      ...trackers,
      trackers: trackers.trackers.map((entry) =>
        entry.tracker === input.tracker ? connected : entry,
      ),
    };
    return Effect.succeed(connected);
  });
  const binds = answer(ctx.host, WS_METHODS.issueTrackersBindProject, ({ projectId, binding }) => {
    const { [projectId]: _previous, ...others } = trackers.bindings;
    trackers = {
      ...trackers,
      bindings: binding === null ? others : { ...others, [projectId]: binding },
    };
  });
  const summaries = answer(ctx.host, WS_METHODS.issuesSummaries, ({ keys }) =>
    keys.flatMap((key) => {
      const issue = hosted.get(key);
      return issue === undefined ? [] : [issue];
    }),
  );
  answer(ctx.host, WS_METHODS.issuesComments, () => ({ comments: [], nextCursor: null }));
  const people = (options.people ?? ["julius", "theo", "maria"]).map((login) => ({
    ...actor(login),
    id: login,
  }));
  const paged = options.peoplePage !== undefined && people.length > options.peoplePage;
  // Only the first page is listed; the tracker's own search reaches every page.
  answer(ctx.host, WS_METHODS.issuesCandidates, ({ query }) => ({
    labels: memoryLabelCandidates,
    assignees:
      query === undefined
        ? people.slice(0, paged ? options.peoplePage : undefined)
        : people.filter((person) => person.login.toLowerCase().includes(query.toLowerCase())),
    ...(paged ? { assigneeSearch: true } : {}),
    truncated: false,
  }));
  // The server's threads that link the issue.
  answer(ctx.host, WS_METHODS.issuesLinkedThreads, (key) => ({
    threads: shell
      .current()
      .threads.filter((row) =>
        (row.issues ?? []).some((link) => link.scope === key.scope && link.key === key.key),
      )
      .map((row) => ({
        id: row.id,
        projectId: row.projectId,
        title: row.title,
        archivedAt: null,
        settled: row.settledOverride === "settled",
      })),
  }));

  const comments = answer(ctx.host, WS_METHODS.issuesComment, (input) =>
    edit(input, (issue) => ({
      ...issue,
      commentCount: issue.commentCount + 1,
      comments: [
        ...issue.comments,
        {
          id: `ic-${ctx.idPrefix}-${++ids}`,
          author: actor(VIEWER),
          body: input.body,
          createdAt: NOW,
          url: null,
          reactions: [],
        },
      ],
    })),
  );
  answer(ctx.host, WS_METHODS.issuesUpdate, (input) =>
    edit(input, (issue) => ({
      ...issue,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.labels !== undefined
        ? {
            labels: memoryLabelCandidates
              .filter((label) => input.labels?.includes(label.name))
              .map(({ name, color }) => ({ name, color, description: null })),
          }
        : {}),
      ...(input.assignees !== undefined ? { assignees: input.assignees.map(actor) } : {}),
    })),
  );
  answer(ctx.host, WS_METHODS.issuesSetState, (input) =>
    edit(input, (issue) => {
      const state = issue.states.find((candidate) => candidate.name === input.state);
      return state
        ? { ...issue, state, closedAt: state.category === "closed" ? NOW : null }
        : issue;
    }),
  );
  answer(ctx.host, WS_METHODS.issuesReact, (input) =>
    edit(input, (issue) =>
      input.subjectId === undefined
        ? { ...issue, reactions: toggleReaction(issue.reactions, input.content, input.reacted) }
        : {
            ...issue,
            comments: issue.comments.map((comment) =>
              comment.id === input.subjectId
                ? {
                    ...comment,
                    reactions: toggleReaction(comment.reactions, input.content, input.reacted),
                  }
                : comment,
            ),
          },
    ),
  );

  return {
    lists,
    details,
    summaries,
    connects,
    binds,
    comments,
    hosted,
    /** Every read from now on fails, as a tracker that went offline. */
    failReads: () => {
      failing = true;
    },
  };
};

export type FakeIssues = ReturnType<typeof install>;
