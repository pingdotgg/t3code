import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as JiraApi from "./JiraApi.ts";
import * as JiraIssueTracker from "./JiraIssueTracker.ts";

const STORED: IssueTrackerCredential = {
  token: "tok_stored",
  fields: { site: "acme", email: "julius@acme.test" },
};

const user = (accountId: string, displayName: string) => ({
  accountId,
  displayName,
  emailAddress: `${displayName.toLowerCase()}@acme.test`,
  avatarUrls: { "48x48": `https://avatars.test/${accountId}` },
});
const JULIUS = user("acc_julius", "Julius");
const THEO = user("acc_theo", "Theo");

const status = (name: string, category: string) => ({ name, statusCategory: { key: category } });
const TODO = status("To Do", "new");
const IN_PROGRESS = status("In Progress", "indeterminate");
const DONE = status("Done", "done");

const issue = (key: string, fields: Record<string, unknown> = {}, extra = {}) => ({
  id: `id_${key}`,
  key,
  fields: {
    summary: `Issue ${key}`,
    status: IN_PROGRESS,
    project: { key: key.split("-")[0] },
    reporter: JULIUS,
    assignee: THEO,
    labels: ["bug"],
    created: "2026-07-01T10:00:00.000+0200",
    updated: "2026-07-02T10:00:00.000+0000",
    resolutiondate: null,
    ...fields,
  },
  ...extra,
});

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly authorization: string | undefined;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

/** Answers each request by `METHOD /path`, the way the site would. */
function fakeJira(
  answers: Record<string, (seen: Seen) => unknown>,
  stored: IssueTrackerCredential | null = STORED,
  beforeAnswer?: (seen: Seen) => Effect.Effect<void>,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, _url, signal) =>
      Effect.gen(function* () {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        const body = request.body;
        const seen: Seen = {
          method: request.method,
          url: url.origin,
          path: url.pathname,
          query: url.searchParams,
          authorization: request.headers.authorization,
          body: body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
          signal,
        };
        requests.push(seen);
        if (beforeAnswer !== undefined) yield* beforeAnswer(seen);
        const answer =
          answers[`${seen.method} ${seen.url}${seen.path}`] ??
          answers[`${seen.method} ${seen.path}`] ??
          // A site that takes the token always answers this.
          (seen.path === "/rest/api/3/myself" ? () => JULIUS : undefined);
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
      credentials: { get: () => Effect.succeed(Option.fromNullishOr(stored)) },
    }),
  );
  // Every write this tracker declares is implemented; the type says so for the calls below.
  const tracker = JiraIssueTracker.make.pipe(
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<Pick<StandaloneIssueTrackerApi, "create" | "comment" | "update" | "setState">>,
    ),
    Effect.provide(JiraApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, requests };
}

const target = { cwd: "/w/web", host: "atlassian.net", scope: "ENG" };
const listInput = {
  ...target,
  state: "open",
  involvement: "all",
  viewer: "Julius",
  limit: 30,
  sort: "updated",
} as const;

describe("JiraIssueTracker", () => {
  it.effect("vets a credential against its own site before anything is stored", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeJira(
        {
          "GET /rest/api/3/myself": () => JULIUS,
          "GET /rest/api/3/project/search": () => ({
            values: [{ key: "ENG", name: "Engineering" }],
          }),
        },
        null,
      );
      const api = yield* tracker;
      const probe = yield* api.probeCredential({
        token: "tok_new",
        fields: { site: "https://other.atlassian.net/jira/software", email: "j@acme.test" },
      });
      expect(probe).toEqual({
        account: "Julius",
        workspace: "other.atlassian.net",
        scopes: [{ key: "ENG", name: "Engineering" }],
      });
      expect(new Set(requests.map((request) => request.url))).toEqual(
        new Set(["https://other.atlassian.net"]),
      );
      expect(requests[0]?.authorization).toBe(`Basic ${btoa("j@acme.test:tok_new")}`);

      const refused = yield* api
        .probeCredential({ token: "t", fields: { site: "http://plain.test", email: "j@a.test" } })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("unauthenticated");
    }),
  );

  it.effect("lists a project's issues with every filter in the query", () =>
    Effect.gen(function* () {
      const { tracker } = fakeJira({
        "GET /rest/api/3/user/search": () => [user("acc_other", "Theodore"), THEO],
        "POST /rest/api/3/search/jql": ({ body }) => {
          expect(body).toMatchObject({
            jql:
              'project = "ENG" AND statusCategory != Done AND assignee = currentUser() ' +
              'AND assignee = "acc_theo" AND labels = "bug" ' +
              'AND (text ~ "12" OR key = "ENG-12") ORDER BY created DESC',
            maxResults: 30,
            nextPageToken: "page2",
          });
          return {
            issues: [
              issue("ENG-2", { status: DONE, resolutiondate: "2026-07-03T00:00:00.000+0000" }),
            ],
            nextPageToken: "page3",
          };
        },
      });
      const api = yield* tracker;
      const page = yield* api.listIssues({
        ...listInput,
        involvement: "assigned",
        assignee: "Theo",
        labels: ["bug"],
        query: "12",
        sort: "created",
        cursor: "page2",
      });
      expect(page.nextCursor).toBe("page3");
      expect(page.items).toEqual([
        {
          key: "ENG-2",
          displayKey: "ENG-2",
          title: "Issue ENG-2",
          url: "https://acme.atlassian.net/browse/ENG-2",
          author: { login: "Julius", name: "Julius", avatarUrl: "https://avatars.test/acc_julius" },
          state: { category: "closed", name: "Done" },
          createdAt: "2026-07-01T08:00:00.000Z",
          updatedAt: "2026-07-02T10:00:00.000Z",
          closedAt: "2026-07-03T00:00:00.000Z",
          assignees: [{ login: "Theo", name: "Theo", avatarUrl: "https://avatars.test/acc_theo" }],
          labels: [{ name: "bug", color: null }],
          commentCount: 0,
        },
      ]);
    }),
  );

  it.effect("reads an issue with the moves its workflow offers and what the account may do", () =>
    Effect.gen(function* () {
      const { tracker } = fakeJira({
        "GET /rest/api/3/myself": () => JULIUS,
        "GET /rest/api/3/issue/ENG-7": ({ query }) => {
          expect(query.get("expand")).toBe("transitions,changelog");
          return issue(
            "ENG-7",
            {
              description: {
                type: "doc",
                content: [{ type: "paragraph", content: [{ type: "text", text: "Body" }] }],
              },
            },
            {
              transitions: [
                { id: "31", name: "Finish", to: DONE },
                { id: "11", name: "Back", to: TODO },
              ],
              changelog: {
                histories: [
                  {
                    id: "h1",
                    author: THEO,
                    created: "2026-07-02T09:00:00.000+0000",
                    items: [
                      { field: "status", fromString: "Done", toString: "In Progress" },
                      { field: "resolution", fromString: "Done", toString: null },
                      { field: "labels", fromString: "old bug", toString: "bug new" },
                      { field: "assignee", fromString: "Julius", toString: "Theo" },
                      { field: "summary", fromString: "Was", toString: "Issue ENG-7" },
                      { field: "Rank", fromString: "", toString: "Ranked higher" },
                    ],
                  },
                ],
              },
            },
          );
        },
        "GET /rest/api/3/issue/ENG-7/comment": ({ query }) => {
          expect(query.get("orderBy")).toBe("-created");
          return {
            total: 51,
            comments: [
              {
                id: "c9",
                author: THEO,
                created: "2026-07-02T11:00:00.000+0000",
                body: {
                  type: "doc",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Hi" }] }],
                },
              },
            ],
          };
        },
        "GET /rest/api/3/mypermissions": ({ query }) => {
          expect(query.get("issueKey")).toBe("ENG-7");
          return {
            permissions: {
              TRANSITION_ISSUES: { havePermission: true },
              ADD_COMMENTS: { havePermission: true },
              EDIT_ISSUES: { havePermission: false },
              ASSIGN_ISSUES: { havePermission: true },
            },
          };
        },
      });
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "eng-7" });
      expect(detail).toMatchObject({
        key: "ENG-7",
        body: "Body",
        viewer: "Julius",
        commentCount: 51,
        commentsCursor: "1",
        state: { category: "open", name: "In Progress" },
        // The current status sits among the ones it can move to, in board order.
        states: [
          { category: "open", name: "To Do" },
          { category: "open", name: "In Progress" },
          { category: "closed", name: "Done" },
        ],
        viewerPermissions: {
          setState: true,
          comment: true,
          edit: false,
          labels: false,
          assignees: true,
        },
        comments: [
          {
            id: "c9",
            body: "Hi",
            url: "https://acme.atlassian.net/browse/ENG-7?focusedCommentId=c9",
          },
        ],
      });
      expect(detail.events.map((event) => [event.kind, event.detail])).toEqual([
        ["reopened", "In Progress"],
        ["labeled", "new"],
        ["unlabeled", "old"],
        ["unassigned", "Julius"],
        ["assigned", "Theo"],
        ["renamed", "Issue ENG-7"],
      ]);
    }),
  );

  it.effect("moves an issue by the transition that leads to the named status", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeJira({
        "GET /rest/api/3/issue/ENG-7": () =>
          issue(
            "ENG-7",
            {},
            {
              transitions: [
                { id: "31", name: "Finish", to: DONE },
                { id: "41", name: "Cancel", to: DONE },
              ],
            },
          ),
        "POST /rest/api/3/issue/ENG-7/transitions": () => undefined,
      });
      const api = yield* tracker;
      // Two moves reach Done, so the status alone does not say which runs.
      const ambiguous = yield* api
        .setState({ ...target, key: "ENG-7", state: "Done" })
        .pipe(Effect.flip);
      expect(ambiguous.detail).toContain('"Finish", "Cancel"');
      yield* api.setState({ ...target, key: "ENG-7", state: "Finish" });
      expect(requests.at(-1)?.body).toEqual({ transition: { id: "31" } });

      const refused = yield* api
        .setState({ ...target, key: "ENG-7", state: "To Do" })
        .pipe(Effect.flip);
      expect(refused.detail).toBe(
        'This issue\'s workflow has no move to "To Do" from "In Progress".',
      );
      // A key from another project is refused before Jira is asked anything.
      const before = requests.length;
      const foreign = yield* api
        .setState({ ...target, key: "OPS-1", state: "Done" })
        .pipe(Effect.flip);
      expect(foreign.detail).toBe("OPS-1 does not belong to Jira project ENG.");
      expect(requests).toHaveLength(before);
    }),
  );

  it.effect("files an issue as a Task with names turned into what Jira addresses", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeJira({
        "GET /rest/api/3/issue/createmeta/ENG/issuetypes": () => ({
          issueTypes: [
            { id: "5", name: "Sub-task", subtask: true },
            { id: "1", name: "Bug" },
            { id: "3", name: "Task" },
          ],
        }),
        "GET /rest/api/3/user/assignable/search": () => [JULIUS, THEO],
        "POST /rest/api/3/issue": () => ({ id: "1", key: "ENG-9" }),
      });
      const api = yield* tracker;
      const created = yield* api.create({
        ...target,
        title: "New",
        body: "Hello",
        labels: ["bug"],
        assignees: ["theo@acme.test"],
      });
      expect(created).toEqual({
        key: "ENG-9",
        displayKey: "ENG-9",
        url: "https://acme.atlassian.net/browse/ENG-9",
      });
      expect(requests.at(-1)?.body).toEqual({
        fields: {
          project: { key: "ENG" },
          issuetype: { id: "3" },
          summary: "New",
          description: {
            version: 1,
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }],
          },
          labels: ["bug"],
          assignee: { accountId: "acc_theo" },
        },
      });
    }),
  );

  it.effect("refuses to rewrite a description markdown would lose part of", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeJira({
        "GET /rest/api/3/issue/ENG-7": () =>
          issue("ENG-7", {
            description: { type: "doc", content: [{ type: "mediaSingle", content: [] }] },
          }),
        "PUT /rest/api/3/issue/ENG-7": () => undefined,
      });
      const api = yield* tracker;
      const refused = yield* api.update({ ...target, key: "ENG-7", body: "new" }).pipe(Effect.flip);
      expect(refused.detail).toContain("Edit it in Jira");
      // The title and an emptied assignee still go through, without reading the issue first.
      yield* api.update({ ...target, key: "ENG-7", title: "Renamed", assignees: [] });
      expect(requests.at(-1)).toMatchObject({
        method: "PUT",
        body: { fields: { summary: "Renamed", assignee: null } },
      });
    }),
  );

  // https://github.com/pingdotgg/t3code/pull/38003#issuecomment-7101618257
  it.effect(
    "posts a service desk comment as an internal note unless it replies to the customer",
    () =>
      Effect.gen(function* () {
        const { tracker, requests } = fakeJira({
          "GET /rest/api/3/issue/HELP-3": () =>
            issue("HELP-3", { project: { key: "HELP", projectTypeKey: "service_desk" } }),
          "POST /rest/api/3/issue/HELP-3/comment": () => ({}),
        });
        const api = yield* tracker;
        const help = { ...target, scope: "HELP", key: "HELP-3" };
        yield* api.comment({ ...help, body: "Looking" });
        expect(requests.at(-1)?.body).toMatchObject({
          properties: [{ key: "sd.public.comment", value: { internal: true } }],
        });
        yield* api.comment({ ...help, body: "Fixed", audience: "public" });
        expect(requests.at(-1)?.body).toMatchObject({
          properties: [{ key: "sd.public.comment", value: { internal: false } }],
        });
      }),
  );

  it.effect(
    "routes scoped API tokens through the Atlassian API gateway while keeping site browse URLs",
    () =>
      Effect.gen(function* () {
        const scoped: IssueTrackerCredential = {
          token: "tok_scoped",
          fields: { site: "acme", email: "julius@acme.test" },
        };
        const gateway = "https://api.atlassian.com";
        const { tracker, requests } = fakeJira(
          {
            "GET https://acme.atlassian.net/rest/api/3/myself": ({ authorization }) =>
              authorization === `Basic ${btoa("julius@acme.test:tok_classic")}`
                ? JULIUS
                : new Response(null, { status: 401 }),
            "GET https://acme.atlassian.net/rest/api/3/project/search": ({ authorization }) =>
              authorization === `Basic ${btoa("julius@acme.test:tok_classic")}`
                ? { values: [{ key: "ENG", name: "Engineering" }] }
                : new Response(null, { status: 401 }),
            "GET https://acme.atlassian.net/_edge/tenant_info": ({ authorization }) => {
              expect(authorization).toBeUndefined();
              return { cloudId: "12345678-abcd-1234-abcd-123456789abc" };
            },
            [`GET ${gateway}/ex/jira/12345678-abcd-1234-abcd-123456789abc/rest/api/3/myself`]: () =>
              JULIUS,
            [`GET ${gateway}/ex/jira/12345678-abcd-1234-abcd-123456789abc/rest/api/3/project/search`]:
              () => ({ values: [{ key: "ENG", name: "Engineering" }] }),
            [`POST ${gateway}/ex/jira/12345678-abcd-1234-abcd-123456789abc/rest/api/3/search/jql`]:
              () => ({ issues: [issue("ENG-2")], nextPageToken: null }),
          },
          scoped,
        );
        const api = yield* tracker;
        const probe = yield* api.probeCredential(scoped);
        expect(probe).toEqual({
          account: "Julius",
          workspace: "acme.atlassian.net",
          scopes: [{ key: "ENG", name: "Engineering" }],
        });
        // Subsequent requests with the same scoped credential go straight to the gateway,
        // while user-facing links keep the Jira site origin.
        const beforeList = requests.length;
        const page = yield* api.listIssues(listInput);
        expect(page.items[0]?.url).toBe("https://acme.atlassian.net/browse/ENG-2");
        expect(requests.slice(beforeList).map((r) => `${r.url}${r.path}`)).toEqual([
          `${gateway}/ex/jira/12345678-abcd-1234-abcd-123456789abc/rest/api/3/search/jql`,
        ]);

        // A different (classic) token on the same site does not reuse the cached gateway route.
        const beforeClassic = requests.length;
        yield* api.probeCredential({
          token: "tok_classic",
          fields: { site: "acme", email: "julius@acme.test" },
        });
        expect(new Set(requests.slice(beforeClassic).map((r) => r.url))).toEqual(
          new Set(["https://acme.atlassian.net"]),
        );
        expect(requests.every((r) => r.signal.aborted)).toBe(true);
      }),
  );

  it.effect(
    "keeps the credential off the gateway when tenant lookup fails and reports gateway refusals",
    () =>
      Effect.gen(function* () {
        // Invalid cloudId must never forward credentials to api.atlassian.com.
        const invalidTenant = fakeJira(
          {
            "GET https://acme.atlassian.net/rest/api/3/myself": () =>
              new Response(null, { status: 401 }),
            "GET https://acme.atlassian.net/rest/api/3/project/search": () =>
              new Response(null, { status: 401 }),
            "GET https://acme.atlassian.net/_edge/tenant_info": () => ({ cloudId: "../evil" }),
          },
          null,
        );
        const invalidApi = yield* invalidTenant.tracker;
        const invalidErr = yield* invalidApi
          .probeCredential({
            token: "tok_bad",
            fields: { site: "acme", email: "julius@acme.test" },
          })
          .pipe(Effect.flip);
        expect(invalidErr.reason).toBe("unauthenticated");
        expect(invalidTenant.requests.some((r) => r.url === "https://api.atlassian.com")).toBe(
          false,
        );

        // Missing granular scope returns the gateway's 403 refusal rather than the site's 401.
        const missingScope = fakeJira(
          {
            "GET https://acme.atlassian.net/rest/api/3/myself": () =>
              new Response(null, { status: 401 }),
            "GET https://acme.atlassian.net/rest/api/3/project/search": () =>
              new Response(null, { status: 401 }),
            "GET https://acme.atlassian.net/_edge/tenant_info": () => ({
              cloudId: "cloud-scope-test",
            }),
            "GET https://api.atlassian.com/ex/jira/cloud-scope-test/rest/api/3/myself": () =>
              Response.json({ message: "Unauthorized; scope does not match" }, { status: 403 }),
            "GET https://api.atlassian.com/ex/jira/cloud-scope-test/rest/api/3/project/search":
              () =>
                Response.json({ message: "Unauthorized; scope does not match" }, { status: 403 }),
          },
          null,
        );
        const scopeApi = yield* missingScope.tracker;
        const scopeErr = yield* scopeApi
          .probeCredential({
            token: "tok_missing_scope",
            fields: { site: "acme", email: "julius@acme.test" },
          })
          .pipe(Effect.flip);
        expect(scopeErr.reason).toBe("failed");
        expect(scopeErr.detail).toBe("Unauthorized; scope does not match");
        expect(missingScope.requests.every((r) => r.signal.aborted)).toBe(true);
      }),
  );

  it.effect("switches a scoped token to the gateway when the site answers it anonymously", () =>
    Effect.gen(function* () {
      const scoped: IssueTrackerCredential = {
        token: "tok_scoped",
        fields: { site: "acme", email: "julius@acme.test" },
      };
      const site = "https://acme.atlassian.net";
      const gateway = "https://api.atlassian.com/ex/jira/12345678-abcd-1234-abcd-123456789abc";
      // A site refuses a scoped token on `myself`, but answers its search and project list as
      // it would an anonymous visitor: 200 and nothing in it.
      const answers = {
        [`GET ${site}/rest/api/3/myself`]: () => new Response(null, { status: 401 }),
        [`GET ${site}/rest/api/3/project/search`]: () => ({ values: [] }),
        [`POST ${site}/rest/api/3/search/jql`]: () => ({ issues: [] }),
        [`GET ${site}/_edge/tenant_info`]: () => ({
          cloudId: "12345678-abcd-1234-abcd-123456789abc",
        }),
        [`GET ${gateway}/rest/api/3/myself`]: () => JULIUS,
        [`GET ${gateway}/rest/api/3/project/search`]: () => ({
          values: [{ key: "ENG", name: "Engineering" }],
        }),
        [`POST ${gateway}/rest/api/3/search/jql`]: () => ({
          issues: [issue("ENG-2")],
          nextPageToken: null,
        }),
      };

      // Listing is the first request a restarted server makes.
      const restarted = fakeJira(answers, scoped);
      const restartedApi = yield* restarted.tracker;
      expect((yield* restartedApi.listIssues(listInput)).items.map((item) => item.key)).toEqual([
        "ENG-2",
      ]);
      expect(restarted.requests.every((r) => r.signal.aborted)).toBe(true);

      // Connecting reports the projects the token can see.
      const connecting = yield* fakeJira(answers, scoped).tracker;
      expect((yield* connecting.probeCredential(scoped)).scopes).toEqual([
        { key: "ENG", name: "Engineering" },
      ]);

      // A token neither route takes is an error, not the site's empty list.
      const revoked = yield* fakeJira(
        {
          ...answers,
          [`GET ${gateway}/rest/api/3/myself`]: () => new Response(null, { status: 401 }),
        },
        scoped,
      ).tracker;
      expect((yield* revoked.listIssues(listInput).pipe(Effect.flip)).reason).toBe(
        "unauthenticated",
      );

      // A lookup that fails once is reported as a failure, not an empty list or a rejected token,
      // and the next request asks again.
      for (const lookup of [
        `GET ${site}/_edge/tenant_info`,
        `GET ${site}/rest/api/3/myself`,
        `GET ${gateway}/rest/api/3/myself`,
      ] as const) {
        let asked = 0;
        const flaky = fakeJira(
          {
            ...answers,
            [lookup]: () =>
              ++asked === 1 ? new Response(null, { status: 503 }) : answers[lookup](),
          },
          scoped,
        );
        const flakyApi = yield* flaky.tracker;
        expect((yield* flakyApi.listIssues(listInput).pipe(Effect.flip)).reason, lookup).toBe(
          "failed",
        );
        expect(
          flaky.requests.every((r) => r.signal.aborted),
          lookup,
        ).toBe(true);
        expect((yield* flakyApi.listIssues(listInput)).items).toHaveLength(1);
        expect(asked).toBe(2);
      }

      // Interrupting after preflight still releases both unread probe responses.
      const reachedSearch = yield* Deferred.make<void>();
      const interrupted = fakeJira(answers, scoped, (seen) =>
        seen.path.endsWith("/rest/api/3/search/jql")
          ? Deferred.succeed(reachedSearch, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.void,
      );
      const interruptedApi = yield* interrupted.tracker;
      const fiber = yield* Effect.forkChild(interruptedApi.listIssues(listInput));
      yield* Deferred.await(reachedSearch);
      yield* Fiber.interrupt(fiber);
      expect(interrupted.requests.map((r) => `${r.url}${r.path}`)).toEqual([
        `${site}/rest/api/3/myself`,
        `${site}/_edge/tenant_info`,
        `${gateway}/rest/api/3/myself`,
        `${gateway}/rest/api/3/search/jql`,
      ]);
      expect(interrupted.requests.every((r) => r.signal.aborted)).toBe(true);
    }),
  );
});
