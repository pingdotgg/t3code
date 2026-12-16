/**
 * Jira's REST API, sent to the site saved in Settings. Jira Cloud is v3, signed with the account
 * email and API token. A self-hosted Data Center is v2, signed with a personal access token, and
 * differs where the methods below say so. Jira writes its refusals for people, so they pass
 * through.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { type IssueCommentAudience, IssueTrackerKind } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { adfToMarkdown, type AdfNode } from "./adf.ts";
import { wikiToMarkdown } from "./wiki.ts";

export const KIND = IssueTrackerKind.make("jira");
const REQUEST_TIMEOUT = "30 seconds";
const PAGE = 100;
/** Pages read of a list that only feeds a picker; past it the list is reported truncated. */
const MAX_PAGES = 5;

const User = Schema.Struct({
  /** Cloud names a person by `accountId`, Data Center by `name`. */
  accountId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  /** Data Center's stable user key (`JIRAUSER10100`), which change history names people by. */
  key: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  emailAddress: Schema.optional(Schema.NullOr(Schema.String)),
  accountType: Schema.optional(Schema.NullOr(Schema.String)),
  avatarUrls: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
});
export type JiraUser = typeof User.Type;

/** What filters and writes name the person by on their site. */
export const userId = (user: JiraUser) => user.accountId ?? user.name ?? "";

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
      fieldId: Schema.optional(Schema.NullOr(Schema.String)),
      from: Schema.optional(Schema.NullOr(Schema.String)),
      fromString: Schema.optional(Schema.NullOr(Schema.String)),
      to: Schema.optional(Schema.NullOr(Schema.String)),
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
    creator: Schema.optional(Schema.NullOr(User)),
    assignee: Schema.optional(Schema.NullOr(User)),
    labels: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    created: Schema.String,
    updated: Schema.String,
    resolutiondate: Schema.optional(Schema.NullOr(Schema.String)),
    description: Schema.optional(Schema.Unknown),
    issuetype: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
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
  updated: Schema.optional(Schema.NullOr(Schema.String)),
  /** False on a Service Management internal note. */
  jsdPublic: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** Data Center marks an internal note only here, as `sd.public.comment`. */
  properties: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown }))),
  ),
});
export type JiraComment = typeof Comment.Type;

export const isInternalNote = (comment: JiraComment) =>
  comment.jsdPublic === false ||
  (comment.properties ?? []).some(
    (property) =>
      property.key === "sd.public.comment" &&
      (property.value as { readonly internal?: unknown } | null)?.internal === true,
  );

/** Account ids or usernames `body` @mentions: ADF mention nodes on Cloud, `[~name]` or `[~accountid:id]` wiki links on Data Center. */
function mentionedIds(body: unknown): ReadonlyArray<string> {
  const found = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      for (const match of value.matchAll(/\[~(?:accountid:)?([^\]\s]+)\]/gu)) {
        if (match[1] !== undefined) found.add(match[1]);
      }
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const node = value as AdfNode;
    if (node.type === "mention" && typeof node.attrs?.["id"] === "string") {
      found.add(node.attrs["id"]);
    }
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(body);
  return [...found];
}

/** Whether `body` @mentions the account (a Data Center username is matched ignoring case). */
export function mentionsAccount(body: unknown, account: JiraUser): boolean {
  const ids = mentionedIds(body);
  const name = account.name?.toLowerCase();
  return ids.some(
    (id) =>
      (account.accountId !== undefined && id === account.accountId) ||
      (name !== undefined && id.toLowerCase() === name),
  );
}

/**
 * Whether a failure means Jira rejected the credential (HTTP 401), which an agent reports as
 * "needs reconnect". Also true when Jira is not connected at all: both need a fresh token.
 */
export const isUnauthorized = (error: IssueTrackerError) => error.reason === "unauthenticated";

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

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({
    errorMessages: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    errors: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
    message: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

interface JiraSite {
  /** With the context path a Data Center may be served under. */
  readonly origin: string;
  readonly email: string;
  readonly token: string;
  readonly dataCenter: boolean;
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

// ponytail: decided by hostname. A Cloud site on a custom domain is entered by its
// atlassian.net name; ask `/rest/api/2/serverInfo` for `deploymentType` if that stops being enough.
const isCloudHost = (hostname: string) =>
  /\.(?:atlassian\.net|jira\.com|atlassian-us-gov(?:-mod)?\.net)$/iu.test(hostname);

/**
 * `acme`, `acme.atlassian.net`, `jira.example.com/jira` or any page of the site, as the address
 * requests go to. Https only: the credential rides on every request.
 */
export function siteOrigin(site: string): string | null {
  const trimmed = site.trim();
  const named = /^[a-z0-9-]+$/i.test(trimmed) ? `${trimmed}.atlassian.net` : trimmed;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(named) ? named : `https://${named}`);
  if (url === null || url.protocol !== "https:" || !url.hostname.includes(".")) return null;
  if (isCloudHost(url.hostname)) return url.origin;
  // A Data Center may be served under a context path, which ends where a page's own path starts.
  const context = url.pathname.replace(
    /\/(?:browse|secure|projects|issues|plugins|servicedesk|dashboards|software|rest|login\.jsp|$).*$/u,
    "",
  );
  return `${url.origin}${context}`;
}

const toSite = (operation: string, credential: IssueTrackerCredential) => {
  const origin = siteOrigin(credential.fields["site"] ?? "");
  const email = credential.fields["email"]?.trim() ?? "";
  if (origin === null) {
    return Effect.fail(
      fail(
        operation,
        "unauthenticated",
        "Enter the Jira site as yourteam.atlassian.net, or your own server's https address.",
      ),
    );
  }
  // A Data Center's personal access token names its own account.
  if (email.length === 0 && isCloudHost(new URL(origin).hostname)) {
    return Effect.fail(fail(operation, "unauthenticated", "Enter the Jira account's email."));
  }
  return Effect.succeed<JiraSite>({
    origin,
    email,
    token: credential.token,
    dataCenter: !isCloudHost(new URL(origin).hostname),
  });
};

function retryAt(value: string | undefined, now: number): number | undefined {
  const seconds = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(seconds) ? now + seconds * 1_000 : undefined;
}

/** A comment as the agent reads it: text for people, the raw body for @mention detection. */
export interface JiraAgentComment {
  readonly id: string;
  readonly created: string;
  readonly updated: string;
  readonly author: JiraUser | null;
  /** ADF on Cloud, wiki markup on Data Center. */
  readonly body: unknown;
  readonly text: string;
  readonly internal: boolean;
  /** Account ids (Cloud) or usernames (Data Center) the body @mentions. */
  readonly mentions: ReadonlyArray<string>;
  /** Entity properties by key; absent where the site does not return them. */
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface JiraAgentIssue {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly projectKey: string | null;
  readonly projectTypeKey: string | null;
  readonly labels: ReadonlyArray<string>;
  readonly assignee: JiraUser | null;
  readonly reporter: JiraUser | null;
  readonly creator: JiraUser | null;
  readonly status: { readonly name: string; readonly categoryKey: string | null };
  readonly transitions: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly to: { readonly name: string; readonly categoryKey: string | null };
  }>;
  readonly created: string;
  readonly updated: string;
}

export interface JiraProperty {
  readonly key: string;
  readonly value: unknown;
}

export interface JiraWebhookInput {
  readonly name: string;
  readonly url: string;
  readonly events: ReadonlyArray<string>;
  readonly jql: string;
  readonly secret?: string | undefined;
}

type Query = Readonly<Record<string, string | number | undefined>>;

export class JiraApi extends Context.Service<
  JiraApi,
  {
    /** The site issues are linked on. Fails when Jira is not connected. */
    readonly origin: Effect.Effect<string, IssueTrackerError>;
    /** Whether the site is a self-hosted Data Center, whose text is wiki markup rather than ADF. */
    readonly dataCenter: Effect.Effect<boolean, IssueTrackerError>;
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
    /**
     * On a Service Management issue the comment is an internal note unless `audience` is public.
     * `properties` are stored with the comment in the same request on Cloud; Data Center does not
     * take them at creation, so they are dropped there (read `dataCenter` and mark the text).
     */
    readonly addComment: (
      key: string,
      body: AdfNode | string,
      audience: IssueCommentAudience | undefined,
      options?: { readonly properties?: ReadonlyArray<JiraProperty> | undefined },
    ) => Effect.Effect<{ readonly id: string }, IssueTrackerError>;
    /** Replaces a comment's body, keeping a Service Management note's audience. */
    readonly editComment: (
      key: string,
      commentId: string,
      body: AdfNode | string,
      audience?: IssueCommentAudience | undefined,
    ) => Effect.Effect<void, IssueTrackerError>;
    /** The newest `limit` comments, newest first, with their properties. */
    readonly getRecentComments: (
      key: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<JiraAgentComment>, IssueTrackerError>;
    /**
     * Comments after a cursor, oldest first. `afterId` (a comment id) wins over `createdAfter`;
     * with neither, every comment. Reads at most the newest 500 and says when older ones were skipped.
     */
    readonly commentsSince: (input: {
      readonly key: string;
      readonly afterId?: string | undefined;
      readonly createdAfter?: string | number | undefined;
      /** Awaited before each request, for a caller's rate limit. */
      readonly gate?: Effect.Effect<void> | undefined;
    }) => Effect.Effect<
      { readonly comments: ReadonlyArray<JiraAgentComment>; readonly truncated: boolean },
      IssueTrackerError
    >;
    /**
     * Change history after a cursor, oldest first. `afterId` (a history id) wins over
     * `createdAfter` (ISO text or epoch ms, for seeding). `latestId` is the newest history id the
     * issue has, whether or not it passed the filter, so a caller can advance its cursor.
     */
    readonly changelogSince: (input: {
      readonly key: string;
      readonly afterId?: string | number | undefined;
      readonly createdAfter?: string | number | undefined;
      /** Awaited before each request, for a caller's rate limit. */
      readonly gate?: Effect.Effect<void> | undefined;
    }) => Effect.Effect<
      {
        readonly histories: ReadonlyArray<JiraHistory>;
        readonly latestId: string | null;
        readonly truncated: boolean;
      },
      IssueTrackerError
    >;
    /** Sets a comment property. False where the site has none (Data Center without them). */
    readonly setCommentProperty: (
      key: string,
      commentId: string,
      name: string,
      value: unknown,
    ) => Effect.Effect<boolean, IssueTrackerError>;
    /** A comment property's value, or undefined when unset or unavailable. */
    readonly getCommentProperty: (
      key: string,
      commentId: string,
      name: string,
    ) => Effect.Effect<unknown, IssueTrackerError>;
    /** Whether the account holds the global ADMINISTER permission (may manage webhooks). */
    readonly hasGlobalAdmin: Effect.Effect<boolean, IssueTrackerError>;
    /** Labels, assignee, project, status category and available transitions in one read. */
    readonly getAgentIssue: (key: string) => Effect.Effect<JiraAgentIssue, IssueTrackerError>;
    /** Returns the new webhook's id. */
    readonly registerWebhook: (
      input: JiraWebhookInput,
    ) => Effect.Effect<{ readonly id: string }, IssueTrackerError>;
    readonly updateWebhook: (
      id: string,
      input: JiraWebhookInput,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly deleteWebhook: (id: string) => Effect.Effect<void, IssueTrackerError>;
    /** The labels a project's issues can be given; Cloud keeps one catalogue for every project. */
    readonly labels: (
      project: string,
    ) => Effect.Effect<
      { readonly names: ReadonlyArray<string>; readonly truncated: boolean },
      IssueTrackerError
    >;
    readonly assignable: (
      project: string,
      filter?: { readonly query: string } | { readonly userId: string },
    ) => Effect.Effect<
      { readonly users: ReadonlyArray<JiraUser>; readonly truncated: boolean },
      IssueTrackerError
    >;
    /** People matching a name or email, for turning what a client sent into an account id. */
    readonly findUsers: (
      query: string,
    ) => Effect.Effect<ReadonlyArray<JiraUser>, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-jira/server/JiraApi") {}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  const storedSite = (operation: string) =>
    host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "Jira is not connected on this server."),
        ),
      ),
      Effect.flatMap((credential) => toSite(operation, credential)),
    );

  const siteOf = (operation: string, credential?: IssueTrackerCredential) =>
    credential === undefined ? storedSite(operation) : toSite(operation, credential);

  const refusal = Effect.fn("JiraApi.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
    dataCenter: boolean,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const now = yield* Clock.currentTimeMillis;
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const said = Option.match(decodeErrorBody(body), {
      onNone: () => undefined,
      onSome: (error) =>
        [...(error.errorMessages ?? []), ...Object.values(error.errors ?? {}), error.message]
          .find((message) => message != null && message.trim().length > 0)
          ?.trim(),
    });
    if (response.status === 429) {
      return yield* fail(operation, "rate-limited", "Jira's rate limit was reached.", {
        retryAt: retryAt(response.headers["retry-after"], now),
      });
    }
    if (response.status === 401) {
      return yield* fail(
        operation,
        "unauthenticated",
        dataCenter
          ? "Jira rejected the personal access token."
          : "Jira rejected the email or API token.",
      );
    }
    if (response.status === 404) {
      return yield* fail(operation, "not-found", said ?? "Jira has nothing at that address.");
    }
    return yield* fail(
      operation,
      "failed",
      said ??
        (response.status === 403
          ? "This Jira account is not allowed to do that."
          : `Jira returned HTTP ${response.status}.`),
    );
  });

  const send = Effect.fn("JiraApi.send")(function* <S extends Schema.Top>(
    operation: string,
    schema: S,
    request: {
      readonly method: "GET" | "POST" | "PUT" | "DELETE";
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      readonly credential?: IssueTrackerCredential | undefined;
      /** Already read, by a method that asks Data Center differently. */
      readonly site?: JiraSite;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "jira.operation": operation });
    const site = request.site ?? (yield* siteOf(operation, request.credential));
    // Data Center serves the same resources one version back; it has no v3.
    const path = site.dataCenter
      ? request.path.replace("/rest/api/3/", "/rest/api/2/")
      : request.path;
    const base = HttpClientRequest.make(request.method)(`${site.origin}${path}`, {
      urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)] as const],
      ),
    }).pipe(
      HttpClientRequest.acceptJson,
      site.dataCenter
        ? HttpClientRequest.bearerToken(site.token)
        : HttpClientRequest.basicAuth(site.email, site.token),
    );
    const unreachable = (cause: unknown) =>
      fail(operation, "failed", "Jira could not be reached.", { cause });
    // The deadline covers the body too: a site can send its headers and then stall.
    return yield* Effect.gen(function* () {
      const response = yield* httpClient
        .execute(
          request.body === undefined
            ? base
            : base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
        )
        .pipe(Effect.mapError(unreachable));
      if (response.status < 200 || response.status >= 300) {
        return yield* refusal(operation, response, site.dataCenter);
      }
      // A write answers 204 with no body; `Schema.Void` reads nothing.
      if (response.status === 204) return undefined as S["Type"];
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", "Jira returned an unexpected body.", { cause }),
        ),
      );
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable(error) : error)),
    );
  });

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

  const Project = Schema.Struct({ key: Schema.String, name: Schema.String });

  const projects: JiraApi["Service"]["projects"] = (credential) =>
    Effect.flatMap(siteOf("projects", credential), (site) =>
      site.dataCenter
        ? // Data Center lists every project in one answer.
          send("projects", Schema.Array(Project), {
            method: "GET",
            path: "/rest/api/3/project",
            site,
          })
        : paged((startAt) =>
            send("projects", Schema.Struct({ values: Schema.Array(Project) }), {
              method: "GET",
              path: "/rest/api/3/project/search",
              query: { startAt, maxResults: PAGE, orderBy: "name" },
              site,
            }).pipe(Effect.map((page) => page.values)),
          ).pipe(Effect.map((page) => page.items)),
    );

  /** Data Center pages by offset, so the page token is where the next page starts. */
  const searchDataCenter = (site: JiraSite, input: Parameters<JiraApi["Service"]["search"]>[0]) =>
    send(
      "search",
      Schema.Struct({ issues: Schema.Array(Issue), startAt: Schema.Number, total: Schema.Number }),
      {
        method: "POST",
        path: "/rest/api/3/search",
        body: {
          jql: input.jql,
          maxResults: input.limit,
          fields: ISSUE_FIELDS,
          startAt: /^\d+$/u.test(input.pageToken ?? "") ? Number(input.pageToken) : 0,
        },
        site,
      },
    ).pipe(
      Effect.map((page) => {
        const read = page.startAt + page.issues.length;
        return {
          issues: page.issues,
          nextPageToken: page.issues.length > 0 && read < page.total ? String(read) : null,
        };
      }),
    );

  const searchCloud = (site: JiraSite, input: Parameters<JiraApi["Service"]["search"]>[0]) =>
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
        site,
      },
    ).pipe(
      Effect.map((page) => ({ issues: page.issues, nextPageToken: page.nextPageToken ?? null })),
    );

  const search: JiraApi["Service"]["search"] = (input) =>
    Effect.flatMap(storedSite("search"), (site) =>
      site.dataCenter ? searchDataCenter(site, input) : searchCloud(site, input),
    );

  const getIssue: JiraApi["Service"]["getIssue"] = (key) =>
    send("getIssue", Issue, {
      method: "GET",
      path: `/rest/api/3/issue/${encodeURIComponent(key)}`,
      query: {
        fields: [...ISSUE_FIELDS, "description", "issuetype"].join(","),
        expand: "transitions,changelog",
      },
    });

  const getComments: JiraApi["Service"]["getComments"] = (input) =>
    send("getComments", Schema.Struct({ comments: Schema.Array(Comment), total: Schema.Number }), {
      method: "GET",
      path: `/rest/api/3/issue/${encodeURIComponent(input.key)}/comment`,
      query: {
        startAt: input.startAt,
        maxResults: input.limit,
        orderBy: "-created",
        expand: "properties",
      },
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

  const IssueType = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    subtask: Schema.optional(Schema.Boolean),
  });

  const issueTypes: JiraApi["Service"]["issueTypes"] = (project) =>
    Effect.flatMap(storedSite("issueTypes"), (site) =>
      send("issueTypes", Schema.Struct({ issueTypes: Schema.Array(IssueType) }), {
        method: "GET",
        // A Data Center refuses its create metadata for some projects (400 on 11.3); the
        // project itself always lists its types.
        path: site.dataCenter
          ? `/rest/api/3/project/${encodeURIComponent(project)}`
          : `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`,
        ...(site.dataCenter ? {} : { query: { maxResults: PAGE } }),
        site,
      }),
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

  const SD_PROPERTY = "sd.public.comment";

  /** The JSON a comment write sends: the body, and a service desk's audience as its property. */
  const commentPayload = Effect.fn("JiraApi.commentPayload")(function* (
    operation: string,
    site: JiraSite,
    key: string,
    body: AdfNode | string,
    audience: IssueCommentAudience | undefined,
    extra: ReadonlyArray<JiraProperty>,
  ) {
    const issue = yield* send(
      operation,
      Schema.Struct({ fields: Schema.Struct({ project: Schema.optional(IssueProject) }) }),
      {
        method: "GET",
        path: `/rest/api/3/issue/${encodeURIComponent(key)}`,
        query: { fields: "project" },
        site,
      },
    );
    const serviceDesk = issue.fields.project?.projectTypeKey === "service_desk";
    if (!serviceDesk && audience === "internal") {
      return yield* fail(
        operation,
        "failed",
        `${key} is not in a Service Management project, so it has no internal notes.`,
      );
    }
    // A service desk comment is a reply the customer sees unless marked internal.
    const properties = [
      ...(serviceDesk ? [{ key: SD_PROPERTY, value: { internal: audience !== "public" } }] : []),
      ...(site.dataCenter ? [] : extra),
    ];
    return properties.length === 0 ? { body } : { body, properties };
  });

  const commentUrl = (key: string) => `/rest/api/3/issue/${encodeURIComponent(key)}/comment`;

  const addComment: JiraApi["Service"]["addComment"] = Effect.fn("JiraApi.addComment")(
    function* (key, body, audience, options) {
      const site = yield* storedSite("addComment");
      const payload = yield* commentPayload(
        "addComment",
        site,
        key,
        body,
        audience,
        options?.properties ?? [],
      );
      return yield* send("addComment", Schema.Struct({ id: Schema.String }), {
        method: "POST",
        path: commentUrl(key),
        body: payload,
        site,
      });
    },
  );

  const editComment: JiraApi["Service"]["editComment"] = Effect.fn("JiraApi.editComment")(
    function* (key, commentId, body, audience) {
      const site = yield* storedSite("editComment");
      const payload = yield* commentPayload("editComment", site, key, body, audience, []);
      yield* send("editComment", Schema.Unknown, {
        method: "PUT",
        path: `${commentUrl(key)}/${encodeURIComponent(commentId)}`,
        body: payload,
        site,
      });
    },
  );

  const toAgentComment = (site: JiraSite, comment: JiraComment): JiraAgentComment => ({
    id: comment.id,
    created: comment.created,
    updated: comment.updated ?? comment.created,
    author: comment.author ?? null,
    body: comment.body ?? null,
    text:
      site.dataCenter && typeof comment.body === "string"
        ? wikiToMarkdown(comment.body)
        : adfToMarkdown(comment.body),
    internal: isInternalNote(comment),
    mentions: mentionedIds(comment.body),
    properties: Object.fromEntries((comment.properties ?? []).map((p) => [p.key, p.value])),
  });

  const CommentPage = Schema.Struct({ comments: Schema.Array(Comment), total: Schema.Number });

  const getRecentComments: JiraApi["Service"]["getRecentComments"] = (key, limit) =>
    Effect.flatMap(storedSite("getRecentComments"), (site) =>
      send("getRecentComments", CommentPage, {
        method: "GET",
        path: commentUrl(key),
        query: { startAt: 0, maxResults: limit, orderBy: "-created", expand: "properties" },
        site,
      }).pipe(Effect.map((page) => page.comments.map((comment) => toAgentComment(site, comment)))),
    );

  /** Jira writes `+0200`; some runtimes only read `+02:00`. */
  const millis = (value: string | number) =>
    typeof value === "number" ? value : Date.parse(value.replace(/([+-]\d{2})(\d{2})$/u, "$1:$2"));

  const numeric = (value: string | number | undefined) => {
    const parsed = value === undefined ? Number.NaN : Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  /**
   * The entries of an oldest-first list that pass `isNew`, read from the newest page back so a
   * long history costs the pages after the cursor, not all of them.
   */
  const tail = Effect.fn("JiraApi.tail")(function* <A>(
    read: (
      startAt: number,
      maxResults: number,
    ) => Effect.Effect<
      { readonly values: ReadonlyArray<A>; readonly total: number },
      IssueTrackerError
    >,
    isNew: (entry: A) => boolean,
  ): Effect.fn.Return<
    { readonly values: ReadonlyArray<A>; readonly truncated: boolean },
    IssueTrackerError
  > {
    const first = yield* read(0, PAGE);
    if (first.total <= first.values.length) return { values: first.values, truncated: false };
    const pages: Array<ReadonlyArray<A>> = [];
    let end = first.total;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const start = Math.max(0, end - PAGE);
      const batch = yield* read(start, end - start);
      pages.unshift(batch.values);
      const oldest = batch.values[0];
      if (start === 0 || oldest === undefined || !isNew(oldest)) {
        return { values: pages.flat(), truncated: false };
      }
      end = start;
    }
    return { values: pages.flat(), truncated: true };
  });

  const gated = <A, E, R>(gate: Effect.Effect<void> | undefined, effect: Effect.Effect<A, E, R>) =>
    gate === undefined ? effect : Effect.andThen(gate, effect);

  const commentsSince: JiraApi["Service"]["commentsSince"] = (input) =>
    Effect.flatMap(storedSite("commentsSince"), (site) => {
      const afterId = numeric(input.afterId);
      const afterTime = input.createdAfter === undefined ? undefined : millis(input.createdAfter);
      const isNew = (comment: JiraComment) =>
        afterId !== undefined
          ? Number(comment.id) > afterId
          : afterTime === undefined || millis(comment.created) > afterTime;
      return tail(
        (startAt, maxResults) =>
          gated(
            input.gate,
            send("commentsSince", CommentPage, {
              method: "GET",
              path: commentUrl(input.key),
              query: { startAt, maxResults, orderBy: "created", expand: "properties" },
              site,
            }),
          ).pipe(Effect.map((page) => ({ values: page.comments, total: page.total }))),
        isNew,
      ).pipe(
        Effect.map((read) => ({
          comments: read.values.filter(isNew).map((comment) => toAgentComment(site, comment)),
          truncated: read.truncated,
        })),
      );
    });

  const changelogSince: JiraApi["Service"]["changelogSince"] = (input) =>
    Effect.flatMap(storedSite("changelogSince"), (site) => {
      const afterId = numeric(input.afterId);
      const afterTime = input.createdAfter === undefined ? undefined : millis(input.createdAfter);
      const isNew = (history: JiraHistory) =>
        afterId !== undefined
          ? Number(history.id) > afterId
          : afterTime === undefined || millis(history.created) > afterTime;
      const finish = (histories: ReadonlyArray<JiraHistory>, truncated: boolean) => ({
        histories: histories.filter(isNew),
        latestId: histories.at(-1)?.id ?? null,
        truncated,
      });
      if (site.dataCenter) {
        // Data Center has no changelog endpoint. The issue carries its history under
        // `expand=changelog`, and Data Center caps how much of it, so a very long history
        // can lose its oldest entries; the cursor only needs the newest.
        return gated(
          input.gate,
          send(
            "changelogSince",
            Schema.Struct({
              changelog: Schema.optional(Schema.Struct({ histories: Schema.Array(History) })),
            }),
            {
              method: "GET",
              path: `/rest/api/3/issue/${encodeURIComponent(input.key)}`,
              query: { fields: "updated", expand: "changelog" },
              site,
            },
          ),
        ).pipe(
          Effect.map((issue) =>
            finish(
              (issue.changelog?.histories ?? []).toSorted((a, b) => Number(a.id) - Number(b.id)),
              false,
            ),
          ),
        );
      }
      return tail(
        (startAt, maxResults) =>
          gated(
            input.gate,
            send(
              "changelogSince",
              Schema.Struct({ values: Schema.Array(History), total: Schema.Number }),
              {
                method: "GET",
                path: `/rest/api/3/issue/${encodeURIComponent(input.key)}/changelog`,
                query: { startAt, maxResults },
                site,
              },
            ),
          ),
        isNew,
      ).pipe(Effect.map((read) => finish(read.values, read.truncated)));
    });

  const propertyPath = (commentId: string, name: string) =>
    `/rest/api/3/comment/${encodeURIComponent(commentId)}/properties/${encodeURIComponent(name)}`;

  const setCommentProperty: JiraApi["Service"]["setCommentProperty"] = (
    _key,
    commentId,
    name,
    value,
  ) =>
    Effect.flatMap(storedSite("setCommentProperty"), (site) =>
      send("setCommentProperty", Schema.Unknown, {
        method: "PUT",
        path: propertyPath(commentId, name),
        body: value,
        site,
      }).pipe(
        Effect.as(true),
        // An older Data Center has no comment properties.
        Effect.catchIf(
          (error) => site.dataCenter && error.reason === "not-found",
          () => Effect.succeed(false),
        ),
      ),
    );

  const getCommentProperty: JiraApi["Service"]["getCommentProperty"] = (_key, commentId, name) =>
    send("getCommentProperty", Schema.Struct({ value: Schema.optional(Schema.Unknown) }), {
      method: "GET",
      path: propertyPath(commentId, name),
    }).pipe(
      Effect.map((property) => property.value),
      Effect.catchIf(
        (error) => error.reason === "not-found",
        () => Effect.undefined,
      ),
    );

  const hasGlobalAdmin: JiraApi["Service"]["hasGlobalAdmin"] = send(
    "hasGlobalAdmin",
    Schema.Struct({
      permissions: Schema.Record(Schema.String, Schema.Struct({ havePermission: Schema.Boolean })),
    }),
    { method: "GET", path: "/rest/api/3/mypermissions", query: { permissions: "ADMINISTER" } },
  ).pipe(Effect.map((answer) => answer.permissions["ADMINISTER"]?.havePermission === true));

  const categoryOf = (status: JiraStatus) => status.statusCategory?.key ?? null;

  const getAgentIssue: JiraApi["Service"]["getAgentIssue"] = (key) =>
    send("getAgentIssue", Issue, {
      method: "GET",
      path: `/rest/api/3/issue/${encodeURIComponent(key)}`,
      query: { fields: [...ISSUE_FIELDS, "creator"].join(","), expand: "transitions" },
    }).pipe(
      Effect.map((issue) => ({
        id: issue.id,
        key: issue.key,
        summary: issue.fields.summary,
        projectKey: issue.fields.project?.key ?? null,
        projectTypeKey: issue.fields.project?.projectTypeKey ?? null,
        labels: issue.fields.labels ?? [],
        assignee: issue.fields.assignee ?? null,
        reporter: issue.fields.reporter ?? null,
        creator: issue.fields.creator ?? null,
        status: { name: issue.fields.status.name, categoryKey: categoryOf(issue.fields.status) },
        transitions: (issue.transitions ?? []).map((transition) => ({
          id: transition.id,
          name: transition.name,
          to: { name: transition.to.name, categoryKey: categoryOf(transition.to) },
        })),
        created: issue.fields.created,
        updated: issue.fields.updated,
      })),
    );

  const WEBHOOKS = "/rest/webhooks/1.0/webhook";

  // The admin webhook API is not under /rest/api/, so there is no v3 to map. It takes the JQL
  // under `filters` on Cloud and Data Center alike; `jqlFilter` belongs to the app webhook API.
  const webhookBody = (input: JiraWebhookInput) => ({
    name: input.name,
    url: input.url,
    events: input.events,
    excludeBody: false,
    filters: { "issue-related-events-section": input.jql },
    ...(input.secret === undefined ? {} : { secret: input.secret }),
  });

  const registerWebhook: JiraApi["Service"]["registerWebhook"] = (input) =>
    send("registerWebhook", Schema.Struct({ self: Schema.String }), {
      method: "POST",
      path: WEBHOOKS,
      body: webhookBody(input),
    }).pipe(
      Effect.flatMap((created) => {
        const id = created.self
          .split("?")[0]
          ?.split("/")
          .findLast((part) => part.length > 0);
        return id === undefined
          ? Effect.fail(fail("registerWebhook", "failed", "Jira did not name the new webhook."))
          : Effect.succeed({ id });
      }),
    );

  const updateWebhook: JiraApi["Service"]["updateWebhook"] = (id, input) =>
    send("updateWebhook", Schema.Unknown, {
      method: "PUT",
      path: `${WEBHOOKS}/${encodeURIComponent(id)}`,
      body: webhookBody(input),
    }).pipe(Effect.asVoid);

  const deleteWebhook: JiraApi["Service"]["deleteWebhook"] = (id) =>
    send("deleteWebhook", Schema.Void, {
      method: "DELETE",
      path: `${WEBHOOKS}/${encodeURIComponent(id)}`,
    });

  /**
   * Data Center has no label catalogue. Its search box suggests a few labels from every project;
   * the labels this project's recent issues carry are the ones worth offering beside them.
   */
  const labelsDataCenter = (site: JiraSite, project: string) =>
    Effect.all(
      [
        send(
          "labels",
          Schema.Struct({ results: Schema.Array(Schema.Struct({ value: Schema.String })) }),
          {
            method: "GET",
            path: "/rest/api/3/jql/autocompletedata/suggestions",
            query: { fieldName: "labels" },
            site,
          },
        ),
        send(
          "labels",
          Schema.Struct({
            issues: Schema.Array(
              Schema.Struct({
                fields: Schema.Struct({
                  labels: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
                }),
              }),
            ),
          }),
          {
            method: "POST",
            path: "/rest/api/3/search",
            body: {
              jql: `project = "${project.replaceAll(/["\\]/g, "")}" AND labels is not EMPTY ORDER BY updated DESC`,
              maxResults: 1000,
              fields: ["labels"],
            },
            site,
          },
        ),
      ],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([suggested, used]) => ({
        names: [
          ...new Set([
            ...used.issues.flatMap((issue) => issue.fields.labels ?? []),
            ...suggested.results.map((label) => label.value),
          ]),
        ].toSorted((a, b) => a.localeCompare(b)),
        truncated: true,
      })),
    );

  const labels: JiraApi["Service"]["labels"] = (project) =>
    Effect.flatMap(storedSite("labels"), (site) =>
      site.dataCenter
        ? labelsDataCenter(site, project)
        : paged((startAt) =>
            send("labels", Schema.Struct({ values: Schema.Array(Schema.String) }), {
              method: "GET",
              path: "/rest/api/3/label",
              query: { startAt, maxResults: PAGE },
              site,
            }).pipe(Effect.map((page) => page.values)),
          ).pipe(Effect.map((page) => ({ names: page.items, truncated: page.truncated }))),
    );

  const assignable: JiraApi["Service"]["assignable"] = (project, filter) =>
    Effect.flatMap(storedSite("assignable"), (site) => {
      // Data Center searches names and usernames alike under `username`.
      const narrowed =
        filter === undefined
          ? {}
          : "query" in filter
            ? { [site.dataCenter ? "username" : "query"]: filter.query }
            : { [site.dataCenter ? "username" : "accountId"]: filter.userId };
      const page = (startAt: number, maxResults: number) =>
        send("assignable", Schema.Array(User), {
          method: "GET",
          path: "/rest/api/3/user/assignable/search",
          query: { project, startAt, maxResults, ...narrowed },
          site,
        });
      // Data Center (11.3) ignores `startAt` here and caps the answer at one page, so every
      // page would hold the same people. A full page means more exist; searching reaches them.
      if (site.dataCenter) {
        return page(0, PAGE).pipe(
          Effect.map((users) => ({ users, truncated: users.length >= PAGE })),
        );
      }
      // Jira drops users the caller may not see after paging, so a short page is not the last.
      return paged((startAt) => page(startAt, PAGE), true).pipe(
        Effect.map((found) => ({ users: found.items, truncated: found.truncated })),
      );
    });

  const findUsers: JiraApi["Service"]["findUsers"] = (query) =>
    Effect.flatMap(storedSite("findUsers"), (site) =>
      send("findUsers", Schema.Array(User), {
        method: "GET",
        path: "/rest/api/3/user/search",
        query: { [site.dataCenter ? "username" : "query"]: query, maxResults: 20 },
        site,
      }),
    );

  return JiraApi.of({
    origin: storedSite("origin").pipe(Effect.map((site) => site.origin)),
    dataCenter: storedSite("dataCenter").pipe(Effect.map((site) => site.dataCenter)),
    myself,
    projects,
    search,
    getIssue,
    getComments,
    permissions,
    issueTypes,
    createIssue,
    updateIssue,
    transition,
    addComment,
    editComment,
    getRecentComments,
    commentsSince,
    changelogSince,
    setCommentProperty,
    getCommentProperty,
    hasGlobalAdmin,
    getAgentIssue,
    registerWebhook,
    updateWebhook,
    deleteWebhook,
    labels,
    assignable,
    findUsers,
  });
});

export const layer = Layer.effect(JiraApi, make);
