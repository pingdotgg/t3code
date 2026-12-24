import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as TestClock from "effect/testing/TestClock";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { IssueTemplateList } from "@t3tools/contracts/issue";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubIssueTracker from "./GitHubIssueTracker.ts";

const DETAIL_RESPONSE = JSON.stringify({
  data: {
    viewer: { login: "julius" },
    repository: {
      viewerPermission: "TRIAGE",
      planningStatuses: null,
      issue: {
        __typename: "Issue",
        viewerCanSetStatus: true,
        status: null,
        number: 42,
        title: "Composer loses focus",
        url: "https://github.com/acme/web/issues/42",
        author: {
          __typename: "User",
          login: "octocat",
          avatarUrl: "https://avatars/octocat",
          name: "Octo Cat",
        },
        state: "CLOSED",
        stateReason: "DUPLICATE",
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-03T00:00:00Z",
        closedAt: "2026-07-03T00:00:00Z",
        comments: {
          totalCount: 3,
          pageInfo: { hasPreviousPage: true, startCursor: "Y3Vyc29y" },
          nodes: [
            {
              __typename: "IssueComment",
              id: "IC_1",
              author: { __typename: "User", login: "julius", avatarUrl: "https://avatars/julius" },
              body: "Repro attached.",
              createdAt: "2026-07-02T00:00:00Z",
              url: "https://github.com/acme/web/issues/42#issuecomment-1",
              reactionGroups: [
                {
                  content: "THUMBS_UP",
                  viewerHasReacted: true,
                  reactors: { totalCount: 2 },
                  named: {
                    nodes: [
                      { __typename: "User", login: "julius" },
                      { __typename: "User", login: "theo" },
                    ],
                  },
                },
                {
                  content: "EYES",
                  viewerHasReacted: false,
                  reactors: { totalCount: 0 },
                  named: { nodes: [] },
                },
              ],
            },
          ],
        },
        assignees: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ login: "theo", name: null, avatarUrl: "https://avatars/julius" }],
        },
        labels: {
          pageInfo: { hasNextPage: true, endCursor: "labels-next" },
          nodes: [{ name: "bug", color: "d73a4a" }, null],
        },
        body: "Typing in the composer drops focus after a paste.",
        viewerCanUpdate: false,
        viewerCanClose: false,
        viewerCanReopen: true,
        reactionGroups: [],
        closedByPullRequestsReferences: {
          pageInfo: { hasNextPage: true, endCursor: "links-next" },
          nodes: [
            {
              number: 50,
              title: "fix(web): keep composer focus",
              url: "https://github.com/acme/web/pull/50",
              state: "MERGED",
              isDraft: false,
              repository: { nameWithOwner: "acme/web" },
            },
          ],
        },
        timelineItems: {
          nodes: [
            {
              __typename: "LabeledEvent",
              id: "LE_1",
              createdAt: "2026-07-01T01:00:00Z",
              actor: { __typename: "User", login: "theo", avatarUrl: "https://avatars/theo" },
              label: { name: "bug" },
            },
            {
              __typename: "CrossReferencedEvent",
              id: "CRE_1",
              createdAt: "2026-07-02T01:00:00Z",
              actor: { __typename: "User", login: "julius", avatarUrl: "https://avatars/julius" },
              source: {
                __typename: "PullRequest",
                number: 50,
                title: "fix(web): keep composer focus",
                url: "https://github.com/acme/web/pull/50",
                state: "MERGED",
                isDraft: false,
                repository: { nameWithOwner: "acme/web" },
              },
            },
            { __typename: "MentionedEvent", id: "ME_1", createdAt: "2026-07-02T02:00:00Z" },
            {
              __typename: "ClosedEvent",
              id: "CE_1",
              createdAt: "2026-07-03T00:00:00Z",
              actor: null,
            },
          ],
        },
      },
    },
  },
});

/** A repository GitHub has not given issue statuses yet. */
const NO_STATUSES = {
  data: {
    repository: { planningStatuses: null, issue: { viewerCanSetStatus: true, status: null } },
  },
};

const decodeVariables = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      query: Schema.String,
      variables: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

function transport(httpClient: HttpClient.HttpClient) {
  return GitHubRest.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        GitHubQuota.layer,
        SourceControlRateLimit.layer,
        Layer.mock(GitHubCredentials.GitHubCredentials)({
          saved: () => Effect.succeedNone,
          get: (host) =>
            Effect.succeed({
              host,
              token: Redacted.make("test-token"),
              source: "gh" as const,
              fingerprint: "test",
            }),
        }),
        Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: false,
          token: () => Effect.succeedNone,
          invalidate: () => Effect.void,
        }),
        Layer.succeed(HttpClient.HttpClient, httpClient),
      ),
    ),
  );
}

function tracker(onRequest: (variables: unknown) => void, templateRepository?: unknown) {
  return GitHubIssueTracker.make.pipe(
    Effect.provide(
      transport(
        HttpClient.make((request) => {
          if (request.body._tag !== "Uint8Array")
            return Effect.die("Expected a GraphQL JSON request.");
          const { query, variables } = decodeVariables(new TextDecoder().decode(request.body.body));
          const statusRead = query.includes("query IssueStatuses");
          if (!statusRead) onRequest(variables);
          const body = statusRead
            ? JSON.stringify(NO_STATUSES)
            : templateRepository !== undefined
              ? JSON.stringify({ data: { repository: templateRepository } })
              : "labelsCursor" in variables
                ? JSON.stringify({
                    data: {
                      repository: {
                        issue: {
                          labels: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: [{ name: "needs repro", color: "ffffff" }],
                          },
                          closedByPullRequestsReferences: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: [
                              {
                                number: 61,
                                title: "fix(web): restore focus after paste",
                                url: "https://github.com/acme/web/pull/61",
                                state: "OPEN",
                                isDraft: true,
                                repository: { nameWithOwner: "acme/web" },
                              },
                            ],
                          },
                        },
                      },
                    },
                  })
                : DETAIL_RESPONSE;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(body, {
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        }),
      ),
    ),
  );
}

const encodeTemplateList = Schema.encodeSync(IssueTemplateList);

const decodeBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

describe("GitHubIssueTracker", () => {
  it.effect("reads only the fields needed to link a GitHub issue and rejects missing issues", () =>
    Effect.gen(function* () {
      const requests: unknown[] = [];
      const target = { cwd: "/w", host: "github.com", scope: "acme/web", key: "42" };
      const url = "https://github.com/acme/web/issues/42";
      const found = yield* tracker((input) => requests.push(input), {
        issue: { number: 42, title: "Fixture issue", url },
      });
      expect(yield* found.getIssueLink(target)).toEqual({
        displayKey: "#42",
        title: "Fixture issue",
        url,
      });

      const missing = yield* tracker((input) => requests.push(input), { issue: null });
      expect(yield* Effect.flip(missing.getIssueLink(target))).toMatchObject({
        reason: "not-found",
      });
      expect(requests).toEqual([
        { owner: "acme", name: "web", number: 42 },
        { owner: "acme", name: "web", number: 42 },
      ]);
    }),
  );

  it.effect("writes an issue lifecycle without mutating pull requests or foreign comments", () =>
    Effect.gen(function* () {
      const writes: unknown[] = [];
      let issueState: { state: string; stateReason: string | null } = {
        state: "OPEN",
        stateReason: null,
      };
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const text = new TextDecoder().decode(request.body.body);
        let response: unknown = {};
        if (request.url === "https://api.github.com/graphql") {
          const { query, variables } = decodeVariables(text);
          expect(request.method).toBe("POST");
          const operation = query.match(/(?:query|mutation)\s+(\w+)/)?.[1];
          if (operation === "IssueStatuses") {
            response = NO_STATUSES;
          } else if (operation === "IssueNodeId" || operation === "IssueCommentScope") {
            expect(variables).toMatchObject({ owner: "acme", name: "web" });
            const missing = variables["number"] !== 42;
            response = {
              data: {
                repository: {
                  issue: missing ? null : { id: "I_42", ...issueState },
                },
                ...(operation === "IssueCommentScope"
                  ? { node: { __typename: "IssueComment", issue: { id: "I_other" } } }
                  : {}),
              },
              ...(missing
                ? {
                    errors: [
                      {
                        type: "NOT_FOUND",
                        path: ["repository", "issue"],
                        message: `Could not resolve to an Issue with the number of ${String(variables["number"])}.`,
                      },
                    ],
                  }
                : {}),
            };
          } else {
            expect(["AddReaction", "RemoveReaction"]).toContain(operation);
            expect(variables).toEqual({ subjectId: "I_42", content: "THUMBS_UP" });
            writes.push(operation);
            response = {
              data: {
                [operation === "AddReaction" ? "addReaction" : "removeReaction"]: {
                  reaction: { content: "THUMBS_UP" },
                },
              },
            };
          }
        } else {
          const body = decodeBody(text);
          writes.push([request.method, request.url, body]);
          if (typeof body["state"] === "string") {
            issueState = {
              state: body["state"].toUpperCase(),
              stateReason:
                typeof body["state_reason"] === "string"
                  ? body["state_reason"].toUpperCase()
                  : null,
            };
          }
          if (request.url.endsWith("/issues")) {
            response = { number: 42, html_url: "https://github.com/acme/web/issues/42" };
          } else if (request.method === "PATCH" && body["title"] === "Dropped") {
            // What GitHub answers a caller without triage access: success, metadata untouched.
            response = { labels: [{ name: "Bug" }], assignees: [] };
          } else if (request.method === "PATCH") {
            response = { labels: [], assignees: [] };
          }
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(response), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      const target = { cwd: "/w", host: "github.com", scope: "acme/web", key: "42" };
      expect(
        yield* api.create({
          ...target,
          title: "Fixture",
          body: "Body",
          labels: ["bug"],
          assignees: ["octocat"],
        }),
      ).toEqual({
        key: "42",
        displayKey: "#42",
        url: "https://github.com/acme/web/issues/42",
      });
      yield* api.comment({ ...target, body: "Comment" });
      yield* api.update({ ...target, title: "Updated", body: "Edited", labels: [], assignees: [] });
      expect(
        yield* Effect.flip(api.update({ ...target, title: "Dropped", labels: ["bug", "p1"] })),
      ).toMatchObject({ operation: "update", reason: "failed" });
      yield* api.update({ ...target, title: "Dropped", labels: ["bug"], assignees: [] });
      expect(yield* Effect.flip(api.setState({ ...target, state: "closed" }))).toMatchObject({
        operation: "setState",
        reason: "failed",
      });
      yield* api.setState({ ...target, state: "Not planned" });
      // GitHub ignores a new reason on a closed issue, so it is refused instead of sent.
      expect(
        yield* api.setState({ ...target, state: "Completed" }).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { operation: "setState", reason: "failed" } });
      yield* api.setState({ ...target, state: "Open" });
      yield* api.setState({ ...target, state: "Duplicate" });
      yield* api.setState({ ...target, state: "Open" });
      yield* api.setReaction({ ...target, content: "thumbs-up", reacted: true });
      yield* api.setReaction({ ...target, content: "thumbs-up", reacted: false });

      const pullRequest = { ...target, key: "50" };
      expect(
        yield* api.update({ ...pullRequest, title: "Do not edit" }).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { operation: "update", reason: "not-found" } });
      expect(
        yield* api.setState({ ...pullRequest, state: "Completed" }).pipe(Effect.result),
      ).toMatchObject({
        _tag: "Failure",
        failure: { operation: "setState", reason: "not-found" },
      });
      expect(
        yield* api.comment({ ...pullRequest, body: "Do not comment" }).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { operation: "comment", reason: "not-found" } });
      expect(
        yield* Effect.flip(
          api.setReaction({
            ...target,
            subjectId: "IC_other",
            content: "thumbs-up",
            reacted: true,
          }),
        ),
      ).toMatchObject({ operation: "setReaction", reason: "failed" });

      expect(writes).toEqual([
        [
          "POST",
          "https://api.github.com/repos/acme/web/issues",
          { title: "Fixture", body: "Body", labels: ["bug"], assignees: ["octocat"] },
        ],
        ["POST", "https://api.github.com/repos/acme/web/issues/42/comments", { body: "Comment" }],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { title: "Updated", body: "Edited", labels: [], assignees: [] },
        ],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { title: "Dropped", labels: ["bug", "p1"] },
        ],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { title: "Dropped", labels: ["bug"], assignees: [] },
        ],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { state: "closed", state_reason: "not_planned" },
        ],
        ["PATCH", "https://api.github.com/repos/acme/web/issues/42", { state: "open" }],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { state: "closed", state_reason: "duplicate" },
        ],
        ["PATCH", "https://api.github.com/repos/acme/web/issues/42", { state: "open" }],
        "AddReaction",
        "RemoveReaction",
      ]);
    }),
  );

  it.effect("moves an issue between the repository's issue statuses", () =>
    Effect.gen(function* () {
      const status = (id: string, name: string, key: string, stateReason: string | null) => ({
        id,
        name,
        category: { key, state: stateReason === null ? "OPEN" : "CLOSED", stateReason },
      });
      const planningStatuses = {
        nodes: [
          status("IS_1", "Backlog", "backlog", null),
          status("IS_2", "In review", "started", null),
          status("IS_3", "Done", "completed", "COMPLETED"),
          status("IS_4", "Duplicate", "duplicate", "DUPLICATE"),
        ],
      };
      const fixture = JSON.parse(DETAIL_RESPONSE);
      const page = { hasNextPage: false, endCursor: null };
      Object.assign(fixture.data.repository.issue, {
        state: "OPEN",
        stateReason: null,
        labels: { pageInfo: page, nodes: [] },
        closedByPullRequestsReferences: { pageInfo: page, nodes: [] },
      });
      const writes: unknown[] = [];
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const text = new TextDecoder().decode(request.body.body);
        let response: unknown = {};
        if (request.url === "https://api.github.com/graphql") {
          const { query, variables } = decodeVariables(text);
          const operation = query.match(/(?:query|mutation)\s+(\w+)/)?.[1];
          if (operation === "IssueDetailWithStatus") {
            fixture.data.repository.planningStatuses = planningStatuses;
            Object.assign(fixture.data.repository.issue, {
              viewerCanSetStatus: false,
              status: planningStatuses.nodes[1],
            });
            response = fixture;
          } else if (operation === "IssueStatuses") {
            response = {
              data: {
                repository: {
                  planningStatuses,
                  issue: { viewerCanSetStatus: false, status: planningStatuses.nodes[1] },
                },
              },
            };
          } else if (operation === "IssueNodeId") {
            response = {
              data: {
                repository: { issue: { id: "I_42", state: "OPEN", stateReason: null } },
              },
            };
          } else {
            writes.push([operation, variables]);
            response = { data: { setIssueStatus: { clientMutationId: null } } };
          }
        } else {
          writes.push([request.method, request.url, decodeBody(text)]);
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(response), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      const target = { cwd: "/w", host: "github.com", scope: "acme/web", key: "42" };

      const issue = yield* api.getIssue(target);
      expect(issue.state).toEqual({ category: "open", name: "In review" });
      expect(issue.states).toEqual([
        { category: "open", name: "Backlog" },
        { category: "open", name: "In review" },
        { category: "closed", name: "Done", closeReason: "completed" },
        { category: "closed", name: "Duplicate", closeReason: "duplicate" },
      ]);
      expect(issue.viewerPermissions.setState).toBe(false);

      yield* api.setState({ ...target, state: "Backlog" });
      // Closing as a duplicate through a status needs the original issue, so it closes over REST.
      yield* api.setState({ ...target, state: "Duplicate" });
      expect(yield* Effect.flip(api.setState({ ...target, state: "Open" }))).toMatchObject({
        operation: "setState",
        reason: "failed",
      });
      expect(writes).toEqual([
        ["SetIssueStatus", { issueId: "I_42", statusId: "IS_1" }],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { state: "closed", state_reason: "duplicate" },
        ],
      ]);
    }),
  );

  it.effect("reads and lists issues without statuses when GitHub refuses the status fields", () =>
    Effect.gen(function* () {
      const operations: string[] = [];
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const { query } = decodeVariables(new TextDecoder().decode(request.body.body));
        const operation = query.match(/query\s+(\w+)/)?.[1] ?? "";
        operations.push(operation);
        const page = { hasNextPage: false, endCursor: null };
        const detail = JSON.parse(DETAIL_RESPONSE);
        Object.assign(detail.data.repository.issue, {
          labels: { pageInfo: page, nodes: [] },
          closedByPullRequestsReferences: { pageInfo: page, nodes: [] },
        });
        const { repository } = detail.data;
        const body = operation.endsWith("WithStatus")
          ? {
              data: null,
              errors: [{ message: "Field 'status' doesn't exist on type 'Issue'" }],
            }
          : operation === "IssueDetail"
            ? detail
            : operation === "IssueSummary"
              ? {
                  data: {
                    _0_repository: repository,
                    _1_repository: { issue: null },
                    _2_repository: { issue: null },
                  },
                  errors: [
                    {
                      type: "NOT_FOUND",
                      path: ["_1_repository", "issue"],
                      message: "Could not resolve to an Issue",
                    },
                    {
                      type: "INTERNAL",
                      path: ["_2_repository", "issue"],
                      message: "Something went wrong",
                    },
                  ],
                }
              : { data: { search: { pageInfo: page, nodes: [] } } };
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      const listing = yield* api.listIssues({
        cwd: "/w",
        host: "github.com",
        scope: "acme/web",
        state: "open",
        involvement: "all",
        sort: "updated",
        limit: 10,
      });
      expect(listing.items).toEqual([]);
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "github.com",
        scope: "acme/web",
        key: "42",
      });
      expect(issue.key).toBe("42");
      // One request each way, and the issues GitHub refuses do not cost the others their answer.
      const summaries = yield* api.getIssueSummaries({
        cwd: "/w",
        host: "github.com",
        scope: "acme/web",
        keys: ["42", "43", "44"],
      });
      expect(summaries).toMatchObject([
        { key: "42", state: issue.state, updatedAt: issue.updatedAt },
      ]);
      expect(operations).toEqual([
        "IssueSearchWithStatus",
        "IssueSearch",
        "IssueDetailWithStatus",
        "IssueDetail",
        "IssueSummaryWithStatus",
        "IssueSummary",
      ]);
    }),
  );

  it.effect("shares linked issue reads between badges that ask one at a time", () =>
    Effect.gen(function* () {
      const reads: number[][] = [];
      let failing = false;
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const { query, variables } = decodeVariables(new TextDecoder().decode(request.body.body));
        const page = { hasNextPage: false, endCursor: null };
        const detail = JSON.parse(DETAIL_RESPONSE);
        const issue = (detail.data.repository.issue = {
          ...detail.data.repository.issue,
          labels: { pageInfo: page, nodes: [] },
          closedByPullRequestsReferences: { pageInfo: page, nodes: [] },
        });
        const slices = Object.entries(variables).filter(([name]) => /^_\d+_number$/.test(name));
        let data = detail.data;
        if (query.startsWith("query IssueSummary")) {
          reads.push(slices.map(([, number]) => Number(number)));
          data = Object.fromEntries(
            slices.map(([name, number]) => [
              name.replace("number", "repository"),
              { issue: { ...issue, number, state: "OPEN" } },
            ]),
          );
        }
        // Slow enough for the next badges to ask while a read is out.
        return Effect.as(
          Effect.sleep("1 second"),
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ data }), {
              status: failing ? 500 : 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      const target = { cwd: "/w", host: "github.com", scope: "acme/web" };
      const settle = Effect.repeat(TestClock.adjust("1 second"), { times: 4 });
      const scroll = Effect.fnUntraced(function* () {
        const badges = yield* Effect.forEach(["40", "41", "42", "43"], (key) =>
          api
            .getIssueSummaries({ ...target, keys: [key] })
            .pipe(Effect.forkChild, Effect.tap(TestClock.adjust("30 millis"))),
        );
        yield* settle;
        return (yield* Effect.forEach(badges, Fiber.join)).flat();
      });

      expect((yield* scroll()).map(({ key }) => key)).toEqual(["40", "41", "42", "43"]);
      // Nothing to read ahead yet, and no badge waits for another one's read.
      expect(reads).toEqual([[40], [41], [42], [43]]);
      yield* scroll();
      expect(reads).toHaveLength(4);
      yield* TestClock.adjust("30 seconds");
      yield* scroll();
      expect(reads.slice(4)).toEqual([[40], [41, 42, 43]]);

      // Opening an issue brings its badge up to date without another read.
      yield* TestClock.adjust("20 seconds");
      const opened = yield* Effect.forkChild(api.getIssue({ ...target, key: "42" }));
      yield* settle;
      expect((yield* Fiber.join(opened)).state.category).toBe("closed");
      const [badge] = yield* api.getIssueSummaries({ ...target, keys: ["42"] });
      expect(badge?.state.category).toBe("closed");
      expect(reads).toHaveLength(6);

      // A write to an issue does not leave its badge on the shared answer.
      const commented = yield* Effect.forkChild(
        Effect.ignore(api.comment({ ...target, key: "42", body: "Done." })),
      );
      yield* settle;
      yield* Fiber.join(commented);
      const after = yield* Effect.forkChild(api.getIssueSummaries({ ...target, keys: ["42"] }));
      yield* settle;
      yield* Fiber.join(after);
      expect(reads.slice(6)).toContainEqual([42]);

      // A failed refresh is reported, not covered by the expired answer, and tried again.
      const ask = Effect.fnUntraced(function* () {
        const badge = yield* Effect.forkChild(
          Effect.result(api.getIssueSummaries({ ...target, keys: ["41"] })),
        );
        yield* settle;
        return yield* Fiber.join(badge);
      });
      yield* TestClock.adjust("31 seconds");
      failing = true;
      expect(yield* ask()).toMatchObject({ _tag: "Failure" });
      failing = false;
      expect(yield* ask()).toMatchObject({ _tag: "Success", success: [{ key: "41" }] });
    }),
  );

  it.effect("asks search for the labels, assignee and order a listing names", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const api = yield* tracker((variables) => seen.push(variables));
      // The canned answer is not a search result; only the query sent matters here.
      yield* api
        .listIssues({
          cwd: "/w",
          host: "github.com",
          scope: "acme/web",
          state: "open",
          involvement: "all",
          labels: ['needs "repro"'],
          assignee: "theo",
          sort: "created",
          limit: 10,
        })
        .pipe(Effect.exit);
      expect(seen[0]).toMatchObject({
        q: 'is:issue repo:acme/web is:open label:"needs \\"repro\\"" assignee:"theo" sort:created-desc',
      });
    }),
  );

  it.effect("offers YAML issue forms when blank issues are disabled", () =>
    Effect.gen(function* () {
      const form = {
        __typename: "Blob",
        isTruncated: false,
        text: `name: Bug report
description: Report broken behavior.
title: "[Bug]: "
labels: [bug, needs-triage]
assignees: "octocat, theo"
body:
  - type: markdown
    attributes:
      value: Search existing issues first.
  - type: checkboxes
    attributes:
      label: Before submitting
      options:
        - label: I searched existing issues.
          required: true
  - type: dropdown
    attributes:
      label: Area
      description: Which part is affected?
      options: [Web, Server]
      default: 1
    validations:
      required: true
  - type: textarea
    attributes:
      label: Steps to reproduce
      placeholder: Start the app.
  - type: input
    attributes:
      label: Version
      value: main
  - type: upload
    attributes:
      label: Supporting files
      description: Redact secrets before uploading.
`,
      };
      const config = {
        __typename: "Blob",
        isTruncated: false,
        text: '"blank_issues_enabled": false # use a template',
      };
      const repository = {
        issueTemplates: [],
        templateDirectory: {
          __typename: "Tree",
          entries: [
            { name: "config.yml", object: config },
            { name: "bug_report.yml", object: form },
            {
              name: "empty_name.yml",
              object: { ...form, text: 'name: ""\ndescription: Empty name\nbody: []' },
            },
            {
              name: "blank_name.yml",
              object: { ...form, text: 'name: "   "\ndescription: Blank name\nbody: []' },
            },
            {
              name: "invalid.yml",
              object: { ...form, text: "name: Missing required metadata\nbody: []" },
            },
          ],
        },
      };
      const api = yield* tracker(() => {}, repository);
      const input = { cwd: "/w", host: "github.com", scope: "acme/web" };
      const result = yield* api.listTemplates!(input);
      expect(encodeTemplateList(result)).toEqual(result);
      expect(result.blankIssuesEnabled).toBe(false);
      expect(result.templates).toHaveLength(1);
      expect(result.templates[0]).toMatchObject({
        key: "bug_report.yml",
        name: "Bug report",
        about: "Report broken behavior.",
        title: "[Bug]: ",
        labels: ["bug", "needs-triage"],
        assignees: ["octocat", "theo"],
      });
      expect(result.templates[0]?.body).toBe(`Search existing issues first.

### Before submitting

- [ ] I searched existing issues. (required)

### Area

Which part is affected?

Required.

Choose one:

- Web
- Server (default)

### Steps to reproduce

Example:
> Start the app.

### Version

main

### Supporting files

Redact secrets before uploading.`);
      config.isTruncated = true;
      expect(yield* Effect.flip(api.listTemplates!(input))).toMatchObject({
        reason: "failed",
        detail: "GitHub returned incomplete issue template contents.",
      });
    }),
  );

  it.effect("accepts YAML scalars and null optional keys in issue forms and config", () =>
    Effect.gen(function* () {
      const blob = (text: string) => ({ __typename: "Blob", isTruncated: false, text });
      const config = blob("blank_issues_enabled:\n");
      const form = `name: Runtime bug
description: Report a runtime bug.
title:
labels: [bug, 2.5]
assignees:
body:
  - { type: dropdown, id: , attributes: { label: Node, description: , options: [20, 3.11, false], default: 0, multiple: }, validations: { required: } }
  - { type: checkboxes, attributes: { label: Flags, options: [{ label: 20, required: true }, { label: false, required: }] } }
  - { type: input, attributes: { label: Count, placeholder: 1.5, value: 0, render: } }
  - { type: textarea, attributes: , validations: }`;
      const nonFinite =
        "name: Bad\ndescription: Bad\nbody: [{ type: input, attributes: { value: .nan } }]";
      const nullOption =
        "name: Bad\ndescription: Bad\nbody: [{ type: dropdown, attributes: { options: [20, null] } }]";
      const api = yield* tracker(() => {}, {
        issueTemplates: [],
        templateDirectory: {
          __typename: "Tree",
          entries: [
            { name: "config.yml", object: config },
            { name: "scalars.yml", object: blob(form) },
            { name: "non_finite.yml", object: blob(nonFinite) },
            { name: "null_option.yml", object: blob(nullOption) },
          ],
        },
      });
      const input = { cwd: "/w", host: "github.com", scope: "acme/web" };
      const result = yield* api.listTemplates!(input);
      expect(result).toEqual({
        blankIssuesEnabled: true,
        templates: [
          {
            key: "scalars.yml",
            name: "Runtime bug",
            about: "Report a runtime bug.",
            title: "",
            labels: ["bug", "2.5"],
            assignees: [],
            body: "### Node\n\nChoose one:\n\n- 20 (default)\n- 3.11\n- false\n\n### Flags\n\n- [ ] 20 (required)\n- [ ] false\n\n### Count\n\nExample:\n> 1.5\n\n0\n\n### textarea",
          },
        ],
      });
      config.text = 'blank_issues_enabled: "yes"\n';
      expect(yield* Effect.flip(api.listTemplates!(input))).toMatchObject({ reason: "failed" });
    }),
  );

  it.effect("maps a detail read to the neutral issue shape", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const api = yield* tracker((variables) => {
        seen.push(variables);
      });
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "github.com",
        scope: "acme/web",
        key: "42",
      });
      expect(seen).toEqual([
        { owner: "acme", name: "web", number: 42 },
        {
          owner: "acme",
          name: "web",
          number: 42,
          labelsCursor: "labels-next",
          assigneesCursor: null,
          closingPullRequestsCursor: "links-next",
          withLabels: true,
          withAssignees: false,
          withClosingPullRequests: true,
        },
      ]);
      expect(issue).toMatchObject({
        key: "42",
        displayKey: "#42",
        title: "Composer loses focus",
        body: "Typing in the composer drops focus after a paste.",
        state: { category: "closed", name: "Duplicate", closeReason: "duplicate" },
        states: [
          { category: "open", name: "Open" },
          { category: "closed", name: "Completed", closeReason: "completed" },
          { category: "closed", name: "Not planned", closeReason: "not-planned" },
          { category: "closed", name: "Duplicate", closeReason: "duplicate" },
        ],
        author: {
          login: "octocat",
          name: "Octo Cat",
          avatarUrl: "https://avatars/octocat",
        },
        assignees: [{ login: "theo" }],
        labels: [
          { name: "bug", color: "d73a4a" },
          { name: "needs repro", color: "ffffff" },
        ],
        commentCount: 3,
        viewer: "julius",
        // Triage may label, assign, close and reopen; `viewerCanUpdate: false` withholds edits.
        viewerPermissions: {
          setState: true,
          edit: false,
          labels: true,
          assignees: true,
          comment: true,
        },
        commentsCursor: "Y3Vyc29y",
      });
      // The viewer is left out of `actors` and shown as "You"; an empty group is dropped.
      expect(issue.comments[0]?.reactions).toEqual([
        { content: "thumbs-up", count: 2, actors: ["theo"], viewerHasReacted: true },
      ]);
      // The closing reference wins over the cross-reference sighting of the same pull request.
      expect(issue.linkedPullRequests).toEqual([
        {
          repository: "acme/web",
          number: 50,
          title: "fix(web): keep composer focus",
          url: "https://github.com/acme/web/pull/50",
          state: "merged",
          isDraft: false,
          closesIssue: true,
        },
        // A closing reference past the first page, with no timeline sighting, still shows.
        {
          repository: "acme/web",
          number: 61,
          title: "fix(web): restore focus after paste",
          url: "https://github.com/acme/web/pull/61",
          state: "open",
          isDraft: true,
          closesIssue: true,
        },
      ]);
      // An event kind this page has no vocabulary for is dropped rather than guessed at.
      expect(issue.events.map((event) => [event.kind, event.detail])).toEqual([
        ["labeled", "bug"],
        ["referenced", "acme/web#50"],
        ["closed", null],
      ]);
      // A cross-reference keeps what a surface needs to open its source, not only a label.
      expect(issue.events.find((event) => event.kind === "referenced")).toMatchObject({
        reference: {
          repository: "acme/web",
          number: 50,
          kind: "pull-request",
          url: "https://github.com/acme/web/pull/50",
        },
      });
    }),
  );
});
