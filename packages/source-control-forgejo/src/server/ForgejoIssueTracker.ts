/**
 * Forgejo's issue tracker over `ForgejoCli.api`, which resolves the server and login from the
 * checkout's remote. Forgejo pages by number and announces a next page in a `Link` header the
 * CLI surfaces on stderr, so a listing's cursor is the next page number. Comments are not paged by
 * the server; their cursor names the oldest comment already shown.
 */
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  IssueTrackerKind,
  type IssueCapabilities,
  type IssueInvolvement,
  type IssueLinkedPullRequest,
  type IssueViewerPermissions,
} from "@t3tools/contracts/issue";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import {
  IssueTrackerError,
  type IssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ForgejoCli from "./ForgejoCli.ts";
import { isForgejoWipTitle } from "./forgejoPullRequests.ts";
import {
  ForgejoIssue,
  ForgejoIssueConfig,
  ForgejoIssueRepository,
  ForgejoIssueTemplate,
  ForgejoLinkedPull,
  ForgejoTimelineEntry,
  ISSUE_STATES,
  forgejoIssue,
  forgejoIssueComment,
  forgejoIssueEvent,
  forgejoIssueTemplate,
} from "./forgejoIssueJson.ts";
import {
  FORGEJO_REACTIONS,
  ForgejoComment,
  ForgejoLabel,
  ForgejoReaction,
  ForgejoUser,
  forgejoActor,
  forgejoReactions,
} from "./forgejoPullRequestJson.ts";

const KIND = IssueTrackerKind.make("forgejo");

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

/** Forgejo's own ceiling on a page, which a self-hosted server may lower. */
const PAGE_SIZE = 50;
/** How many pages of a listing with no cursor of its own are read before giving up on the rest. */
const MAX_PAGES = 10;
const MAX_CURSOR_LABELS_LENGTH = 2_048;

interface ScopeLabels {
  readonly names: ReadonlyArray<string>;
  readonly truncated: boolean;
}

const INVOLVEMENT_PARAM: Record<Exclude<IssueInvolvement, "all">, string> = {
  assigned: "assigned_by",
  authored: "created_by",
  mentioned: "mentioned_by",
};

const isForgejoCliError = Schema.is(ForgejoCli.ForgejoCliError);
const repoPath = (scope: string) => `repos/${scope.split("/").map(encodeURIComponent).join("/")}`;
const orgPath = (scope: string) => `orgs/${encodeURIComponent(scope.split("/").at(-2) ?? "")}`;
const issuePath = (scope: string, number: number) => `${repoPath(scope)}/issues/${number}`;
const isOrgNotFound = (error: IssueTrackerError) => error.reason === "not-found";
const isOrgForbidden = (error: IssueTrackerError) =>
  isForgejoCliError(error.cause) && error.cause.reason === "forbidden";
const dedupeLabels = <T extends { readonly name: string }>(rows: ReadonlyArray<T>) =>
  rows.filter((label, index) => rows.findIndex((other) => other.name === label.name) === index);

function parseNumber(key: string): number | null {
  return /^[1-9]\d*$/.test(key) ? Number(key) : null;
}

/**
 * A comments cursor is `<epoch ms>.<id>` of the oldest comment a page showed; the next page is the
 * comments strictly before it in the server's order (creation time, then id), deleted or not.
 */
interface CommentKey {
  readonly at: number;
  readonly id: number;
}

function parseCommentsCursor(cursor: string): CommentKey | null {
  const match = /^(0|-?[1-9]\d{0,15})\.([1-9]\d{0,15})$/.exec(cursor);
  if (match === null) return null;
  const key = { at: Number(match[1]), id: Number(match[2]) };
  return Number.isSafeInteger(key.at) && Number.isSafeInteger(key.id) ? key : null;
}

const commentKey = (comment: typeof ForgejoComment.Type): CommentKey => ({
  at: Option.match(DateTime.make(comment.created_at), {
    onNone: () => 0,
    onSome: DateTime.toEpochMillis,
  }),
  id: comment.id,
});

const isBefore = (a: CommentKey, b: CommentKey) => a.at < b.at || (a.at === b.at && a.id < b.id);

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
 * `page:rows-before-it` may include issue keys already returned on this page and `:l:<base64url>`
 * carrying the server-side `labels=` decision made on page 1. A bare page is legacy.
 */
function parseIssuesCursor(cursor: string | undefined) {
  if (cursor === undefined) {
    return {
      page: 1,
      seen: 0,
      emittedKeys: new Set<string>(),
      queryLabels: undefined as ReadonlyArray<string> | undefined,
    };
  }
  const match =
    /^([1-9]\d{0,6})(?::(\d{1,9})(?::([1-9]\d{0,14}(?:,[1-9]\d{0,14})*))?)?(?::l:([\w-]+))?$/.exec(
      cursor,
    );
  if (match === null) return null;
  const keys = match[3]?.split(",") ?? [];
  const emittedKeys = new Set(keys);
  if (keys.length >= PAGE_SIZE || emittedKeys.size !== keys.length) return null;
  const queryLabels = match[4] === undefined ? undefined : decodeQueryLabels(match[4]);
  if (match[4] !== undefined && queryLabels === null) return null;
  const page = Number(match[1]);
  const seen = match[2] === undefined ? (page - 1) * PAGE_SIZE : Number(match[2]);
  return { page, seen, emittedKeys, queryLabels: queryLabels ?? undefined };
}

function formatIssuesCursor(
  page: number | string,
  seen: number,
  emittedKeys: ReadonlyArray<string>,
  encodedQueryLabels: string | null,
): string {
  const base =
    emittedKeys.length > 0 ? `${page}:${seen}:${emittedKeys.join(",")}` : `${page}:${seen}`;
  return encodedQueryLabels === null ? base : `${base}:l:${encodedQueryLabels}`;
}

function reasonFor(error: ForgejoCli.ForgejoCliError): IssueTrackerError["reason"] {
  switch (error.reason) {
    case "missing-cli":
    case "wrong-cli":
      return "missing-tool";
    case "authentication":
      return "unauthenticated";
    case "rate-limit":
      return "rate-limited";
    case "not-found":
      return "not-found";
    default:
      return "failed";
  }
}

/**
 * What the signed-in account may do. Forgejo reports push access on the repository, and an
 * issue's author may edit and close their own; an archived repository takes everything away, and
 * a locked issue takes commenting away from anyone without push.
 */
function permissions(
  repository: typeof ForgejoIssueRepository.Type,
  issue: typeof ForgejoIssue.Type,
  viewer: string,
): IssueViewerPermissions {
  const active = !repository.archived;
  const canWrite = repository.permissions?.push ?? false;
  const canEdit = canWrite || issue.user?.login === viewer;
  return {
    setState: active && canEdit,
    comment: active && (!issue.is_locked || canWrite),
    edit: active && canEdit,
    labels: active && canWrite,
    assignees: active && canWrite,
  };
}

export const make: Effect.Effect<IssueTrackerApi, never, ForgejoCli.ForgejoCli> = Effect.gen(
  function* () {
    const cli = yield* ForgejoCli.ForgejoCli;

    const refused = (operation: string, detail: string, cause?: unknown) =>
      new IssueTrackerError({
        tracker: KIND,
        operation,
        reason: "failed",
        detail,
        ...(cause === undefined ? {} : { cause }),
      });

    const notFound = (operation: string) =>
      new IssueTrackerError({
        tracker: KIND,
        operation,
        reason: "not-found",
        detail: "Forgejo could not find the requested issue.",
      });

    type Target = { readonly cwd: string; readonly host: string; readonly scope: string };

    const request = (
      target: Target,
      operation: string,
      input: Omit<ForgejoCli.ForgejoApiInput, "cwd" | "repository" | "host">,
    ) =>
      cli.api({ cwd: target.cwd, repository: target.scope, host: target.host, ...input }).pipe(
        Effect.mapError(
          (error) =>
            new IssueTrackerError({
              tracker: KIND,
              operation,
              reason: reasonFor(error),
              detail: error.detail,
              cause: error,
            }),
        ),
      );

    const read = <A>(
      target: Target,
      operation: string,
      input: Omit<ForgejoCli.ForgejoApiInput, "cwd" | "repository" | "host">,
      schema: Schema.Codec<A, unknown, never, never>,
    ): Effect.Effect<A, IssueTrackerError> =>
      request(target, operation, input).pipe(
        Effect.flatMap((result) => {
          if (result.stdoutTruncated) {
            return Effect.fail(refused(operation, "Forgejo response exceeded the output limit."));
          }
          const decoded = decodeJsonResult(schema)(result.stdout);
          return Result.isSuccess(decoded)
            ? Effect.succeed(decoded.success)
            : Effect.fail(
                refused(operation, "Forgejo returned an invalid response.", decoded.failure),
              );
        }),
      );

    const readArray = <A>(
      target: Target,
      operation: string,
      path: string,
      schema: Schema.Codec<A, unknown, never, never>,
    ) =>
      read(target, operation, { path }, Schema.NullOr(Schema.Array(schema))).pipe(
        Effect.map((rows) => rows ?? []),
      );

    /** One page of a listing, and whether another page follows. */
    const readPage = <A>(
      target: Target,
      operation: string,
      path: string,
      page: number,
      schema: Schema.Codec<A, unknown, never, never>,
      {
        seen = (page - 1) * PAGE_SIZE,
        assumeMoreWithoutLink = false,
      }: {
        /** Rows on the pages before this one; a server capping `limit` below `PAGE_SIZE` has fewer. */
        readonly seen?: number;
        readonly assumeMoreWithoutLink?: boolean;
      } = {},
    ): Effect.Effect<
      { readonly rows: ReadonlyArray<A>; readonly nextCursor: string | null },
      IssueTrackerError
    > =>
      request(target, operation, {
        path: `${path}${path.includes("?") ? "&" : "?"}limit=${PAGE_SIZE}&page=${page}`,
      }).pipe(
        Effect.flatMap((result) => {
          const decoded = decodeJsonResult(Schema.NullOr(Schema.Array(schema)))(result.stdout);
          if (Result.isFailure(decoded)) {
            return Effect.fail(
              refused(operation, "Forgejo returned an invalid response.", decoded.failure),
            );
          }
          const rows = decoded.success ?? [];
          const links = /^link:\s*(.*)$/im.exec(result.stderr)?.[1];
          const total = /^x-total-count:\s*(\d+)\s*$/im.exec(result.stderr)?.[1];
          const more =
            rows.length > 0 &&
            (links !== undefined
              ? /rel="?next"?/i.test(links)
              : assumeMoreWithoutLink ||
                (total !== undefined
                  ? seen + rows.length < Number(total)
                  : rows.length >= PAGE_SIZE));
          return Effect.succeed({ rows, nextCursor: more ? String(page + 1) : null });
        }),
      );
    // A personal owner answers 404 (no org labels); a token without the organization scope answers
    // 403, so org labels cannot be read and the scope's label list stays incomplete.
    const orgLabelsPage = (target: Target, operation: string, page: number, seen: number) =>
      readPage(target, operation, `${orgPath(target.scope)}/labels`, page, ForgejoLabel, {
        seen,
      }).pipe(
        Effect.map((result) => ({ ...result, incomplete: false })),
        Effect.catchIf(isOrgNotFound, () =>
          Effect.succeed({ rows: [], nextCursor: null, incomplete: false }),
        ),
        Effect.catchIf(isOrgForbidden, () =>
          Effect.succeed({ rows: [], nextCursor: null, incomplete: true }),
        ),
      );

    const write = (
      target: Target,
      operation: string,
      input: Omit<ForgejoCli.ForgejoApiInput, "cwd" | "repository" | "host">,
    ) => request(target, operation, input).pipe(Effect.asVoid);

    const getViewer = (target: Target, operation: string) =>
      read(target, operation, { path: "user" }, ForgejoUser).pipe(Effect.map((user) => user.login));

    const getRepository = (target: Target, operation: string) =>
      read(target, operation, { path: repoPath(target.scope) }, ForgejoIssueRepository);

    /** The issue as the API addresses it, or a not-found for a key that names no number. */
    const issueTarget = (
      operation: string,
      input: Target & { readonly key: string },
    ): Effect.Effect<{ readonly number: number; readonly path: string }, IssueTrackerError> => {
      const number = parseNumber(input.key);
      return number === null
        ? Effect.fail(notFound(operation))
        : Effect.succeed({ number, path: issuePath(input.scope, number) });
    };

    const getIssue = (target: Target, operation: string, path: string) =>
      read(target, operation, { path }, ForgejoIssue).pipe(
        // The issues API answers for a pull request's number too; that is not an issue here.
        Effect.filterOrFail(
          (issue) => !issue.pull_request,
          () => notFound(operation),
        ),
      );

    /** Every page of a listing the caller gets no cursor for, up to `MAX_PAGES`. */
    const readEveryPage = Effect.fn("ForgejoIssueTracker.readEveryPage")(function* <A>(
      target: Target,
      operation: string,
      path: string,
      schema: Schema.Codec<A, unknown, never, never>,
    ) {
      const rows: A[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        // Forgejo /timeline omits Link and sets X-Total-Count to the page length, not the full list.
        const next = yield* readPage(target, operation, path, page, schema, {
          assumeMoreWithoutLink: true,
        });
        rows.push(...next.rows);
        if (next.nextCursor === null) break;
      }
      return rows;
    });

    /**
     * Names resolve to repository labels first, then org labels; an unknown name refuses the write.
     */
    const labelIds = Effect.fn("ForgejoIssueTracker.labelIds")(function* (
      target: Target,
      operation: string,
      names: ReadonlyArray<string>,
    ) {
      const ids = new Map<string, number>();
      let seen = 0;
      for (let page = 1; ids.size < new Set(names).size && page <= MAX_PAGES; page++) {
        const next = yield* readPage(
          target,
          operation,
          `${repoPath(target.scope)}/labels`,
          page,
          ForgejoLabel,
          { seen },
        );
        seen += next.rows.length;
        for (const label of next.rows) {
          if (names.includes(label.name)) ids.set(label.name, label.id);
        }
        if (next.nextCursor === null) break;
      }
      seen = 0;
      for (let page = 1; ids.size < new Set(names).size && page <= MAX_PAGES; page++) {
        const next = yield* orgLabelsPage(target, operation, page, seen);
        seen += next.rows.length;
        for (const label of next.rows)
          if (names.includes(label.name) && !ids.has(label.name)) ids.set(label.name, label.id);
        if (next.nextCursor === null) break;
      }
      if (names.some((name) => !ids.has(name))) {
        return yield* refused(operation, "Forgejo found no label by one of the names given.");
      }
      return [...ids.values()];
    });

    const readScopeLabels = Effect.fn("ForgejoIssueTracker.readScopeLabels")(function* (
      target: Target,
      operation: string,
    ): Effect.fn.Return<ScopeLabels, IssueTrackerError> {
      const repoRows: Array<typeof ForgejoLabel.Type> = [];
      let repoTruncated = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const next = yield* readPage(
          target,
          operation,
          `${repoPath(target.scope)}/labels`,
          page,
          ForgejoLabel,
          { seen: repoRows.length },
        );
        repoRows.push(...next.rows);
        if (next.nextCursor === null) break;
        if (page === MAX_PAGES) repoTruncated = true;
      }
      const orgRows: Array<typeof ForgejoLabel.Type> = [];
      let orgTruncated = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const next = yield* orgLabelsPage(target, operation, page, orgRows.length);
        orgRows.push(...next.rows);
        if (next.incomplete) orgTruncated = true;
        if (next.nextCursor === null) break;
        if (page === MAX_PAGES) orgTruncated = true;
      }
      return {
        names: dedupeLabels([...repoRows, ...orgRows]).map((label) => label.name),
        truncated: repoTruncated || orgTruncated,
      };
    });

    const labelCacheKey = (target: Target) =>
      JSON.stringify([target.cwd, target.host, target.scope]);
    // Share one in-flight label read per scope without retaining stale inventories across calls.
    const labelReads = yield* Cache.makeWith(
      (key: string) => {
        const [cwd, host, scope] = JSON.parse(key) as [string, string, string];
        return readScopeLabels({ cwd, host, scope }, "listIssues");
      },
      { capacity: 256, timeToLive: () => Duration.zero },
    );

    /**
     * Forgejo's `labels` query parameter matches names case-sensitively on SQLite/PostgreSQL and
     * ANDs them. Narrow server-side only when a live, complete scope label inventory proves a
     * single spelling; incomplete inventories and multi-spelling labels fall back to the
     * case-insensitive row filter so no case variant is dropped.
     */
    const resolveFilterLabels = Effect.fn("ForgejoIssueTracker.resolveFilterLabels")(function* (
      target: Target,
      labels: ReadonlyArray<string>,
    ): Effect.fn.Return<{
      readonly queryLabels: ReadonlyArray<string>;
      readonly impossible: boolean;
    }> {
      const scope = yield* Cache.get(labelReads, labelCacheKey(target)).pipe(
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

    /** `/comments` takes no page and answers with every comment, oldest first, so pages are cut here. */
    const commentsPage = (
      target: Target,
      operation: string,
      path: string,
      before: CommentKey | undefined,
      viewer: string,
    ) =>
      readArray(target, operation, `${path}/comments`, ForgejoComment).pipe(
        Effect.flatMap((rows) => {
          const boundary =
            before === undefined ? -1 : rows.findIndex((row) => row.id === before.id);
          // The server's order is stored seconds, then id. `created_at` carries a minute-precision
          // offset that can misorder historical rows, so it is compared only once the boundary
          // comment has been deleted.
          const earlier =
            before === undefined
              ? rows
              : boundary >= 0
                ? rows.slice(0, boundary)
                : rows.filter((row) => isBefore(commentKey(row), before));
          const selected = earlier.slice(-PAGE_SIZE);
          const oldest = selected[0];
          const nextCursor =
            oldest !== undefined && earlier.length > selected.length
              ? `${commentKey(oldest).at}.${oldest.id}`
              : null;
          return Effect.forEach(
            selected,
            (comment) =>
              readArray(
                target,
                operation,
                `${repoPath(target.scope)}/issues/comments/${comment.id}/reactions`,
                ForgejoReaction,
              ).pipe(
                Effect.map((reactions) => ({
                  ...forgejoIssueComment(comment),
                  reactions: forgejoReactions(reactions, viewer),
                })),
              ),
            { concurrency: 4 },
          ).pipe(Effect.map((comments) => ({ comments, nextCursor })));
        }),
      );

    /**
     * Pull requests the timeline shows citing this issue. Forgejo computes diff statistics on every
     * read of a pull request, so one is read only when its row leaves out a field shown here.
     */
    const linkedPullRequests = (
      target: Target,
      timeline: ReadonlyArray<typeof ForgejoTimelineEntry.Type>,
    ): Effect.Effect<ReadonlyArray<IssueLinkedPullRequest>, IssueTrackerError> => {
      const cited = new Map<
        string,
        {
          readonly repository: string;
          readonly number: number;
          readonly pull: typeof ForgejoLinkedPull.Type | null;
        }
      >();
      for (const entry of timeline) {
        const ref = entry.ref_issue;
        if (entry.type !== "pull_ref" || !ref?.pull_request) continue;
        const named = ref.repository?.full_name;
        // The scope may carry the server's mount path in front of the same repository.
        const repository =
          named === undefined || target.scope.endsWith(`/${named}`) ? target.scope : named;
        const { number, title, state, html_url } = ref;
        const { merged, draft } = ref.pull_request;
        cited.set(`${repository}#${number}`, {
          repository,
          number,
          pull:
            title != null && state != null && draft != null
              ? { number, title, state, html_url, merged, draft }
              : null,
        });
      }
      return Effect.forEach(
        cited.values(),
        ({ repository, number, pull }) =>
          (pull
            ? Effect.succeed(pull)
            : // A reference may come from another repository, which is where that pull request is read.
              read(
                target,
                "getIssue",
                { path: `${repoPath(repository)}/pulls/${number}` },
                ForgejoLinkedPull,
              )
          ).pipe(
            Effect.map((pull) => [
              {
                repository,
                number: pull.number,
                title: pull.title,
                url: pull.html_url,
                state: pull.merged
                  ? ("merged" as const)
                  : pull.state === "closed"
                    ? ("closed" as const)
                    : ("open" as const),
                isDraft: pull.draft ?? isForgejoWipTitle(pull.title),
                // Forgejo's timeline cites the pull request without saying whether it closes the issue.
                closesIssue: false,
              },
            ]),
            Effect.catchIf(
              (error) => error.reason === "not-found",
              () => Effect.succeed([]),
            ),
          ),
        { concurrency: 2 },
      ).pipe(Effect.map((links) => links.flat()));
    };

    return {
      kind: KIND,
      capabilities: CAPABILITIES,

      getViewer: (input) => getViewer({ ...input, scope: "" }, "getViewer"),

      listIssues: Effect.fn("ForgejoIssueTracker.listIssues")(function* (input) {
        const cursor = parseIssuesCursor(input.cursor);
        if (cursor === null) {
          return yield* refused("listIssues", "The cursor was not one Forgejo handed out.");
        }
        const params = new URLSearchParams({
          type: "issues",
          state: input.state,
          sort: input.sort === "created" ? "latest" : "recentupdate",
        });
        const labels = input.labels ?? [];
        const wantedLabels = labels.map((label) => label.toLowerCase());
        let queryLabels: ReadonlyArray<string> = [];
        let encodedQueryLabels: string | null = null;
        if (labels.length === 0) {
          if (cursor.queryLabels !== undefined) {
            return yield* refused("listIssues", "The cursor was not one Forgejo handed out.");
          }
        } else if (cursor.queryLabels !== undefined) {
          const uniqueFolded = new Set(cursor.queryLabels.map((label) => label.toLowerCase()));
          if (
            uniqueFolded.size !== cursor.queryLabels.length ||
            cursor.queryLabels.some((label) => !wantedLabels.includes(label.toLowerCase()))
          ) {
            return yield* refused("listIssues", "The cursor was not one Forgejo handed out.");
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
        if (queryLabels.length > 0) {
          params.set("labels", queryLabels.join(","));
        }
        const text = input.query?.trim() ?? "";
        if (text.length > 0) params.set("q", text);
        if (input.involvement !== "all") {
          params.set(INVOLVEMENT_PARAM[input.involvement], input.viewer);
        }
        if (input.assignee !== undefined) params.set("assigned_by", input.assignee);
        // `assigned_by` names one person, so "assigned to me" is kept here beside a named assignee.
        const alsoAssignedTo =
          input.involvement === "assigned" && input.assignee !== undefined
            ? input.viewer.toLowerCase()
            : null;
        const { rows, nextCursor } = yield* readPage(
          input,
          "listIssues",
          `${repoPath(input.scope)}/issues?${params}`,
          cursor.page,
          ForgejoIssue,
          { seen: cursor.seen },
        ).pipe(
          // A repository whose issues live elsewhere answers 404 for its issue listing.
          Effect.catchIf(
            (error) => error.reason === "not-found",
            (error) =>
              getRepository(input, "listIssues").pipe(
                Effect.mapError(() => error),
                Effect.filterOrFail(
                  (repository) => repository.has_issues === false || !!repository.external_tracker,
                  () => error,
                ),
                Effect.as({ rows: [], nextCursor: null }),
              ),
          ),
        );
        const matches = rows
          .flatMap((issue) => (issue.pull_request ? [] : [forgejoIssue(issue)]))
          // Incomplete inventories or multi-spelling labels omit `labels=`, so every wanted label is checked here.
          .filter(
            (issue) =>
              !cursor.emittedKeys.has(issue.key) &&
              wantedLabels.every((label) =>
                issue.labels.some((carried) => carried.name.toLowerCase() === label),
              ) &&
              (alsoAssignedTo === null ||
                issue.assignees.some((actor) => actor.login.toLowerCase() === alsoAssignedTo)),
          );
        const items = matches.slice(0, Math.min(Math.max(input.limit, 1), PAGE_SIZE));
        if (items.length < matches.length) {
          const emittedKeys = new Set(items.map((issue) => issue.key));
          for (const row of rows) {
            const key = String(row.number);
            if (cursor.emittedKeys.has(key)) emittedKeys.add(key);
          }
          return {
            items,
            nextCursor: formatIssuesCursor(
              cursor.page,
              cursor.seen,
              [...emittedKeys],
              encodedQueryLabels,
            ),
          };
        }
        return {
          items,
          nextCursor:
            nextCursor === null
              ? null
              : formatIssuesCursor(nextCursor, cursor.seen + rows.length, [], encodedQueryLabels),
        };
      }),

      getIssue: (input) =>
        issueTarget("getIssue", input).pipe(
          Effect.flatMap(({ path }) =>
            Effect.all(
              [
                getIssue(input, "getIssue", path),
                getRepository(input, "getIssue"),
                getViewer(input, "getIssue"),
                // Forgejo sends null for an event it cannot render, such as a reference to a deleted issue.
                readEveryPage(
                  input,
                  "getIssue",
                  `${path}/timeline`,
                  Schema.NullOr(ForgejoTimelineEntry),
                ).pipe(Effect.map((rows) => rows.filter((row) => row !== null))),
                readArray(input, "getIssue", `${path}/reactions`, ForgejoReaction),
              ],
              { concurrency: 3 },
            ),
          ),
          Effect.flatMap(([issue, repository, viewer, timeline, reactions]) =>
            Effect.all(
              [
                commentsPage(
                  input,
                  "getIssue",
                  issuePath(input.scope, issue.number),
                  undefined,
                  viewer,
                ),
                linkedPullRequests(input, timeline),
              ],
              { concurrency: 2 },
            ).pipe(
              Effect.map(([conversation, links]) => ({
                ...forgejoIssue(issue),
                body: issue.body ?? "",
                viewer,
                viewerPermissions: permissions(repository, issue, viewer),
                states: ISSUE_STATES,
                reactions: forgejoReactions(reactions, viewer),
                comments: conversation.comments,
                commentsCursor: conversation.nextCursor,
                events: timeline.flatMap((entry) => forgejoIssueEvent(entry) ?? []),
                linkedPullRequests: links,
              })),
            ),
          ),
        ),

      getComments: (input) => {
        const before = parseCommentsCursor(input.cursor);
        return before === null
          ? Effect.fail(refused("getComments", "The cursor was not one Forgejo handed out."))
          : Effect.all([issueTarget("getComments", input), getViewer(input, "getComments")]).pipe(
              Effect.flatMap(([{ path }, viewer]) =>
                commentsPage(input, "getComments", path, before, viewer),
              ),
            );
      },

      create: (input) =>
        labelIds(input, "create", input.labels).pipe(
          Effect.flatMap((labels) =>
            read(
              input,
              "create",
              {
                path: `${repoPath(input.scope)}/issues`,
                method: "POST",
                body: {
                  title: input.title,
                  body: input.body,
                  labels,
                  assignees: input.assignees,
                },
              },
              ForgejoIssue,
            ),
          ),
          Effect.map((issue) => ({
            key: String(issue.number),
            displayKey: `#${issue.number}`,
            url: issue.html_url,
          })),
        ),

      comment: (input) =>
        issueTarget("comment", input).pipe(
          Effect.flatMap(({ path }) =>
            write(input, "comment", {
              path: `${path}/comments`,
              method: "POST",
              body: { body: input.body },
            }),
          ),
        ),

      update: (input) =>
        Effect.all([
          issueTarget("update", input),
          // Resolved before anything is written, so an unknown label changes nothing.
          input.labels === undefined ? Effect.void : labelIds(input, "update", input.labels),
        ]).pipe(
          Effect.flatMap(([{ path }, labels]) =>
            Effect.all([
              input.title === undefined && input.body === undefined && input.assignees === undefined
                ? Effect.void
                : write(input, "update", {
                    path,
                    method: "PATCH",
                    body: {
                      ...(input.title === undefined ? {} : { title: input.title }),
                      ...(input.body === undefined ? {} : { body: input.body }),
                      ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
                    },
                  }),
              labels === undefined
                ? Effect.void
                : write(input, "update", {
                    path: `${path}/labels`,
                    method: "PUT",
                    body: { labels },
                  }),
            ]),
          ),
          Effect.asVoid,
        ),

      setState: (input) => {
        const wanted = ISSUE_STATES.find((state) => state.name === input.state);
        if (wanted === undefined) {
          return Effect.fail(refused("setState", `A Forgejo issue has no "${input.state}" state.`));
        }
        return issueTarget("setState", input).pipe(
          Effect.flatMap(({ path }) =>
            write(input, "setState", { path, method: "PATCH", body: { state: wanted.category } }),
          ),
        );
      },

      setReaction: (input) =>
        issueTarget("setReaction", input).pipe(
          Effect.flatMap(({ path }) => {
            if (input.subjectId !== undefined && !/^[1-9]\d*$/.test(input.subjectId)) {
              return Effect.fail(
                refused("setReaction", "The comment id names no Forgejo comment."),
              );
            }
            return write(input, "setReaction", {
              path:
                input.subjectId === undefined
                  ? `${path}/reactions`
                  : `${repoPath(input.scope)}/issues/comments/${input.subjectId}/reactions`,
              method: input.reacted ? "POST" : "DELETE",
              body: { content: FORGEJO_REACTIONS[input.content] },
            });
          }),
        ),

      listTemplates: (input) =>
        Effect.all(
          [
            readArray(
              input,
              "listTemplates",
              `${repoPath(input.scope)}/issue_templates`,
              ForgejoIssueTemplate,
            ),
            // A repository with no config leaves the blank issue where Forgejo puts it.
            read(
              input,
              "listTemplates",
              { path: `${repoPath(input.scope)}/issue_config` },
              ForgejoIssueConfig,
            ).pipe(
              Effect.map((config) => config.blank_issues_enabled !== false),
              Effect.catchIf(
                (error) => error.reason === "not-found" || error.reason === "failed",
                () => Effect.succeed(true),
              ),
            ),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([templates, blankIssuesEnabled]) => ({
            templates: templates.flatMap((template) => forgejoIssueTemplate(template) ?? []),
            blankIssuesEnabled,
          })),
        ),

      listCandidates: (input) =>
        Effect.all(
          [
            readPage(input, "listCandidates", `${repoPath(input.scope)}/labels`, 1, ForgejoLabel),
            orgLabelsPage(input, "listCandidates", 1, 0),
            readArray(input, "listCandidates", `${repoPath(input.scope)}/assignees`, ForgejoUser),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([repo, org, assignees]) => ({
            labels: dedupeLabels([...repo.rows, ...org.rows]).map((label) => ({
              name: label.name,
              color: label.color ?? null,
              description: label.description ?? null,
            })),
            assignees: assignees.flatMap((user) => {
              const actor = forgejoActor(user);
              return actor === null ? [] : [{ ...actor, id: actor.login }];
            }),
            truncated: repo.nextCursor !== null || org.nextCursor !== null,
          })),
        ),
    };
  },
);
