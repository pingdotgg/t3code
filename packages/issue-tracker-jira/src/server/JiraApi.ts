/**
 * Jira Cloud uses REST v3 and Basic authentication. Data Center uses REST v2 and bearer tokens.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  type IssueCommentAudience,
  IssueTrackerKind,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { hasUnwritableContent, markdownToAdf } from "./adf.ts";

export const KIND = IssueTrackerKind.make("jira");
export const DATA_CENTER = "data-center";
export const CLOUD_DOMAIN = "atlassian.net";
const REQUEST_TIMEOUT = "30 seconds";
const PAGE = 100;
/** Pages read of a list that only feeds a picker; past it the list is reported truncated. */
const MAX_PAGES = 5;

const UserProfile = {
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  emailAddress: Schema.optional(Schema.NullOr(Schema.String)),
  accountType: Schema.optional(Schema.NullOr(Schema.String)),
  avatarUrls: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
};

const User = Schema.Struct({
  accountId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  ...UserProfile,
}).pipe(
  Schema.check(Schema.makeFilter((user) => Boolean(user.accountId || user.name || user.key))),
  Schema.decodeTo(
    Schema.Struct({ accountId: Schema.String, login: Schema.String, ...UserProfile }),
    SchemaTransformation.transform({
      decode: ({ accountId, name, key, ...profile }) => ({
        ...profile,
        accountId: (accountId || name || key)!,
        login: accountId ? profile.displayName?.trim() || accountId : (name || key)!,
      }),
      encode: (user) => user,
    }),
  ),
);
export type JiraUser = typeof User.Type;

const Status = Schema.Struct({
  name: Schema.String,
  statusCategory: Schema.optional(Schema.NullOr(Schema.Struct({ key: Schema.String }))),
});
export type JiraStatus = typeof Status.Type;

const Resolution = Schema.Union([
  Schema.Struct({ id: Schema.NonEmptyString }),
  Schema.Struct({ name: Schema.NonEmptyString }),
]);
const singleResolution = Schema.decodeUnknownOption(Schema.Tuple([Resolution]));

const Transition = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  to: Status,
  fields: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        required: Schema.optional(Schema.Boolean),
        hasDefaultValue: Schema.optional(Schema.Boolean),
        name: Schema.optional(Schema.String),
        allowedValues: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
});
const Workflow = Schema.Struct({
  fields: Schema.Struct({ status: Status }),
  transitions: Schema.optional(Schema.Array(Transition)),
});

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

// Both the Jira and Service Management comment APIs return an id. A 204 has no body.
const CreatedComment = Schema.UndefinedOr(Schema.Struct({ id: TrimmedNonEmptyString }));

const Comment = Schema.Struct({
  id: Schema.String,
  author: Schema.optional(Schema.NullOr(User)),
  body: Schema.optional(Schema.Unknown),
  created: Schema.String,
  /** False on a Service Management internal note. */
  jsdPublic: Schema.optional(Schema.NullOr(Schema.Boolean)),
  properties: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          key: Schema.String,
          value: Schema.Unknown,
        }),
      ),
    ),
  ),
});
export type JiraComment = typeof Comment.Type;

const Project = Schema.Struct({ key: Schema.String, name: Schema.String });
const IssueType = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  subtask: Schema.optional(Schema.Boolean),
});

const CloudIssueTypes = Schema.Struct({ issueTypes: Schema.Array(IssueType) });
const DataCenterIssueTypes = Schema.Struct({
  startAt: Schema.optional(Schema.Number),
  values: Schema.Array(IssueType),
  total: Schema.Number,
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

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({
    errorMessages: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    errors: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
    message: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

export type JiraSite =
  | {
      readonly mode: "cloud";
      readonly origin: string;
      readonly email: string;
      readonly token: string;
    }
  | { readonly mode: typeof DATA_CENTER; readonly origin: string; readonly token: string };

type IssueWriteFields = Readonly<Record<string, unknown>> & {
  readonly description?: string;
  readonly assignee?: string | null;
};

function writeFields(site: JiraSite, { description, assignee, ...fields }: IssueWriteFields) {
  const cloud = site.mode === "cloud";
  return {
    ...fields,
    ...(description === undefined
      ? {}
      : { description: cloud ? markdownToAdf(description) : description }),
    ...(assignee === undefined
      ? {}
      : {
          assignee: cloud
            ? assignee === null
              ? null
              : { accountId: assignee }
            : { name: assignee },
        }),
  };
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
function siteOrigin(site: string): string | null {
  const trimmed = site.trim();
  const named = /^[a-z0-9-]+$/i.test(trimmed) ? `${trimmed}.${CLOUD_DOMAIN}` : trimmed;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(named) ? named : `https://${named}`);
  return url === null || url.protocol !== "https:" || !url.hostname.includes(".")
    ? null
    : url.origin;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function serverOrigin(server: string): string | null {
  const url = URL.parse(server.trim());
  if (
    url === null ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    return null;
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

const toSite = Effect.fn("JiraApi.toSite")(function* (
  operation: string,
  { fields, token }: IssueTrackerCredential,
): Effect.fn.Return<JiraSite, IssueTrackerError> {
  const mode = fields["mode"];
  if (mode === DATA_CENTER) {
    const origin = serverOrigin(fields["server"] ?? "");
    if (origin === null) {
      return yield* fail(
        operation,
        "unauthenticated",
        "Enter the Jira server URL, including https:// and any context path. Leave out credentials, query parameters and fragments.",
      );
    }
    return { mode, origin, token };
  }
  if (mode !== undefined) {
    return yield* fail(operation, "unauthenticated", "Choose a Jira connection type.");
  }
  const origin = siteOrigin(fields["site"] ?? "");
  const email = fields["email"]?.trim() ?? "";
  if (origin === null) {
    return yield* fail(
      operation,
      "unauthenticated",
      "Enter the Jira site as yourteam.atlassian.net.",
    );
  }
  if (!email) return yield* fail(operation, "unauthenticated", "Enter the Jira account's email.");
  return { mode: "cloud", origin, email, token };
});

function retryAt(value: string | undefined, now: number): number | undefined {
  const seconds = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(seconds) ? now + seconds * 1_000 : undefined;
}

const isHtml = (response: HttpClientResponse.HttpClientResponse) =>
  /^text\/html(?:\s*;|$)/i.test(response.headers["content-type"] ?? "");

type Query = Readonly<Record<string, string | number | undefined>>;
export interface AssignableTarget {
  readonly project: string;
  readonly issueKey?: string | undefined;
}

export class JiraApi extends Context.Service<
  JiraApi,
  {
    readonly site: (operation: string) => Effect.Effect<JiraSite, IssueTrackerError>;
    readonly probeCredential: StandaloneIssueTrackerApi["probeCredential"];
    readonly myself: (site: JiraSite) => Effect.Effect<JiraUser, IssueTrackerError>;
    readonly search: (
      site: JiraSite,
      input: {
        readonly jql: string;
        readonly limit: number;
        readonly pageToken?: string | undefined;
      },
    ) => Effect.Effect<
      { readonly issues: ReadonlyArray<JiraIssue>; readonly nextPageToken: string | null },
      IssueTrackerError
    >;
    /** With the description, the transitions the account may make, and the change history. */
    readonly getIssue: (key: string, site: JiraSite) => Effect.Effect<JiraIssue, IssueTrackerError>;
    readonly commentAudiences: (
      key: string,
      project: typeof IssueProject.Type | undefined,
      site: JiraSite,
    ) => Effect.Effect<boolean | null, IssueTrackerError>;
    /** Newest first, `startAt` counting from the newest. */
    readonly getComments: (
      input: {
        readonly key: string;
        readonly startAt: number;
        readonly limit: number;
      },
      site: JiraSite,
    ) => Effect.Effect<
      { readonly comments: ReadonlyArray<JiraComment>; readonly total: number },
      IssueTrackerError
    >;
    /** Which of the named permissions the account holds on the issue. */
    readonly permissions: (
      key: string,
      names: ReadonlyArray<string>,
      site: JiraSite,
    ) => Effect.Effect<Readonly<Record<string, boolean>>, IssueTrackerError>;
    readonly issueType: (
      project: string,
      site: JiraSite,
    ) => Effect.Effect<string, IssueTrackerError>;
    readonly createIssue: (
      fields: IssueWriteFields,
      site: JiraSite,
    ) => Effect.Effect<{ readonly key: string }, IssueTrackerError>;
    readonly updateIssue: (
      key: string,
      fields: IssueWriteFields,
      site: JiraSite,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly transition: (key: string, state: string) => Effect.Effect<void, IssueTrackerError>;
    /** On a Service Management issue the comment is an internal note unless `audience` is public. */
    readonly addComment: (
      key: string,
      body: string,
      audience: IssueCommentAudience | undefined,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly labels: (
      site: JiraSite,
    ) => Effect.Effect<
      { readonly names: ReadonlyArray<string>; readonly truncated: boolean },
      IssueTrackerError
    >;
    readonly assignable: (
      target: AssignableTarget,
      site: JiraSite,
      filter?: { readonly query: string } | { readonly accountId: string },
    ) => Effect.Effect<
      { readonly users: ReadonlyArray<JiraUser>; readonly truncated: boolean },
      IssueTrackerError
    >;
    /** People matching a name or email, for turning what a client sent into an account id. */
    readonly findUsers: (
      query: string,
      site: JiraSite,
    ) => Effect.Effect<ReadonlyArray<JiraUser>, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-jira/server/JiraApi") {}

export const make = Effect.gen(function* () {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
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

  const refusal = Effect.fn("JiraApi.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
    mode: JiraSite["mode"],
  ): Effect.fn.Return<never, IssueTrackerError> {
    if (mode === DATA_CENTER && response.status >= 300 && response.status < 400) {
      return yield* fail(
        operation,
        "unauthenticated",
        "Jira redirected the request. Check the Jira server URL and any sign-in proxy in front of it.",
      );
    }
    if (
      mode === DATA_CENTER &&
      response.status === 403 &&
      /^(?:AUTHENTICATION_DENIED|AUTHENTICATED_FAILED)$/i.test(
        response.headers["x-seraph-loginreason"] ?? "",
      )
    ) {
      return yield* fail(
        operation,
        "unauthenticated",
        "Jira blocked sign-in. Sign in to Jira in a browser and try again.",
      );
    }
    if (response.status === 401) {
      if (isHtml(response)) {
        return yield* fail(
          operation,
          "unauthenticated",
          mode === "cloud"
            ? "Jira returned an HTML authentication error (HTTP 401). Check your Jira Cloud site URL and any sign-in proxy in front of it."
            : "Jira returned an HTML authentication error (HTTP 401). Check your Jira server URL and any sign-in proxy in front of it.",
        );
      }
      return yield* fail(
        operation,
        "unauthenticated",
        mode === "cloud"
          ? "Jira rejected the email or API token."
          : "Jira rejected the personal access token.",
      );
    }
    if (response.status === 429) {
      const now = yield* Clock.currentTimeMillis;
      return yield* fail(operation, "rate-limited", "Jira's rate limit was reached.", {
        retryAt: retryAt(response.headers["retry-after"], now),
      });
    }
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const said = Option.match(decodeErrorBody(body), {
      onNone: () => undefined,
      onSome: (error) =>
        [...(error.errorMessages ?? []), ...Object.values(error.errors ?? {}), error.message]
          .find((message) => message != null && message.trim().length > 0)
          ?.trim(),
    });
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
      readonly method: "GET" | "POST" | "PUT";
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      readonly site: JiraSite;
      readonly serviceDesk?: boolean;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "jira.operation": operation });
    const { site } = request;
    const cloud = site.mode === "cloud";
    const api = request.serviceDesk
      ? "/rest/servicedeskapi"
      : cloud
        ? "/rest/api/3"
        : "/rest/api/2";
    const versionProbe = request.path === "/serverInfo";
    const base = HttpClientRequest.make(request.method)(`${site.origin}${api}${request.path}`, {
      urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)] as const],
      ),
    }).pipe(HttpClientRequest.acceptJson);
    const authenticated = versionProbe
      ? base
      : site.mode === "cloud"
        ? HttpClientRequest.basicAuth(base, site.email, site.token)
        : HttpClientRequest.bearerToken(base, site.token);
    const unconfirmed =
      schema.ast === CreatedComment.ast
        ? "Jira did not confirm the comment. Check the issue before trying again."
        : undefined;
    const unreachable = (cause: unknown) =>
      fail(operation, "failed", unconfirmed ?? "Jira could not be reached.", { cause });
    // The deadline covers the body too: a site can send its headers and then stall.
    return yield* Effect.gen(function* () {
      const execution = httpClient.execute(
        request.body === undefined
          ? authenticated
          : authenticated.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
      );
      // Keep a Data Center token on the configured server, including across context paths.
      const response = yield* (
        cloud
          ? execution
          : execution.pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            )
      ).pipe(Effect.mapError(unreachable));
      if (response.status < 200 || response.status >= 300) {
        return yield* refusal(operation, response, site.mode);
      }
      if (
        !cloud &&
        !versionProbe &&
        (response.headers["x-ausername"] === "anonymous" || isHtml(response))
      ) {
        return yield* fail(
          operation,
          "unauthenticated",
          "Jira did not accept the personal access token.",
        );
      }
      if (cloud && response.status !== 204 && isHtml(response)) {
        return yield* fail(
          operation,
          "unauthenticated",
          "Jira returned an HTML sign-in page. Check your Jira Cloud site URL and any sign-in proxy in front of it.",
        );
      }
      // Only a 204 can stand in for the created comment. An empty 200 decodes to JSON null.
      const body =
        schema.ast === Schema.Void.ast || response.status === 204 ? Effect.void : response.json;
      return yield* body.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError((cause) =>
          fail(operation, "failed", unconfirmed ?? "Jira returned an unexpected body.", { cause }),
        ),
      );
    }).pipe(
      Effect.scoped,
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

  const myself: JiraApi["Service"]["myself"] = (site) =>
    send("myself", User, { method: "GET", path: "/myself", site });

  const projects = Effect.fn("JiraApi.projects")(function* (site: JiraSite) {
    if (site.mode === DATA_CENTER) {
      return yield* send("projects", Schema.Array(Project), {
        method: "GET",
        path: "/project",
        site,
      });
    }
    const page = yield* paged((startAt) =>
      send("projects", Schema.Struct({ values: Schema.Array(Project) }), {
        method: "GET",
        path: "/project/search",
        query: { startAt, maxResults: PAGE, orderBy: "name" },
        site,
      }).pipe(Effect.map((answer) => answer.values)),
    );
    return page.items;
  });

  const probeCredential: JiraApi["Service"]["probeCredential"] = Effect.fn(
    "JiraApi.probeCredential",
  )(function* (credential) {
    const site = yield* toSite("probeCredential", credential);
    const probe = yield* Effect.all([myself(site), projects(site)], { concurrency: 2 }).pipe(
      Effect.result,
    );
    if (probe._tag === "Failure") {
      if (site.mode !== DATA_CENTER || probe.failure.reason !== "unauthenticated")
        return yield* probe.failure;
      // Only a rejected connection needs a version check. Proxies may hide this endpoint.
      const info = yield* send(
        "serverInfo",
        Schema.Struct({ versionNumbers: Schema.Array(Schema.Number) }),
        { method: "GET", path: "/serverInfo", site },
      ).pipe(Effect.orElseSucceed(() => null));
      const [major, minor] = info?.versionNumbers ?? [];
      if (
        major !== undefined &&
        (major < 8 || (major === 8 && minor !== undefined && minor < 14))
      ) {
        return yield* fail(
          "probeCredential",
          "unauthenticated",
          "Personal access tokens require Jira Data Center or Server 8.14 or later.",
        );
      }
      return yield* probe.failure;
    }
    const [me, scopes] = probe.success;
    return {
      account: me.displayName?.trim() || me.emailAddress?.trim() || me.accountId,
      workspace:
        site.mode === DATA_CENTER
          ? site.origin.replace(/^https?:\/\//u, "")
          : new URL(site.origin).hostname,
      scopes: scopes.filter((project) => project.key.trim() && project.name.trim()),
    };
  });

  const search: JiraApi["Service"]["search"] = Effect.fn("JiraApi.search")(function* (site, input) {
    const body = { jql: input.jql, maxResults: input.limit, fields: ISSUE_FIELDS };
    if (site.mode === DATA_CENTER) {
      const offset = Number(input.pageToken ?? 0);
      const startAt = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
      const page = yield* send(
        "search",
        Schema.Struct({
          startAt: Schema.Number,
          total: Schema.Number,
          issues: Schema.Array(Issue),
        }),
        { method: "POST", path: "/search", body: { ...body, startAt, validateQuery: false }, site },
      );
      if (page.startAt !== startAt) {
        return yield* fail(
          "search",
          "failed",
          "Jira returned a different page of issues than requested.",
        );
      }
      const reached = startAt + page.issues.length;
      return {
        issues: page.issues,
        nextPageToken: page.issues.length > 0 && reached < page.total ? String(reached) : null,
      };
    }
    const page = yield* send(
      "search",
      Schema.Struct({
        issues: Schema.Array(Issue),
        nextPageToken: Schema.optional(Schema.NullOr(Schema.String)),
      }),
      {
        method: "POST",
        path: "/search/jql",
        body: {
          ...body,
          ...(input.pageToken === undefined ? {} : { nextPageToken: input.pageToken }),
        },
        site,
      },
    );
    return { issues: page.issues, nextPageToken: page.nextPageToken ?? null };
  });

  const getIssue: JiraApi["Service"]["getIssue"] = (key, site) =>
    send("getIssue", Issue, {
      method: "GET",
      path: `/issue/${encodeURIComponent(key)}`,
      query: {
        fields: [...ISSUE_FIELDS, "description"].join(","),
        expand: "transitions,changelog",
      },
      site,
    });

  const commentAudiences: JiraApi["Service"]["commentAudiences"] = Effect.fn(
    "JiraApi.commentAudiences",
  )(function* (key, project, site) {
    // A project key can be reused. A stale classification could make an internal note public.
    let type = project?.projectTypeKey;
    if (type === undefined) {
      const projectKey = project?.key ?? key.slice(0, key.lastIndexOf("-"));
      const lookup = yield* send("projectType", Schema.Struct({ projectTypeKey: Schema.String }), {
        method: "GET",
        path: `/project/${encodeURIComponent(projectKey)}`,
        site,
      });
      type = lookup.projectTypeKey;
    }
    if (type === "service_desk") return true;
    if (type === "software" || type === "business" || type === "product_discovery") return false;
    return null;
  });

  const getComments: JiraApi["Service"]["getComments"] = (input, site) =>
    send("getComments", Schema.Struct({ comments: Schema.Array(Comment), total: Schema.Number }), {
      method: "GET",
      path: `/issue/${encodeURIComponent(input.key)}/comment`,
      query: {
        startAt: input.startAt,
        maxResults: input.limit,
        orderBy: "-created",
        expand: site.mode === DATA_CENTER ? "properties" : undefined,
      },
      site,
    });

  const permissions: JiraApi["Service"]["permissions"] = (key, names, site) =>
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
        path: "/mypermissions",
        query: { issueKey: key, permissions: names.join(",") },
        site,
      },
    ).pipe(
      Effect.map((answer) =>
        Object.fromEntries(
          names.map((name) => [name, answer.permissions[name]?.havePermission === true]),
        ),
      ),
    );

  const issueType: JiraApi["Service"]["issueType"] = Effect.fn("JiraApi.issueType")(
    function* (project, site) {
      const path = `/issue/createmeta/${encodeURIComponent(project)}/issuetypes`;
      const seen = new Set<string>();
      let fallback: string | undefined;
      let startAt = 0;
      while (true) {
        const page = yield* send(
          "issueTypes",
          site.mode === "cloud" ? CloudIssueTypes : DataCenterIssueTypes,
          {
            method: "GET",
            path,
            query: { startAt, maxResults: PAGE },
            site,
          },
        );
        const previous = seen.size;
        for (const type of "values" in page ? page.values : page.issueTypes) {
          seen.add(type.id);
          if (type.subtask) continue;
          if (type.name === "Task") return type.id;
          fallback ??= type.id;
        }
        // Data Center can cap the page size or repeat a page despite a larger total.
        if (!("values" in page) || seen.size === previous) break;
        const next = (page.startAt ?? startAt) + page.values.length;
        if (next <= startAt || next >= page.total) break;
        startAt = next;
      }
      if (fallback !== undefined) return fallback;
      return yield* fail(
        "create",
        "failed",
        `Jira project ${project} has no issue type this account can create.`,
      );
    },
  );

  const createIssue: JiraApi["Service"]["createIssue"] = (fields, site) =>
    send("createIssue", Schema.Struct({ key: Schema.String }), {
      method: "POST",
      path: "/issue",
      body: { fields: writeFields(site, fields) },
      site,
    });

  const updateIssue: JiraApi["Service"]["updateIssue"] = Effect.fn("JiraApi.updateIssue")(
    function* (key, fields, site) {
      const path = `/issue/${encodeURIComponent(key)}`;
      if (fields.description !== undefined) {
        const issue = yield* send(
          "updateIssue",
          Schema.Struct({
            fields: Schema.Struct({ description: Schema.optional(Schema.Unknown) }),
          }),
          { method: "GET", path, query: { fields: "description" }, site },
        );
        if (hasUnwritableContent(issue.fields.description)) {
          return yield* fail(
            "update",
            "failed",
            "This description holds formatting Markdown cannot keep, such as attachments, mentions, panels or colored text. Edit it in Jira.",
          );
        }
      }
      const current = yield* storedSite("updateIssue");
      if (current.origin !== site.origin || current.mode !== site.mode) {
        return yield* fail(
          "updateIssue",
          "failed",
          "The connected Jira site changed. Reload the issue before updating it.",
        );
      }
      if (
        current.token !== site.token ||
        (current.mode === "cloud" && site.mode === "cloud" && current.email !== site.email)
      ) {
        const [before, after] = yield* Effect.all([myself(site), myself(current)], {
          concurrency: 2,
        });
        if (before.accountId !== after.accountId) {
          return yield* fail(
            "updateIssue",
            "failed",
            "The connected Jira account changed. Reload the issue before updating it.",
          );
        }
      }
      return yield* send("updateIssue", Schema.Void, {
        method: "PUT",
        path,
        body: { fields: writeFields(current, fields) },
        site: current,
      });
    },
  );

  const transition: JiraApi["Service"]["transition"] = Effect.fn("JiraApi.transition")(
    function* (key, state) {
      const site = yield* storedSite("setState");
      const path = `/issue/${encodeURIComponent(key)}`;
      const issue = yield* send("setState", Workflow, {
        method: "GET",
        path,
        query: {
          fields: "status",
          expand: site.mode === DATA_CENTER ? "transitions,transitions.fields" : "transitions",
        },
        site,
      });
      const status = issue.fields.status.name;
      if (status === state) return;
      let transitions = issue.transitions ?? [];
      // Some Server versions only include screen fields on the transitions endpoint.
      if (
        site.mode === DATA_CENTER &&
        (!issue.transitions || transitions.some((move) => !move.fields))
      ) {
        const result = yield* send(
          "setState",
          Schema.Struct({ transitions: Schema.Array(Transition) }),
          {
            method: "GET",
            path: `${path}/transitions`,
            query: { expand: "transitions.fields" },
            site,
          },
        );
        transitions = result.transitions;
      }
      // The picker sends a destination. A move of the same name may lead elsewhere.
      const reaching = transitions.filter((move) => move.to.name === state);
      const candidates = reaching.length === 0 ? transitions : reaching;
      const wanted =
        reaching.length === 1 ? reaching[0] : candidates.find((move) => move.name === state);
      if (wanted === undefined && reaching.length > 1) {
        return yield* fail(
          "setState",
          "failed",
          `Several moves reach "${state}": ${reaching.map((move) => `"${move.name}"`).join(", ")}. Name the move to make.`,
        );
      }
      if (wanted === undefined) {
        return yield* fail(
          "setState",
          "failed",
          `This issue's workflow has no move to "${state}" from "${status}".`,
        );
      }
      let resolution;
      for (const [field, spec] of Object.entries(wanted.fields ?? {})) {
        if (!spec.required || spec.hasDefaultValue) continue;
        // The order of allowed resolutions is not a default. Never guess how an issue was closed.
        const only = field === "resolution" ? singleResolution(spec.allowedValues) : Option.none();
        if (Option.isNone(only)) {
          return yield* fail(
            "setState",
            "failed",
            `Moving to "${wanted.to.name}" requires a choice for ${spec.name ?? field}. Complete this move in Jira.`,
          );
        }
        resolution = only.value[0];
      }
      return yield* send("transition", Schema.Void, {
        method: "POST",
        path: `${path}/transitions`,
        body: {
          transition: { id: wanted.id },
          ...(resolution === undefined ? {} : { fields: { resolution } }),
        },
        site,
      });
    },
  );

  const addComment: JiraApi["Service"]["addComment"] = Effect.fn("JiraApi.addComment")(
    function* (key, body, audience) {
      const site = yield* storedSite("addComment");
      const path = `/issue/${encodeURIComponent(key)}`;
      const issue = yield* send(
        "addComment",
        Schema.Struct({
          key: Schema.String,
          fields: Schema.Struct({ project: Schema.optional(IssueProject) }),
        }),
        {
          method: "GET",
          path,
          query: { fields: "project" },
          site,
        },
      );
      const unknownAudience = (cause?: IssueTrackerError) =>
        fail(
          "addComment",
          "failed",
          "Jira could not determine who can see comments on this issue. Reload the issue and try again.",
          { cause },
        );
      const serviceDesk = yield* commentAudiences(issue.key, issue.fields.project, site).pipe(
        Effect.mapError((error) =>
          error.reason === "rate-limited" ? error : unknownAudience(error),
        ),
      );
      if (serviceDesk === null) return yield* unknownAudience();
      if (!serviceDesk && audience === "internal") {
        return yield* fail(
          "addComment",
          "failed",
          `${key} is not in a Service Management project, so it has no internal notes.`,
        );
      }
      const requestApi = site.mode === DATA_CENTER && serviceDesk;
      const formatted = site.mode === "cloud" ? markdownToAdf(body) : body;
      const isPublic = audience === "public";
      yield* send("addComment", CreatedComment, {
        method: "POST",
        path: requestApi ? `/request/${encodeURIComponent(key)}/comment` : `${path}/comment`,
        serviceDesk: requestApi,
        body: requestApi
          ? { body, public: isPublic }
          : {
              body: formatted,
              ...(serviceDesk
                ? { properties: [{ key: "sd.public.comment", value: { internal: !isPublic } }] }
                : {}),
            },
        site,
      });
    },
  );

  const labels: JiraApi["Service"]["labels"] = Effect.fn("JiraApi.labels")(function* (site) {
    if (site.mode === DATA_CENTER) {
      const answer = yield* send(
        "labels",
        Schema.Struct({
          results: Schema.optional(Schema.Array(Schema.Struct({ value: Schema.String }))),
        }),
        {
          method: "GET",
          path: "/jql/autocompletedata/suggestions",
          query: { fieldName: "labels", fieldValue: "" },
          site,
        },
      );
      return { names: (answer.results ?? []).map(({ value }) => value), truncated: true };
    }
    const page = yield* paged((startAt) =>
      send("labels", Schema.Struct({ values: Schema.Array(Schema.String) }), {
        method: "GET",
        path: "/label",
        query: { startAt, maxResults: PAGE },
        site,
      }).pipe(Effect.map((answer) => answer.values)),
    );
    return { names: page.items, truncated: page.truncated };
  });

  const assignable: JiraApi["Service"]["assignable"] = Effect.fn("JiraApi.assignable")(function* (
    { project, issueKey },
    site,
    filter,
  ) {
    const path = "/user/assignable/search";
    if (site.mode === DATA_CENTER) {
      const users = yield* send("assignable", Schema.Array(User), {
        method: "GET",
        path,
        query: {
          ...(issueKey === undefined ? { project } : { issueKey }),
          username: filter === undefined ? "" : "query" in filter ? filter.query : filter.accountId,
          maxResults: PAGE,
        },
        site,
      });
      return { users, truncated: users.length >= PAGE };
    }
    const page = yield* paged(
      (startAt) =>
        send("assignable", Schema.Array(User), {
          method: "GET",
          path,
          query: { project, startAt, maxResults: PAGE, ...filter },
          site,
        }),
      // Jira drops users the caller may not see after paging, so a short page is not the last.
      true,
    );
    return { users: page.items, truncated: page.truncated };
  });

  const findUsers: JiraApi["Service"]["findUsers"] = Effect.fn("JiraApi.findUsers")(
    function* (query, site) {
      return yield* send("findUsers", Schema.Array(User), {
        method: "GET",
        path: "/user/search",
        query: { query, maxResults: 20 },
        site,
      });
    },
  );

  return JiraApi.of({
    site: storedSite,
    myself,
    probeCredential,
    search,
    getIssue,
    commentAudiences,
    getComments,
    permissions,
    issueType,
    createIssue,
    updateIssue,
    transition,
    addComment,
    labels,
    assignable,
    findUsers,
  });
});

export const layer = Layer.effect(JiraApi, make);
