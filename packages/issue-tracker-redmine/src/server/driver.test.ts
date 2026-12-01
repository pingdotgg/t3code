// @effect-diagnostics-next-line nodeBuiltinImport:off - Observe credential handling across real HTTP redirects.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import { make, parseRedmineIssueUrl } from "./driver.ts";

const credential = {
  token: "test-secret",
  fields: { site: "https://tracker.example.com/redmine" },
};
const target = { cwd: "/w/project", host: "redmine", scope: credential.fields.site, key: "42" };
const issue = {
  id: 42,
  subject: "Bootstrap",
  description: "Install once",
  status: { id: 6, name: "Finished" },
  author: { id: 22, name: "Ada" },
  assigned_to: { id: 23, name: "Sam" },
  created_on: "2026-10-01T10:00:00Z",
  updated_on: "2026-10-02T10:00:00Z",
  journals: [
    {
      id: 70,
      notes: "Verified",
      user: { id: 23, name: "Sam" },
      created_on: "2026-10-02T10:00:00Z",
      private_notes: true,
    },
  ],
};

function harness(answer?: (path: string) => Response | undefined, hang = false) {
  const requests: { url: string; key: string | undefined; query: string }[] = [];
  const http = HttpClient.make((request) => {
    if (hang) return Effect.never;
    return Effect.sync(() => {
      requests.push({
        url: request.url,
        key: request.headers["x-redmine-api-key"],
        query: JSON.stringify(request.urlParams.params),
      });
      const response =
        answer?.(new URL(request.url).pathname) ??
        Response.json(
          request.url.endsWith("/users/current.json")
            ? { user: { id: 22, login: "ada", api_key: "never-expose" } }
            : request.url.endsWith("/issue_statuses.json")
              ? { issue_statuses: [{ id: 6, name: "Finished", is_closed: true }] }
              : request.url.endsWith("/issues.json")
                ? { issues: [issue], total_count: 2 }
                : { issue },
        );
      return HttpClientResponse.fromWeb(request, response);
    });
  });
  return {
    requests,
    tracker: make.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(IssueTrackerHost.IssueTrackerHost, {
        credentials: { get: () => Effect.succeedSome(credential) },
      }),
    ),
  };
}

const serve = Effect.fn("serveRedirectTest")(function* (handler: NodeHttp.RequestListener) {
  const server = NodeHttp.createServer(handler);
  yield* Effect.acquireRelease(
    Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))),
    () =>
      Effect.promise(
        () =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
  const address = server.address();
  if (address === null || typeof address === "string") return yield* Effect.die("No test port");
  return `http://127.0.0.1:${address.port}`;
});

describe("Redmine", () => {
  it("keeps independent sites, ports and subpaths in link identities", () => {
    expect(
      parseRedmineIssueUrl(new URL("https://tracker.example.com/redmine/issues/42#change-70")),
    ).toEqual({
      host: "redmine",
      scope: credential.fields.site,
      workspace: credential.fields.site,
      key: "42",
    });
    expect(parseRedmineIssueUrl(new URL("https://tracker.example.com:8443/issues/42"))?.scope).toBe(
      "https://tracker.example.com:8443",
    );
    for (const url of [
      "http://tracker.example.com/issues/42",
      "https://u:p@tracker.example.com/issues/42",
      "https://tracker.example.com/issues/0",
      "https://tracker.example.com/issues/42/extra",
    ]) {
      expect(parseRedmineIssueUrl(new URL(url))).toBeNull();
    }
  });
  it.effect(
    "probes credentials without returning the API key, then reads status and private notes",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const tracker = yield* h.tracker;
        expect(yield* tracker.probeCredential(credential)).toEqual({
          account: "ada",
          workspace: credential.fields.site,
          scopes: [{ key: credential.fields.site, name: "tracker.example.com" }],
        });
        const detail = yield* tracker.getIssue(target);
        expect(detail).toMatchObject({
          title: "Bootstrap",
          state: { category: "closed", name: "Finished" },
          comments: [{ id: "70", body: "Verified", internal: true }],
          viewerPermissions: { comment: false },
        });
        expect(JSON.stringify(detail)).not.toContain("never-expose");
        expect(
          h.requests.every(
            (r) => r.url.startsWith(credential.fields.site + "/") && r.key === credential.token,
          ),
        ).toBe(true);
      }),
  );
  it.effect("refuses another site's scope before sending any credential", () =>
    Effect.gen(function* () {
      const h = harness();
      const tracker = yield* h.tracker;
      expect(
        yield* tracker.getIssue({ ...target, scope: "https://evil.example.com" }).pipe(Effect.flip),
      ).toMatchObject({ reason: "not-found" });
      expect(h.requests).toHaveLength(0);
    }),
  );
  it.effect("paginates listings and applies viewer and closed-state filters", () =>
    Effect.gen(function* () {
      const h = harness();
      const tracker = yield* h.tracker;
      const page = yield* tracker.listIssues({
        ...target,
        state: "all",
        involvement: "assigned",
        viewer: "22",
        sort: "updated",
        limit: 1,
      });
      expect(page.nextCursor).toBe("1");
      expect(page.items[0]?.state.category).toBe("closed");
      expect(h.requests[0]?.query).toContain('"assigned_to_id","22"');
      expect(h.requests[0]?.query).toContain('"status_id","*"');
    }),
  );
  it.effect.each([
    { status: 401, reason: "unauthenticated" },
    { status: 404, reason: "not-found" },
    { status: 429, reason: "rate-limited" },
    { status: 500, reason: "failed" },
  ] as const)("reports HTTP $status without leaking a response body", ({ status, reason }) =>
    Effect.gen(function* () {
      const h = harness(
        () => new Response("secret upstream body", { status, headers: { "Retry-After": "5" } }),
      );
      const tracker = yield* h.tracker;
      const error = yield* tracker.getIssue(target).pipe(Effect.flip);
      expect(error.reason).toBe(reason);
      expect(error.detail).not.toContain("secret");
    }),
  );
  it.effect("times out an upstream that never answers", () =>
    Effect.gen(function* () {
      const tracker = yield* harness(undefined, true).tracker;
      const fiber = yield* tracker.getIssue(target).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("31 seconds");
      expect(yield* Fiber.await(fiber)).toMatchObject({
        _tag: "Success",
        value: { reason: "failed", cause: expect.anything() },
      });
    }),
  );
  it.live("refuses redirects before another origin receives the API key", () =>
    Effect.gen(function* () {
      const received: string[] = [];
      const receiver = yield* serve((request, response) => {
        received.push(String(request.headers["x-redmine-api-key"] ?? ""));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ user: { id: 22, login: "ada" } }));
      });
      const redirector = yield* serve((_request, response) => {
        response.writeHead(302, { location: `${receiver}/redirected` });
        response.end();
      });
      const tracker = yield* make.pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
          // @effect-diagnostics-next-line globalFetch:off - Preserve native redirect behavior under the injected transport.
          globalThis.fetch(
            new URL(String(input)).hostname === "tracker.example.com"
              ? `${redirector}/start`
              : input,
            init,
          ),
        ),
        Effect.provideService(IssueTrackerHost.IssueTrackerHost, {
          credentials: { get: () => Effect.succeedSome(credential) },
        }),
      );
      const result = yield* tracker.probeCredential(credential).pipe(Effect.result);
      expect(received).toEqual([]);
      expect(result._tag).toBe("Failure");
    }),
  );
  it.effect("keeps the immediate transport failure as cause without exposing it in detail", () =>
    Effect.gen(function* () {
      let original: HttpClientError.HttpClientError | undefined;
      const tracker = yield* make.pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            original = new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error("synthetic network failure"),
              }),
            });
            return Effect.fail(original);
          }),
        ),
        Effect.provideService(IssueTrackerHost.IssueTrackerHost, {
          credentials: { get: () => Effect.succeedSome(credential) },
        }),
      );
      const error = yield* tracker.getIssue(target).pipe(Effect.flip);
      expect(error.cause).toBe(original);
      expect(error.detail).not.toContain("synthetic network failure");
      expect(JSON.stringify(error)).not.toContain(credential.token);
    }),
  );
  it.effect("keeps invalid response decoding failures as cause", () =>
    Effect.gen(function* () {
      const tracker = yield* harness(() => Response.json({ issue: {} })).tracker;
      const error = yield* tracker.getIssue(target).pipe(Effect.flip);
      expect(error.cause).toBeDefined();
    }),
  );
});
