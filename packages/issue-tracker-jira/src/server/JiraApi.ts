/**
 * Jira's REST API: Cloud (v3, basic auth), or Data Center (v2, bearer, no redirect followed) when
 * the account was saved as one. Data Center's answers are read into Cloud's shapes.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  ISSUE_TRACKER_CONNECTION_TYPE,
  type IssueCommentAudience,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

export const KIND = IssueTrackerKind.make("jira");
const REQUEST_TIMEOUT = "30 seconds";
const PAGE = 100;
/** Pages read of a list that only feeds a picker; past it the list is reported truncated. */
const MAX_PAGES = 5;
const MAX_DETAIL = 300;
/** Data Center answers a redirect to be read, never followed: the token stays on its server. */
const NO_REDIRECT: RequestInit = { redirect: "manual" };

const UserProfile = {
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  emailAddress: Schema.optional(Schema.NullOr(Schema.String)),
  accountType: Schema.optional(Schema.NullOr(Schema.String)),
  avatarUrls: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
};

/** Cloud names a person by `accountId`; Data Center by login (`name`), or `key` on old accounts. */
const User = Schema.Struct({
  accountId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  ...UserProfile,
}).pipe(
  Schema.check(
    Schema.makeFilter((user) => (user.accountId ?? user.name ?? user.key) !== undefined),
  ),
  Schema.decodeTo(
    Schema.Struct({ accountId: Schema.String, ...UserProfile }),
    SchemaTransformation.transform({
      decode: ({ accountId, name, key, ...profile }) => ({
        ...profile,
        accountId: (accountId ?? name ?? key)!,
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

const TransitionField = Schema.Struct({
  required: Schema.optional(Schema.Boolean),
  hasDefaultValue: Schema.optional(Schema.Boolean),
  // Jira's untyped `List<Object>`: any field on the screen, plugins' included, may send null,
  // strings or objects here, so only a name that is a string is read, by `allowedNames`.
  allowedValues: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});
export type JiraTransitionField = typeof TransitionField.Type;

/** The names among a transition field's allowed values; values that carry none are skipped. */
export function allowedNames(field: JiraTransitionField): ReadonlyArray<string> {
  return (field.allowedValues ?? []).flatMap((value) =>
    typeof value === "object" && value !== null && "name" in value && typeof value.name === "string"
      ? [value.name]
      : [],
  );
}

const Transition = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  to: Status,
  /** What the move asks for; only read with `expand=transitions.fields`. */
  fields: Schema.optional(Schema.Record(Schema.String, TransitionField)),
});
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
    resolution: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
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
    Schema.NullOr(Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown }))),
  ),
});
export type JiraComment = typeof Comment.Type;

const ISSUE_FIELDS = [
  "summary",
  "status",
  "project",
  "reporter",
  "assignee",
  "labels",
  "created",
  "updated",
  "resolution",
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

const ServerInfo = Schema.Struct({
  version: Schema.optional(Schema.String),
  versionNumbers: Schema.Array(Schema.Number),
});

/** Personal access tokens arrived in Jira 8.14. */
const MIN_DATA_CENTER: readonly [number, number] = [8, 14];

const belowMinimum = ([major = 0, minor = 0]: ReadonlyArray<number>) =>
  major < MIN_DATA_CENTER[0] || (major === MIN_DATA_CENTER[0] && minor < MIN_DATA_CENTER[1]);

type JiraSite =
  | {
      readonly deployment: "cloud";
      readonly origin: string;
      readonly email: string;
      readonly token: string;
    }
  | { readonly deployment: "datacenter"; readonly origin: string; readonly token: string };

export type Deployment = JiraSite["deployment"];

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

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * A Data Center server as requests go to it: https, or http on this machine only, since the token
 * rides on every request. The host's own port and context path (`https://example.com/jira`) stay;
 * credentials, query, fragment and a trailing slash do not.
 */
export function serverOrigin(server: string): string | null {
  const url = URL.parse(server.trim());
  if (
    url === null ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && LOOPBACK.has(url.hostname.toLowerCase()))) ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return null;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

/** The connection type saved with an account. Without one it is Jira Cloud. */
export const DATA_CENTER = "datacenter";

const isDataCenter = ({ fields }: IssueTrackerCredential) =>
  fields[ISSUE_TRACKER_CONNECTION_TYPE] === DATA_CENTER;

/** Where a credential's requests go. */
export const credentialOrigin = (credential: IssueTrackerCredential) =>
  isDataCenter(credential)
    ? serverOrigin(credential.fields["server"] ?? "")
    : siteOrigin(credential.fields["site"] ?? "");

const toSite = Effect.fn("JiraApi.toSite")(function* (
  operation: string,
  credential: IssueTrackerCredential,
): Effect.fn.Return<JiraSite, IssueTrackerError> {
  const { token } = credential;
  const refusal = (detail: string) => fail(operation, "unauthenticated", detail);
  const origin = credentialOrigin(credential);
  if (isDataCenter(credential)) {
    if (origin === null) {
      return yield* refusal("Enter the Jira server's address as https://jira.example.com.");
    }
    if (URL.parse(origin)?.hostname.endsWith(".atlassian.net") === true) {
      return yield* refusal("That address is a Jira Cloud site. Choose Jira Cloud to connect it.");
    }
    return { deployment: "datacenter", origin, token };
  }
  if (origin === null) return yield* refusal("Enter the Jira site as yourteam.atlassian.net.");
  const email = credential.fields["email"]?.trim() ?? "";
  if (email.length === 0) {
    return yield* refusal(
      "Jira Cloud needs the account email. For your own server, choose Jira Data Center / Server.",
    );
  }
  return { deployment: "cloud", origin, email, token };
});

function retryAt(value: string | undefined, now: number): number | undefined {
  const seconds = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(seconds) ? now + seconds * 1_000 : undefined;
}

/**
 * The server address a redirect names, when `serverOrigin` accepts it. The redirect points at
 * the route that was asked for, so the address is what comes before `/rest/api/2`; without one,
 * only the origin is trusted.
 */
function movedTo(requestUrl: string, location: string | undefined): string | null {
  const url = location?.trim() ? URL.parse(location, requestUrl) : null;
  if (url === null || url.username !== "" || url.password !== "") return null;
  const at = url.pathname.indexOf("/rest/api/2");
  const address = serverOrigin(
    at === -1 ? url.origin : `${url.origin}${url.pathname.slice(0, at)}`,
  );
  if (address === null) return null;
  return address.length > MAX_DETAIL ? `${address.slice(0, MAX_DETAIL)}…` : address;
}

/** Login failures Data Center reports in `X-Seraph-LoginReason`, lower case. */
const SIGNED_OUT_REASONS = ["authentication_denied", "authenticated_failed", "out"];

const isHtml = (response: HttpClientResponse.HttpClientResponse) =>
  (response.headers["content-type"] ?? "").toLowerCase().includes("text/html");

/**
 * A proxy or SSO front end answers a rejected token with its own page, or a 200 for anonymous.
 * A request sent without the token is anonymous by design.
 */
const isSignInPage = (response: HttpClientResponse.HttpClientResponse, signed: boolean) =>
  (signed && response.headers["x-ausername"] === "anonymous") || isHtml(response);

type Query = Readonly<Record<string, string | number | undefined>>;

export type AssignableTarget = { readonly project: string } | { readonly issueKey: string };

const PinnedSite = Context.Reference<JiraSite | null>(
  "@t3tools/issue-tracker-jira/server/JiraApi/PinnedSite",
  { defaultValue: () => null },
);

export class JiraApi extends Context.Service<
  JiraApi,
  {
    /** Pins one credential snapshot across the effect so origin, deployment and requests match. */
    readonly withSession: <A, E, R>(
      operation: string,
      body: (session: {
        readonly origin: string;
        readonly deployment: Deployment;
      }) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | IssueTrackerError, R>;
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
    /** Project type key (`software`, `service_desk`, …); Data Center falls back to `/project/{key}`. */
    readonly projectType: (
      key: string,
      project: typeof IssueProject.Type | undefined,
    ) => Effect.Effect<string | undefined, IssueTrackerError>;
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
    /** The moves open to the account, with the fields each asks for. */
    readonly transitions: (
      key: string,
    ) => Effect.Effect<ReadonlyArray<JiraTransition>, IssueTrackerError>;
    readonly transition: (
      key: string,
      id: string,
      fields?: Record<string, unknown>,
    ) => Effect.Effect<void, IssueTrackerError>;
    /**
     * A document on Cloud, wiki markup on Data Center. On a Service Management issue the comment is
     * an internal note unless `audience` is public.
     */
    readonly addComment: (
      key: string,
      body: unknown,
      audience: IssueCommentAudience | undefined,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly labels: Effect.Effect<
      { readonly names: ReadonlyArray<string>; readonly truncated: boolean },
      IssueTrackerError
    >;
    readonly assignable: (
      target: AssignableTarget,
      filter?: { readonly query: string } | { readonly accountId: string },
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
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  const storedSite = (operation: string) =>
    Effect.filterOrElse(
      PinnedSite,
      (pinned): pinned is JiraSite => pinned !== null,
      () =>
        host.credentials.get(KIND).pipe(
          Effect.flatMap(
            Effect.fromOption(() =>
              fail(operation, "unauthenticated", "Jira is not connected on this server."),
            ),
          ),
          Effect.flatMap((credential) => toSite(operation, credential)),
        ),
    );

  const withSession: JiraApi["Service"]["withSession"] = (operation, body) =>
    storedSite(operation).pipe(
      Effect.flatMap((site) =>
        Effect.provideService(
          body({ origin: site.origin, deployment: site.deployment }),
          PinnedSite,
          site,
        ),
      ),
    );

  /** Runs the branch for the Jira a credential reaches: the stored one, or one being vetted. */
  const byDeployment = <A>(
    operation: string,
    credential: IssueTrackerCredential | undefined,
    branches: Readonly<Record<Deployment, (site: JiraSite) => Effect.Effect<A, IssueTrackerError>>>,
  ) =>
    (credential === undefined ? storedSite(operation) : toSite(operation, credential)).pipe(
      Effect.flatMap((site) => branches[site.deployment](site)),
    );

  const refusal = Effect.fn("JiraApi.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
    deployment: Deployment,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const now = yield* Clock.currentTimeMillis;
    if (deployment === "datacenter" && response.status >= 300 && response.status < 400) {
      if (response.status === 301 || response.status === 308) {
        const destination = movedTo(response.request.url, response.headers["location"]);
        return yield* fail(
          operation,
          "failed",
          destination === null
            ? "Jira redirected to an address T3 Code cannot connect to. Use the HTTPS server URL or fix the server redirect."
            : `Jira moved to ${destination}. Connect with that address as the server URL.`,
        );
      }
      return yield* fail(operation, "unauthenticated", "Jira sent the request to a sign-in page.");
    }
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
        deployment === "cloud"
          ? "Jira rejected the email or API token."
          : "Jira rejected the access token.",
      );
    }
    // Several reasons arrive as one comma-separated value: `OUT, AUTHENTICATION_DENIED`.
    const loginReasons = (response.headers["x-seraph-loginreason"] ?? "")
      .toLowerCase()
      .split(",")
      .map((reason) => reason.trim());
    if (
      deployment === "datacenter" &&
      response.status === 403 &&
      loginReasons.some((reason) => SIGNED_OUT_REASONS.includes(reason))
    ) {
      return yield* fail(
        operation,
        "unauthenticated",
        "Jira refused to sign in with the access token.",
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
      readonly method: "GET" | "POST" | "PUT";
      /** Below the REST root of the site's API version. */
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      readonly site?: JiraSite | undefined;
      /** Sent without the credential, for what Jira answers anyone. */
      readonly anonymous?: boolean;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "jira.operation": operation });
    const site = request.site ?? (yield* storedSite(operation));
    const base = HttpClientRequest.make(request.method)(
      `${site.origin}${site.deployment === "cloud" ? "/rest/api/3" : "/rest/api/2"}${request.path}`,
      {
        urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, String(value)] as const],
        ),
      },
    ).pipe(
      HttpClientRequest.acceptJson,
      request.anonymous === true
        ? (unsigned) => unsigned
        : site.deployment === "cloud"
          ? HttpClientRequest.basicAuth(site.email, site.token)
          : HttpClientRequest.bearerToken(site.token),
    );
    const unreachable = (cause: unknown) =>
      fail(operation, "failed", "Jira could not be reached.", { cause });
    const execution = httpClient
      .execute(
        request.body === undefined
          ? base
          : base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
      )
      .pipe(
        // Client spans carry the query string, which holds names searched for.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
    // The deadline covers the body too: a site can send its headers and then stall.
    return yield* Effect.gen(function* () {
      const response = yield* (
        site.deployment === "cloud"
          ? execution
          : execution.pipe(Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT))
      ).pipe(Effect.mapError(unreachable));
      if (response.status < 200 || response.status >= 300) {
        return yield* refusal(operation, response, site.deployment);
      }
      // A 204 has no body, whatever type its headers name.
      if (response.status === 204) return undefined as S["Type"];
      if (site.deployment === "datacenter" && isSignInPage(response, request.anonymous !== true)) {
        return yield* fail(operation, "unauthenticated", "Jira did not accept the access token.");
      }
      // Jira has already saved the write, so a body cut off on the way back must not fail it. A
      // page is not Jira's answer, and fails to decode below.
      if (Object.is(schema, Schema.Void) && !isHtml(response)) return undefined as S["Type"];
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", "Jira returned an unexpected body.", { cause }),
        ),
      );
    }).pipe(
      // Not every answer has its body read, and an unread one holds its connection open.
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

  const me = (site: JiraSite | undefined) =>
    send("myself", User, { method: "GET", path: "/myself", site });

  // A server too old for access tokens rejects one with a bare 401, so connecting names the version.
  // Jira answers `serverInfo` without sign-in; when a proxy hides it, `/myself` decides.
  const supportedServer = (site: JiraSite) =>
    send("myself", ServerInfo, {
      method: "GET",
      path: "/serverInfo",
      site,
      anonymous: true,
    }).pipe(
      Effect.option,
      Effect.flatMap((info) =>
        Option.isSome(info) && belowMinimum(info.value.versionNumbers)
          ? Effect.fail(
              fail(
                "myself",
                "failed",
                `Jira ${info.value.version ?? info.value.versionNumbers.join(".")} has no personal access tokens. T3 Code needs Jira Data Center 8.14 or later.`,
              ),
            )
          : Effect.void,
      ),
    );

  const myself: JiraApi["Service"]["myself"] = (credential) =>
    credential === undefined
      ? me(undefined)
      : byDeployment("myself", credential, {
          cloud: (site) => me(site),
          datacenter: (site) => supportedServer(site).pipe(Effect.andThen(me(site))),
        });

  const projects: JiraApi["Service"]["projects"] = (credential) =>
    byDeployment("projects", credential, {
      cloud: (site) =>
        paged((startAt) =>
          send(
            "projects",
            Schema.Struct({
              values: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.String })),
            }),
            {
              method: "GET",
              path: "/project/search",
              query: { startAt, maxResults: PAGE, orderBy: "name" },
              site,
            },
          ).pipe(Effect.map((page) => page.values)),
        ).pipe(Effect.map((page) => page.items)),
      datacenter: (site) =>
        send("projects", Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.String })), {
          method: "GET",
          path: "/project",
          site,
        }),
    });

  const search: JiraApi["Service"]["search"] = (input) =>
    byDeployment("search", undefined, {
      cloud: (site) =>
        send(
          "search",
          Schema.Struct({
            issues: Schema.Array(Issue),
            nextPageToken: Schema.optional(Schema.NullOr(Schema.String)),
          }),
          {
            method: "POST",
            path: "/search/jql",
            body: {
              jql: input.jql,
              maxResults: input.limit,
              fields: ISSUE_FIELDS,
              ...(input.pageToken === undefined ? {} : { nextPageToken: input.pageToken }),
            },
            site,
          },
        ).pipe(
          Effect.map((page) => ({
            issues: page.issues,
            nextPageToken: page.nextPageToken ?? null,
          })),
        ),
      // Data Center pages by offset, which is the token it hands back.
      datacenter: (site) => {
        const offset = Number(input.pageToken ?? 0);
        const startAt = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
        return send(
          "search",
          Schema.Struct({ total: Schema.Number, issues: Schema.Array(Issue) }),
          {
            method: "POST",
            path: "/search",
            body: {
              jql: input.jql,
              startAt,
              maxResults: input.limit,
              // A `key = X` clause for an issue that does not exist is a 400 under strict validation.
              validateQuery: false,
              fields: ISSUE_FIELDS,
            },
            site,
          },
        ).pipe(
          Effect.map((page) => {
            const reached = startAt + page.issues.length;
            return {
              issues: page.issues,
              nextPageToken:
                page.issues.length > 0 && reached < page.total ? String(reached) : null,
            };
          }),
        );
      },
    });

  const getIssue: JiraApi["Service"]["getIssue"] = (key) =>
    send("getIssue", Issue, {
      method: "GET",
      path: `/issue/${encodeURIComponent(key)}`,
      query: {
        fields: [...ISSUE_FIELDS, "description"].join(","),
        expand: "transitions,transitions.fields,changelog",
      },
    });

  const resolveProjectType = Effect.fn("JiraApi.projectType")(function* (
    key: string,
    project: typeof IssueProject.Type | undefined,
    site?: JiraSite,
  ) {
    if (project?.projectTypeKey !== undefined) return project.projectTypeKey;
    const connection = site ?? (yield* storedSite("projectType"));
    if (connection.deployment === "cloud") return undefined;
    const projectKey = project?.key ?? key.slice(0, key.lastIndexOf("-"));
    const answer = yield* send("projectType", Schema.Struct({ projectTypeKey: Schema.String }), {
      method: "GET",
      path: `/project/${encodeURIComponent(projectKey)}`,
      site: connection,
    });
    return answer.projectTypeKey;
  });

  const projectType: JiraApi["Service"]["projectType"] = (key, project) =>
    resolveProjectType(key, project);

  const getComments: JiraApi["Service"]["getComments"] = Effect.fn("JiraApi.getComments")(
    function* (input) {
      const site = yield* storedSite("getComments");
      return yield* send(
        "getComments",
        Schema.Struct({ comments: Schema.Array(Comment), total: Schema.Number }),
        {
          method: "GET",
          path: `/issue/${encodeURIComponent(input.key)}/comment`,
          query: {
            startAt: input.startAt,
            maxResults: input.limit,
            orderBy: "-created",
            ...(site.deployment === "datacenter" ? { expand: "properties" } : {}),
          },
          site,
        },
      );
    },
  );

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
        path: "/mypermissions",
        query: { issueKey: key, permissions: names.join(",") },
      },
    ).pipe(
      Effect.map((answer) =>
        Object.fromEntries(
          names.map((name) => [name, answer.permissions[name]?.havePermission === true]),
        ),
      ),
    );

  const issueTypes: JiraApi["Service"]["issueTypes"] = Effect.fn("JiraApi.issueTypes")(
    function* (project) {
      const type = Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        subtask: Schema.optional(Schema.Boolean),
      });
      const Page = Schema.Struct({
        // Data Center answers `values`; the same route on Cloud answers `issueTypes`.
        issueTypes: Schema.optional(Schema.Array(type)),
        values: Schema.optional(Schema.Array(type)),
        total: Schema.optional(Schema.Number),
        isLast: Schema.optional(Schema.Boolean),
        last: Schema.optional(Schema.Boolean),
      });
      const site = yield* storedSite("issueTypes");
      const items: Array<{
        readonly id: string;
        readonly name: string;
        readonly subtask: boolean;
      }> = [];
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const answer = yield* send("issueTypes", Page, {
          method: "GET",
          path: `/issue/createmeta/${encodeURIComponent(project)}/issuetypes`,
          query: { startAt: items.length, maxResults: PAGE },
          site,
        });
        const batch = (answer.issueTypes ?? answer.values ?? []).map((candidate) => ({
          ...candidate,
          subtask: candidate.subtask === true,
        }));
        items.push(...batch);
        const last = answer.isLast ?? answer.last;
        if (
          batch.length === 0 ||
          last === true ||
          (answer.total !== undefined && items.length >= answer.total) ||
          (last === undefined && answer.total === undefined)
        ) {
          break;
        }
      }
      return items;
    },
  );

  const createIssue: JiraApi["Service"]["createIssue"] = (fields) =>
    send("createIssue", Schema.Struct({ key: Schema.String }), {
      method: "POST",
      path: "/issue",
      body: { fields },
    });

  const updateIssue: JiraApi["Service"]["updateIssue"] = (key, fields) =>
    send("updateIssue", Schema.Void, {
      method: "PUT",
      path: `/issue/${encodeURIComponent(key)}`,
      body: { fields },
    });

  const transitions: JiraApi["Service"]["transitions"] = (key) =>
    send("transitions", Schema.Struct({ transitions: Schema.Array(Transition) }), {
      method: "GET",
      path: `/issue/${encodeURIComponent(key)}/transitions`,
      query: { expand: "transitions.fields" },
    }).pipe(Effect.map((answer) => answer.transitions));

  const transition: JiraApi["Service"]["transition"] = (key, id, fields) =>
    send("transition", Schema.Void, {
      method: "POST",
      path: `/issue/${encodeURIComponent(key)}/transitions`,
      body: { transition: { id }, ...(fields === undefined ? {} : { fields }) },
    });

  const addComment: JiraApi["Service"]["addComment"] = Effect.fn("JiraApi.addComment")(
    function* (key, body, audience) {
      const site = yield* storedSite("addComment");
      const issue = yield* send(
        "addComment",
        Schema.Struct({
          key: Schema.String,
          fields: Schema.Struct({ project: Schema.optional(IssueProject) }),
        }),
        {
          method: "GET",
          path: `/issue/${encodeURIComponent(key)}`,
          query: { fields: "project" },
          site,
        },
      );
      const type = yield* resolveProjectType(issue.key, issue.fields.project, site).pipe(
        Effect.mapError((error) =>
          error.reason === "rate-limited"
            ? error
            : fail(
                "addComment",
                "failed",
                "Jira could not determine who can see comments on this issue. Reload the issue and try again.",
                { cause: error },
              ),
        ),
      );
      const serviceDesk = type === "service_desk";
      if (!serviceDesk && audience === "internal") {
        return yield* fail(
          "addComment",
          "failed",
          `${key} is not in a Service Management project, so it has no internal notes.`,
        );
      }
      // A service desk comment is a reply the customer sees unless marked internal.
      yield* send("addComment", Schema.Void, {
        method: "POST",
        path: `/issue/${encodeURIComponent(key)}/comment`,
        body: serviceDesk
          ? {
              body,
              properties: [
                { key: "sd.public.comment", value: { internal: audience !== "public" } },
              ],
            }
          : { body },
        site,
      });
    },
  );

  const labels: JiraApi["Service"]["labels"] = byDeployment("labels", undefined, {
    cloud: (site) =>
      paged((startAt) =>
        send("labels", Schema.Struct({ values: Schema.Array(Schema.String) }), {
          method: "GET",
          path: "/label",
          query: { startAt, maxResults: PAGE },
          site,
        }).pipe(Effect.map((page) => page.values)),
      ).pipe(Effect.map((page) => ({ names: page.items, truncated: page.truncated }))),
    // Data Center has no label list; its JQL autocomplete suggests a capped few.
    datacenter: (site) =>
      send(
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
      ).pipe(
        Effect.map((answer) => ({
          names: (answer.results ?? []).map((result) => result.value),
          truncated: true,
        })),
      ),
  });

  const assignable: JiraApi["Service"]["assignable"] = (target, filter) =>
    byDeployment("assignable", undefined, {
      cloud: (site) =>
        paged(
          (startAt) =>
            send("assignable", Schema.Array(User), {
              method: "GET",
              path: "/user/assignable/search",
              query: { ...target, startAt, maxResults: PAGE, ...filter },
              site,
            }),
          // Jira drops users the caller may not see after paging, so a short page is not the last.
          true,
        ).pipe(Effect.map((page) => ({ users: page.items, truncated: page.truncated }))),
      datacenter: (site) =>
        send("assignable", Schema.Array(User), {
          method: "GET",
          path: "/user/assignable/search",
          // `username` matches a login, name or email; an empty one asks for everyone assignable.
          query: {
            ...target,
            username:
              filter === undefined ? "" : "query" in filter ? filter.query : filter.accountId,
            maxResults: PAGE,
          },
          site,
        }).pipe(Effect.map((users) => ({ users, truncated: users.length >= PAGE }))),
    });

  const findUsers: JiraApi["Service"]["findUsers"] = (query) =>
    byDeployment("findUsers", undefined, {
      cloud: (site) =>
        send("findUsers", Schema.Array(User), {
          method: "GET",
          path: "/user/search",
          query: { query, maxResults: 20 },
          site,
        }),
      datacenter: (site) =>
        send("findUsers", Schema.Array(User), {
          method: "GET",
          path: "/user/search",
          query: { username: query, maxResults: 20 },
          site,
        }),
    });

  return JiraApi.of({
    withSession,
    myself,
    projects,
    search,
    getIssue,
    projectType,
    getComments,
    permissions,
    issueTypes,
    createIssue,
    updateIssue,
    transitions,
    transition,
    addComment,
    labels,
    assignable,
    findUsers,
  });
});

export const layer = Layer.effect(JiraApi, make);
