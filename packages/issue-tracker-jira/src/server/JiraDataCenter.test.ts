import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as JiraApi from "./JiraApi.ts";
import * as JiraIssueTracker from "./JiraIssueTracker.ts";

const SERVER = "https://jira.corp/jira";
const STORED: IssueTrackerCredential = {
  token: "pat",
  fields: { type: "datacenter", server: `${SERVER}/` },
};

const user = (name: string, displayName = name) => ({ name, key: `JIRAUSER-${name}`, displayName });
const status = (name: string, category: string) => ({ name, statusCategory: { key: category } });

const issue = (key: string, fields: Record<string, unknown> = {}, extra = {}) => ({
  id: "10001",
  key,
  fields: {
    summary: `Issue ${key}`,
    project: { key: key.slice(0, key.lastIndexOf("-")), projectTypeKey: "software" },
    status: status("In Progress", "indeterminate"),
    resolution: null,
    resolutiondate: null,
    created: "2026-07-01T10:00:00.000+0000",
    updated: "2026-07-02T10:00:00.000+0200",
    reporter: user("julius", "Julius"),
    assignee: user("theo", "Theo"),
    labels: ["bug"],
    description: "h2. Why\nIt is *broken*.",
    ...fields,
  },
  ...extra,
});

interface Seen {
  readonly route: string;
  readonly origin: string;
  readonly query: URLSearchParams;
  readonly authorization: string | undefined;
  readonly redirect: RequestRedirect | undefined;
  readonly body: Record<string, unknown> | null;
}

type Answer = unknown | Response;

/** Answers each route (`GET /issue/PROJ-1`, below `/rest/api/2`) as Data Center would. */
function fakeDataCenter(
  answers: Record<string, (seen: Seen) => Answer>,
  stored: IssueTrackerCredential | (() => IssueTrackerCredential) = STORED,
) {
  const requests: Seen[] = [];
  const signals: AbortSignal[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, _url, signal, fiber) =>
      Effect.sync(() => {
        signals.push(signal);
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        const body = request.body;
        const seen: Seen = {
          route: `${request.method} ${url.pathname.replace(/^.*?\/rest\/api\/2/, "") || url.pathname}`,
          origin: `${url.origin}${url.pathname.split("/rest/api/")[0]}`,
          query: url.searchParams,
          authorization: request.headers.authorization,
          redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
          body: body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
        };
        requests.push(seen);
        const answer = answers[seen.route]?.(seen);
        const response =
          answer instanceof Response
            ? answer
            : answers[seen.route] === undefined
              ? Response.json({ errorMessages: [`No answer for ${seen.route}`] }, { status: 400 })
              : answer === undefined
                ? new Response(null, { status: 204 })
                : Response.json(answer);
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: {
        get: () =>
          Effect.sync(() => (typeof stored === "function" ? stored() : stored)).pipe(Effect.asSome),
      },
    }),
  );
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
  return { tracker, requests, signals };
}

const target = { cwd: "/w/web", host: "atlassian.net", scope: "PROJ" };
const listInput = {
  ...target,
  state: "open",
  involvement: "all",
  viewer: "Julius",
  limit: 2,
  sort: "updated",
} as const;

describe("JiraIssueTracker on Data Center", () => {
  it("recognises an issue link on the server, after its context path", () => {
    const parse = (url: string) => JiraIssueTracker.parseJiraIssueUrl(new URL(url));
    expect(parse("https://jira.acme.test/browse/PROJ-1")).toEqual({
      host: "atlassian.net",
      workspace: "jira.acme.test",
      scope: "PROJ",
      key: "PROJ-1",
    });
    expect(parse("https://acme.test:8443/jira/browse/PROJ-12?focusedCommentId=3")).toMatchObject({
      workspace: "acme.test:8443/jira",
      key: "PROJ-12",
    });
    // Two installations behind one host are different workspaces.
    expect(parse("https://acme.test/jira-a/browse/PROJ-1")?.workspace).toBe("acme.test/jira-a");
    expect(parse("https://acme.test/jira-b/browse/PROJ-1")?.workspace).toBe("acme.test/jira-b");
    expect(parse("https://acme.atlassian.net/browse/ENG-7")).toMatchObject({
      workspace: "acme.atlassian.net",
      key: "ENG-7",
    });
    expect(parse("http://jira.acme.test/browse/PROJ-1")).toBeNull();
    expect(parse("https://jira.acme.test/browse/PROJ-1/edit")).toBeNull();
  });

  it.effect("vets a token against the server it names, sending it as a bearer", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeDataCenter({
        "GET /serverInfo": () => ({ version: "8.21.0", versionNumbers: [8, 21, 0] }),
        "GET /myself": () => user("julius", "Julius"),
        "GET /project": () => [
          { key: "PROJ", name: "Project" },
          { key: "OPS", name: "Operations" },
        ],
      });
      const api = yield* tracker;
      const probe = yield* api.probeCredential({
        token: "pat_new",
        fields: {
          type: "datacenter",
          server: "https://other.corp:8443/jira/",
          // A password manager can fill this in; the type alone decides.
          email: "julius@corp.test",
        },
      });
      expect(probe).toEqual({
        account: "Julius",
        workspace: "other.corp:8443/jira",
        scopes: [
          { key: "PROJ", name: "Project" },
          { key: "OPS", name: "Operations" },
        ],
      });
      expect(
        Object.fromEntries(requests.map((request) => [request.route, request.authorization])),
      ).toEqual({
        "GET /serverInfo": undefined,
        "GET /myself": "Bearer pat_new",
        "GET /project": "Bearer pat_new",
      });
      expect(new Set(requests.map((request) => request.origin))).toEqual(
        new Set(["https://other.corp:8443/jira"]),
      );
    }),
  );

  it.effect("names the version when a server is too old for access tokens", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeDataCenter({
        // Jira marks a request sent without the token as anonymous.
        "GET /serverInfo": () =>
          Response.json(
            { version: "8.13.5", versionNumbers: [8, 13, 5] },
            { headers: { "x-ausername": "anonymous" } },
          ),
        "GET /myself": () => new Response(null, { status: 401 }),
        "GET /project": () => new Response(null, { status: 401 }),
      });
      const api = yield* tracker;
      const refused = yield* api.probeCredential(STORED).pipe(Effect.flip);
      expect(refused.detail).toBe(
        "Jira 8.13.5 has no personal access tokens. T3 Code needs Jira Data Center 8.14 or later.",
      );
      // No signed request goes out first, so its 401 cannot hide the version.
      expect(requests.map((request) => request.route)).toEqual(["GET /serverInfo"]);
    }),
  );

  it.effect("sends every call of the saved account to its server's v2 routes", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeDataCenter({
        "GET /user/search": () => [user("theo", "Theo")],
        "POST /search": () => ({ total: 0, issues: [] }),
      });
      const api = yield* tracker;
      yield* api.listIssues({ ...listInput, assignee: "Theo" });
      expect(
        requests.map((request) => [request.route, request.origin, request.authorization]),
      ).toEqual([
        ["GET /user/search", SERVER, "Bearer pat"],
        ["POST /search", SERVER, "Bearer pat"],
      ]);
      expect(requests[0]?.query.get("username")).toBe("Theo");
    }),
  );

  it.effect("refuses a Data Center connection it cannot reach with a bearer", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeDataCenter({});
      const api = yield* tracker;
      // Plain http would send the token in the clear.
      for (const server of [
        "jira.corp",
        "http://jira.corp",
        "ftp://jira.corp",
        "https://user:pw@jira.corp",
        "",
      ]) {
        const refused = yield* api
          .probeCredential({ token: "t", fields: { type: "datacenter", server } })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("unauthenticated");
      }
      const cloud = yield* api
        .probeCredential({
          token: "t",
          fields: { type: "datacenter", server: "https://acme.atlassian.net" },
        })
        .pipe(Effect.flip);
      expect(cloud.detail).toContain("Choose Jira Cloud");
      // Without a type the account is Cloud, so its token never goes out as a bearer.
      const untyped = yield* api
        .probeCredential({ token: "t", fields: { site: SERVER } })
        .pipe(Effect.flip);
      expect(untyped.detail).toContain("choose Jira Data Center / Server");
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("lists a page by offset, leaving comments out and not validating the query", () =>
    Effect.gen(function* () {
      const { tracker } = fakeDataCenter({
        "GET /user/search": () => [user("theo", "Theo")],
        "POST /search": ({ body }) => {
          expect(body).toMatchObject({ startAt: 4, maxResults: 2, validateQuery: false });
          expect(body?.["fields"]).not.toContain("comment");
          expect(body?.["jql"]).toBe(
            'project = "PROJ" AND statusCategory != Done AND assignee = "theo" ' +
              'AND (text ~ "7" OR key = "PROJ-7") ORDER BY updated DESC',
          );
          return {
            total: 10,
            issues: [
              issue("PROJ-2"),
              issue("PROJ-1", {
                status: status("Done", "done"),
                resolution: { name: "Fixed" },
                resolutiondate: "2026-07-03T08:00:00.000+0000",
                assignee: null,
              }),
            ],
          };
        },
      });
      const api = yield* tracker;
      const page = yield* api.listIssues({
        ...listInput,
        assignee: "Theo",
        query: "7",
        cursor: "4",
      });
      expect(page.nextCursor).toBe("6");
      expect(page.items[0]).toEqual({
        key: "PROJ-2",
        displayKey: "PROJ-2",
        title: "Issue PROJ-2",
        url: `${SERVER}/browse/PROJ-2`,
        author: { login: "Julius", name: "Julius", avatarUrl: null },
        state: { category: "open", name: "In Progress" },
        createdAt: "2026-07-01T10:00:00.000Z",
        updatedAt: "2026-07-02T08:00:00.000Z",
        closedAt: null,
        assignees: [{ login: "Theo", name: "Theo", avatarUrl: null }],
        labels: [{ name: "bug", color: null }],
        commentCount: 0,
      });
      expect(page.items[1]).toMatchObject({
        state: { category: "closed", name: "Done" },
        closedAt: "2026-07-03T08:00:00.000Z",
        assignees: [],
      });
    }),
  );

  it.effect("ends the listing on the last page", () =>
    Effect.gen(function* () {
      const { tracker } = fakeDataCenter({
        "POST /search": () => ({ total: 1, issues: [issue("PROJ-1")] }),
      });
      const api = yield* tracker;
      const page = yield* api.listIssues({ ...listInput, state: "all" });
      expect(page.nextCursor).toBeNull();
    }),
  );

  it.effect("reads an issue in markdown with its moves, changelog and comments", () =>
    Effect.gen(function* () {
      let credentialReads = 0;
      const { tracker } = fakeDataCenter(
        {
          "GET /myself": () => user("julius", "Julius"),
          "GET /issue/PROJ-7": ({ query }) => {
            expect(query.get("expand")).toBe("transitions,transitions.fields,changelog");
            return issue(
              "PROJ-7",
              {},
              {
                transitions: [
                  { id: "31", name: "Finish", to: status("Done", "done") },
                  { id: "11", name: "Back", to: status("To Do", "new") },
                ],
                changelog: {
                  histories: [
                    {
                      id: "h1",
                      author: user("theo", "Theo"),
                      created: "2026-07-02T09:00:00.000+0000",
                      items: [
                        { field: "status", fromString: "In Progress", toString: "Done" },
                        { field: "resolution", fromString: null, toString: "Fixed" },
                        { field: "labels", fromString: "old bug", toString: "bug new" },
                        { field: "assignee", fromString: "Julius", toString: "Theo" },
                      ],
                    },
                  ],
                },
              },
            );
          },
          "GET /mypermissions": ({ query }) => {
            expect(query.get("issueKey")).toBe("PROJ-7");
            return {
              permissions: {
                TRANSITION_ISSUES: { havePermission: true },
                ADD_COMMENTS: { havePermission: true },
                EDIT_ISSUES: { havePermission: false },
                ASSIGN_ISSUES: { havePermission: true },
              },
            };
          },
          "GET /issue/PROJ-7/comment": ({ query }) => {
            expect(query.get("orderBy")).toBe("-created");
            return {
              total: 51,
              comments: [
                {
                  id: "c9",
                  author: user("theo", "Theo"),
                  created: "2026-07-02T11:00:00.000+0000",
                  body: "See {{code}} and [docs|https://docs.test/a]",
                },
              ],
            };
          },
        },
        // Swapping to Cloud mid-operation must not mix a Cloud request with the Data Center converter.
        () =>
          credentialReads++ === 0
            ? STORED
            : { token: "cloud", fields: { site: "acme", email: "j@acme.test" } },
      );
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "proj-7" });
      expect(credentialReads).toBe(1);
      // A link resolves only when the issue's own URL names the server the link does.
      expect(JiraIssueTracker.parseJiraIssueUrl(new URL(detail.url))?.workspace).toBe(
        "jira.corp/jira",
      );
      expect(detail).toMatchObject({
        key: "PROJ-7",
        body: "## Why\nIt is **broken**.",
        viewer: "Julius",
        commentCount: 51,
        commentsCursor: "1",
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
            body: "See `code` and [docs](https://docs.test/a)",
            url: `${SERVER}/browse/PROJ-7?focusedCommentId=c9`,
          },
        ],
      });
      expect(detail.events.map((event) => [event.kind, event.detail])).toEqual([
        ["closed", "Done"],
        ["labeled", "new"],
        ["unlabeled", "old"],
        ["unassigned", "Julius"],
        ["assigned", "Theo"],
      ]);
    }),
  );

  it.effect(
    "moves an issue by a transition the transitions route offers, filling a resolution",
    () =>
      Effect.gen(function* () {
        const field = (required: boolean, name: string, allowedValues?: unknown) => ({
          required,
          name,
          hasDefaultValue: false,
          allowedValues,
        });
        let resolution: { name: string } | null = null;
        const { tracker, requests } = fakeDataCenter({
          "GET /issue/PROJ-7": () => issue("PROJ-7", { resolution }),
          "GET /issue/PROJ-7/transitions": ({ query }) => {
            expect(query.get("expand")).toBe("transitions.fields");
            return {
              transitions: [
                {
                  id: "31",
                  name: "Resolve",
                  to: status("Done", "done"),
                  fields: {
                    resolution: field(true, "Resolution", [
                      { name: "Fixed" },
                      null,
                      "x",
                      { name: "Won't Fix" },
                    ]),
                  },
                },
                {
                  id: "41",
                  name: "Close",
                  to: status("Closed", "done"),
                  fields: { fixVersions: field(true, "Fix versions") },
                },
              ],
            };
          },
          "POST /issue/PROJ-7/transitions": ({ body }) =>
            JSON.stringify(body?.["transition"]) === '{"id":"41"}'
              ? Response.json(
                  { errorMessages: [], errors: { fixVersions: "Fix Version/s is required." } },
                  { status: 400 },
                )
              : undefined,
        });
        const api = yield* tracker;
        yield* api.setState({ ...target, key: "PROJ-7", state: "Done" });
        expect(requests.at(-1)?.body).toEqual({
          transition: { id: "31" },
          fields: { resolution: { name: "Fixed" } },
        });
        // An issue that is already resolved keeps the outcome it has.
        resolution = { name: "Won't Fix" };
        yield* api.setState({ ...target, key: "PROJ-7", state: "Done" });
        expect(requests.at(-1)?.body).toEqual({
          transition: { id: "31" },
          fields: { resolution: { name: "Won't Fix" } },
        });

        const asked = yield* api
          .setState({ ...target, key: "PROJ-7", state: "Closed" })
          .pipe(Effect.flip);
        // The issue may already hold what a move requires, so Jira decides, in its own words.
        expect(requests.at(-1)?.body).toEqual({ transition: { id: "41" } });
        expect(asked.detail).toBe("Fix Version/s is required.");
        const refused = yield* api
          .setState({ ...target, key: "PROJ-7", state: "To Do" })
          .pipe(Effect.flip);
        expect(refused.detail).toBe(
          'This issue\'s workflow has no move to "To Do" from "In Progress".',
        );
      }),
  );

  it.effect("files and edits in wiki markup, addressing a person by login", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeDataCenter({
        "GET /issue/createmeta/PROJ/issuetypes": () => ({
          total: 1,
          values: [{ id: "3", name: "Task" }],
        }),
        "GET /user/assignable/search": () => [user("theo", "Theo")],
        "POST /issue": () => ({ id: "1", key: "PROJ-9" }),
        "GET /issue/PROJ-9": () => issue("PROJ-9"),
        "GET /issue/PROJ-8": () =>
          issue("PROJ-8", { description: "{code:java|title=A.java}\nclass A {}\n{code}" }),
        // Jira names a type even for the empty answer to a write.
        "PUT /issue/PROJ-9": () =>
          new Response(null, { status: 204, headers: { "content-type": "text/html" } }),
        // Cut off after Jira saved the comment.
        "POST /issue/PROJ-9/comment": () => new Response('{"id":', { status: 201 }),
      });
      const api = yield* tracker;
      const created = yield* api.create({
        ...target,
        title: "New",
        body: "## Plan\nSome **bold** text",
        labels: ["bug"],
        assignees: ["theo"],
      });
      expect(created).toEqual({
        key: "PROJ-9",
        displayKey: "PROJ-9",
        url: `${SERVER}/browse/PROJ-9`,
      });
      expect(requests.at(-1)?.body).toEqual({
        fields: {
          project: { key: "PROJ" },
          issuetype: { id: "3" },
          summary: "New",
          description: "h2. Plan\nSome *bold* text",
          labels: ["bug"],
          assignee: { name: "theo" },
        },
      });

      yield* api.update({ ...target, key: "PROJ-9", body: "_hi_", assignees: [] });
      expect(requests.at(-1)?.body).toEqual({
        fields: { description: "_hi_", assignee: { name: null } },
      });

      yield* api.comment({ ...target, key: "PROJ-9", body: "`x`" });
      expect(requests.at(-1)?.body).toEqual({ body: "{{x}}" });

      // Markdown keeps a code block's language, not its title, so that description stays as is.
      const lossy = yield* api
        .update({ ...target, key: "PROJ-8", body: "```java\nclass A {}\n```" })
        .pipe(Effect.flip);
      expect(lossy.operation).toBe("update");
      expect(requests.map((request) => request.route)).not.toContain("PUT /issue/PROJ-8");

      const sent = requests.length;
      const unshowable = yield* api
        .comment({ ...target, key: "PROJ-9", body: "```\n{code} {noformat}\n```" })
        .pipe(Effect.flip);
      expect(unshowable.detail).toContain("both {code} and {noformat}");
      expect(requests).toHaveLength(sent);
    }),
  );

  it.effect("files the type it wants from a later page than the server's first", () =>
    Effect.gen(function* () {
      const types = [
        { id: "10", name: "Epic" },
        { id: "11", name: "Sub-task", subtask: true },
        { id: "12", name: "Task", subtask: false },
      ];
      const { tracker, requests } = fakeDataCenter({
        // This server gives two at a time, however many are asked for.
        "GET /issue/createmeta/PROJ/issuetypes": ({ query }) => {
          const start = Number(query.get("startAt"));
          return { start, size: 2, total: 3, values: types.slice(start, start + 2) };
        },
        "POST /issue": () => ({ id: "1", key: "PROJ-9" }),
      });
      const api = yield* tracker;
      yield* api.create({ ...target, title: "New", body: "", labels: [], assignees: [] });
      expect(requests.at(-1)?.body).toMatchObject({ fields: { issuetype: { id: "12" } } });
      expect(requests).toHaveLength(3);
    }),
  );

  it.effect("finds an assignee among those Jira allows for a new issue or an edited one", () =>
    Effect.gen(function* () {
      const people = [
        // One person's display name is the other's login.
        { ...user("amy", "theo"), emailAddress: "amy@corp.test" },
        { ...user("theo", "Theo Browne"), emailAddress: "t.browne@corp.test" },
      ];
      const { tracker, requests } = fakeDataCenter({
        "GET /issue/createmeta/PROJ/issuetypes": () => ({ values: [{ id: "3", name: "Task" }] }),
        // Jira matches the start of a login, a name or an email.
        "GET /user/assignable/search": ({ query }) =>
          people.filter((person) =>
            [person.name, person.displayName, person.emailAddress].some((text) =>
              text.toLowerCase().startsWith(query.get("username")!.toLowerCase()),
            ),
          ),
        "POST /issue": () => ({ id: "1", key: "PROJ-9" }),
        "PUT /issue/PROJ-9": () => undefined,
      });
      const api = yield* tracker;
      const lookup = () => Object.fromEntries(requests.at(-2)!.query);

      yield* api.create({ ...target, title: "New", body: "", labels: [], assignees: ["theo"] });
      expect(lookup()).toEqual({ project: "PROJ", username: "theo", maxResults: "100" });
      expect(requests.at(-1)?.body).toMatchObject({ fields: { assignee: { name: "theo" } } });

      for (const [named, login] of [
        ["theo", "theo"],
        ["theo browne", "theo"],
        ["amy@corp.test", "amy"],
      ] as const) {
        yield* api.update({ ...target, key: "PROJ-9", assignees: [named] });
        // Jira's answer for the project can be wrong for an issue that exists.
        expect(lookup()).toEqual({ issueKey: "PROJ-9", username: named, maxResults: "100" });
        expect(requests.at(-1)?.body).toEqual({ fields: { assignee: { name: login } } });
      }

      // A match on the start of an email does not say who was meant.
      const unsure = yield* api
        .update({ ...target, key: "PROJ-9", assignees: ["t.brow"] })
        .pipe(Effect.flip);
      expect(unsure.detail).toBe('Jira does not let this issue be assigned to "t.brow".');
      expect(requests.at(-1)?.route).toBe("GET /user/assignable/search");
    }),
  );

  it.effect(
    "detects Service Management issues via /project when omitted on the issue, and guards comment visibility",
    () =>
      Effect.gen(function* () {
        let projectOk = true;
        const { tracker, requests } = fakeDataCenter({
          "GET /myself": () => user("julius", "Julius"),
          "GET /issue/HELP-3": () => issue("HELP-3", { project: { key: "HELP" } }),
          "GET /project/HELP": () =>
            projectOk
              ? { key: "HELP", projectTypeKey: "service_desk" }
              : new Response("", { status: 500 }),
          "GET /mypermissions": () => ({
            permissions: {
              TRANSITION_ISSUES: { havePermission: true },
              ADD_COMMENTS: { havePermission: true },
              EDIT_ISSUES: { havePermission: true },
              ASSIGN_ISSUES: { havePermission: true },
            },
          }),
          "GET /issue/HELP-3/comment": ({ query }) => {
            expect(query.get("expand")).toBe("properties");
            return {
              total: 1,
              comments: [
                {
                  id: "c1",
                  author: user("theo", "Theo"),
                  created: "2026-07-02T11:00:00.000+0000",
                  body: "Internal note",
                  properties: [{ key: "sd.public.comment", value: { internal: true } }],
                },
              ],
            };
          },
          "POST /issue/HELP-3/comment": () => ({ id: "c2" }),
        });
        const api = yield* tracker;
        const help = { ...target, scope: "HELP", key: "HELP-3" };
        const detail = yield* api.getIssue(help);
        expect(detail.commentAudiences).toBe(true);
        expect(detail.comments[0]).toMatchObject({ id: "c1", internal: true });

        yield* api.comment({ ...help, body: "Looking" });
        expect(requests.at(-1)?.body).toEqual({
          body: "Looking",
          properties: [{ key: "sd.public.comment", value: { internal: true } }],
        });
        yield* api.comment({ ...help, body: "Fixed", audience: "public" });
        expect(requests.at(-1)?.body).toEqual({
          body: "Fixed",
          properties: [{ key: "sd.public.comment", value: { internal: false } }],
        });

        // If Jira cannot report the project type, refuse to comment rather than leak an internal note.
        projectOk = false;
        const commentPosts = () =>
          requests.filter((request) => request.route === "POST /issue/HELP-3/comment").length;
        const before = commentPosts();
        expect(before).toBe(2);
        const refused = yield* api.comment({ ...help, body: "Secret" }).pipe(Effect.flip);
        expect(refused.operation).toBe("addComment");
        expect(refused.detail).toContain("who can see comments");
        expect(commentPosts()).toBe(before);
      }),
  );

  it.effect("offers assignable people by login and the labels Jira suggests", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeDataCenter({
        "GET /user/assignable/search": ({ query }) =>
          query.get("username") === "jordan" ? [user("jordan", "Jordan")] : [user("theo", "Theo")],
        "GET /jql/autocompletedata/suggestions": () => ({ results: [{ value: "bug" }] }),
      });
      const api = yield* tracker;
      const candidates = yield* api.listCandidates({ ...target });
      expect(candidates).toEqual({
        labels: [{ name: "bug", color: null, description: null }],
        assignees: [{ login: "Theo", name: "Theo", avatarUrl: null, id: "theo" }],
        assigneeSearch: true,
        truncated: true,
      });
      // A person search goes to Jira as `username`, which matches a login, name or email.
      expect(yield* api.listCandidates({ ...target, query: "jordan" })).toMatchObject({
        labels: [],
        assignees: [{ login: "Jordan", id: "jordan" }],
      });
      expect(requests.at(-1)?.query.get("username")).toBe("jordan");
    }),
  );

  describe("refusals", () => {
    const read = (answer: Answer) =>
      Effect.gen(function* () {
        const { tracker, requests, signals } = fakeDataCenter({ "GET /myself": () => answer });
        const api = yield* tracker;
        const error = yield* api.getViewer({ ...target }).pipe(Effect.flip);
        // A refusal that never reads the body still lets go of the connection.
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        // Fetch would otherwise follow a redirect and take the token along.
        expect(requests.map((request) => request.redirect)).toEqual(["manual"]);
        return error;
      });

    it.effect("reads a rejected token however Jira or a proxy in front of it says so", () =>
      Effect.gen(function* () {
        for (const answer of [
          new Response("", { status: 401 }),
          // Several reasons arrive as one comma-separated value.
          new Response("", {
            status: 403,
            headers: { "x-seraph-loginreason": "OUT, AUTHENTICATION_DENIED" },
          }),
          new Response("{}", { status: 200, headers: { "x-ausername": "anonymous" } }),
          new Response("<html>Log in</html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
          new Response("", { status: 302, headers: { location: "https://sso.corp/login" } }),
        ]) {
          expect((yield* read(answer)).reason).toBe("unauthenticated");
        }
      }),
    );

    it.effect("keeps a permission refusal, a missing issue and a rate limit apart", () =>
      Effect.gen(function* () {
        const forbidden = yield* read(
          Response.json({ errorMessages: ["You do not have the permission."] }, { status: 403 }),
        );
        expect(forbidden).toMatchObject({
          reason: "failed",
          detail: "You do not have the permission.",
        });
        const missing = yield* read(Response.json({ errorMessages: ["Gone"] }, { status: 404 }));
        expect(missing).toMatchObject({ reason: "not-found", detail: "Gone" });
        const limited = yield* read(
          new Response("", { status: 429, headers: { "retry-after": "30" } }),
        );
        expect(limited.reason).toBe("rate-limited");
        expect(limited.retryAt).toBe(30_000);
      }),
    );

    it.effect("says where a moved Jira is, but never recommends an address unfit for a token", () =>
      Effect.gen(function* () {
        const moved = (address: string) =>
          `Jira moved to ${address}. Connect with that address as the server URL.`;
        const unusable =
          "Jira redirects, but not to an https address T3 Code can use. Check the server URL.";
        for (const [location, detail] of [
          ["https://new.corp/tracker/rest/api/2/myself?a=b", moved("https://new.corp/tracker")],
          ["/rest/api/2/myself", moved("https://jira.corp")],
          ["https://new.corp/welcome", moved("https://new.corp")],
          ["http://new.corp/jira/rest/api/2/myself", unusable],
          ["https://me:secret@new.corp/jira/rest/api/2/myself", unusable],
          [undefined, unusable],
        ] as const) {
          for (const status of [301, 308]) {
            const headers: HeadersInit = location === undefined ? {} : { location };
            expect(yield* read(new Response("", { status, headers }))).toMatchObject({
              reason: "failed",
              detail,
            });
          }
        }
      }),
    );

    it.effect("reports a response it cannot read as a failure", () =>
      Effect.gen(function* () {
        const unreadable = yield* read(new Response("not json", { status: 200 }));
        expect(unreadable.reason).toBe("failed");
      }),
    );
  });
});
