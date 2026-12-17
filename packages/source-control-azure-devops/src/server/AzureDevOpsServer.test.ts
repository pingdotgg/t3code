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
