import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";

import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import * as AzureDevOpsServer from "./AzureDevOpsServer.ts";

const SSH_REMOTE = "ssh://ssh-ado.example.com:22/tfs/Collection/Project/_git/Repo";

const pullRequestJson = {
  pullRequestId: 42,
  title: "Add Azure provider",
  sourceRefName: "refs/heads/feature/source-control",
  targetRefName: "refs/heads/main",
  lastMergeSourceCommit: { commitId: "a".repeat(40) },
  completionOptions: { deleteSourceBranch: true },
  status: "active",
  creationDate: "2026-01-02T00:00:00.000Z",
  closedDate: null,
};

function makeLayer(input: {
  readonly remoteUrl: string;
  readonly response?: (request: HttpClientRequest.HttpClientRequest) => Response;
}) {
  const execute = vi.fn((request: HttpClientRequest.HttpClientRequest) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        (input.response ?? (() => Response.json(pullRequestJson)))(request),
      ),
    ),
  );
  const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>((run) =>
    Effect.succeed(
      TestSourceControlHost.processOutput(
        run.command === "git" ? `${input.remoteUrl}\n` : JSON.stringify(pullRequestJson),
      ),
    ),
  );
  const support = Layer.mergeAll(
    TestSourceControlHost.layer({
      process: { run },
      git: {
        remotes: () =>
          Effect.succeed(
            Effect.succeed({
              remotes: [
                { name: "origin", url: input.remoteUrl, pushUrl: Option.none(), isPrimary: true },
              ],
              freshness: {
                source: "live-local" as const,
                observedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
                expiresAt: Option.none(),
              },
            }),
          ),
      },
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => execute(request)),
    ),
    NodeServices.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
  );
  return {
    execute,
    azRuns: () => run.mock.calls.filter(([call]) => call.command !== "git").length,
    layer: Layer.mergeAll(AzureDevOpsServer.layer.pipe(Layer.provide(support)), support),
  };
}

const configure = Effect.gen(function* () {
  const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
  yield* settings.update({
    sourceControlHosts: {
      "azure-devops": {
        url: "https://ado.example.com/tfs",
        apiUrl: "https://pat-ado.example.com/tfs",
        accessToken: "server-token",
        apiVersion: "6.0",
      },
    },
  });
});

it.effect("leaves every checkout to az until a server is configured", () => {
  const { execute, azRuns, layer } = makeLayer({ remoteUrl: SSH_REMOTE });

  return Effect.gen(function* () {
    const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
    const server = yield* AzureDevOpsServer.AzureDevOpsServer;

    yield* azure.getPullRequest({ cwd: "/repo", reference: "42" });

    assert.strictEqual(azRuns(), 1);
    assert.strictEqual(execute.mock.calls.length, 0);
    assert.isNull(yield* server.probeAuth);
  }).pipe(Effect.provide(layer));
});

it.effect("reads a configured server's pull request from its API host with the token", () => {
  const { execute, azRuns, layer } = makeLayer({ remoteUrl: SSH_REMOTE });

  return Effect.gen(function* () {
    yield* configure;
    const azure = yield* AzureDevOpsCli.AzureDevOpsCli;

    const pullRequest = yield* azure.getPullRequest({ cwd: "/repo", reference: "#42" });

    const request = execute.mock.calls[0]?.[0];
    assert.strictEqual(
      request?.url,
      "https://pat-ado.example.com/tfs/collection/project/_apis/git/repositories/repo/pullrequests/42",
    );
    assert.deepStrictEqual(request?.urlParams.params, [["api-version", "6.0"]]);
    assert.strictEqual(request?.headers.authorization, `Basic ${btoa(":server-token")}`);
    // The API host answers; the page a reader opens is on the web host.
    assert.strictEqual(
      pullRequest.url,
      "https://ado.example.com/tfs/collection/project/_git/repo/pullrequest/42",
    );
    assert.strictEqual(azRuns(), 0);
  }).pipe(Effect.provide(layer));
});

it.effect("never sends the token to a host other than the configured server", () => {
  const { execute, azRuns, layer } = makeLayer({
    remoteUrl: "https://other.example.com/tfs/Collection/Project/_git/Repo",
  });

  return Effect.gen(function* () {
    yield* configure;
    const azure = yield* AzureDevOpsCli.AzureDevOpsCli;

    yield* azure.getPullRequest({ cwd: "/repo", reference: "42" });

    assert.strictEqual(execute.mock.calls.length, 0);
    assert.strictEqual(azRuns(), 1);
  }).pipe(Effect.provide(layer));
});

it.effect("completes a pull request at the commit it read, keeping its completion options", () => {
  const { execute, layer } = makeLayer({ remoteUrl: SSH_REMOTE });

  return Effect.gen(function* () {
    yield* configure;
    const pullRequests = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

    yield* pullRequests.runPullRequestAction({
      cwd: "/repo",
      number: 42,
      action: "merge",
      mergeMethod: "squash",
    });

    const [read, patch] = execute.mock.calls.map(([request]) => request);
    assert.strictEqual(read?.method, "GET");
    assert.strictEqual(patch?.method, "PATCH");
    assert.strictEqual(patch?.url, read?.url);
    const body = patch?.body;
    assert.deepStrictEqual(
      body?._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
      {
        status: "completed",
        lastMergeSourceCommit: pullRequestJson.lastMergeSourceCommit,
        completionOptions: { deleteSourceBranch: true, mergeStrategy: "squash" },
      },
    );
  }).pipe(Effect.provide(layer));
});

it.effect("reports a refused token as signed out, on the server's own host", () => {
  const { layer } = makeLayer({
    remoteUrl: SSH_REMOTE,
    response: () => new Response("", { status: 401 }),
  });

  return Effect.gen(function* () {
    yield* configure;
    const server = yield* AzureDevOpsServer.AzureDevOpsServer;

    const auth = yield* server.probeAuth;

    assert.strictEqual(auth?.status, "unauthenticated");
    assert.deepStrictEqual(auth?.host, Option.some("ado.example.com"));
  }).pipe(Effect.provide(layer));
});

it.effect("preserves an API base path, literal HTTPS ssh- host, and port authority", () => {
  const sameAuthority = makeLayer({
    remoteUrl: "https://ssh-ado.example.com/tfs/Collection/Project/_git/Repo",
  });
  const differentPort = makeLayer({
    remoteUrl: "https://ssh-ado.example.com:8443/tfs/Collection/Project/_git/Repo",
  });

  const configureSplitPath = Effect.gen(function* () {
    const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
    yield* settings.update({
      sourceControlHosts: {
        "azure-devops": {
          url: "https://ssh-ado.example.com/tfs",
          apiUrl: "https://pat.example.com/proxy/tfs",
          accessToken: "server-token",
          apiVersion: "6.0",
        },
      },
    });
  });

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* configureSplitPath;
      const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* azure.getPullRequest({ cwd: "/repo", reference: "42" });
      assert.strictEqual(
        sameAuthority.execute.mock.calls[0]?.[0]?.url,
        "https://pat.example.com/proxy/tfs/collection/project/_apis/git/repositories/repo/pullrequests/42",
      );
      assert.strictEqual(sameAuthority.azRuns(), 0);
    }).pipe(Effect.provide(sameAuthority.layer));

    yield* Effect.gen(function* () {
      yield* configureSplitPath;
      const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* azure.getPullRequest({ cwd: "/repo", reference: "42" });
      assert.strictEqual(differentPort.execute.mock.calls.length, 0);
      assert.strictEqual(differentPort.azRuns(), 1);
    }).pipe(Effect.provide(differentPort.layer));
  });
});

it.effect(
  "rejects non-HTTPS API URLs and unresolved PAT references without sending requests",
  () => {
    const { execute, azRuns, layer } = makeLayer({ remoteUrl: SSH_REMOTE });

    return Effect.gen(function* () {
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const server = yield* AzureDevOpsServer.AzureDevOpsServer;
      const azure = yield* AzureDevOpsCli.AzureDevOpsCli;

      yield* settings.update({
        sourceControlHosts: {
          "azure-devops": {
            url: "https://ado.example.com/tfs",
            apiUrl: "http://pat-ado.example.com/tfs",
            accessToken: "server-token",
            apiVersion: "6.0",
          },
        },
      });
      const insecureAuth = yield* server.probeAuth;
      assert.strictEqual(insecureAuth?.status, "unknown");
      const insecureErr = yield* azure
        .getPullRequest({ cwd: "/repo", reference: "42" })
        .pipe(Effect.flip);
      assert.strictEqual(insecureErr._tag, "AzureDevOpsCommandFailedError");
      assert.strictEqual(execute.mock.calls.length, 0);
      assert.strictEqual(azRuns(), 0);

      yield* settings.update({
        sourceControlHosts: {
          "azure-devops": {
            url: "https://ado.example.com/tfs",
            apiUrl: "https://pat-ado.example.com/tfs",
            accessToken: { provider: "missing-provider", reference: "ado-pat" },
            apiVersion: "6.0",
          },
        },
      });
      const unresolvedAuth = yield* server.probeAuth;
      assert.strictEqual(unresolvedAuth?.status, "unauthenticated");
      const unresolvedErr = yield* azure
        .getPullRequest({ cwd: "/repo", reference: "42" })
        .pipe(Effect.flip);
      assert.strictEqual(unresolvedErr._tag, "AzureDevOpsCliAuthenticationError");
      assert.strictEqual(execute.mock.calls.length, 0);
      assert.strictEqual(azRuns(), 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "enforces response size limits, keeps HTTP 401 on broken error body, and fails typed on unreadable bodyFile",
  () => {
    const oversized = makeLayer({
      remoteUrl: SSH_REMOTE,
      response: () =>
        new Response("{}", {
          status: 200,
          headers: { "content-length": String(10 * 1024 * 1024) },
        }),
    });
    const broken401 = makeLayer({
      remoteUrl: SSH_REMOTE,
      response: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("reset"));
            },
          }),
          { status: 401 },
        ),
    });
    const missingBodyFile = makeLayer({ remoteUrl: SSH_REMOTE });

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        yield* configure;
        const pullRequests = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;
        const error = yield* pullRequests
          .readItemContent({
            cwd: "/repo",
            location: { project: "Project", repository: "Repo" },
            path: "large.txt",
            commit: "a".repeat(40),
          })
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "AzureDevOpsCommandFailedError");
      }).pipe(Effect.provide(oversized.layer));

      yield* Effect.gen(function* () {
        yield* configure;
        const server = yield* AzureDevOpsServer.AzureDevOpsServer;
        const auth = yield* server.probeAuth;
        assert.strictEqual(auth?.status, "unauthenticated");
      }).pipe(Effect.provide(broken401.layer));

      yield* Effect.gen(function* () {
        yield* configure;
        const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
        const error = yield* azure
          .createPullRequest({
            cwd: "/repo",
            baseBranch: "main",
            headSelector: "feature/test",
            title: "Test",
            bodyFile: "/definitely/does/not/exist.md",
          })
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "AzureDevOpsCommandFailedError");
        assert.strictEqual(missingBodyFile.execute.mock.calls.length, 0);
      }).pipe(Effect.provide(missingBodyFile.layer));
    });
  },
);

it.effect(
  "resolves author identity for PR listing and validates all reviewers before writing",
  () => {
    const { execute, layer } = makeLayer({
      remoteUrl: SSH_REMOTE,
      response: (request) => {
        if (request.url.includes("/_apis/identities")) {
          const identityIds = request.urlParams.params.find(([k]) => k === "identityIds")?.[1];
          if (identityIds === "123456781234123412341234567890ab") {
            return Response.json({ value: [{ id: "12345678-1234-1234-1234-1234567890ab" }] });
          }
          const filterValue = request.urlParams.params.find(([k]) => k === "filterValue")?.[1];
          if (filterValue === "bob@example.com") {
            return Response.json({ value: [{ id: "bob-id" }] });
          }
          return Response.json({ value: [] });
        }
        if (request.url.includes("/pullrequests")) {
          return Response.json({
            value: [
              {
                ...pullRequestJson,
                url: "https://pat-ado.example.com/tfs/Collection/Project/_apis/git/repositories/Repo/pullRequests/42",
                repository: {
                  name: "Repo",
                  webUrl: "https://pat-ado.example.com/tfs/Collection/Project/_git/Repo",
                  project: { name: "Project" },
                },
              },
            ],
          });
        }
        return Response.json({});
      },
    });

    return Effect.gen(function* () {
      yield* configure;
      const pullRequests = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      const listed = yield* pullRequests.listPullRequests({
        cwd: "/repo",
        repository: "Repo",
        state: "open",
        involvement: "all",
        viewer: "alice@example.com",
        author: "bob@example.com",
        limit: 20,
      });
      assert.strictEqual(listed.items.length, 1);
      const listRequest = execute.mock.calls.find(([r]) => r.url.includes("/pullrequests"))?.[0];
      assert.deepStrictEqual(
        listRequest?.urlParams.params.find(([k]) => k === "searchCriteria.creatorId"),
        ["searchCriteria.creatorId", "bob-id"],
      );

      execute.mockClear();
      const reviewerUuid = "12345678-1234-1234-1234-1234567890ab";
      const reviewerErr = yield* pullRequests
        .setPullRequestReviewers({
          cwd: "/repo",
          number: 42,
          reviewers: ["bob@example.com", reviewerUuid, "unknown@example.com"],
          requested: true,
        })
        .pipe(Effect.flip);
      assert.strictEqual(reviewerErr._tag, "AzureDevOpsReviewerNameError");
      assert.strictEqual(
        execute.mock.calls.filter(([r]) => r.method === "PUT" || r.method === "DELETE").length,
        0,
      );
      const uuidLookup = execute.mock.calls.find(
        ([r]) =>
          r.url.includes("/_apis/identities") &&
          r.urlParams.params.some(
            ([k, v]) => k === "identityIds" && v === reviewerUuid.replace(/-/g, ""),
          ),
      );
      assert.isDefined(uuidLookup);
    }).pipe(Effect.provide(layer));
  },
);
