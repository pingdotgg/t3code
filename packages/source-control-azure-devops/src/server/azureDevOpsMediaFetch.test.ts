// oxlint-disable effecttsgo/node-builtin-import -- Stands in for az writing the attachment.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsMediaFetch from "./azureDevOpsMediaFetch.ts";

const url =
  "https://dev.azure.com/org/My%20Project/_apis/git/repositories/repo/pullRequests/42/attachments/demo.mp4";

it.effect("serves byte ranges of one attachment from a single az download", () => {
  const execute = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(
    (input) => {
      const output = input.args[input.args.indexOf("--out-file") + 1]!;
      expect(output).toBe("attachment");
      NodeFS.writeFileSync(`${input.cwd}/${output}`, "0123456789");
      return Effect.succeed({
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    },
  );
  const support = Layer.mergeAll(
    TestSourceControlHost.layer({ process: { run: execute } }),
    NodeServices.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
  );
  return Effect.gen(function* () {
    const fetchMedia = yield* AzureDevOpsMediaFetch.make;
    const read = (headers: Record<string, string>) =>
      Effect.gen(function* () {
        const response = (yield* fetchMedia({ url, headers }))!;
        return {
          status: response.status,
          range: response.headers["content-range"],
          type: response.headers["content-type"],
          body: yield* response.text,
        };
      });
    expect(yield* read({ range: "bytes=2-4" })).toEqual({
      status: 206,
      range: "bytes 2-4/10",
      type: "video/mp4",
      body: "234",
    });
    expect(yield* read({ range: "bytes=-3" })).toMatchObject({ status: 206, body: "789" });
    expect(yield* read({ range: "bytes=0-", "if-range": '"stale"' })).toMatchObject({
      status: 200,
      body: "0123456789",
    });
    expect((yield* fetchMedia({ url, headers: { range: "bytes=10-" } }))?.status).toBe(416);
    const started = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const fileSystem = yield* FileSystem.FileSystem;
    using _stream = vi.spyOn(fileSystem, "stream").mockReturnValue(
      Stream.fromEffect(Deferred.succeed(started, undefined)).pipe(
        Stream.flatMap(() => Stream.never),
        Stream.ensuring(Deferred.succeed(closed, undefined)),
      ),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* fetchMedia({ url, headers: {} });
        yield* Deferred.await(started);
      }),
    );
    expect(yield* Deferred.isDone(closed)).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0].args).toEqual(
      expect.arrayContaining([
        "--organization",
        "https://dev.azure.com/org",
        "project=My Project",
        "fileName=demo.mp4",
      ]),
    );
    expect(
      yield* fetchMedia({ url: url.replace("demo.mp4", "notes.txt"), headers: {} }),
    ).toBeNull();
    _stream.mockRestore();
    yield* Effect.scoped(
      Effect.gen(function* () {
        for (let index = 0; index < 31; index++) {
          const response = (yield* fetchMedia({
            url: url.replace("demo.mp4", `held-${index}.mp4`),
            headers: {},
          }))!;
          yield* response.text;
        }
        yield* Effect.scoped(
          Effect.gen(function* () {
            const response = (yield* fetchMedia({
              url: url.replace("demo.mp4", "overflow.mp4"),
              headers: {},
            }))!;
            yield* response.text;
          }),
        );
        const paths = execute.mock.calls.map(([input]) => `${input.cwd}/attachment`);
        expect(NodeFS.existsSync(paths.at(-1)!)).toBe(false);
        expect(paths.filter((path) => NodeFS.existsSync(path))).toHaveLength(32);
      }),
    );
    const response = (yield* fetchMedia({
      url: url.replace("demo.mp4", "reclaim.mp4"),
      headers: {},
    }))!;
    yield* response.text;
    const paths = execute.mock.calls.map(([input]) => `${input.cwd}/attachment`);
    expect(paths.filter((path) => NodeFS.existsSync(path))).toHaveLength(32);
    expect(NodeFS.existsSync(paths.at(-1)!)).toBe(true);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(AzureDevOpsCli.layer.pipe(Layer.provide(support)), support)),
  );
});
