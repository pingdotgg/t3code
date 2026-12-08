import { assert, it, describe } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import { ProjectRuntimeId } from "@t3tools/contracts";

import {
  GitRuntimeRouterSlot,
  type GitRuntimeRouter,
} from "../projectRuntimes/git/RuntimeGitRouter.ts";

import * as VcsProcess from "./VcsProcess.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const normalizeGitArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args[0] === "-C" && args.length >= 2 ? args.slice(2) : args;

const DETECT_COMMAND = "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir";

describe("VcsDriverRegistry", () => {
  const makeDiskBackedLayer = (rootDir: string, calls: string[]) =>
    Layer.effect(VcsDriverRegistry.VcsDriverRegistry, VcsDriverRegistry.make).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(
        Layer.mock(VcsProjectConfig.VcsProjectConfig)({
          resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
        }),
      ),
      Layer.provide(
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const command = normalizeGitArgs(input.args).join(" ");
              calls.push(command);
              let repoDir: string | null = input.cwd;
              while (repoDir !== null && !(yield* fs.exists(path.join(repoDir, ".git")))) {
                repoDir = repoDir === rootDir ? null : path.dirname(repoDir);
              }
              if (repoDir === null) {
                return {
                  ...processOutput(""),
                  exitCode: ChildProcessSpawner.ExitCode(128),
                  stderr: "fatal: not a git repository",
                };
              }
              if (command === DETECT_COMMAND) {
                return processOutput(
                  `true\n${repoDir}\n${path.relative(input.cwd, path.join(repoDir, ".git"))}\n`,
                );
              }
              return processOutput("");
            }).pipe(
              Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              Effect.orDie,
            ),
        }),
      ),
    );

  it.effect("detects a repository created after a negative lookup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        assert.equal(yield* registry.detect({ cwd: repoDir }), null);

        yield* fs.makeDirectory(path.join(repoDir, ".git"));

        assert.equal(
          (yield* registry.detect({ cwd: repoDir, requestedKind: "git" }))?.repository.rootPath,
          repoDir,
        );
        assert.equal((yield* registry.resolve({ cwd: repoDir })).repository.rootPath, repoDir);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 2);
      }).pipe(Effect.provide(makeDiskBackedLayer(repoDir, calls)));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "reads git it cannot run as no repository on the host, but as a failure in a runtime",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
        const layer = Layer.effect(
          VcsDriverRegistry.VcsDriverRegistry,
          VcsDriverRegistry.make,
        ).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.provide(
            Layer.mock(VcsProjectConfig.VcsProjectConfig)({
              resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
            }),
          ),
          Layer.provide(
            Layer.mock(VcsProcess.VcsProcess)({
              run: () =>
                Effect.succeed({
                  ...processOutput(""),
                  exitCode: ChildProcessSpawner.ExitCode(1),
                  stderr: "the runtime cannot see this folder\n",
                }),
            }),
          ),
        );
        // The project runs in a runtime either way; only where its read-only git goes differs.
        const routerFor = (readsInRuntime: boolean): GitRuntimeRouter => ({
          active: () => true,
          plan: () => Effect.die("not used"),
          runtimeFailed: () => Effect.die("not used"),
          restart: () => Effect.die("not used"),
          stop: () => Effect.void,
          routedProject: () =>
            Effect.succeed({
              projectRoot: folder,
              runtimeId: ProjectRuntimeId.make("dev"),
              runtimeName: "Dev",
              gitCommonDir: `${folder}/.git`,
            }),
          routesReadsToRuntime: () => Effect.succeed(readsInRuntime),
          tempDirectory: () => Effect.undefined,
        });

        yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          assert.equal(yield* registry.detect({ cwd: folder }), null);
          assert.equal(
            yield* registry
              .detect({ cwd: folder })
              .pipe(Effect.provideService(GitRuntimeRouterSlot, { current: routerFor(false) })),
            null,
          );
          const failure = yield* registry
            .detect({ cwd: folder })
            .pipe(
              Effect.flip,
              Effect.provideService(GitRuntimeRouterSlot, { current: routerFor(true) }),
            );
          assert.equal(failure._tag, "VcsProcessExitError");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
