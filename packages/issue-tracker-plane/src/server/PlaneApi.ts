import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import {
  retryAtFromHeader,
  retryHint,
} from "@t3tools/source-control-core/server/SourceControlRateLimit";

import { PLANE_KIND, planeOrigin, planeWorkspace, isWorkspaceSlug } from "../shared/issueUrl.ts";

const text = Schema.optional(Schema.NullOr(Schema.String));
const User = Schema.Struct({
  id: Schema.String,
  display_name: text,
  email: text,
  first_name: text,
  last_name: text,
  avatar_url: text,
});
export type User = typeof User.Type;
const Project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  identifier: Schema.String,
});
const State = Schema.Struct({ id: Schema.String, name: Schema.String, group: Schema.String });
export type State = typeof State.Type;
const Label = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: text,
  description: text,
});
export type Label = typeof Label.Type;
const WorkItem = Schema.Struct({
  id: Schema.String,
  project: Schema.String,
  sequence_id: Schema.Number,
  name: Schema.String,
  description_html: text,
  state: State,
  created_by: Schema.NullOr(Schema.Union([User, Schema.String])),
  created_at: Schema.String,
  updated_at: Schema.String,
  completed_at: text,
  assignees: Schema.Array(User),
  labels: Schema.Array(Label),
});
export type WorkItem = typeof WorkItem.Type;
const Comment = Schema.Struct({
  id: Schema.String,
  actor: Schema.NullOr(Schema.Union([User, Schema.String])),
  created_at: Schema.String,
  comment_html: text,
});
const Created = Schema.Struct({ sequence_id: Schema.Number });

const page = <S extends Schema.Top>(item: S) =>
  Schema.Struct({
    results: Schema.Array(item),
    next_cursor: text,
    next_page_results: Schema.optional(Schema.Boolean),
    total_count: Schema.optional(Schema.Number),
  });
const Items = page(WorkItem);
const Comments = page(Comment);
const next = (data: {
  readonly next_cursor?: string | null | undefined;
  readonly next_page_results?: boolean | undefined;
}) => (data.next_page_results === false ? null : data.next_cursor || null);

export function fail(
  operation: string,
  detail: string,
  reason: IssueTrackerError["reason"] = "failed",
  options?: { retryAt?: number; cause?: unknown },
) {
  return new IssueTrackerError({
    tracker: PLANE_KIND,
    operation,
    reason,
    detail,
    ...options,
  });
}

class Connection extends Data.Class<{
  readonly origin: string;
  readonly slug: string;
  readonly token: Redacted.Redacted;
}> {}

type Query = Record<string, string | number | undefined>;
const expand = "state,assignees,labels,created_by";
const fields =
  "id,project,sequence_id,name,state,created_by,created_at,updated_at,completed_at,assignees,labels";
const minute = 60_000;

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  // A key can be used in more than one workspace. Reserve ten of its sixty calls for
  // opening items and making changes, even when several clients mount a full sidebar.
  const budgets = yield* Cache.makeWith(
    (_: Redacted.Redacted) =>
      Effect.sync(() => ({ starts: new Array<number>(), paused: 0, backgroundPaused: 0 })),
    { capacity: 256 },
  );
  const connections = yield* Cache.makeWith(
    Effect.fn("PlaneApi.connect")(function* (connection: Connection) {
      const { origin, slug, token } = connection;
      const api = origin === "https://app.plane.so" ? "https://api.plane.so" : origin;
      const root = `/workspaces/${slug}`;
      const budget = yield* Cache.get(budgets, token);
      const limited = (operation: string, at: number) =>
        fail(operation, `Plane's rate limit was reached. ${retryHint(at)}`, "rate-limited", {
          retryAt: at,
        });

      const send = Effect.fn("PlaneApi.send")(function* <S extends Schema.Top>(
        operation: string,
        schema: S,
        path: string,
        options: {
          method?: "POST" | "PATCH";
          body?: unknown;
          query?: Query;
          background?: boolean;
        } = {},
      ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
        const now = yield* Clock.currentTimeMillis;
        while (budget.starts.length && budget.starts[0]! <= now - minute) budget.starts.shift();
        const paused = options.background
          ? Math.max(budget.paused, budget.backgroundPaused)
          : budget.paused;
        if (now < paused) return yield* limited(operation, paused);
        if (budget.starts.length >= (options.background ? 50 : 60)) {
          return yield* limited(operation, budget.starts[0]! + minute);
        }
        budget.starts.push(now);
        const request = HttpClientRequest.make(options.method ?? "GET")(`${api}/api/v1${path}`, {
          headers: { "X-API-Key": Redacted.value(token), Accept: "application/json" },
          urlParams: Object.entries(options.query ?? {}).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, String(value)] as const],
          ),
        });
        const unreachable = (cause: unknown) =>
          fail(
            operation,
            "Could not reach Plane. Check the instance URL and network connection.",
            "failed",
            { cause },
          );
        return yield* Effect.gen(function* () {
          const response = yield* http
            .execute(
              options.body === undefined
                ? request
                : HttpClientRequest.bodyJsonUnsafe(request, options.body),
            )
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.mapError(unreachable),
            );
          const { headers, status } = response;
          const reset = Number(headers["x-ratelimit-reset"]) * 1000;
          const retry =
            retryAtFromHeader(headers["retry-after"], now) ??
            (Number.isSafeInteger(reset) && reset > now ? reset : now + minute);
          const left = Number(headers["x-ratelimit-remaining"]);
          if (status === 429 || left === 0) budget.paused = Math.max(budget.paused, retry);
          if (left <= 10) budget.backgroundPaused = Math.max(budget.backgroundPaused, retry);
          if (status === 429) return yield* limited(operation, retry);
          // Community Edition rejects an invalid key with 403 on /users/me/.
          if (status === 401 || (status === 403 && operation === "viewer"))
            return yield* fail(operation, "Plane rejected the API key.", "unauthenticated");
          if (status === 403)
            return yield* fail(
              operation,
              "This Plane account does not have permission to do that.",
            );
          if (status === 404)
            return yield* fail(
              operation,
              "Plane could not find that workspace, project or work item.",
              "not-found",
            );
          if (status < 200 || status >= 300)
            return yield* fail(
              operation,
              `Plane returned HTTP ${status}. Check the workspace slug and request.`,
            );
          return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
            Effect.mapError((cause) =>
              fail(
                operation,
                "Plane returned an unexpected response. Check the instance URL and API version.",
                "failed",
                { cause },
              ),
            ),
          );
        }).pipe(
          Effect.timeout("20 seconds"),
          Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable(error) : error)),
        );
      });

      // Community Edition members are a bare array. Projects, states and labels use cursor pages.
      const collection = Effect.fn("PlaneApi.collection")(function* <S extends Schema.Top>(
        schema: S,
        path: string,
      ): Effect.fn.Return<ReadonlyArray<S["Type"]>, IssueTrackerError, S["DecodingServices"]> {
        const result: S["Type"][] = [];
        let cursor: string | undefined;
        const envelope = Schema.Union([page(schema), Schema.Array(schema)]);
        for (let i = 0; i < 20; i++) {
          const data = yield* send("metadata", envelope, path, {
            query: { per_page: 100, cursor },
          });
          if (!("results" in data)) return data;
          result.push(...data.results);
          const following = next(data);
          if (!following) return result;
          cursor = following;
        }
        return yield* fail("metadata", "The Plane catalogue exceeds 2,000 entries.");
      });

      const metadata = <A>(read: (id: string) => Effect.Effect<A, IssueTrackerError>) =>
        Cache.makeWith(read, {
          capacity: 128,
          timeToLive: (exit) => (Exit.isSuccess(exit) ? "2 minutes" : 0),
        });
      const users = yield* metadata(() => send("viewer", User, "/users/me/"));
      const projects = yield* metadata(() => collection(Project, `${root}/projects/`));
      const projectPath = (id: string) => `${root}/projects/${encodeURIComponent(id)}`;
      const states = yield* metadata((id) => collection(State, `${projectPath(id)}/states/`));
      const labels = yield* metadata((id) => collection(Label, `${projectPath(id)}/labels/`));
      const members = yield* metadata((id) => collection(User, `${projectPath(id)}/members/`));
      const byKey = (key: string) => `${root}/work-items/${encodeURIComponent(key)}/`;
      const items = (project: string) => `${projectPath(project)}/work-items/`;
      const itemPath = (item: WorkItem) => `${items(item.project)}${encodeURIComponent(item.id)}/`;
      const summaries = yield* Cache.makeWith(
        (key: string) =>
          send("summary", WorkItem, byKey(key), { query: { expand, fields }, background: true }),
        { capacity: 512, timeToLive: (exit) => (Exit.isSuccess(exit) ? "60 seconds" : 0) },
      );
      const projectList = Cache.get(projects, "");
      const me = Cache.get(users, "");
      const get = Effect.fn("PlaneApi.get")(function* (key: string) {
        const item = yield* send("read", WorkItem, byKey(key), { query: { expand } });
        yield* Cache.set(summaries, key, item);
        return item;
      });
      return {
        workspace: planeWorkspace(origin, slug),
        webUrl: `${origin}/${slug}`,
        me,
        projectList,
        get,
        states: (id: string) => Cache.get(states, id),
        members: (id: string) => Cache.get(members, id),
        labels: (id: string) => Cache.get(labels, id),
        summary: (key: string) => Cache.get(summaries, key),
        list: Effect.fn("PlaneApi.list")(function* (id: string, identifier: string, query: Query) {
          const data = yield* send("list", Items, items(id), {
            query: { ...query, fields, expand },
            background: true,
          });
          for (const item of data.results)
            yield* Cache.set(summaries, `${identifier}-${item.sequence_id}`, item);
          return { items: data.results, nextCursor: next(data) };
        }),
        comments: Effect.fn("PlaneApi.comments")(function* (item: WorkItem, cursor?: string) {
          const data = yield* send("comments", Comments, `${itemPath(item)}comments/`, {
            query: { expand: "actor", order_by: "-created_at", per_page: 50, cursor },
          });
          return {
            items: data.results,
            nextCursor: next(data),
            total: data.total_count ?? data.results.length,
          };
        }),
        create: (project: string, body: unknown) =>
          send("create", Created, items(project), { method: "POST", body }),
        change: (key: string, item: WorkItem, body: unknown, comment = false) =>
          send(
            comment ? "comment" : "update",
            Schema.Unknown,
            itemPath(item) + (comment ? "comments/" : ""),
            { method: comment ? "POST" : "PATCH", body },
          ).pipe(Effect.asVoid, Effect.ensuring(Cache.invalidate(summaries, key))),
      };
    }),
    { capacity: 64, timeToLive: () => "15 minutes" },
  );

  return Effect.fn("PlaneApi.account")(function* (credential?: IssueTrackerCredential) {
    const saved = credential ?? Option.getOrUndefined(yield* host.credentials.get(PLANE_KIND));
    if (!saved) return yield* fail("connect", "Connect Plane in Settings.", "unauthenticated");
    const url = URL.parse(saved.fields.instance ?? "");
    const origin = url && planeOrigin(url);
    if (!url || !origin || url.pathname !== "/" || url.search || url.hash) {
      return yield* fail(
        "connect",
        "Enter an HTTPS instance URL such as https://app.plane.so or a local development URL.",
      );
    }
    const slug = saved.fields.workspace?.trim().toLowerCase() ?? "";
    if (!isWorkspaceSlug(slug))
      return yield* fail("connect", "Enter the workspace slug from the Plane URL.");
    return yield* Cache.get(
      connections,
      new Connection({ origin, slug, token: Redacted.make(saved.token) }),
    );
  });
});

export type Account = Effect.Success<ReturnType<Effect.Success<typeof make>>>;
