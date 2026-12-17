import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import type { IssueTrackerCredential } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as JiraApi from "./JiraApi.ts";

const CLOUD: IssueTrackerCredential = {
  token: "tok_cloud",
  fields: { site: "acme", email: "bot@acme.test" },
};
const DC: IssueTrackerCredential = {
  token: "pat_dc",
  fields: { site: "jira.acme.test" },
};

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

function fakeJira(
  answers: Record<string, (seen: Seen) => unknown>,
  stored: IssueTrackerCredential = CLOUD,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        const body = request.body;
        const seen: Seen = {
          method: request.method,
          path: url.pathname,
          query: url.searchParams,
          authorization: request.headers.authorization,
          body: body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
        };
        requests.push(seen);
        const answer = answers[`${seen.method} ${seen.path}`];
        const answered = answer?.(seen);
        const response =
          answered instanceof Response
            ? answered
            : answer === undefined
              ? Response.json({ errorMessages: [`No answer for ${seen.path}`] }, { status: 400 })
              : answered === undefined
                ? new Response(null, { status: 204 })
                : Response.json(answered);
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: { get: () => Effect.succeedSome(stored) },
    }),
  );
  const api = Effect.service(JiraApi.JiraApi).pipe(
    Effect.provide(JiraApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { api, requests };
}

const history = (id: number, created = "2026-07-01T10:00:00.000+0200") => ({
  id: String(id),
  created,
  author: { accountId: "acc_theo", displayName: "Theo" },
  items: [
    { field: "labels", fieldId: "labels", from: null, fromString: null, to: "j4", toString: "j4" },
  ],
});

const comment = (id: number, body: unknown, extra: Record<string, unknown> = {}) => ({
  id: String(id),
  created: `2026-07-01T10:0${id % 10}:00.000+0200`,
  updated: `2026-07-01T10:0${id % 10}:30.000+0200`,
  author: { accountId: "acc_theo", displayName: "Theo" },
  body,
  ...extra,
});

const adfMention = (id: string) => ({
  type: "doc",
  version: 1,
  content: [
    {
      type: "paragraph",
      content: [
        { type: "mention", attrs: { id, text: "@J4" } },
        { type: "text", text: " do it" },
      ],
    },
  ],
});

const serviceDesk = { fields: { project: { key: "SD", projectTypeKey: "service_desk" } } };
const software = { fields: { project: { key: "ENG", projectTypeKey: "software" } } };

describe("JiraApi agent calls", () => {
  it.effect("addComment returns the id and stores properties atomically on Cloud", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira({
        "GET /rest/api/3/issue/ENG-1": () => software,
        "POST /rest/api/3/issue/ENG-1/comment": () => ({ id: "10042" }),
      });
      const jira = yield* api;
      const created = yield* jira.addComment("ENG-1", { type: "doc", content: [] }, undefined, {
        properties: [{ key: "j4.outboxId", value: "out_1" }],
      });
      expect(created).toEqual({ id: "10042" });
      const post = requests.find((r) => r.method === "POST");
      expect(post?.authorization).toBe(`Basic ${btoa("bot@acme.test:tok_cloud")}`);
      expect(post?.body).toEqual({
        body: { type: "doc", content: [] },
        properties: [{ key: "j4.outboxId", value: "out_1" }],
      });
    }),
  );

  it.effect("addComment on Data Center sends wiki text with Bearer, no extra properties", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira(
        {
          "GET /rest/api/2/issue/ENG-1": () => software,
          "POST /rest/api/2/issue/ENG-1/comment": () => ({ id: "7" }),
        },
        DC,
      );
      const jira = yield* api;
      const created = yield* jira.addComment("ENG-1", "h1. J4 Code", undefined, {
        properties: [{ key: "j4.outboxId", value: "out_1" }],
      });
      expect(created.id).toBe("7");
      const post = requests.find((r) => r.method === "POST");
      expect(post?.authorization).toBe("Bearer pat_dc");
      expect(post?.body).toEqual({ body: "h1. J4 Code" });
    }),
  );

  it.effect("editComment keeps the Service Management internal property", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira({
        "GET /rest/api/3/issue/SD-1": () => serviceDesk,
        "PUT /rest/api/3/issue/SD-1/comment/55": () => ({ id: "55" }),
      });
      const jira = yield* api;
      yield* jira.editComment("SD-1", "55", { type: "doc", content: [] });
      const put = requests.find((r) => r.method === "PUT");
      expect(put?.body).toEqual({
        body: { type: "doc", content: [] },
        properties: [{ key: "sd.public.comment", value: { internal: true } }],
      });
    }),
  );

  it.effect("editComment on Data Center edits through v2 with a string body", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira(
        {
          "GET /rest/api/2/issue/ENG-1": () => software,
          "PUT /rest/api/2/issue/ENG-1/comment/9": () => ({ id: "9" }),
        },
        DC,
      );
      const jira = yield* api;
      yield* jira.editComment("ENG-1", "9", "*bold*");
      expect(requests.find((r) => r.method === "PUT")?.body).toEqual({ body: "*bold*" });
    }),
  );

  it.effect("reads the Cloud changelog from the last page back and filters by cursor", () =>
    Effect.gen(function* () {
      const all = Array.from({ length: 250 }, (_, i) => history(i + 1));
      const { api, requests } = fakeJira({
        "GET /rest/api/3/issue/ENG-1/changelog": (seen) => {
          const startAt = Number(seen.query.get("startAt"));
          const max = Number(seen.query.get("maxResults"));
          return { values: all.slice(startAt, startAt + max), total: all.length, startAt };
        },
      });
      const jira = yield* api;
      let gated = 0;
      const read = yield* jira.changelogSince({
        key: "ENG-1",
        afterId: "248",
        gate: Effect.sync(() => void (gated += 1)),
      });
      expect(read.histories.map((h) => h.id)).toEqual(["249", "250"]);
      expect(read.latestId).toBe("250");
      expect(read.truncated).toBe(false);
      // first page for the total, then only the last page.
      expect(requests).toHaveLength(2);
      expect(gated).toBe(2);
    }),
  );

  it.effect("seeds a changelog cursor from a creation time", () =>
    Effect.gen(function* () {
      const values = [
        history(1, "2026-07-01T10:00:00.000+0200"),
        history(2, "2026-07-02T10:00:00.000+0200"),
      ];
      const { api } = fakeJira({
        "GET /rest/api/3/issue/ENG-1/changelog": () => ({ values, total: 2 }),
      });
      const jira = yield* api;
      const read = yield* jira.changelogSince({
        key: "ENG-1",
        createdAfter: "2026-07-01T12:00:00.000+0000",
      });
      expect(read.histories.map((h) => h.id)).toEqual(["2"]);
      expect(read.latestId).toBe("2");
    }),
  );

  it.effect("Data Center reads the embedded changelog and filters it", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira(
        {
          "GET /rest/api/2/issue/ENG-1": () => ({
            changelog: { histories: [history(3), history(1), history(2)] },
          }),
        },
        DC,
      );
      const jira = yield* api;
      const read = yield* jira.changelogSince({ key: "ENG-1", afterId: 1 });
      expect(read.histories.map((h) => h.id)).toEqual(["2", "3"]);
      expect(requests[0]?.query.get("expand")).toBe("changelog");
    }),
  );

  it.effect("comments since a cursor: ascending, text, mentions, internal and properties", () =>
    Effect.gen(function* () {
      const comments = [
        comment(1, adfMention("acc_bot")),
        comment(2, adfMention("acc_bot"), {
          jsdPublic: false,
          properties: [{ key: "j4.outboxId", value: "out_9" }],
        }),
        comment(3, { type: "doc", version: 1, content: [] }),
      ];
      const { api, requests } = fakeJira({
        "GET /rest/api/3/issue/ENG-1/comment": () => ({ comments, total: 3 }),
      });
      const jira = yield* api;
      const read = yield* jira.commentsSince({ key: "ENG-1", afterId: "1" });
      expect(read.comments.map((c) => c.id)).toEqual(["2", "3"]);
      const second = read.comments[0];
      expect(second?.mentions).toEqual(["acc_bot"]);
      expect(second?.internal).toBe(true);
      expect(second?.properties["j4.outboxId"]).toBe("out_9");
      expect(second?.updated).toBe("2026-07-01T10:02:30.000+0200");
      expect(second?.text).toContain("do it");
      expect(requests[0]?.query.get("orderBy")).toBe("created");
      expect(requests[0]?.query.get("expand")).toBe("properties");
    }),
  );

  it.effect("comments since pages from the end when there are more than a page", () =>
    Effect.gen(function* () {
      const all = Array.from({ length: 150 }, (_, i) => comment(i + 1, "x"));
      const { api, requests } = fakeJira({
        "GET /rest/api/3/issue/ENG-1/comment": (seen) => {
          const startAt = Number(seen.query.get("startAt"));
          const max = Number(seen.query.get("maxResults"));
          return { comments: all.slice(startAt, startAt + max), total: all.length };
        },
      });
      const jira = yield* api;
      const read = yield* jira.commentsSince({ key: "ENG-1", afterId: "148" });
      expect(read.comments.map((c) => c.id)).toEqual(["149", "150"]);
      expect(requests).toHaveLength(2);
    }),
  );

  it.effect("Data Center comments read wiki text and [~name] mentions", () =>
    Effect.gen(function* () {
      const { api } = fakeJira(
        {
          "GET /rest/api/2/issue/ENG-1/comment": () => ({
            comments: [comment(1, "hi [~j4bot] and [~accountid:abc123]")],
            total: 1,
          }),
        },
        DC,
      );
      const jira = yield* api;
      const read = yield* jira.commentsSince({ key: "ENG-1" });
      expect(read.comments[0]?.mentions).toEqual(["j4bot", "abc123"]);
      expect(JiraApi.mentionsAccount(read.comments[0]?.body, { name: "J4Bot" })).toBe(true);
      expect(JiraApi.mentionsAccount(read.comments[0]?.body, { accountId: "zzz" })).toBe(false);
    }),
  );

  it("mentionsAccount reads ADF mention nodes by accountId", () => {
    expect(JiraApi.mentionsAccount(adfMention("acc_bot"), { accountId: "acc_bot" })).toBe(true);
    expect(JiraApi.mentionsAccount(adfMention("acc_x"), { accountId: "acc_bot" })).toBe(false);
  });

  it.effect("recent comments are newest first with properties", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira({
        "GET /rest/api/3/issue/ENG-1/comment": () => ({
          comments: [comment(2, "b", { properties: [{ key: "j4.outboxId", value: "out_7" }] })],
          total: 2,
        }),
      });
      const jira = yield* api;
      const recent = yield* jira.getRecentComments("ENG-1", 5);
      expect(recent.map((c) => c.id)).toEqual(["2"]);
      expect(recent[0]?.properties["j4.outboxId"]).toBe("out_7");
      expect(requests[0]?.query.get("orderBy")).toBe("-created");
      expect(requests[0]?.query.get("maxResults")).toBe("5");
      expect(requests[0]?.query.get("expand")).toBe("properties");
    }),
  );

  it.effect("comment properties: set, get, absent", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira({
        "PUT /rest/api/3/comment/5/properties/j4.outboxId": () => undefined,
        "GET /rest/api/3/comment/5/properties/j4.outboxId": () => ({
          key: "j4.outboxId",
          value: "out_1",
        }),
        "GET /rest/api/3/comment/6/properties/j4.outboxId": () =>
          new Response(JSON.stringify({ errorMessages: ["no"] }), { status: 404 }),
      });
      const jira = yield* api;
      expect(yield* jira.setCommentProperty("ENG-1", "5", "j4.outboxId", "out_1")).toBe(true);
      expect(requests[0]?.body).toBe("out_1");
      expect(yield* jira.getCommentProperty("ENG-1", "5", "j4.outboxId")).toBe("out_1");
      expect(yield* jira.getCommentProperty("ENG-1", "6", "j4.outboxId")).toBeUndefined();
    }),
  );

  it.effect("Data Center without comment properties reports false", () =>
    Effect.gen(function* () {
      const { api } = fakeJira(
        {
          "PUT /rest/api/2/comment/5/properties/j4.outboxId": () =>
            new Response(JSON.stringify({ errorMessages: ["no"] }), { status: 404 }),
        },
        DC,
      );
      const jira = yield* api;
      expect(yield* jira.setCommentProperty("ENG-1", "5", "j4.outboxId", "x")).toBe(false);
    }),
  );

  it.effect("global admin permission is read without an issue key", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira({
        "GET /rest/api/3/mypermissions": () => ({
          permissions: { ADMINISTER: { havePermission: true } },
        }),
      });
      const jira = yield* api;
      expect(yield* jira.hasGlobalAdmin).toBe(true);
      expect(requests[0]?.query.get("permissions")).toBe("ADMINISTER");
      expect(requests[0]?.query.has("issueKey")).toBe(false);
    }),
  );

  it.effect("global admin is false when the permission is missing", () =>
    Effect.gen(function* () {
      const { api } = fakeJira(
        { "GET /rest/api/2/mypermissions": () => ({ permissions: {} }) },
        DC,
      );
      const jira = yield* api;
      expect(yield* jira.hasGlobalAdmin).toBe(false);
    }),
  );

  it.effect("webhooks register, update and delete outside /rest/api/", () =>
    Effect.gen(function* () {
      const input = {
        name: "J4 Code agent (host)",
        url: "https://j4.example/api/hooks/jira-agent/tok",
        events: ["jira:issue_created", "comment_created"],
        jql: "project in (ENG)",
        secret: "s3cret",
      };
      const { api, requests } = fakeJira({
        "POST /rest/webhooks/1.0/webhook": () => ({
          self: "https://acme.atlassian.net/rest/webhooks/1.0/webhook/42",
        }),
        "PUT /rest/webhooks/1.0/webhook/42": () => ({ name: input.name }),
        "DELETE /rest/webhooks/1.0/webhook/42": () => undefined,
      });
      const jira = yield* api;
      expect(yield* jira.registerWebhook(input)).toEqual({ id: "42" });
      yield* jira.updateWebhook("42", input);
      yield* jira.deleteWebhook("42");
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        "POST /rest/webhooks/1.0/webhook",
        "PUT /rest/webhooks/1.0/webhook/42",
        "DELETE /rest/webhooks/1.0/webhook/42",
      ]);
      expect(requests[0]?.body).toEqual({
        name: input.name,
        url: input.url,
        events: input.events,
        filters: { "issue-related-events-section": "project in (ENG)" },
        secret: "s3cret",
        excludeBody: false,
      });
    }),
  );

  it.effect("Data Center webhooks use Bearer and the filters section", () =>
    Effect.gen(function* () {
      const { api, requests } = fakeJira(
        {
          "POST /rest/webhooks/1.0/webhook": () => ({
            self: "https://jira.acme.test/rest/webhooks/1.0/webhook/7",
          }),
        },
        DC,
      );
      const jira = yield* api;
      const created = yield* jira.registerWebhook({
        name: "n",
        url: "https://j4.example/h",
        events: ["jira:issue_updated"],
        jql: "project in (ENG)",
      });
      expect(created.id).toBe("7");
      expect(requests[0]?.authorization).toBe("Bearer pat_dc");
      expect(requests[0]?.body).toEqual({
        name: "n",
        url: "https://j4.example/h",
        events: ["jira:issue_updated"],
        excludeBody: false,
        filters: { "issue-related-events-section": "project in (ENG)" },
      });
    }),
  );

  it.effect(
    "getAgentIssue returns labels, assignee, project, status and transition categories",
    () =>
      Effect.gen(function* () {
        const { api, requests } = fakeJira({
          "GET /rest/api/3/issue/ENG-1": () => ({
            id: "1",
            key: "ENG-1",
            fields: {
              summary: "S",
              status: { name: "To Do", statusCategory: { key: "new" } },
              project: { key: "ENG", projectTypeKey: "software" },
              assignee: { accountId: "acc_bot", displayName: "J4" },
              creator: { accountId: "acc_alice", displayName: "Alice" },
              labels: ["j4", "j4:chat"],
              created: "2026-07-01T10:00:00.000+0200",
              updated: "2026-07-02T10:00:00.000+0200",
            },
            transitions: [
              {
                id: "11",
                name: "Start",
                to: { name: "In Progress", statusCategory: { key: "indeterminate" } },
              },
            ],
          }),
        });
        const jira = yield* api;
        const issue = yield* jira.getAgentIssue("ENG-1");
        expect(issue).toMatchObject({
          key: "ENG-1",
          projectKey: "ENG",
          labels: ["j4", "j4:chat"],
          assignee: { accountId: "acc_bot" },
          creator: { accountId: "acc_alice" },
          created: "2026-07-01T10:00:00.000+0200",
          status: { name: "To Do", categoryKey: "new" },
          transitions: [{ id: "11", to: { name: "In Progress", categoryKey: "indeterminate" } }],
        });
        expect(requests[0]?.query.get("expand")).toBe("transitions");
        expect(requests[0]?.query.get("fields")?.split(",")).toContain("creator");
      }),
  );

  it.effect("search pages by nextPageToken on Cloud and by startAt on Data Center", () =>
    Effect.gen(function* () {
      const cloud = fakeJira({
        "POST /rest/api/3/search/jql": (seen) =>
          (seen.body as { nextPageToken?: string }).nextPageToken === undefined
            ? { issues: [], nextPageToken: "tok2" }
            : { issues: [] },
      });
      const cloudApi = yield* cloud.api;
      const first = yield* cloudApi.search({ jql: "project = ENG", limit: 50 });
      expect(first.nextPageToken).toBe("tok2");
      const second = yield* cloudApi.search({ jql: "x", limit: 50, pageToken: "tok2" });
      expect(second.nextPageToken).toBeNull();
      expect(cloud.requests[1]?.body).toMatchObject({ nextPageToken: "tok2" });

      const dc = fakeJira(
        {
          "POST /rest/api/2/search": (seen) => {
            const startAt = (seen.body as { startAt: number }).startAt;
            return {
              issues: [
                {
                  id: "1",
                  key: "ENG-1",
                  fields: { summary: "s", status: { name: "x" }, created: "c", updated: "u" },
                },
              ],
              startAt,
              total: 2,
            };
          },
        },
        DC,
      );
      const dcApi = yield* dc.api;
      const page = yield* dcApi.search({ jql: "x", limit: 1 });
      expect(page.nextPageToken).toBe("1");
      const last = yield* dcApi.search({ jql: "x", limit: 1, pageToken: "1" });
      expect(last.nextPageToken).toBeNull();
      expect(dc.requests[1]?.body).toMatchObject({ startAt: 1 });
    }),
  );

  it.effect("a 401 is typed as unauthorized, a 429 carries retryAt", () =>
    Effect.gen(function* () {
      const { api } = fakeJira({
        "GET /rest/api/3/issue/ENG-1": () => new Response("{}", { status: 401 }),
        "GET /rest/api/3/issue/ENG-2": () =>
          new Response("{}", { status: 429, headers: { "retry-after": "5" } }),
      });
      const jira = yield* api;
      const unauthorized = yield* Effect.flip(jira.getAgentIssue("ENG-1"));
      expect(JiraApi.isUnauthorized(unauthorized)).toBe(true);
      yield* TestClock.adjust("1 minute");
      const limited = yield* Effect.flip(jira.getAgentIssue("ENG-2"));
      expect(limited.reason).toBe("rate-limited");
      expect(limited.retryAt).toBe((yield* Clock.currentTimeMillis) + 5_000);
      expect(JiraApi.isUnauthorized(limited)).toBe(false);
    }),
  );
});
