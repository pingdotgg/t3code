import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { VcsProcessExitError } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import * as GitLabPullRequestProvider from "./GitLabPullRequestProvider.ts";

it.effect("reports activity as rate limited when only the reactions endpoint is", () =>
  Effect.gen(function* () {
    const provider = yield* GitLabPullRequestProvider.make.pipe(
      Effect.provide(
        GitLabPullRequestCli.layer.pipe(
          Layer.provide(GitLabCli.layer),
          Layer.provide(
            TestSourceControlHost.layer({
              process: {
                run: (input) =>
                  input.args[1] === "graphql"
                    ? Effect.fail(
                        new VcsProcessExitError({
                          operation: input.operation,
                          command: input.command,
                          cwd: input.cwd,
                          exitCode: 1,
                          detail: "API rate limit exceeded.",
                          failureKind: "rate-limited",
                        }),
                      )
                    : Effect.succeed(TestSourceControlHost.processOutput("[]")),
              },
            }),
          ),
          Layer.provide(FileSystem.layerNoop({})),
        ),
      ),
    );
    const reference = {
      cwd: "/repo",
      repository: "acme/web",
      host: "gitlab.example.test",
      number: 1,
    };

    expect(yield* Effect.result(provider.getChangeRequestActivity(reference))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PullRequestProviderError",
        reason: "rate-limited",
        cause: { _tag: "GitLabCliRateLimitError" },
      },
    });
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect("keeps a refused search from counting against the host's other requests", () =>
  Effect.gen(function* () {
    const provider = yield* GitLabPullRequestProvider.make.pipe(
      Effect.provide(
        GitLabPullRequestCli.layer.pipe(
          Layer.provide(GitLabCli.layer),
          Layer.provide(
            TestSourceControlHost.layer({
              process: {
                run: (input) =>
                  Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      exitCode: 1,
                      detail: "API rate limit exceeded.",
                      failureKind: "rate-limited",
                    }),
                  ),
              },
            }),
          ),
          Layer.provide(FileSystem.layerNoop({})),
        ),
      ),
    );
    const list = (query?: string) =>
      Effect.flip(
        provider.listChangeRequests({
          cwd: "/repo",
          repository: "acme/web",
          host: "gitlab.example.test",
          state: "open",
          involvement: "all",
          viewer: "someone",
          limit: 20,
          query,
        }),
      );

    expect(yield* list("timetable")).toMatchObject({
      reason: "rate-limited",
      rateLimitResource: "search",
    });
    expect((yield* list()).rateLimitResource).toBeUndefined();
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);
