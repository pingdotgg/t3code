import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { VcsProcessSpawnError } from "@t3tools/contracts";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import { HttpClient, HttpClientResponse } from "effect/http";

import { definition } from "../shared/definition.ts";
import { makeMedia } from "./driver.ts";
import * as GitLabCli from "./GitLabCli.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const UPLOAD = "/uploads/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/shot.png";

const layer = (glab: "signed-in" | "signed-out", anonymous: Array<string>) =>
  Layer.mergeAll(
    GitLabCli.layer.pipe(
      Layer.provideMerge(
        TestSourceControlHost.layer({
          process: {
            run: (input) =>
              glab === "signed-in"
                ? Effect.sync(() => {
                    input.onStdoutChunk?.(PNG);
                    return {
                      exitCode: ChildProcessSpawner.ExitCode(0),
                      stdout: "",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    };
                  })
                : Effect.fail(
                    new VcsProcessSpawnError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      argumentCount: input.args.length,
                      cause: new Error("glab is not installed"),
                    }),
                  ),
          },
          git: {
            remotes: () =>
              Effect.succeed(
                Effect.succeed({
                  remotes: [
                    {
                      name: "origin",
                      url: "git@gitlab.com:Group/Sub/Project.git",
                      pushUrl: Option.none(),
                      isPrimary: true,
                    },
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
      ),
    ),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          anonymous.push(request.url);
          return HttpClientResponse.fromWeb(
            request,
            new Response(PNG, { headers: { "content-type": "image/png" } }),
          );
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer));

describe("GitLab uploads", () => {
  // regression: a linked MR's route key is lower-case while the upload keeps GitLab's spelling.
  it.effect("accepts the merge request's own uploads whatever the spelling", () => {
    const anonymous: Array<string> = [];
    return Effect.gen(function* () {
      const media = yield* makeMedia;
      const link = definition.parseChangeRequestUrl(
        new URL("https://gitlab.com/Group/Sub/Project/-/merge_requests/5"),
      )!;
      const url = new URL(UPLOAD.slice(1), `${link.repositoryUrl}/`).href;
      const request = { cwd: "/repo", url, repository: link.repository };
      assert.isTrue(yield* media.acceptsMedia(request));
      assert.isTrue(yield* media.acceptsMedia({ ...request, repository: "group/sub/project" }));
      assert.isFalse(yield* media.acceptsMedia({ ...request, repository: "other/project" }));
      assert.isFalse(
        yield* media.acceptsMedia({
          ...request,
          url: `https://gitlab.example.com/Group/Sub/Project${UPLOAD}`,
        }),
      );
      const response = yield* Effect.scoped(media.fetchMedia({ ...request, headers: {} }));
      assert.strictEqual(response?.headers["content-type"], "image/png");
      assert.deepStrictEqual(anonymous, []);
    }).pipe(Effect.provide(layer("signed-in", anonymous)));
  });

  // regression: with no glab login, a public project's upload showed as unavailable.
  it.effect("loads the upload without credentials when glab cannot", () => {
    const anonymous: Array<string> = [];
    return Effect.gen(function* () {
      const media = yield* makeMedia;
      const url = `https://gitlab.com/Group/Sub/Project${UPLOAD}`;
      const response = yield* Effect.scoped(
        media.fetchMedia({ cwd: "/repo", url, repository: "group/sub/project", headers: {} }),
      );
      assert.strictEqual(response?.status, 200);
      assert.deepStrictEqual(anonymous, [url]);
    }).pipe(Effect.provide(layer("signed-out", anonymous)));
  });
});
