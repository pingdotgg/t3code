import { assert, describe, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

import * as OriginCli from "./OriginCli.ts";
import * as OriginSourceControlProvider from "./OriginSourceControlProvider.ts";

type HostService = SourceControlHost.SourceControlHost["Service"];

const unusedService = <T extends object>(name: string): T =>
  new Proxy({} as T, {
    get: (_, property) => () => Effect.die(`unexpected ${name}.${String(property)} call`),
  });

const makeProvider = (api: OriginCli.OriginCli["Service"]["api"]) =>
  OriginSourceControlProvider.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeFileSystem.layer,
        Layer.succeed(SourceControlHost.SourceControlHost, {
          settings: unusedService<HostService["settings"]>("host.settings"),
          process: unusedService<HostService["process"]>("host.process"),
          git: unusedService<HostService["git"]>("host.git"),
        }),
        Layer.mock(OriginCli.OriginCli)({ api }),
      ),
    ),
  );

describe("OriginSourceControlProvider.getRepositoryCloneUrls", () => {
  it.effect("normalizes owner/name and Cursor Origin URLs before querying the API", () =>
    Effect.gen(function* () {
      const requestedPaths: Array<string> = [];
      const provider = yield* makeProvider((input, schema) => {
        requestedPaths.push(input.path);
        return Schema.decodeEffect(schema)({ name: "mic-mute-tray" }).pipe(Effect.orDie);
      });

      const validInputs = [
        "bedair81/mic-mute-tray",
        "  bedair81/mic-mute-tray.git  ",
        "https://origin.cursor.com/bedair81/mic-mute-tray.git",
        "https://origin.cursor.com/bedair81/mic-mute-tray/",
        "git@origin.cursor.com:bedair81/mic-mute-tray.git",
        "ssh://git@origin.cursor.com/bedair81/mic-mute-tray.git",
        "https://cursor.com/codebase/bedair81/mic-mute-tray",
        "https://www.cursor.com/codebase/bedair81/mic-mute-tray/",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/tree/main",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/blob/main/README.md",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/tree",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/pulls",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/pulls/",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/pull/42",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/pull/42/files",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/commits",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/commits/main",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/commit/abc1234",
      ];

      for (const repository of validInputs) {
        const result = yield* provider.getRepositoryCloneUrls({ cwd: "/repo", repository });
        assert.deepStrictEqual(
          result,
          {
            nameWithOwner: "bedair81/mic-mute-tray",
            url: "https://origin.cursor.com/bedair81/mic-mute-tray.git",
            sshUrl: "https://origin.cursor.com/bedair81/mic-mute-tray.git",
          },
          repository,
        );
      }

      assert.deepStrictEqual(
        requestedPaths,
        validInputs.map(() => "/v1/origin/repos/bedair81/mic-mute-tray"),
      );
    }),
  );

  it.effect("rejects unsupported Cursor Origin paths without querying the API", () =>
    Effect.gen(function* () {
      const requestedPaths: Array<string> = [];
      const provider = yield* makeProvider((input, schema) => {
        requestedPaths.push(input.path);
        return Schema.decodeEffect(schema)({ name: "mic-mute-tray" }).pipe(Effect.orDie);
      });

      const invalidInputs = [
        "https://cursor.com/codebase/bedair81/mic-mute-tray/issues",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/settings",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/pullish",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/commitish",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/trees/main",
        "https://cursor.com/codebase/bedair81/mic-mute-tray//pull/42",
        "https://cursor.com/codebase/bedair81",
        "https://github.com/bedair81/mic-mute-tray/pull/42",
      ];

      for (const repository of invalidInputs) {
        const error = yield* Effect.flip(
          provider.getRepositoryCloneUrls({ cwd: "/repo", repository }),
        );
        assert.strictEqual(
          error.detail,
          "Specify an Origin repository as owner/name or a Cursor Origin URL.",
          repository,
        );
      }

      assert.deepStrictEqual(requestedPaths, []);
    }),
  );
});
