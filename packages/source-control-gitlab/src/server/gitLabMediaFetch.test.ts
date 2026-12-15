import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, afterEach, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabMediaFetch from "./gitLabMediaFetch.ts";

const mockedRun = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();
const layer = it.layer(
  GitLabCli.layer.pipe(
    Layer.provide(TestSourceControlHost.layer({ process: { run: mockedRun } })),
    Layer.provideMerge(NodeServices.layer),
  ),
);

function processOutput(
  options: Partial<SourceControlHost.SourceControlProcessOutput> = {},
): SourceControlHost.SourceControlProcessOutput {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    ...options,
  };
}

afterEach(() => {
  mockedRun.mockReset();
});

const object = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const rawUrl =
  "https://git.example.com/group/sub/project/-/raw/0123456789abcdef0123456789abcdef01234567/art/a%20b.png";

layer("GitLabMediaFetch", (it) => {
  it.effect(
    "serves a Git LFS file's object through glab, not the pointer a raw read returns",
    () => {
      mockedRun.mockImplementation((input) =>
        Effect.sync(() => {
          if (input.command === "glab") {
            input.onStdoutChunk?.(object.subarray(0, 3));
            input.onStdoutChunk?.(object.subarray(3));
          }
          return processOutput();
        }),
      );
      return Effect.gen(function* () {
        const fetchMedia = yield* GitLabMediaFetch.make;
        const response = yield* fetchMedia({
          url: rawUrl,
          headers: {},
          cwd: "/repo",
        });
        expect(response?.status).toBe(200);
        expect(new Uint8Array(yield* response!.arrayBuffer)).toEqual(object);
        expect(
          mockedRun.mock.calls
            .map(([input]) => input)
            .filter((input) => input.command === "glab")
            .map(({ cwd, args }) => ({ cwd, args })),
        ).toEqual([
          {
            cwd: "/repo",
            args: [
              "api",
              "--hostname",
              "git.example.com",
              "projects/group%2Fsub%2Fproject/repository/files/art%2Fa%20b.png/raw?ref=0123456789abcdef0123456789abcdef01234567&lfs=true",
            ],
          },
        ]);
      });
    },
  );

  it.effect("returns nothing when glab output was truncated past the media cap", () => {
    mockedRun.mockImplementation((input) =>
      Effect.sync(() => {
        if (input.command === "glab") input.onStdoutChunk?.(object);
        return processOutput({ stdoutTruncated: input.command === "glab" });
      }),
    );
    return Effect.gen(function* () {
      const fetchMedia = yield* GitLabMediaFetch.make;
      const response = yield* fetchMedia({
        url: rawUrl,
        headers: {},
        cwd: "/repo",
      });
      expect(response).toBeNull();
    });
  });
});
