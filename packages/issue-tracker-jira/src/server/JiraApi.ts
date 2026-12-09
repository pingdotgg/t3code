/**
 * Jira Cloud's REST API (v3), signed with the account email and API token saved in Settings and
 * sent to the site saved beside them, or with a session the environment's own login supplies.
 * Jira writes its refusals for people, so they pass through.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { type IssueCommentAudience, IssueTrackerKind } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import type { AdfNode } from "./adf.ts";

export const KIND = IssueTrackerKind.make("jira");
const REQUEST_TIMEOUT = "30 seconds";
const PAGE = 100;
/** Pages read of a list that only feeds a picker; past it the list is reported truncated. */
const MAX_PAGES = 5;

const User = Schema.Struct({
  accountId: Schema.String,
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  emailAddress: Schema.optional(Schema.NullOr(Schema.String)),
  accountType: Schema.optional(Schema.NullOr(Schema.String)),
  avatarUrls: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
});
export type JiraUser = typeof User.Type;

const Status = Schema.Struct({
  name: Schema.String,
  statusCategory: Schema.optional(Schema.NullOr(Schema.Struct({ key: Schema.String }))),
});
export type JiraStatus = typeof Status.Type;

const Transition = Schema.Struct({ id: Schema.String, name: Schema.String, to: Status });
export type JiraTransition = typeof Transition.Type;

const History = Schema.Struct({
  id: Schema.String,
  author: Schema.optional(Schema.NullOr(User)),
  created: Schema.String,
  items: Schema.Array(
    Schema.Struct({
      field: Schema.String,
      fromString: Schema.optional(Schema.NullOr(Schema.String)),
      toString: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
export type JiraHistory = typeof History.Type;

const IssueProject = Schema.Struct({
  key: Schema.String,
  projectTypeKey: Schema.optional(Schema.String),
});

const Issue = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  fields: Schema.Struct({
    summary: Schema.String,
    status: Status,
    project: Schema.optional(IssueProject),
    reporter: Schema.optional(Schema.NullOr(User)),
    assignee: Schema.optional(Schema.NullOr(User)),
    labels: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    created: Schema.String,
    updated: Schema.String,
    resolutiondate: Schema.optional(Schema.NullOr(Schema.String)),
    description: Schema.optional(Schema.Unknown),
  }),
  transitions: Schema.optional(Schema.Array(Transition)),
  changelog: Schema.optional(Schema.Struct({ histories: Schema.Array(History) })),
});
export type JiraIssue = typeof Issue.Type;

const Comment = Schema.Struct({
  id: Schema.String,
  author: Schema.optional(Schema.NullOr(User)),
  body: Schema.optional(Schema.Unknown),
  created: Schema.String,
  /** False on a Service Management internal note. */
  jsdPublic: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
export type JiraComment = typeof Comment.Type;

/** A pull request as the issue's development panel lists it. */
const DevelopmentPullRequest = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  repositoryName: Schema.optional(Schema.NullOr(Schema.String)),
});
export type JiraDevelopmentPullRequest = typeof DevelopmentPullRequest.Type;

const DevelopmentSummary = Schema.Struct({
  summary: Schema.Struct({
    pullrequest: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          byInstanceType: Schema.Record(
            Schema.String,
            Schema.Struct({ count: Schema.optional(Schema.Number) }),
          ),
        }),
      ),
    ),
  }),
});

const DevelopmentDetail = Schema.Struct({
  detail: Schema.Array(
    Schema.Struct({
      pullRequests: Schema.optional(Schema.NullOr(Schema.Array(DevelopmentPullRequest))),
    }),
  ),
});

const ISSUE_FIELDS = [
  "summary",
  "status",
  "project",
  "reporter",
  "assignee",
  "labels",
  "created",
  "updated",
  "resolutiondate",
];

/** Atlassian's gateway answers a token that lacks a scope with 401, as it does a dead one. */
const missingScope = (response: HttpClientResponse.HttpClientResponse, body: string) =>
  /insufficient[_ ]scope|scope does not match/iu.test(
    `${response.headers["www-authenticate"] ?? ""}\n${body}`,
  );

/** A Jira session an environment login supplies, such as TWG's, held in memory only. */
export interface JiraSession {
  /** The site, as `siteOrigin` spells it. */
  readonly origin: string;
  /** Where requests go: the site, or Atlassian's API gateway for an OAuth session. */
  readonly apiOrigin: string;
  readonly authorization: Redacted.Redacted<string>;
  /** The account, which must not change within one operation. */
  readonly identity: string;
  readonly profile: string | null;
  readonly oauth: boolean;
  readonly expiresAt: number;
}

/** Sessions for one tracker operation, which keeps the first it resolves. */
export class JiraSessions extends Context.Service<
  JiraSessions,
  {
    /** Given the session Jira refused, a fresh one for the same account. */
    readonly resolve: (rejected?: JiraSession) => Effect.Effect<JiraSession, IssueTrackerError>;
    /** Stops later operations from reusing a session Jira refused. */
    readonly reject: (session: JiraSession) => Effect.Effect<void>;
    /** An issue's linked pull requests, read by the login itself for an OAuth session. */
    readonly linkedPullRequests: (
      session: JiraSession,
      issueId: string,
    ) => Effect.Effect<ReadonlyArray<JiraDevelopmentPullRequest>, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-jira/server/JiraApi/JiraSessions") {}

interface JiraSite {
  readonly origin: string;
  readonly email: string;
  readonly token: string;
  readonly session?: JiraSession | undefined;
}

interface JiraRequest {
  readonly method: "GET" | "POST" | "PUT";
  readonly path: string;
  readonly query?: Query;
  readonly body?: unknown;
  readonly credential?: IssueTrackerCredential | undefined;
}

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

/**
 * `acme`, `acme.atlassian.net` or any page of the site, as the origin requests go to. Https only:
 * the email and token ride on every request.
 */
export function siteOrigin(site: string): string | null {
  const trimmed = site.trim();
  const named = /^[a-z0-9-]+$/i.test(trimmed) ? `${trimmed}.atlassian.net` : trimmed;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(named) ? named : `https://${named}`);
  return url === null || url.protocol !== "https:" || !url.hostname.includes(".")
    ? null
    : url.origin;
}

const toSite = (operation: string, credential: IssueTrackerCredential) => {
  const origin = siteOrigin(credential.fields["site"] ?? "");
  const email = credential.fields["email"]?.trim() ?? "";
  if (origin === null) {
    return Effect.fail(
      fail(operation, "unauthenticated", "Enter the Jira site as yourteam.atlassian.net."),
    );
  }
  if (email.length === 0) {
    return Effect.fail(fail(operation, "unauthenticated", "Enter the Jira account's email."));
  }
  return Effect.succeed<JiraSite>({ origin, email, token: credential.token });
};

function retryAt(value: string | undefined, now: number): number | undefined {
  const seconds = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(seconds) ? now + seconds * 1_000 : undefined;
}

type Query = Readonly<Record<string, string | number | undefined>>;

export class JiraApi extends Context.Service<
  JiraApi,
  {
    /** The site issues are linked on. Fails when Jira is not connected. */
    readonly origin: Effect.Effect<string, IssueTrackerError>;
    /** Takes the credential so it can vet a new one before it is stored. */
    readonly myself: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<JiraUser, IssueTrackerError>;
    readonly projects: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly key: string; readonly name: string }>,
      IssueTrackerError
    >;
    readonly search: (input: {
      readonly jql: string;
      readonly limit: number;
      readonly pageToken?: string | undefined;
    }) => Effect.Effect<
      { readonly issues: ReadonlyArray<JiraIssue>; readonly nextPageToken: string | null },
      IssueTrackerError
    >;
    /** With the description, the transitions the account may make, and the change history. */
    readonly getIssue: (key: string) => Effect.Effect<JiraIssue, IssueTrackerError>;
    readonly getIssueWithPullRequests: (key: string) => Effect.Effect<
      {
        readonly issue: JiraIssue;
        readonly pullRequests: ReadonlyArray<JiraDevelopmentPullRequest>;
      },
      IssueTrackerError
    >;
    /** Newest first, `startAt` counting from the newest. */
    readonly getComments: (input: {
      readonly key: string;
      readonly startAt: number;
      readonly limit: number;
    }) => Effect.Effect<
      { readonly comments: ReadonlyArray<JiraComment>; readonly total: number },
      IssueTrackerError
    >;
    /** Which of the named permissions the account holds on the issue. */
    readonly permissions: (
      key: string,
      names: ReadonlyArray<string>,
    ) => Effect.Effect<Readonly<Record<string, boolean>>, IssueTrackerError>;
    readonly issueTypes: (
      project: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly id: string; readonly name: string; readonly subtask: boolean }>,
      IssueTrackerError
    >;
    readonly createIssue: (
      fields: Record<string, unknown>,
    ) => Effect.Effect<{ readonly key: string }, IssueTrackerError>;
    readonly updateIssue: (
      key: string,
      fields: Record<string, unknown>,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly transition: (key: string, id: string) => Effect.Effect<void, IssueTrackerError>;
    /** On a Service Management issue the comment is an internal note unless `audience` is public. */
    readonly addComment: (
      key: string,
      body: AdfNode,
      audience: IssueCommentAudience | undefined,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly labels: Effect.Effect<
      { readonly names: ReadonlyArray<string>; readonly truncated: boolean },
      IssueTrackerError
    >;
    readonly assignable: (
      project: string,
      filter?: { readonly query: string } | { readonly accountId: string },
    ) => Effect.Effect<
      { readonly users: ReadonlyArray<JiraUser>; readonly truncated: boolean },
      IssueTrackerError
    >;
    /** People matching a name or email, for turning what a client sent into an account id. */
    readonly findUsers: (
      query: string,
    ) => Effect.Effect<ReadonlyArray<JiraUser>, IssueTrackerError>;
    /**
     * The pull requests the development panel shows for an issue, by its numeric id. Jira serves
     * them only through `dev-status`, the undocumented API behind that panel, which Atlassian's
     * gateway does not serve to an OAuth session; the session's login reads those instead.
     */
    readonly developmentPullRequests: (
      issueId: string,
    ) => Effect.Effect<ReadonlyArray<JiraDevelopmentPullRequest>, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-jira/server/JiraApi") {}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const sessions = yield* Effect.serviceOption(JiraSessions);

  const resolveSite = Effect.fn("JiraApi.resolveSite")(function* (
    operation: string,
    credential: IssueTrackerCredential,
  ) {
    if (credential.authentication !== "environment") return yield* toSite(operation, credential);
    const origin = siteOrigin(credential.fields["site"] ?? "");
    if (origin === null) {
      return yield* fail(
        operation,
        "unauthenticated",
        "Enter the Jira site as yourteam.atlassian.net.",
      );
    }
    if (Option.isNone(sessions)) {
      return yield* fail(operation, "unauthenticated", "This environment cannot sign in to Jira.");
    }
    const session = yield* sessions.value.resolve();
    return { origin, email: "", token: "", session } satisfies JiraSite;
  });

  const storedSite = (operation: string) =>
    host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "Jira is not connected on this server."),
        ),
      ),
      Effect.flatMap((credential) => resolveSite(operation, credential)),
    );

  const refusal = Effect.fn("JiraApi.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
    body: string,
    session: JiraSession | undefined,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const now = yield* Clock.currentTimeMillis;
    if (response.status === 429) {
      return yield* fail(operation, "rate-limited", "Jira's rate limit was reached.", {
        retryAt: retryAt(response.headers["retry-after"], now),
      });
    }
    if (response.status === 401 && session !== undefined && missingScope(response, body)) {
      return yield* fail(operation, "failed", "This environment's Jira login may not do that.");
    }
    if (response.status === 401) {
      return yield* fail(
        operation,
        "unauthenticated",
        session === undefined
          ? "Jira rejected the email or API token."
          : "Jira rejected this environment's login. Sign in there again.",
      );
    }
    if (response.status === 404) {
      return yield* fail(operation, "not-found", "Jira has nothing at that address.");
    }
    return yield* fail(
      operation,
      "failed",
      response.status === 403
        ? "This Jira account is not allowed to do that."
        : `Jira returned HTTP ${response.status}.`,
    );
  });

  const sendWithSession = Effect.fn("JiraApi.send")(function* <S extends Schema.Top>(
    operation: string,
    schema: S,
    request: JiraRequest,
  ): Effect.fn.Return<
    { readonly value: S["Type"]; readonly session: JiraSession | undefined },
    IssueTrackerError,
    S["DecodingServices"]
  > {
    yield* Effect.annotateCurrentSpan({ "jira.operation": operation });
    const site =
      request.credential === undefined
        ? yield* storedSite(operation)
        : yield* resolveSite(operation, request.credential);
    return yield* Effect.gen(function* () {
      const execute = (session: JiraSession | undefined) => {
        const base = HttpClientRequest.make(request.method)(
          `${session?.apiOrigin ?? site.origin}${request.path}`,
          {
            urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
              value === undefined ? [] : [[key, String(value)] as const],
            ),
          },
        ).pipe(
          HttpClientRequest.acceptJson,
          session === undefined
            ? HttpClientRequest.basicAuth(site.email, site.token)
            : HttpClientRequest.setHeader("authorization", Redacted.value(session.authorization)),
        );
        return httpClient
          .execute(
            request.body === undefined
              ? base
              : base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
          )
          .pipe(
            // A session's credential does not follow a redirect anywhere.
            Effect.provideService(
              FetchHttpClient.RequestInit,
              session === undefined ? {} : { redirect: "manual" },
            ),
            Effect.timeout(REQUEST_TIMEOUT),
            Effect.mapError((cause) =>
              fail(operation, "failed", "Jira could not be reached.", { cause }),
            ),
          );
      };
      // Search is a POST that changes nothing.
      const read = request.method === "GET" || request.path === "/rest/api/3/search/jql";
      let session = site.session;
      let response: HttpClientResponse.HttpClientResponse;
      for (let retried = false; ; retried = true) {
        response = yield* execute(session);
        if (response.status >= 200 && response.status < 300) break;
        // Jira may echo submitted data in errors. Only inspect the body to classify a login error.
        const body =
          response.status === 401 && session !== undefined
            ? yield* response.text.pipe(Effect.orElseSucceed(() => ""))
            : "";
        if (
          response.status === 401 &&
          session !== undefined &&
          Option.isSome(sessions) &&
          !missingScope(response, body)
        ) {
          yield* sessions.value.reject(session);
          // A read is retried once on a fresh session; a write is never replayed.
          if (read && !retried) {
            session = yield* sessions.value.resolve(session);
            continue;
          }
        }
        return yield* refusal(operation, response, body, session);
      }
      // A write answers 204 with no body; `Schema.Void` reads nothing.
      if (response.status === 204) return { value: undefined as S["Type"], session };
      const value = yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", "Jira returned an unexpected body.", { cause }),
        ),
      );
      return { value, session };
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) =>
        Cause.isTimeoutError(error)
          ? fail(operation, "failed", "Jira could not be reached.", { cause: error })
          : error,
      ),
    );
  });

  const send = <S extends Schema.Top>(operation: string, schema: S, request: JiraRequest) =>
    sendWithSession(operation, schema, request).pipe(Effect.map(({ value }) => value));

  /**
   * Reads `startAt` pages until Jira has no more or the cap is reached. A `filtered` endpoint
   * drops entries after paging, so only an empty page ends it.
   */
  const paged = Effect.fn("JiraApi.paged")(function* <A>(
    read: (startAt: number) => Effect.Effect<ReadonlyArray<A>, IssueTrackerError>,
    filtered = false,
  ): Effect.fn.Return<
    { readonly items: ReadonlyArray<A>; readonly truncated: boolean },
    IssueTrackerError
  > {
    const items: A[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const batch = yield* read(page * PAGE);
      items.push(...batch);
      if (filtered ? batch.length === 0 : batch.length < PAGE) return { items, truncated: false };
    }
    return { items, truncated: true };
  });

  const myself: JiraApi["Service"]["myself"] = (credential) =>
    send("myself", User, { method: "GET", path: "/rest/api/3/myself", credential });

  const projects: JiraApi["Service"]["projects"] = (credential) =>
    paged((startAt) =>
      send(
        "projects",
        Schema.Struct({
          values: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.String })),
        }),
        {
          method: "GET",
          path: "/rest/api/3/project/search",
          query: { startAt, maxResults: PAGE, orderBy: "name" },
          credential,
        },
      ).pipe(Effect.map((page) => page.values)),
    ).pipe(Effect.map((page) => page.items));

  const search: JiraApi["Service"]["search"] = (input) =>
    send(
      "search",
      Schema.Struct({
        issues: Schema.Array(Issue),
        nextPageToken: Schema.optional(Schema.NullOr(Schema.String)),
      }),
      {
        method: "POST",
        path: "/rest/api/3/search/jql",
        body: {
          jql: input.jql,
          maxResults: input.limit,
          fields: ISSUE_FIELDS,
          ...(input.pageToken === undefined ? {} : { nextPageToken: input.pageToken }),
        },
      },
    ).pipe(
      Effect.map((page) => ({ issues: page.issues, nextPageToken: page.nextPageToken ?? null })),
    );

  const readIssue = (key: string) =>
    sendWithSession("getIssue", Issue, {
      method: "GET",
      path: `/rest/api/3/issue/${encodeURIComponent(key)}`,
      query: {
        fields: [...ISSUE_FIELDS, "description"].join(","),
        expand: "transitions,changelog",
      },
    });

  const getIssue: JiraApi["Service"]["getIssue"] = (key) =>
    readIssue(key).pipe(Effect.map(({ value }) => value));

  const getComments: JiraApi["Service"]["getComments"] = (input) =>
    send("getComments", Schema.Struct({ comments: Schema.Array(Comment), total: Schema.Number }), {
      method: "GET",
      path: `/rest/api/3/issue/${encodeURIComponent(input.key)}/comment`,
      query: { startAt: input.startAt, maxResults: input.limit, orderBy: "-created" },
    });

  const permissions: JiraApi["Service"]["permissions"] = (key, names) =>
    send(
      "permissions",
      Schema.Struct({
        permissions: Schema.Record(
          Schema.String,
          Schema.Struct({ havePermission: Schema.Boolean }),
        ),
      }),
      {
        method: "GET",
        path: "/rest/api/3/mypermissions",
        query: { issueKey: key, permissions: names.join(",") },
      },
    ).pipe(
      Effect.map((answer) =>
        Object.fromEntries(
          names.map((name) => [name, answer.permissions[name]?.havePermission === true]),
        ),
      ),
    );

  const issueTypes: JiraApi["Service"]["issueTypes"] = (project) =>
    send(
      "issueTypes",
      Schema.Struct({
        issueTypes: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            subtask: Schema.optional(Schema.Boolean),
          }),
        ),
      }),
      {
        method: "GET",
        path: `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`,
        query: { maxResults: PAGE },
      },
    ).pipe(
      Effect.map((answer) =>
        answer.issueTypes.map((type) => ({ ...type, subtask: type.subtask === true })),
      ),
    );

  const createIssue: JiraApi["Service"]["createIssue"] = (fields) =>
    send("createIssue", Schema.Struct({ key: Schema.String }), {
      method: "POST",
      path: "/rest/api/3/issue",
      body: { fields },
    });

  const updateIssue: JiraApi["Service"]["updateIssue"] = (key, fields) =>
    send("updateIssue", Schema.Void, {
      method: "PUT",
      path: `/rest/api/3/issue/${encodeURIComponent(key)}`,
      body: { fields },
    });

  const transition: JiraApi["Service"]["transition"] = (key, id) =>
    send("transition", Schema.Void, {
      method: "POST",
      path: `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`,
      body: { transition: { id } },
    });

  const addComment: JiraApi["Service"]["addComment"] = Effect.fn("JiraApi.addComment")(
    function* (key, body, audience) {
      const issue = yield* send(
        "addComment",
        Schema.Struct({ fields: Schema.Struct({ project: Schema.optional(IssueProject) }) }),
        {
          method: "GET",
          path: `/rest/api/3/issue/${encodeURIComponent(key)}`,
          query: { fields: "project" },
        },
      );
      const serviceDesk = issue.fields.project?.projectTypeKey === "service_desk";
      if (!serviceDesk && audience === "internal") {
        return yield* fail(
          "addComment",
          "failed",
          `${key} is not in a Service Management project, so it has no internal notes.`,
        );
      }
      // A service desk comment is a reply the customer sees unless marked internal.
      yield* send("addComment", Schema.Unknown, {
        method: "POST",
        path: `/rest/api/3/issue/${encodeURIComponent(key)}/comment`,
        body: serviceDesk
          ? {
              body,
              properties: [
                { key: "sd.public.comment", value: { internal: audience !== "public" } },
              ],
            }
          : { body },
      });
    },
  );

  const labels: JiraApi["Service"]["labels"] = paged((startAt) =>
    send("labels", Schema.Struct({ values: Schema.Array(Schema.String) }), {
      method: "GET",
      path: "/rest/api/3/label",
      query: { startAt, maxResults: PAGE },
    }).pipe(Effect.map((page) => page.values)),
  ).pipe(Effect.map((page) => ({ names: page.items, truncated: page.truncated })));

  const assignable: JiraApi["Service"]["assignable"] = (project, filter) =>
    paged(
      (startAt) =>
        send("assignable", Schema.Array(User), {
          method: "GET",
          path: "/rest/api/3/user/assignable/search",
          query: { project, startAt, maxResults: PAGE, ...filter },
        }),
      // Jira drops users the caller may not see after paging, so a short page is not the last.
      true,
    ).pipe(Effect.map((page) => ({ users: page.items, truncated: page.truncated })));

  const findUsers: JiraApi["Service"]["findUsers"] = (query) =>
    send("findUsers", Schema.Array(User), {
      method: "GET",
      path: "/rest/api/3/user/search",
      query: { query, maxResults: 20 },
    });

  const developmentPullRequests = Effect.fn("JiraApi.developmentPullRequests")(function* (
    issueId: string,
    issueSession?: JiraSession,
  ) {
    const session = issueSession ?? (yield* storedSite("developmentPullRequests")).session;
    if (session?.oauth === true && Option.isSome(sessions)) {
      return yield* sessions.value.linkedPullRequests(session, issueId);
    }
    // The detail is read per integration; the summary names those holding pull requests.
    const summary = yield* send("developmentSummary", DevelopmentSummary, {
      method: "GET",
      path: "/rest/dev-status/latest/issue/summary",
      query: { issueId },
    });
    const integrations = Object.entries(summary.summary.pullrequest?.byInstanceType ?? {})
      .filter(([, instance]) => instance.count !== 0)
      .map(([applicationType]) => applicationType);
    const details = yield* Effect.forEach(
      integrations,
      (applicationType) =>
        send("developmentPullRequests", DevelopmentDetail, {
          method: "GET",
          path: "/rest/dev-status/latest/issue/detail",
          query: { issueId, applicationType, dataType: "pullrequest" },
        }),
      { concurrency: "unbounded" },
    );
    return details.flatMap((answer) =>
      answer.detail.flatMap((instance) => instance.pullRequests ?? []),
    );
  });

  const getIssueWithPullRequests: JiraApi["Service"]["getIssueWithPullRequests"] = (key) =>
    readIssue(key).pipe(
      Effect.flatMap(({ value: issue, session }) =>
        // Another concurrent Jira read may have refreshed the operation's login.
        developmentPullRequests(issue.id, session).pipe(
          Effect.orElseSucceed(() => []),
          Effect.map((pullRequests) => ({ issue, pullRequests })),
        ),
      ),
    );

  return JiraApi.of({
    origin: storedSite("origin").pipe(Effect.map((site) => site.origin)),
    myself,
    projects,
    search,
    getIssue,
    getIssueWithPullRequests,
    getComments,
    permissions,
    issueTypes,
    createIssue,
    updateIssue,
    transition,
    addComment,
    labels,
    assignable,
    findUsers,
    developmentPullRequests,
  });
});

export const layer = Layer.effect(JiraApi, make);
