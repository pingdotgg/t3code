import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";

const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
  enabled: false,
  token: () => Effect.succeedNone,
  invalidate: () => Effect.void,
});

const providerOver = (
  credentials: Layer.Layer<GitHubCredentials.GitHubCredentials>,
  http: Layer.Layer<HttpClient.HttpClient>,
) =>
  GitHubPullRequestProvider.make.pipe(
    Effect.provide(
      GitHubPullRequestApi.layer.pipe(
        Layer.provideMerge(GitHubAppAccess.layer),
        // GraphQL reads go over `http` too, through the same credential and quota as REST.
        Layer.provide(
          GitHubRest.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedOut)),
            Layer.provideMerge(GitHubQuota.layer),
            Layer.provideMerge(SourceControlRateLimit.layer),
          ),
        ),
        Layer.provide(TestSourceControlHost.layer()),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

const tokenCredentials = Layer.succeed(
  GitHubCredentials.GitHubCredentials,
  GitHubCredentials.GitHubCredentials.of({
    get: (host) =>
      Effect.succeed({
        host,
        token: Redacted.make("token"),
        source: "gh" as const,
        fingerprint: `${host}:token`,
      }),
    saved: () => Effect.succeedNone,
    fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
    invalidate: () => Effect.void,
  }),
);

it.effect("submits a pinned approval over REST while the GraphQL quota is spent", () =>
  Effect.gen(function* () {
    const head = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
    const requests: Array<string> = [];
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          requests.push(`${request.method} ${path}`);
          const answer = (body: unknown, headers: Record<string, string> = {}) =>
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(body), {
                headers: { "content-type": "application/json", ...headers },
              }),
            );
          if (path === "/graphql") {
            return answer(
              {
                data: null,
                errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
              },
              {
                "x-ratelimit-resource": "graphql",
                "x-ratelimit-limit": "5000",
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": "3600",
              },
            );
          }
          const core = { "x-ratelimit-resource": "core", "x-ratelimit-remaining": "4000" };
          if (path === "/user") return answer({ id: 7, login: "reviewer" }, core);
          if (request.method === "POST") return answer({ id: 1 }, core);
          return answer(
            {
              user: { login: "author" },
              head: { sha: head, repo: { permissions: { push: false } } },
              base: { repo: { permissions: { admin: false, push: false, pull: true } } },
            },
            core,
          );
        }),
      ),
    );
    const provider = yield* providerOver(tokenCredentials, http);
    const reference = { cwd: "/a", repository: "acme/web", host: "github.com", number: 1 };
    // What PullRequestService.submitReview reads before it writes.
    for (let attempt = 0; attempt < 2; attempt++) {
      const permissions = yield* provider.getViewerPermissions({
        ...reference,
        includeUpdateBranch: false,
      });
      assert.include(permissions.verdicts, "approve");
      assert.strictEqual(yield* provider.getChangeRequestHead!(reference), head);
      yield* provider.submitReview({
        ...reference,
        verdict: "approve",
        body: "",
        comments: [],
        expectedHeadSha: head,
      });
    }
    // The first refusal spends the quota; after it no GraphQL request goes out at all.
    assert.strictEqual(requests.filter((request) => request.endsWith("/graphql")).length, 1);
    assert.strictEqual(
      requests.filter((request) => request === "POST /repos/acme/web/pulls/1/reviews").length,
      2,
    );
  }),
);

it.effect("keeps branch deletion on the credential that passed source repository permissions", () =>
  Effect.gen(function* () {
    let activeToken = "account-a";
    const requests: Array<{ operation: string; authorization: string | undefined }> = [];
    const credentials = Layer.succeed(
      GitHubCredentials.GitHubCredentials,
      GitHubCredentials.GitHubCredentials.of({
        get: (host) =>
          Effect.sync(() => ({
            host,
            token: Redacted.make(activeToken),
            source: "gh" as const,
            fingerprint: `${host}:${activeToken}`,
          })),
        saved: () => Effect.succeedNone,
        fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
        invalidate: () => Effect.void,
      }),
    );
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const operation = request.url.endsWith("/user")
            ? "user"
            : request.body._tag === "Uint8Array"
              ? new TextDecoder().decode(request.body.body)
              : "";
          requests.push({ operation, authorization: request.headers["authorization"] });
          let body;
          if (operation === "user") {
            body = { id: activeToken === "account-a" ? 101 : 202, login: activeToken };
          } else if (operation.includes("query PullRequestBranchToDelete")) {
            body = {
              data: {
                repository: {
                  pullRequest: {
                    state: "MERGED",
                    headRefName: "feature",
                    baseRefName: "main",
                    headRefOid: "abc123",
                    headRepository: { id: "FORK_REPO" },
                  },
                },
              },
            };
          } else if (operation.includes("query PullRequestSourceBranch")) {
            body = {
              data: {
                node: {
                  __typename: "Repository",
                  defaultBranchRef: { name: "main" },
                  ref: { target: { __typename: "Commit", oid: "abc123" } },
                },
              },
            };
          } else if (operation.includes("updateRefs(")) {
            body = { data: { updateRefs: { clientMutationId: null } } };
          } else {
            // The credential rotates the moment the permission read is answered.
            activeToken = "account-b";
            body = {
              data: {
                repository: {
                  mergeCommitAllowed: true,
                  squashMergeAllowed: true,
                  rebaseMergeAllowed: true,
                  autoMergeAllowed: true,
                  viewerPermission: "READ",
                  pullRequest: {
                    viewerCanUpdate: false,
                    viewerDidAuthor: false,
                    headRepository: { viewerPermission: "WRITE" },
                  },
                },
              },
            };
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    );
    const provider = yield* providerOver(credentials, http);
    const reference = { cwd: "/a", repository: "acme/web", host: "github.com", number: 1 };
    assert.isDefined(provider.withVerifiedCredential);
    yield* provider.withVerifiedCredential!({ cwd: "/a", host: "github.com" }, () =>
      Effect.gen(function* () {
        const permissions = yield* provider.getViewerPermissions({
          ...reference,
          includeUpdateBranch: false,
        });
        assert.include(permissions.actions, "delete-branch");
        yield* provider.runAction({ ...reference, action: "delete-branch" });
      }),
    );

    assert.strictEqual(activeToken, "account-b");
    assert.strictEqual(
      requests.filter(({ operation }) => operation.includes("updateRefs(")).length,
      1,
    );
    assert.deepStrictEqual(
      requests.map(({ authorization }) => authorization),
      [
        "Bearer account-a",
        "Bearer account-a",
        "Bearer account-a",
        "Bearer account-a",
        "Bearer account-a",
      ],
    );
  }),
);
