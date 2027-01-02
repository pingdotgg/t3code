/** GitCafe's issues over its REST API, read-only. */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueComment, type IssueState } from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type IssueScopeTarget,
  type IssueTrackerApi,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as GitCafeApi from "./GitCafeApi.ts";
import * as GitCafeHosts from "./gitCafeHosts.ts";
import * as Json from "./gitCafePullRequestJson.ts";

const KIND = IssueTrackerKind.make("gitcafe");
const PAGE_SIZE = 100;
const MAX_COMMENT_PAGES = 30;
const MAX_LABEL_PAGES = 10;

const Issue = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  description: Schema.NullOr(Schema.String),
  stateType: TrimmedNonEmptyString,
  author: Json.Actor,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
  labels: Schema.Array(
    Schema.Struct({ name: TrimmedNonEmptyString, color: Schema.NullOr(Schema.String) }),
  ),
  assignees: Schema.Array(Schema.Struct({ actor: Json.Actor })),
});
type Issue = typeof Issue.Type;

const IssuePage = Schema.Struct({ items: Schema.Array(Issue), next: Schema.NullOr(Schema.String) });

const CommentPage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      author: Json.Actor,
      body: Schema.String,
      createdAt: IsoDateTime,
    }),
  ),
  next: Schema.NullOr(Schema.String),
});

const Principal = Schema.Struct({ actorId: TrimmedNonEmptyString, handle: TrimmedNonEmptyString });

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

function issueState(issue: Issue): IssueState {
  const name = issue.stateType.charAt(0).toUpperCase() + issue.stateType.slice(1);
  if (issue.closedAt === null) return { category: "open", name };
  return {
    category: "closed",
    name,
    closeReason: issue.stateType === "canceled" ? "canceled" : "completed",
  };
}

function toSummary(issue: Issue, target: IssueScopeTarget): TrackerIssueSummary {
  return {
    key: String(issue.number),
    displayKey: `#${issue.number}`,
    title: issue.title,
    url: `https://${target.host}/${target.scope}/issues/${issue.number}`,
    author: Json.toActor(issue.author, target.host),
    state: issueState(issue),
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    closedAt: issue.closedAt,
    assignees: issue.assignees.flatMap(({ actor }) => Json.toActor(actor, target.host) ?? []),
    labels: issue.labels.map(({ name, color }) => ({ name, color })),
    // Listings carry no comment count.
    commentCount: 0,
  };
}

export const make: Effect.Effect<IssueTrackerApi, never, GitCafeApi.GitCafeApi> = Effect.gen(
  function* () {
    const api = yield* GitCafeApi.GitCafeApi;

    const failure = (
      operation: string,
      reason: IssueTrackerError["reason"],
      detail: string,
      cause?: unknown,
    ) =>
      new IssueTrackerError({
        tracker: KIND,
        operation,
        reason,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });

    const read = Effect.fn("GitCafeIssueTracker.read")(function* <
      S extends Schema.Codec<unknown, unknown, never, never>,
    >(
      operation: string,
      target: { readonly host: string; readonly scope?: string },
      path: string,
      schema: S,
    ): Effect.fn.Return<S["Type"], IssueTrackerError> {
      // The token goes to this host, so only GitCafe's own hosts and repository paths are read.
      if (
        !GitCafeHosts.isGitCafeHost(target.host) ||
        (target.scope !== undefined &&
          GitCafeHosts.gitCafeRepositoryPath(target.scope) !== target.scope)
      ) {
        return yield* failure(operation, "failed", "This is not a GitCafe repository.");
      }
      const raw = yield* api
        .request({ host: target.host, operation, path })
        .pipe(Effect.mapError((error) => failure(operation, error.reason, error.detail, error)));
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
        Effect.mapError((cause) =>
          failure(operation, "failed", "GitCafe returned an unreadable response.", cause),
        ),
      );
    });

    const issuePath = (target: IssueScopeTarget & { readonly key: string }) =>
      `/repos/${target.scope}/issues/${target.key}`;

    const allComments = Effect.fn("GitCafeIssueTracker.allComments")(function* (
      target: IssueScopeTarget & { readonly key: string },
    ) {
      const comments: Array<IssueComment> = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
        const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (after !== null) query.set("after", after);
        const found: typeof CommentPage.Type = yield* read(
          "getIssue",
          target,
          `${issuePath(target)}/comments/?${query}`,
          CommentPage,
        );
        for (const comment of found.items) {
          comments.push({
            id: comment.id,
            author: Json.toActor(comment.author, target.host),
            body: comment.body,
            createdAt: comment.createdAt,
            url: null,
          });
        }
        if (found.next === null) return comments;
        after = found.next;
      }
      return yield* failure("getIssue", "failed", "This issue has too many comments to show here.");
    });

    /**
     * The id of the first wanted label, to narrow GitCafe's query by, or null when the
     * repository lacks one of them. GitCafe matches any of several ids, so one is enough.
     */
    const labelToNarrowBy = Effect.fn("GitCafeIssueTracker.labelToNarrowBy")(function* (
      target: IssueScopeTarget,
      names: ReadonlyArray<string>,
    ) {
      const ids = new Map<string, string>();
      let after: string | null = null;
      for (let page = 0; page < MAX_LABEL_PAGES; page++) {
        const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (after !== null) query.set("after", after);
        const found: typeof Json.GitCafeLabels.Type = yield* read(
          "listIssues",
          target,
          `/repos/${target.scope}/labels?${query}`,
          Json.GitCafeLabels,
        );
        for (const label of found.items) {
          const name = names.find((wanted) => sameName(wanted, label.name));
          if (name !== undefined) ids.set(name.toLowerCase(), label.id);
        }
        if (names.every((name) => ids.has(name.toLowerCase()))) {
          return ids.get(names[0]!.toLowerCase())!;
        }
        if (found.next === null) return null;
        after = found.next;
      }
      return yield* failure("listIssues", "failed", "This repository has too many labels.");
    });

    return {
      kind: KIND,
      readsPublicHostWithoutCheckout: true,
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: true,
      },

      getViewer: (input) =>
        read("getViewer", { host: input.host }, "/auth/principal", Principal).pipe(
          Effect.map((viewer) => viewer.handle),
        ),

      listIssues: Effect.fn("GitCafeIssueTracker.listIssues")(function* (input) {
        // GitCafe cannot tell who an issue mentions.
        if (input.involvement === "mentioned") return { items: [], nextCursor: null };
        const query = new URLSearchParams({
          limit: String(Math.min(PAGE_SIZE, Math.max(1, input.limit))),
          sort: input.sort,
          direction: "desc",
        });
        if (input.state !== "all") query.set("statuses", input.state);
        const text = input.query?.trim() ?? "";
        if (text.length > 0) query.set("q", text);
        if (input.involvement !== "all") {
          const viewer = yield* read("listIssues", input, "/auth/principal", Principal);
          query.set(input.involvement === "authored" ? "author" : "assignee", viewer.actorId);
        }
        const labels = input.labels ?? [];
        if (labels.length > 0) {
          // Without the label list, the rows below still apply every label.
          const narrow = yield* labelToNarrowBy(input, labels).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (narrow === null) return { items: [], nextCursor: null };
          if (narrow !== undefined) query.set("labels", narrow);
        }
        if (input.cursor !== undefined) query.set("after", input.cursor);

        const page = yield* read(
          "listIssues",
          input,
          `/repos/${input.scope}/issues/?${query}`,
          IssuePage,
        );
        // GitCafe filters by id, so label and assignee names are matched on the rows.
        const assignee = input.assignee ?? null;
        return {
          items: page.items
            .map((issue) => toSummary(issue, input))
            .filter(
              (issue) =>
                labels.every((name) => issue.labels.some((label) => sameName(label.name, name))) &&
                (assignee === null ||
                  issue.assignees.some((actor) => sameName(actor.login, assignee))),
            ),
          nextCursor: page.next === input.cursor ? null : page.next,
        };
      }),

      getIssue: Effect.fn("GitCafeIssueTracker.getIssue")(function* (input) {
        if (!/^[1-9]\d{0,9}$/u.test(input.key)) {
          return yield* failure("getIssue", "not-found", "GitCafe could not find the issue.");
        }
        // A token that may read issues but not comments still shows the issue.
        const [issue, comments] = yield* Effect.all(
          [read("getIssue", input, issuePath(input), Issue), Effect.option(allComments(input))],
          { concurrency: 2 },
        );
        return {
          ...toSummary(issue, input),
          commentCount: Option.match(comments, { onNone: () => 0, onSome: (all) => all.length }),
          body: issue.description ?? "",
          viewer: null,
          viewerPermissions: {
            setState: false,
            comment: false,
            edit: false,
            labels: false,
            assignees: false,
          },
          states: [],
          comments: Option.getOrElse(comments, () => []),
          commentsCursor: null,
          ...(Option.isNone(comments) ? { commentsUnavailable: true } : {}),
          events: [],
          linkedPullRequests: [],
        };
      }),

      // The detail reads every comment, so it hands out no cursor to page with.
      getComments: () =>
        Effect.fail(failure("getComments", "failed", "GitCafe issues show every comment at once.")),
    };
  },
);
