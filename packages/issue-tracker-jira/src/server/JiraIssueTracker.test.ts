import { describe, expect, it } from "@effect/vitest";
import { IssueTrackerAccountId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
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
const DATA_CENTER: IssueTrackerCredential = {
  token: "example-pat",
  fields: { mode: "data-center", server: "https://jira.example.test:8443/jira/" },
};
const DC_USER = { name: "theo", key: "JIRAUSER10100", displayName: "Theo" };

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
  readonly redirect: RequestRedirect | undefined;
  readonly signal: AbortSignal;
  readonly body: unknown;
}

/** Answers each request by `METHOD /path`, the way the site would. */
function fakeJira(
  answers: Record<string, (seen: Seen) => unknown>,
  stored:
    | IssueTrackerCredential
    | null
    | ((account: IssueTrackerAccountId | null) => IssueTrackerCredential | null) = STORED,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, _url, signal, fiber) =>
      Effect.sync(() => {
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
          redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
          signal,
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
      credentials: {
        get: () =>
          Effect.map(IssueTrackerHost.IssueTrackerAccount, (account) =>
            Option.fromNullishOr(typeof stored === "function" ? stored(account) : stored),
          ),
      },
    }),
  );
  // Every write this tracker declares is implemented; the type says so for the calls below.
  const tracker = JiraIssueTracker.make.pipe(
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<
            Pick<
              StandaloneIssueTrackerApi,
              "create" | "comment" | "update" | "setState" | "listCandidates"
            >
          >,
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

  it.effect(
    "rejects credentials and query strings in the public server field before probing Jira",
    () =>
      Effect.gen(function* () {
        const { tracker, requests } = fakeJira({});
        const api = yield* tracker;
        for (const server of [
          "http://jira.example.test",
          "https://user:pass@jira.example.test",
          "https://jira.example.test/jira?token=example",
          "https://jira.example.test/jira#token=example",
        ]) {
          const credential = { ...DATA_CENTER, fields: { ...DATA_CENTER.fields, server } };
          expect(yield* api.probeCredential(credential).pipe(Effect.flip)).toMatchObject({
            reason: "unauthenticated",
            detail: expect.stringContaining("Jira server URL"),
          });
        }
        expect(requests).toHaveLength(0);
      }),
  );

  it.effect("distinguishes an HTML sign-in failure from a Jira API credential rejection", () =>
    Effect.gen(function* () {
      const html = new Response("<html><title>Unauthorized (401)</title></html>", {
        status: 401,
        headers: { "content-type": "text/html;charset=UTF-8" },
      });
      const rejection = Response.json({ errorMessages: ["Unauthorized"] }, { status: 401 });
      const { tracker } = fakeJira({
        "GET /rest/api/3/myself": ({ url }) =>
          url === "https://jira.example.test" ? html : rejection,
        "GET /rest/api/3/project/search": () => ({ values: [] }),
        "GET /jira/rest/api/2/myself": () =>
          new Response(null, { status: 302, headers: { location: "https://sso.example.test" } }),
        "GET /jira/rest/api/2/project": () => [],
      });
      const api = yield* tracker;
      const probe = (site: string) =>
        api
          .probeCredential({
            token: "tok_new",
            fields: { site, email: "dev@example.test" },
          })
          .pipe(Effect.flip);
      expect(yield* probe("https://jira.example.test")).toMatchObject({
        reason: "unauthenticated",
        detail:
          "Jira returned an HTML authentication error (HTTP 401). Check your Jira Cloud site URL and any sign-in proxy in front of it.",
      });
      expect(yield* probe("acme")).toMatchObject({
        reason: "unauthenticated",
        detail: "Jira rejected the email or API token.",
      });
      expect([html.bodyUsed, rejection.bodyUsed]).toEqual([false, false]);
      expect(yield* api.probeCredential(DATA_CENTER).pipe(Effect.flip)).toMatchObject({
        reason: "unauthenticated",
        detail: expect.stringContaining("Jira redirected the request"),
      });
    }),
  );

  it.effect(
    "rejects a 204 identity response and keeps Jira's error text on body-bearing failures",
    () =>
      Effect.gen(function* () {
        const { tracker } = fakeJira(
          {
            "GET /jira/rest/api/2/myself": () => undefined,
            "GET /jira/rest/api/2/project": () => [],
            "POST /jira/rest/api/2/search": () =>
              Response.json({ errorMessages: ["JQL is unavailable"] }, { status: 403 }),
          },
          DATA_CENTER,
        );
        const api = yield* tracker;
        expect(yield* api.probeCredential(DATA_CENTER).pipe(Effect.flip)).toMatchObject({
          _tag: "IssueTrackerError",
          operation: "myself",
          reason: "failed",
          detail: "Jira returned an unexpected body.",
        });
        expect(yield* api.listIssues(listInput).pipe(Effect.flip)).toMatchObject({
          reason: "failed",
          detail: "JQL is unavailable",
        });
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
          assignees: [
            {
              id: "acc_theo",
              login: "Theo",
              name: "Theo",
              avatarUrl: "https://avatars.test/acc_theo",
            },
          ],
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
              project: { key: "ENG", projectTypeKey: "software" },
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
                { id: "51", name: "Done", to: status("Cancelled", "done") },
                { id: "61", name: "Close", to: status("Closed", "done") },
                { id: "62", name: "Closed", to: status("Closed", "done") },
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

      yield* api.setState({ ...target, key: "ENG-7", state: "Closed" });
      expect(requests.at(-1)?.body).toEqual({ transition: { id: "62" } });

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
        "GET /rest/api/3/issue/ENG-7": ({ query }) => {
          expect(query.get("fields")).toBe("description");
          expect(query.has("expand")).toBe(false);
          return {
            fields: {
              description: { type: "doc", content: [{ type: "mediaSingle", content: [] }] },
            },
          };
        },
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
          "POST /rest/api/3/issue/HELP-3/comment": () =>
            Response.json({ id: "42" }, { status: 201 }),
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

  it.effect("accepts a created comment or 204 and rejects success pages from a sign-in proxy", () =>
    Effect.gen(function* () {
      let answer = new Response("<html>Sign in</html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
      const { tracker } = fakeJira({
        "GET /rest/api/3/issue/ENG-1": () =>
          issue("ENG-1", { project: { key: "ENG", projectTypeKey: "software" } }),
        "POST /rest/api/3/issue/ENG-1/comment": () => answer,
      });
      const api = yield* tracker;
      const comment = { ...target, key: "ENG-1", body: "A comment" };
      expect(yield* api.comment(comment).pipe(Effect.flip)).toMatchObject({
        reason: "unauthenticated",
        detail: expect.stringContaining("sign-in proxy"),
      });
      for (const invalid of [
        new Response("Sign in"),
        Response.json({}),
        Response.json({ id: " " }),
        Response.json(null),
        new Response(null),
      ]) {
        answer = invalid;
        expect(yield* api.comment(comment).pipe(Effect.flip)).toMatchObject({
          reason: "failed",
          detail: expect.stringContaining("Check the issue"),
        });
      }
      answer = new Response(null, { status: 204 });
      yield* api.comment(comment);
    }),
  );

  it.effect("times out and releases a stalled comment response without reporting success", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeJira({
        "GET /rest/api/3/issue/ENG-1": () =>
          issue("ENG-1", { project: { key: "ENG", projectTypeKey: "software" } }),
        "POST /rest/api/3/issue/ENG-1/comment": () =>
          new Response(new ReadableStream(), {
            status: 201,
            headers: { "content-type": "application/json" },
          }),
      });
      const api = yield* tracker;
      const posted = yield* api
        .comment({ ...target, key: "ENG-1", body: "A comment" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("31 seconds");
      expect(yield* Fiber.join(posted)).toMatchObject({
        reason: "failed",
        detail: expect.stringContaining("Check the issue"),
      });
      expect(requests.at(-1)?.signal.aborted).toBe(true);
    }),
  );

  it.effect("explains an unsupported server only when a failed probe can confirm its version", () =>
    Effect.gen(function* () {
      let legacy = true;
      const { tracker, requests } = fakeJira({
        "GET /jira/rest/api/2/myself": () => new Response(null, { status: 401 }),
        "GET /jira/rest/api/2/project": () => [],
        "GET /jira/rest/api/2/serverInfo": () =>
          legacy ? { versionNumbers: [8, 13, 9] } : new Response(null, { status: 401 }),
      });
      const api = yield* tracker;
      const rejected = api.probeCredential(DATA_CENTER).pipe(Effect.flip);
      expect((yield* rejected).detail).toContain("8.14");
      expect(requests.at(-1)).toMatchObject({
        path: "/jira/rest/api/2/serverInfo",
        authorization: undefined,
        redirect: "manual",
      });
      legacy = false;
      expect(yield* rejected).toMatchObject({
        reason: "unauthenticated",
        detail: "Jira rejected the personal access token.",
      });
    }),
  );

  it.effect("reads Jira Data Center through its v2 project list and offset-based search", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeJira(
        {
          "GET /jira/rest/api/2/myself": () => DC_USER,
          "GET /jira/rest/api/2/project": () => [{ key: "ENG", name: "Engineering" }],
          "POST /jira/rest/api/2/search": ({ body }) => {
            if ((body as { validateQuery?: boolean }).validateQuery !== false) {
              return Response.json({ errorMessages: ["Issue does not exist"] }, { status: 400 });
            }
            const startAt = (body as { startAt: number }).startAt;
            return {
              startAt,
              maxResults: 1,
              total: 2,
              issues: [issue(`ENG-${startAt + 1}`, { reporter: DC_USER })],
            };
          },
          "GET /jira/rest/api/2/issue/ENG-1": () =>
            issue(
              "ENG-1",
              {
                reporter: DC_USER,
                assignee: DC_USER,
                description: "h2. Details\nFirst line\nSecond line",
              },
              { transitions: [{ id: "31", name: "Finish", to: DONE }] },
            ),
          "GET /jira/rest/api/2/issue/ENG-1/comment": ({ query }) => ({
            startAt: Number(query.get("startAt")),
            total: 2,
            comments: [
              {
                id: query.get("startAt") === "0" ? "10" : "9",
                author: DC_USER,
                body: "A note",
                properties:
                  query.get("expand") === "properties"
                    ? [{ key: "sd.public.comment", value: { internal: "true" } }]
                    : [],
                created: "2026-07-01T10:00:00.000+0200",
              },
            ],
          }),
          "GET /jira/rest/api/2/project/ENG": () => ({ projectTypeKey: "software" }),
          "GET /jira/rest/api/2/mypermissions": () => ({
            permissions: {
              EDIT_ISSUES: { havePermission: true },
              ASSIGN_ISSUES: { havePermission: false },
            },
          }),
        },
        DATA_CENTER,
      );
      const api = yield* tracker;
      expect(yield* api.probeCredential(DATA_CENTER)).toEqual({
        account: "Theo",
        workspace: "jira.example.test:8443/jira",
        scopes: [{ key: "ENG", name: "Engineering" }],
      });
      const input = { ...listInput, query: "ENG-1", assignee: "theo" };
      const first = yield* api.listIssues(input);
      expect(first).toMatchObject({
        items: [{ key: "ENG-1", author: { login: "theo", name: "Theo" } }],
        nextCursor: "1",
      });
      expect(requests.some(({ path }) => path.endsWith("/user/search"))).toBe(false);
      expect(requests.at(-1)?.body).toMatchObject({
        startAt: 0,
        maxResults: 30,
        jql: expect.stringContaining('assignee = "theo" AND (text ~ "ENG-1" OR key = "ENG-1")'),
      });
      expect(yield* api.listIssues({ ...input, cursor: first.nextCursor! })).toMatchObject({
        items: [{ key: "ENG-2" }],
        nextCursor: null,
      });
      expect(requests.at(-1)?.body).toMatchObject({ startAt: 1 });

      const detail = yield* api.getIssue({ ...target, key: "ENG-1" });
      expect(detail).toMatchObject({
        url: "https://jira.example.test:8443/jira/browse/ENG-1",
        viewer: "theo",
        assignees: [{ id: "theo", login: "theo", name: "Theo" }],
        body: "h2. Details\nFirst line\nSecond line",
        states: [{ name: "In Progress" }, { name: "Done" }],
        viewerPermissions: { edit: true, assignees: false },
        comments: [{ body: "A note", author: { name: "Theo" }, internal: true }],
        commentsCursor: "1",
      });
      expect(detail.commentAudiences).toBe(false);
      expect(yield* api.getComments({ ...target, key: "ENG-1", cursor: "1" })).toMatchObject({
        comments: [{ id: "9", internal: true }],
        nextCursor: null,
      });
      for (const request of requests) {
        expect(request).toMatchObject({ authorization: "Bearer example-pat", redirect: "manual" });
      }
    }),
  );

  it.effect("does not report another page when Data Center ignores the requested offset", () =>
    Effect.gen(function* () {
      const { tracker } = fakeJira(
        {
          "POST /jira/rest/api/2/search": () => ({
            startAt: 0,
            total: 2,
            issues: [issue("ENG-1")],
          }),
        },
        DATA_CENTER,
      );
      const api = yield* tracker;
      const first = yield* api.listIssues(listInput);
      expect(first.nextCursor).toBe("1");
      expect(
        yield* api.listIssues({ ...listInput, cursor: first.nextCursor! }).pipe(Effect.flip),
      ).toMatchObject({ reason: "failed", detail: expect.stringContaining("different page") });
    }),
  );

  it.effect("keeps a filtered search on one account and does not retry server failures", () =>
    Effect.gen(function* () {
      let stored = STORED;
      const { tracker, requests } = fakeJira(
        {
          "GET /rest/api/3/user/search": () => {
            stored = DATA_CENTER;
            return [THEO];
          },
          "POST /rest/api/3/search/jql": () => ({ issues: [issue("ENG-123")] }),
        },
        () => stored,
      );
      const api = yield* tracker;
      const page = yield* api.listIssues({ ...listInput, query: "123", assignee: "Theo" });
      expect(page.items[0]?.url).toBe("https://acme.atlassian.net/browse/ENG-123");
      expect(requests.map(({ path }) => path)).toEqual([
        "/rest/api/3/user/search",
        "/rest/api/3/search/jql",
      ]);
      const dc = fakeJira(
        { "POST /jira/rest/api/2/search": () => new Response(null, { status: 503 }) },
        DATA_CENTER,
      );
      const dcApi = yield* dc.tracker;
      const error = yield* dcApi
        .listIssues({ ...listInput, query: "123", assignee: "theo" })
        .pipe(Effect.flip);
      expect(error.detail).toContain("503");
      expect(dc.requests.map(({ path }) => path)).toEqual(["/jira/rest/api/2/search"]);
    }),
  );

  it.effect("reads only workflow fields and never guesses a required screen value", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeJira(
        {
          "GET /jira/rest/api/2/issue/ENG-9": ({ query }) => {
            expect(query.get("fields")).toBe("status");
            expect(query.get("expand")).toBe("transitions,transitions.fields");
            return {
              fields: { status: IN_PROGRESS },
              transitions: [
                { id: "11", name: "Done", to: status("Cancelled", "done"), fields: {} },
                {
                  id: "31",
                  name: "Finish",
                  to: DONE,
                  fields: {
                    resolution: { required: true, allowedValues: [{ name: "Fixed" }] },
                    priority: { required: true, hasDefaultValue: true },
                  },
                },
                {
                  id: "42",
                  name: "Defer",
                  to: TODO,
                  fields: {
                    customfield_42: { required: true, name: "Reason" },
                  },
                },
              ],
            };
          },
          "POST /jira/rest/api/2/issue/ENG-9/transitions": () => undefined,
        },
        DATA_CENTER,
      );
      const api = yield* tracker;
      const eng = { ...target, key: "ENG-9" };
      yield* api.setState({ ...eng, state: "Done" });
      expect(requests.map(({ method }) => method)).toEqual(["GET", "POST"]);
      expect(requests.at(-1)?.body).toEqual({
        transition: { id: "31" },
        fields: { resolution: { name: "Fixed" } },
      });
      const blocked = yield* api.setState({ ...eng, state: "Defer" }).pipe(Effect.flip);
      expect(blocked.detail).toContain("Reason");
      yield* api.setState({ ...eng, state: "In Progress" });
      expect(requests.map(({ method }) => method)).toEqual(["GET", "POST", "GET", "GET"]);
    }),
  );

  it.effect("uses Data Center create metadata, usernames and text for issue writes", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeJira(
        {
          "GET /jira/rest/api/2/issue/createmeta/ENG/issuetypes": ({ query }) => {
            const startAt = Number(query.get("startAt"));
            return {
              startAt,
              maxResults: 1,
              total: 7,
              values:
                startAt < 6
                  ? [{ id: `subtask-${startAt}`, name: "Sub-task", subtask: true }]
                  : [{ id: "3", name: "Task" }],
            };
          },
          "GET /jira/rest/api/2/issue/createmeta/OPS/issuetypes": () => ({
            startAt: 0,
            total: 10,
            values: [{ id: "subtask", name: "Sub-task", subtask: true }],
          }),
          "GET /jira/rest/api/2/user/assignable/search": ({ query }) => {
            if (query.get("issueKey") === "ENG-9") {
              expect(query.has("project")).toBe(false);
              return [
                { name: "alice", displayName: "editor", emailAddress: "alice@jira.example.test" },
                { name: "editor", displayName: "Actual Editor" },
              ];
            }
            expect(query.get("project")).toBe("ENG");
            expect(query.has("issueKey")).toBe(false);
            return [DC_USER];
          },
          "GET /jira/rest/api/2/myself": () => DC_USER,
          "GET /jira/rest/api/2/jql/autocompletedata/suggestions": () => ({
            results: [{ value: "bug" }],
          }),
          "POST /jira/rest/api/2/issue": () => ({ key: "ENG-9" }),
          "GET /jira/rest/api/2/issue/ENG-9": () =>
            issue(
              "ENG-9",
              { description: "Original", project: { key: "ENG" } },
              { transitions: [{ id: "31", name: "Finish", to: DONE }] },
            ),
          "PUT /jira/rest/api/2/issue/ENG-9": () => undefined,
          "GET /jira/rest/api/2/issue/ENG-9/transitions": ({ query }) => {
            expect(query.get("expand")).toBe("transitions.fields");
            const resolution = { required: true, allowedValues: [{ id: "1", name: "Fixed" }] };
            return {
              transitions: [
                { id: "31", name: "Finish", to: DONE, fields: { resolution } },
                {
                  id: "41",
                  name: "Defer",
                  to: TODO,
                  fields: {
                    resolution: {
                      ...resolution,
                      allowedValues: [...resolution.allowedValues, { id: "2", name: "Duplicate" }],
                    },
                  },
                },
              ],
            };
          },
          "POST /jira/rest/api/2/issue/ENG-9/transitions": () => undefined,
          "POST /jira/rest/api/2/issue/ENG-9/comment": () => ({ id: "43" }),
          "GET /jira/rest/api/2/project/ENG": () => ({ projectTypeKey: "software" }),
          "GET /jira/rest/api/2/issue/HELP-3": () => issue("HELP-3", { project: { key: "HELP" } }),
          "GET /jira/rest/api/2/issue/HELP-3/comment": () => ({ comments: [], total: 0 }),
          "GET /jira/rest/api/2/project/HELP": () => ({ projectTypeKey: "service_desk" }),
          "POST /jira/rest/servicedeskapi/request/HELP-3/comment": () => ({
            id: "44",
            public: false,
          }),
        },
        DATA_CENTER,
      );
      const api = yield* tracker;
      expect(yield* api.listCandidates(target)).toMatchObject({
        labels: [{ name: "bug" }],
        assignees: [{ id: "theo" }],
      });
      yield* api.listCandidates({ ...target, query: "Theo" });
      expect(requests.at(-1)?.query.get("username")).toBe("Theo");
      yield* api.create({
        ...target,
        title: "New",
        body: "h2. Context",
        labels: ["bug"],
        assignees: ["theo"],
      });
      expect(requests.at(-1)?.body).toEqual({
        fields: {
          project: { key: "ENG" },
          issuetype: { id: "3" },
          summary: "New",
          description: "h2. Context",
          labels: ["bug"],
          assignee: { name: "theo" },
        },
      });
      expect(
        requests
          .filter(({ path }) => path.endsWith("/ENG/issuetypes"))
          .map(({ query }) => query.get("startAt")),
      ).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
      const stuck = yield* api
        .create({
          ...target,
          scope: "OPS",
          title: "No type",
          body: "",
          labels: [],
          assignees: [],
        })
        .pipe(Effect.flip);
      expect(stuck.detail).toContain("has no issue type");
      expect(requests.filter(({ path }) => path.endsWith("/OPS/issuetypes"))).toHaveLength(2);
      const eng = { ...target, key: "ENG-9" };
      expect(yield* api.listCandidates({ ...eng, query: "Editor" })).toMatchObject({
        assignees: [{ id: "alice" }, { id: "editor" }],
      });
      expect(yield* api.update({ ...eng, assignees: ["theo"] }).pipe(Effect.flip)).toMatchObject({
        reason: "failed",
        detail: expect.stringContaining("cannot be assigned"),
      });
      expect(requests.some(({ method }) => method === "PUT")).toBe(false);
      yield* api.update({ ...eng, assignees: ["editor"] });
      expect(requests.at(-1)?.body).toEqual({ fields: { assignee: { name: "editor" } } });
      yield* api.update({ ...eng, assignees: ["Actual Editor"] });
      expect(requests.at(-1)?.body).toEqual({ fields: { assignee: { name: "editor" } } });
      yield* api.update({ ...eng, assignees: ["alice@jira.example.test"] });
      expect(requests.at(-1)?.body).toEqual({ fields: { assignee: { name: "alice" } } });
      yield* api.update({ ...eng, assignees: [], body: "Updated", labels: [] });
      expect(requests.at(-1)?.body).toEqual({
        fields: { description: "Updated", labels: [], assignee: { name: null } },
      });
      yield* api.setState({ ...eng, state: "Done" });
      expect(requests.at(-1)?.body).toEqual({
        transition: { id: "31" },
        fields: { resolution: { id: "1" } },
      });
      expect((yield* api.setState({ ...eng, state: "Defer" }).pipe(Effect.flip)).detail).toContain(
        "resolution",
      );
      expect(
        requests.filter(({ method, path }) => method === "POST" && path.endsWith("/transitions")),
      ).toHaveLength(1);
      yield* api.comment({ ...eng, body: "A comment" });
      expect(requests.at(-1)?.body).toEqual({ body: "A comment" });
      expect(
        yield* api.comment({ ...eng, body: "Internal", audience: "internal" }).pipe(Effect.flip),
      ).toMatchObject({ detail: expect.stringContaining("has no internal notes") });
      expect(requests.at(-1)?.method).toBe("GET");
      const help = { ...target, scope: "HELP", key: "HELP-3" };
      expect((yield* api.getIssue(help)).commentAudiences).toBe(true);
      yield* api.comment({ ...help, body: "Agent note" });
      expect(requests.at(-1)).toMatchObject({
        path: "/jira/rest/servicedeskapi/request/HELP-3/comment",
        body: { body: "Agent note", public: false },
      });
      yield* api.comment({ ...help, body: "Customer reply", audience: "public" });
      expect(requests.at(-1)?.body).toEqual({ body: "Customer reply", public: true });
    }),
  );

  it.effect(
    "requires a fresh project type before posting even after a confirmed ordinary read",
    () =>
      Effect.gen(function* () {
        let type: string | null = "software";
        let stored = DATA_CENTER;
        const { tracker, requests } = fakeJira(
          {
            "GET /jira/rest/api/2/issue/ENG-1": () => issue("ENG-1"),
            "GET /jira/rest/api/2/issue/ENG-1/comment": () => ({ comments: [], total: 0 }),
            "GET /jira/rest/api/2/project/ENG": () =>
              type === null ? new Response(null, { status: 503 }) : { projectTypeKey: type },
            "POST /jira/rest/api/2/issue/ENG-1/comment": () => undefined,
            "POST /jira/rest/servicedeskapi/request/ENG-1/comment": () => ({ id: "45" }),
          },
          () => stored,
        );
        const api = yield* tracker;
        const eng = { ...target, key: "ENG-1" };
        expect((yield* api.getIssue(eng)).commentAudiences).toBe(false);
        yield* api.comment({ ...eng, body: "Ordinary comment" });
        expect(requests.at(-1)).toMatchObject({
          method: "POST",
          path: "/jira/rest/api/2/issue/ENG-1/comment",
          body: { body: "Ordinary comment" },
        });

        type = null;
        expect(
          yield* api.comment({ ...eng, body: "Keep private" }).pipe(Effect.flip),
        ).toMatchObject({
          reason: "failed",
          detail: expect.stringContaining("Reload the issue"),
        });
        expect((yield* api.getIssue(eng)).commentAudienceUnknown).toBe(true);
        const otherAccount = IssueTrackerAccountId.make("other");
        const asOther = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.provideService(effect, IssueTrackerHost.IssueTrackerAccount, otherAccount);
        expect(yield* asOther(api.getIssue(eng))).toMatchObject({
          commentAudienceUnknown: true,
          viewerPermissions: { comment: false },
        });
        expect(
          yield* asOther(api.comment({ ...eng, body: "Unknown" })).pipe(Effect.flip),
        ).toMatchObject({
          reason: "failed",
          detail: expect.stringContaining("Reload the issue"),
        });
        stored = {
          ...DATA_CENTER,
          fields: { ...DATA_CENTER.fields, server: "https://other.test/jira/" },
        };
        expect(
          yield* api.comment({ ...eng, body: "Unknown", audience: "public" }).pipe(Effect.flip),
        ).toMatchObject({
          reason: "failed",
          detail: expect.stringContaining("Reload the issue"),
        });
        expect(requests.filter(({ method }) => method === "POST")).toHaveLength(1);

        type = "service_desk";
        expect((yield* api.getIssue(eng)).commentAudiences).toBe(true);
        yield* api.comment({ ...eng, body: "Internal after reload" });
        expect(requests.at(-1)?.body).toEqual({ body: "Internal after reload", public: false });
      }),
  );

  it.effect("looks up a selected username absent from the default Data Center candidate page", () =>
    Effect.gen(function* () {
      const alice = { name: "alice", displayName: "editor" };
      const editor = { name: "editor", displayName: "Actual Editor" };
      const { tracker, requests } = fakeJira(
        {
          "GET /jira/rest/api/2/jql/autocompletedata/suggestions": () => ({ results: [] }),
          "GET /jira/rest/api/2/user/assignable/search": ({ query }) =>
            query.get("username") === "editor" ? [alice, editor] : [alice],
          "GET /jira/rest/api/2/user/search": () => [alice],
          "POST /jira/rest/api/2/search": () => ({ startAt: 0, total: 0, issues: [] }),
          "PUT /jira/rest/api/2/issue/ENG-1": () => undefined,
        },
        DATA_CENTER,
      );
      const api = yield* tracker;
      const eng = { ...target, key: "ENG-1" };
      const candidates = yield* api.listCandidates({ ...eng, query: "editor" });
      expect(candidates).toMatchObject({
        assignees: [
          { id: "alice", login: "alice" },
          { id: "editor", login: "editor" },
        ],
      });
      yield* api.listIssues({ ...listInput, assignee: candidates.assignees[1]!.login });
      expect(requests.at(-1)?.body).toMatchObject({
        jql: expect.stringContaining('assignee = "editor"'),
      });
      requests.length = 0;
      yield* api.update({ ...eng, assignees: ["editor"] });
      expect(requests.slice(0, -1).map(({ query }) => query.get("username"))).toEqual(["editor"]);
      expect(requests.at(-1)?.body).toEqual({ fields: { assignee: { name: "editor" } } });
    }),
  );

  it.effect("preserves the comment retry deadline before and after a confirmed project read", () =>
    Effect.gen(function* () {
      let limited = true;
      const { tracker, requests } = fakeJira(
        {
          "GET /jira/rest/api/2/issue/ENG-1": () => issue("ENG-1"),
          "GET /jira/rest/api/2/issue/ENG-1/comment": () => ({ comments: [], total: 0 }),
          "GET /jira/rest/api/2/project/ENG": () =>
            limited
              ? new Response(null, { status: 429, headers: { "retry-after": "60" } })
              : { projectTypeKey: "software" },
          "POST /jira/rest/api/2/issue/ENG-1/comment": () => undefined,
        },
        DATA_CENTER,
      );
      const api = yield* tracker;
      const eng = { ...target, key: "ENG-1" };
      const checkRetry = Effect.gen(function* () {
        requests.length = 0;
        const before = yield* Clock.currentTimeMillis;
        const error = yield* api.comment({ ...eng, body: "Retry later" }).pipe(Effect.flip);
        const after = yield* Clock.currentTimeMillis;
        expect(error.reason).toBe("rate-limited");
        expect(error.retryAt).toBeGreaterThanOrEqual(before + 60_000);
        expect(error.retryAt).toBeLessThanOrEqual(after + 60_000);
        expect(requests.map(({ method }) => method)).toEqual(["GET", "GET"]);
      });
      yield* checkRetry;
      limited = false;
      expect((yield* api.getIssue(eng)).commentAudiences).toBe(false);
      limited = true;
      yield* checkRetry;
    }),
  );

  it.effect(
    "keeps create on its starting site when the connection changes after reading metadata",
    () =>
      Effect.gen(function* () {
        let stored = DATA_CENTER;
        const { tracker, requests } = fakeJira(
          {
            "GET /jira/rest/api/2/issue/createmeta/ENG/issuetypes": () => {
              stored = {
                ...DATA_CENTER,
                token: "new",
                fields: { mode: "data-center", server: "https://other.test/jira/" },
              };
              return { total: 1, values: [{ id: "3", name: "Task" }] };
            },
            "GET /jira/rest/api/2/user/assignable/search": () => [DC_USER],
            "POST /jira/rest/api/2/issue": () => ({ key: "ENG-9" }),
          },
          () => stored,
        );
        const api = yield* tracker;
        expect(
          yield* api.create({ ...target, title: "New", body: "", labels: [], assignees: ["theo"] }),
        ).toMatchObject({
          url: "https://jira.example.test:8443/jira/browse/ENG-9",
        });
        expect(requests).toHaveLength(3);
        for (const request of requests) {
          expect(request).toMatchObject({
            url: "https://jira.example.test:8443",
            authorization: "Bearer example-pat",
          });
        }
      }),
  );

  it.effect("allows a refreshed token only for the same Jira site and account", () =>
    Effect.gen(function* () {
      let stored = DATA_CENTER;
      let next: IssueTrackerCredential = {
        ...DATA_CENTER,
        fields: { mode: "data-center", server: "https://other.test/jira/" },
      };
      const { tracker, requests } = fakeJira(
        {
          "GET /jira/rest/api/2/myself": ({ authorization }) =>
            authorization === "Bearer other"
              ? { name: "another", key: "JIRAUSER20000", displayName: DC_USER.displayName }
              : DC_USER,
          "GET /jira/rest/api/2/issue/ENG-1": ({ query }) => {
            expect(query.get("fields")).toBe("description");
            expect(query.has("expand")).toBe(false);
            stored = next;
            return { fields: { description: "Original" } };
          },
          "PUT /jira/rest/api/2/issue/ENG-1": () => undefined,
        },
        () => stored,
      );
      const api = yield* tracker;
      const update = { ...target, key: "ENG-1", body: "Changed" };
      expect(yield* api.update(update).pipe(Effect.flip)).toMatchObject({
        reason: "failed",
        detail: expect.stringContaining("site changed"),
      });
      expect(requests.map(({ method }) => method)).toEqual(["GET"]);
      stored = DATA_CENTER;
      next = { ...DATA_CENTER, token: "other" };
      const switched = yield* Effect.result(api.update(update));
      expect(requests.some(({ method }) => method === "PUT")).toBe(false);
      expect(switched).toMatchObject({
        _tag: "Failure",
        failure: { reason: "failed", detail: expect.stringContaining("account changed") },
      });

      stored = DATA_CENTER;
      next = { ...DATA_CENTER, token: "refreshed" };
      yield* api.update(update);
      expect(requests.at(-1)).toMatchObject({
        method: "PUT",
        url: "https://jira.example.test:8443",
        authorization: "Bearer refreshed",
        body: { fields: { description: "Changed" } },
      });
    }),
  );
});
