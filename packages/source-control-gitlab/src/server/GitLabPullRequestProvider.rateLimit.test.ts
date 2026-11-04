import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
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
              git: {
                remotes: () =>
                  Effect.succeed(
                    Effect.succeed({
                      remotes: [],
                      freshness: {
                        source: "live-local",
                        observedAt: DateTime.makeUnsafe(0),
                        expiresAt: Option.none(),
                      },
                    }),
                  ),
              },
              process: {
                run: (input) =>
                  input.args[0] === "config"
                    ? Effect.succeed(TestSourceControlHost.processOutput(""))
                    : input.args[1] === "graphql"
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

it.effect("tells a refused search from a host-wide limit during one", () =>
  Effect.gen(function* () {
    const search = (stderr: string) =>
      Effect.gen(function* () {
        const provider = yield* GitLabPullRequestProvider.make;
        return yield* Effect.flip(
          provider.listChangeRequests({
            cwd: "/repo",
            repository: "acme/web",
            host: "gitlab.example.test",
            state: "open",
            involvement: "all",
            viewer: "someone",
            limit: 20,
            query: "timetable",
          }),
        );
      }).pipe(
        Effect.provide(
          GitLabPullRequestCli.layer.pipe(
            Layer.provide(GitLabCli.layer),
            Layer.provide(
              TestSourceControlHost.layer({
                process: {
                  run: (input) =>
                    Effect.failSync(
                      () =>
                        new VcsProcessExitError({
                          operation: input.operation,
                          command: input.command,
                          cwd: input.cwd,
                          exitCode: 1,
                          detail: "API rate limit exceeded.",
                          // The server's own rules recognise HTTP 429 when glab's do not.
                          failureKind: input.classifyFailure?.(stderr) ?? "rate-limited",
                        }),
                    ),
                },
              }),
            ),
            Layer.provide(FileSystem.layerNoop({})),
          ),
        ),
      );

    expect(
      yield* search(
        "glab: This endpoint has been requested with the search argument too many times. Try again later.",
      ),
    ).toMatchObject({ reason: "rate-limited", rateLimitResource: "endpoint" });
    const hostWide = yield* search("glab: Too Many Requests (HTTP 429)");
    expect(hostWide.reason).toBe("rate-limited");
    expect(hostWide.rateLimitResource).toBeUndefined();
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);
