/**
 * Jira Cloud uses REST v3 and Basic authentication. Data Center uses REST v2 and bearer tokens.
 */
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { type IssueCommentAudience, IssueTrackerKind } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { markdownToAdf } from "./adf.ts";

export const KIND = IssueTrackerKind.make("jira");
export const DATA_CENTER = "data-center";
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
    Schema.Struct({ accountId: Schema.String, ...UserProfile }),
    SchemaTransformation.transform({
      decode: ({ accountId, name, key, ...profile }) => ({
        ...profile,
        accountId: (accountId || name || key)!,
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
  const named = /^[a-z0-9-]+$/i.test(trimmed) ? `${trimmed}.atlassian.net` : trimmed;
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
    url.password !== ""
  )
    return null;
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

export function credentialWorkspace(credential: IssueTrackerCredential) {
  if (credential.fields["mode"] === DATA_CENTER) {
    const server = serverOrigin(credential.fields["server"] ?? "");
    const url = server === null ? null : URL.parse(server);
    return url === null ? undefined : `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  }
  return URL.parse(siteOrigin(credential.fields["site"] ?? "") ?? "")?.hostname;
}

const toSite = (operation: string, credential: IssueTrackerCredential) => {
  const mode = credential.fields["mode"];
  if (mode === DATA_CENTER) {
    const origin = serverOrigin(credential.fields["server"] ?? "");
    if (origin === null) {
      return Effect.fail(
        fail(
          operation,
          "unauthenticated",
          "Enter the Jira server URL, including https:// and any context path.",
        ),
      );
    }
    return Effect.succeed<JiraSite>({ mode, origin, token: credential.token });
  }
  if (mode !== undefined) {
    return Effect.fail(fail(operation, "unauthenticated", "Choose a Jira connection type."));
  }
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
  return Effect.succeed<JiraSite>({ mode: "cloud", origin, email, token: credential.token });
};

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
    /** The site issues are linked on. Fails when Jira is not connected. */
    readonly origin: Effect.Effect<string, IssueTrackerError>;
    readonly site: (operation: string) => Effect.Effect<JiraSite, IssueTrackerError>;
    /** Takes the credential so it can vet a new one before it is stored. */
    readonly myself: (
      credential?: IssueTrackerCredential,
      site?: JiraSite,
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
    readonly getIssue: (
      key: string,
      site?: JiraSite,
    ) => Effect.Effect<JiraIssue, IssueTrackerError>;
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
      site?: JiraSite,
    ) => Effect.Effect<
      { readonly comments: ReadonlyArray<JiraComment>; readonly total: number },
      IssueTrackerError
    >;
    /** Which of the named permissions the account holds on the issue. */
    readonly permissions: (
      key: string,
      names: ReadonlyArray<string>,
      site?: JiraSite,
    ) => Effect.Effect<Readonly<Record<string, boolean>>, IssueTrackerError>;
    readonly issueTypes: (
      project: string,
      site: JiraSite,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly id: string; readonly name: string; readonly subtask: boolean }>,
      IssueTrackerError
    >;
    readonly createIssue: (
      fields: IssueWriteFields,
      site: JiraSite,
    ) => Effect.Effect<{ readonly key: string }, IssueTrackerError>;
    readonly updateIssue: (
      key: string,
      fields: IssueWriteFields,
      site: JiraSite,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly transition: (key: string, id: string) => Effect.Effect<void, IssueTrackerError>;
    /** On a Service Management issue the comment is an internal note unless `audience` is public. */
    readonly addComment: (
      key: string,
      body: string,
      audience: IssueCommentAudience | undefined,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly labels: Effect.Effect<
      { readonly names: ReadonlyArray<string>; readonly truncated: boolean },
      IssueTrackerError
    >;
    readonly assignable: (
      target: AssignableTarget,
      filter?: { readonly query: string } | { readonly accountId: string },
      site?: JiraSite,
    ) => Effect.Effect<
      { readonly users: ReadonlyArray<JiraUser>; readonly truncated: boolean },
      IssueTrackerError
    >;
    /** People matching a name or email, for turning what a client sent into an account id. */
    readonly findUsers: (
      query: string,
      site?: JiraSite,
    ) => Effect.Effect<ReadonlyArray<JiraUser>, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-jira/server/JiraApi") {}

export const make = Effect.gen(function* () {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const ordinaryProjects = yield* Cache.make({
    lookup: (_key: string) => Effect.succeed(false),
    capacity: 256,
    timeToLive: "5 minutes",
  });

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
      readonly site?: JiraSite | undefined;
      readonly serviceDesk?: boolean;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "jira.operation": operation });
    const site = request.site ?? (yield* storedSite(operation));
    const cloud = site.mode === "cloud";
    const api = request.serviceDesk
      ? "/rest/servicedeskapi"
      : cloud
        ? "/rest/api/3"
        : "/rest/api/2";
    const base = HttpClientRequest.make(request.method)(`${site.origin}${api}${request.path}`, {
      urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)] as const],
      ),
    }).pipe(
      HttpClientRequest.acceptJson,
      site.mode === "cloud"
        ? HttpClientRequest.basicAuth(site.email, site.token)
        : HttpClientRequest.bearerToken(site.token),
    );
    const unreachable = (cause: unknown) =>
      fail(operation, "failed", "Jira could not be reached.", { cause });
    // The deadline covers the body too: a site can send its headers and then stall.
    return yield* Effect.gen(function* () {
      const execution = httpClient.execute(
        request.body === undefined
          ? base
          : base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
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
      if (!cloud && (response.headers["x-ausername"] === "anonymous" || isHtml(response))) {
        return yield* fail(
          operation,
          "unauthenticated",
          "Jira did not accept the personal access token.",
        );
      }
      const voidResult = schema.ast === Schema.Void.ast;
      if (cloud && voidResult && response.status !== 204 && isHtml(response)) {
        return yield* fail(
          operation,
          "unauthenticated",
          "Jira returned an HTML sign-in page. Check your Jira Cloud site URL and any sign-in proxy in front of it.",
        );
      }
      const decoded =
        voidResult || response.status === 204
          ? Schema.decodeUnknownEffect(schema)(undefined)
          : HttpClientResponse.schemaBodyJson(schema)(response);
      return yield* decoded.pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", "Jira returned an unexpected body.", { cause }),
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

  const getSite = (operation: string, credential?: IssueTrackerCredential) =>
    credential === undefined ? storedSite(operation) : toSite(operation, credential);

  const myself: JiraApi["Service"]["myself"] = Effect.fn("JiraApi.myself")(
    function* (credential, site) {
      return yield* send("myself", User, {
        method: "GET",
        path: "/myself",
        site: site ?? (yield* getSite("myself", credential)),
      });
    },
  );

  const projects: JiraApi["Service"]["projects"] = Effect.fn("JiraApi.projects")(
    function* (credential) {
      const site = yield* getSite("projects", credential);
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
    },
  );

  const search: JiraApi["Service"]["search"] = Effect.fn("JiraApi.search")(function* (input) {
    const site = yield* storedSite("search");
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
        { method: "POST", path: "/search", body: { ...body, startAt }, site },
      );
      const reached = page.startAt + page.issues.length;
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
    const projectKey = project?.key ?? key.slice(0, key.lastIndexOf("-"));
    const account = yield* IssueTrackerHost.IssueTrackerAccount;
    const cacheKey = JSON.stringify([account, site.mode, site.origin, projectKey]);
    let type = project?.projectTypeKey;
    if (type === undefined) {
      const lookup = yield* send("projectType", Schema.Struct({ projectTypeKey: Schema.String }), {
        method: "GET",
        path: `/project/${encodeURIComponent(projectKey)}`,
        site,
      }).pipe(Effect.result);
      if (lookup._tag === "Failure") {
        if (lookup.failure.reason === "rate-limited") return yield* lookup.failure;
        const ordinary = yield* Cache.getOption(ordinaryProjects, cacheKey);
        if (Option.getOrElse(ordinary, () => false)) return false;
        return yield* lookup.failure;
      }
      type = lookup.success.projectTypeKey;
    }
    switch (type) {
      case "software":
      case "business":
      case "product_discovery":
        yield* Cache.set(ordinaryProjects, cacheKey, true);
        return false;
      default:
        yield* Cache.invalidate(ordinaryProjects, cacheKey);
        return type === "service_desk" ? true : null;
    }
  });

  const getComments: JiraApi["Service"]["getComments"] = (input, site) =>
    send("getComments", Schema.Struct({ comments: Schema.Array(Comment), total: Schema.Number }), {
      method: "GET",
      path: `/issue/${encodeURIComponent(input.key)}/comment`,
      query: { startAt: input.startAt, maxResults: input.limit, orderBy: "-created" },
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

  const issueTypes: JiraApi["Service"]["issueTypes"] = Effect.fn("JiraApi.issueTypes")(
    function* (project, site) {
      const path = `/issue/createmeta/${encodeURIComponent(project)}/issuetypes`;
      if (site.mode === "cloud") {
        const answer = yield* send(
          "issueTypes",
          Schema.Struct({ issueTypes: Schema.Array(IssueType) }),
          {
            method: "GET",
            path,
            query: { maxResults: PAGE },
            site,
          },
        );
        return answer.issueTypes.map((type) => ({ ...type, subtask: type.subtask === true }));
      }
      const items = new Map<string, typeof IssueType.Type>();
      let startAt = 0;
      while (true) {
        const answer = yield* send(
          "issueTypes",
          Schema.Struct({
            startAt: Schema.optional(Schema.Number),
            values: Schema.Array(IssueType),
            total: Schema.Number,
          }),
          {
            method: "GET",
            path,
            query: { startAt, maxResults: PAGE },
            site,
          },
        );
        const next = (answer.startAt ?? startAt) + answer.values.length;
        if (next <= startAt) break;
        const previousSize = items.size;
        for (const type of answer.values) items.set(type.id, type);
        if (items.size === previousSize || next >= answer.total) break;
        startAt = next;
      }
      return [...items.values()].map((type) => ({ ...type, subtask: type.subtask === true }));
    },
  );

  const createIssue: JiraApi["Service"]["createIssue"] = Effect.fn("JiraApi.createIssue")(
    function* (fields, site) {
      return yield* send("createIssue", Schema.Struct({ key: Schema.String }), {
        method: "POST",
        path: "/issue",
        body: { fields: writeFields(site, fields) },
        site,
      });
    },
  );

  const updateIssue: JiraApi["Service"]["updateIssue"] = Effect.fn("JiraApi.updateIssue")(
    function* (key, fields, site) {
      const current = yield* storedSite("updateIssue");
      if (current.origin !== site.origin || current.mode !== site.mode) {
        return yield* fail(
          "updateIssue",
          "failed",
          "The connected Jira site changed. Reload the issue before updating it.",
        );
      }
      return yield* send("updateIssue", Schema.Void, {
        method: "PUT",
        path: `/issue/${encodeURIComponent(key)}`,
        body: { fields: writeFields(current, fields) },
        site: current,
      });
    },
  );

  const transition: JiraApi["Service"]["transition"] = (key, id) =>
    send("transition", Schema.Void, {
      method: "POST",
      path: `/issue/${encodeURIComponent(key)}/transitions`,
      body: { transition: { id } },
    });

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
      if (site.mode === DATA_CENTER && serviceDesk) {
        // The Service Management API sets visibility on creation.
        return yield* send("addComment", Schema.Void, {
          method: "POST",
          path: `/request/${encodeURIComponent(key)}/comment`,
          serviceDesk: true,
          body: { body, public: audience === "public" },
          site,
        });
      }
      const formatted = site.mode === "cloud" ? markdownToAdf(body) : body;
      // A service desk comment is a reply the customer sees unless marked internal.
      return yield* send("addComment", Schema.Void, {
        method: "POST",
        path: `${path}/comment`,
        body: serviceDesk
          ? {
              body: formatted,
              properties: [
                { key: "sd.public.comment", value: { internal: audience !== "public" } },
              ],
            }
          : { body: formatted },
        site,
      });
    },
  );

  const labels: JiraApi["Service"]["labels"] = Effect.gen(function* () {
    const site = yield* storedSite("labels");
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
    filter,
    snapshot,
  ) {
    const site = snapshot ?? (yield* storedSite("assignable"));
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
    function* (query, snapshot) {
      const site = snapshot ?? (yield* storedSite("findUsers"));
      return yield* send("findUsers", Schema.Array(User), {
        method: "GET",
        path: "/user/search",
        query:
          site.mode === "cloud" ? { query, maxResults: 20 } : { username: query, maxResults: 20 },
        site,
      });
    },
  );

  return JiraApi.of({
    origin: storedSite("origin").pipe(Effect.map((site) => site.origin)),
    site: storedSite,
    myself,
    projects,
    search,
    getIssue,
    commentAudiences,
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
  });
});

export const layer = Layer.effect(JiraApi, make);
