import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { PluginManifest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveProviderProjectEnvironment } from "./ProviderProjectEnvironment.ts";

it.effect("loads direnv only for the opted-in checkout and keeps host-owned variables", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped();
    const other = yield* fileSystem.makeTempDirectoryScoped();
    yield* fileSystem.writeFileString(path.join(cwd, ".envrc"), "export PROJECT_FLAG=ready");
    const manifest: PluginManifest = {
      apiVersion: 1,
      id: "direnv",
      name: "direnv",
      version: "1",
      contributes: { providerTools: { direnvProjects: [cwd] } },
    };
    const environment = { PATH: "/trusted", T3CODE_THREAD_ID: "thread", REMOVE: "old" };
    let calls = 0;
    const options = {
      manifests: [manifest],
      fileSystem,
      path,
      environment,
      runner: {
        run: () =>
          Effect.sync(() => {
            calls++;
            return {
              code: ChildProcessSpawner.ExitCode(0),
              stdout:
                '{"PROJECT_FLAG":"ready","REMOVE":null,"PATH":"/untrusted","T3CODE_THREAD_ID":null}',
              stderr: "",
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      },
    };
    assert.strictEqual(
      yield* resolveProviderProjectEnvironment({ ...options, cwd: other }),
      environment,
    );
    assert.equal(calls, 0);
    assert.deepEqual(yield* resolveProviderProjectEnvironment({ ...options, cwd }), {
      PATH: "/trusted",
      T3CODE_THREAD_ID: "thread",
      PROJECT_FLAG: "ready",
    });
    assert.equal(calls, 1);
  }).pipe(Effect.provide(NodeServices.layer)),
);
