/**
 * GitLab's issue tracker over `glab api`. GitLab pages by offset, so every cursor is a page
 * number. Notes, label events, linked merge requests and awards are separate endpoints, joined
 * into the detail.
 */
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  IssueTrackerKind,
  type IssueCapabilities,
  type IssueEvent,
  type IssueViewerPermissions,
} from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type IssueInvolvementFilter,
  type IssueTrackerApi,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as GitLabCli from "./GitLabCli.ts";
import {
  decodeCreatedIssueJson,
  decodeUserIdsJson,
  decodeIssueDetailListJson,
  decodeIssueListJson,
  decodeIssueNotesJson,
  withMentionReference,
  decodeLabelEventsJson,
  decodeLinkedMergeRequestsJson,
  decodeProjectLabelsJson,
  decodeProjectMembersJson,
  decodeStateEventsJson,
  decodeTemplateEntriesJson,
  decodeTemplateJson,
  ISSUE_AWARD_EMOJI_GRAPHQL_QUERY,
  ISSUE_STATES,
  PAGE_SIZE,
  type GitLabTemplateEntry,
} from "./gitLabIssueJson.ts";
import {
  awardReactions,
  decodeAwardEmojiJson,
  decodeAwardListJson,
  decodeOwnAwardIdJson,
  decodeViewerJson,
  gitLabAwardName,
} from "./gitLabMergeRequestJson.ts";

const KIND = IssueTrackerKind.make("gitlab");
/** How many pages the timeline reads from each paged activity source. */
const MAX_ACTIVITY_PAGES = 20;
const MAX_LABEL_PAGES = 10;
const MAX_CURSOR_LABELS_LENGTH = 2_048;

interface ScopeLabels {
  readonly names: ReadonlyArray<string>;
  readonly truncated: boolean;
}

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: true,
  events: true,
  search: true,
};

/**
 * Everything granted. GitLab's REST API reports the viewer's role on the project but never whether
 * they opened this issue, and an issue's author may close, reopen and edit it whatever their role.
 * Withholding those controls from the one person entitled to them is the worse mistake, so they
 * are offered and GitLab explains any refusal itself.
 */
const VIEWER_PERMISSIONS: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: true,
};

/** How many of a scope's templates are read in full; each one is a request of its own. */
const TEMPLATE_LIMIT = 20;

// A project issues response includes descriptions even when only the summaries are kept.
const ISSUE_SUMMARIES_MAX_BYTES = 8_000_000;

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The REST API addresses a project by its URL-encoded full path. */
function projectPath(scope: string): string {
  return encodeURIComponent(scope.trim());
}

/** An issue key is its iid; anything else names no GitLab issue. */
function parseNumber(key: string): number | null {
  return /^[1-9]\d*$/.test(key) ? Number(key) : null;
}

const QueryLabelsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeQueryLabelsJson = Schema.encodeSync(QueryLabelsJson);
const decodeQueryLabelsJson = Schema.decodeUnknownOption(QueryLabelsJson);

function encodeQueryLabels(queryLabels: ReadonlyArray<string>): string {
  return Base64Url.encode(encodeQueryLabelsJson(queryLabels));
}

function decodeQueryLabels(raw: string): ReadonlyArray<string> | null {
  const decoded = Base64Url.decodeString(raw);
  if (Result.isFailure(decoded)) return null;
  return Option.getOrNull(decodeQueryLabelsJson(decoded.success));
}

/**
 * A page cursor this tracker handed out, or null for anything it could not have issued.
 * Label-filtered listings carry `:l:<base64url>` so continuation pages keep the server-side
 * `labels=` decision made on page 1. Bare page numbers remain valid legacy cursors.
 */
function parseIssuesCursor(
  cursor: string | undefined,
): { readonly page: number; readonly queryLabels: ReadonlyArray<string> | undefined } | null {
  if (cursor === undefined) return { page: 1, queryLabels: undefined };
  const match = /^([1-9]\d{0,6})(?::l:([\w-]+))?$/.exec(cursor);
  if (match === null) return null;
  const queryLabels = match[2] === undefined ? undefined : decodeQueryLabels(match[2]);
  if (match[2] !== undefined && queryLabels === null) return null;
  return { page: Number(match[1]), queryLabels: queryLabels ?? undefined };
}

/**
 * A comments cursor: the next REST page of notes and, after a colon, where GraphQL's awards for
 * that page start. The two page alike, so a page of comments is joined with its own awards.
 */
function parseCommentsCursor(
  cursor: string,
): { readonly page: number; readonly awards: string | null } | null {
  const match = /^([1-9]\d{0,6})(?::(.{1,512}))?$/.exec(cursor);
  return match === null ? null : { page: Number(match[1]), awards: match[2] ?? null };
}

function commentsCursor(notesNext: string | null, awardsNext: string | null): string | null {
  if (notesNext === null) return null;
  return awardsNext === null ? notesNext : `${notesNext}:${awardsNext}`;
}

/**
 * `glab api --include` output split into the body and GitLab's next page. GitLab can return a
 * short page when it hides notes the viewer may not see, so only `X-Next-Page` says whether more
 * exists; without headers a full page is taken as the sign.
 */
function splitPagedResponse(raw: string): {
  readonly body: string;
  readonly nextPage: number | null | undefined;
} {
  if (!raw.startsWith("HTTP/")) return { body: raw, nextPage: undefined };
  const end = /\r?\n\r?\n/.exec(raw);
  const headers = end === null ? raw : raw.slice(0, end.index);
  const body = end === null ? "" : raw.slice(end.index + end[0].length);
  const next = /^x-next-page:[ \t]*([1-9]\d{0,6})?[ \t]*\r?$/im.exec(headers);
  return {
    body,
    nextPage: next === null ? undefined : next[1] === undefined ? null : Number(next[1]),
  };
}

function query(params: ReadonlyArray<readonly [string, string]>): string {
  return params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
}

function involvementParams(
  input: IssueInvolvementFilter & { readonly assignee?: string | undefined },
): ReadonlyArray<readonly [string, string]> {
  switch (input.involvement) {
    case "authored":
      return [["author_username", input.viewer]];
    case "assigned":
      // A named assignee takes the one assignee parameter GitLab reads; `listIssues` keeps the
      // viewer by dropping rows.
      return input.assignee === undefined ? [["assignee_username", input.viewer]] : [];
    // GitLab's `my_reaction_emoji` and `iteration` filters aside, nothing narrows to mentions, so
    // the listing stays as wide as `all` rather than guessing.
    case "mentioned":
    case "all":
      return [];
  }
}

function reasonFor(error: GitLabCli.GitLabCliError): IssueTrackerError["reason"] {
  switch (error._tag) {
    case "GitLabCliUnavailableError":
      return "missing-tool";
    case "GitLabCliAuthenticationError":
      return "unauthenticated";
    case "GitLabCliRateLimitError":
      return "rate-limited";
    default:
      return "failed";
  }
}

export const make: Effect.Effect<IssueTrackerApi, never, GitLabCli.GitLabCli> = Effect.gen(
  function* () {
    const gitlab = yield* GitLabCli.GitLabCli;

    const fail = (operation: string) => (error: GitLabCli.GitLabCliError) =>
      new IssueTrackerError({
        tracker: KIND,
        operation,
        reason: reasonFor(error),
        detail: error.detail,
        cause: error,
      });

    const unreadable = (operation: string, cause: unknown) =>
      new IssueTrackerError({
        tracker: KIND,
        operation,
        reason: "failed",
        detail: `GitLab returned an unreadable ${operation} response.`,
        cause,
      });

    const notFound = (operation: string) =>
      new IssueTrackerError({
        tracker: KIND,
        operation,
        reason: "not-found",
        detail: "GitLab could not find the requested issue.",
      });

    const refused = (operation: string, detail: string) =>
      new IssueTrackerError({ tracker: KIND, operation, reason: "failed", detail });

    const api = (input: {
      readonly maxOutputBytes?: number;
      readonly cwd: string;
      readonly host: string;
      readonly operation: string;
      readonly path: string;
      readonly method?: string;
      readonly body?: unknown;
      readonly includeHeaders?: boolean;
    }) =>
      gitlab
        .execute({
          cwd: input.cwd,
          host: input.host,
          args: [
            "api",
            input.path,
            ...(input.includeHeaders === true ? ["--include"] : []),
            ...(input.method === undefined ? [] : ["--method", input.method]),
            // A JSON body from stdin: argv is visible in process listings, and `glab api --input`
            // sends no Content-Type of its own, which GitLab answers with HTTP 415.
            ...(input.body === undefined
              ? []
              : ["--input", "-", "--header", "Content-Type: application/json"]),
          ],
          ...(input.body === undefined ? {} : { stdin: encodeBody(input.body) }),
          ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
        })
        .pipe(Effect.mapError(fail(input.operation)));

    const read = <A>(input: {
      readonly cwd: string;
      readonly host: string;
      readonly operation: string;
      readonly path: string;
      readonly method?: string;
      readonly body?: unknown;
      readonly includeHeaders?: boolean;
      readonly decode: (raw: string) => Result.Result<A, unknown>;
    }): Effect.Effect<A, IssueTrackerError> =>
      api(input).pipe(
        Effect.flatMap(({ stdout }) => {
          const decoded = input.decode(stdout.trim());
          return Result.isSuccess(decoded)
            ? Effect.succeed(decoded.success)
            : Effect.fail(unreadable(input.operation, decoded.failure));
        }),
      );

    const write = (input: {
      readonly cwd: string;
      readonly host: string;
      readonly operation: string;
      readonly path: string;
      readonly method: string;
      readonly body?: unknown;
    }) => api(input).pipe(Effect.asVoid);

    /** The signed-in account; an answer naming nobody is a failure, since every comparison needs a login. */
    const viewer = (input: {
      readonly cwd: string;
      readonly host: string;
      readonly operation: string;
    }): Effect.Effect<string, IssueTrackerError> =>
      read({
        cwd: input.cwd,
        host: input.host,
        operation: input.operation,
        path: "user",
        decode: decodeViewerJson,
      }).pipe(
        Effect.filterOrFail(
          (login) => login !== null,
          () => refused(input.operation, "GitLab returned no username for the signed-in account."),
        ),
      );

    /** The issue as REST addresses it, or a not-found for a key that names no iid. */
    const issuePath = (
      input: { readonly scope: string; readonly key: string },
      operation: string,
    ): Effect.Effect<{ readonly number: number; readonly path: string }, IssueTrackerError> => {
      const number = parseNumber(input.key);
      return number === null
        ? Effect.fail(notFound(operation))
        : Effect.succeed({ number, path: `projects/${projectPath(input.scope)}/issues/${number}` });
    };

    /**
     * GitLab writes assignees by numeric id, which is what the candidates carry as `id`. An issue
     * names the people it already has by username, so a kept assignee is looked up.
     */
    const assigneeIds = (
      input: { readonly cwd: string; readonly host: string },
      operation: string,
      assignees: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<number>, IssueTrackerError> =>
      Effect.forEach(assignees, (assignee) =>
        /^[1-9]\d*$/.test(assignee)
          ? Effect.succeed(Number(assignee))
          : read({
              cwd: input.cwd,
              host: input.host,
              operation,
              path: `users?${query([["username", assignee]])}`,
              decode: decodeUserIdsJson,
            }).pipe(
              Effect.flatMap(([id]) =>
                id === undefined
                  ? Effect.fail(refused(operation, `GitLab has no user named ${assignee}.`))
                  : Effect.succeed(id),
              ),
            ),
      );

    const paged = (path: string, page: number) =>
      `${path}?${query([
        ["per_page", String(PAGE_SIZE)],
        ["page", String(page)],
      ])}`;

    const notesPage = (input: {
      readonly cwd: string;
      readonly host: string;
      readonly path: string;
      readonly page: number;
      readonly operation: string;
      readonly onlyActivity?: boolean;
    }) =>
      read({
        cwd: input.cwd,
        host: input.host,
        operation: input.operation,
        path: `${input.path}/notes?${query([
          ["per_page", String(PAGE_SIZE)],
          ["page", String(input.page)],
          ["order_by", "created_at"],
          // Comments page newest first, so page 1 is the latest and later pages are older.
          ...(input.onlyActivity === true
            ? ([
                ["sort", "asc"],
                ["activity_filter", "only_activity"],
              ] as const)
            : ([
                ["sort", "desc"],
                ["activity_filter", "only_comments"],
              ] as const)),
        ])}`,
        includeHeaders: true,
        decode: (raw) => {
          const { body, nextPage } = splitPagedResponse(raw);
          return Result.map(decodeIssueNotesJson(body), (notes) => {
            const next =
              nextPage === undefined
                ? notes.rawCount < PAGE_SIZE
                  ? null
                  : input.page + 1
                : nextPage;
            return {
              ...notes,
              comments: notes.comments.toReversed(),
              nextCursor: next === null ? null : String(next),
            };
          });
        },
      });

    /** Every system note, wherever it falls among the comments, for the issue's timeline. */
    const activity = Effect.fn("GitLabIssueTracker.activity")(function* (input: {
      readonly cwd: string;
      readonly host: string;
      readonly path: string;
    }) {
      const events: Array<IssueEvent> = [];
      let page = 1;
      for (let count = 0; count < MAX_ACTIVITY_PAGES; count++) {
        const notes = yield* notesPage({
          ...input,
          page,
          operation: "getIssue",
          onlyActivity: true,
        });
        events.push(...notes.events);
        if (notes.nextCursor === null) break;
        page = Number(notes.nextCursor);
      }
      return events;
    });

    const pagedEvents = Effect.fn("GitLabIssueTracker.pagedEvents")(function* (input: {
      readonly cwd: string;
      readonly host: string;
      readonly path: string;
      readonly decode: typeof decodeStateEventsJson;
    }) {
      const events: IssueEvent[] = [];
      let page = 1;
      for (let count = 0; count < MAX_ACTIVITY_PAGES; count++) {
        const result = yield* read({
          ...input,
          operation: "getIssue",
          path: paged(input.path, page),
          includeHeaders: true,
          decode: (raw) => {
            const { body, nextPage } = splitPagedResponse(raw);
            return Result.map(input.decode(body), (decoded) => ({
              events: decoded.events,
              nextPage:
                nextPage === undefined && decoded.rawCount >= PAGE_SIZE ? page + 1 : nextPage,
            }));
          },
        });
        events.push(...result.events);
        if (result.nextPage == null || result.nextPage <= page) break;
        page = result.nextPage;
      }
      return events;
    });

    const awards = (input: {
      readonly cwd: string;
      readonly host: string;
      readonly scope: string;
      readonly number: number;
      readonly operation: string;
      readonly cursor?: string | undefined;
    }) =>
      read({
        cwd: input.cwd,
        host: input.host,
        operation: input.operation,
        path: "graphql",
        method: "POST",
        body: {
          query: ISSUE_AWARD_EMOJI_GRAPHQL_QUERY,
          variables: {
            fullPath: input.scope.trim(),
            iid: String(input.number),
            cursor: input.cursor ?? null,
          },
        },
        decode: decodeAwardEmojiJson,
      }).pipe(
        // GitLab before 16.1 has no `Note.awardEmoji`; comments then load without reactions.
        Effect.catchIf(
          (error) => error.reason === "failed",
          () => Effect.succeed(null),
        ),
      );

    const linked = (input: {
      readonly cwd: string;
      readonly host: string;
      readonly path: string;
      readonly endpoint: "closed_by" | "related_merge_requests";
    }) =>
      read({
        cwd: input.cwd,
        host: input.host,
        operation: "getIssue",
        path: paged(`${input.path}/${input.endpoint}`, 1),
        decode: (raw) => decodeLinkedMergeRequestsJson(raw, input.endpoint === "closed_by"),
      });

    const template =
      (input: { readonly cwd: string; readonly host: string; readonly scope: string }) =>
      (entry: GitLabTemplateEntry) =>
        read({
          cwd: input.cwd,
          host: input.host,
          operation: "listTemplates",
          path: `projects/${projectPath(input.scope)}/templates/issues/${encodeURIComponent(entry.key)}`,
          decode: (raw) => decodeTemplateJson(entry, raw),
        });

    const readScopeLabels = Effect.fn("GitLabIssueTracker.readScopeLabels")(function* (input: {
      readonly cwd: string;
      readonly host: string;
      readonly scope: string;
    }): Effect.fn.Return<ScopeLabels, IssueTrackerError> {
      const names: string[] = [];
      let page = 1;
      let truncated = false;
      for (let count = 0; count < MAX_LABEL_PAGES; count++) {
        const result = yield* read({
          cwd: input.cwd,
          host: input.host,
          operation: "listIssues",
          path: paged(`projects/${projectPath(input.scope)}/labels`, page),
          includeHeaders: true,
          decode: (raw) => {
            const { body, nextPage } = splitPagedResponse(raw);
            return Result.map(decodeProjectLabelsJson(body), (labels) => ({
              labels,
              nextPage: nextPage === undefined && labels.length >= PAGE_SIZE ? page + 1 : nextPage,
            }));
          },
        });
        for (const label of result.labels) names.push(label.name);
        if (result.nextPage == null || result.nextPage <= page) break;
        if (count + 1 === MAX_LABEL_PAGES) truncated = true;
        page = result.nextPage;
      }
      return { names, truncated };
    });

    const labelCacheKey = (input: {
      readonly cwd: string;
      readonly host: string;
      readonly scope: string;
    }) => JSON.stringify([input.cwd, input.host, input.scope]);
    // Share one in-flight label read per scope without retaining stale inventories across calls.
    const labelReads = yield* Cache.makeWith(
      (key: string) => {
        const [cwd, host, scope] = JSON.parse(key) as [string, string, string];
        return readScopeLabels({ cwd, host, scope });
      },
      { capacity: 256, timeToLive: () => Duration.zero },
    );

    /**
     * GitLab's `labels` query parameter matches titles case-sensitively on PostgreSQL and ANDs
     * them. Narrow server-side only when a live, complete scope label inventory proves a single
     * spelling; incomplete inventories and multi-spelling labels fall back to the case-insensitive
     * row filter so no case variant is dropped.
     */
    const resolveFilterLabels = Effect.fn("GitLabIssueTracker.resolveFilterLabels")(function* (
      input: { readonly cwd: string; readonly host: string; readonly scope: string },
      labels: ReadonlyArray<string>,
    ): Effect.fn.Return<{
      readonly queryLabels: ReadonlyArray<string>;
      readonly impossible: boolean;
    }> {
      const scope = yield* Cache.get(labelReads, labelCacheKey(input)).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (scope === null || scope.truncated) return { queryLabels: [], impossible: false };
      const byLower = new Map<string, string[]>();
      for (const name of scope.names) {
        const folded = name.toLowerCase();
        const existing = byLower.get(folded);
        if (existing === undefined) byLower.set(folded, [name]);
        else if (!existing.includes(name)) existing.push(name);
      }
      const queryLabels: string[] = [];
      const seen = new Set<string>();
      for (const label of labels) {
        const folded = label.toLowerCase();
        if (seen.has(folded)) continue;
        seen.add(folded);
        const matches = byLower.get(folded);
        if (matches === undefined) return { queryLabels: [], impossible: true };
        if (matches.length === 1) queryLabels.push(matches[0]!);
      }
      return { queryLabels, impossible: false };
    });

    return {
      kind: KIND,
      capabilities: CAPABILITIES,

      getViewer: (input) => viewer({ cwd: input.cwd, host: input.host, operation: "getViewer" }),

      listIssues: Effect.fn("GitLabIssueTracker.listIssues")(function* (input) {
        const cursor = parseIssuesCursor(input.cursor);
        if (cursor === null) {
          return yield* refused("listIssues", "The cursor was not one GitLab handed out.");
        }
        const perPage = Math.min(Math.max(input.limit, 1), PAGE_SIZE);
        const text = input.query?.trim() ?? "";
        const labels = input.labels ?? [];
        const wantedLabels = labels.map((label) => label.toLowerCase());
        let queryLabels: ReadonlyArray<string> = [];
        let encodedQueryLabels: string | null = null;
        if (labels.length === 0) {
          if (cursor.queryLabels !== undefined) {
            return yield* refused("listIssues", "The cursor was not one GitLab handed out.");
          }
        } else if (cursor.queryLabels !== undefined) {
          const uniqueFolded = new Set(cursor.queryLabels.map((label) => label.toLowerCase()));
          if (
            uniqueFolded.size !== cursor.queryLabels.length ||
            cursor.queryLabels.some((label) => !wantedLabels.includes(label.toLowerCase()))
          ) {
            return yield* refused("listIssues", "The cursor was not one GitLab handed out.");
          }
          queryLabels = cursor.queryLabels;
          encodedQueryLabels = encodeQueryLabels(queryLabels);
        } else {
          const resolved = yield* resolveFilterLabels(input, labels);
          if (resolved.impossible) return { items: [], nextCursor: null };
          queryLabels = resolved.queryLabels;
          encodedQueryLabels = encodeQueryLabels(queryLabels);
          if (encodedQueryLabels.length > MAX_CURSOR_LABELS_LENGTH) {
            queryLabels = [];
            encodedQueryLabels = encodeQueryLabels(queryLabels);
          }
        }
        const alsoAssignedTo =
          input.involvement === "assigned" && input.assignee !== undefined
            ? input.viewer.toLowerCase()
            : null;
        return yield* read({
          cwd: input.cwd,
          host: input.host,
          operation: "listIssues",
          path: `projects/${projectPath(input.scope)}/issues?${query([
            ["state", input.state === "open" ? "opened" : input.state],
            ...involvementParams(input),
            // GitLab's own `search` matches title and description, URL-encoded like every other
            // value here, so no text in it can become a parameter of its own.
            ...(text.length === 0 ? [] : [["search", text] as const]),
            ...(queryLabels.length === 0 ? [] : [["labels", queryLabels.join(",")] as const]),
            ...(input.assignee === undefined
              ? []
              : [["assignee_username", input.assignee] as const]),
            ["order_by", input.sort === "created" ? "created_at" : "updated_at"],
            ["sort", "desc"],
            ["with_labels_details", "true"],
            ["per_page", String(perPage)],
            ["page", String(cursor.page)],
          ])}`,
          decode: decodeIssueListJson,
        }).pipe(
          Effect.map((list) => ({
            items: list.items.filter(
              (issue) =>
                wantedLabels.every((label) =>
                  issue.labels.some((carried) => carried.name.toLowerCase() === label),
                ) &&
                (alsoAssignedTo === null ||
                  issue.assignees.some((actor) => actor.login.toLowerCase() === alsoAssignedTo)),
            ),
            nextCursor:
              list.rawCount < perPage
                ? null
                : encodedQueryLabels === null
                  ? String(cursor.page + 1)
                  : `${cursor.page + 1}:l:${encodedQueryLabels}`,
          })),
        );
      }),

      getIssueSummaries: Effect.fn("GitLabIssueTracker.getIssueSummaries")(function* (input) {
        const iids = new Set(input.keys.filter((key) => Number.isSafeInteger(parseNumber(key))));
        // Without iids[] this endpoint would list unrelated issues.
        if (iids.size === 0) return [];
        const pending = [[...iids]];
        const items: TrackerIssueSummary[] = [];
        while (pending.length > 0) {
          const batch = pending.pop()!;
          const result = yield* api({
            cwd: input.cwd,
            host: input.host,
            operation: "getIssueSummaries",
            path: `projects/${projectPath(input.scope)}/issues?${query([
              ["scope", "all"],
              ["per_page", String(batch.length)],
              ...batch.map((iid) => ["iids[]", iid] as const),
            ])}`,
            maxOutputBytes: ISSUE_SUMMARIES_MAX_BYTES,
          });
          if (result.stdoutTruncated) {
            // Retry only the oversized batch, one half at a time. An oversized
            // individual issue stays unknown without losing its neighbours.
            if (batch.length > 1) {
              const mid = Math.floor(batch.length / 2);
              pending.push(batch.slice(mid), batch.slice(0, mid));
            }
            continue;
          }
          const page = decodeIssueListJson(result.stdout);
          if (Result.isFailure(page)) return yield* unreadable("getIssueSummaries", page.failure);
          items.push(...page.success.items.filter((issue) => batch.includes(issue.key)));
        }
        return items;
      }),

      getIssue: (input) =>
        issuePath(input, "getIssue").pipe(
          Effect.flatMap(({ number, path }) =>
            Effect.all(
              [
                read({
                  cwd: input.cwd,
                  host: input.host,
                  operation: "getIssue",
                  path: `projects/${projectPath(input.scope)}/issues?${query([
                    ["iids[]", String(number)],
                    ["with_labels_details", "true"],
                    ["per_page", "1"],
                  ])}`,
                  decode: decodeIssueDetailListJson,
                }).pipe(
                  Effect.filterOrFail(
                    (issue) => issue !== null,
                    () => notFound("getIssue"),
                  ),
                ),
                viewer({ cwd: input.cwd, host: input.host, operation: "getIssue" }),
                notesPage({
                  cwd: input.cwd,
                  host: input.host,
                  path,
                  page: 1,
                  operation: "getIssue",
                }),
                activity({ cwd: input.cwd, host: input.host, path }),
                pagedEvents({
                  cwd: input.cwd,
                  host: input.host,
                  path: `${path}/resource_label_events`,
                  decode: decodeLabelEventsJson,
                }),
                pagedEvents({
                  cwd: input.cwd,
                  host: input.host,
                  path: `${path}/resource_state_events`,
                  decode: decodeStateEventsJson,
                }),
                linked({ cwd: input.cwd, host: input.host, path, endpoint: "closed_by" }),
                linked({
                  cwd: input.cwd,
                  host: input.host,
                  path,
                  endpoint: "related_merge_requests",
                }),
                awards({
                  cwd: input.cwd,
                  host: input.host,
                  scope: input.scope,
                  number,
                  operation: "getIssue",
                }),
                read({
                  cwd: input.cwd,
                  host: input.host,
                  operation: "getIssue",
                  path: paged(`${path}/award_emoji`, 1),
                  decode: decodeAwardListJson,
                }),
              ],
              { concurrency: 4 },
            ),
          ),
          Effect.map(
            ([
              issue,
              viewerLogin,
              notes,
              systemEvents,
              labelEvents,
              stateEvents,
              closing,
              related,
              awardPage,
              issueAwards,
            ]) => {
              const closingKeys = new Set(
                closing.map((link) => `${link.repository}!${link.number}`),
              );
              return {
                ...issue,
                viewer: viewerLogin,
                viewerPermissions: VIEWER_PERMISSIONS,
                states: ISSUE_STATES,
                reactions: awardReactions(issueAwards, viewerLogin),
                comments: notes.comments.map((comment) => ({
                  ...comment,
                  reactions: awardPage?.reactionsByNoteId.get(comment.id) ?? [],
                })),
                commentsCursor: commentsCursor(notes.nextCursor, awardPage?.nextCursor ?? null),
                events: [
                  ...systemEvents.map((event) =>
                    withMentionReference(event, issue.url, input.scope),
                  ),
                  ...labelEvents,
                  ...stateEvents,
                ].sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
                // A merge request that closes the issue outranks its sighting as a mere mention.
                linkedPullRequests: [
                  ...closing,
                  ...related.filter(
                    (link) => !closingKeys.has(`${link.repository}!${link.number}`),
                  ),
                ],
              };
            },
          ),
        ),

      getComments: (input) => {
        const cursor = parseCommentsCursor(input.cursor);
        return cursor === null
          ? Effect.fail(refused("getComments", "The cursor was not one GitLab handed out."))
          : issuePath(input, "getComments").pipe(
              Effect.flatMap(({ number, path }) =>
                Effect.all(
                  [
                    notesPage({
                      cwd: input.cwd,
                      host: input.host,
                      path,
                      page: cursor.page,
                      operation: "getComments",
                    }),
                    // Without its awards cursor a later page's awards cannot be found.
                    cursor.awards === null && cursor.page > 1
                      ? Effect.succeed(null)
                      : awards({
                          cwd: input.cwd,
                          host: input.host,
                          scope: input.scope,
                          number,
                          operation: "getComments",
                          cursor: cursor.awards ?? undefined,
                        }),
                  ],
                  { concurrency: 2 },
                ),
              ),
              Effect.map(([notes, awardPage]) => ({
                comments: notes.comments.map((comment) => ({
                  ...comment,
                  reactions: awardPage?.reactionsByNoteId.get(comment.id) ?? [],
                })),
                nextCursor: commentsCursor(notes.nextCursor, awardPage?.nextCursor ?? null),
              })),
            );
      },

      create: (input) =>
        assigneeIds(input, "create", input.assignees).pipe(
          Effect.flatMap((assignee_ids) =>
            read({
              cwd: input.cwd,
              host: input.host,
              operation: "create",
              path: `projects/${projectPath(input.scope)}/issues`,
              method: "POST",
              body: {
                title: input.title,
                description: input.body,
                labels: input.labels.join(","),
                assignee_ids,
              },
              decode: decodeCreatedIssueJson,
            }),
          ),
          Effect.map((issue) => ({
            key: String(issue.number),
            displayKey: `#${issue.number}`,
            url: issue.url,
          })),
        ),

      comment: (input) =>
        issuePath(input, "comment").pipe(
          Effect.flatMap(({ path }) =>
            write({
              cwd: input.cwd,
              host: input.host,
              operation: "comment",
              path: `${path}/notes`,
              method: "POST",
              body: { body: input.body },
            }),
          ),
        ),

      update: (input) =>
        Effect.all([
          issuePath(input, "update"),
          input.assignees === undefined
            ? Effect.void
            : assigneeIds(input, "update", input.assignees),
        ]).pipe(
          Effect.flatMap(([{ path }, assignee_ids]) =>
            write({
              cwd: input.cwd,
              host: input.host,
              operation: "update",
              path,
              method: "PUT",
              body: {
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.body === undefined ? {} : { description: input.body }),
                ...(input.labels === undefined ? {} : { labels: input.labels.join(",") }),
                ...(assignee_ids === undefined ? {} : { assignee_ids }),
              },
            }),
          ),
        ),

      setState: (input) => {
        const wanted = ISSUE_STATES.find((state) => state.name === input.state);
        if (wanted === undefined) {
          return Effect.fail(refused("setState", `A GitLab issue has no "${input.state}" state.`));
        }
        return issuePath(input, "setState").pipe(
          Effect.flatMap(({ path }) =>
            write({
              cwd: input.cwd,
              host: input.host,
              operation: "setState",
              path,
              method: "PUT",
              body: { state_event: wanted.category === "closed" ? "close" : "reopen" },
            }),
          ),
        );
      },

      setReaction: Effect.fn("GitLabIssueTracker.setReaction")(function* (input) {
        const { path } = yield* issuePath(input, "setReaction");
        if (input.subjectId !== undefined && !/^[1-9]\d*$/.test(input.subjectId)) {
          return yield* refused("setReaction", "The comment id names no GitLab note.");
        }
        const subject =
          input.subjectId === undefined
            ? `${path}/award_emoji`
            : `${path}/notes/${input.subjectId}/award_emoji`;
        if (input.reacted) {
          return yield* write({
            cwd: input.cwd,
            host: input.host,
            operation: "setReaction",
            path: `${subject}?${query([["name", gitLabAwardName(input.content)]])}`,
            method: "POST",
          });
        }
        // GitLab deletes an award by its id and takes no emoji name there, so the reader's own
        // award of that name is looked up first. Nothing to delete is success.
        const login = yield* viewer({
          cwd: input.cwd,
          host: input.host,
          operation: "setReaction",
        });
        for (let page = 1; ; page++) {
          const own = yield* read({
            cwd: input.cwd,
            host: input.host,
            operation: "setReaction",
            path: paged(subject, page),
            decode: (raw) => decodeOwnAwardIdJson(raw, { content: input.content, viewer: login }),
          });
          if (own.id !== null) {
            return yield* write({
              cwd: input.cwd,
              host: input.host,
              operation: "setReaction",
              path: `${subject}/${own.id}`,
              method: "DELETE",
            });
          }
          // An empty raw page establishes exhaustion even when the host caps page size.
          if (own.empty) return;
        }
      }),

      listTemplates: (input) =>
        read({
          cwd: input.cwd,
          host: input.host,
          operation: "listTemplates",
          path: `projects/${projectPath(input.scope)}/templates/issues`,
          decode: decodeTemplateEntriesJson,
        }).pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(entries.slice(0, TEMPLATE_LIMIT), template(input), { concurrency: 4 }),
          ),
          // GitLab has no switch that forbids an issue filed from nothing.
          Effect.map((templates) => ({ templates, blankIssuesEnabled: true })),
        ),

      listCandidates: (input) =>
        Effect.all(
          [
            read({
              cwd: input.cwd,
              host: input.host,
              operation: "listCandidates",
              path: paged(`projects/${projectPath(input.scope)}/labels`, 1),
              decode: decodeProjectLabelsJson,
            }),
            read({
              cwd: input.cwd,
              host: input.host,
              operation: "listCandidates",
              path: paged(`projects/${projectPath(input.scope)}/members/all`, 1),
              decode: decodeProjectMembersJson,
            }),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([labels, assignees]) => ({
            labels,
            assignees,
            truncated: labels.length >= PAGE_SIZE || assignees.length >= PAGE_SIZE,
          })),
        ),
    };
  },
);
