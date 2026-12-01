import {
  IssueTrackerKind,
  type IssueActor,
  type IssueComment,
  type IssueState,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const KIND = IssueTrackerKind.make("redmine");
const Person = Schema.Struct({ id: Schema.Int, name: Schema.optional(Schema.String) });
const Journal = Schema.Struct({
  id: Schema.Int,
  user: Schema.optional(Person),
  notes: Schema.optional(Schema.String),
  private_notes: Schema.optional(Schema.Boolean),
  created_on: Schema.String,
});
const Issue = Schema.Struct({
  id: Schema.Int,
  subject: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Person,
  author: Schema.optional(Person),
  assigned_to: Schema.optional(Person),
  created_on: Schema.String,
  updated_on: Schema.String,
  closed_on: Schema.optional(Schema.NullOr(Schema.String)),
  journals: Schema.optional(Schema.Array(Journal)),
});
const User = Schema.Struct({
  id: Schema.Int,
  login: Schema.optional(Schema.String),
  firstname: Schema.optional(Schema.String),
  lastname: Schema.optional(Schema.String),
});
const Statuses = Schema.Struct({
  issue_statuses: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      name: Schema.String,
      is_closed: Schema.Boolean,
    }),
  ),
});

const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  retryAt?: number,
  cause?: unknown,
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(cause === undefined ? {} : { cause }),
  });

/** A site may live below a path; it is also the scope, since issue numbers are site-wide. */
function siteUrl(value: string) {
  const url = URL.parse(value.trim());
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function parseRedmineIssueUrl(url: URL) {
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const match = /^(.*)\/issues\/([1-9][0-9]*)\/?$/.exec(url.pathname);
  if (match === null) return null;
  const workspace = `${url.origin}${match[1]}`;
  return { host: "redmine", workspace, scope: workspace, key: match[2]! };
}

const toActor = (person: typeof Person.Type | undefined): IssueActor | null =>
  person === undefined
    ? null
    : {
        login: String(person.id),
        name: person.name ?? null,
        avatarUrl: null,
      };

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const credential = Effect.fn("Redmine.credential")(function* (supplied?: IssueTrackerCredential) {
    const saved =
      supplied === undefined ? yield* host.credentials.get(KIND) : Option.some(supplied);
    if (Option.isNone(saved))
      return yield* fail("credential", "unauthenticated", "Connect Redmine in Settings first.");
    const site = siteUrl(saved.value.fields["site"] ?? "");
    if (site === null)
      return yield* fail("credential", "unauthenticated", "Enter the Redmine site's HTTPS URL.");
    return { site, token: saved.value.token };
  });

  const send = Effect.fn("Redmine.send")(function* <S extends Schema.Top>(
    path: string,
    schema: S,
    query: Record<string, string> = {},
    supplied?: IssueTrackerCredential,
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    const saved = yield* credential(supplied);
    const unreachable = (cause: unknown) =>
      fail(path, "failed", "Redmine could not be reached.", undefined, cause);
    // The URL always comes from Settings. An issue link cannot redirect this credential.
    return yield* Effect.gen(function* () {
      const response = yield* http
        .execute(
          HttpClientRequest.get(`${saved.site}${path}`, {
            urlParams: query,
          }).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.setHeader("X-Redmine-API-Key", saved.token),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.mapError(unreachable),
        );
      if (response.status < 200 || response.status >= 300) {
        const now = yield* Clock.currentTimeMillis;
        const seconds = Number(response.headers["retry-after"]);
        return yield* fail(
          path,
          response.status === 401
            ? "unauthenticated"
            : response.status === 404
              ? "not-found"
              : response.status === 429
                ? "rate-limited"
                : "failed",
          `Redmine returned HTTP ${response.status}.`,
          response.status === 429 && Number.isFinite(seconds) && seconds >= 0
            ? now + seconds * 1000
            : undefined,
        );
      }
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) =>
          fail(path, "failed", "Redmine returned an unexpected response.", undefined, cause),
        ),
      );
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError((e) => (Cause.isTimeoutError(e) ? unreachable(e) : e)),
    );
  });

  const read = Effect.fn("Redmine.read")(function* (input: {
    readonly scope: string;
    readonly key: string;
  }) {
    const saved = yield* credential();
    if (input.scope !== saved.site)
      return yield* fail("read", "not-found", "This issue belongs to another Redmine site.");
    if (!/^[1-9][0-9]*$/.test(input.key))
      return yield* fail("read", "not-found", "Redmine issue numbers must be positive integers.");
    const { issue } = yield* send(`/issues/${input.key}.json`, Schema.Struct({ issue: Issue }), {
      include: "journals",
    });
    return { issue, site: saved.site };
  });
  const statuses = send("/issue_statuses.json", Statuses).pipe(
    Effect.map((result) => result.issue_statuses),
  );
  const summary = (
    issue: typeof Issue.Type,
    site: string,
    states: (typeof Statuses.Type)["issue_statuses"],
  ) => {
    const closed = states.find((status) => status.id === issue.status.id)?.is_closed === true;
    return {
      key: String(issue.id),
      displayKey: `#${issue.id}`,
      title: issue.subject,
      url: `${site}/issues/${issue.id}`,
      author: toActor(issue.author),
      state: {
        category: closed ? ("closed" as const) : ("open" as const),
        name: issue.status.name ?? String(issue.status.id),
      },
      createdAt: issue.created_on,
      updatedAt: issue.updated_on,
      closedAt: issue.closed_on ?? null,
      assignees: issue.assigned_to === undefined ? [] : [toActor(issue.assigned_to)!],
      labels: [],
      commentCount: issue.journals?.filter((journal) => journal.notes?.trim()).length ?? 0,
    };
  };
  const comments = (issue: typeof Issue.Type, site: string): IssueComment[] =>
    (issue.journals ?? [])
      .filter((journal) => journal.notes?.trim())
      .map((journal) => ({
        id: String(journal.id),
        author: toActor(journal.user),
        body: journal.notes!,
        createdAt: journal.created_on,
        url: `${site}/issues/${issue.id}#change-${journal.id}`,
        internal: journal.private_notes === true,
      }))
      .reverse();

  return {
    kind: KIND,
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
      internalComments: false,
    },
    standalone: {
      tracker: KIND,
      displayName: "Redmine",
      host: "redmine",
      scopeNoun: "site",
      credential: {
        label: "API key",
        helpUrl: "https://www.redmine.org/projects/redmine/wiki/Rest_api#Authentication",
        fields: [{ key: "site", label: "Site URL", placeholder: "https://redmine.example.com" }],
      },
    },
    parseIssueUrl: parseRedmineIssueUrl,
    probeCredential: Effect.fn("Redmine.probeCredential")(function* (supplied) {
      const saved = yield* credential(supplied);
      const { user } = yield* send(
        "/users/current.json",
        Schema.Struct({ user: User }),
        {},
        supplied,
      );
      return {
        account:
          user.login ??
          ([user.firstname, user.lastname].filter(Boolean).join(" ") || String(user.id)),
        workspace: saved.site,
        scopes: [{ key: saved.site, name: new URL(saved.site).host }],
      };
    }),
    getViewer: () =>
      send("/users/current.json", Schema.Struct({ user: User })).pipe(
        Effect.map(({ user }) => String(user.id)),
      ),
    listIssues: Effect.fn("Redmine.listIssues")(function* (input) {
      const saved = yield* credential();
      if (input.scope !== saved.site)
        return yield* fail(
          "listIssues",
          "not-found",
          "This scope belongs to another Redmine site.",
        );
      if (input.involvement === "mentioned" || (input.labels?.length ?? 0) > 0)
        return { items: [], nextCursor: null };
      const offset = input.cursor === undefined ? 0 : Number(input.cursor);
      if (!Number.isSafeInteger(offset) || offset < 0)
        return yield* fail("listIssues", "failed", "Invalid Redmine page cursor.");
      const query: Record<string, string> = {
        limit: String(Math.min(input.limit, 100)),
        offset: String(offset),
        status_id: input.state === "all" ? "*" : input.state,
        sort: `${input.sort === "created" ? "created_on" : "updated_on"}:desc`,
      };
      if (input.query) query["subject"] = `~${input.query}`;
      if (input.involvement === "assigned") query["assigned_to_id"] = input.viewer;
      if (input.involvement === "authored") query["author_id"] = input.viewer;
      if (input.assignee) {
        if (input.involvement === "assigned" && input.assignee !== input.viewer)
          return { items: [], nextCursor: null };
        query["assigned_to_id"] = input.assignee;
      }
      const page = yield* send(
        "/issues.json",
        Schema.Struct({ issues: Schema.Array(Issue), total_count: Schema.Int }),
        query,
      );
      const states = yield* statuses;
      const next = offset + page.issues.length;
      return {
        items: page.issues.map((issue) => summary(issue, saved.site, states)),
        nextCursor: page.issues.length > 0 && next < page.total_count ? String(next) : null,
      };
    }),
    getIssue: Effect.fn("Redmine.getIssue")(function* (input) {
      const { issue, site } = yield* read(input);
      const states = yield* statuses;
      const viewer = yield* send("/users/current.json", Schema.Struct({ user: User }));
      return {
        ...summary(issue, site, states),
        body: issue.description ?? "",
        viewer: String(viewer.user.id),
        viewerPermissions: {
          setState: false,
          comment: false,
          edit: false,
          labels: false,
          assignees: false,
        },
        states: [] as IssueState[],
        comments: comments(issue, site),
        commentsCursor: null,
        events: [],
        linkedPullRequests: [],
      };
    }),
    getComments: Effect.fn("Redmine.getComments")(function* (input) {
      const { issue, site } = yield* read(input);
      return { comments: comments(issue, site), nextCursor: null };
    }),
  } satisfies StandaloneIssueTrackerApi;
});
