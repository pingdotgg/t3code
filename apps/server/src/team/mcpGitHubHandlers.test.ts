import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, TeamMemberId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as GitHubRest from "@t3tools/source-control-github/server/GitHubRest";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as TeamService from "./TeamService.ts";
import * as TeamGitHubBroker from "./TeamGitHubBroker.ts";
import * as Handlers from "./mcpGitHubHandlers.ts";
import { TeamGitHubToolkit } from "./mcpGitHubTools.ts";

const invocation = (memberId?: TeamMemberId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("test"),
  requestNamespace: "test",
  capabilities: new Set(["pull-requests"]),
  issuedAt: 1,
  client: undefined,
  thread: {
    threadId: ThreadId.make("test"),
    providerSessionId: "test",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(memberId === undefined ? {} : { actingMemberId: memberId }),
  },
});

describe("team GitHub MCP tools", () => {
  it.effect("reads the personal viewer without applying a team credential", () =>
    Effect.gen(function* () {
      const toolkit = yield* TeamGitHubToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(
            Layer.provide(
              Layer.mock(GitHubRest.GitHubRest)({
                rest: () =>
                  Effect.gen(function* () {
                    expect(yield* GitHubRequestPolicy.PinnedGitHubCredential).toBeNull();
                    return {
                      status: 200,
                      headers: {},
                      truncated: false,
                      invalidUtf8: false,
                      body: JSON.stringify({ login: "personal", name: null, email: null }),
                    };
                  }),
              }),
            ),
          ),
        ),
      );
      const status = yield* toolkit
        .handle("github_status", {})
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
        );
      expect(status.at(-1)?.result).toMatchObject({
        connected: true,
        login: "personal",
        authorKind: "personal",
      });
      const refused = yield* toolkit.handle("github_status", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...invocation(),
          capabilities: new Set<McpInvocationContext.McpCapability>(),
        }),
      );
      expect(refused.at(-1)?.result).toMatchObject({ _tag: "McpCapabilityUnavailableError" });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "pins member searches, returns compact issue/PR results and fails closed without credentials",
    () =>
      Effect.gen(function* () {
        const hits: Array<{ path: string; token: string }> = [];
        let connected = true;
        const deps = Layer.mergeAll(
          Layer.mock(TeamService.TeamService)({
            isTeamConfigured: () => Effect.succeed(true),
            assertActorIsActiveMember: () => Effect.void,
          }),
          Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
            resolveMcpContext: () => Effect.succeed(null),
            resolveMcpCredential: (input) =>
              Effect.succeed(
                connected
                  ? {
                      token: `token-${input.authorMemberId}`,
                      authMethod: "pat",
                      githubLogin: String(input.authorMemberId),
                      githubName: null,
                      githubEmail: null,
                      apiBaseUrl: "https://ghe.example:8443/api/v3",
                    }
                  : null,
              ),
          }),
          Layer.mock(GitHubRest.GitHubRest)({
            rest: (input) =>
              Effect.gen(function* () {
                const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
                expect(pinned?.host).toBe("ghe.example:8443");
                hits.push({ path: input.path, token: Redacted.value(pinned!.token) });
                return {
                  status: 200,
                  headers: {},
                  truncated: false,
                  invalidUtf8: false,
                  body: JSON.stringify({
                    total_count: 1,
                    items: [
                      {
                        number: 7,
                        title: "Fix it",
                        state: "open",
                        html_url: "https://ghe.example/acme/app/pull/7",
                        repository_url: "https://ghe.example:8443/api/v3/repos/acme/app",
                        user: { login: "author" },
                        labels: [{ name: "bug" }],
                        updated_at: "2026-01-01",
                        pull_request: {},
                      },
                    ],
                  }),
                };
              }),
          }),
        );
        const toolkit = yield* TeamGitHubToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(deps)),
          ),
        );
        for (const name of ["alice", "bob"]) {
          const context = invocation(TeamMemberId.make(name));
          const status = yield* toolkit
            .handle("github_status", {})
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(McpInvocationContext.McpInvocationContext, context),
            );
          expect(status.at(-1)?.result).toMatchObject({
            connected: true,
            login: name,
            authMethod: "pat",
            host: "ghe.example:8443",
          });
          const search = yield* toolkit
            .handle("github_search", {
              query: "org:acme build",
              kind: "pr",
              state: "open",
              limit: 3,
              page: 2,
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(McpInvocationContext.McpInvocationContext, context),
            );
          expect(search.at(-1)?.result).toMatchObject({
            totalCount: 1,
            results: [
              { kind: "pr", number: 7, repository: "acme/app", author: "author", labels: ["bug"] },
            ],
          });
        }
        expect(hits.map((hit) => hit.token)).toEqual(["token-alice", "token-bob"]);
        expect(new URL(`https://ghe.example/${hits[0]!.path}`).searchParams.get("q")).toBe(
          "org:acme build is:pr is:open",
        );
        connected = false;
        const context = invocation(TeamMemberId.make("bob"));
        const status = yield* toolkit
          .handle("github_status", {})
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, context),
          );
        expect(status.at(-1)?.result).toMatchObject({
          connected: false,
          hint: expect.stringContaining("Connect GitHub"),
        });
        yield* toolkit
          .handle("github_search", { query: "hello" })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, context),
          );
        expect(hits).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
