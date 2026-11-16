import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { IssueTrackerKind } from "@t2code/contracts/issue";
import type { StandaloneIssueTrackerApi } from "@t2code/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t2code/source-control-core/server/IssueTrackerHost";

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
  ...overrides,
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
  it.effect("matches an issue number only in the team it names", () =>
    Effect.gen(function* () {
      const numbers: Array<number | undefined> = [];
      const { tracker } = fakeLinear({
        T3Issues: (variables) => {
          const filter = variables.filter as {
            or: ReadonlyArray<{ number?: { eq: number } }>;
          };
          numbers.push(filter.or.find((clause) => clause.number)?.number?.eq);
          return { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
        },
      });
      const api = yield* tracker;
      for (const [scope, query] of [
        [" eng ", "eng-42"],
        ["OTHER", "ENG-42"],
        ["OTHER", "42"],
        ["OTHER", "#42"],
      ] as const) {
        yield* api.listIssues({
          ...target,
          scope,
          query,
          state: "all",
          involvement: "all",
          sort: "updated",
          limit: 50,
        });
      }
      expect(numbers).toEqual([42, undefined, 42, 42]);
    }),
  );

  it.effect("cancels the in-flight viewer read when the issue is missing", () =>
    Effect.gen(function* () {
      const viewerStarted = yield* Deferred.make<void>();
      const viewerCanceled = yield* Deferred.make<void>();
      const { tracker } = fakeLinear(
        {
          T3Issue: () =>
            new Response(JSON.stringify({ errors: [{ message: "Issue not found" }] }), {
              headers: { "content-type": "application/json" },
            }),
        },
        "lin_api_stored",
        (operation) =>
          operation === "T3Viewer"
            ? Deferred.succeed(viewerStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(viewerCanceled, undefined)),
              )
            : Deferred.await(viewerStarted),
      );

      const api = yield* tracker;
      const error = yield* Effect.flip(api.getIssue({ ...target, key: "ENG-1" }));
      expect(error.reason).toBe("not-found");
      expect(yield* Deferred.isDone(viewerCanceled)).toBe(true);
    }),
  );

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
        ["ENG-2", "ENG-2", { category: "closed", name: "Done", closeReason: "completed" }],
        ["ENG-1", "ENG-1", { category: "open", name: "In Progress" }],
      ]);
      // A listing carries no comment totals, whatever the row's position.
      expect(page.items.map((item) => item.commentCount)).toEqual([0, 0]);
      expect(page.items[0]).toMatchObject({
        closedAt: "2026-07-03T00:00:00.000Z",
        author: { login: "julius", name: "julius" },
        assignees: [{ login: "theo", name: "theo" }],
        labels: [{ name: "Bug", color: "#f00" }],
      });
      // The stored key goes in as-is, not as a bearer token.
      expect(requests.map((request) => request.authorization)).toEqual(["lin_api_stored"]);
      // Rows never show a body, so the listing leaves descriptions to the detail query.
      expect(requests[0]?.query).not.toMatch(/\bdescription\b/);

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

  it.effect("reacts to a comment only when it belongs to the issue named", () =>
    Effect.gen(function* () {
      const created: Array<unknown> = [];
      const deleted: Array<unknown> = [];
      const { tracker } = fakeLinear({
        T3Viewer: () => ({
          viewer: JULIUS,
          organization: { urlKey: "acme" },
          teams: { nodes: [] },
        }),
        T3Issue: (variables) => {
          // Linear refuses a page of zero comments, which fails the write that looked the issue up.
          expect(variables.comments).toBeGreaterThan(0);
          return { issue: bareDetail(String(variables.id)) };
        },
        T3CommentReactions: (variables) => ({
          comment: {
            issue: { id: variables.id === "cmt_own" ? "iss_ENG-1" : "iss_OPS-9" },
            reactions: [{ id: "r1", emoji: "+1", user: JULIUS }],
          },
        }),
        T3ReactionCreate: (variables) => {
          created.push(variables.input);
          return { reactionCreate: { success: true } };
        },
        T3ReactionDelete: (variables) => {
          deleted.push(variables.id);
          return { reactionDelete: { success: true } };
        },
      });
      const api = yield* tracker;
      const reaction = { ...target, key: "ENG-1", content: "thumbs-up" as const };
      for (const reacted of [true, false]) {
        const foreign = yield* Effect.flip(
          api.setReaction({ ...reaction, subjectId: "cmt_other", reacted }),
        );
        expect(foreign.detail).toBe("The comment does not belong to the selected issue.");
      }
      expect([created, deleted]).toEqual([[], []]);

      yield* api.setReaction({ ...reaction, subjectId: "cmt_own", reacted: true });
      yield* api.setReaction({ ...reaction, subjectId: "cmt_own", reacted: false });
      expect(created).toEqual([{ commentId: "cmt_own", emoji: "👍" }]);
      expect(deleted).toEqual(["r1"]);
    }),
  );

  it.effect("reads the viewer only for comment pages with reactions", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeLinear({
        T3Comments: ({ after }) => ({
          issue: {
            comments: {
              nodes: [
                {
                  id: "cmt_1",
                  body: "hi",
                  createdAt: "2026-07-02T01:00:00.000Z",
                  url: "https://linear.app/acme/issue/ENG-7#comment-cmt_1",
                  user: THEO,
                  botActor: null,
                  reactions: after === "reacted" ? [{ id: "r1", emoji: "+1", user: JULIUS }] : [],
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
        T3Viewer: () => ({
          viewer: JULIUS,
          organization: { urlKey: "acme" },
          teams: { nodes: [] },
        }),
      });
      const api = yield* tracker;
      const viewerReads = () => requests.filter((r) => r.operation === "T3Viewer").length;
      const ref = { ...target, key: "ENG-7" };
      const plain = yield* api.getComments({ ...ref, cursor: "plain" });
      expect(plain.comments[0]?.reactions).toEqual([]);
      expect(viewerReads()).toBe(0);
      const reacted = yield* api.getComments({ ...ref, cursor: "reacted" });
      expect(reacted.comments[0]?.reactions).toEqual([
        { content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true },
      ]);
      expect(viewerReads()).toBe(1);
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

  it.effect("reports a failed viewer lookup when removing a reaction", () =>
    Effect.gen(function* () {
      let limited = true;
      const deleted: unknown[] = [];
      const { tracker } = fakeLinear({
        T3Issue: () => ({ issue: bareDetail("ENG-7") }),
        T3IssueReactions: () => ({
          issue: {
            reactions: [
              { id: "theirs", emoji: "rocket", user: THEO },
              { id: "mine", emoji: "rocket", user: JULIUS },
            ],
          },
        }),
        T3Viewer: () =>
          limited
            ? new Response(null, { status: 429 })
            : { viewer: JULIUS, organization: { urlKey: "acme" }, teams: { nodes: [] } },
        T3ReactionDelete: ({ id }) => {
          deleted.push(id);
          return { reactionDelete: { success: true } };
        },
      });
      const api = yield* tracker;
      const remove = api.setReaction({
        ...target,
        key: "ENG-7",
        content: "rocket",
        reacted: false,
      });
      const result = yield* remove.pipe(
        Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "removed" }),
      );
      expect(result).toBe("rate-limited");
      expect(deleted).toEqual([]);
      // An absent reaction needs no viewer lookup.
      yield* api.setReaction({ ...target, key: "ENG-7", content: "heart", reacted: false });
      limited = false;
      yield* remove;
      expect(deleted).toEqual(["mine"]);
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

  it.effect("overlaps issue and team reads when updating labels or assignees", () =>
    Effect.gen(function* () {
      const issueStarted = yield* Deferred.make<void>();
      const teamStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const pageInfo = { hasNextPage: false, endCursor: null };
      const updates: Array<unknown> = [];
      const { tracker, requests } = fakeLinear(
        {
          T3Issue: (variables) => ({ issue: bareDetail(String(variables.id)) }),
          T3Team: () => ({
            teams: {
              nodes: [
                {
                  id: "team_eng",
                  key: "ENG",
                  name: "Engineering",
                  states: { nodes: [], pageInfo },
                  labels: {
                    nodes: [{ id: "lbl_bug", name: "Bug", color: "#f00", description: null }],
                    pageInfo,
                  },
                  members: { nodes: [THEO], pageInfo },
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
        },
        "lin_api_stored",
        (operation) => {
          const started =
            operation === "T3Issue"
              ? issueStarted
              : operation === "T3Team"
                ? teamStarted
                : undefined;
          return started === undefined
            ? Effect.void
            : Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)));
        },
      );
      const api = yield* tracker;

      const invalid = yield* Effect.flip(api.update({ ...target, key: "123", labels: ["Bug"] }));
      expect(invalid.reason).toBe("not-found");
      expect(requests).toEqual([]);

      const updateFiber = yield* Effect.forkChild(
        api.update({ ...target, key: "ENG-7", labels: ["Bug"], assignees: ["theo"] }),
        { startImmediately: true },
      );

      yield* Effect.all([Deferred.await(issueStarted), Deferred.await(teamStarted)], {
        concurrency: "unbounded",
      });
      yield* Deferred.succeed(release, undefined);

      yield* Fiber.join(updateFiber);
      expect(updates).toEqual([{ labelIds: ["lbl_bug"], assigneeId: "usr_theo" }]);
    }),
  );

  it.effect("closes through the team's completed state, without a key or outside the team", () =>
    Effect.gen(function* () {
      const updates: Array<Record<string, unknown>> = [];
      const { tracker } = fakeLinear(
        {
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
      expect(connected.requests.map((request) => request.operation)).not.toContain("T3Team");
    }),
  );

  it("offers plain templates as drafts and form or rich ones as links into Linear", () => {
    const labels = new Map([["lbl_bug", "Bug"]]);
    const plain = LinearIssueTracker.toTemplate(
      {
        id: "tpl_1",
        name: "Bug report",
        description: "For bugs",
        content: "## Steps",
        type: "issue",
        hasFormFields: false,
        templateData: { title: "Bug: ", labelIds: ["lbl_bug", "lbl_unknown"], assigneeId: null },
      },
      "ENG",
      labels,
    );
    expect(plain).toEqual({
      template: {
        key: "tpl_1",
        name: "Bug report",
        about: "For bugs",
        title: "Bug: ",
        body: "## Steps",
        labels: ["Bug"],
        assignees: [],
      },
    });
    const form = LinearIssueTracker.toTemplate(
      {
        id: "tpl_2",
        name: "Intake",
        description: null,
        content: null,
        type: "issue",
        hasFormFields: true,
        templateData: {},
      },
      "ENG",
      labels,
    );
    expect(form).toEqual({
      link: { name: "Intake", about: "", url: "https://linear.app/team/ENG/new?template=tpl_2" },
    });
  });
});
