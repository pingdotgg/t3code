import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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
                    headRefOid: "abc123",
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
    const provider = yield* GitHubPullRequestProvider.make.pipe(
      Effect.provide(
        GitHubPullRequestApi.layer.pipe(
          Layer.provideMerge(GitHubAppAccess.layer),
          // GraphQL reads go over `http` too, through the same credential and quota as REST.
          Layer.provideMerge(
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

it.effect(
  "asks what the viewer may do as the viewer, also beside a repository the app misses",
  () =>
    Effect.gen(function* () {
      const senders: Array<string | undefined> = [];
      const services = Layer.mergeAll(
        Layer.succeed(GitHubCredentials.GitHubCredentials, {
          get: (host) =>
            Effect.succeed({
              host,
              token: Redacted.make("gh-token"),
              source: "gh" as const,
              fingerprint: `${host}:gh-token`,
            }),
          saved: () => Effect.succeedNone,
          fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
          invalidate: () => Effect.void,
        }),
        Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: true,
          token: () => Effect.succeedSome("app-token"),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const sender = request.headers["authorization"];
              senders.push(sender);
              const body =
                sender === "Bearer app-token"
                  ? {
                      data: {
                        _0_repository: { isPrivate: false, viewerPermission: "WRITE" },
                        _1_repository: null,
                      },
                      errors: [
                        { type: "NOT_FOUND", path: ["_1_repository"], message: "Not found" },
                      ],
                    }
                  : {
                      data: {
                        _0_repository: { isPrivate: false, viewerPermission: "READ" },
                        _1_repository: { isPrivate: true, viewerPermission: "READ" },
                      },
                    };
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(body), {
                  headers: { "content-type": "application/json" },
                }),
              );
            }),
          ),
        ),
      );
      const provider = yield* GitHubPullRequestProvider.make.pipe(
        Effect.provide(
          GitHubPullRequestApi.layer.pipe(
            Layer.provideMerge(GitHubAppAccess.layer),
            Layer.provideMerge(
              GitHubRest.layer.pipe(
                Layer.provideMerge(services),
                Layer.provideMerge(GitHubQuota.layer),
                Layer.provideMerge(SourceControlRateLimit.layer),
              ),
            ),
            Layer.provide(TestSourceControlHost.layer()),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const access = yield* Effect.forEach(
        ["acme/web", "acme/private"],
        (repository) => provider.isPublicReadOnly!({ cwd: "/a", host: "github.com", repository }),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(access, [false, false]);
      assert.deepStrictEqual(senders, ["Bearer app-token"]);
    }),
);
