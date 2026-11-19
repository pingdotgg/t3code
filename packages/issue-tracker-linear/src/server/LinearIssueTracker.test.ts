import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import { IssueTrackerKind } from "@t3tools/contracts";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as LinearApi from "./LinearApi.ts";
import * as LinearIssueTracker from "./LinearIssueTracker.ts";

const user = (id: string, displayName: string) => ({
  id,
  name: displayName,
  displayName,
  email: `${displayName}@acme.test`,
  avatarUrl: null,
});
const JULIUS = user("usr_julius", "julius");
const THEO = user("usr_theo", "theo");

const state = (name: string, type: string, position = 0) => ({
  id: `st_${name.toLowerCase().replaceAll(" ", "-")}`,
  name,
  type,
  position,
  color: "#5e6ad2",
});

const issue = (
  identifier: string,
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> => ({
  id: `iss_${identifier}`,
  identifier,
  number: Number(identifier.split("-")[1]),
  title: `Issue ${identifier}`,
  url: `https://linear.app/acme/issue/${identifier}`,
  description: "body",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-02T00:00:00.000Z",
  completedAt: null,
  canceledAt: null,
  state: state("In Progress", "started"),
  // The detail query also asks for the team's workflow; a listing ignores it.
  team: {
    key: identifier.split("-")[0],
    states: {
      nodes: [
        state("Canceled", "canceled", 3),
        state("Done", "completed", 2),
        state("In Progress", "started", 1),
        state("Todo", "unstarted", 0),
      ],
    },
  },
  creator: JULIUS,
  botActor: null,
  assignee: THEO,
  labels: { nodes: [{ id: "lbl_bug", name: "Bug", color: "#f00" }] },
  // The detail query's own read of every label; a listing ignores it.
  allLabels: { nodes: [{ id: "lbl_bug", name: "Bug", color: "#f00" }] },
  branchName: `eng/${identifier.toLowerCase()}`,
  priorityLabel: "High",
  project: null,
  projectMilestone: null,
  parent: null,
  children: { nodes: [] },
  relations: { nodes: [] },
  inverseRelations: { nodes: [] },
  ...overrides,
});

const ref = (identifier: string, stateName = "Todo", type = "unstarted") => ({
  id: `iss_${identifier}`,
  identifier,
  title: `Issue ${identifier}`,
  url: `https://linear.app/acme/issue/${identifier}`,
  state: state(stateName, type),
});

/** An issue as the detail query answers it, with nothing hanging off it. */
const bareDetail = (identifier: string) =>
  issue(identifier, {
    comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    reactions: [],
    attachments: { nodes: [] },
    history: { nodes: [] },
  });

/** Answers each GraphQL document by its operation name, the way Linear would. */
function fakeLinear(
  answers: Record<string, (variables: Record<string, unknown>) => unknown>,
  stored: string | null = "lin_api_stored",
  beforeAnswer?: (operation: string) => Effect.Effect<void>,
) {
  const requests: Array<{
    readonly authorization: string | undefined;
    readonly operation: string;
    readonly query: string;
  }> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const body = request.body;
        const text =
          body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : String(body._tag);
        const parsed = JSON.parse(text) as { query: string; variables: Record<string, unknown> };
        const operation = /^(?:query|mutation) (\w+)/.exec(parsed.query)?.[1] ?? "?";
        requests.push({
          authorization: request.headers.authorization,
          operation,
          query: parsed.query,
        });
        if (beforeAnswer !== undefined) yield* beforeAnswer(operation);
        const answer = answers[operation];
        const answered = answer?.(parsed.variables);
        const response =
          answered instanceof Response
            ? answered
            : answer === undefined
              ? new Response(
                  JSON.stringify({ errors: [{ message: `No answer for ${operation}` }] }),
                  {
                    status: 400,
                    headers: { "content-type": "application/json" },
                  },
                )
              : new Response(JSON.stringify({ data: answered }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: {
        get: () =>
          Effect.succeed(
            Option.map(Option.fromNullishOr(stored), (token) => ({ token, fields: {} })),
          ),
      },
    }),
  );
  // Every optional write is implemented here; the type says so for the calls below.
  const tracker = LinearIssueTracker.make.pipe(
    Effect.map((api) => api as Required<StandaloneIssueTrackerApi>),
    Effect.provide(LinearApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, requests };
}

const target = { cwd: "/w/web", host: "linear.app", scope: "ENG" };

describe("LinearIssueTracker", () => {
  it.effect("parses Linear issue links with their workspace and team", () =>
    Effect.gen(function* () {
      const api = yield* fakeLinear({}).tracker;
      for (const suffix of ["", "/issue-title", "/old-title?view=all#comment"]) {
        expect(api.parseIssueUrl(new URL(`https://linear.app/acme/issue/ENG-1${suffix}`))).toEqual({
          host: "linear.app",
          workspace: "acme",
          scope: "ENG",
          key: "ENG-1",
        });
      }
      expect(
        api.parseIssueUrl(new URL("https://linear.app/other-workspace/issue/ENG-1")),
      ).toMatchObject({
        workspace: "other-workspace",
        key: "ENG-1",
      });
      for (const url of [
        "http://linear.app/acme/issue/ENG-1",
        "https://example.com/acme/issue/ENG-1",
        "https://linear.app.example.com/acme/issue/ENG-1",
        "https://linear.app:444/acme/issue/ENG-1",
        "https://linear.app/acme/team/ENG-1",
        "https://linear.app//issue/ENG-1",
        "https://linear.app/acme/issue/",
        "https://linear.app/acme/issue/ENG-0",
        "https://linear.app/acme/issue/eng-1",
        "https://linear.app/acme/issue/ENG-1extra",
      ]) {
        expect(api.parseIssueUrl(new URL(url)), url).toBeNull();
      }
    }),
  );

  it.effect("lists a team's issues as summaries keyed by identifier", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeLinear({
        T3Viewer: () => ({
          viewer: JULIUS,
          organization: { urlKey: "acme" },
          teams: { nodes: [] },
        }),
        // Two started states on ENG, split over two pages, beside DES's own: In Progress sits a
        // third of the way, In Review two thirds.
        T3StartedStates: (variables) =>
          variables.after === "cur_states"
            ? {
                workflowStates: {
                  nodes: [
                    { id: "st_in-review", position: 2, team: { key: "ENG" } },
                    { id: "st_des-doing", position: 0.5, team: { key: "DES" } },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              }
            : {
                workflowStates: {
                  nodes: [{ id: "st_in-progress", position: 1, team: { key: "ENG" } }],
                  pageInfo: { hasNextPage: true, endCursor: "cur_states" },
                },
              },
        T3Issues: (variables) => {
          expect(variables.filter).toMatchObject({
            team: { key: { eq: "ENG" } },
            state: { type: { nin: ["completed", "canceled", "duplicate"] } },
            // "Assigned to me" survives an assignee filter: both must hold.
            assignee: { displayName: { eq: "julius" } },
            and: [
              { assignee: { displayName: { eq: "theo" } } },
              { labels: { some: { name: { eq: "Bug" } } } },
            ],
          });
          expect(variables.orderBy).toBe("createdAt");
          return {
            issues: {
              nodes: [
                issue("ENG-2", {
                  state: state("Done", "completed"),
                  completedAt: "2026-07-03T00:00:00.000Z",
                }),
                issue("ENG-1"),
                // A workflow type newer than this client keeps the open or closed mark.
                issue("ENG-3", { state: state("Paused", "paused") }),
              ],
              pageInfo: { hasNextPage: true, endCursor: "cur_2" },
            },
          };
        },
      });
      const api = yield* tracker;
      expect(api.kind).toBe(IssueTrackerKind.make("linear"));
      expect(api.standalone).toMatchObject({ host: "linear.app", scopeNoun: "team" });

      const page = yield* api.listIssues({
        ...target,
        state: "open",
        involvement: "assigned",
        viewer: "julius",
        labels: ["Bug"],
        assignee: "theo",
        sort: "created",
        limit: 50,
      });
      expect(page.nextCursor).toBe("cur_2");
      expect(page.items.map((item) => [item.key, item.displayKey, item.state])).toEqual([
        [
          "ENG-2",
          "ENG-2",
          {
            category: "closed",
            name: "Done",
            closeReason: "completed",
            type: "completed",
            color: "#5e6ad2",
          },
        ],
        [
          "ENG-1",
          "ENG-1",
          {
            category: "open",
            name: "In Progress",
            type: "started",
            color: "#5e6ad2",
            startedFill: 1 / 3,
          },
        ],
        ["ENG-3", "ENG-3", { category: "open", name: "Paused", color: "#5e6ad2" }],
      ]);
      // A listing carries no comment totals, whatever the row's position.
      expect(page.items.map((item) => item.commentCount)).toEqual([0, 0, 0]);
      expect(page.items[0]).toMatchObject({
        closedAt: "2026-07-03T00:00:00.000Z",
        author: { login: "julius", name: "julius" },
        assignees: [{ login: "theo", name: "theo" }],
        labels: [{ name: "Bug", color: "#f00" }],
      });
      // The stored key goes in as-is, not as a bearer token.
      expect(new Set(requests.map((request) => request.authorization))).toEqual(
        new Set(["lin_api_stored"]),
      );
      // Rows never show a body, so the listing leaves descriptions to the detail query.
      for (const request of requests) expect(request.query).not.toMatch(/\bdescription\b/);

      // Linear's reset header is an absolute time in epoch milliseconds.
      const resetAt = 4_102_444_800_000;
      const limited = fakeLinear({
        T3Issues: () =>
          new Response(JSON.stringify({ errors: [{ message: "Rate limited" }] }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-requests-reset": String(resetAt),
            },
          }),
      });
      const refused = yield* Effect.flip(
        (yield* limited.tracker).listIssues({
          ...target,
          state: "open",
          involvement: "all",
          sort: "updated",
          limit: 50,
        }),
      );
      expect([refused.reason, refused.retryAt]).toEqual(["rate-limited", resetAt]);
    }),
  );

  it.effect("reads started fills again after a failed read instead of keeping the fallback", () =>
    Effect.gen(function* () {
      let reads = 0;
      const { tracker } = fakeLinear({
        T3StartedStates: () =>
          ++reads === 1
            ? new Response(JSON.stringify({ errors: [{ message: "Rate limited" }] }), {
                status: 429,
                headers: { "content-type": "application/json" },
              })
            : {
                workflowStates: {
                  nodes: [{ id: "st_in-progress", position: 1, team: { key: "ENG" } }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
        T3Issues: () => ({
          issues: { nodes: [issue("ENG-1")], pageInfo: { hasNextPage: false, endCursor: null } },
        }),
      });
      const api = yield* tracker;
      const fill = () =>
        api
          .listIssues({
            ...target,
            state: "open",
            involvement: "all",
            viewer: "julius",
            sort: "created",
            limit: 50,
          })
          .pipe(Effect.map((page) => page.items[0]?.state.startedFill));
      expect(yield* fill()).toBeUndefined();
      expect(yield* fill()).toBe(0.5);
      expect(yield* fill()).toBe(0.5);
      expect(reads).toBe(2);
    }),
  );


  it.effect("reads an issue with its comments, reactions, history and linked pull requests", () =>
    Effect.gen(function* () {
      const { tracker } = fakeLinear({
        T3Viewer: () => ({
          viewer: JULIUS,
          organization: { urlKey: "acme" },
          teams: { nodes: [] },
        }),
        T3Issue: () => ({
          issue: issue("ENG-7", {
            comments: {
              nodes: [
                {
                  id: "cmt_1",
                  body: "hi",
                  createdAt: "2026-07-02T01:00:00.000Z",
                  url: "https://linear.app/acme/issue/ENG-7#comment-cmt_1",
                  user: THEO,
                  botActor: null,
                  reactions: [{ id: "r1", emoji: "+1", user: JULIUS }],
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: "cmt_cur" },
            },
            reactions: [
              { id: "r2", emoji: "🚀", user: THEO },
              { id: "r3", emoji: "rocket", user: JULIUS },
              { id: "r4", emoji: "🤷", user: THEO },
            ],
            attachments: {
              nodes: [
                {
                  url: "https://github.com/acme/web/pull/12",
                  title: "Fix it",
                  sourceType: "github",
                  metadata: { status: "merged" },
                },
                { url: "https://example.test/doc", title: "Doc", sourceType: null, metadata: {} },
              ],
            },
            history: {
              nodes: [
                {
                  id: "h1",
                  createdAt: "2026-07-01T01:00:00.000Z",
                  // An integration acted: Linear names it beside an empty user.
                  actor: null,
                  botActor: { name: "GitHub", userDisplayName: null, avatarUrl: null },
                  fromState: state("Todo", "unstarted"),
                  toState: state("Done", "completed"),
                  fromAssignee: null,
                  toAssignee: JULIUS,
                  addedLabels: [{ id: "lbl_bug", name: "Bug", color: "#f00" }],
                  removedLabels: null,
                  fromTitle: null,
                  toTitle: null,
                },
              ],
            },
          }),
        }),
      });
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "eng-7" });
      expect(detail.viewer).toBe("julius");
      expect(detail.body).toBe("body");
      expect((yield* api.probeCredential({ token: "token", fields: {} })).workspace).toBe("acme");
      // The team's own workflow, in Linear's order, with the category each state falls in.
      expect(detail.states.map((entry) => [entry.name, entry.category])).toEqual([
        ["Todo", "open"],
        ["In Progress", "open"],
        ["Done", "closed"],
        ["Canceled", "closed"],
      ]);
      expect(detail.commentsCursor).toBe("cmt_cur");
      expect(detail.comments[0]?.reactions).toEqual([
        { content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true },
      ]);
      // Grouped per emoji, the viewer left out of the names; an emoji outside the vocabulary is dropped.
      expect(detail.reactions).toEqual([
        { content: "rocket", count: 2, actors: ["theo"], viewerHasReacted: true },
      ]);
      expect(detail.events.map((event) => [event.kind, event.detail])).toEqual([
        ["closed", "Done"],
        ["labeled", "Bug"],
        ["assigned", "julius"],
      ]);
      expect(detail.events[0]?.actor).toEqual({
        isBot: true,
        login: "GitHub",
        name: "GitHub",
        avatarUrl: null,
      });
      expect(detail.linkedPullRequests).toEqual([
        expect.objectContaining({ repository: "acme/web", number: 12, state: "merged" }),
      ]);

      const missing = yield* Effect.flip(api.getIssue({ ...target, key: "123" }));
      expect(missing.reason).toBe("not-found");
    }),
  );

  it.effect("reads every label before the label picker replaces the issue's labels", () =>
    Effect.gen(function* () {
      const labels = Array.from({ length: 51 }, (_, index) => ({
        id: `label_${index}`,
        name: `Label ${index}`,
        color: "#f00",
      }));
      const pageInfo = { hasNextPage: false, endCursor: null };
      const updates: Array<unknown> = [];
      const { tracker } = fakeLinear({
        T3Viewer: () => ({
          viewer: JULIUS,
          organization: { urlKey: "acme" },
          teams: { nodes: [] },
        }),
        T3Issue: () => ({
          issue: {
            ...bareDetail("ENG-7"),
            labels: { nodes: labels.slice(0, 50) },
            allLabels: { nodes: labels },
          },
        }),
        T3Team: () => ({
          teams: {
            nodes: [
              {
                id: "team_eng",
                key: "ENG",
                name: "Engineering",
                states: { nodes: [], pageInfo },
                labels: {
                  nodes: labels.map((label) => ({ ...label, description: null })),
                  pageInfo,
                },
                members: { nodes: [], pageInfo },
                templates: { nodes: [] },
              },
            ],
          },
          issueLabels: { nodes: [], pageInfo },
        }),
        T3IssueUpdate: (variables) => {
          updates.push(variables.input);
          return { issueUpdate: { success: true } };
        },
      });
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "ENG-7" });
      // Both clients remove a picked label from the names in the issue detail, then replace all labels.
      yield* api.update({
        ...target,
        key: "ENG-7",
        labels: detail.labels
          .filter((label) => label.name !== "Label 0")
          .map((label) => label.name),
      });
      expect(updates).toEqual([{ labelIds: labels.slice(1).map((label) => label.id) }]);
    }),
  );

  it.effect("reads the branch, project, milestone, sub-issues and blockers of an issue", () =>
    Effect.gen(function* () {
      const { tracker } = fakeLinear({
        T3Viewer: () => ({ viewer: JULIUS, teams: { nodes: [] } }),
        T3Issue: () => ({
          issue: {
            ...bareDetail("ENG-7"),
            project: { id: "prj_1", name: "Launch" },
            projectMilestone: { id: "ms_1", name: "Beta" },
            parent: ref("ENG-1"),
            children: { nodes: [ref("ENG-8"), ref("ENG-9", "Done", "completed")] },
            // ENG-2 blocks ENG-7; ENG-7 blocks ENG-10; a related link is neither.
            inverseRelations: {
              nodes: [
                { type: "blocks", issue: ref("ENG-2") },
                { type: "related", issue: ref("ENG-3") },
              ],
            },
            relations: { nodes: [{ type: "blocks", relatedIssue: ref("ENG-10") }] },
          },
        }),
      });
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "ENG-7" });
      expect(detail.branchName).toBe("eng/eng-7");
      expect(detail.containers).toEqual([
        { kind: "project", id: "prj_1", name: "Launch" },
        { kind: "milestone", id: "ms_1", name: "Beta" },
      ]);
      expect(detail.parent?.key).toBe("ENG-1");
      expect(detail.subIssues?.map((sub) => [sub.key, sub.state.category])).toEqual([
        ["ENG-8", "open"],
        ["ENG-9", "closed"],
      ]);
      expect(detail.blockedBy?.map((blocker) => blocker.key)).toEqual(["ENG-2"]);
      expect(detail.blocks?.map((blocked) => blocked.key)).toEqual(["ENG-10"]);
    }),
  );

  it.effect("browses a team's projects, a project's milestones and a milestone's issues", () =>
    Effect.gen(function* () {
      const filters: Array<Record<string, unknown>> = [];
      const { tracker } = fakeLinear({
        T3TeamProjects: (variables) => ({
          teams: {
            nodes:
              variables["key"] === "ENG"
                ? [
                    {
                      projects: {
                        nodes: [
                          {
                            id: "prj_1",
                            name: "Launch",
                            url: "https://linear.app/acme/project/launch",
                            progress: 0.5,
                            targetDate: "2026-12-01",
                            completedAt: null,
                            canceledAt: null,
                            status: { name: "In Progress", type: "started" },
                          },
                        ],
                      },
                    },
                  ]
                : [],
          },
        }),
        T3ProjectMilestones: () => ({
          project: {
            projectMilestones: {
              nodes: [
                { id: "ms_2", name: "GA", progress: 0, targetDate: null, sortOrder: 2 },
                { id: "ms_1", name: "Beta", progress: 100, targetDate: null, sortOrder: 1 },
                // Linear's milestone progress is a percentage: 75 is three quarters, not done.
                { id: "ms_3", name: "RC", progress: 75, targetDate: null, sortOrder: 3 },
                { id: "ms_4", name: "Early", progress: 0.5, targetDate: null, sortOrder: 4 },
              ],
            },
          },
        }),
        T3BrowseIssues: (variables) => {
          filters.push(variables["filter"] as Record<string, unknown>);
          return {
            issues: {
              nodes: [
                issue("ENG-7", {
                  parent: { identifier: "ENG-1" },
                  children: { nodes: [{ id: "a" }, { id: "b" }] },
                  inverseRelations: {
                    nodes: [
                      { type: "blocks", issue: { state: { type: "completed" } } },
                      { type: "blocks", issue: { state: { type: "started" } } },
                    ],
                  },
                }),
              ],
              pageInfo: { hasNextPage: true, endCursor: "cur_1" },
            },
          };
        },
      });
      const api = yield* tracker;

      const team = yield* api.browse({ ...target, state: "open", limit: 50 });
      expect(team.items).toEqual([]);
      expect(team.containers).toEqual([
        expect.objectContaining({
          kind: "project",
          id: "prj_1",
          status: "In Progress",
          progress: 0.5,
          completed: false,
        }),
      ]);
      const unknown = yield* Effect.flip(
        api.browse({ ...target, scope: "OPS", state: "open", limit: 50 }),
      );
      expect(unknown.reason).toBe("failed");

      const project = yield* api.browse({
        ...target,
        container: { kind: "project", id: "prj_1" },
        state: "open",
        limit: 50,
      });
      expect(
        project.containers.map((milestone) => [
          milestone.name,
          milestone.progress,
          milestone.completed,
        ]),
      ).toEqual([
        ["Beta", 1, true],
        ["GA", 0, false],
        ["RC", 0.75, false],
        ["Early", 0.005, false],
      ]);
      expect(project.items[0]).toMatchObject({
        key: "ENG-7",
        parentKey: "ENG-1",
        subIssueCount: 2,
        blocked: true,
      });
      expect(project.nextCursor).toBe("cur_1");

      const milestone = yield* api.browse({
        ...target,
        container: { kind: "milestone", id: "ms_1" },
        state: "all",
        limit: 50,
        cursor: "cur_1",
      });
      expect(milestone.containers).toEqual([]);
      expect(filters).toEqual([
        expect.objectContaining({
          project: { id: { eq: "prj_1" } },
          projectMilestone: { null: true },
          state: { type: { nin: ["completed", "canceled", "duplicate"] } },
        }),
        { team: { key: { eq: "ENG" } }, projectMilestone: { id: { eq: "ms_1" } } },
      ]);
    }),
  );

  it.effect("closes through the team's completed state, without a key or outside the team", () =>
    Effect.gen(function* () {
      const updates: Array<Record<string, unknown>> = [];
      const { tracker } = fakeLinear(
        {
          T3Team: () => ({
            teams: {
              nodes: [
                {
                  id: "team_eng",
                  key: "ENG",
                  name: "Engineering",
                  states: {
                    nodes: [
                      state("Canceled", "canceled", 3),
                      state("Done", "completed", 2),
                      state("Todo", "unstarted", 1),
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  labels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  members: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  templates: { nodes: [] },
                },
              ],
            },
            issueLabels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          }),
          T3IssueUpdate: (variables) => {
            updates.push(variables);
            return { issueUpdate: { success: true } };
          },
        },
        null,
      );
      const api = yield* tracker;
      const unauthenticated = yield* Effect.flip(
        api.setState({ ...target, key: "ENG-1", state: "Done" }),
      );
      expect(unauthenticated.reason).toBe("unauthenticated");

      const connected = fakeLinear({
        T3Team: () => ({
          teams: {
            nodes: [
              {
                id: "team_eng",
                key: "ENG",
                name: "Engineering",
                states: {
                  nodes: [
                    state("Canceled", "canceled", 3),
                    state("Done", "completed", 2),
                    state("Todo", "unstarted", 1),
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                labels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                members: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                templates: { nodes: [] },
              },
            ],
          },
          issueLabels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        }),
        T3Issue: (variables) => ({ issue: bareDetail(String(variables.id)) }),
        T3IssueUpdate: (variables) => {
          updates.push(variables);
          return { issueUpdate: { success: true } };
        },
      });
      const live = yield* connected.tracker;
      // An identifier from another team resolves in Linear, so the team is checked before writing.
      const foreign = yield* Effect.flip(live.setState({ ...target, key: "OPS-3", state: "Done" }));
      expect(foreign.detail).toContain("OPS");
      // A move names one of the team's own states; nothing is asked for as "open" or "closed".
      yield* live.setState({ ...target, key: "ENG-1", state: "Canceled" });
      yield* live.setState({ ...target, key: "ENG-1", state: "Todo" });
      const unknown = yield* Effect.flip(
        live.setState({ ...target, key: "ENG-1", state: "closed" }),
      );
      expect(unknown.detail).toContain('no "closed" state');
      expect(updates.map((update) => update.input)).toEqual([
        { stateId: "st_canceled" },
        { stateId: "st_todo" },
      ]);
    }),
  );
});
