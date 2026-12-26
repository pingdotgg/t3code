import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorktreeDependencies from "./WorktreeDependencies.ts";

const threadId = ThreadId.make("thread:worktree-deps");
const projectId = ProjectId.make("project:worktree-deps");

interface ThreadOverrides {
  readonly worktreePath?: string | null;
  readonly runtimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  readonly interactionMode?: OrchestrationV2ThreadProjection["thread"]["interactionMode"];
  readonly linkOrigin?: OrchestrationV2ThreadProjection["thread"]["linkOrigin"];
}

const makeProjection = (worktreePath: string | null, overrides: ThreadOverrides = {}) =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Dependency thread",
      runtimeMode: overrides.runtimeMode ?? "full-access",
      interactionMode: overrides.interactionMode ?? "default",
      branch: "feature/deps",
      worktreePath,
      archivedAt: null,
      deletedAt: null,
      ...(overrides.linkOrigin === undefined ? {} : { linkOrigin: overrides.linkOrigin }),
    },
    runs: [],
  }) as unknown as OrchestrationV2ThreadProjection;

interface RunnerCall {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
}

const output = (
  overrides: Partial<ProcessRunner.ProcessRunOutput> = {},
): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...overrides,
});

interface MutableThreadState {
  worktreePath: string | null;
  overrides?: ThreadOverrides;
}

const withHarness = <A, E>(
  options: {
    readonly worktreePath: string | null;
    readonly overrides?: ThreadOverrides;
    readonly state?: MutableThreadState;
    readonly onThreadRead?: (readCount: number) => Effect.Effect<void>;
    readonly failRemove?: (target: string) => boolean;
    readonly run?: (
      input: ProcessRunner.ProcessRunInput,
    ) => Effect.Effect<ProcessRunner.ProcessRunOutput>;
    readonly gitStatus?: string;
    readonly gitStatusExitCode?: number;
    readonly gitStatusTruncated?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  },
  use: (context: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly calls: Array<RunnerCall>;
    readonly service: WorktreeDependencies.WorktreeDependencies["Service"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const calls: Array<RunnerCall> = [];
      const run = (input: ProcessRunner.ProcessRunInput) =>
        Effect.suspend(() => {
          calls.push({
            command: input.command,
            args: input.args,
            cwd: input.cwd,
          });
          return options.run === undefined ? Effect.succeed(output()) : options.run(input);
        });
      const statusOutput = {
        exitCode: ChildProcessSpawner.ExitCode(options.gitStatusExitCode ?? 0),
        stdout: options.gitStatus ?? "",
        stderr:
          options.gitStatusExitCode === undefined || options.gitStatusExitCode === 0
            ? ""
            : "fatal: not a git repository",
        stdoutTruncated: options.gitStatusTruncated ?? false,
        stderrTruncated: false,
      };
      const gitLayer = Layer.succeed(
        GitVcsDriver.GitVcsDriver,
        GitVcsDriver.GitVcsDriver.of({
          execute: () => Effect.succeed(statusOutput),
        } as unknown as GitVcsDriver.GitVcsDriver["Service"]),
      );
      const envLayer = Layer.succeed(HostProcess.Environment, options.env ?? process.env);
      const serviceFs =
        options.failRemove === undefined
          ? fs
          : FileSystem.FileSystem.of({
              ...fs,
              remove: (target, removeOptions) =>
                options.failRemove?.(target)
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "remove",
                        pathOrDescriptor: target,
                      }),
                    )
                  : fs.remove(target, removeOptions),
            });
      let threadReads = 0;
      const fileSystemLayer = Layer.succeed(FileSystem.FileSystem, serviceFs);
      const baseLayer = Layer.mergeAll(
        envLayer,
        Layer.succeed(ProcessRunner.ProcessRunner, ProcessRunner.ProcessRunner.of({ run })),
        gitLayer,
        Layer.succeed(
          ThreadManagementService.ThreadManagementService,
          ThreadManagementService.ThreadManagementService.of({
            getThreadRecords: () =>
              Effect.gen(function* () {
                const current = options.state ?? options;
                const projection = makeProjection(current.worktreePath, current.overrides ?? {});
                threadReads += 1;
                if (options.onThreadRead !== undefined) {
                  yield* options.onThreadRead(threadReads);
                }
                return projection;
              }),
          } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
        ),
        ServerSettings.layerTest(),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-deps-state-" }),
      ).pipe(Layer.provide(fileSystemLayer));
      const serviceLayer = Layer.effect(
        WorktreeDependencies.WorktreeDependencies,
        WorktreeDependencies.make,
      ).pipe(Layer.provide(baseLayer), Layer.provide(fileSystemLayer));
      return yield* Effect.gen(function* () {
        const service = yield* WorktreeDependencies.WorktreeDependencies;
        return yield* use({ fs, path, calls, service });
      }).pipe(Effect.provide(serviceLayer));
    }),
  );

const writeJson = (fs: FileSystem.FileSystem, path: Path.Path, file: string, value: unknown) =>
  fs.writeFileString(file, `${JSON.stringify(value, null, 2)}\n`);

const installFixture = (fs: FileSystem.FileSystem, path: Path.Path) =>
  Effect.gen(function* () {
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-deps-fixture-" }),
    );
    const worktree = path.join(root, "worktree");
    yield* fs.makeDirectory(path.join(worktree, "packages", "app"), { recursive: true });
    yield* writeJson(fs, path, path.join(worktree, "package.json"), {
      name: "root",
      private: true,
      packageManager: "pnpm@12.26.0",
      dependencies: { foo: "1.0.0" },
    });
    yield* fs.writeFileString(path.join(worktree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    yield* fs.writeFileString(
      path.join(worktree, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );
    yield* writeJson(fs, path, path.join(worktree, "packages", "app", "package.json"), {
      name: "app",
      dependencies: { bar: "1.0.0" },
    });
    yield* fs.makeDirectory(path.join(worktree, "node_modules", "foo"), { recursive: true });
    yield* fs.makeDirectory(path.join(worktree, "packages", "app", "node_modules", "bar"), {
      recursive: true,
    });
    return { root, worktree };
  });

it.live("installs with frozen lock and reuses matching inputs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* installFixture(fs, path);
    yield* withHarness(
      {
        worktreePath: fixture.worktree,
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
        ),
        run: () => Effect.succeed(output({ stdout: "installed" })),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const first = yield* service.installForThread(threadId);
          assert.equal(first.status, "installed");
          assert.equal(first.manager, "pnpm");
          assert.equal(first.frozenLock, true);
          assert.equal(first.cacheRoute, "direct");
          assert.equal(calls.length, 1);
          assert.deepEqual(calls[0]?.args, ["install", "--frozen-lockfile"]);
          assert.equal(calls[0]?.cwd, fixture.worktree);

          const second = yield* service.installForThread(threadId);
          assert.equal(second.status, "reused");
          assert.equal(calls.length, 1);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("uses installed pkg-route for cache routing when available", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* installFixture(fs, path);
    const localAppData = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pkg-route-" });
    const pkgRoute = path.join(localAppData, "pkg-route", "pkg-route.exe");
    yield* fs.makeDirectory(path.dirname(pkgRoute), { recursive: true });
    yield* fs.writeFileString(pkgRoute, "stub");
    yield* withHarness(
      {
        worktreePath: fixture.worktree,
        env: { ...process.env, LOCALAPPDATA: localAppData },
        run: () => Effect.succeed(output({ stdout: "installed" })),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const result = yield* service.installForThread(threadId);
          assert.equal(result.status, "installed");
          assert.equal(result.cacheRoute, "pkg-route");
          assert.equal(calls[0]?.command, pkgRoute);
          assert.deepEqual(calls[0]?.args, ["run", "pnpm", "install", "--frozen-lockfile"]);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("preserves manager precedence and frozen lock flags without invalidating reuse", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-manager-precedence-" }),
    );
    const cases = [
      {
        name: "package-manager-over-lock",
        files: {
          "package.json": { packageManager: "bun@1.4.0", dependencies: { a: "1" } },
          "pnpm-lock.yaml": "x\n",
        },
        expected: { manager: "bun", args: ["install"], frozen: false },
      },
      {
        name: "bun-lock-before-pnpm",
        files: {
          "package.json": { dependencies: { a: "1" } },
          "bun.lock": "x\n",
          "pnpm-lock.yaml": "x\n",
        },
        expected: { manager: "bun", args: ["install", "--frozen-lockfile"], frozen: true },
      },
      {
        name: "pnpm-lock",
        files: { "package.json": { dependencies: { a: "1" } }, "pnpm-lock.yaml": "x\n" },
        expected: { manager: "pnpm", args: ["install", "--frozen-lockfile"], frozen: true },
      },
      {
        name: "yarn-lock",
        files: { "package.json": { dependencies: { a: "1" } }, "yarn.lock": "x\n" },
        expected: { manager: "yarn", args: ["install", "--frozen-lockfile"], frozen: true },
      },
      {
        name: "yarn-berry",
        files: {
          "package.json": { packageManager: "yarn@4.0.0", dependencies: { a: "1" } },
          "yarn.lock": "x\n",
        },
        expected: { manager: "yarn", args: ["install", "--immutable"], frozen: true },
      },
      {
        name: "npm-lock",
        files: { "package.json": { dependencies: { a: "1" } }, "package-lock.json": "{}\n" },
        expected: { manager: "npm", args: ["ci"], frozen: true },
      },
      {
        name: "fresh-bun",
        files: { "package.json": { dependencies: { a: "1" } } },
        expected: { manager: "bun", args: ["install"], frozen: false },
      },
    ] as const;
    for (const testCase of cases) {
      const worktree = path.join(root, testCase.name);
      yield* fs.makeDirectory(path.join(worktree, "node_modules", "a"), { recursive: true });
      for (const [relative, content] of Object.entries(testCase.files)) {
        const file = path.join(worktree, relative);
        if (typeof content === "string") yield* fs.writeFileString(file, content);
        else yield* writeJson(fs, path, file, content);
      }
      yield* withHarness(
        {
          worktreePath: worktree,
          env: Object.fromEntries(
            Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
          ),
          run: () => Effect.succeed(output()),
        },
        ({ service, calls }) =>
          Effect.gen(function* () {
            const result = yield* service.installForThread(threadId);
            assert.equal(result.status, "installed", testCase.name);
            assert.equal(result.manager, testCase.expected.manager, testCase.name);
            assert.equal(result.frozenLock, testCase.expected.frozen, testCase.name);
            assert.deepEqual(calls[0]?.args, testCase.expected.args, testCase.name);
          }),
      );
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live(
  "invalidates on manifest, lockfile, patches, manager and retries missing modules or failures",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* installFixture(fs, path);
      let failNext = false;
      yield* withHarness(
        {
          worktreePath: fixture.worktree,
          env: Object.fromEntries(
            Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
          ),
          run: () =>
            failNext
              ? Effect.succeed(output({ code: ChildProcessSpawner.ExitCode(1), stderr: "boom" }))
              : Effect.succeed(output()),
        },
        ({ service, calls }) =>
          Effect.gen(function* () {
            assert.equal((yield* service.installForThread(threadId)).status, "installed");
            assert.equal(calls.length, 1);
            assert.equal((yield* service.installForThread(threadId)).status, "reused");

            yield* fs.writeFileString(
              path.join(fixture.worktree, "packages", "app", "package.json"),
              `${JSON.stringify({ name: "app", dependencies: { bar: "2.0.0" } })}\n`,
            );
            const changedManifest = yield* service.installForThread(threadId);
            assert.equal(changedManifest.status, "installed");
            assert.include(changedManifest.detail ?? "", "workspace inputs changed");
            assert.equal(calls.length, 2);

            yield* fs.writeFileString(path.join(fixture.worktree, "pnpm-lock.yaml"), "v2\n");
            assert.equal((yield* service.installForThread(threadId)).status, "installed");
            assert.equal(calls.length, 3);

            yield* fs.makeDirectory(path.join(fixture.worktree, "patches"));
            yield* fs.writeFileString(
              path.join(fixture.worktree, "patches", "foo.patch"),
              "diff\n",
            );
            assert.equal((yield* service.installForThread(threadId)).status, "installed");
            assert.equal(calls.length, 4);

            yield* fs.remove(path.join(fixture.worktree, "node_modules", "foo"), {
              recursive: true,
              force: true,
            });
            const missingModule = yield* service.installForThread(threadId);
            assert.equal(missingModule.status, "installed");
            assert.include(missingModule.detail ?? "", "missing modules: foo");
            assert.notInclude(missingModule.detail ?? "", "workspace inputs changed");
            assert.equal(calls.length, 5);
            yield* fs.makeDirectory(path.join(fixture.worktree, "node_modules", "foo"), {
              recursive: true,
            });
            yield* fs.writeFileString(path.join(fixture.worktree, "pnpm-lock.yaml"), "v3\n");

            failNext = true;
            const failed = yield* service.installForThread(threadId);
            assert.equal(failed.status, "failed");
            assert.equal(failed.exitCode, 1);
            assert.include(failed.outputTail ?? "", "boom");
            assert.equal(calls.length, 6);
            failNext = false;
            assert.equal((yield* service.installForThread(threadId)).status, "installed");
            assert.equal(calls.length, 7);
          }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("limits manifests and module checks to true workspace members", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-workspace-members-" }),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
    );
    const cases = [
      {
        name: "pnpm-workspace",
        workspaceFile: "packages:\n  - packages/*\n  - '!packages/excluded'\n",
        rootManifest: {
          name: "root",
          packageManager: "pnpm@12.26.0",
          dependencies: { foo: "1.0.0" },
        },
      },
      {
        name: "manifest-workspaces",
        workspaceFile: null,
        rootManifest: {
          name: "root",
          packageManager: "pnpm@12.26.0",
          workspaces: { packages: ["packages/*", "!packages/excluded"] },
          dependencies: { foo: "1.0.0" },
        },
      },
    ] as const;
    for (const testCase of cases) {
      const worktree = path.join(root, testCase.name);
      const vendorDir = path.join(
        worktree,
        "infra",
        "task-cache",
        "vendor",
        "vite-plus-remote-cache-cloudflare",
      );
      yield* fs.makeDirectory(path.join(worktree, "node_modules", "foo"), { recursive: true });
      yield* fs.makeDirectory(path.join(worktree, "packages", "app", "node_modules", "bar"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(worktree, "packages", "excluded"), { recursive: true });
      yield* fs.makeDirectory(vendorDir, { recursive: true });
      yield* writeJson(fs, path, path.join(worktree, "package.json"), testCase.rootManifest);
      yield* fs.writeFileString(path.join(worktree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      if (testCase.workspaceFile !== null) {
        yield* fs.writeFileString(
          path.join(worktree, "pnpm-workspace.yaml"),
          testCase.workspaceFile,
        );
      }
      yield* writeJson(fs, path, path.join(worktree, "packages", "app", "package.json"), {
        name: "app",
        dependencies: { bar: "1.0.0" },
      });
      yield* writeJson(fs, path, path.join(worktree, "packages", "excluded", "package.json"), {
        name: "excluded",
        dependencies: { missingExcluded: "1.0.0" },
      });
      yield* writeJson(fs, path, path.join(vendorDir, "package.json"), {
        name: "vendor",
        dependencies: { jose: "catalog:" },
      });
      yield* withHarness(
        { worktreePath: worktree, env, run: () => Effect.succeed(output()) },
        ({ service, calls }) =>
          Effect.gen(function* () {
            const first = yield* service.installForThread(threadId);
            assert.equal(first.status, "installed", testCase.name);
            assert.notInclude(first.detail ?? "", "jose", testCase.name);
            assert.notInclude(first.detail ?? "", "missingExcluded", testCase.name);
            assert.equal(calls.length, 1, testCase.name);
            assert.equal(
              (yield* service.installForThread(threadId)).status,
              "reused",
              testCase.name,
            );

            yield* writeJson(
              fs,
              path,
              path.join(worktree, "packages", "excluded", "package.json"),
              {
                name: "excluded",
                dependencies: { missingExcluded: "2.0.0" },
              },
            );
            yield* writeJson(fs, path, path.join(vendorDir, "package.json"), {
              name: "vendor",
              dependencies: { jose: "6.2.2" },
            });
            assert.equal(
              (yield* service.installForThread(threadId)).status,
              "reused",
              testCase.name,
            );
            assert.equal(calls.length, 1, testCase.name);

            yield* writeJson(fs, path, path.join(worktree, "packages", "app", "package.json"), {
              name: "app",
              dependencies: { bar: "2.0.0" },
            });
            assert.equal(
              (yield* service.installForThread(threadId)).status,
              "installed",
              testCase.name,
            );
            assert.equal(calls.length, 2, testCase.name);
          }),
      );
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("standalone root ignores nested unrelated manifests", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-standalone-root-" }),
    );
    const worktree = path.join(root, "worktree");
    yield* fs.makeDirectory(path.join(worktree, "node_modules", "foo"), { recursive: true });
    yield* fs.makeDirectory(path.join(worktree, "packages", "app"), { recursive: true });
    yield* writeJson(fs, path, path.join(worktree, "package.json"), {
      name: "root",
      private: true,
      packageManager: "pnpm@12.26.0",
      dependencies: { foo: "1.0.0" },
    });
    yield* fs.writeFileString(path.join(worktree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    yield* writeJson(fs, path, path.join(worktree, "packages", "app", "package.json"), {
      name: "app",
      dependencies: { jose: "6.2.2" },
    });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
    );
    yield* withHarness(
      { worktreePath: worktree, env, run: () => Effect.succeed(output()) },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const first = yield* service.installForThread(threadId);
          assert.equal(first.status, "installed");
          assert.notInclude(first.detail ?? "", "jose");
          assert.equal((yield* service.installForThread(threadId)).status, "reused");
          yield* writeJson(fs, path, path.join(worktree, "packages", "app", "package.json"), {
            name: "app",
            dependencies: { jose: "6.2.2", other: "1.0.0" },
          });
          assert.equal((yield* service.installForThread(threadId)).status, "reused");
          assert.equal(calls.length, 1);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("stores a safe post-install lock fingerprint and retries concurrent manifest changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-lock-generation-" }),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
    );
    const makeLocklessWorktree = (name: string) =>
      Effect.gen(function* () {
        const worktree = path.join(root, name);
        yield* fs.makeDirectory(path.join(worktree, "node_modules", "foo"), { recursive: true });
        yield* fs.makeDirectory(path.join(worktree, "packages", "app", "node_modules", "bar"), {
          recursive: true,
        });
        yield* writeJson(fs, path, path.join(worktree, "package.json"), {
          name: "root",
          private: true,
          packageManager: "pnpm@12.26.0",
          dependencies: { foo: "1.0.0" },
        });
        yield* fs.writeFileString(
          path.join(worktree, "pnpm-workspace.yaml"),
          "packages:\n  - packages/*\n",
        );
        yield* writeJson(fs, path, path.join(worktree, "packages", "app", "package.json"), {
          name: "app",
          dependencies: { bar: "1.0.0" },
        });
        return worktree;
      });

    const generated = yield* makeLocklessWorktree("generated");
    let generatedRuns = 0;
    yield* withHarness(
      {
        worktreePath: generated,
        env,
        run: () =>
          Effect.gen(function* () {
            generatedRuns += 1;
            if (generatedRuns === 1) {
              yield* fs.writeFileString(
                path.join(generated, "pnpm-lock.yaml"),
                "lockfileVersion: '9.0'\n",
              );
            }
            return output();
          }).pipe(Effect.orDie),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const first = yield* service.installForThread(threadId);
          assert.equal(first.status, "installed");
          assert.equal(first.frozenLock, false);
          assert.include(first.detail ?? "", "no matching install marker");
          const second = yield* service.installForThread(threadId);
          assert.equal(second.status, "reused");
          assert.equal(second.frozenLock, true);
          assert.equal(calls.length, 1);
        }),
    );

    const concurrent = yield* makeLocklessWorktree("concurrent");
    let concurrentRuns = 0;
    yield* withHarness(
      {
        worktreePath: concurrent,
        env,
        run: () =>
          Effect.gen(function* () {
            concurrentRuns += 1;
            if (concurrentRuns === 1) {
              yield* fs.writeFileString(
                path.join(concurrent, "pnpm-lock.yaml"),
                "lockfileVersion: '9.0'\n",
              );
              yield* writeJson(fs, path, path.join(concurrent, "package.json"), {
                name: "root",
                private: true,
                packageManager: "pnpm@12.26.0",
                dependencies: { foo: "2.0.0" },
              });
            }
            return output();
          }).pipe(Effect.orDie),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const first = yield* service.installForThread(threadId);
          assert.equal(first.status, "installed");
          assert.include(first.detail ?? "", "Workspace inputs changed during install");
          const second = yield* service.installForThread(threadId);
          assert.equal(second.status, "installed");
          assert.equal(calls.length, 2);
          const third = yield* service.installForThread(threadId);
          assert.equal(third.status, "reused");
          assert.equal(calls.length, 2);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("rechecks thread binding and Full access inside the lock before effects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const firstFixture = yield* installFixture(fs, path);
    const secondFixture = yield* installFixture(fs, path);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
    );

    const permissionState: MutableThreadState = {
      worktreePath: firstFixture.worktree,
      overrides: {},
    };
    const permissionStarted = yield* Deferred.make<void>();
    const permissionRelease = yield* Deferred.make<void>();
    const permissionSecondRead = yield* Deferred.make<void>();
    yield* withHarness(
      {
        worktreePath: firstFixture.worktree,
        state: permissionState,
        env,
        onThreadRead: (readCount) =>
          readCount === 3 ? Deferred.succeed(permissionSecondRead, undefined) : Effect.void,
        run: () =>
          Deferred.succeed(permissionStarted, undefined).pipe(
            Effect.andThen(Deferred.await(permissionRelease)),
            Effect.as(output()),
          ),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(service.installForThread(threadId));
          yield* Deferred.await(permissionStarted);
          const second = yield* Effect.forkChild(Effect.flip(service.installForThread(threadId)));
          yield* Deferred.await(permissionSecondRead);
          permissionState.overrides = { runtimeMode: "auto", interactionMode: "default" };
          yield* Deferred.succeed(permissionRelease, undefined);
          const firstExit = yield* Fiber.await(first);
          assert.isTrue(Exit.isSuccess(firstExit));
          const secondExit = yield* Fiber.await(second);
          assert.isTrue(Exit.isSuccess(secondExit));
          if (Exit.isSuccess(secondExit)) {
            assert.equal(secondExit.value.code, "capability_denied");
          }
          assert.equal(calls.length, 1);
        }),
    );

    const bindingState: MutableThreadState = {
      worktreePath: firstFixture.worktree,
      overrides: {},
    };
    const bindingStarted = yield* Deferred.make<void>();
    const bindingRelease = yield* Deferred.make<void>();
    const bindingSecondRead = yield* Deferred.make<void>();
    let bindingRuns = 0;
    yield* withHarness(
      {
        worktreePath: firstFixture.worktree,
        state: bindingState,
        env,
        onThreadRead: (readCount) =>
          readCount === 3 ? Deferred.succeed(bindingSecondRead, undefined) : Effect.void,
        run: () =>
          Effect.suspend(() => {
            bindingRuns += 1;
            if (bindingRuns === 1) {
              return Deferred.succeed(bindingStarted, undefined).pipe(
                Effect.andThen(Deferred.await(bindingRelease)),
                Effect.as(output()),
              );
            }
            return Effect.succeed(output());
          }),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(service.installForThread(threadId));
          yield* Deferred.await(bindingStarted);
          const second = yield* Effect.forkChild(service.installForThread(threadId));
          yield* Deferred.await(bindingSecondRead);
          bindingState.worktreePath = secondFixture.worktree;
          yield* Deferred.succeed(bindingRelease, undefined);
          const firstExit = yield* Fiber.await(first);
          assert.isTrue(Exit.isSuccess(firstExit));
          const secondExit = yield* Fiber.await(second);
          assert.isTrue(Exit.isSuccess(secondExit));
          assert.equal(calls.length, 2);
          assert.equal(calls[0]?.cwd, firstFixture.worktree);
          assert.equal(calls[1]?.cwd, secondFixture.worktree);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("refuses a stale marker that cannot be removed before running an install", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* installFixture(fs, path);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
    );
    let failRemove = false;
    yield* withHarness(
      {
        worktreePath: fixture.worktree,
        env,
        failRemove: () => failRemove,
        run: () => Effect.succeed(output()),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          assert.equal((yield* service.installForThread(threadId)).status, "installed");
          assert.equal(calls.length, 1);
          yield* fs.remove(path.join(fixture.worktree, "node_modules", "foo"), {
            recursive: true,
            force: true,
          });
          failRemove = true;
          const blocked = yield* service.installForThread(threadId);
          assert.equal(blocked.status, "failed");
          assert.isNull(blocked.exitCode);
          assert.include(blocked.detail ?? "", "marker");
          assert.equal(calls.length, 1);
          failRemove = false;
          assert.equal((yield* service.installForThread(threadId)).status, "installed");
          assert.equal(calls.length, 2);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("refuses to install through a shared node_modules junction", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* installFixture(fs, path);
    const shared = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-node-modules-" }),
    );
    yield* fs.remove(path.join(fixture.worktree, "node_modules"), { recursive: true, force: true });
    yield* fs.makeDirectory(path.join(shared, "foo"), { recursive: true });
    yield* fs.symlink(shared, path.join(fixture.worktree, "node_modules"));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
    );
    yield* withHarness(
      {
        worktreePath: fixture.worktree,
        env,
        run: () => Effect.die("must not run"),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const result = yield* service.installForThread(threadId);
          assert.equal(result.status, "failed");
          assert.include(result.detail ?? "", "symbolic link or junction");
          assert.equal(calls.length, 0);
          assert.isTrue(yield* fs.exists(path.join(shared, "foo")));
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("coalesces concurrent installs per checkout into one process run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* installFixture(fs, path);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* withHarness(
      {
        worktreePath: fixture.worktree,
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
        ),
        run: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(output()),
          ),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(service.installForThread(threadId));
          yield* Deferred.await(started);
          const second = yield* Effect.forkChild(service.installForThread(threadId));
          yield* Deferred.succeed(release, undefined);
          const [a, b] = yield* Effect.all([Fiber.await(first), Fiber.await(second)], {
            concurrency: "unbounded",
          });
          assert.isTrue(Exit.isSuccess(a));
          assert.isTrue(Exit.isSuccess(b));
          const statuses = [a, b]
            .map((exit) => (Exit.isSuccess(exit) ? exit.value.status : "failed"))
            .sort();
          assert.deepEqual(statuses, ["installed", "reused"]);
          assert.equal(calls.length, 1);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live(
  "refuses below Full access, fenced links, and threads without a worktree before running code",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* installFixture(fs, path);
      const cases: ReadonlyArray<ThreadOverrides> = [
        { runtimeMode: "approval-required", interactionMode: "default" },
        { runtimeMode: "auto", interactionMode: "default" },
        { runtimeMode: "full-access", interactionMode: "plan" },
        {
          runtimeMode: "full-access",
          interactionMode: "default",
          linkOrigin: {
            sessionId: "session:link",
            label: "Linked client",
            access: "read-only",
          },
        },
      ];
      for (const overrides of cases) {
        yield* withHarness(
          {
            worktreePath: fixture.worktree,
            overrides,
            run: () => Effect.die("must not run"),
          },
          ({ service, calls }) =>
            Effect.gen(function* () {
              const error = yield* Effect.flip(service.installForThread(threadId));
              assert.equal(error.code, "capability_denied");
              assert.equal(calls.length, 0);
            }),
        );
      }
      yield* withHarness(
        { worktreePath: null, run: () => Effect.die("must not run") },
        ({ service, calls }) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(service.installForThread(threadId));
            assert.equal(error.code, "invalid_request");
            assert.equal(calls.length, 0);
          }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("reviews generated artifacts after preservation checks and never deletes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifacts-" }));
    const worktree = path.join(root, "worktree");
    yield* fs.makeDirectory(path.join(worktree, "node_modules", "pkg"), { recursive: true });
    yield* fs.makeDirectory(path.join(worktree, "dist"), { recursive: true });
    yield* fs.makeDirectory(path.join(worktree, "packages", "app", "build"), { recursive: true });
    yield* writeJson(fs, path, path.join(worktree, "package.json"), { name: "root" });
    yield* writeJson(fs, path, path.join(worktree, "packages", "app", "package.json"), {
      name: "app",
    });

    yield* withHarness(
      {
        worktreePath: worktree,
        gitStatus: "?? node_modules/\0?? dist/\0",
      },
      ({ service }) =>
        Effect.gen(function* () {
          const result = yield* service.reviewArtifactsForThread(threadId);
          assert.isTrue(result.attached);
          assert.deepEqual(
            result.artifacts.map((artifact) => `${artifact.kind}:${artifact.path}`),
            ["build:dist", "dependencies:node_modules", "build:packages/app/build"],
          );
          assert.equal(result.workPreservation.checked, true);
          assert.equal(result.workPreservation.preserved, false);
          const reason = result.workPreservation.reasons.join(" ");
          assert.include(reason, "node_modules");
          assert.include(reason, "dist");
          assert.equal(result.reviewOffered, true);
          assert.include(result.note, "nothing was deleted");
          assert.isTrue(yield* fs.exists(path.join(worktree, "node_modules")));
          assert.isTrue(yield* fs.exists(path.join(worktree, "dist")));
        }),
    );

    yield* withHarness(
      {
        worktreePath: worktree,
        gitStatus: "",
      },
      ({ service }) =>
        Effect.gen(function* () {
          const result = yield* service.reviewArtifactsForThread(threadId);
          assert.equal(result.workPreservation.checked, true);
          assert.equal(result.workPreservation.preserved, true);
          assert.equal(result.reviewOffered, true);
        }),
    );

    yield* withHarness(
      {
        worktreePath: worktree,
        gitStatus: " M src/app.ts\0?? notes.txt\0",
      },
      ({ service }) =>
        Effect.gen(function* () {
          const result = yield* service.reviewArtifactsForThread(threadId);
          assert.equal(result.workPreservation.checked, true);
          assert.equal(result.workPreservation.preserved, false);
          assert.include(result.workPreservation.reasons.join(" "), "src/app.ts");
          assert.include(result.workPreservation.reasons.join(" "), "notes.txt");
          assert.include(result.note, "nothing was deleted");
        }),
    );

    yield* withHarness(
      {
        worktreePath: worktree,
        gitStatusTruncated: true,
      },
      ({ service }) =>
        Effect.gen(function* () {
          const result = yield* service.reviewArtifactsForThread(threadId);
          assert.equal(result.workPreservation.checked, false);
          assert.equal(result.workPreservation.preserved, false);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("resolves the physical worktree path before installing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* installFixture(fs, path);
    const aliased = path.join(fixture.root, "worktree", "..", "worktree");
    yield* withHarness(
      {
        worktreePath: aliased,
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "LOCALAPPDATA"),
        ),
        run: () => Effect.succeed(output()),
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          const result = yield* service.installForThread(threadId);
          assert.equal(result.status, "installed");
          assert.equal(result.worktreePath, fixture.worktree);
          assert.equal(calls[0]?.cwd, fixture.worktree);
        }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);
