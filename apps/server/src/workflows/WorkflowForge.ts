// Issues and pull requests for workflows: the same trackers and hosts the app's own Issues and
// Pull requests pages read, through the project's credentials. A step names a project the way
// an agent step does, by id or by folder.
import { PositiveInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  IssueDetail,
  IssueListEntry,
  IssueRef,
  type IssueCreateResult,
  type IssueListState,
} from "@t3tools/contracts/issue";
import {
  type PullRequestAction,
  type PullRequestDetail,
  type PullRequestListCursors,
  type PullRequestListState,
  type PullRequestMergeMethod,
  type PullRequestRef,
  PullRequestListEntry,
} from "@t3tools/contracts/pullRequest";
import { WorkflowReferenceKind } from "@t3tools/contracts/workflow";
import { matchesPullRequestQuery } from "@t3tools/shared/pullRequestComposerTrigger";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as IssueService from "../issue/IssueService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import { issueReference, noteReference, pullRequestReference } from "./runReferences.ts";
import { isProjectPath } from "./WorkflowAgents.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

export class WorkflowForgeError extends Schema.TaggedError<WorkflowForgeError>()(
  "WorkflowForgeError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

/** What an issue trigger gives its run, and what `issues.list` returns rows of. */
export const Issue = IssueListEntry;
export type Issue = typeof Issue.Type;
/** What a pull request trigger gives its run, and what `pullRequests.list` returns rows of. */
export const PullRequest = PullRequestListEntry;
export type PullRequest = typeof PullRequest.Type;
export { IssueDetail };

/** An issue by its web address, or as a trigger or a listing gave it. */
export type IssueAddress =
  | { readonly project: string; readonly url: string }
  | Pick<Issue, "projectId" | "tracker" | "host" | "scope" | "key">;
/** A pull request by its web address, or as a trigger or a listing gave it. */
export type PullRequestAddress =
  | { readonly project: string; readonly url: string }
  | Pick<PullRequest, "projectId" | "host" | "repository" | "number">;

/** Where a pull request stands, as a wait on it gives it. */
export const PullRequestStanding = Schema.Struct({
  state: Schema.Literals(["open", "closed", "merged"]),
  /** `none` when the host lists no checks for it. */
  checks: Schema.Literals(["passing", "failing", "pending", "none"]),
  mergeability: Schema.Literals(["mergeable", "conflicting", "unknown"]),
  url: Schema.String,
});
export type PullRequestStanding = typeof PullRequestStanding.Type;
export type PullRequestUntil = "checks" | "merged" | "closed";
/** What a wait on a pull request keeps for the engine to look at. */
export interface PullRequestWatch {
  readonly kind: "pullRequest";
  readonly until: PullRequestUntil;
  readonly pullRequest:
    | { readonly project: string; readonly url: string }
    | {
        readonly projectId: string;
        readonly host: string;
        readonly repository: string;
        readonly number: number;
      };
}

// Checks take a moment to be listed after a push, so "none" only counts once it has stayed none.
const NO_CHECKS_AFTER_MS = 2 * 60_000;

/** Required checks decide when the host marks any as required; otherwise all of them do. */
export const standingOf = (
  detail: Pick<PullRequestDetail, "state" | "checks" | "mergeability" | "url">,
): PullRequestStanding => {
  const listed = detail.checks.filter((check) => check.placeholder !== true);
  const counted = listed.some((check) => check.required === true)
    ? listed.filter((check) => check.required === true)
    : listed;
  const failing = counted.some(
    (check) =>
      check.status === "failure" ||
      check.status === "cancelled" ||
      // Nothing moves it but a person, so a run waiting for it would wait for good.
      check.status === "action-required",
  );
  const pending = counted.some((check) => check.status === "pending");
  return {
    state: detail.state,
    // Pending first: the wait is for none of them still running, even once one has failed.
    checks: counted.length === 0 ? "none" : pending ? "pending" : failing ? "failing" : "passing",
    mergeability: detail.mergeability,
    url: detail.url,
  };
};

/** Whether a wait `until` this is over, the host having listed no checks for `withoutChecksMs`. */
export const isSettled = (
  until: PullRequestUntil,
  standing: PullRequestStanding,
  withoutChecksMs: number,
): boolean => {
  if (standing.state !== "open") return true;
  if (until !== "checks") return false;
  if (standing.checks === "none") return withoutChecksMs >= NO_CHECKS_AFTER_MS;
  return standing.checks !== "pending";
};

export interface IssueQuery {
  readonly project: string;
  /** Defaults to open. */
  readonly state?: IssueListState | undefined;
  /** Label names an issue must carry, every one of them. */
  readonly labels?: ReadonlyArray<string> | undefined;
  /** Free text the tracker matches itself. */
  readonly query?: string | undefined;
  readonly assignee?: string | undefined;
  readonly sort?: "updated" | "created" | undefined;
  readonly limit?: number | undefined;
}
export interface PullRequestQuery {
  readonly project: string;
  /** Defaults to open. */
  readonly state?: PullRequestListState | undefined;
  readonly query?: string | undefined;
  readonly limit?: number | undefined;
}

/** One slice of an issue listing, and whether any tracker scope could not be read. */
export interface IssuePage {
  readonly entries: ReadonlyArray<Issue>;
  readonly incomplete: boolean;
}

/** One slice of a listing, and where the next one starts; no `cursors` when there is none. */
export interface PullRequestPage {
  readonly entries: ReadonlyArray<PullRequest>;
  /** Hosts that cannot search: their rows are here whether or not they match the query. */
  readonly localSearchHosts: ReadonlySet<string>;
  readonly cursors: PullRequestListCursors | undefined;
  readonly incomplete: boolean;
}

/** A host that searched can match text outside the row, so only the other hosts' rows are checked. */
export const answersPullRequestQuery =
  (localSearchHosts: ReadonlySet<string>, query = "") =>
  (entry: PullRequest) =>
    !localSearchHosts.has(entry.host) || matchesPullRequestQuery(entry, query);

type PullRequestSeen = Parameters<typeof pullRequestReference>[1];
/** A pull request as a run's reference, under the key every way of naming it shares. */
export const pullRequestReferenceOf = (
  ref: Pick<PullRequestRef, "projectId" | "host" | "repository" | "number">,
  seen?: PullRequestSeen,
) =>
  pullRequestReference(
    {
      projectId: ref.projectId,
      ...normalizeThreadPullRequestKey({
        host: ref.host ?? "",
        repository: ref.repository,
        number: ref.number,
        ...(seen?.url === undefined ? {} : { url: seen.url }),
      }),
    },
    seen,
  );

/** The pull requests linked to a thread from `sinceMillis` on, as references of its step. */
export const linkedPullRequestReferences = (
  thread: Parameters<typeof threadPullRequestsOf>[0] & { readonly projectId: ProjectId },
  sinceMillis: number | undefined,
) =>
  threadPullRequestsOf(thread)
    .filter(
      (link) =>
        link.source !== "stack-dismissed" &&
        (sinceMillis === undefined || Date.parse(link.linkedAt) >= sinceMillis),
    )
    .map((link) =>
      pullRequestReferenceOf(
        {
          projectId: thread.projectId,
          host: link.host,
          repository: link.repository,
          number: link.number,
        },
        link.snapshot === null
          ? { url: link.url }
          : { url: link.url, title: link.snapshot.title, state: link.snapshot.state },
      ),
    );

/**
 * What `subject` and `runs({ subject })` take: an issue or a pull request as a trigger or a
 * listing gave it, `{ threadId }`, or a web address.
 */
export type SubjectInput =
  | string
  | (Pick<Issue, "projectId" | "tracker" | "host" | "scope" | "key"> & {
      readonly title?: string;
      readonly url?: string;
    })
  | (Pick<PullRequest, "projectId" | "host" | "repository" | "number"> & {
      readonly title?: string;
      readonly url?: string;
    })
  | { readonly threadId: string };

const SUBJECT_EXAMPLE =
  "an issue or pull request a trigger or listing gave, { threadId }, or a web address";

const decodeSubjectIssue = Schema.decodeUnknownOption(
  Schema.Struct({ ...IssueRef.fields, host: TrimmedNonEmptyString }),
);
const decodeSubjectPullRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    projectId: ProjectId,
    host: TrimmedNonEmptyString,
    repository: TrimmedNonEmptyString,
    number: PositiveInt,
  }),
);

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * A subject as the reference it is kept and found by. Throws for anything else: a workflow file
 * is not type-checked, and a subject that names nothing would be a run no one can find.
 */
export const subjectReference = (what: string, subject: SubjectInput) => {
  if (typeof subject === "string") {
    if (!URL.canParse(subject) || !/^https?:$/.test(new URL(subject).protocol)) {
      throw new Error(`${what} takes ${SUBJECT_EXAMPLE}; "${subject}" is not a web address.`);
    }
    return {
      kind: WorkflowReferenceKind.url,
      key: subject,
      address: { url: subject },
      title: "",
      url: subject,
    } satisfies ReferenceInput;
  }
  if (typeof subject !== "object" || subject === null || Array.isArray(subject)) {
    throw new Error(`${what} takes ${SUBJECT_EXAMPLE}.`);
  }
  const seen = {
    ...("title" in subject && nonEmpty(subject.title) ? { title: subject.title } : {}),
    ...("url" in subject && nonEmpty(subject.url) ? { url: subject.url } : {}),
  };
  // Decoded, not trusted: an item's own view finds its runs by project and host, so a subject
  // kept without either would be a run that view never lists.
  if ("repository" in subject && "number" in subject) {
    const pullRequest = Option.getOrUndefined(decodeSubjectPullRequest(subject));
    if (pullRequest === undefined) {
      throw new Error(
        `${what} takes ${SUBJECT_EXAMPLE}; a pull request needs its projectId, host, repository and number.`,
      );
    }
    return pullRequestReferenceOf(pullRequest, seen);
  }
  if ("tracker" in subject && "key" in subject) {
    const issue = Option.getOrUndefined(decodeSubjectIssue(subject));
    if (issue === undefined) {
      throw new Error(
        `${what} takes ${SUBJECT_EXAMPLE}; an issue needs its projectId, tracker, host, scope and key.`,
      );
    }
    return { ...issueReference(issue), ...seen } satisfies ReferenceInput;
  }
  if ("threadId" in subject && nonEmpty(subject.threadId)) {
    return {
      kind: WorkflowReferenceKind.thread,
      key: subject.threadId,
      address: { threadId: subject.threadId },
      title: "",
    } satisfies ReferenceInput;
  }
  throw new Error(`${what} takes ${SUBJECT_EXAMPLE}.`);
};

export class WorkflowForge extends Context.Service<
  WorkflowForge,
  {
    readonly issues: {
      readonly list: (query: IssueQuery) => Effect.Effect<ReadonlyArray<Issue>, WorkflowForgeError>;
      readonly listPage: (query: IssueQuery) => Effect.Effect<IssuePage, WorkflowForgeError>;
      readonly read: (issue: IssueAddress) => Effect.Effect<IssueDetail, WorkflowForgeError>;
      readonly comment: (
        issue: IssueAddress,
        body: string,
      ) => Effect.Effect<void, WorkflowForgeError>;
      readonly setState: (
        issue: IssueAddress,
        state: string,
      ) => Effect.Effect<void, WorkflowForgeError>;
      readonly create: (input: {
        readonly project: string;
        readonly title: string;
        readonly body?: string | undefined;
        readonly labels?: ReadonlyArray<string> | undefined;
        readonly assignees?: ReadonlyArray<string> | undefined;
      }) => Effect.Effect<IssueCreateResult, WorkflowForgeError>;
    };
    readonly pullRequests: {
      readonly list: (
        query: PullRequestQuery,
      ) => Effect.Effect<ReadonlyArray<PullRequest>, WorkflowForgeError>;
      readonly listPage: (
        query: PullRequestQuery & { readonly cursors?: PullRequestListCursors | undefined },
      ) => Effect.Effect<PullRequestPage, WorkflowForgeError>;
      readonly read: (
        pullRequest: PullRequestAddress,
      ) => Effect.Effect<PullRequestDetail, WorkflowForgeError>;
      readonly comment: (
        pullRequest: PullRequestAddress,
        body: string,
      ) => Effect.Effect<void, WorkflowForgeError>;
      readonly act: (
        pullRequest: PullRequestAddress,
        action: PullRequestAction,
        options?: {
          readonly mergeMethod?: PullRequestMergeMethod | undefined;
          readonly expectedHeadSha?: string | undefined;
        },
      ) => Effect.Effect<void, WorkflowForgeError>;
    };
  }
>()("t3/workflows/WorkflowForge") {}

const missing = (what: string) => () =>
  Effect.fail(
    new WorkflowForgeError({
      reason: `${what} are not available to workflows on this server.`,
    }),
  );
/** For an engine with no trackers behind it: every call says so. */
export const unavailable = WorkflowForge.of({
  issues: {
    list: missing("Issues"),
    listPage: missing("Issues"),
    read: missing("Issues"),
    comment: missing("Issues"),
    setState: missing("Issues"),
    create: missing("Issues"),
  },
  pullRequests: {
    list: missing("Pull requests"),
    listPage: missing("Pull requests"),
    read: missing("Pull requests"),
    comment: missing("Pull requests"),
    act: missing("Pull requests"),
  },
});

/** Runs a call with the server's plain numbers, whatever the engine fiber it is made from reads. */
export const plain =
  <Args extends ReadonlyArray<unknown>, A, E>(call: (...args: Args) => Effect.Effect<A, E>) =>
  (...args: Args) =>
    call(...args).pipe(Effect.provideService(SqlClient.SafeIntegers, false));

/** The forge for the engine and the bodies it runs: the engine reads its own tables as BigInts. */
export const plainForge = (trackers: WorkflowForge["Service"]) =>
  WorkflowForge.of({
    issues: {
      list: plain(trackers.issues.list),
      listPage: plain(trackers.issues.listPage),
      read: plain(trackers.issues.read),
      comment: plain(trackers.issues.comment),
      setState: plain(trackers.issues.setState),
      create: plain(trackers.issues.create),
    },
    pullRequests: {
      list: plain(trackers.pullRequests.list),
      listPage: plain(trackers.pullRequests.listPage),
      read: plain(trackers.pullRequests.read),
      comment: plain(trackers.pullRequests.comment),
      act: plain(trackers.pullRequests.act),
    },
  });

export const layer = Layer.effect(
  WorkflowForge,
  Effect.gen(function* () {
    const issues = yield* IssueService.IssueService;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const projects = yield* ProjectService.ProjectService;

    const projectIdOf = Effect.fn("WorkflowForge.projectIdOf")(function* (project: string) {
      if (!isProjectPath(project)) return ProjectId.make(project);
      const found = yield* projects
        .getByWorkspaceRoot(project)
        .pipe(
          Effect.mapError(
            (cause) => new WorkflowForgeError({ reason: "Could not read the project", cause }),
          ),
        );
      if (Option.isNone(found)) {
        return yield* new WorkflowForgeError({ reason: `No project is registered at ${project}.` });
      }
      return found.value.id;
    });

    const issueRef = Effect.fn("WorkflowForge.issueRef")(function* (issue: IssueAddress) {
      if (!("project" in issue)) {
        return {
          projectId: issue.projectId,
          tracker: issue.tracker,
          host: issue.host,
          scope: issue.scope,
          key: issue.key,
        } satisfies IssueRef;
      }
      const resolved = yield* issues
        .resolveUrl(issue.url, yield* projectIdOf(issue.project))
        .pipe(
          Effect.mapError(
            (cause) =>
              new WorkflowForgeError({ reason: `Could not find the issue at ${issue.url}`, cause }),
          ),
        );
      return {
        projectId: resolved.projectId,
        tracker: resolved.tracker,
        host: resolved.host,
        scope: resolved.scope,
        key: resolved.key,
      } satisfies IssueRef;
    });

    const pullRequestRef = Effect.fn("WorkflowForge.pullRequestRef")(function* (
      pullRequest: PullRequestAddress,
    ) {
      if (!("project" in pullRequest)) {
        return {
          projectId: pullRequest.projectId,
          host: pullRequest.host,
          repository: pullRequest.repository,
          number: pullRequest.number,
        } satisfies PullRequestRef;
      }
      const parsed = sourceControlDefinitions.parseChangeRequestUrl(pullRequest.url)?.link;
      if (parsed === undefined) {
        return yield* new WorkflowForgeError({
          reason: `${pullRequest.url} is not a pull request address.`,
        });
      }
      const key = normalizeThreadPullRequestKey(parsed);
      return {
        projectId: yield* projectIdOf(pullRequest.project),
        host: key.host,
        repository: key.repository,
        number: key.number,
      } satisfies PullRequestRef;
    });

    // An address that is a whole listing row already says what the item is called.
    const seenOf = (address: object) => ({
      ...("title" in address && typeof address.title === "string" ? { title: address.title } : {}),
      ...("url" in address && typeof address.url === "string" ? { url: address.url } : {}),
    });
    const issueTouched = (ref: IssueRef, address: IssueAddress) =>
      noteReference({ ...issueReference(ref), ...seenOf(address) });
    const pullRequestTouched = (ref: PullRequestRef, seen: PullRequestSeen) =>
      noteReference(pullRequestReferenceOf(ref, seen));

    const listIssuePage = Effect.fn("WorkflowForge.issues.listPage")(function* (query: IssueQuery) {
      const result = yield* issues
        .list({
          projectId: yield* projectIdOf(query.project),
          state: query.state ?? "open",
          ...(query.labels === undefined ? {} : { labels: [...query.labels] }),
          ...(query.query === undefined ? {} : { query: query.query }),
          ...(query.assignee === undefined ? {} : { assignee: query.assignee }),
          ...(query.sort === undefined ? {} : { sort: query.sort }),
          ...(query.limit === undefined ? {} : { limit: query.limit }),
        })
        .pipe(
          Effect.mapError(
            (cause) => new WorkflowForgeError({ reason: "Could not list issues", cause }),
          ),
        );
      // A listing answers with what it could read. One that read nothing is a failure.
      const problem = result.errors[0];
      if (result.entries.length === 0 && problem !== undefined) {
        return yield* new WorkflowForgeError({
          reason: "Could not list issues",
          cause: problem,
        });
      }
      return {
        entries: result.entries,
        incomplete: result.errors.length > 0,
      };
    });

    const listPullRequestPage = Effect.fn("WorkflowForge.pullRequests.listPage")(function* (
      query: PullRequestQuery & { readonly cursors?: PullRequestListCursors | undefined },
      purpose: "list" | "poll",
    ) {
      const result = yield* pullRequests
        .list({
          projectId: yield* projectIdOf(query.project),
          state: query.state ?? "open",
          ...(query.query === undefined ? {} : { query: query.query }),
          ...(query.limit === undefined ? {} : { limit: query.limit }),
          ...(query.cursors === undefined ? {} : { cursors: query.cursors }),
        })
        .pipe(
          Effect.mapError(
            (cause) => new WorkflowForgeError({ reason: "Could not list pull requests", cause }),
          ),
        );
      const localSearchHosts = new Set(
        result.providers.filter((provider) => !provider.searchesOnHost).map(({ host }) => host),
      );
      const entries =
        purpose === "poll"
          ? result.entries
          : result.entries.filter(answersPullRequestQuery(localSearchHosts, query.query));
      const problem = result.errors[0];
      if (entries.length === 0 && problem !== undefined) {
        return yield* new WorkflowForgeError({
          reason: "Could not list pull requests",
          cause: problem,
        });
      }
      return {
        entries,
        localSearchHosts,
        cursors: Object.keys(result.nextCursors).length === 0 ? undefined : result.nextCursors,
        incomplete: result.errors.length > 0,
      };
    });

    return WorkflowForge.of({
      issues: {
        list: (query) => Effect.map(listIssuePage(query), (page) => page.entries),
        listPage: listIssuePage,
        read: Effect.fn("WorkflowForge.issues.read")(function* (issue) {
          const ref = yield* issueRef(issue);
          const detail = yield* issues
            .detail(ref)
            .pipe(
              Effect.mapError(
                (cause) => new WorkflowForgeError({ reason: "Could not read the issue", cause }),
              ),
            );
          yield* noteReference(issueReference(ref, detail));
          return detail;
        }),
        comment: Effect.fn("WorkflowForge.issues.comment")(function* (issue, body) {
          const ref = yield* issueRef(issue);
          yield* issues
            .comment({ ...ref, body })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkflowForgeError({ reason: "Could not comment on the issue", cause }),
              ),
            );
          yield* issueTouched(ref, issue);
        }),
        setState: Effect.fn("WorkflowForge.issues.setState")(function* (issue, state) {
          const ref = yield* issueRef(issue);
          yield* issues
            .setState({ ...ref, state })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkflowForgeError({ reason: "Could not change the issue's state", cause }),
              ),
            );
          yield* issueTouched(ref, issue);
        }),
        create: Effect.fn("WorkflowForge.issues.create")(function* (input) {
          const scope = yield* issues.projectScope(yield* projectIdOf(input.project)).pipe(
            Effect.mapError(
              (cause) =>
                new WorkflowForgeError({
                  reason: "Could not find the project's issue tracker",
                  cause,
                }),
            ),
          );
          const created = yield* issues
            .create({
              projectId: scope.projectId,
              tracker: scope.tracker,
              host: scope.host,
              scope: scope.scope,
              title: input.title,
              body: input.body ?? "",
              labels: [...(input.labels ?? [])],
              assignees: [...(input.assignees ?? [])],
            })
            .pipe(
              Effect.mapError(
                (cause) => new WorkflowForgeError({ reason: "Could not file the issue", cause }),
              ),
            );
          yield* noteReference({
            ...issueReference({ ...scope, key: created.key }),
            title: input.title,
            url: created.url,
            state: "open",
          });
          return created;
        }),
      },
      pullRequests: {
        list: (query) => Effect.map(listPullRequestPage(query, "list"), (page) => page.entries),
        listPage: (query) => listPullRequestPage(query, "poll"),
        read: Effect.fn("WorkflowForge.pullRequests.read")(function* (pullRequest) {
          const ref = yield* pullRequestRef(pullRequest);
          // Fresh, not a held copy: checks that passed before a push must not end a wait after it.
          const detail = yield* pullRequests
            .detail({ ...ref, allowStale: false })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkflowForgeError({ reason: "Could not read the pull request", cause }),
              ),
            );
          yield* pullRequestTouched(ref, detail);
          return detail;
        }),
        comment: Effect.fn("WorkflowForge.pullRequests.comment")(function* (pullRequest, body) {
          const ref = yield* pullRequestRef(pullRequest);
          yield* pullRequests.comment({ ...ref, body }).pipe(
            Effect.mapError(
              (cause) =>
                new WorkflowForgeError({
                  reason: "Could not comment on the pull request",
                  cause,
                }),
            ),
          );
          yield* pullRequestTouched(ref, seenOf(pullRequest));
        }),
        act: Effect.fn("WorkflowForge.pullRequests.act")(function* (pullRequest, action, options) {
          if (
            options != null &&
            Object.hasOwn(options, "expectedHeadSha") &&
            (typeof options.expectedHeadSha !== "string" ||
              options.expectedHeadSha.trim().length === 0)
          ) {
            return yield* new WorkflowForgeError({
              reason:
                "expectedHeadSha must be a non-empty commit SHA string; omit it to run unpinned",
            });
          }
          const ref = yield* pullRequestRef(pullRequest);
          yield* pullRequests
            .runAction({
              ...ref,
              action,
              ...(options?.mergeMethod === undefined ? {} : { mergeMethod: options.mergeMethod }),
              ...(options?.expectedHeadSha === undefined
                ? {}
                : { expectedHeadSha: options.expectedHeadSha }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkflowForgeError({ reason: `Could not ${action} the pull request`, cause }),
              ),
            );
          yield* pullRequestTouched(ref, seenOf(pullRequest));
        }),
      },
    });
  }),
);
