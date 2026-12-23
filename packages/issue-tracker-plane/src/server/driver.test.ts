import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Driver from "./driver.ts";

const workspace = "https://app.plane.so/acme";
const saved = { token: "secret", fields: { instance: "https://app.plane.so", workspace: "acme" } };
const target = { cwd: "/web", host: "plane.so", scope: "acme/ENG", key: "ENG-7" };
const alex = { id: "u", display_name: "Alex" };
const bug = { id: "b", name: "Bug", color: "#ee2200" };
const todo = { id: "s1", name: "Ready", group: "unstarted" };
const done = { id: "s2", name: "Shipped", group: "completed" };
const item = {
  id: "wi",
  project: "p",
  sequence_id: 7,
  name: "Repair sign-in",
  state: todo,
  created_by: alex,
  assignees: [alex],
  labels: [bug],
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-02T00:00:00Z",
  description_html:
    '<p>Check <strong>auth</strong> <a href="javascript:alert()">link</a></p><script>alert(1)</script>',
};
const page = (results: unknown[], more = false) => ({
  results,
  next_page_results: more,
  next_cursor: "50:1:0",
  total_count: results.length,
});
const root = "/api/v1/workspaces/acme";
const projects = page([{ name: "Engineering", identifier: "ENG", id: "p" }]);
const path = root + "/projects/p";
const detail = path + "/work-items/wi/";
type Call = { url: URL; method: string; body: unknown; token: string | undefined };
function fakePlane(reply: (call: Call) => unknown, credential = saved) {
  const calls: Call[] = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      for (const [key, value] of request.urlParams.params)
        if (typeof value === "string") url.searchParams.append(key, value);
      const body = request.body;
      const call = {
        url,
        method: request.method,
        token: request.headers["x-api-key"],
        body:
          body._tag === "Uint8Array"
            ? (JSON.parse(new TextDecoder().decode(body.body)) as unknown)
            : null,
      };
      calls.push(call);
      const answer = reply(call);
      return HttpClientResponse.fromWeb(
        request,
        answer instanceof Response ? answer : Response.json(answer),
      );
    }),
  );
  const tracker = Driver.make.pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(IssueTrackerHost.IssueTrackerHost, {
      credentials: { get: () => Effect.succeedSome(credential) },
    }),
  );
  return { calls, tracker };
}

describe("Plane", () => {
  it.effect(
    "keeps credentials on the configured API and rejects foreign workspaces and projects before writing",
    () =>
      Effect.gen(function* () {
        const { tracker, calls } = fakePlane(({ url }) =>
          url.pathname === "/api/v1/users/me/" ? alex : projects,
        );
        const api = yield* tracker;
        for (const instance of ["http://tasks.example", "https://user@tasks.example"]) {
          yield* api
            .probeCredential({ ...saved, fields: { ...saved.fields, instance } })
            .pipe(Effect.flip);
        }
        expect(calls).toHaveLength(0);
        expect(yield* api.probeCredential(saved)).toMatchObject({
          workspace: "acme",
          scopes: [{ name: "Engineering", key: target.scope }],
        });
        expect(
          calls.every(
            ({ url, token }) => url.origin === "https://api.plane.so" && token === "secret",
          ),
        ).toBe(true);
        for (const scope of ["other/ENG", "app.plane.so.evil/acme/ENG", "acme/OPS"]) {
          const failure = yield* api.comment!({ ...target, scope, body: "private" }).pipe(
            Effect.flip,
          );
          expect(failure.reason).toBe("not-found");
        }
        expect(calls).toHaveLength(2);
      }),
  );

  it.effect("filters paged results and exact keys and reuses list results for linked items", () =>
    Effect.gen(function* () {
      const { tracker, calls } = fakePlane(({ url }) => {
        if (url.pathname === root + "/projects/")
          return page([...projects.results, { name: "Operations", identifier: "OPS", id: "ops" }]);
        if (url.pathname === root + "/work-items/ENG-1/") return { ...item, sequence_id: 1 };
        return url.searchParams.has("cursor")
          ? page([item])
          : page([{ ...item, sequence_id: 6, state: done }], true);
      });
      const api = yield* tracker;
      const search = {
        ...target,
        limit: 50,
        sort: "updated",
        involvement: "assigned",
        viewer: alex.id,
        state: "open",
        labels: ["bug"],
      } as const;
      const result = yield* api.listIssues({ ...search, query: "sign-in" });
      expect(result.nextCursor).toBeNull();
      expect(result.items).toMatchObject([
        {
          key: "ENG-7",
          url: workspace + "/browse/ENG-7/",
          state: { category: "open", name: "Ready" },
        },
      ]);
      expect(yield* api.getIssueSummaries!({ ...target, keys: ["ENG-7", "ENG-7"] })).toEqual(
        result.items,
      );
      yield* api.listIssues({ ...search, query: "OPS-1" });
      expect(calls).toHaveLength(3);
      const exact = { ...search, query: "eng-1" };
      expect((yield* api.listIssues(exact)).items.map((row) => row.key)).toEqual(["ENG-1"]);
      expect((yield* api.listIssues({ ...exact, state: "closed" })).items).toEqual([]);
    }),
  );

  it.effect("reads safe rich text, orders comments and writes only explicitly chosen fields", () =>
    Effect.gen(function* () {
      const { tracker, calls } = fakePlane(({ url, method }) => {
        if (method !== "GET")
          return method === "POST" && url.pathname.endsWith("/work-items/")
            ? { sequence_id: 8 }
            : new Response(null, { status: 204 });
        if (url.pathname === root + "/work-items/ENG-7/") return item;
        if (url.pathname === path + "/states/") return page([todo, done]);
        if (url.pathname === path + "/labels/") return page([bug]);
        if (url.pathname === path + "/members/") return [alex, { ...alex, id: "u2" }];
        if (url.pathname === root + "/projects/") return projects;
        if (url.pathname === detail + "comments/")
          return page(
            ["new", "old"].map((id) => ({
              id,
              actor: alex,
              created_at: item.created_at,
              comment_html: "<p>" + id + "</p>",
            })),
            true,
          );
        return alex;
      });
      const api = yield* tracker;
      const issue = yield* api.getIssue(target);
      expect(issue.body).toContain("**auth**");
      expect(issue.body).not.toContain("javascript:");
      expect(issue.body).not.toContain("alert(1)");
      expect(issue.comments.map((comment) => comment.body)).toEqual(["old", "new"]);
      expect(issue.commentsCursor).toBe("50:1:0");
      expect(issue.states[1]).toMatchObject({ category: "closed", closeReason: "completed" });
      yield* api.setState!({ ...target, state: "Deleted" }).pipe(Effect.flip);
      yield* api.setState!({ ...target, state: "Shipped" });
      yield* api.update!({ ...target, labels: [], assignees: [issue.assignees[0]!.login, "u2"] });
      yield* api.comment!({ ...target, body: "**Fixed** <Button>" });
      const created = yield* api.create!({
        ...target,
        title: "Follow up",
        body: "See `auth`",
        labels: ["Bug"],
        assignees: [],
      });
      expect(created.url).toBe(workspace + "/browse/ENG-8/");
      expect(
        calls
          .filter((call) => call.method !== "GET")
          .map((call) => [call.method, call.url.pathname, call.body]),
      ).toEqual([
        ["PATCH", detail, { state: "s2" }],
        ["PATCH", detail, { labels: [], assignees: ["u", "u2"] }],
        [
          "POST",
          detail + "comments/",
          { comment_html: "<p><strong>Fixed</strong> &#x3C;Button></p>" },
        ],
        [
          "POST",
          path + "/work-items/",
          {
            name: "Follow up",
            description_html: "<p>See <code>auth</code></p>",
            labels: ["b"],
            assignees: [],
          },
        ],
      ]);
    }),
  );
  it.effect("shares a sidebar budget across clients and reserves interactive reads", () =>
    Effect.gen(function* () {
      const credential = {
        token: "secret",
        fields: { instance: "https://tasks.example:8443", workspace: "acme" },
      };
      const scope = "tasks.example:8443/acme/ENG";
      const { tracker, calls } = fakePlane(
        ({ url }) =>
          url.pathname === root + "/projects/"
            ? projects
            : {
                ...item,
                sequence_id: Number(url.pathname.split("-").at(-1)?.replace("/", "")),
              },
        credential,
      );
      const api = yield* tracker;
      const read = api.getIssueSummaries!({
        ...target,
        scope,
        keys: Array.from({ length: 64 }, (_, i) => "ENG-" + (i + 1)),
      });
      const [first, second] = yield* Effect.all([read, read], { concurrency: 2 });
      expect(first.filter((row) => "state" in row)).toHaveLength(50);
      expect(second).toEqual(first);
      expect(
        yield* api.getIssueSummaries!({ ...target, scope, keys: ["ENG-63", "ENG-7"] }),
      ).toMatchObject([
        { key: "ENG-63", retryAfterMs: 60_000 },
        { key: "ENG-7", title: item.name },
      ]);
      expect(calls).toHaveLength(50);
      expect(
        calls.every(
          (call) =>
            call.url.origin === "https://tasks.example:8443" && call.url.searchParams.has("fields"),
        ),
      ).toBe(true);
      const scan = yield* api
        .listIssues({
          ...target,
          scope,
          limit: 50,
          state: "open",
          sort: "updated",
          involvement: "all",
        })
        .pipe(Effect.flip);
      expect(scan.reason).toBe("rate-limited");
      expect(yield* api.getIssueLink!({ ...target, scope })).toMatchObject({
        url: "https://tasks.example:8443/acme/browse/ENG-7/",
      });
      yield* TestClock.adjust("61 seconds");
      expect(yield* api.getIssueSummaries!({ ...target, scope, keys: ["ENG-63"] })).toHaveLength(1);
    }),
  );
  it.effect("honors a 429 across operations without replaying a write", () =>
    Effect.gen(function* () {
      const { tracker, calls } = fakePlane(({ method }) =>
        method === "POST"
          ? new Response(null, { status: 429, headers: { "retry-after": "25" } })
          : item,
      );
      const api = yield* tracker;
      const error = yield* api.comment!({ ...target, body: "Done" }).pipe(Effect.flip);
      expect(error.reason).toBe("rate-limited");
      yield* api.getIssueLink!(target).pipe(Effect.flip);
      expect(calls).toHaveLength(2);
      yield* TestClock.adjust("26 seconds");
      yield* api.getIssueLink!(target);
      expect(calls.map((call) => call.method)).toEqual(["GET", "POST", "GET"]);
    }),
  );
});
