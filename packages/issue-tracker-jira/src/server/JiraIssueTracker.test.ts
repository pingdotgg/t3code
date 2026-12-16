import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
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
}

/** Answers each request by `METHOD /path`, the way the site would. */
function fakeJira(
  answers: Record<string, (seen: Seen) => unknown>,
  stored: IssueTrackerCredential | null = STORED,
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
          url: url.origin,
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
              issuetype: { name: "Bug" },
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
        issueType: "Bug",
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
          "POST /rest/api/3/issue/HELP-3/comment": () => ({ id: "900" }),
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

  it.effect("speaks to a self-hosted Data Center in its own API, sign-in and text", () =>
    Effect.gen(function* () {
      const jdoe = { name: "jdoe", key: "JIRAUSER1", displayName: "Jo Doe" };
      const { tracker, requests } = fakeJira(
        {
          "GET /jira/rest/api/2/myself": () => jdoe,
          "GET /jira/rest/api/2/project": () => [{ key: "ENG", name: "Engineering" }],
          "POST /jira/rest/api/2/search": ({ body }) => {
            // The label picker reads the labels the project's issues carry.
            if ((body as { fields: string[] }).fields.length === 1) {
              return { issues: [{ fields: { labels: ["alpha", "bug"] } }, { fields: {} }] };
            }
            expect(body).toMatchObject({ startAt: 30, maxResults: 30 });
            return { startAt: 30, total: 62, issues: [issue("ENG-2", { reporter: jdoe })] };
          },
          "GET /jira/rest/api/2/issue/ENG-2": () =>
            issue("ENG-2", {
              reporter: jdoe,
              issuetype: { name: "Story" },
              description: "h1. Crash\nSee {{log}}",
            }),
          "GET /jira/rest/api/2/issue/ENG-2/comment": ({ query }) => {
            expect(query.get("expand")).toBe("properties");
            return {
              total: 1,
              comments: [
                {
                  id: "c1",
                  author: jdoe,
                  body: "*noted*",
                  created: "2026-07-02T10:00:00.000+0000",
                  properties: [{ key: "sd.public.comment", value: { internal: true } }],
                },
              ],
            };
          },
          "GET /jira/rest/api/2/mypermissions": () => ({ permissions: {} }),
          // A Data Center answers every `startAt` with the same people.
          "GET /jira/rest/api/2/user/assignable/search": () => [jdoe],
          "PUT /jira/rest/api/2/issue/ENG-2": () => undefined,
          "GET /jira/rest/api/2/jql/autocompletedata/suggestions": () => ({
            results: [{ value: "bug" }, { value: "zeta" }],
          }),
          "GET /jira/rest/api/2/user/search": ({ query }) => {
            expect(query.get("username")).toBe("Jo Doe");
            return [jdoe];
          },
          "GET /jira/rest/api/2/project/ENG": () => ({
            issueTypes: [
              { id: "5", name: "Sub-task", subtask: true },
              { id: "3", name: "Task" },
            ],
          }),
          "POST /jira/rest/api/2/issue": () => ({ key: "ENG-3" }),
          "GET /jira/rest/api/2/issue/HELP-3": () =>
            issue("HELP-3", { project: { key: "HELP", projectTypeKey: "service_desk" } }),
          "POST /jira/rest/api/2/issue/HELP-3/comment": () => ({ id: "900" }),
        },
        { token: "pat", fields: { site: "https://jira.acme.test/jira/browse/ENG-1", email: "-" } },
      );
      const api = yield* tracker;
      const dataCenter = { ...target, key: "ENG-2" };

      const probe = yield* api.probeCredential({
        token: "pat_new",
        fields: { site: "jira.acme.test/jira", email: "-" },
      });
      expect(probe).toMatchObject({ account: "Jo Doe", workspace: "jira.acme.test" });
      expect(requests[0]?.authorization).toBe("Bearer pat_new");

      const page = yield* api.listIssues({ ...listInput, cursor: "30", assignee: "Jo Doe" });
      expect(page.nextCursor).toBe("31");
      expect(page.items[0]?.url).toBe("https://jira.acme.test/jira/browse/ENG-2");
      expect(api.parseIssueUrl(new URL(page.items[0]!.url))).toMatchObject({
        workspace: "jira.acme.test",
        scope: "ENG",
        key: "ENG-2",
      });

      const detail = yield* api.getIssue(dataCenter);
      expect(detail.body).toBe("# Crash\nSee `log`");
      expect(detail).toMatchObject({ issueType: "Story" });
      expect(detail.comments).toMatchObject([{ body: "**noted**", internal: true }]);

      const candidates = yield* api.listCandidates!({ ...target, query: "Jo" });
      expect(candidates.assignees.map((person) => person.id)).toEqual(["jdoe"]);
      const catalogue = yield* api.listCandidates!(target);
      expect(catalogue.labels.map((label) => label.name)).toEqual(["alpha", "bug", "zeta"]);

      const created = yield* api.create({
        ...target,
        title: "New",
        body: "See `log`",
        labels: [],
        assignees: ["jdoe"],
      });
      expect(created.url).toBe("https://jira.acme.test/jira/browse/ENG-3");
      expect(requests.at(-1)?.body).toEqual({
        fields: {
          project: { key: "ENG" },
          issuetype: { id: "3" },
          summary: "New",
          description: "See {{log}}",
          assignee: { name: "jdoe" },
        },
      });

      yield* api.comment({ ...target, scope: "HELP", key: "HELP-3", body: "*Looking*" });
      expect(requests.at(-1)?.body).toEqual({
        body: "_Looking_",
        properties: [{ key: "sd.public.comment", value: { internal: true } }],
      });

      yield* api.update({ ...dataCenter, body: "**fixed** in `main`", assignees: ["Jo Doe"] });
      expect(requests.at(-1)?.body).toEqual({
        fields: { description: "*fixed* in {{main}}", assignee: { name: "jdoe" } },
      });
    }),
  );

  it("tells a Cloud site from a server, and a Jira issue link from another product's page", () => {
    for (const [site, origin] of [
      ["acme", "https://acme.atlassian.net"],
      ["https://acme.atlassian.net/jira/software/projects/ENG", "https://acme.atlassian.net"],
      ["jira.acme.test", "https://jira.acme.test"],
      ["https://jira.acme.test/jira/secure/Dashboard.jspa", "https://jira.acme.test/jira"],
      ["https://jira.acme.test/jira/", "https://jira.acme.test/jira"],
      ["http://jira.acme.test", null],
    ] as const)
      expect(JiraApi.siteOrigin(site)).toBe(origin);

    const parse = (url: string) => JiraIssueTracker.parseJiraIssueUrl(new URL(url))?.key ?? null;
    expect(parse("https://acme.atlassian.net/browse/ENG-1")).toBe("ENG-1");
    expect(parse("https://jira.acme.test/jira/browse/ENG-1?focusedCommentId=2")).toBe("ENG-1");
    expect(parse("https://git.acme.test/projects/P/repos/R/browse/ABC-1")).toBeNull();
    expect(parse("https://jira.acme.test/browse/readme.md")).toBeNull();
  });
});
