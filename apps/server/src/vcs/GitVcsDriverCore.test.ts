// oxlint-disable effecttsgo/node-builtin-import -- realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AGENT_OOM_SCORE_ADJ } from "@t2code/shared/AgentScope";
import * as HostProcess from "@t2code/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import { afterAll, vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CommandLine from "effect/process/CommandLine";

import type { WorktreeSubmodules } from "@t2code/contracts/environment";
import { GitCommandError, VcsRef, VcsListRefsResult } from "@t2code/contracts/git";
import { ReviewDiffPreviewInput, type ReviewDiffFileContentsInput, type ReviewDiffPreviewResult } from "@t2code/contracts/review";
import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@t2code/contracts";
import { symlinksSupported } from "@t2code/shared/testing/symlinks";
import * as ServerConfig from "../config.ts";
import { defaultCheckoutWorkers, isNonRepositoryGitStderr, makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";
import { gitConfigEnv } from "./VcsProcess.ts";

const encodeGitCommandError = Schema.encodeEffect(Schema.fromJsonString(GitCommandError));
const decodeVcsRef = Schema.decodeUnknownSync(VcsRef);
const decodeVcsListRefsResult = Schema.decodeUnknownSync(VcsListRefsResult);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t2-git-vcs-driver-test-",
});
const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
// Status relaxes its stat check only on a WSL drive mount, so these pin the platform and mounts.
const layerMountInfoTest = (mountInfo: string) =>
  GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerServerConfig),
    Layer.provideMerge(
      Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fileSystem) => ({
          ...fileSystem,
          readFileString: (path: string, encoding?: string) =>
            path === "/proc/self/mountinfo"
              ? Effect.succeed(mountInfo)
              : fileSystem.readFileString(path, encoding),
        })),
      ),
    ),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const makeNonRepositoryHandle = () =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(128) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.encodeText(Stream.make("fatal: not a git repository")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

// Only the keys: a failed assertion must not print the rest of the environment.
const gitConfigKeys = (env: Record<string, unknown> | undefined) =>
  Object.entries({ ...env })
    .filter(([name]) => name.startsWith("GIT_CONFIG_KEY_"))
    .map(([, value]) => String(value))
    .join("\n");

const makeSuccessfulHandle = (stdout: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.encodeText(Stream.make(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const makeFailedHandle = (stderr: string) =>
  ChildProcessSpawner.makeHandle({
    ...makeNonRepositoryHandle(),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
    stderr: Stream.encodeText(Stream.make(stderr)),
  });

// Releases the lock as soon as a matching git command fails on it, before the driver retries.
const makeDriverReleasingLock = (
  matches: (args: ReadonlyArray<string>) => boolean,
  lockPath: string,
) =>
  Effect.gen(function* () {
    const failures = yield* Ref.make(0);
    const fileSystem = yield* FileSystem.FileSystem;
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const handle = yield* delegate.spawn(command);
        if (!ChildProcess.isStandardCommand(command) || !matches(command.args.map(String)))
          return handle;
        return ChildProcessSpawner.makeHandle({
          ...handle,
          exitCode: handle.exitCode.pipe(
            Effect.tap((exitCode) =>
              exitCode === 0
                ? Effect.void
                : Ref.update(failures, (count) => count + 1).pipe(
                    Effect.andThen(fileSystem.remove(lockPath, { force: true })),
                    Effect.orDie,
                  ),
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(layerServerConfig),
    );
    return { driver, failures };
  });

describe("isNonRepositoryGitStderr", () => {
  it.each([
    "fatal: not a git repository (or any of the parent directories): .git",
    "fatal: not a git repository: /missing-git-directory",
    // Git 2.56+ wording for a `.git` gitfile that points at a missing directory.
    "fatal: gitfile does not point to a valid repository: /tmp/worktrees/feature/.git",
    "FATAL: GITFILE DOES NOT POINT TO A VALID REPOSITORY: /tmp/x/.git",
  ])("classifies %j as a non-repository", (stderr) => {
    assert.isTrue(isNonRepositoryGitStderr(stderr));
  });

  it.each([
    "",
    "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.",
    "fatal: Unable to create '/repo/.git/index.lock': File exists.",
    "fatal: invalid gitfile format: /repo/.git",
  ])("does not classify %j as a non-repository", (stderr) => {
    assert.isFalse(isNonRepositoryGitStderr(stderr));
  });
});

it.effect("keeps interactive Git slots available during background work and review diffs", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const starts = yield* Queue.unbounded<string>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (args.includes("--show-toplevel")) {
          return makeSuccessfulHandle(`.git\n${process.cwd()}\n${process.cwd()}/.git\n`);
        }
        yield* Queue.offer(starts, args.includes("diff") ? "diff" : String(args[0]));
        return ChildProcessSpawner.makeHandle({
          ...makeSuccessfulHandle(""),
          exitCode: Deferred.await(gate).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(layerServerConfig),
    );
    const run = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test.gitLane", cwd: "/repo", args: [...args] });
    const background = yield* Effect.forEach(
      Array.from({ length: 12 }),
      () => run(["background"]),
      {
        concurrency: "unbounded",
      },
    ).pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.forkChild);
    assert.deepStrictEqual(yield* Queue.takeN(starts, 2), ["background", "background"]);

    const previews = yield* Effect.forEach(
      Array.from({ length: 10 }),
      () =>
        driver.getReviewDiffPreview({
          cwd: process.cwd(),
          sourceKind: "working-tree",
          trackedOnly: true,
          metadataOnly: true,
        }),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    assert.deepStrictEqual(yield* Queue.takeN(starts, 4), ["diff", "diff", "diff", "diff"]);

    const foreground = yield* Effect.forEach(Array.from({ length: 4 }), () => run(["foreground"]), {
      concurrency: "unbounded",
    }).pipe(Effect.forkChild);

    const started = yield* Queue.takeBetween(starts, 4, Number.POSITIVE_INFINITY);
    assert.deepStrictEqual(started, ["foreground", "foreground", "foreground", "foreground"]);
    yield* Deferred.succeed(gate, undefined);
    assert.equal((yield* Fiber.join(background)).length, 12);
    assert.equal((yield* Fiber.join(previews)).length, 10);
    assert.equal((yield* Fiber.join(foreground)).length, 4);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

describe("Git output collection", () => {
  // Git writes in arbitrary chunk sizes; one byte per chunk splits every
  // multibyte character across reads.
  const byteChunks = (text: string | Uint8Array) =>
    Stream.fromIterable(
      Array.from(typeof text === "string" ? new TextEncoder().encode(text) : text, (byte) =>
        Uint8Array.of(byte),
      ),
    );
  const makeDriver = (output: { stdout?: string | Uint8Array; stderr?: string }) =>
    makeGitVcsDriverCore().pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              stdout: byteChunks(output.stdout ?? ""),
              stderr: byteChunks(output.stderr ?? ""),
            }),
          ),
        ),
      ),
    );

  it.effect("returns the same split UTF-8 and NUL output with and without line callbacks", () =>
    Effect.gen(function* () {
      const stdout = "\uFEFFa\\b\0雪\nlast ";
      const stderr = "\uFEFFReceiving é\r\nUpdating 雪\rdone";
      const driver = yield* makeDriver({ stdout, stderr });
      const input = { operation: "test.chunkedGitOutput", cwd: "/repo", args: ["status"] };
      const expected = {
        exitCode: 0,
        stdout,
        stderr,
        stdoutTruncated: false,
        stderrTruncated: false,
      };

      assert.deepEqual(yield* driver.execute(input), expected);

      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      const withCallbacks = yield* driver.execute({
        ...input,
        progress: {
          onStdoutLine: (line) => Effect.sync(() => void stdoutLines.push(line)),
          onStderrLine: (line) => Effect.sync(() => void stderrLines.push(line)),
        },
      });
      assert.deepEqual(withCallbacks, expected);
      assert.deepEqual(stdoutLines, ["\uFEFFa\\b\0雪", "last "]);
      assert.deepEqual(stderrLines, ["\uFEFFReceiving é", "Updating 雪", "done"]);

      const keptStdoutLines: string[] = [];
      const keptStderrLines: string[] = [];
      yield* driver.execute({
        ...input,
        maxOutputBytes: 4,
        appendTruncationMarker: true,
        keepLineCallbacksAfterTruncation: true,
        progress: {
          onStdoutLine: (line) => Effect.sync(() => void keptStdoutLines.push(line)),
          onStderrLine: (line) => Effect.sync(() => void keptStderrLines.push(line)),
        },
      });
      assert.deepEqual(keptStdoutLines, stdoutLines);
      assert.deepEqual(keptStderrLines, stderrLines);
    }).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("guesses the legacy encoding of each NUL-separated path on its own", () =>
    Effect.gen(function* () {
      // GBK `简体中文说明.txt` and CP949 `한국어 설명.txt`, as `git ... -z` lists them.
      const stdout = Buffer.from(
        "bcf2cce5d6d0cec4cbb5c3f72e74787400c7d1b1b9beee20bcb3b8ed2e74787400",
        "hex",
      );
      const driver = yield* makeDriver({ stdout });
      const result = yield* driver.execute({
        operation: "test.legacyPaths",
        cwd: "/repo",
        args: ["ls-files", "-z"],
      });
      assert.equal(result.stdout, "简体中文说明.txt\0한국어 설명.txt\0");
    }).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("caps output without line callbacks", () =>
    Effect.gen(function* () {
      const driver = yield* makeDriver({ stderr: "é雪\rdone" });
      const input = {
        operation: "test.cappedGitOutput",
        cwd: "/repo",
        args: ["status"],
        maxOutputBytes: 3,
      };

      const truncated = yield* driver.execute({ ...input, appendTruncationMarker: true });
      assert.equal(truncated.stderr, "é\uFFFD");
      assert.isTrue(truncated.stderrTruncated);

      const error = yield* driver.execute(input).pipe(Effect.flip);
      assert.equal(error.outputLength, 4);
      assert.include(error.detail, "exceeded 3 bytes");
    }).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("ends Git output past the cap inside an uninterruptible caller", () =>
    Effect.gen(function* () {
      const driver = yield* makeGitVcsDriverCore();
      const cwd = yield* makeTmpDir();
      const run = (args: ReadonlyArray<string>, options: Partial<GitVcsDriver.ExecuteGitInput>) =>
        driver.execute({
          operation: "test.outputPastCap",
          cwd,
          args,
          timeoutMs: null,
          ...options,
        });
      yield* run(["init", "-q"], {});
      const blob = (yield* run(["hash-object", "-w", "--stdin"], {
        stdin: "x".repeat(4 * 1024 * 1024),
      })).stdout.trim();
      const readBlob = (appendTruncationMarker: boolean) =>
        run(["cat-file", "blob", blob], { maxOutputBytes: 1000, appendTruncationMarker }).pipe(
          Effect.uninterruptible,
        );

      const truncated = yield* readBlob(true);
      assert.equal(truncated.stdout.length, 1000);
      assert.isTrue(truncated.stdoutTruncated);

      const error = yield* readBlob(false).pipe(Effect.flip);
      assert.include(error.detail, "exceeded 1000 bytes");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});

const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
  });

const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const filePath = pathService.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });

const makeReviewDiffFileContentsInput = (
  cwd: string,
  overrides: Partial<Omit<ReviewDiffFileContentsInput, "cwd">> = {},
): ReviewDiffFileContentsInput => ({
  cwd,
  sourceKind: "working-tree",
  changeType: "change",
  baseRef: "HEAD",
  headRef: null,
  oldPath: "README.md",
  newPath: "README.md",
  ...overrides,
});

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const [, gitMajor, gitMinor] =
  /(\d+)\.(\d+)/u.exec(NodeChildProcess.execFileSync("git", ["--version"], { encoding: "utf8" })) ??
  [];
const gitHasReftable = Number(gitMajor) > 2 || (Number(gitMajor) === 2 && Number(gitMinor) >= 45);

const gitWithStdin = (
  cwd: string,
  args: ReadonlyArray<string>,
  stdin: string,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
    driver.execute({ operation: "GitVcsDriver.test.git", cwd, args, stdin, timeoutMs: 10_000 }),
  ).pipe(Effect.map((result) => result.stdout.trim()));

// Git blocks file submodule transports (CVE-2022-39253) despite repo config; local fixtures need env permission.
const withGitFileProtocol = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(HostProcess.Environment, (env) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, { ...env, GIT_ALLOW_PROTOCOL: "file" }),
    ),
  );

const initRepoWithCommit = (
  cwd: string,
): Effect.Effect<
  { readonly initialBranch: string },
  GitCommandError | PlatformError.PlatformError,
  GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    // Git commits whatever already sits in cwd, so only an empty one can take the shared copy.
    const empty =
      !(yield* fileSystem.exists(cwd)) || (yield* fileSystem.readDirectory(cwd)).length === 0;
    if (empty) {
      if (!repoTemplate) {
        const template = yield* fileSystem.makeTempDirectory({
          prefix: "git-vcs-driver-template-",
        });
        yield* commitInitialRepo(template);
        repoTemplate = template;
      }
      yield* fileSystem.copy(repoTemplate, cwd);
    } else {
      yield* commitInitialRepo(cwd);
    }
    const head = yield* fileSystem.readFileString(pathService.join(cwd, ".git", "HEAD"));
    return { initialBranch: head.trim().replace(/^ref: refs\/heads\//, "") };
  });

const commitInitialRepo = (cwd: string, initArgs: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* git(cwd, ["init", ...initArgs]);
    // Newer Git detaches auto-maintenance after commit; its lock file would race the template copy.
    yield* fileSystem.writeFileString(
      pathService.join(cwd, ".git", "config"),
      "[user]\n\temail = test@test.com\n\tname = Test\n[maintenance]\n\tauto = false\n",
      { flag: "a" },
    );
    yield* writeTextFile(cwd, "README.md", "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });

// Most tests start from the same one-commit repository; they copy it instead of spawning git.
let repoTemplate: string | undefined;
afterAll(() => {
  if (repoTemplate) NodeFS.rmSync(repoTemplate, { recursive: true, force: true });
});

it.effect.each(["root", "nested", "worktree"] as const)(
  "skips clean filters while the %s index is locked and resumes after unlock",
  (location) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeTmpDir();
      yield* initRepoWithCommit(repository);
      const cwd = location === "worktree" ? yield* makeTmpDir() : repository;
      if (location === "worktree") {
        yield* git(repository, ["worktree", "add", "--detach", cwd]);
      }
      yield* git(cwd, ["config", "filter.probe.clean", "echo clean >> .filter-runs; cat"]);
      yield* writeTextFile(cwd, ".gitattributes", "asset.bin filter=probe\n");
      yield* writeTextFile(cwd, ".gitignore", ".filter-runs\n");
      yield* writeTextFile(cwd, "asset.bin", "original\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "filtered asset"]);
      NodeFS.utimesSync(path.join(cwd, "asset.bin"), 1, 1);
      const runsPath = path.join(cwd, ".filter-runs");
      yield* fs.remove(runsPath, { force: true });
      const indexPath = yield* git(cwd, ["rev-parse", "--git-path", "index"]);
      const lockPath = `${path.resolve(cwd, indexPath)}.lock`;
      yield* fs.writeFileString(lockPath, "");
      const statusCwd = location === "nested" ? path.join(cwd, "nested") : cwd;
      yield* fs.makeDirectory(statusCwd, { recursive: true });

      for (let poll = 0; poll < 3; poll++) {
        const result = yield* driver.statusDetailsLocal(statusCwd).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) assert.include(result.failure.detail, "index is locked");
      }
      assert.isFalse(yield* fs.exists(runsPath));
      assert.isTrue(yield* fs.exists(lockPath));

      yield* fs.remove(lockPath);
      const status = yield* driver.statusDetailsLocal(statusCwd);
      assert.isFalse(status.hasWorkingTreeChanges);
      assert.include(yield* fs.readFileString(runsPath), "clean");
    }).pipe(Effect.provide(layerTest)),
);

const wslMountInfo = (driveMountPoint: string) =>
  [
    "1 0 8:32 / / rw,relatime - ext4 /dev/sdc rw",
    `2 1 0:52 / ${driveMountPoint} rw,noatime - 9p C:\\134 rw,aname=drvfs;path=C:\\;uid=1000`,
  ].join("\n");

// Fixed before the layer reads mounts; real so macOS's symlinked tmpdir still sits under it.
const wslDriveDir = NodePath.join(
  NodeFS.realpathSync(NodeOS.tmpdir()),
  `git-vcs-driver-wsl-drive-${process.pid}`,
);

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("WSL stat checks", () => {
  it.effect.each([
    { checkout: "on a WSL drive mount", mountPoint: wslDriveDir },
    { checkout: "in a WSL distro-local clone", mountPoint: "/mnt/c" },
  ])("reports a same-size replacement that kept its mtime $checkout", ({ mountPoint }) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(wslDriveDir, { recursive: true });
      yield* Effect.addFinalizer(() =>
        fs.remove(wslDriveDir, { recursive: true }).pipe(Effect.ignore),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ directory: wslDriveDir });
      yield* initRepoWithCommit(cwd);
      // The host's own Git config may already relax the stat check; pin Git's default.
      yield* git(cwd, ["config", "core.checkStat", "default"]);
      yield* git(cwd, ["config", "core.trustctime", "true"]);
      yield* writeTextFile(cwd, "asset.txt", "original\n");
      const assetPath = path.join(cwd, "asset.txt");
      // An mtime older than the index keeps Git's racy-entry check from reading the file anyway.
      NodeFS.utimesSync(assetPath, 1, 1);
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "asset"]);
      NodeFS.writeFileSync(`${assetPath}.copy`, "modified\n");
      NodeFS.utimesSync(`${assetPath}.copy`, 1, 1);
      NodeFS.renameSync(`${assetPath}.copy`, assetPath);

      const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      assert.isTrue(status.hasWorkingTreeChanges);
      assert.deepStrictEqual(status.workingTree.files, [
        { path: "asset.txt", insertions: 1, deletions: 1 },
      ]);
    }).pipe(Effect.provide(layerMountInfoTest(wslMountInfo(mountPoint)))),
  );

  it.effect(
    "keeps drive polls relaxed until a refresh succeeds, and refreshes after a slow read",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(wslDriveDir, { recursive: true });
        yield* Effect.addFinalizer(() =>
          fs.remove(wslDriveDir, { recursive: true }).pipe(Effect.ignore),
        );
        const cwd = yield* fs.makeTempDirectoryScoped({ directory: wslDriveDir });
        const blob = path.join(cwd, "blob.bin");
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["config", "core.checkStat", "default"]);
        yield* git(cwd, ["config", "core.trustctime", "true"]);
        NodeFS.writeFileSync(blob, Buffer.from([0x89, 0x50, 0x00, 0x01]));
        NodeFS.utimesSync(blob, 1, 1);
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "blob"]);

        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const reading = yield* Deferred.make<void>();
        let refreshes = 0;
        let refreshFails = true;
        let stalledStatus = false;
        let relaxed = false;
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
              if (command.args.includes("--refresh")) {
                refreshes++;
                if (refreshFails) {
                  return Effect.succeed(
                    ChildProcessSpawner.makeHandle({
                      ...makeSuccessfulHandle(""),
                      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
                    }),
                  );
                }
              }
              if (command.args.includes("--porcelain=2")) {
                relaxed = command.args.includes("core.checkStat=minimal");
                if (stalledStatus) {
                  return Deferred.succeed(reading, undefined).pipe(
                    Effect.as(
                      ChildProcessSpawner.makeHandle({
                        ...makeSuccessfulHandle(""),
                        exitCode: Effect.never,
                      }),
                    ),
                  );
                }
              }
              return delegate.spawn(command);
            }),
          ),
        );
        const poll = Effect.gen(function* () {
          const status = yield* driver.statusDetailsLocal(cwd);
          return { refreshes, relaxed, files: status.workingTree.files };
        });

        // A failed refresh is not retried until the index changes: it re-reads the whole drive.
        assert.deepStrictEqual(yield* poll, { refreshes: 1, relaxed: true, files: [] });
        assert.deepStrictEqual(yield* poll, { refreshes: 1, relaxed: true, files: [] });

        refreshFails = false;
        yield* git(cwd, ["commit", "--allow-empty", "-m", "same index"]);
        NodeFS.utimesSync(path.join(cwd, "README.md"), 1, 1);
        yield* git(cwd, ["update-index", "--refresh"]);
        assert.deepStrictEqual(yield* poll, { refreshes: 2, relaxed: false, files: [] });

        // The refresh cannot see a later touch, so only `git status` proves the file unchanged.
        NodeFS.utimesSync(blob, 100, 100);
        assert.deepStrictEqual(yield* poll, { refreshes: 2, relaxed: false, files: [] });
        assert.deepStrictEqual(yield* poll, { refreshes: 3, relaxed: false, files: [] });
        assert.deepStrictEqual(yield* poll, { refreshes: 3, relaxed: false, files: [] });

        stalledStatus = true;
        const stalled = yield* driver.statusDetailsLocal(cwd).pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(reading);
        yield* TestClock.adjust("1 minute");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(stalled)));
        stalledStatus = false;
        assert.deepStrictEqual(yield* poll, { refreshes: 4, relaxed: false, files: [] });
      }).pipe(Effect.provide(layerMountInfoTest(wslMountInfo(wslDriveDir)))),
  );
});

it.effect.each(["origin"] as const)(
  "recognizes %s as the primary remote after a driver mutation",
  (remoteName) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);

      assert.equal((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote, false);
      assert.equal((yield* driver.listRefs({ cwd })).hasPrimaryRemote, false);

      yield* driver.ensureRemote({ cwd, preferredName: remoteName, url: remote });

      assert.equal((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote, true);
      assert.equal((yield* driver.listRefs({ cwd })).hasPrimaryRemote, true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "refreshes remote status after external init while refs still cache a non-repository",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.realPath(yield* makeTmpDir());
      assert.isFalse((yield* driver.listRefs({ cwd })).isRepo);
      yield* git(cwd, ["init"]);

      assert.isFalse((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote);
      yield* driver.ensureRemote({ cwd, preferredName: "origin", url: cwd });
      assert.isTrue((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { hookExitCode: 0, commonDirFailure: "none" },
  { hookExitCode: 1, commonDirFailure: "none" },
  { hookExitCode: 0, commonDirFailure: "error" },
  { hookExitCode: 1, commonDirFailure: "error" },
  { hookExitCode: 0, commonDirFailure: "non-repository" },
  { hookExitCode: 1, commonDirFailure: "non-repository" },
])(
  "invalidates sibling worktree refs and status after checkout hook exit $hookExitCode with common-dir failure $commonDirFailure",
  ({ hookExitCode, commonDirFailure }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        let invalidationFailure = "none";
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              return yield* Effect.die("expected a standard Git command");
            }
            spawnedArgs.push(command.args.map(String));
            if (invalidationFailure !== "none" && command.args.includes("--git-common-dir")) {
              if (invalidationFailure === "non-repository") return makeNonRepositoryHandle();
              return ChildProcessSpawner.makeHandle({
                ...makeNonRepositoryHandle(),
                stderr: Stream.encodeText(Stream.make("fatal: could not read repository metadata")),
              });
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const siblingPath = path.join(yield* makeTmpDir("git-worktrees-"), "sibling");
        yield* git(cwd, ["worktree", "add", "-b", "cache-sibling", siblingPath, "HEAD"]);

        const before = yield* driver.listRefs({ cwd: siblingPath, refresh: true });
        assert.isTrue(before.refs.find((ref) => ref.name === "cache-sibling")?.current);
        const statusBefore = yield* driver.statusDetailsLocal(siblingPath);
        assert.isFalse(statusBefore.hasOriginRemote);
        assert.isFalse(statusBefore.isDefaultBranch);
        yield* driver.listRefs({ cwd, refresh: true });
        yield* git(cwd, ["checkout", "-b", "creator-current"]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\n" +
            "git remote add origin https://example.invalid/repo.git || exit 2\n" +
            "git update-ref refs/remotes/origin/cache-sibling HEAD || exit 2\n" +
            "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/cache-sibling || exit 2\n" +
            `exit ${hookExitCode}\n`,
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "created");
        spawnedArgs.length = 0;
        invalidationFailure = commonDirFailure;

        const created = yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/cache-created",
          })
          .pipe(Effect.result);

        assert.equal(Result.isSuccess(created), hookExitCode === 0);
        if (Result.isFailure(created)) {
          assert.equal(created.failure.operation, "GitVcsDriver.createWorktree");
          assert.equal(created.failure.detail, "git worktree add failed");
          assert.equal(created.failure.exitCode, hookExitCode);
        }
        const metadataQueries = spawnedArgs.filter((args) => args.includes("--git-common-dir"));
        assert.deepStrictEqual(
          metadataQueries,
          Array.from({ length: 2 }, () => ["rev-parse", "--git-common-dir"]),
        );
        assert.isFalse(spawnedArgs.some((args) => args.includes("symbolic-ref")));
        invalidationFailure = "none";

        spawnedArgs.length = 0;
        const creatorStatus = yield* driver.statusDetailsLocal(cwd);
        assert.equal(creatorStatus.branch, "creator-current");
        assert.isTrue(spawnedArgs.some((args) => args.includes("--git-common-dir")));
        const siblingRefs = yield* driver.listRefs({ cwd: siblingPath });
        const createdRef = siblingRefs.refs.find((ref) => ref.name === "feature/cache-created");
        assert.isDefined(createdRef?.worktreePath);
        assert.equal(
          NodeFS.realpathSync.native(createdRef!.worktreePath!),
          NodeFS.realpathSync.native(worktreePath),
        );
        assert.isTrue(siblingRefs.hasPrimaryRemote);
        assert.isTrue(siblingRefs.refs.find((ref) => ref.name === "cache-sibling")?.current);
        const statusAfter = yield* driver.statusDetailsLocal(siblingPath);
        assert.isTrue(statusAfter.hasOriginRemote);
        assert.isTrue(statusAfter.isDefaultBranch);
        const creatorRefs = yield* driver.listRefs({ cwd });
        assert.isTrue(creatorRefs.refs.find((ref) => ref.name === "creator-current")?.current);
        assert.isFalse(creatorRefs.refs.find((ref) => ref.name === initialBranch)?.current);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("marks the default branch of a primary remote that is not named origin", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const remote = yield* makeTmpDir("git-remote-");
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["branch", "-M", "trunk"]);
      yield* git(cwd, ["remote", "add", "upstream", remote]);
      yield* git(cwd, ["push", "upstream", "trunk"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/upstream/HEAD",
        "refs/remotes/upstream/trunk",
      ]);
      yield* git(cwd, ["checkout", "-b", "other"]);
      // "other" sorts ahead of "trunk" by name when their commit times tie.
      yield* git(cwd, ["commit", "--allow-empty", "-m", "newer"]);
      yield* git(cwd, ["checkout", "-b", "feature", "trunk"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const status = yield* driver.statusDetailsLocal(cwd);
      yield* git(cwd, ["checkout", "trunk"]);
      assert.isTrue((yield* driver.statusDetailsLocal(cwd)).isDefaultBranch);
      yield* git(cwd, ["checkout", "feature"]);
      assert.isFalse(status.isDefaultBranch);

      const refs = (yield* driver.listRefs({ cwd, refresh: true, includeMatchingRemoteRefs: true }))
        .refs;
      assert.isTrue(refs.find((ref) => ref.name === "trunk")?.isDefault);
      assert.isTrue(refs.find((ref) => ref.name === "upstream/trunk")?.isDefault);
      const names = refs.map((ref) => ref.name);
      assert.isBelow(names.indexOf("trunk"), names.indexOf("other"));
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["branch", "detached", "nested", "aliased-root", "aliased-nested"] as const)(
  "refuses worktrees from folders the repository does not track, checked from %s",
  (location) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        if (location === "detached") yield* git(cwd, ["checkout", "--detach"]);
        const isNested = location === "nested" || location === "aliased-nested";
        const physicalCwd = isNested ? path.join(cwd, "nested") : cwd;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(physicalCwd, { recursive: true });
        const isAliased = location === "aliased-root" || location === "aliased-nested";
        const creationCwd = isAliased
          ? path.join(yield* makeTmpDir("git-alias-"), "link")
          : physicalCwd;
        if (isAliased) NodeFS.symlinkSync(physicalCwd, creationCwd, "junction");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cold");

        const created = yield* driver
          .createWorktree({
            cwd: creationCwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/cold",
          })
          .pipe(Effect.result);

        if (isNested) {
          assert.isTrue(Result.isFailure(created));
          if (Result.isFailure(created)) {
            assert.include(created.failure.message, creationCwd);
            assert.include(created.failure.message, NodeFS.realpathSync.native(cwd));
          }
          assert.isFalse(yield* fs.exists(worktreePath));
          assert.isEmpty(yield* git(cwd, ["branch", "--list", "feature/cold"]));
          return;
        }
        assert.isTrue(Result.isSuccess(created));
        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 2);
        assert.isFalse(spawnedArgs.some((args) => args.includes("--show-toplevel")));
        assert.isFalse(spawnedArgs.some((args) => args.includes("symbolic-ref")));
        spawnedArgs.length = 0;
        const originalStatus = yield* driver.statusDetailsLocal(creationCwd);
        assert.equal(originalStatus.branch, location === "detached" ? null : initialBranch);
        const originalRefs = yield* driver.listRefs({ cwd: creationCwd });
        assert.equal(originalRefs.isAtRepositoryRoot, !isNested);
        assert.deepStrictEqual(
          originalRefs.refs.filter((ref) => ref.current).map((ref) => ref.name),
          location === "detached" ? [] : [initialBranch],
        );
        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 1);
        const refs = yield* driver.listRefs({ cwd: worktreePath });
        assert.isTrue(refs.refs.find((ref) => ref.name === "feature/cold")?.current);
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["bare", "unborn"] as const)(
  "invalidates a %s repository after worktree creation",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* makeTmpDir();
        const cwd = yield* makeTmpDir("git-discovery-fallback-");
        if (state === "bare") {
          yield* initRepoWithCommit(source);
          yield* git(source, ["clone", "--bare", source, cwd]);
        } else {
          yield* git(cwd, ["init"]);
        }
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(
            state === "bare" ? ChildProcess.setEnv(command, { GIT_DIR: cwd }) : command,
          );
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "fallback");
        const result = yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            refName: "HEAD",
            newRefName: "feature/fallback",
          })
          .pipe(Effect.result);
        assert.equal(Result.isSuccess(result), state === "bare");
        if (Result.isFailure(result)) {
          assert.equal(result.failure.operation, "GitVcsDriver.createWorktree.createBranch");
          assert.equal(result.failure.detail, "git branch failed");
        }
        assert.equal(
          spawnedArgs.filter((args) => args.includes("--git-common-dir")).length,
          state === "bare" ? 2 : 1,
        );
        assert.isFalse(spawnedArgs.some((args) => args[0] === "symbolic-ref"));
        spawnedArgs.length = 0;
        const refs = yield* driver.listRefs({ cwd });
        assert.isTrue(refs.isRepo);
        if (state === "bare") {
          assert.isTrue(refs.refs.some((ref) => ref.name === "feature/fallback"));
        } else {
          assert.isEmpty(refs.refs);
        }
        assert.equal(
          spawnedArgs.filter((args) => args.includes("--git-common-dir")).length,
          state === "bare" ? 2 : 1,
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("reads the project's own repository when the server inherited GIT_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      const other = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* initRepoWithCommit(other);
      yield* git(other, ["switch", "-c", "other-repository"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      vi.stubEnv("GIT_DIR", path.join(other, ".git"));
      assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, initialBranch);
      const refs = yield* driver.listRefs({ cwd });
      assert.isFalse(refs.refs.some((ref) => ref.name === "other-repository"));
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("starts a worktree from a branch that shares its name with a tag", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["switch", "-c", "release"]);
      yield* git(cwd, ["commit", "--allow-empty", "-m", "release work"]);
      yield* git(cwd, ["switch", initialBranch]);
      yield* git(cwd, ["tag", "release", initialBranch]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "feature");

      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: "release",
        baseRefName: "release",
        newRefName: "feature",
      });

      assert.equal(
        yield* git(worktreePath, ["rev-parse", "HEAD"]),
        yield* git(cwd, ["rev-parse", "refs/heads/release"]),
      );
      assert.equal(yield* driver.readBranchBase(cwd, "feature"), "release");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["an existing"] as const)(
  "follows a checkout of %s branch made outside the driver after refs were cached",
  (branch) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        if (branch === "an existing") yield* git(cwd, ["branch", "feature/outside"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.listRefs({ cwd });

        yield* git(
          cwd,
          branch === "an existing"
            ? ["switch", "feature/outside"]
            : ["switch", "-c", "feature/outside"],
        );

        const refs = (yield* driver.listRefs({ cwd })).refs;
        const previous = refs.find((ref) => ref.name === initialBranch);
        assert.isTrue(refs.find((ref) => ref.name === "feature/outside")?.current);
        assert.isFalse(previous?.current);
        assert.isNull(previous?.worktreePath ?? null);
      }),
    ).pipe(Effect.provide(layerTest)),
);

const countHeadReads = Effect.gen(function* () {
  const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
  const headReads = { count: 0 };
  const spawner = ChildProcessSpawner.make((command) => {
    if (
      ChildProcess.isStandardCommand(command) &&
      command.args.includes("symbolic-ref") &&
      command.args.includes("HEAD")
    )
      headReads.count++;
    return delegate.spawn(command);
  });
  const driver = yield* makeGitVcsDriverCore().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  return { driver, headReads };
});

it.effect("reads ordinary current branches for ref lists and reviews without starting Git", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { driver, headReads } = yield* countHeadReads;
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "feature/a"]);
      const linked = path.join(yield* makeTmpDir("git-worktrees-"), "linked");
      yield* git(cwd, ["worktree", "add", "-b", "linked-work", linked]);
      const current = (refs: { readonly refs: ReadonlyArray<VcsRef> }) =>
        refs.refs.filter((ref) => ref.current).map((ref) => ref.name);

      for (const [checkout, branch] of [
        [cwd, initialBranch],
        [linked, "linked-work"],
      ] as const) {
        assert.deepStrictEqual(current(yield* driver.listRefs({ cwd: checkout })), [branch]);
        yield* driver.getReviewBranchCommits({ cwd: checkout });
      }
      // A switch made outside the driver shows on the next request.
      yield* git(cwd, ["switch", "feature/a"]);
      assert.deepStrictEqual(current(yield* driver.listRefs({ cwd, query: "feature" })), [
        "feature/a",
      ]);
      yield* git(linked, ["switch", "-c", "linked-next"]);
      assert.deepStrictEqual(current(yield* driver.listRefs({ cwd: linked })), ["linked-next"]);

      assert.strictEqual(
        headReads.count,
        0,
        "symbolic-ref HEAD spawns for ordinary loose branches",
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("asks Git for the current branch when HEAD is not an ordinary loose branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const { driver, headReads } = yield* countHeadReads;
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const reftable = yield* makeTmpDir();
      if (gitHasReftable) yield* commitInitialRepo(reftable, ["--ref-format=reftable"]);
      yield* git(cwd, ["branch", "feature"]);
      yield* git(cwd, ["symbolic-ref", "refs/heads/alias", "refs/heads/feature"]);
      const states = [
        { name: "packed", cwd, setup: ["pack-refs", "--all"] },
        { name: "chained", cwd, setup: ["symbolic-ref", "HEAD", "refs/heads/alias"] },
        { name: "detached", cwd, setup: ["checkout", "--detach", initialBranch] },
        { name: "unborn", cwd, setup: ["symbolic-ref", "HEAD", "refs/heads/unborn"] },
        ...(gitHasReftable ? [{ name: "reftable", cwd: reftable, setup: ["status"] }] : []),
      ];
      for (const state of states) {
        yield* git(state.cwd, state.setup);
        yield* driver.listRefs({ cwd: state.cwd });
        yield* driver.getReviewDiffPreview({ cwd: state.cwd });
        headReads.count = 0;
        const expected = yield* git(state.cwd, ["symbolic-ref", "--quiet", "HEAD"]).pipe(
          Effect.map((ref) => ref.replace(/^refs\/heads\//, "")),
          Effect.orElseSucceed(() => null),
        );
        const listed = yield* driver.listRefs({ cwd: state.cwd });
        const preview = yield* driver.getReviewDiffPreview({ cwd: state.cwd });
        const listedBranch = listed.refs.find((ref) => ref.current)?.name ?? null;
        assert.strictEqual(listedBranch, expected === "unborn" ? null : expected, state.name);
        assert.strictEqual(
          preview.sources.find((source) => source.kind === "branch-range")?.headRef,
          expected ?? "HEAD",
          state.name,
        );
        assert.strictEqual(headReads.count, 2, state.name);
      }

      // A repository created later between the cached root and a subdirectory owns the subdirectory.
      const outer = yield* makeTmpDir();
      yield* commitInitialRepo(outer, ["-b", "outer"]);
      const nested = path.join(outer, "nested");
      yield* fs.makeDirectory(nested);
      const currentAt = Effect.gen(function* () {
        const listed = yield* driver.listRefs({ cwd: nested });
        const preview = yield* driver.getReviewDiffPreview({ cwd: nested });
        return [
          listed.refs.find((ref) => ref.current)?.name,
          preview.sources.find((source) => source.kind === "branch-range")?.headRef,
        ];
      });
      assert.deepStrictEqual(yield* currentAt, ["outer", "outer"]);
      yield* commitInitialRepo(nested, ["-b", "inner"]);
      assert.deepStrictEqual(yield* currentAt, ["inner", "inner"]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("follows a project alias repointed to another worktree of the same repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if (!symlinksSupported) return;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const linked = path.join(yield* makeTmpDir("git-worktrees-"), "linked");
      yield* git(cwd, ["worktree", "add", "-b", "linked-work", linked]);
      const alias = path.join(yield* makeTmpDir("git-alias-"), "link");
      const current = Effect.map(driver.listRefs({ cwd: alias }), (refs) => {
        const ref = refs.refs.find((candidate) => candidate.current);
        return [ref?.name, ref?.worktreePath && NodeFS.realpathSync(ref.worktreePath)];
      });
      NodeFS.symlinkSync(cwd, alias, "junction");
      assert.deepStrictEqual(yield* current, [initialBranch, NodeFS.realpathSync(cwd)]);
      yield* driver.getReviewBranchCommits({ cwd: alias });
      yield* fs.remove(alias);
      NodeFS.symlinkSync(linked, alias, "junction");
      yield* git(linked, ["commit", "--allow-empty", "-m", "linked only"]);
      assert.deepStrictEqual(yield* current, ["linked-work", NodeFS.realpathSync(linked)]);
      const commits = yield* driver.getReviewBranchCommits({ cwd: alias });
      assert.include(JSON.stringify(commits), "linked only");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("resolves repository paths when Git takes more than five seconds to start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const started = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          if (
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("--git-common-dir") ||
            !command.args.includes("--show-toplevel")
          ) {
            return handle;
          }
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.sleep("6 seconds")),
              Effect.andThen(handle.exitCode),
            ),
          });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, "new.txt", "new\n");
      const preview = yield* driver
        .getReviewDiffPreview({
          cwd,
          file: { path: "new.txt", previousPath: null, sourceKind: "working-tree" },
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(started);
      yield* TestClock.adjust("6 seconds");
      assert.deepStrictEqual(
        (yield* Fiber.join(preview)).sources
          .find((source) => source.kind === "working-tree")
          ?.files?.map((file) => file.path),
        ["new.txt"],
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["on a branch", "detached", "unborn"] as const)(
  "reuses the cached repository layout for review requests when %s",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const discoveries = () => {
          const spawned = (matches: (args: ReadonlyArray<string>) => boolean) =>
            spawnedArgs.filter(matches).length;
          const counts = {
            commonDir: spawned((args) => args.includes("--git-common-dir")),
            worktreeRoot: spawned((args) => args.includes("--show-toplevel")),
            branch: spawned((args) => args.includes("symbolic-ref") && args.includes("HEAD")),
          };
          spawnedArgs.length = 0;
          return counts;
        };
        const warm = { commonDir: 0, worktreeRoot: 0, branch: 0 };
        // A loose branch is read from HEAD directly; detached and unborn heads ask Git.
        const branchRead = state === "on a branch" ? warm : { ...warm, branch: 1 };
        const cwd = yield* makeTmpDir();
        if (state === "unborn") {
          yield* git(cwd, ["init", "-b", "main"]);
        } else {
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "committed.txt", "committed\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "add file"]);
          if (state === "detached") yield* git(cwd, ["checkout", "--detach"]);
        }
        yield* writeTextFile(cwd, "new.txt", "new\n");
        spawnedArgs.length = 0;

        const workingTreeFile = {
          cwd,
          file: { path: "new.txt", previousPath: null, sourceKind: "working-tree" },
        } as const;
        const workingTree = yield* driver.getReviewDiffPreview(workingTreeFile);
        assert.deepStrictEqual(discoveries(), { commonDir: 1, worktreeRoot: 1, branch: 0 });
        assert.deepStrictEqual(
          workingTree.sources
            .find((source) => source.kind === "working-tree")!
            .files!.map((file) => file.path),
          ["new.txt"],
        );
        yield* driver.getReviewDiffPreview(workingTreeFile);
        assert.deepStrictEqual(discoveries(), warm);

        if (state !== "unborn") {
          const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          const commit = yield* driver.getReviewDiffPreview({
            cwd,
            commitSha,
            file: { path: "committed.txt", previousPath: null, sourceKind: "commit" },
          });
          assert.deepStrictEqual(discoveries(), warm);
          assert.include(commit.sources[0]!.diff, "+committed");
        }

        const headRef = (preview: Effect.Success<ReturnType<typeof driver.getReviewDiffPreview>>) =>
          preview.sources.find((entry) => entry.kind === "branch-range")!.headRef;
        const general = yield* driver.getReviewDiffPreview({ cwd });
        assert.deepStrictEqual(discoveries(), branchRead);
        assert.equal(
          headRef(general),
          state === "detached" ? "HEAD" : yield* git(cwd, ["branch", "--show-current"]),
        );

        // A checkout made outside the driver is visible to the next request.
        if (state !== "detached") yield* git(cwd, ["checkout", "-b", "outside-checkout"]);
        const afterCheckout = yield* driver.getReviewDiffPreview({ cwd });
        assert.deepStrictEqual(discoveries(), branchRead);
        if (state !== "detached") assert.equal(headRef(afterCheckout), "outside-checkout");

        // A file read under that preview reuses its merge base instead of resolving it again.
        const branchFile = yield* driver.getReviewDiffPreview({
          cwd,
          mergeBase: afterCheckout.sources.find((entry) => entry.kind === "branch-range")!
            .mergeBase!,
          file: { path: "new.txt", previousPath: null, sourceKind: "branch-range" },
        });
        assert.isFalse(spawnedArgs.some((args) => args.includes("merge-base")));
        assert.deepStrictEqual(discoveries(), warm);
        assert.deepStrictEqual(
          branchFile.sources
            .find((source) => source.kind === "branch-range")!
            .files!.map((file) => file.path),
          ["new.txt"],
        );

        yield* driver.getReviewBranchCommits({ cwd });
        assert.deepStrictEqual(discoveries(), branchRead);

        // A cached layout must not outlive a removed cwd.
        yield* (yield* FileSystem.FileSystem).remove(cwd, { recursive: true });
        assert.isEmpty((yield* driver.getReviewDiffPreview(workingTreeFile)).sources);
        assert.isEmpty((yield* driver.getReviewDiffPreview({ cwd })).sources);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("resolves a branch's base once while its refs and branch config are unchanged", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      let failRemoteLookup = false;
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
        spawnedArgs.push(command.args.map(String));
        return failRemoteLookup && command.args.includes("remote")
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "spawn",
              }),
            )
          : delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* writeTextFile(cwd, "feature.txt", "feature\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "feature"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t2-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      spawnedArgs.length = 0;

      // One thread switch: two local status reads and the two diff preview passes.
      yield* driver.statusDetailsLocal(cwd);
      yield* driver.statusDetailsLocal(cwd);
      const tracked = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
      assert.isDefined(tracked.completionToken);
      assert.equal(lookups(), 1);
      // The complete pass adds only the untracked listing to the tracked pass it follows.
      const complete = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: tracked.completionToken!,
      });
      assert.deepStrictEqual(
        spawnedArgs.map((args) => args.find((arg) => !arg.startsWith("-") && !arg.includes("="))),
        ["ls-files"],
      );
      assert.isUndefined(complete.incomplete);
      assert.deepStrictEqual(complete.sources, tracked.sources);
      spawnedArgs.length = 0;
      // A token is used once, and untracked files are still diffed when there are some.
      yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
      const second = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
      const withUntracked = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: second.completionToken!,
      });
      assert.include(
        withUntracked.sources.flatMap((source) => source.files?.map((file) => file.path) ?? []),
        "untracked.txt",
      );
      const reused = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: tracked.completionToken!,
      });
      assert.deepStrictEqual(reused.sources, withUntracked.sources);
      yield* (yield* FileSystem.FileSystem).remove(`${cwd}/untracked.txt`);
      yield* driver.statusDetailsLocal(cwd);
      spawnedArgs.length = 0;

      // Git for Windows' no-op `fetch --dry-run` touches a refs directory without moving a ref.
      NodeFS.utimesSync(`${cwd}/.git/refs/heads`, 1_893_456_000, 1_893_456_000);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, ["config", "branch.feature/x.t2-merge-base-ref", "refs/heads/main"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      const includeDir = yield* makeTmpDir();
      const includedConfig = `${includeDir}/included.gitconfig`;
      yield* git(cwd, ["config", "include.path", includedConfig]);
      yield* driver.statusDetailsLocal(cwd);
      lookups();
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "branch.feature/x.t2-merge-base",
        "main",
      ]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      // A fallback forced by a failed remote lookup is resolved again once git recovers.
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "--unset",
        "branch.feature/x.t2-merge-base",
      ]);
      yield* git(cwd, ["config", "--unset", "branch.feature/x.t2-merge-base-ref"]);
      failRemoteLookup = true;
      yield* driver.getReviewDiffPreview({ cwd });
      failRemoteLookup = false;
      lookups();
      yield* driver.getReviewDiffPreview({ cwd });
      yield* driver.getReviewDiffPreview({ cwd });
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a branch's base cached while only other refs' commits move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["update-ref", "refs/remotes/origin/develop", "HEAD"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        `refs/remotes/origin/${initialBranch}`,
      ]);
      const other = `${yield* makeTmpDir()}/other`;
      yield* git(cwd, ["worktree", "add", "-b", "other", other]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* git(cwd, ["pack-refs", "--all"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t2-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      // Another worktree's commits and a fetch moving a packed base ref add or remove no name.
      yield* git(other, ["commit", "--allow-empty", "-m", "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(spawnedArgs.length, 6);
      assert.equal(lookups(), 0);
      yield* git(other, ["commit", "--allow-empty", "-m", "other again"]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* git(cwd, ["branch", "master"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      // Deleting a packed ref rewrites packed-refs without touching a loose file.
      yield* git(cwd, ["update-ref", "-d", "refs/remotes/origin/develop"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* git(cwd, ["config", "branch.feature/x.t2-merge-base", "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("rereads the base after a nested remote's HEAD is retargeted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "team/origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/team/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["update-ref", "refs/remotes/team/origin/develop", "HEAD"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/team/origin/HEAD",
        `refs/remotes/team/origin/${initialBranch}`,
      ]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t2-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/team/origin/HEAD",
        "refs/remotes/team/origin/develop",
      ]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the base cached when a remote branch has a HEAD path component", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      // A valid ref whose path has a directory named HEAD under refs/remotes.
      yield* git(cwd, ["update-ref", "refs/remotes/origin/topic/HEAD/child", "HEAD"]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t2-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps one cached base per branch however often its refs change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      let lookupCount = 0;
      const spawner = ChildProcessSpawner.make((command) => {
        if (
          ChildProcess.isStandardCommand(command) &&
          command.args.map(String).includes("branch.feature/x.t2-merge-base-ref")
        ) {
          lookupCount++;
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const other = `${yield* makeTmpDir()}/other`;
      yield* git(cwd, ["worktree", "add", "-b", "other", other]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* git(cwd, ["commit", "--allow-empty", "-m", "feature 1"]);
      yield* git(cwd, ["branch", "develop"]);
      const read = Effect.fnUntraced(function* () {
        lookupCount = 0;
        const status = yield* driver.statusDetailsLocal(cwd);
        return { lookups: lookupCount, aheadCount: status.aheadCount };
      });
      const useBase = (base: string) =>
        git(cwd, ["config", "branch.feature/x.t2-merge-base", base]);

      yield* useBase(initialBranch);
      assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: 1 });
      for (let round = 1; round <= 4; round++) {
        // Commits here and in another worktree keep every ref name, so the base stays cached.
        yield* git(cwd, ["commit", "--allow-empty", "-m", `feature ${round + 1}`]);
        yield* git(other, ["commit", "--allow-empty", "-m", `other ${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 0, aheadCount: round + 1 });

        yield* useBase("develop");
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round });
        // Returning to an earlier stamp resolves again: the entry under it was overwritten, not kept.
        yield* useBase(initialBranch);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
        yield* git(cwd, ["branch", `scratch-${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
        yield* git(cwd, ["branch", "-D", `scratch-${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
      }
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { kind: "working-tree", request: { sourceKind: "working-tree" } },
  { kind: "commit", request: { sourceKind: "commit", commitSha: "HEAD" } },
] as const)("keeps $kind review requests safe without a worktree root", ({ request }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const bareRoot = yield* makeTmpDir("git-review-bare-");
      const spawner = ChildProcessSpawner.make((command) =>
        delegate.spawn(
          ChildProcess.isStandardCommand(command) && command.options.cwd === bareRoot
            ? ChildProcess.setEnv(command, { GIT_DIR: bareRoot })
            : command,
        ),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const path = yield* Path.Path;
      const file = { path: "README.md", previousPath: null, sourceKind: request.sourceKind };
      const input = (cwd: string) => ({
        cwd,
        file,
        ...("commitSha" in request ? { commitSha: request.commitSha } : {}),
      });
      const source = yield* makeTmpDir();
      yield* initRepoWithCommit(source);
      yield* git(source, ["clone", "--bare", source, bareRoot]);
      const nonRepository = yield* makeTmpDir();
      for (const cwd of [bareRoot, nonRepository, path.join(nonRepository, "missing")]) {
        assert.isEmpty((yield* driver.getReviewDiffPreview(input(cwd))).sources);
      }

      const brokenConfig = yield* makeTmpDir();
      yield* initRepoWithCommit(brokenConfig);
      yield* writeTextFile(brokenConfig, ".git/config", "[broken");
      const error = yield* driver.getReviewDiffPreview(input(brokenConfig)).pipe(Effect.flip);
      assert.equal(error.operation, "GitVcsDriver.resolveRepositoryPaths.commonDir");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "preserves embedded newlines in repository paths after worktree creation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const cwd = path.join(yield* makeTmpDir(), "repo\nwith-newline");
        yield* fs.makeDirectory(cwd);
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "newline");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/newline",
        });
        const status = yield* driver.statusDetailsLocal(cwd);
        assert.equal(status.branch, initialBranch);
        const refs = yield* driver.listRefs({ cwd });
        assert.isTrue(refs.refs.find((ref) => ref.name === initialBranch)?.current);
        assert.isTrue(refs.refs.some((ref) => ref.name === "feature/newline"));
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "preserves a trailing carriage return in the repository root after creation through an alias",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const sandbox = yield* makeTmpDir();
        const repository = path.join(sandbox, "repo\r");
        const cwd = path.join(sandbox, "alias");
        yield* fs.makeDirectory(repository);
        const { initialBranch } = yield* initRepoWithCommit(repository);
        NodeFS.symlinkSync(repository, cwd, "junction");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: path.join(yield* makeTmpDir("git-worktrees-"), "created"),
          refName: initialBranch,
          newRefName: "feature/carriage-return",
        });
        const status = yield* driver.statusDetailsLocal(cwd);
        assert.equal(status.workingTree.rootPath, NodeFS.realpathSync.native(repository));
        assert.equal(status.branch, initialBranch);
        const refs = yield* driver.listRefs({ cwd });
        assert.isTrue(refs.isAtRepositoryRoot);
        assert.isTrue(refs.refs.some((ref) => ref.name === "feature/carriage-return"));
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "reads fresh metadata when another mutation completes during common-directory discovery",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const discoveryComplete = yield* Deferred.make<void>();
        const releaseDiscovery = yield* Deferred.make<void>();
        let holdDiscovery = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (
              !holdDiscovery ||
              !ChildProcess.isStandardCommand(command) ||
              !command.args.includes("--git-common-dir")
            )
              return handle;
            holdDiscovery = false;
            const output = yield* Stream.runCollect(handle.stdout);
            yield* handle.exitCode;
            yield* Deferred.succeed(discoveryComplete, undefined);
            yield* Deferred.await(releaseDiscovery);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              stdout: Stream.fromIterable(output),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* driver.listRefs({ cwd, refresh: true });
        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "concurrent");
        holdDiscovery = true;
        const creation = yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            refName: "HEAD",
            newRefName: "feature/concurrent",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.gen(function* () {
          yield* Deferred.await(discoveryComplete);
          yield* driver.switchRef({ cwd, refName: commit });
        }).pipe(Effect.ensuring(Deferred.succeed(releaseDiscovery, undefined)));
        const created = yield* Fiber.join(creation);
        assert.equal(created.worktree.path, worktreePath);
        const refs = yield* driver.listRefs({ cwd });
        assert.isEmpty(refs.refs.filter((ref) => ref.current));
        assert.isTrue(refs.refs.some((ref) => ref.name === "feature/concurrent"));
        assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, null);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("invalidates cached metadata after interrupted worktree creation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const discoveryComplete = yield* Deferred.make<void>();
      const releaseDiscovery = yield* Deferred.make<void>();
      let holdDiscovery = false;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          if (
            !holdDiscovery ||
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("--git-common-dir")
          )
            return handle;
          holdDiscovery = false;
          const output = yield* Stream.runCollect(handle.stdout);
          yield* handle.exitCode;
          yield* Deferred.succeed(discoveryComplete, undefined);
          yield* Deferred.await(releaseDiscovery);
          return ChildProcessSpawner.makeHandle({ ...handle, stdout: Stream.fromIterable(output) });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* driver.listRefs({ cwd, refresh: true });
      yield* driver.statusDetailsLocal(cwd);
      yield* git(cwd, ["checkout", "-b", "creator-current"]);
      const path = yield* Path.Path;
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "interrupted");
      holdDiscovery = true;
      const creation = yield* driver
        .createWorktree({
          cwd,
          path: worktreePath,
          refName: "HEAD",
          newRefName: "feature/interrupted",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const cancellation = yield* Effect.gen(function* () {
        yield* Deferred.await(discoveryComplete);
        return yield* Fiber.interrupt(creation).pipe(Effect.forkChild({ startImmediately: true }));
      }).pipe(Effect.ensuring(Deferred.succeed(releaseDiscovery, undefined)));
      yield* Fiber.join(cancellation);
      const exit = yield* Fiber.await(creation);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      const refs = yield* driver.listRefs({ cwd });
      assert.isTrue(refs.refs.find((ref) => ref.name === "creator-current")?.current);
      const interruptedRef = refs.refs.find((ref) => ref.name === "feature/interrupted");
      assert.isDefined(interruptedRef?.worktreePath);
      assert.equal(
        NodeFS.realpathSync.native(interruptedRef!.worktreePath!),
        NodeFS.realpathSync.native(worktreePath),
      );
      assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, "creator-current");
      const nextPath = path.join(yield* makeTmpDir("git-worktrees-"), "after-interruption");
      yield* driver.createWorktree({
        cwd,
        path: nextPath,
        refName: "HEAD",
        newRefName: "feature/after",
      });
      assert.isTrue(
        (yield* driver.listRefs({ cwd })).refs.some((ref) => ref.name === "feature/after"),
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

describe("pullCurrentBranch", () => {
  // A fast-forward that prints over 1 MB takes thousands of files, so the real pull's output is
  // padded past the cap instead.
  const withPaddedPull = (
    stream: "stdout" | "stderr",
    onPull?: (args: ReadonlyArray<string>) => void,
  ) =>
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const padding = new Uint8Array(1_000_001).fill(0x20);
      const paddingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          const isPull =
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("pull") &&
            command.args.includes("--ff-only");
          if (isPull) onPull?.(command.args.map(String));
          return isPull
            ? ChildProcessSpawner.makeHandle({
                ...handle,
                [stream]: Stream.concat(handle[stream], Stream.make(padding)),
              })
            : handle;
        }),
      );
      return yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, paddingSpawner),
      );
    });

  const cloneBehindRemote = Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const remote = yield* makeTmpDir("git-vcs-driver-remote-");
    const updater = yield* makeTmpDir("git-vcs-driver-updater-");
    const { initialBranch } = yield* initRepoWithCommit(cwd);
    yield* git(remote, ["init", "--bare"]);
    yield* git(cwd, ["remote", "add", "origin", remote]);
    yield* git(cwd, ["push", "-u", "origin", initialBranch]);
    yield* git(updater, ["clone", remote, "."]);
    yield* git(updater, ["config", "user.email", "test@test.com"]);
    yield* git(updater, ["config", "user.name", "Test"]);
    yield* writeTextFile(updater, "remote.txt", "remote\n");
    yield* git(updater, ["add", "remote.txt"]);
    yield* git(updater, ["commit", "-m", "remote commit"]);
    yield* git(updater, ["push", "origin", initialBranch]);
    return {
      cwd,
      remote,
      updater,
      initialBranch,
      remoteHead: yield* git(updater, ["rev-parse", "HEAD"]),
    };
  });

  it.effect("resolves a status waiter when Pull claims its queued fetch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, remoteHead } = yield* cloneBehindRemote;
        const blockers: string[] = [];
        for (let index = 0; index < 4; index++) {
          const blocker = yield* cloneBehindRemote;
          blockers.push(NodeFS.realpathSync.native(blocker.cwd));
        }
        const targetPath = NodeFS.realpathSync.native(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const release = yield* Deferred.make<void>();
        const blockersStarted = yield* Deferred.make<void>();
        const targetEntered = yield* Deferred.make<void>();
        let running = 0;
        let targetFetches = 0;
        let waiterSucceeded = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || !command.args.includes("fetch"))
              return handle;
            const commandCwd = String(command.options.cwd);
            if (commandCwd === targetPath) targetFetches++;
            if (blockers.includes(commandCwd)) {
              running++;
              if (running === 4) yield* Deferred.succeed(blockersStarted, undefined);
              yield* Deferred.await(release);
            }
            return handle;
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "GitVcsDriver.fetchRemoteForStatus.wait") {
              const attribute = span.attribute.bind(span);
              span.attribute = (key, value) => {
                attribute(key, value);
                if (key === "statusFetch.joining") Deferred.doneUnsafe(targetEntered, Effect.void);
              };
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                waiterSucceeded = Exit.isSuccess(exit);
                end(endTime, exit);
              };
            }
            return span;
          },
        });
        yield* Effect.gen(function* () {
          for (const blocker of blockers) {
            yield* driver.statusDetailsRemote(blocker).pipe(Effect.forkChild);
          }
          yield* Deferred.await(blockersStarted);
          const status = yield* driver
            .statusDetailsRemote(cwd)
            .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(targetEntered);
          const pull = yield* driver.pullCurrentBranch(cwd);
          const refreshed = yield* Fiber.join(status);
          assert.equal(pull.status, "pulled");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
          assert.isTrue(waiterSucceeded);
          assert.equal(refreshed.behindCount, 0);
          assert.equal(targetFetches, 0);
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("the startup pull waits for a status fetch that runs past five seconds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, remoteHead } = yield* cloneBehindRemote;
        const targetPath = NodeFS.realpathSync.native(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fetchHeld = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let held = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              !held &&
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("fetch") &&
              String(command.options.cwd) === targetPath
            ) {
              held = true;
              yield* Deferred.succeed(fetchHeld, undefined);
              yield* Deferred.await(release);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const startup = yield* autoPullProjects(
          [{ id: ProjectId.make("behind"), workspaceRoot: cwd, autoPull: true }],
          { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
        ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver), Effect.forkChild);
        yield* Deferred.await(fetchHeld);
        yield* TestClock.adjust("6 seconds");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(startup);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  const claimedFetchFallbacks = ["diverged", "interrupted", "upstream-only"] as const;

  it.effect.each(claimedFetchFallbacks)(
    "falls back to the claimed status fetch when Pull is %s",
    (failure) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { cwd, updater, remoteHead } = yield* cloneBehindRemote;
          if (failure === "upstream-only") {
            yield* git(updater, ["push", "origin", "HEAD:refs/heads/other"]);
            yield* writeTextFile(cwd, ".git/refs/remotes/origin/other.lock", "");
          }
          if (failure === "diverged") {
            yield* writeTextFile(cwd, "local.txt", "local\n");
            yield* git(cwd, ["add", "local.txt"]);
            yield* git(cwd, ["commit", "-m", "local commit"]);
          }
          const blockers: string[] = [];
          for (let index = 0; index < 4; index++) {
            const blocker = yield* cloneBehindRemote;
            blockers.push(NodeFS.realpathSync.native(blocker.cwd));
          }
          const targetPath = NodeFS.realpathSync.native(cwd);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const release = yield* Deferred.make<void>();
          const blockersStarted = yield* Deferred.make<void>();
          const targetEntered = yield* Deferred.make<void>();
          const targetFetchStarted = yield* Deferred.make<void>();
          const pullBeforeFetch = yield* Deferred.make<void>();
          const releasePull = yield* Deferred.make<void>();
          let running = 0;
          let targetFetches = 0;
          let waiterSucceeded = false;
          let targetFetchExitCode: number | undefined;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (ChildProcess.isStandardCommand(command)) {
                const commandCwd = NodeFS.realpathSync.native(String(command.options.cwd));
                if (
                  commandCwd === targetPath &&
                  failure === "interrupted" &&
                  command.args[0] === "rev-parse" &&
                  command.args[1] === "HEAD" &&
                  command.args.length === 2
                ) {
                  yield* Deferred.succeed(pullBeforeFetch, undefined);
                  yield* Deferred.await(releasePull);
                }
              }
              const handle = yield* delegate.spawn(command);
              if (
                !ChildProcess.isStandardCommand(command) ||
                !command.args.includes("--no-write-fetch-head")
              )
                return handle;
              const commandCwd = String(command.options.cwd);
              if (commandCwd === targetPath) {
                targetFetches++;
                yield* Deferred.succeed(targetFetchStarted, undefined);
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: handle.exitCode.pipe(
                    Effect.tap((exitCode) =>
                      Effect.sync(() => {
                        targetFetchExitCode = exitCode;
                      }),
                    ),
                  ),
                });
              }
              if (blockers.includes(commandCwd)) {
                running++;
                if (running === 4) yield* Deferred.succeed(blockersStarted, undefined);
                yield* Deferred.await(release);
              }
              return handle;
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              if (options.name === "GitVcsDriver.fetchRemoteForStatus.wait") {
                const attribute = span.attribute.bind(span);
                span.attribute = (key, value) => {
                  attribute(key, value);
                  if (key === "statusFetch.joining")
                    Deferred.doneUnsafe(targetEntered, Effect.void);
                };
                const end = span.end.bind(span);
                span.end = (endTime, exit) => {
                  waiterSucceeded = Exit.isSuccess(exit);
                  end(endTime, exit);
                };
              }
              return span;
            },
          });
          yield* Effect.gen(function* () {
            for (const blocker of blockers) {
              yield* driver.statusDetailsRemote(blocker).pipe(Effect.forkChild);
            }
            yield* Deferred.await(blockersStarted);
            const status = yield* driver
              .statusDetailsRemote(cwd)
              .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(targetEntered);
            if (failure === "interrupted") {
              const pull = yield* driver.pullCurrentBranch(cwd).pipe(Effect.forkChild);
              yield* Deferred.await(pullBeforeFetch);
              yield* Fiber.interrupt(pull);
              const exit = yield* Fiber.await(pull);
              assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
            } else if (failure === "upstream-only") {
              assert.equal((yield* driver.pullCurrentBranch(cwd)).status, "pulled");
              yield* (yield* FileSystem.FileSystem).remove(
                `${cwd}/.git/refs/remotes/origin/other.lock`,
              );
            } else {
              const error = yield* Effect.flip(driver.pullCurrentBranch(cwd));
              assert.equal(error.operation, "GitVcsDriver.pullCurrentBranch.pull");
            }
            assert.equal(targetFetches, 0);
            yield* Deferred.succeed(release, undefined);
            yield* Deferred.await(targetFetchStarted);
            assert.isTrue((yield* Fiber.join(status)).isRepo);
            assert.isTrue(waiterSucceeded);
            assert.equal(targetFetches, 1);
            assert.equal(targetFetchExitCode, 0);
            if (failure === "upstream-only") {
              assert.equal(yield* git(cwd, ["rev-parse", "refs/remotes/origin/other"]), remoteHead);
            }
          }).pipe(
            Effect.ensuring(
              Effect.all([
                Deferred.succeed(release, undefined),
                Deferred.succeed(releasePull, undefined),
              ]),
            ),
          );
        }),
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect("waits for a running status fetch before starting Pull", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, remoteHead } = yield* cloneBehindRemote;
        const targetPath = NodeFS.realpathSync.native(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fetchStarted = yield* Deferred.make<void>();
        const releaseFetch = yield* Deferred.make<void>();
        const pullResolvedCommonDir = yield* Deferred.make<void>();
        const pullStarted = yield* Deferred.make<void>();
        const events: string[] = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) return yield* delegate.spawn(command);
            const target = NodeFS.realpathSync.native(String(command.options.cwd)) === targetPath;
            if (target && command.args.includes("pull")) {
              events.push("pull-spawn");
              yield* Deferred.succeed(pullStarted, undefined);
            }
            const handle = yield* delegate.spawn(command);
            if (target && command.args.includes("fetch")) {
              yield* Deferred.succeed(fetchStarted, undefined);
              yield* Deferred.await(releaseFetch);
              yield* handle.exitCode;
              events.push("fetch-exit");
            }
            return handle;
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "resolveGitCommonDir") {
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                Deferred.doneUnsafe(pullResolvedCommonDir, Effect.void);
              };
            }
            return span;
          },
        });
        yield* Effect.gen(function* () {
          yield* driver.statusDetailsRemote(cwd).pipe(Effect.forkChild);
          yield* Deferred.await(fetchStarted);
          const pull = yield* driver
            .pullCurrentBranch(cwd)
            .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(pullResolvedCommonDir);
          assert.isFalse(yield* Deferred.isDone(pullStarted));
          assert.isUndefined(pull.pollUnsafe());
          yield* Deferred.succeed(releaseFetch, undefined);
          const result = yield* Fiber.join(pull);
          assert.equal(result.status, "pulled");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
          assert.deepEqual(events, ["fetch-exit", "pull-spawn"]);
        }).pipe(Effect.ensuring(Deferred.succeed(releaseFetch, undefined)));
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "never publishes a fetched ref before its objects when Git cannot start the hook",
    () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
        const trackingRef = `refs/remotes/origin/${initialBranch}`;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const readableAtExit: boolean[] = [];
        const readable = () => {
          try {
            NodeChildProcess.execFileSync("git", ["-C", cwd, "cat-file", "-e", trackingRef], {
              stdio: "ignore",
            });
            return true;
          } catch {
            return false;
          }
        };
        // A noexec mount: neither a probe nor Git may execute the hook, though chmod succeeds.
        const noexec = (hook: string) => {
          if (NodeFS.existsSync(hook)) NodeFS.chmodSync(hook, 0o644);
        };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) return yield* delegate.spawn(command);
            if (command.command.endsWith("reference-transaction")) noexec(command.command);
            for (const arg of command.args.map(String)) {
              if (arg.startsWith("core.hooksPath=") && arg !== "core.hooksPath=/dev/null") {
                noexec(`${arg.slice("core.hooksPath=".length)}/reference-transaction`);
              }
            }
            const handle = yield* delegate.spawn(command);
            if (!command.args.includes("--no-write-fetch-head")) return handle;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.tap(() => Effect.sync(() => readableAtExit.push(readable()))),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* driver.statusDetailsRemote(cwd);

        assert.isNotEmpty(readableAtExit);
        assert.notInclude(readableAtExit, false);
        assert.equal(yield* git(cwd, ["rev-parse", trackingRef]), remoteHead);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not scan the working tree to pull", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const result = yield* driver.pullCurrentBranch(cwd);

      assert.deepEqual(result, {
        status: "pulled",
        refName: initialBranch,
        upstreamRef: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
      // The status broadcast after a pull re-reads the working tree for the UI.
      assert.deepEqual(
        spawnedArgs.filter((args) => args.includes("status") || args.includes("--numstat")),
        [],
      );
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("pulls a branch whose configured upstream's tracking ref is missing", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
      yield* git(cwd, ["update-ref", "-d", `refs/remotes/origin/${initialBranch}`]);
      const driver = yield* makeGitVcsDriverCore();

      const result = yield* driver.pullCurrentBranch(cwd);

      assert.deepEqual(result, {
        status: "pulled",
        refName: initialBranch,
        upstreamRef: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
    }).pipe(Effect.provide(layerTest)),
  );


  it.effect("pulls into an unborn branch that tracks an unfetched upstream", () =>
    Effect.gen(function* () {
      const { remote, initialBranch, remoteHead } = yield* cloneBehindRemote;
      const cwd = yield* makeTmpDir();
      yield* git(cwd, ["init", "--initial-branch", initialBranch]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["config", `branch.${initialBranch}.remote`, "origin"]);
      yield* git(cwd, ["config", `branch.${initialBranch}.merge`, `refs/heads/${initialBranch}`]);
      const driver = yield* makeGitVcsDriverCore();

      const result = yield* driver.pullCurrentBranch(cwd);

      assert.deepEqual(result, {
        status: "pulled",
        refName: initialBranch,
        upstreamRef: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pulls projects in subfolders of one checkout at the same time", () =>
    Effect.gen(function* () {
      const { cwd, remoteHead } = yield* cloneBehindRemote;
      const driver = yield* makeGitVcsDriverCore();
      const subfolders = ["a", "b", "c", "d"].map((name) => {
        NodeFS.mkdirSync(`${cwd}/${name}`);
        return `${cwd}/${name}`;
      });

      // Concurrent `git pull`s in one checkout share FETCH_HEAD and fail with
      // "Cannot fast-forward to multiple branches".
      const results = yield* Effect.forEach(subfolders, driver.pullCurrentBranch, {
        concurrency: "unbounded",
      });

      assert.deepEqual(results.map((result) => result.status).toSorted(), [
        "pulled",
        "skipped_up_to_date",
        "skipped_up_to_date",
        "skipped_up_to_date",
      ]);
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false])(
    "pulls past an unrelated lock with custom fetch mapping=%s",
    (customMapping) =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const { cwd, updater, initialBranch, remoteHead } = yield* cloneBehindRemote;
        yield* git(cwd, ["tag", initialBranch]);
        yield* git(updater, ["push", "origin", "HEAD:refs/heads/other"]);
        const remoteName = customMapping ? "team/upstream" : "origin";
        const refPrefix = customMapping
          ? `refs/remotes/${remoteName}/mapped`
          : "refs/remotes/origin";
        if (customMapping) {
          yield* git(cwd, ["remote", "rename", "origin", remoteName]);
          yield* git(cwd, ["config", `remote.${remoteName}.fetch`, `+refs/heads/*:${refPrefix}/*`]);
          yield* git(cwd, ["update-ref", `${refPrefix}/${initialBranch}`, "HEAD"]);
        }
        const lock = `.git/${refPrefix}/other.lock`;
        yield* writeTextFile(cwd, lock, "");

        const result = yield* driver.pullCurrentBranch(cwd);

        assert.equal(result.status, "pulled");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
        assert.equal(yield* git(cwd, ["rev-parse", `${refPrefix}/${initialBranch}`]), remoteHead);
        assert.isTrue(yield* fs.exists(`${cwd}/${lock}`));
        assert.equal(yield* fs.readFileString(`${cwd}/${lock}`), "");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports an upstream lock after the fallback without removing it", () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const { cwd, initialBranch } = yield* cloneBehindRemote;
      const before = yield* git(cwd, ["rev-parse", "HEAD"]);
      const lock = `.git/refs/remotes/origin/${initialBranch}.lock`;
      yield* writeTextFile(cwd, lock, "");

      const error = yield* Effect.flip(driver.pullCurrentBranch(cwd));

      assert.include(error.detail, "could not update a local reference");
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), before);
      assert.isTrue(yield* fs.exists(`${cwd}/${lock}`));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["branch", "HEAD"] as const)(
    "does not retry a failed fetch if another operation moved %s",
    (moved) =>
      Effect.gen(function* () {
        const fixtureDriver = yield* GitVcsDriver.GitVcsDriver;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { cwd, updater } = yield* cloneBehindRemote;
        yield* git(updater, ["push", "origin", "HEAD:refs/heads/other"]);
        yield* writeTextFile(cwd, ".git/refs/remotes/origin/other.lock", "");
        let pulls = 0;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || !command.args.includes("pull")) {
              return handle;
            }
            pulls += 1;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.tap(() =>
                  git(
                    cwd,
                    moved === "branch"
                      ? ["checkout", "-b", "moved"]
                      : ["commit", "--allow-empty", "-m", "concurrent commit"],
                  ).pipe(
                    Effect.provideService(GitVcsDriver.GitVcsDriver, fixtureDriver),
                    Effect.orDie,
                  ),
                ),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const error = yield* Effect.flip(driver.pullCurrentBranch(cwd));

        assert.include(error.detail, "could not update a local reference");
        assert.equal(pulls, 1);
      }).pipe(Effect.scoped, Effect.provide(layerServerConfig.pipe(Layer.provideMerge(layerTest)))),
  );

  it.effect.each(["stdout", "stderr"] as const)(
    "reports a fast-forward whose %s passes the cap as pulled",
    (stream) =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* withPaddedPull(stream);
          yield* Effect.gen(function* () {
            const { cwd, remoteHead } = yield* cloneBehindRemote;

            const result = yield* driver.pullCurrentBranch(cwd);

            assert.equal(result.status, "pulled");
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
          }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
        }),
      ).pipe(
        Effect.provide(
          layerServerConfig.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );

  it.effect("branch refresh sees hidden untracked files without relying on caches", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
      yield* git(cwd, ["fetch", "origin", initialBranch]);
      yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
      yield* writeTextFile(cwd, "untracked.txt", "local work");
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const statusArgs: string[][] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command) && command.args.includes("status")) {
          statusArgs.push(command.args.map(String));
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const result = yield* driver.refreshCheckedOutBranch({ cwd, targetCommit: remoteHead });

      assert.isFalse(result.moved);
      assert.deepEqual(statusArgs, [
        [
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.untrackedCache=false",
          "-c",
          "status.showUntrackedFiles=normal",
          "status",
          "--porcelain",
          "--ignore-submodules=none",
        ],
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("branch refresh leaves hidden work in a nested submodule in place", () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* makeTmpDir();
      const middle = yield* makeTmpDir();
      const leaf = yield* makeTmpDir();
      yield* initRepoWithCommit(leaf);
      for (const [repo, sub] of [
        [middle, leaf],
        [cwd, middle],
      ] as const) {
        yield* initRepoWithCommit(repo);
        yield* git(repo, ["submodule", "add", NodeURL.pathToFileURL(sub).href, "dep"]);
        yield* git(repo, ["commit", "-m", "Add dependency"]);
      }
      yield* git(cwd, ["submodule", "update", "--init", "--recursive"]);
      const targetCommit = yield* git(cwd, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "Next",
      ]);
      const sub = NodePath.join(cwd, "dep");
      const nested = NodePath.join(sub, "dep");
      yield* git(sub, ["config", "submodule.dep.ignore", "all"]);
      yield* git(nested, ["config", "status.showUntrackedFiles", "no"]);
      yield* writeTextFile(nested, "draft.txt", "local work");

      assert.isFalse((yield* driver.refreshCheckedOutBranch({ cwd, targetCommit })).moved);
      yield* fs.remove(NodePath.join(nested, "draft.txt"));
      assert.isTrue((yield* driver.refreshCheckedOutBranch({ cwd, targetCommit })).moved);
    }).pipe(withGitFileProtocol, Effect.provide(layerTest)),
  );

  // A slow smudge filter (LFS) can hold the checkout past 30 seconds; killing it there leaves a
  // half-updated working tree. The automatic pulls and pull request refresh use these defaults.
  it.effect.each(["pull", "read-tree"] as const)(
    "lets a slow %s checkout finish instead of killing it at 30 seconds",
    (subcommand) =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { cwd, remoteHead } = yield* cloneBehindRemote;
        yield* git(cwd, ["fetch", "origin"]);
        const checkoutStarted = yield* Deferred.make<void>();
        const releaseCheckout = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || command.args[0] !== subcommand) {
              return handle;
            }
            yield* Deferred.succeed(checkoutStarted, undefined);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Deferred.await(releaseCheckout).pipe(Effect.andThen(handle.exitCode)),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const move =
          subcommand === "pull"
            ? Effect.asVoid(driver.pullCurrentBranch(cwd))
            : Effect.asVoid(driver.refreshCheckedOutBranch({ cwd, targetCommit: remoteHead }));
        const moving = yield* move.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(checkoutStarted);
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.succeed(releaseCheckout, undefined);

        yield* Fiber.join(moving);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
      }).pipe(Effect.provide(layerTest)),
  );

  // Another branch at the same commit must keep its tip whether it is switched in before or during the move.
  it.effect.each(["before", "during"] as const)(
    "moves only the expected branch when another is switched in %s the refresh",
    (when) =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
        yield* git(cwd, ["fetch", "origin"]);
        const originalHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["branch", "separate-work"]);
        const moveStarted = yield* Deferred.make<void>();
        const releaseMove = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "read-tree") {
              return handle;
            }
            yield* Deferred.succeed(moveStarted, undefined);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Deferred.await(releaseMove).pipe(Effect.andThen(handle.exitCode)),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const external = yield* GitVcsDriver.GitVcsDriver;
        const switchToSeparateWork = external.execute({
          operation: "GitVcsDriver.test.switch",
          cwd,
          args: ["switch", "separate-work"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });

        if (when === "before") yield* switchToSeparateWork;
        const moving = yield* driver
          .refreshCheckedOutBranch({ cwd, branch: initialBranch, targetCommit: remoteHead })
          .pipe(Effect.forkChild({ startImmediately: true }));
        if (when === "during") {
          yield* Deferred.await(moveStarted);
          assert.notEqual((yield* switchToSeparateWork).exitCode, 0);
        }
        yield* Deferred.succeed(releaseMove, undefined);
        const refreshed = yield* Fiber.join(moving);

        assert.equal(yield* git(cwd, ["rev-parse", "separate-work"]), originalHead);
        assert.equal(refreshed.moved, when === "during");
        assert.equal(
          yield* git(cwd, ["rev-parse", initialBranch]),
          when === "during" ? remoteHead : originalHead,
        );
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports another branch already at the target commit as off target", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
      yield* git(cwd, ["fetch", "origin"]);
      yield* git(cwd, ["switch", "-c", "separate-work", remoteHead]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const expected = yield* driver.refreshCheckedOutBranch({
        cwd,
        branch: initialBranch,
        targetCommit: remoteHead,
      });
      const anyBranch = yield* driver.refreshCheckedOutBranch({ cwd, targetCommit: remoteHead });

      // Switching back to the requested branch, still behind, right after HEAD was read.
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      let switched = false;
      const racingDriver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (
              !switched &&
              ChildProcess.isStandardCommand(command) &&
              command.args[0] === "symbolic-ref"
            ) {
              switched = true;
              NodeChildProcess.execFileSync("git", ["switch", "--quiet", initialBranch], { cwd });
            }
            return delegate.spawn(command);
          }),
        ),
      );
      const switchedBack = yield* racingDriver.refreshCheckedOutBranch({
        cwd,
        branch: initialBranch,
        targetCommit: remoteHead,
      });

      assert.deepStrictEqual(expected, { headCommit: remoteHead, moved: false, onTarget: false });
      assert.deepStrictEqual(anyBranch, { headCommit: remoteHead, moved: false, onTarget: true });
      assert.isTrue(switched);
      assert.deepStrictEqual(switchedBack, {
        headCommit: remoteHead,
        moved: false,
        onTarget: false,
      });
    }).pipe(Effect.provide(layerTest)),
  );
});
it.effect("finds a Greek branch when the uppercase query prefix ends in sigma", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["branch", "feature/ΟΣΑ"]);
    const driver = yield* GitVcsDriver.GitVcsDriver;
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      const list = yield* driver.listRefs({ cwd, refresh: true, query });
      assert.deepEqual(
        list.refs.map((ref) => ref.name),
        ["feature/ΟΣΑ"],
      );
    }
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);


it.effect.each(["a T3 branch creation", "an external worktree addition"] as const)(
  "refreshes an in-flight ref snapshot after %s",
  (mutation) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const firstScanCompleted = yield* Deferred.make<void>();
        const releaseOtherScans = yield* Deferred.make<void>();
        const firstScan = yield* Ref.make(true);
        const coordinatingSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              return yield* Effect.die("expected a standard Git command");
            }
            const isWorktreeScan =
              command.args.includes("worktree") && command.args.includes("--porcelain");
            const isRefScan =
              command.args.includes("for-each-ref") &&
              command.args.includes("refs/heads") &&
              command.args.includes("refs/remotes");
            if (!isRefScan && (!isWorktreeScan || mutation === "a T3 branch creation")) {
              return yield* delegate.spawn(command);
            }
            if (!(yield* Ref.getAndSet(firstScan, false))) {
              yield* Deferred.await(releaseOtherScans);
              return yield* delegate.spawn(command);
            }
            const handle = yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.tap(() =>
                  Deferred.succeed(firstScanCompleted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseOtherScans)),
                  ),
                ),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, coordinatingSpawner),
        );
        const cwd = yield* makeTmpDir();
        const worktree = (yield* Path.Path).join(cwd, "linked checkout");
        const refName = "feature/during-refresh";
        yield* initRepoWithCommit(cwd).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
        );
        const list = driver.listRefs({ cwd, refresh: true, query: refName });
        const inFlight = yield* list.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(firstScanCompleted);

        if (mutation === "a T3 branch creation") {
          yield* driver.createRef({ cwd, refName });
          yield* Deferred.succeed(releaseOtherScans, undefined);
          assert.equal((yield* Fiber.join(inFlight)).refs[0]?.name, refName);
        } else {
          yield* git(cwd, ["worktree", "add", "-b", refName, worktree]).pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
          );
          const refresh = yield* list.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(releaseOtherScans, undefined);
          assert.equal((yield* Fiber.join(refresh)).refs[0]?.worktreePath, worktree);
          yield* Fiber.join(inFlight);
        }
      }),
    ).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("a refreshed ref list reads the current branch and repository paths once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const recordingSpawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      yield* git(cwd, ["checkout", "-b", "outside-checkout"]).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );
      spawnedArgs.length = 0;

      // The branch selector's paginated queries send two refreshes at once.
      const [first, second] = yield* Effect.all(
        [
          driver.listRefs({ cwd, refresh: true }),
          driver.listRefs({ cwd, refresh: true, limit: 1 }),
        ],
        { concurrency: 2 },
      );

      assert.equal(first.refs.find((ref) => ref.current)?.name, "outside-checkout");
      assert.equal(second.refs.find((ref) => ref.current)?.name, "outside-checkout");
      assert.equal(spawnedArgs.filter((args) => args[0] === "symbolic-ref").length, 1);
      assert.equal(spawnedArgs.filter((args) => args[0] === "rev-parse").length, 1);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("keeps cached branch occupancy when Git cannot rescan worktrees", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      let failWorktreeScan = false;
      const spawner = ChildProcessSpawner.make((command) =>
        failWorktreeScan &&
        ChildProcess.isStandardCommand(command) &&
        command.args.includes("worktree") &&
        command.args.includes("--porcelain")
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "spawn",
              }),
            )
          : delegate.spawn(command),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const list = driver.listRefs({ cwd, refresh: true, query: initialBranch });
      const cached = yield* list;
      assert.equal(cached.refs[0]?.worktreePath, cwd);

      failWorktreeScan = true;
      assert.deepEqual(yield* list, cached);
    }).pipe(Effect.provide(layerTest)),
  ),
);

it.effect("superseded ref snapshots of one repository do not evict another's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const quietRepo = yield* makeTmpDir();
      const quietRepoRealPath = NodeFS.realpathSync.native(quietRepo);
      const quietRepoScans = yield* Ref.make(0);
      const countingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("for-each-ref") &&
            command.args.includes("refs/remotes") &&
            NodeFS.realpathSync.native(String(command.options.cwd)).startsWith(quietRepoRealPath)
          ) {
            yield* Ref.update(quietRepoScans, (count) => count + 1);
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
      );
      const busyRepo = yield* makeTmpDir();
      yield* initRepoWithCommit(quietRepo).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );
      yield* initRepoWithCommit(busyRepo).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );

      yield* driver.listRefs({ cwd: quietRepo });
      // More epochs than the snapshot cache holds.
      for (let index = 0; index < 70; index++) {
        yield* driver.invalidateRefs(busyRepo);
        yield* driver.listRefs({ cwd: busyRepo });
      }
      yield* driver.listRefs({ cwd: quietRepo });

      assert.equal(yield* Ref.get(quietRepoScans), 1);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("invalidates a ref snapshot when a mutation fails after changing Git", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const partiallyFailingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          if (command.args[0] === "branch" && command.args.at(-1) === "feature/partial-failure") {
            const handle = yield* delegate.spawn(command);
            yield* handle.exitCode;
            return makeNonRepositoryHandle();
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, partiallyFailingSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      yield* driver.listRefs({ cwd, refresh: true });

      yield* driver.createRef({ cwd, refName: "feature/partial-failure" }).pipe(Effect.flip);

      const refs = yield* driver.listRefs({ cwd });
      assert.isTrue(refs.refs.some((ref) => ref.name === "feature/partial-failure"));
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("matches an ASCII query against accented and differently cased branches", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["branch", "Feature/Cafe-menu"]);
    yield* git(cwd, ["branch", "feature/café"]);
    yield* git(cwd, ["branch", "other"]);
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const list = yield* driver.listRefs({ cwd, refresh: true, query: "FEATURE/CAFE" });
    assert.sameMembers(
      list.refs.map((ref) => ref.name),
      ["Feature/Cafe-menu", "feature/café"],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("lists external worktrees and branches even within the ref snapshot refresh window", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const path = yield* Path.Path;
    const worktree = path.join(cwd, "another checkout");
    const movedWorktree = path.join(cwd, "moved checkout");
    yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["branch", "feature"]);
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const list = driver.listRefs({ cwd, refresh: true, query: "feature" });
    yield* list;

    yield* git(cwd, ["worktree", "add", worktree, "feature"]);
    assert.equal((yield* list).refs[0]?.worktreePath, worktree);
    yield* git(cwd, ["worktree", "move", worktree, movedWorktree]);
    assert.equal((yield* list).refs[0]?.worktreePath, movedWorktree);
    yield* git(cwd, ["worktree", "remove", movedWorktree]);
    assert.isNull((yield* list).refs[0]?.worktreePath);

    yield* git(cwd, ["worktree", "add", "-b", "new-branch", worktree]);
    const newBranchQuery = { cwd, query: "new-branch" };
    assert.equal(
      (yield* driver.listRefs({ ...newBranchQuery, refresh: true })).refs[0]?.worktreePath,
      worktree,
    );
    assert.equal((yield* driver.listRefs(newBranchQuery)).refs[0]?.worktreePath, worktree);

    yield* git(cwd, ["branch", "made-outside"]);
    const madeOutside = yield* driver.listRefs({ cwd, refresh: true, query: "made-outside" });
    assert.deepStrictEqual(
      madeOutside.refs.map((ref) => [ref.name, ref.worktreePath]),
      [["made-outside", null]],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("lists a branch being rebased or bisected with its detached worktree", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const path = yield* Path.Path;
    const rebasing = path.join(cwd, "rebasing");
    const bisecting = path.join(cwd, "bisecting");
    yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["worktree", "add", "-b", "rebasing", rebasing]);
    yield* git(cwd, ["worktree", "add", "-b", "bisecting", bisecting]);
    // The exec step fails, so the rebase stops with HEAD detached.
    yield* git(rebasing, ["rebase", "--exec", "false", "--root"]).pipe(Effect.ignore);
    yield* git(bisecting, ["commit", "--allow-empty", "-m", "one"]);
    yield* git(bisecting, ["commit", "--allow-empty", "-m", "two"]);
    yield* git(bisecting, ["bisect", "start", "HEAD", "HEAD~2"]);

    const driver = yield* GitVcsDriver.GitVcsDriver;
    // The branch toolbar confirms a claim by reading inside the claimed worktree.
    for (const readCwd of [cwd, rebasing, bisecting]) {
      const refs = yield* driver.listRefs({ cwd: readCwd, refresh: true });
      assert.deepStrictEqual(
        ["rebasing", "bisecting"].map(
          (name) => refs.refs.find((ref) => ref.name === name)?.worktreePath,
        ),
        [rebasing, bisecting],
      );
    }
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("ignores worktree metadata for directories that no longer exist", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const missingWorktreePath = "/missing/deleted-worktree";
      const staleWorktreeSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          const isWorktreeList =
            command.args.includes("worktree") && command.args.includes("--porcelain");
          if (isWorktreeList) {
            return makeSuccessfulHandle(
              `worktree ${missingWorktreePath}\0HEAD deadbeef\0branch refs/heads/stale-worktree\0\0`,
            );
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, staleWorktreeSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      yield* git(cwd, ["branch", "stale-worktree"]).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );

      const refs = yield* driver.listRefs({ cwd, refresh: true });

      assert.equal(refs.refs.find((ref) => ref.name === "stale-worktree")?.worktreePath, null);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
it.effect("lists only current working tree roots of the requested repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* makeTmpDir());
      const checkout = path.join(root, "checkout");
      const metadata = path.join(root, "metadata");
      const bare = path.join(root, "bare");
      const missing = path.join(root, "missing");
      const prunable = path.join(root, "prunable");
      const unrelated = path.join(root, "unrelated");
      const subdirectory = path.join(checkout, "subdirectory");
      const replaced = path.join(root, "replaced");
      const adminDir = path.join(metadata, "worktrees", "linked");
      for (const folder of [checkout, bare, prunable, unrelated, subdirectory, replaced]) {
        yield* fs.makeDirectory(folder);
      }
      yield* fs.makeDirectory(adminDir, { recursive: true });
      yield* fs.writeFileString(path.join(adminDir, "gitdir"), `${path.join(checkout, ".git")}\n`);

      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected a standard Git command");
        }
        if (command.args.includes("worktree")) {
          return Effect.succeed(
            makeSuccessfulHandle(
              [
                `worktree ${bare}\0bare`,
                `worktree ${metadata}\0HEAD deadbeef`,
                `worktree ${missing}\0locked`,
                `worktree ${prunable}\0prunable reason`,
                `worktree ${unrelated}\0HEAD deadbeef`,
                `worktree ${subdirectory}\0HEAD deadbeef`,
                `worktree ${replaced}\0HEAD deadbeef\0locked`,
                `worktree ${checkout}\0detached`,
              ].join("\0\0") + "\0\0",
            ),
          );
        }
        if (command.args.includes("--git-common-dir")) {
          return Effect.succeed(
            makeSuccessfulHandle(
              command.options.cwd === unrelated ? `${unrelated}\n` : `${metadata}\n`,
            ),
          );
        }
        if (command.args.includes("--show-toplevel")) {
          const cwd = command.options.cwd;
          const worktreeRoot = cwd === subdirectory ? checkout : cwd;
          const insideMetadata = cwd === metadata;
          return Effect.succeed(makeSuccessfulHandle(`${insideMetadata}\ntrue\n${worktreeRoot}\n`));
        }
        if (command.args.includes("--absolute-git-dir")) {
          return Effect.succeed(makeSuccessfulHandle(`${adminDir}\n`));
        }
        return Effect.die("unexpected Git command");
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(yield* driver.listWorktreePaths(checkout), [checkout]);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);


it.effect("lists only current working tree roots of the requested repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* makeTmpDir());
      const checkout = path.join(root, "checkout");
      const metadata = path.join(root, "metadata");
      const bare = path.join(root, "bare");
      const missing = path.join(root, "missing");
      const prunable = path.join(root, "prunable");
      const unrelated = path.join(root, "unrelated");
      const subdirectory = path.join(checkout, "subdirectory");
      const replaced = path.join(root, "replaced");
      const adminDir = path.join(metadata, "worktrees", "linked");
      for (const folder of [checkout, bare, prunable, unrelated, subdirectory, replaced]) {
        yield* fs.makeDirectory(folder);
      }
      yield* fs.makeDirectory(adminDir, { recursive: true });
      yield* fs.writeFileString(path.join(adminDir, "gitdir"), `${path.join(checkout, ".git")}\n`);

      const probed: Array<string | undefined> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected a standard Git command");
        }
        if (command.args.includes("--show-toplevel")) probed.push(command.options.cwd);
        if (command.args.includes("worktree")) {
          return Effect.succeed(
            makeSuccessfulHandle(
              [
                `worktree ${bare}\0bare`,
                `worktree ${metadata}\0HEAD deadbeef`,
                `worktree ${missing}\0locked`,
                `worktree ${prunable}\0prunable reason`,
                `worktree ${unrelated}\0HEAD deadbeef`,
                `worktree ${subdirectory}\0HEAD deadbeef`,
                `worktree ${replaced}\0HEAD deadbeef\0locked`,
                `worktree ${checkout}\0detached`,
              ].join("\0\0") + "\0\0",
            ),
          );
        }
        if (command.args.includes("--show-toplevel")) {
          const cwd = command.options.cwd;
          const worktreeRoot = cwd === subdirectory ? checkout : cwd;
          const insideMetadata = cwd === metadata;
          const commonDir = cwd === unrelated ? unrelated : metadata;
          return Effect.succeed(
            makeSuccessfulHandle(
              `${insideMetadata}\ntrue\n${worktreeRoot}\n${commonDir}\n${adminDir}\n`,
            ),
          );
        }
        if (command.args.includes("--git-common-dir")) {
          return Effect.succeed(makeSuccessfulHandle(`${metadata}\n`));
        }
        return Effect.die("unexpected Git command");
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(yield* driver.listWorktreePaths(checkout), [checkout]);
      probed.length = 0;
      assert.deepEqual(
        yield* driver.listWorktreePaths(checkout, (worktree) => worktree === checkout),
        [checkout],
      );
      assert.deepEqual(probed, [checkout]);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || !gitAtLeast(36))(
  "validates linked worktrees with newlines in their paths",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const linked = path.join(yield* makeTmpDir(), "linked\ncheckout");
      yield* git(cwd, ["worktree", "add", "--detach", linked]);
      assert.deepEqual(yield* driver.listWorktreePaths(cwd), [cwd, linked]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("reads worktrees from git that rejects worktree list -z", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Git before 2.36 has no `worktree list -z` and exits with a usage error.
      const oldGitSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          if (command.args.includes("worktree") && command.args.includes("-z")) {
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(129)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(129),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.encodeText(Stream.make("error: unknown switch `z'")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, oldGitSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      const worktreePath = NodeFS.realpathSync.native(yield* makeTmpDir());
      yield* git(cwd, ["worktree", "add", "-b", "feature/old-git", worktreePath]).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );

      const refs = yield* driver.listRefs({ cwd, refresh: true });
      const listedPath = refs.refs.find((ref) => ref.name === "feature/old-git")?.worktreePath;
      assert.equal(listedPath && NodeFS.realpathSync.native(listedPath), worktreePath);

      const paths = yield* driver.listWorktreePaths(cwd);
      assert.include(
        paths.map((listed) => NodeFS.realpathSync.native(listed)),
        worktreePath,
      );
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("lists worktrees when git worktree list output exceeds 1 MB", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const root = yield* makeTmpDir("git-worktrees-large-list-");
      const metadata = pathService.join(root, "metadata");
      const checkout = pathService.join(root, "checkout");
      const adminDir = pathService.join(metadata, "worktrees", "checkout");
      yield* fileSystem.makeDirectory(adminDir, { recursive: true });
      yield* fileSystem.makeDirectory(checkout, { recursive: true });
      yield* fileSystem.writeFileString(
        pathService.join(adminDir, "gitdir"),
        `${pathService.join(checkout, ".git")}\n`,
      );
      const paddingEntry = `worktree ${pathService.join(root, "p".repeat(200))}\0prunable gitdir file points to non-existent location`;
      const largeList = `${Array.from({ length: 5_000 }, () => paddingEntry).join("\0\0")}\0\0worktree ${checkout}\0detached\0\0`;
      assert.isAbove(Buffer.byteLength(largeList), 1_000_000);
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected a standard Git command");
        }
        if (command.args.includes("worktree")) {
          return Effect.succeed(makeSuccessfulHandle(largeList));
        }
        if (command.args.includes("--show-toplevel")) {
          return Effect.succeed(
            makeSuccessfulHandle(`false\ntrue\n${checkout}\n${metadata}\n${adminDir}\n`),
          );
        }
        if (command.args.includes("--git-common-dir")) {
          return Effect.succeed(makeSuccessfulHandle(`${metadata}\n`));
        }
        return Effect.die("unexpected Git command");
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(yield* driver.listWorktreePaths(checkout), [checkout]);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each([
  {
    name: "HTTPS credentials",
    stderr: "fatal: Authentication failed for",
    expected: "could not authenticate",
  },
  {
    name: "SSH credentials",
    stderr: "git@example.com: Permission denied (publickey).",
    expected: "could not authenticate",
  },
  {
    name: "disabled prompts",
    stderr: "fatal: could not read Username: terminal prompts disabled",
    expected: "could not authenticate",
  },
  {
    name: "DNS failure",
    stderr: "fatal: Could not resolve host: example.com",
    expected: "could not reach the remote",
  },
  {
    name: "connection failure",
    stderr: "ssh: connect to host example.com port 22: Connection refused",
    expected: "could not reach the remote",
  },
  {
    name: "missing remote",
    stderr: "remote: Repository not found.",
    expected: "could not access the remote repository",
  },
  {
    name: "invalid remote",
    stderr: "fatal: remote does not appear to be a git repository",
    expected: "could not access the remote repository",
  },
  {
    name: "reference lock",
    stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at abc but expected def",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "lock file",
    stderr: "fatal: Unable to create '/repo/.git/FETCH_HEAD.lock': File exists.",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "reference race on Git 2.53",
    stderr: "error: fetching ref refs/remotes/origin/main failed: incorrect old value provided",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "held reference lock on Git 2.53",
    stderr: "error: fetching ref refs/remotes/origin/main failed: reference already exists",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "broken local ref",
    stderr: "fatal: bad object refs/remotes/origin/dev 2",
    expected: "broken local ref",
  },
  {
    name: "unrelated remote chatter",
    stderr:
      "remote: Help: authentication failed, connection refused, cannot lock ref\nremote: unrelated service error",
    expected: "git fetch origin failed",
  },
  {
    name: "HTTPS DNS failure",
    stderr:
      "fatal: unable to access 'https://example.com/repo.git/': Could not resolve host: example.com",
    expected: "could not reach the remote",
  },
  {
    name: "unknown failure",
    stderr: "fatal: unexpected remote failure",
    expected: "git fetch origin failed",
  },
] as const)("reports $name during fetch without retaining remote output", (scenario) =>
  Effect.gen(function* () {
    const secret = "secret-fetch-token";
    const stderr = `${scenario.stderr}\nhttps://user:${secret}@example.com/private?token=${secret}`;
    const attempts = yield* Ref.make(0);
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (command.args[0] !== "fetch") return makeNonRepositoryHandle();
        assert.deepEqual(command.args, ["fetch", "--quiet", "--", "origin"]);
        assert.equal(command.options.env?.LANGUAGE, "C");
        assert.equal(command.options.env?.GIT_TERMINAL_PROMPT, "0");
        yield* Ref.update(attempts, (count) => count + 1);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(128) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make(secret)),
          stderr: Stream.encodeText(Stream.make(stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    const error = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
    assert.include(error.detail, scenario.expected);
    assert.equal(error.exitCode, 128);
    assert.equal(error.stderrLength, stderr.length);
    assert.equal(error.stdoutLength, secret.length);
    assert.notInclude(error.message, secret);
    assert.notInclude(yield* encodeGitCommandError(error), secret);
    assert.notProperty(error, "stderr");
    assert.notProperty(error, "args");
    assert.equal(yield* Ref.get(attempts), "attempts" in scenario ? scenario.attempts : 1);
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("retries a fetch that lost a ref update to another Git process", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const envs: Array<string> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (command.args[0] !== "fetch") return makeNonRepositoryHandle();
        const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
        envs.push(gitConfigKeys(command.options.env));
        if (attempt > 1) return makeSuccessfulHandle("");
        return ChildProcessSpawner.makeHandle({
          ...makeNonRepositoryHandle(),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          stderr: Stream.encodeText(
            Stream.make(
              "error: fetching ref refs/remotes/origin/main failed: incorrect old value provided",
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "main" });
    assert.equal(yield* Ref.get(attempts), 2);
    // The one rerun may reach a slow but live remote, so it must not keep the low-speed abort.
    assert.match(envs[0]!, /http\.lowSpeedLimit/i);
    assert.match(envs[0]!, /http\.lowSpeedTime/i);
    assert.notMatch(envs[1]!, /http\.lowSpeed/i);
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("bounds a worktree base fetch that stalls on a dead HTTPS socket", () =>
  Effect.gen(function* () {
    const fetches: Array<{ args: readonly unknown[]; env: Record<string, unknown> }> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (!command.args.includes("fetch")) return makeNonRepositoryHandle();
        fetches.push({ args: command.args, env: { ...command.options.env } });
        return makeSuccessfulHandle("");
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "main" });
    assert.lengthOf(fetches, 1);
    // Without a low-speed limit, curl waits on a stalled socket until the 5-minute command timeout.
    const settings = [...fetches[0]!.args, ...Object.values(fetches[0]!.env)]
      .map(String)
      .join("\n");
    assert.match(settings, /http\.lowSpeedLimit/i);
    assert.match(settings, /http\.lowSpeedTime/i);
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("retries a worktree base fetch once after a transient network stall", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const retried = yield* Deferred.make<string>();
    const finished = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (!command.args.includes("fetch")) return makeNonRepositoryHandle();
        const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
        if (attempt > 1) {
          return ChildProcessSpawner.makeHandle({
            ...makeSuccessfulHandle(""),
            exitCode: Deferred.succeed(retried, gitConfigKeys(command.options.env)).pipe(
              Effect.andThen(Deferred.await(finished)),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          });
        }
        return ChildProcessSpawner.makeHandle({
          ...makeNonRepositoryHandle(),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
          stderr: Stream.encodeText(
            Stream.make(
              "error: RPC failed; curl 28 Operation too slow. Less than 1000 bytes/sec transferred the last 30 seconds\nfatal: expected flush after ref listing",
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    const fetching = yield* driver
      .fetchRemote({ cwd, remoteName: "origin", refName: "main" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    // The rerun may be reaching a slow but live remote: no low-speed abort, the whole timeout.
    assert.notMatch(yield* Deferred.await(retried), /http\.lowSpeed/i);
    yield* TestClock.adjust("299 seconds");
    assert.isUndefined(fetching.pollUnsafe());
    yield* Deferred.succeed(finished, undefined);
    yield* Fiber.join(fetching);
    assert.equal(yield* Ref.get(attempts), 2);
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each([
  {
    name: "machine Git configuration",
    trustedConfig: [
      "system",
      "core.sshcommand",
      "global",
      'core.sshcommand\nowner-ssh -F "owner config"',
      "global",
      "ssh.variant\nssh",
    ],
    legacy: "legacy-ssh",
    expected: ['owner-ssh -F "owner config"', "ssh"],
  },
  {
    name: "inherited SSH overrides",
    trustedConfig: ["command", "core.sshcommand", "command", "ssh.variant"],
    inherited: ["environment-ssh", "ssh"],
    expected: ["environment-ssh", "ssh"],
  },
  {
    name: "legacy SSH executable path",
    trustedConfig: [],
    legacy: "ssh directory/client",
    expected: ["'ssh directory/client'", "auto"],
  },
  {
    name: "built-in SSH defaults",
    trustedConfig: [],
    expected: ["ssh", "auto"],
  },
  {
    name: "a selected valueless SSH setting",
    trustedConfig: ["global", "core.sshcommand\nconfigured-ssh", "command", "core.sshcommand"],
    expected: null,
  },
])("uses $name for background fetch and remote HEAD refresh", (scenario) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repository"]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);

      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const networkCommands: Array<ChildProcess.StandardCommand> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          if (command.args.includes("--show-scope")) {
            const config = [
              ...scenario.trustedConfig,
              "local",
              "core.sshcommand\nlocal-ssh",
              "worktree",
              "ssh.variant\nplink",
              "",
            ].join("\0");
            return Effect.succeed(makeSuccessfulHandle(config));
          }
          if (command.args.includes("ls-remote")) {
            networkCommands.push(command);
            return Effect.succeed(makeSuccessfulHandle(""));
          }
          if (command.args.includes("fetch")) {
            networkCommands.push(command);
            return Effect.succeed(makeSuccessfulHandle(""));
          }
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const hostEnv = yield* HostProcess.Environment;
      yield* Effect.gen(function* () {
        yield* driver.statusDetailsRemote(cwd);
        yield* driver.fetchRemote({ cwd, remoteName: "origin" });
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...hostEnv,
          GIT_SSH_COMMAND: scenario.inherited?.[0],
          GIT_SSH: scenario.legacy,
          GIT_SSH_VARIANT: scenario.inherited?.[1],
        }),
      );

      assert.deepEqual(
        networkCommands.map((command) =>
          command.args.includes("ls-remote") ? "ls-remote" : "fetch",
        ),
        scenario.expected === null
          ? ["fetch", "ls-remote"]
          : ["fetch", "ls-remote", "fetch", "ls-remote"],
      );
      if (scenario.expected !== null) {
        for (const command of networkCommands.slice(0, 2)) {
          assert.equal(command.options.env?.GIT_SSH_COMMAND, scenario.expected[0]);
          assert.equal(command.options.env?.GIT_SSH_VARIANT, scenario.expected[1]);
        }
      }
      for (const command of networkCommands.slice(-2)) {
        assert.equal(command.options.env?.GIT_SSH_COMMAND, scenario.inherited?.[0]);
        assert.equal(command.options.env?.GIT_SSH_VARIANT, scenario.inherited?.[1]);
      }
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("does not fetch for status when the automatic fetch interval is zero", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fetches: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command) && command.args.includes("fetch")) {
          fetches.push(command.args.map(String));
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(VcsAutomaticFetchInterval, Effect.succeed(Duration.zero)),
      );
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "--set-upstream", "origin", initialBranch]);

      yield* driver.statusDetails(cwd);
      const status = yield* driver.statusDetailsRemote(cwd);

      assert.equal(status.upstreamRef, `origin/${initialBranch}`);
      assert.deepStrictEqual(fetches, []);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("lets a worktree checkout that is still working run past five minutes", () =>
  Effect.gen(function* () {
    const checkoutStarted = yield* Deferred.make<void>();
    const checkoutFinished = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (!command.args.includes("worktree") || command.args.includes("-h"))
          return makeSuccessfulHandle("");
        yield* Deferred.succeed(checkoutStarted, undefined);
        return ChildProcessSpawner.makeHandle({
          ...makeSuccessfulHandle(""),
          exitCode: Deferred.await(checkoutFinished).pipe(
            Effect.as(ChildProcessSpawner.ExitCode(0)),
          ),
          stderr: Stream.encodeText(
            Stream.concat(
              Stream.make("Updating files:  40% (49052/122629)\n"),
              Stream.fromEffect(
                Deferred.await(checkoutFinished).pipe(
                  Effect.as("Updating files: 100% (122629/122629), done.\n"),
                ),
              ),
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const path = yield* Path.Path;
    const cwd = yield* makeTmpDir();
    const worktreePath = path.join(cwd, "worktree");

    const creation = yield* driver
      .createWorktree({ cwd, refName: "main", newRefName: "t3/slow-checkout", path: worktreePath })
      .pipe(Effect.forkChild);
    yield* Deferred.await(checkoutStarted);
    yield* TestClock.adjust("6 minutes");
    yield* Deferred.succeed(checkoutFinished, undefined);

    const result = yield* Fiber.join(creation);
    assert.equal(result.worktree.path, worktreePath);
    assert.equal(result.worktree.refName, "t3/slow-checkout");
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("cancels a slow submodule checkout without reporting best-effort success", () =>
  Effect.gen(function* () {
    const updateStarted = yield* Deferred.make<void>();
    const updateStopped = yield* Deferred.make<void>();
    const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
    const claimed = yield* Ref.make<string | null>(null);
    const spawner = ChildProcessSpawner.make((command) => {
      if (
        ChildProcess.isStandardCommand(command) &&
        command.args[0] === "submodule" &&
        command.args[1] === "update"
      ) {
        return Effect.acquireRelease(
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              exitCode: Deferred.succeed(updateStarted, undefined).pipe(
                Effect.andThen(Effect.never),
              ),
            }),
          ),
          () => Deferred.succeed(updateStopped, undefined),
        );
      }
      return Effect.succeed(
        makeSuccessfulHandle(
          ChildProcess.isStandardCommand(command) && command.args[0] === "ls-tree"
            ? "100644 blob 0000000000000000000000000000000000000000\t.gitmodules\0"
            : "",
        ),
      );
    });
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    const path = yield* Path.Path;
    const worktreePath = path.join(cwd, "worktree");
    yield* writeTextFile(worktreePath, ".gitmodules", "");
    const creation = yield* driver
      .createWorktree(
        { cwd, refName: "main", newRefName: "bugfix/cancel-submodules", path: worktreePath },
        {
          progress: {
            onWorktreeClaimed: (value) => Ref.set(claimed, value),
            onSubmodulesFinished: (result) => Ref.update(finished, (items) => [...items, result]),
          },
        },
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(updateStarted);
    yield* TestClock.adjust("6 minutes");
    yield* Fiber.interrupt(creation);
    const exit = yield* Fiber.await(creation);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isTrue(yield* Deferred.isDone(updateStopped));
    assert.equal(yield* Ref.get(claimed), worktreePath);
    assert.isEmpty(yield* Ref.get(finished));
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

// regression: #18537 the fetch before creating a worktree outgrew the 30s default
it.effect.each(["healthy", "hung"] as const)("bounds a %s remote fetch at five minutes", (fetch) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.succeed(
        ChildProcess.isStandardCommand(command) && command.args[0] === "fetch"
          ? ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              exitCode: Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finished)),
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            })
          : makeNonRepositoryHandle(),
      ),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const fetching = yield* driver
      .fetchRemote({ cwd: yield* makeTmpDir(), remoteName: "origin" })
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(started);
    yield* TestClock.adjust("31 seconds");
    if (fetch === "healthy") yield* Deferred.succeed(finished, undefined);
    else {
      yield* TestClock.adjust("268 seconds");
      assert.isUndefined(fetching.pollUnsafe());
      yield* TestClock.adjust("1 second");
    }

    const result = yield* Fiber.join(fetching);
    assert.equal(
      Result.isFailure(result) ? result.failure.detail : "fetched",
      fetch === "healthy" ? "fetched" : "Git command timed out.",
    );
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

describe("rejected git refs", () => {
  const remoteUrl = "https://user:token-123@git.example.invalid/org/secret-repo.git";
  const failedPush = `error: failed to push some refs to '${remoteUrl}'`;
  const leakedText = [
    "token-123",
    "secret-repo",
    "git.example.invalid",
    "private-branch",
    "workflow scope",
  ];

  const failWith = (stderr: string) => {
    const spawner = ChildProcessSpawner.make(() => Effect.succeed(makeFailedHandle(stderr)));
    const layer = GitVcsDriver.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provideMerge(
        Layer.merge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      return yield* driver
        .execute({
          operation: "GitVcsDriver.test.rejectedRef",
          cwd: "/repo",
          args: ["push", "origin", "HEAD"],
        })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(layer));
  };

  it.effect.each([
    {
      label: "a ref the remote refused",
      stderr: [
        "remote: Unable to determine if workflow can be created; workflow scope may be required.",
        `To ${remoteUrl}`,
        " ! [remote rejected] private-branch -> private-branch (workflow scope may be required.)",
        failedPush,
      ],
      reason: "push_rejected_by_remote" as const,
      detail: "The remote rejected the push.",
    },
    {
      label: "a non-fast-forward push",
      stderr: [
        `To ${remoteUrl}`,
        " ! [rejected]        private-branch -> private-branch (non-fast-forward)",
        failedPush,
      ],
      reason: "push_rejected_non_fast_forward" as const,
      detail: "Pull or rebase",
    },
    {
      label: "a non-fast-forward push with color forced on",
      stderr: [
        `To ${remoteUrl}`,
        " ! [rejected]        private-branch -> private-branch (non-fast-forward)",
        `\u001b[31m${failedPush}`,
        "\u001b[m\u001b[33mhint: Updates were rejected because a pushed branch tip is behind its remote\u001b[m",
      ],
      reason: "push_rejected_non_fast_forward" as const,
      detail: "Pull or rebase",
    },
  ])("names $label without quoting stderr", ({ stderr, reason, detail }) =>
    Effect.gen(function* () {
      const error = yield* failWith(stderr.join("\n"));

      assert.deepInclude(error, { reason });
      assert.include(error.detail, detail);
      for (const text of leakedText) assert.notInclude(error.message, text);
    }),
  );

  // A fetch into a diverged local branch prints the same rejected line, but
  // never "failed to push some refs".
  it.effect("leaves a rejected fetch unclassified", () =>
    Effect.gen(function* () {
      const error = yield* failWith(
        [`From ${remoteUrl}`, " ! [rejected]        main       -> side  (non-fast-forward)"].join(
          "\n",
        ),
      );

      assert.equal(error.reason, undefined);
      assert.equal(error.detail, "Git command exited with a non-zero status.");
    }),
  );
});

it.layer(layerTest)("GitVcsDriver core integration", (it) => {
  // regression: #26577 a timed-out git that outlives its timeout holds a process permit
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "kills a timed-out git command that ignores SIGTERM",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const markerPath = pathService.join(yield* makeTmpDir(), "outlived-timeout");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const trapped = yield* Deferred.make<void>();

        const command = yield* driver
          .execute({
            operation: "GitVcsDriver.test.ignoresSigterm",
            cwd,
            args: [
              "-c",
              `alias.hang=!trap '' TERM; echo trapped; sleep 3; touch '${markerPath}'`,
              "hang",
            ],
            progress: {
              onStdoutLine: (line) =>
                line === "trapped" ? Deferred.succeed(trapped, undefined) : Effect.void,
            },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(trapped);
        // The driver's timeout ends a command the same way: by interrupting it.
        yield* Fiber.interrupt(command);

        assert.isFalse(
          yield* fileSystem.exists(markerPath),
          "the timed-out git command kept running until it finished on its own",
        );
      }),
  );

  it.effect("keeps large change sets available for status and commit preparation", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["config", "user.email", "test@test.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      // Selected paths add up to more than Linux's default 2 MiB argument limit.
      const dir = "d".repeat(200);
      yield* fs.makeDirectory(path.join(cwd, dir));
      const files = Array.from(
        { length: 6_000 },
        (_, index) => `${dir}/file-${String(index).padStart(5, "0")}-${"x".repeat(160)}.txt`,
      );
      yield* Effect.forEach(files, (file) => fs.writeFileString(path.join(cwd, file), "before\n"), {
        concurrency: 16,
        discard: true,
      });
      yield* git(cwd, ["add", "."]);
      const unborn = yield* driver.statusDetailsLocal(cwd);
      assert.lengthOf(unborn.workingTree.files, files.length);
      assert.equal(unborn.workingTree.insertions, files.length);
      const initial = yield* driver.commit(cwd, "initial", "");
      assert.match(initial.commitSha, /^[a-f0-9]{40}$/);
      assert.isFalse((yield* driver.statusDetailsLocal(cwd)).hasWorkingTreeChanges);
      yield* Effect.forEach(files, (file) => fs.writeFileString(path.join(cwd, file), "after\n"), {
        concurrency: 16,
        discard: true,
      });
      const status = yield* driver.statusDetailsLocal(cwd);
      assert.isTrue(status.hasWorkingTreeChanges);
      assert.lengthOf(status.workingTree.files, files.length);
      assert.equal(status.workingTree.insertions, files.length);
      assert.equal(status.workingTree.deletions, files.length);
      const context = yield* driver.prepareCommitContext(cwd, undefined, { includePatch: false });
      assert.isNotNull(context);
      assert.isAbove(context!.stagedSummary.length, 1_000_000);
      assert.lengthOf(context!.stagedSummary.split("\n"), files.length);
      const selected = files.slice(1);
      yield* driver.commit(cwd, "selected", "", { stage: { filePaths: selected } });
      assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "selected");
      assert.equal(yield* git(cwd, ["status", "--porcelain"]), `M ${files[0]}`);
    }),
  );
  describe("structured errors", () => {
    it.effect("does not retain git arguments or stderr in command failures", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });

        const secret = "secret-token-value";
        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.redactedFailure",
            cwd,
            args: ["status", `--unknown-option=${secret}`],
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.redactedFailure",
          command: "git",
          argumentCount: 2,
          cwd,
        });
        assert.isNumber(error.exitCode);
        assert.isAbove(error.stderrLength ?? 0, 0);
        assert.notInclude(error.detail, secret);
        assert.notInclude(error.message, secret);
        assert.notProperty(error, "args");
        assert.notProperty(error, "stderr");
        assert.notProperty(error, "reason");
      }),
    );

    it.effect("fails with a GitCommandError when spawn throws", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        // Over the OS argument limit, Node's spawn throws E2BIG synchronously.
        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.spawnThrow",
            cwd,
            args: ["status", "x".repeat(4 * 1024 * 1024)],
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.spawnThrow",
          detail: "Failed to spawn Git process.",
        });
      }),
    );

    // regression: #8645 name the cause of a failed git command
    it.effect("names the branch conflict behind a failed worktree add", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "repo");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        const firstWorktree = pathService.join(parent, "first");
        yield* git(cwd, ["worktree", "add", firstWorktree, "-b", "shared-branch"]);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.worktreeAddConflict",
            cwd,
            args: ["worktree", "add", pathService.join(parent, "second"), "shared-branch"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.worktreeAddConflict",
          reason: "branch_checked_out_in_worktree",
        });
        assert.include(error.message, "(branch_checked_out_in_worktree)");
        assert.notInclude(error.message, firstWorktree);
      }),
    );

    // regression: #8645 name the cause of a failed git command
    it.effect("names a missing repository behind a failed command", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.notARepository",
            cwd,
            args: ["rev-parse", "--abbrev-ref", "HEAD"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.notARepository",
          reason: "not_a_repository",
        });
        assert.include(error.message, "(not_a_repository)");
      }),
    );

    it.effect.each([
      { action: "worktree add", detail: "git worktree add failed" },
      { action: "worktree add -b", detail: "git branch failed" },
      { action: "switch", detail: "git checkout failed" },
    ])(
      "reports a missing ref during $action with stable, redacted diagnostics",
      ({ action, detail }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const path = yield* Path.Path;
          const refName = "private/deleted-base";
          const locales: Array<CommandLine.Word | undefined> = [];
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) => {
            if (
              ChildProcess.isStandardCommand(command) &&
              !command.args.includes("-h") &&
              (command.args.includes("worktree") ||
                command.args[0] === "branch" ||
                command.args[0] === "checkout")
            ) {
              locales.push(command.options.env?.LANGUAGE);
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const error =
            action === "switch"
              ? yield* driver.switchRef({ cwd, refName }).pipe(Effect.flip)
              : yield* driver
                  .createWorktree({
                    cwd,
                    refName,
                    ...(action === "worktree add -b" ? { newRefName: "t2/new-thread" } : {}),
                    path: path.join(cwd, "worktree"),
                  })
                  .pipe(Effect.flip);

          assert.deepInclude(error, { _tag: "GitCommandError", detail, reason: "ref_not_found" });
          assert.include(error.message, `${detail} (ref_not_found)`);
          assert.notInclude(error.message, refName);
          assert.notInclude(yield* encodeGitCommandError(error), refName);
          assert.deepEqual(locales, ["C"]);
          assert.notProperty(error, "stderr");
          assert.notProperty(error, "args");
        }),
    );

    it.effect("explains a non-fast-forward push from a host with a translated Git", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        const other = yield* makeTmpDir("git-other-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "--set-upstream", "origin", initialBranch]);
        yield* git(other, ["clone", "--branch", initialBranch, remote, "."]);
        yield* git(other, [
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=T",
          "commit",
          "--allow-empty",
          "-m",
          "remote",
        ]);
        yield* git(other, ["push", "origin", initialBranch]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "local"]);
        const locales: Array<CommandLine.Word | undefined> = [];
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("push")) {
            locales.push(command.options.env?.LANGUAGE);
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const hostEnv = yield* HostProcess.Environment;

        const error = yield* driver
          .pushCurrentBranch(cwd, null)
          .pipe(
            Effect.provideService(HostProcess.Environment, { ...hostEnv, LANGUAGE: "de" }),
            Effect.flip,
          );

        assert.equal(error.reason, "push_rejected_non_fast_forward");
        assert.isNotEmpty(locales);
        for (const locale of locales) assert.equal(locale, "C");
      }),
    );

    it.effect("lets a slow remote branch checkout finish without blocking config writes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature"]);
        yield* git(cwd, ["fetch", "origin"]);
        const checkoutStarted = yield* Deferred.make<void>();
        const releaseCheckout = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Holds the real checkout open like a slow LFS smudge filter would.
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "checkout") {
              return handle;
            }
            yield* Deferred.succeed(checkoutStarted, undefined);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Deferred.await(releaseCheckout).pipe(Effect.andThen(handle.exitCode)),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        const switching = yield* driver
          .switchRef({ cwd, refName: "origin/feature" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(checkoutStarted);
        yield* TestClock.adjust("60 seconds");
        yield* driver.createRef({ cwd, refName: "other" });
        yield* Deferred.succeed(releaseCheckout, undefined);

        const result = yield* Fiber.join(switching);
        assert.equal(result.refName, "feature");
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
          "origin/feature",
        );
      }),
    );

    it.effect(
      "switches a remote ref to its tracking branch when a tag shares the branch name",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/v1.2"]);
          yield* git(cwd, ["fetch", "origin"]);
          yield* git(cwd, ["branch", "--track", "v1.2", "origin/v1.2"]);
          yield* git(cwd, ["tag", "v1.2"]);
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);

          const result = yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
            cwd,
            refName: "origin/v1.2",
          });

          assert.equal(result.refName, "v1.2");
          assert.equal(yield* git(cwd, ["symbolic-ref", "HEAD"]), "refs/heads/v1.2");
        }),
    );

    it.effect.each([
      // Git cannot tell a missing revision from a missing file in these.
      { label: "an argument that may be a path", args: ["log", "-1", "missing"] },
      {
        label: "a pathspec worded like a diagnostic",
        args: ["checkout", "HEAD", "--", "fatal: invalid reference: missing"],
      },
      // The tag exists; it names a tree, which git reports in the same words.
      {
        label: "a worktree from a non-commit",
        args: ["worktree", "add", "tree-worktree", "tree-tag"],
      },
    ])("leaves $label unclassified rather than calling it a missing ref", ({ args }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        if (args.includes("tree-tag")) {
          yield* git(cwd, ["tag", "tree-tag", "HEAD^{tree}"]);
        }

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.ambiguousMissingName",
            cwd,
            args,
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.notProperty(error, "reason");
      }),
    );

    it.effect.each([
      {
        label: "a refused key",
        sshMessage: "git@example.invalid: Permission denied (publickey).",
        expectedReason: "authentication_failed" as const,
        expectedText: "(authentication_failed)",
      },
      {
        label: "a refused key among several methods",
        sshMessage: "git@example.invalid: Permission denied (publickey,password).",
        expectedReason: "authentication_failed" as const,
        expectedText: "(authentication_failed)",
      },
      {
        label: "a refused keyboard-interactive attempt",
        sshMessage: "git@example.invalid: Permission denied (keyboard-interactive).",
        expectedReason: "authentication_failed" as const,
        expectedText: "(authentication_failed)",
      },
      {
        label: "a rejected password",
        sshMessage: "Permission denied, please try again.",
        expectedReason: "authentication_failed" as const,
        expectedText: "(authentication_failed)",
      },
      {
        label: "an untrusted host key",
        sshMessage: "Host key verification failed.",
        expectedReason: "host_key_unverified" as const,
        expectedText: "(host_key_unverified)",
      },
    ])(
      "names $label rather than an unreachable remote",
      ({ sshMessage, expectedReason, expectedText }) =>
        Effect.gen(function* () {
          const parent = yield* makeTmpDir();
          const pathService = yield* Path.Path;
          const cwd = pathService.join(parent, "repo");
          const fileSystem = yield* FileSystem.FileSystem;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* fileSystem.makeDirectory(cwd);
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["remote", "add", "origin", "git@example.invalid:owner/repo.git"]);
          const fakeSsh = pathService.join(parent, "fake-ssh");
          yield* writeTextFile(
            parent,
            "fake-ssh",
            `#!/bin/sh\necho "${sshMessage}" >&2\nexit 255\n`,
          );
          yield* fileSystem.chmod(fakeSsh, 0o755);

          const error = yield* driver
            .execute({
              operation: "GitVcsDriver.test.sshRefusal",
              cwd,
              args: ["fetch", "origin"],
              env: { LC_ALL: "C", GIT_SSH_COMMAND: fakeSsh },
            })
            .pipe(Effect.flip);

          assert.deepInclude(error, { reason: expectedReason });
          assert.include(error.message, expectedText);
        }),
    );

    it.effect("does not read a filesystem permission error as an ssh refusal", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "repo");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* fileSystem.makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", "git@example.invalid:owner/repo.git"]);
        const fakeSsh = pathService.join(parent, "fake-ssh");
        yield* writeTextFile(
          parent,
          "fake-ssh",
          '#!/bin/sh\necho "fatal: cannot open backup file: Permission denied (os error 13)" >&2\nexit 255\n',
        );
        yield* fileSystem.chmod(fakeSsh, 0o755);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.osPermission",
            cwd,
            args: ["fetch", "origin"],
            env: { LC_ALL: "C", GIT_SSH_COMMAND: fakeSsh },
          })
          .pipe(Effect.flip);

        assert.notInclude(error.message, "(authentication_failed)");
      }),
    );

    it.effect("reads a hook-declined push from git's rejection line, not the hook's output", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const remote = pathService.join(parent, "origin.git");
        const cwd = pathService.join(parent, "work");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* fileSystem.makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["init", "--bare", remote]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        const preReceive = pathService.join(remote, "hooks", "pre-receive");
        yield* writeTextFile(
          remote,
          "hooks/pre-receive",
          '#!/bin/sh\necho "authentication failed" >&2\necho "Permission denied (publickey)." >&2\necho "Host key verification failed." >&2\nexit 1\n',
        );
        yield* fileSystem.chmod(preReceive, 0o755);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.remoteHookOutput",
            cwd,
            args: ["push", "origin", "HEAD"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, { reason: "push_rejected_by_remote" });
        assert.notInclude(error.message, "(authentication_failed)");
      }),
    );

    it.effect("leaves a tag collision unclassified rather than calling it a path", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["tag", "v1"]);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.tagCollision",
            cwd,
            args: ["tag", "v1"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.notProperty(error, "reason");
        assert.notInclude(error.message, "(path_already_exists)");
      }),
    );

    it.effect("keeps line callbacks flowing past the output cap when asked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const lines: Array<string> = [];
        const result = yield* driver.execute({
          operation: "GitVcsDriver.test.callbacksPastCap",
          cwd,
          args: [
            "-c",
            'alias.spew=!for i in $(seq 1 128); do printf "é%03d\\n" $i >&2; done; echo fatal: last line >&2',
            "spew",
          ],
          maxOutputBytes: 512,
          appendTruncationMarker: true,
          keepLineCallbacksAfterTruncation: true,
          progress: { onStderrLine: (line) => Effect.sync(() => void lines.push(line)) },
        });

        assert.isTrue(result.stderrTruncated);
        assert.isAtMost(result.stderr.length, 600);
        assert.equal(lines.length, 129);
        assert.equal(lines[0], "é001");
        assert.equal(lines[127], "é128");
        assert.equal(lines.at(-1), "fatal: last line");
        assert.isFalse(lines.some((line) => line.includes("\uFFFD")));
      }),
    );

    it.effect("recovers a structurally identified missing cwd as a non-repository", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "missing");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const [localStatus, remoteStatus, refs] = yield* Effect.all([
          driver.statusDetails(cwd),
          driver.statusDetailsRemote(cwd, { refreshUpstream: false }),
          driver.listRefs({ cwd }),
        ]);

        assert.equal(localStatus.isRepo, false);
        assert.equal(remoteStatus.isRepo, false);
        assert.equal(refs.isRepo, false);
        assert.deepStrictEqual(refs.refs, []);
      }),
    );
  });

  describe("review diff previews", () => {
    it.effect("diffs a root commit against the empty tree but rejects a shallow boundary", () =>
      Effect.gen(function* () {
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(upstream);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // Git for Windows rejects the null device as a path, so use an empty file.
        const emptyDir = yield* makeTmpDir("git-vcs-driver-empty-");
        yield* writeTextFile(emptyDir, "empty", "");
        const emptyFile = NodePath.join(emptyDir, "empty");
        const emptyTree = yield* git(upstream, ["hash-object", "-t", "tree", emptyFile]);
        const root = yield* git(upstream, ["rev-parse", "HEAD"]);
        const rootSource = (yield* driver.getReviewDiffPreview({ cwd: upstream, commitSha: root }))
          .sources[0]!;
        assert.equal(rootSource.baseRef, emptyTree);
        assert.include(rootSource.diff, "+# test");
        const rootMetadata = (yield* driver.getReviewDiffPreview({
          cwd: upstream,
          commitSha: root,
          metadataOnly: true,
        })).sources[0]!;
        assert.deepStrictEqual(rootMetadata.files, rootSource.files);
        assert.isTrue(rootMetadata.patchesDeferred);
        assert.isEmpty(rootMetadata.diff);
        const blob = yield* git(upstream, ["rev-parse", "HEAD:README.md"]);
        for (const commitSha of [blob, "0".repeat(40)]) {
          const error = yield* driver
            .getReviewDiffPreview({ cwd: upstream, commitSha })
            .pipe(Effect.flip);
          assert.include(error.detail, "no longer available");
        }

        yield* writeTextFile(upstream, "README.md", "# boundary\n");
        yield* git(upstream, ["commit", "-am", "boundary"]);
        const sha = yield* git(upstream, ["rev-parse", "HEAD"]);
        const cwd = yield* makeTmpDir();
        yield* git(upstream, ["clone", "--depth=1", NodeURL.pathToFileURL(upstream).href, cwd], {
          GIT_CONFIG_GLOBAL: emptyFile,
          GIT_CONFIG_NOSYSTEM: "1",
        });
        assert.equal(yield* git(cwd, ["rev-parse", "--is-shallow-repository"]), "true");
        for (const request of [
          driver.getReviewDiffPreview({ cwd, commitSha: sha }),
          driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              sourceKind: "commit",
              changeType: "new",
              headRef: sha,
              baseRef: emptyTree,
            }),
          ),
        ]) {
          const error = yield* Effect.asVoid<unknown, GitCommandError, never>(request).pipe(
            Effect.flip,
          );
          assert.include(error.detail, "parent");
        }
      }),
    );

    it.effect("lists the branch's commits newest first, at most 100, and flags the rest", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/commits"]);
        const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* gitWithStdin(
          cwd,
          ["fast-import", "--quiet"],
          Array.from({ length: 102 }, (_, index) => {
            const message = `feature ${index}`;
            return [
              "commit refs/heads/feature/commits",
              `committer Test <test@test.com> ${1_700_000_000 + index} +0000`,
              `data ${Buffer.byteLength(message)}`,
              message,
              ...(index === 0 ? [`from ${parent}`] : []),
              "",
            ].join("\n");
          }).join(""),
        );

        const result = yield* driver.getReviewBranchCommits({ cwd, baseRef: initialBranch });
        assert.strictEqual(result.truncated, true);
        assert.strictEqual(result.commits.length, 100);
        assert.strictEqual(result.commits[0]?.sha, yield* git(cwd, ["rev-parse", "HEAD"]));
        assert.deepStrictEqual(
          [result.commits[0]?.subject, result.commits[99]?.subject],
          ["feature 101", "feature 2"],
        );
      }),
    );

    it.effect("cuts a long commit subject before a flag that straddles the limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/flag-subject"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", `${"a".repeat(298)}🇺🇸 tail`]);

        const result = yield* driver.getReviewBranchCommits({ cwd, baseRef: initialBranch });
        assert.strictEqual(result.commits[0]?.subject, "a".repeat(298));
      }),
    );

    it.effect("reads commit subjects as UTF-8 whatever the log output encoding", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/latin1-log"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "café"]);
        yield* git(cwd, ["config", "i18n.logOutputEncoding", "ISO-8859-1"]);

        const result = yield* driver.getReviewBranchCommits({ cwd, baseRef: initialBranch });
        assert.strictEqual(result.commits[0]?.subject, "café");
      }),
    );

    it.effect("previews one selected commit, a merge against its first parent", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/merge-preview"]);
        yield* git(cwd, ["checkout", "-b", "feature/side"]);
        yield* writeTextFile(cwd, "README.md", "# side commit\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "side change"]);
        yield* git(cwd, ["checkout", "feature/merge-preview"]);
        yield* writeTextFile(cwd, "feature.txt", "feature commit\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature change"]);
        const firstParent = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["merge", "--no-ff", "--no-edit", "feature/side"]);
        const mergeSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["checkout", "-b", "feature/elsewhere", initialBranch]);
        yield* writeTextFile(cwd, "elsewhere.txt", "elsewhere\n");
        yield* git(cwd, ["add", "elsewhere.txt"]);
        yield* git(cwd, ["commit", "-m", "elsewhere change"]);
        const elsewhereSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["checkout", "feature/merge-preview"]);
        yield* writeTextFile(cwd, "README.md", "# dirty tree\n");

        const elsewhere = yield* driver.getReviewDiffPreview({ cwd, commitSha: elsewhereSha });
        assert.deepStrictEqual(
          elsewhere.sources
            .find((candidate) => candidate.kind === "commit")
            ?.files?.map((file) => file.path),
          ["elsewhere.txt"],
        );

        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          commitSha: mergeSha,
        });
        const source = preview.sources.find((candidate) => candidate.kind === "commit")!;
        assert.strictEqual(source.baseRef, firstParent);
        assert.strictEqual(source.headRef, mergeSha);
        assert.deepStrictEqual(
          source.files?.map((file) => file.path),
          ["README.md"],
        );
        assert.include(source.diff, "+# side commit");
        assert.notInclude(source.diff, "dirty tree");
        assert.notInclude(source.diff, "feature.txt");

        const patch = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          commitSha: mergeSha,
          file: { path: "README.md", previousPath: null, sourceKind: "commit" },
        });
        assert.include(
          patch.sources.find((candidate) => candidate.kind === "commit")!.diff,
          "+# side commit",
        );
        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, {
            sourceKind: "commit",
            baseRef: source.baseRef,
            headRef: source.headRef,
          }),
        );
        assert.deepStrictEqual(contents, {
          oldContents: "# test\n",
          newContents: "# side commit\n",
        });
      }),
    );

    it.effect("loads repository-relative files from nested directories and aliases", () =>
      Effect.gen(function* () {
        const directory = yield* makeTmpDir();
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const platform = yield* HostProcess.Platform;
        const cwd = path.join(directory, platform === "win32" ? "repository" : "repository\n ");
        yield* fileSystem.makeDirectory(cwd);
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature/nested"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "committed\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "nested file"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "changed\n");
        yield* writeTextFile(cwd, "untracked.txt", "new\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const nestedCwd = path.join(cwd, "nested");
        const clone = path.join(nestedCwd, "clone");
        yield* fileSystem.makeDirectory(clone);
        yield* initRepoWithCommit(clone);
        const projectDirectories = [nestedCwd];
        if (symlinksSupported) {
          const alias = path.join(directory, "alias");
          yield* fileSystem.symlink(nestedCwd, alias);
          projectDirectories.push(alias);
        }
        for (const projectDirectory of projectDirectories) {
          const preview = yield* driver.getReviewDiffPreview({
            cwd: projectDirectory,
            baseRef: initialBranch,
          });
          assert.equal(
            preview.sources.find((source) => source.kind === "working-tree")!.files!.length,
            3,
          );
          for (const source of preview.sources) {
            for (const file of source.files ?? []) {
              const scoped = yield* driver.getReviewDiffPreview({
                cwd: projectDirectory,
                baseRef: initialBranch,
                file: {
                  path: file.path,
                  previousPath: file.previousPath,
                  sourceKind: source.kind,
                  ...(file.changeType ? { changeType: file.changeType } : {}),
                },
              });
              const patch = scoped.sources.find((item) => item.kind === source.kind)!;
              assert.deepStrictEqual(patch.files, [file]);
              assert.include(patch.diff, `b/${file.path}`);
            }
          }
        }
      }),
    );

    // POSIX fails the exit code on the signal; Windows' taskkill /F exits 1.
    it.effect.each(["signal", "taskkill"] as const)(
      "reads only a stopped bounded patch when untracked files are over budget (%s)",
      (killedExit) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "README.md", "# tracked change\n");
          const untracked = Array.from({ length: 5001 }, (_, index) => `u-${index}.txt\0`).join("");
          const chunk = new TextEncoder().encode(`+${"x".repeat(1023)}`);
          const patchChunks = 1024;
          let emittedPatchChunks = 0;
          let patchKilled = false;
          let numstatReads = 0;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              if (command.args.includes("--numstat")) numstatReads += 1;
              if (command.args.includes("ls-files") && command.args.includes("--others")) {
                return Effect.succeed(makeSuccessfulHandle(untracked));
              }
              if (command.args.includes("--patch")) {
                return Effect.succeed(
                  ChildProcessSpawner.makeHandle({
                    ...makeSuccessfulHandle(""),
                    exitCode: Effect.suspend(() =>
                      patchKilled && killedExit === "taskkill"
                        ? Effect.succeed(ChildProcessSpawner.ExitCode(1))
                        : patchKilled
                          ? Effect.fail(
                              PlatformError.systemError({
                                _tag: "Unknown",
                                module: "ChildProcess",
                                method: "exitCode",
                              }),
                            )
                          : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                    ),
                    kill: () =>
                      Effect.sync(() => {
                        patchKilled = true;
                      }),
                    // One chunk per pull, like a pipe, until killed or out of output.
                    stdout: Stream.fromEffectRepeat(
                      Effect.sync(() => {
                        emittedPatchChunks += 1;
                        return chunk;
                      }),
                    ).pipe(
                      Stream.takeWhile(() => !patchKilled && emittedPatchChunks <= patchChunks),
                    ),
                  }),
                );
              }
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            metadataOnly: true,
            sourceKind: "working-tree",
          });

          // The file list stays honestly unknown, with the bounded patch in its place.
          const source = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.isUndefined(source.files);
          assert.isUndefined(source.patchesDeferred);
          assert.isTrue(source.truncated);
          assert.isUndefined(preview.incomplete);
          assert.isAbove(source.diff.length, 0);
          assert.isAtMost(source.diff.length, 120_000 + 64);
          // Statistics the partial preview drops are not read, and Git stops at the cap.
          assert.equal(numstatReads, 0);
          assert.isTrue(patchKilled);
          assert.isBelow(emittedPatchChunks, patchChunks);
        }),
    );

    it.effect(
      "lists untracked files for a file the preview called tracked only when it is not",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "tracked.txt", "one\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "tracked"]);
          yield* writeTextFile(cwd, "tracked.txt", "two\n");
          yield* writeTextFile(cwd, "README.md", "dirty\n");
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          let listings = 0;
          const spawner = ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command) && command.args.includes("--others")) {
              listings++;
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const read = (path: string, changeType?: "change") =>
            driver
              .getReviewDiffPreview({
                cwd,
                file: {
                  path,
                  previousPath: null,
                  sourceKind: "working-tree",
                  ...(changeType ? { changeType } : {}),
                },
              })
              .pipe(Effect.map((preview) => preview.sources[0]!));

          const tracked = yield* read("tracked.txt", "change");
          assert.include(tracked.diff, "+two");
          assert.equal(listings, 0);

          // A stale hint: the file left the index after the preview listed it.
          yield* git(cwd, ["rm", "--cached", "-q", "README.md"]);
          const stale = yield* read("README.md", "change");
          assert.equal(listings, 1);
          assert.deepStrictEqual(stale, yield* read("README.md"));
        }),
    );

    it.effect("rejects a file selector for a different source than the request", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "dirty\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const file = { path: "README.md", previousPath: null };

        for (const [sourceKind, fileKind] of [
          ["working-tree", "branch-range"],
          ["branch-range", "working-tree"],
        ] as const) {
          const conflict = yield* driver
            .getReviewDiffPreview({ cwd, sourceKind, file: { ...file, sourceKind: fileKind } })
            .pipe(Effect.flip);
          assert.equal(conflict.operation, "GitVcsDriver.getReviewDiffPreview");
          assert.equal(conflict.detail, "Review source selectors must agree.");
        }
      }),
    );

    it.effect("reads complete tracked and untracked manifests beyond 1 MB", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const mergeBase = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "untracked.txt", "untracked content\n");
        const paths = Array.from({ length: 5000 }, (_, index) => `${"a".repeat(220)}-${index}.txt`);
        const stats = paths.map((path) => `1\t0\t${path}\0`).join("");
        const untracked = [...paths, "untracked.txt"].join("\0") + "\0";
        assert.isAbove(stats.length, 1024 * 1024);
        assert.isAbove(untracked.length, 1024 * 1024);
        let readLargeUntracked = false;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            if (command.args.includes("--numstat") && command.args.includes(mergeBase)) {
              return Effect.succeed(makeSuccessfulHandle(stats));
            }
            if (command.args.includes("ls-files") && command.args.includes("--others")) {
              return Effect.succeed(makeSuccessfulHandle(readLargeUntracked ? untracked : ""));
            }
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const branch = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
        });
        const files = branch.sources.find((source) => source.kind === "branch-range")!.files!;
        assert.equal(files.length, paths.length);
        assert.equal(files.at(-1)?.path, paths.at(-1));
        assert.equal(
          files.reduce((total, file) => total + file.additions, 0),
          paths.length,
        );
        readLargeUntracked = true;
        const dirty = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "untracked.txt", previousPath: null, sourceKind: "working-tree" },
        });
        const source = dirty.sources.find((source) => source.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "untracked.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.include(source.diff, "+untracked content");
      }),
    );

    it.effect(
      "returns an incomplete selected tracked preview while untracked discovery is held",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "README.md", "changed\n");
          yield* writeTextFile(cwd, "new.txt", "untracked\n");
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let untrackedReads = 0;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (ChildProcess.isStandardCommand(command) && command.args.includes("--others")) {
                assert.equal(
                  ++untrackedReads,
                  1,
                  "tracked preview must not enumerate untracked files",
                );
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const full = yield* driver
            .getReviewDiffPreview({ cwd, sourceKind: "working-tree" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* Effect.gen(function* () {
            const preview = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              trackedOnly: true,
            });
            assert.isTrue(preview.incomplete);
            assert.deepStrictEqual(
              preview.sources.map((source) => source.kind),
              ["working-tree"],
            );
            assert.include(preview.sources[0]!.diff, "+changed");
            assert.notInclude(preview.sources[0]!.diff, "untracked");
            const metadata = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              trackedOnly: true,
              metadataOnly: true,
            });
            assert.isTrue(metadata.incomplete);
            assert.deepStrictEqual(metadata.sources[0]!.files, preview.sources[0]!.files);
            assert.isTrue(metadata.sources[0]!.patchesDeferred);
            assert.isEmpty(metadata.sources[0]!.diff);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
          const complete = yield* Fiber.join(full);
          assert.isUndefined(complete.incomplete);
          assert.include(complete.sources[0]!.diff, "+untracked");
          yield* writeTextFile(cwd, "README.md", "edited again\n");
          const refreshed = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: "missing-base",
            sourceKind: "working-tree",
            trackedOnly: true,
          });
          assert.include(refreshed.sources[0]!.diff, "+edited again");
        }),
    );
    it.effect(
      "returns completionDelta unchanged or append-files on completionToken pass 2 and falls back on renames",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, "README.md", "changed\n");

          // Zero untracked files: opt-in completionDelta short-circuits without resending sources.
          const trackedNoUntracked = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          assert.isTrue(trackedNoUntracked.incomplete);
          assert.isDefined(trackedNoUntracked.completionToken);
          const unchanged = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedNoUntracked.completionToken!,
            completionDelta: true,
          });
          assert.equal(unchanged.completionMode, "unchanged");
          assert.deepStrictEqual(unchanged.sources, []);
          assert.isUndefined(unchanged.incomplete);

          // Legacy pass 2 without completionDelta still receives the full sources payload.
          const trackedLegacy = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          const legacyComplete = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedLegacy.completionToken!,
          });
          assert.isUndefined(legacyComplete.completionMode);
          assert.deepStrictEqual(
            legacyComplete.sources[0]!.files?.map((file) => file.path),
            ["README.md"],
          );

          // With an untracked file added, metadataOnly completionDelta sends only the new file.
          yield* writeTextFile(cwd, "untracked.txt", "new line\n");
          const trackedWithUntracked = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          assert.deepStrictEqual(
            trackedWithUntracked.sources[0]!.files?.map((file) => file.path),
            ["README.md"],
          );
          const appended = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedWithUntracked.completionToken!,
            completionDelta: true,
          });
          assert.equal(appended.completionMode, "append-files");
          assert.deepStrictEqual(
            appended.sources[0]!.files?.map((file) => file.path),
            ["untracked.txt"],
          );

          // An unstaged rename alters a pass-1 tracked entry (deleted -> renamed), so fall back to full payload.
          yield* writeTextFile(cwd, "origin.txt", "line 1\nline 2\nline 3\nline 4\n");
          yield* git(cwd, ["add", "origin.txt"]);
          yield* git(cwd, ["commit", "-m", "Add origin.txt"]);
          yield* fileSystem.remove(path.join(cwd, "origin.txt"));
          yield* writeTextFile(cwd, "renamed.txt", "line 1\nline 2\nline 3\nline 4\n");
          const trackedBeforeRename = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          const renameFallback = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedBeforeRename.completionToken!,
            completionDelta: true,
          });
          assert.isUndefined(renameFallback.completionMode);
          assert.isTrue(
            renameFallback.sources[0]!.files?.some(
              (file) => file.path === "renamed.txt" && file.previousPath === "origin.txt",
            ),
          );
        }),
    );
    it.effect(
      "attaches stable per-file fingerprints when includeFileFingerprints is requested",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "a.txt", "aaa\n");
          yield* writeTextFile(cwd, "b.txt", "bbb\n");
          yield* writeTextFile(cwd, "gone.txt", "gone\n");
          yield* git(cwd, ["add", "a.txt", "b.txt", "gone.txt"]);
          yield* git(cwd, ["commit", "-m", "Add a and b"]);
          yield* writeTextFile(cwd, "a.txt", "111\n");
          yield* writeTextFile(cwd, "b.txt", "222\n");
          // A deletion makes rename detection hash the untracked file in the preview.
          yield* git(cwd, ["rm", "-q", "gone.txt"]);
          yield* writeTextFile(cwd, "new.txt", "new\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const withoutFlag = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
          });
          assert.isUndefined(withoutFlag.sources[0]!.files?.[0]?.fingerprint);

          const first = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const second = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (preview: ReviewDiffPreviewResult, filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;
          const aFirst = fpOf(first, "a.txt");
          const bFirst = fpOf(first, "b.txt");
          assert.isDefined(aFirst);
          assert.isDefined(bFirst);
          assert.equal(fpOf(second, "a.txt"), aFirst);
          assert.equal(fpOf(second, "b.txt"), bFirst);
          // A file read carries the same fingerprint, so clients can match a patch to its preview.
          for (const stat of first.sources[0]!.files?.filter((file) =>
            ["a.txt", "new.txt"].includes(file.path),
          ) ?? []) {
            const patch = yield* driver.getReviewDiffPreview({
              cwd,
              includeFileFingerprints: true,
              file: {
                sourceKind: "working-tree",
                path: stat.path,
                previousPath: null,
                ...(stat.changeType ? { changeType: stat.changeType } : {}),
              },
            });
            assert.isDefined(stat.fingerprint);
            assert.equal(patch.sources[0]!.files?.[0]?.fingerprint, stat.fingerprint);
          }

          // A file that changes between its stat hash and its patch read carries no fingerprint, so
          // restoring the hashed content cannot make a client keep the mismatched patch.
          const delegate = yield* FileSystem.FileSystem;
          const racing = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...delegate,
                open: (filePath, options) =>
                  delegate
                    .open(filePath, options)
                    .pipe(
                      Effect.tap(() =>
                        Effect.addFinalizer(() =>
                          delegate
                            .writeFileString(filePath, "raced\n")
                            .pipe(Effect.orElseSucceed(() => undefined)),
                        ),
                      ),
                    ),
              }),
            ),
            Effect.provide(layerServerConfig),
          );
          for (const stat of first.sources[0]!.files?.filter((file) =>
            ["a.txt", "new.txt"].includes(file.path),
          ) ?? []) {
            const patch = yield* racing.getReviewDiffPreview({
              cwd,
              includeFileFingerprints: true,
              file: {
                sourceKind: "working-tree",
                path: stat.path,
                previousPath: null,
                ...(stat.changeType ? { changeType: stat.changeType } : {}),
              },
            });
            assert.include(patch.sources[0]!.diff, "+raced");
            assert.isUndefined(patch.sources[0]!.files?.[0]?.fingerprint);
          }

          // Same byte length and line counts within the same tick must still move a.txt's fingerprint only.
          yield* writeTextFile(cwd, "a.txt", "333\n");
          const afterEdit = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.isDefined(fpOf(afterEdit, "a.txt"));
          assert.notEqual(fpOf(afterEdit, "a.txt"), aFirst);
          assert.equal(fpOf(afterEdit, "b.txt"), bFirst);
        }),
    );
    it.effect(
      "omits a file read's fingerprint when content, mode, or attributes change only while Git reads the patch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "a.txt", "base\n");
          yield* git(cwd, ["add", "a.txt"]);
          yield* git(cwd, ["commit", "-m", "Add a"]);
          const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "a.txt", "AAA\n");
          const fileSystem = yield* FileSystem.FileSystem;
          const write = (relativePath: string, contents: string) =>
            fileSystem
              .writeFileString(NodePath.join(cwd, relativePath), contents)
              .pipe(Effect.orDie);
          const { driver, race } = yield* makePatchRaceDriver();
          const readPreview = (commit?: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                ...(commit === undefined
                  ? { sourceKind: "working-tree" as const }
                  : { commitSha: commit }),
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === "a.txt")?.fingerprint,
                ),
              );
          const readPatch = (commit?: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                includeFileFingerprints: true,
                ...(commit === undefined
                  ? {
                      file: {
                        sourceKind: "working-tree" as const,
                        path: "a.txt",
                        previousPath: null,
                        changeType: "change" as const,
                      },
                    }
                  : {
                      commitSha: commit,
                      file: { sourceKind: "commit" as const, path: "a.txt", previousPath: null },
                    }),
              })
              .pipe(
                Effect.map((result) => ({
                  diff: result.sources[0]!.diff,
                  fingerprint: result.sources[0]!.files?.[0]?.fingerprint,
                })),
              );
          const fingerprint = yield* readPreview();
          assert.isDefined(fingerprint);
          assert.equal((yield* readPatch()).fingerprint, fingerprint);

          // A -> B -> A: the stats before and after the patch both hash AAA, but Git diffed BBB.
          race.current = { before: write("a.txt", "BBB\n"), after: write("a.txt", "AAA\n") };
          const swapped = yield* readPatch();
          assert.include(swapped.diff, "+BBB");
          assert.isUndefined(swapped.fingerprint);

          // Both blobs' OIDs start with 3db7d758, so only whole OIDs tell them apart.
          yield* writeTextFile(cwd, "a.txt", "variant008655\n");
          const variantFingerprint = yield* readPreview();
          race.current = undefined;
          assert.equal((yield* readPatch()).fingerprint, variantFingerprint);
          race.current = {
            before: write("a.txt", "variant015094\n"),
            after: write("a.txt", "variant008655\n"),
          };
          const collided = yield* readPatch();
          assert.include(collided.diff, "+variant015094");
          assert.isUndefined(collided.fingerprint);

          // A mode change only while Git reads the patch leaves the same blobs on both sides. The
          // test setup turns off `core.filemode`, so Git takes the worktree mode from the index.
          const gitDriver = yield* GitVcsDriver.GitVcsDriver;
          const baseBlob = yield* git(cwd, ["rev-parse", "HEAD:a.txt"]);
          const setMode = (mode: string) =>
            git(cwd, ["update-index", "--cacheinfo", `${mode},${baseBlob},a.txt`]).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
              Effect.orDie,
              Effect.asVoid,
            );
          race.current = { before: setMode("100755"), after: setMode("100644") };
          const executable = yield* readPatch();
          assert.include(executable.diff, "new mode 100755");
          assert.isUndefined(executable.fingerprint);

          // An attribute added before Git reads the patch makes it binary; it is removed only
          // after the request, so the stat after the patch must read attributes again.
          yield* writeTextFile(cwd, "a.txt", "AAA\n");
          race.current = { before: write(".gitattributes", "a.txt -diff\n"), after: Effect.void };
          const binary = yield* readPatch();
          race.current = undefined;
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          assert.include(binary.diff, "Binary files");
          assert.isUndefined(binary.fingerprint);
          assert.equal((yield* readPatch()).fingerprint, fingerprint);

          // Commit reads too: attributes can change what Git diffs between two fixed commits.
          const commitFingerprint = yield* readPreview(commitSha);
          assert.isDefined(commitFingerprint);
          assert.equal((yield* readPatch(commitSha)).fingerprint, commitFingerprint);
          race.current = { before: write(".gitattributes", "a.txt -diff\n"), after: Effect.void };
          const binaryCommit = yield* readPatch(commitSha);
          race.current = undefined;
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          assert.include(binaryCommit.diff, "Binary files");
          assert.isUndefined(binaryCommit.fingerprint);
          assert.equal((yield* readPatch(commitSha)).fingerprint, commitFingerprint);
        }),
    );
    it.effect("changes worktree fingerprints when the index entry changes CRLF conversion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        // Same automatic CRLF handling as `core.autocrlf=true`, which the test setup turns off.
        yield* writeTextFile(cwd, ".gitattributes", "* text=auto\n");
        yield* writeTextFile(cwd, "a.txt", "line1\n");
        yield* git(cwd, ["add", ".gitattributes", "a.txt"]);
        yield* git(cwd, ["commit", "-m", "Add a"]);
        // Git keeps a worktree file's CRLF when its index entry already has CRLF.
        yield* writeTextFile(cwd, "a.txt", "line1\r\nline2\r\n");
        const crlfBlob = yield* git(cwd, ["hash-object", "-w", "--no-filters", "a.txt"]);
        yield* git(cwd, ["update-index", "--cacheinfo", `100644,${crlfBlob},a.txt`]);
        yield* writeTextFile(cwd, "a.txt", "line1\r\nline2\r\nline3\r\n");
        yield* writeTextFile(cwd, "new.txt", "new\r\n");
        yield* writeTextFile(cwd, "lf.txt", "lf\n");
        const fileSystem = yield* FileSystem.FileSystem;
        const write = (contents: string) =>
          fileSystem.writeFileString(NodePath.join(cwd, "a.txt"), contents).pipe(Effect.orDie);
        const { driver, race } = yield* makePatchRaceDriver();
        const read = Effect.fnUntraced(function* (filePath: string) {
          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const stat = preview.sources[0]!.files?.find((file) => file.path === filePath);
          assert.isDefined(stat?.fingerprint);
          const patch = yield* driver.getReviewDiffPreview({
            cwd,
            includeFileFingerprints: true,
            file: {
              sourceKind: "working-tree",
              path: filePath,
              previousPath: null,
              ...(stat?.changeType ? { changeType: stat.changeType } : {}),
            },
          });
          return {
            fingerprint: stat?.fingerprint,
            patchFingerprint: patch.sources[0]!.files?.[0]?.fingerprint,
            diff: patch.sources[0]!.diff,
          };
        });
        const staged = yield* read("a.txt");
        const untracked = yield* read("new.txt");
        // Bytes the path's filters leave alone keep their fingerprint in a file read.
        const lf = yield* read("lf.txt");
        assert.equal(lf.patchFingerprint, lf.fingerprint);
        // Git's CRLF conversion also reads the index entry, which the patch confirmation cannot
        // reproduce, so a file read of bytes the filters would convert carries no fingerprint.
        assert.isUndefined(staged.patchFingerprint);
        assert.isUndefined(untracked.patchFingerprint);
        // CRLF swapped for LF only while Git reads the patch cannot keep a stale fingerprint.
        race.current = {
          before: write("line1\nline2\nline3\n"),
          after: write("line1\r\nline2\r\nline3\r\n"),
        };
        const swapped = yield* read("a.txt");
        race.current = undefined;
        assert.notInclude(swapped.diff, "-line1");
        assert.isUndefined(swapped.patchFingerprint);
        assert.equal(swapped.fingerprint, staged.fingerprint);

        yield* git(cwd, ["restore", "--staged", "a.txt"]);
        const restored = yield* read("a.txt");
        assert.include(staged.diff, "-line1");
        assert.notInclude(restored.diff, "-line1");
        assert.notEqual(restored.fingerprint, staged.fingerprint);
        assert.isUndefined(restored.patchFingerprint);
        assert.equal((yield* read("new.txt")).fingerprint, untracked.fingerprint);
      }),
    );
    it.effect("omits fingerprints while replace refs swap diffed objects", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "a.txt", "one\n");
        yield* git(cwd, ["add", "a.txt"]);
        yield* git(cwd, ["commit", "-m", "one"]);
        yield* writeTextFile(cwd, "a.txt", "two\n");
        yield* git(cwd, ["add", "a.txt"]);
        yield* git(cwd, ["commit", "-m", "two"]);
        const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const read = () =>
          driver.getReviewDiffPreview({
            cwd,
            commitSha,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
        const before = yield* read();
        // The replacement keeps the raw OIDs and line counts that fingerprints hash.
        yield* writeTextFile(cwd, "three.txt", "six\n");
        const replacement = yield* git(cwd, ["hash-object", "-w", "three.txt"]);
        const original = yield* git(cwd, ["rev-parse", `${commitSha}:a.txt`]);
        yield* git(cwd, ["replace", original, replacement]);
        const patch = yield* driver.getReviewDiffPreview({
          cwd,
          commitSha,
          file: { sourceKind: "commit", path: "a.txt", previousPath: null },
        });
        assert.include(patch.sources[0]!.diff, "+six");
        const after = yield* read();
        const fp = (preview: ReviewDiffPreviewResult) =>
          preview.sources[0]!.files?.find((file) => file.path === "a.txt")?.fingerprint;
        assert.isDefined(fp(before));
        assert.isUndefined(fp(after));
      }),
    );
    it.effect(
      "omits fingerprints instead of using size+mtime when dirty files exceed the hashing budget",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const files = [
            "small.txt",
            "oversized.txt",
            ...Array.from(
              { length: 10 },
              (_, index) => `chunk-${String(index).padStart(2, "0")}.txt`,
            ),
          ];
          for (const file of files) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...files]);
          yield* git(cwd, ["commit", "-m", "Add budget fixture files"]);

          yield* writeTextFile(cwd, "small.txt", "edited\n");
          // Exceeds the 128 KiB per-file hash cap.
          yield* writeTextFile(cwd, "oversized.txt", `${"x".repeat(130 * 1024)}\n`);
          // Ten 120 KiB dirty files exceed the 1 MiB per-preview total hash budget.
          const chunkBody = `${"y".repeat(120 * 1024)}\n`;
          for (let index = 0; index < 10; index += 1) {
            yield* writeTextFile(cwd, `chunk-${String(index).padStart(2, "0")}.txt`, chunkBody);
          }

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.isUndefined(fpOf("oversized.txt"));
          assert.include(fpOf("chunk-00.txt") ?? "", ":wt-");
          assert.isUndefined(fpOf("chunk-09.txt"));
          assert.include(fpOf("small.txt") ?? "", ":wt-");
        }),
    );
    it.effect(
      "bounds working-tree fingerprint reads and charges actual bytes when files grow after stat",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "stable.txt", "base\n");
          yield* writeTextFile(cwd, "grows-over-file-cap.txt", "base\n");
          yield* git(cwd, ["add", "stable.txt", "grows-over-file-cap.txt"]);
          yield* git(cwd, ["commit", "-m", "Add growing-file fixture"]);

          yield* writeTextFile(cwd, "stable.txt", "edited\n");
          yield* writeTextFile(cwd, "grows-over-file-cap.txt", "small\n");

          const delegate = yield* FileSystem.FileSystem;
          const digest = yield* Digest.Digest;
          const oversizedBody = new Uint8Array(300 * 1024).fill(0x78);
          const sharedChunkBody = Uint8Array.from(
            { length: 120 * 1024 },
            (_, index) => index & 0xff,
          );
          const expectedGrowingHash = Hex.encode(
            yield* digest.digest(Digest.sha256, sharedChunkBody),
          ).slice(0, 16);
          const growingSharedFiles = Array.from(
            { length: 10 },
            (_, index) => `grows-${String(index).padStart(2, "0")}.txt`,
          );
          const grownPaths = new Set<string>();
          const readFileCalls: Array<string> = [];
          const bytesReadByName = new Map<string, number>();

          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            readFile: (filePath) => {
              readFileCalls.push(filePath);
              return delegate.readFile(filePath);
            },
            stat: Effect.fnUntraced(function* (filePath) {
              const info = yield* delegate.stat(filePath);
              const name = NodePath.basename(filePath);
              if (!grownPaths.has(name)) {
                if (name === "grows-over-file-cap.txt") {
                  grownPaths.add(name);
                  yield* delegate.writeFile(filePath, oversizedBody);
                } else if (growingSharedFiles.includes(name)) {
                  grownPaths.add(name);
                  yield* delegate.writeFile(filePath, sharedChunkBody);
                }
              }
              return info;
            }),
            open: (filePath, options) =>
              delegate.open(filePath, options).pipe(
                Effect.map((handle): FileSystem.File => {
                  const name = NodePath.basename(filePath);
                  return {
                    ...handle,
                    read: (buffer, readOptions) =>
                      handle.read(buffer, readOptions).pipe(
                        Effect.tap((bytesRead) =>
                          Effect.sync(() => {
                            bytesReadByName.set(name, (bytesReadByName.get(name) ?? 0) + bytesRead);
                          }),
                        ),
                      ),
                    readAlloc: (size, readOptions) =>
                      handle.readAlloc(size, readOptions).pipe(
                        Effect.tap((chunk) =>
                          Effect.sync(() => {
                            if (Option.isSome(chunk)) {
                              bytesReadByName.set(
                                name,
                                (bytesReadByName.get(name) ?? 0) + chunk.value.byteLength,
                              );
                            }
                          }),
                        ),
                      ),
                  };
                }),
              ),
          });

          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );

          // Phase 1: a single file growing past the 128 KiB per-file cap stops at 128 KiB + 1.
          const perFilePreview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const perFileFp = (filePath: string) =>
            perFilePreview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.deepEqual(
            readFileCalls.filter((filePath) =>
              ["stable.txt", "grows-over-file-cap.txt"].includes(NodePath.basename(filePath)),
            ),
            [],
          );
          assert.include(perFileFp("stable.txt") ?? "", ":wt-");
          assert.isUndefined(perFileFp("grows-over-file-cap.txt"));
          assert.equal(bytesReadByName.get("grows-over-file-cap.txt"), 128 * 1024 + 1);

          // Phase 2: ten files growing to 120 KiB each after stat stay within the 1 MiB shared budget.
          for (const file of growingSharedFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...growingSharedFiles]);
          yield* git(cwd, ["commit", "-m", "Add shared-budget growing files"]);
          for (const file of growingSharedFiles) {
            yield* writeTextFile(cwd, file, "tiny\n");
          }
          bytesReadByName.clear();
          readFileCalls.length = 0;

          const sharedPreview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const sharedFp = (filePath: string) =>
            sharedPreview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.deepEqual(
            readFileCalls.filter((filePath) =>
              ["stable.txt", ...growingSharedFiles].includes(NodePath.basename(filePath)),
            ),
            [],
          );
          assert.include(sharedFp("stable.txt") ?? "", ":wt-");
          const fingerprintedGrowing = growingSharedFiles.filter(
            (name) => sharedFp(name)?.includes(`:wt-${expectedGrowingHash}-`) === true,
          );
          assert.equal(fingerprintedGrowing.length, 8);
          assert.equal(growingSharedFiles.filter((name) => sharedFp(name) === undefined).length, 2);
          const totalSharedBytesRead = ["stable.txt", ...growingSharedFiles].reduce(
            (sum, name) => sum + (bytesReadByName.get(name) ?? 0),
            0,
          );
          // Total read stays bounded by the 1 MiB shared budget plus at most one 1-byte overflow probe per growing file.
          assert.isAtMost(totalSharedBytesRead, 1024 * 1024 + growingSharedFiles.length);
        }),
    );
    it.effect(
      "shares one 1 MiB fingerprint budget and reuses per-path hashes across comparison sources",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const sharedFiles = Array.from(
            { length: 8 },
            (_, index) => `shared-${String(index).padStart(2, "0")}.txt`,
          );
          const wtOnlyFiles = Array.from(
            { length: 6 },
            (_, index) => `wt-only-${String(index).padStart(2, "0")}.txt`,
          );
          const brOnlyFiles = Array.from(
            { length: 6 },
            (_, index) => `br-only-${String(index).padStart(2, "0")}.txt`,
          );
          const chunk128KiB = (fillByte: number) => new Uint8Array(128 * 1024).fill(fillByte);

          const delegate = yield* FileSystem.FileSystem;
          for (const file of sharedFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          for (const file of wtOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x41));
          }
          for (const file of brOnlyFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...sharedFiles, ...wtOnlyFiles, ...brOnlyFiles]);
          yield* git(cwd, ["commit", "-m", "Add multi-source fingerprint fixtures"]);

          yield* git(cwd, ["checkout", "-b", "feature/shared-budget"]);
          yield* writeTextFile(cwd, sharedFiles[0]!, "committed-on-branch\n");
          for (const file of wtOnlyFiles) {
            yield* writeTextFile(cwd, file, "branch-edit\n");
          }
          for (const file of brOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x42));
          }
          yield* git(cwd, ["add", sharedFiles[0]!, ...wtOnlyFiles, ...brOnlyFiles]);
          yield* git(cwd, ["commit", "-m", "Diverge branch from base"]);

          const opensByName = new Map<string, number>();
          const bytesReadByName = new Map<string, number>();
          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            open: (filePath, options) =>
              delegate.open(filePath, options).pipe(
                Effect.map((handle): FileSystem.File => {
                  const name = NodePath.basename(filePath);
                  opensByName.set(name, (opensByName.get(name) ?? 0) + 1);
                  return {
                    ...handle,
                    read: (buffer, readOptions) =>
                      handle.read(buffer, readOptions).pipe(
                        Effect.tap((bytesRead) =>
                          Effect.sync(() => {
                            bytesReadByName.set(name, (bytesReadByName.get(name) ?? 0) + bytesRead);
                          }),
                        ),
                      ),
                  };
                }),
              ),
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );

          // Part 1: 8 dirty 128 KiB files appearing in both sources are hashed once and reused.
          for (const file of sharedFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x43));
          }
          const bothPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const wtSource = bothPreview.sources.find((source) => source.kind === "working-tree");
          const brSource = bothPreview.sources.find((source) => source.kind === "branch-range");
          assert.isDefined(wtSource);
          assert.isDefined(brSource);

          for (const file of sharedFiles) {
            const wtFp = wtSource!.files?.find((entry) => entry.path === file)?.fingerprint;
            const brFp = brSource!.files?.find((entry) => entry.path === file)?.fingerprint;
            assert.include(wtFp ?? "", ":wt-");
            assert.include(brFp ?? "", ":wt-");
            assert.equal(opensByName.get(file), 1);
          }
          const wtShared0 = wtSource!.files?.find(
            (entry) => entry.path === sharedFiles[0]!,
          )?.fingerprint;
          const brShared0 = brSource!.files?.find(
            (entry) => entry.path === sharedFiles[0]!,
          )?.fingerprint;
          assert.notEqual(wtShared0, brShared0);
          assert.equal(wtShared0?.split(":")[3], brShared0?.split(":")[3]);
          const part1BytesRead = sharedFiles.reduce(
            (sum, file) => sum + (bytesReadByName.get(file) ?? 0),
            0,
          );
          assert.isAtMost(part1BytesRead, 1024 * 1024);

          // Part 2: distinct dirty 128 KiB files across both sources share one 1 MiB budget,
          // while single-source previews retain the full 1 MiB budget.
          yield* git(cwd, ["checkout", "--", ...sharedFiles]);
          for (const file of wtOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x41));
          }
          for (const file of brOnlyFiles) {
            yield* writeTextFile(cwd, file, "staged-divergence\n");
          }
          yield* git(cwd, ["add", ...brOnlyFiles]);
          for (const file of brOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x42));
          }
          opensByName.clear();
          bytesReadByName.clear();

          const splitPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const splitWt = splitPreview.sources.find((source) => source.kind === "working-tree")!;
          const splitBr = splitPreview.sources.find((source) => source.kind === "branch-range")!;
          const splitWtHashed = wtOnlyFiles.filter((file) =>
            splitWt.files?.find((entry) => entry.path === file)?.fingerprint?.includes(":wt-"),
          );
          const splitBrHashed = brOnlyFiles.filter((file) =>
            splitBr.files?.find((entry) => entry.path === file)?.fingerprint?.includes(":wt-"),
          );
          assert.equal(splitWtHashed.length + splitBrHashed.length, 8);
          const part2BytesRead = [...wtOnlyFiles, ...brOnlyFiles].reduce(
            (sum, file) => sum + (bytesReadByName.get(file) ?? 0),
            0,
          );
          assert.isAtMost(part2BytesRead, 1024 * 1024);

          const singleWtPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.equal(
            wtOnlyFiles.filter((file) =>
              singleWtPreview.sources[0]!.files?.find(
                (entry) => entry.path === file,
              )?.fingerprint?.includes(":wt-"),
            ).length,
            wtOnlyFiles.length,
          );

          const singleBrPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: "branch-range",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.equal(
            brOnlyFiles.filter((file) =>
              singleBrPreview.sources[0]!.files?.find(
                (entry) => entry.path === file,
              )?.fingerprint?.includes(":wt-"),
            ).length,
            brOnlyFiles.length,
          );
        }),
    );
    it.effect(
      "reserves growth bytes before reading so concurrent overflow probes cannot make budget negative",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const fillFiles = Array.from(
            { length: 6 },
            (_, index) => `fill-${String(index).padStart(2, "0")}.txt`,
          );
          const allTracked = [
            ...fillFiles,
            "grows-over-cap.txt",
            "grows-last-byte.txt",
            "shrinks.txt",
            "after-refund.txt",
          ];
          for (const file of allTracked) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...allTracked]);
          yield* git(cwd, ["commit", "-m", "Add concurrent reservation fixtures"]);

          const delegate = yield* FileSystem.FileSystem;
          const digest = yield* Digest.Digest;
          // 6*128 KiB + 128 KiB + (128 KiB - 102) + 100 + 0 leaves exactly 2 unreserved bytes.
          for (const file of fillFiles) {
            yield* delegate.writeFile(
              NodePath.join(cwd, file),
              new Uint8Array(128 * 1024).fill(0x51),
            );
          }
          yield* delegate.writeFile(
            NodePath.join(cwd, "grows-over-cap.txt"),
            new Uint8Array(128 * 1024).fill(0x52),
          );
          yield* delegate.writeFile(
            NodePath.join(cwd, "grows-last-byte.txt"),
            new Uint8Array(128 * 1024 - 102).fill(0x53),
          );
          yield* delegate.writeFile(
            NodePath.join(cwd, "shrinks.txt"),
            new Uint8Array(100).fill(0x54),
          );
          yield* delegate.writeFile(NodePath.join(cwd, "after-refund.txt"), new Uint8Array(0));

          const afterRefundBody = new Uint8Array(100).fill(0x55);
          const expectedAfterRefundHash = Hex.encode(
            yield* digest.digest(Digest.sha256, afterRefundBody),
          ).slice(0, 16);
          const mutated = new Set<string>();
          let fillsClosed = 0;
          const allFillsClosed = yield* Deferred.make<void>();
          const growthReadStarted = yield* Deferred.make<void>();
          const overflowProbeDone = yield* Deferred.make<void>();
          const growsLastByteClosed = yield* Deferred.make<void>();
          const shrinksClosed = yield* Deferred.make<void>();
          let growsLastByteOneByteReads = 0;
          let overflowProbeRead = false;

          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            stat: Effect.fnUntraced(function* (filePath) {
              const info = yield* delegate.stat(filePath);
              const name = NodePath.basename(filePath);
              if (!mutated.has(name)) {
                mutated.add(name);
                if (name === "grows-over-cap.txt") {
                  yield* delegate.writeFile(filePath, new Uint8Array(128 * 1024 + 10).fill(0x52));
                } else if (name === "grows-last-byte.txt") {
                  // Grows by 2 bytes: 1 byte for the initial probe and 1 byte for the growth read.
                  yield* delegate.writeFile(filePath, new Uint8Array(128 * 1024 - 100).fill(0x53));
                } else if (name === "shrinks.txt") {
                  yield* delegate.writeFile(filePath, new Uint8Array(0));
                } else if (name === "after-refund.txt") {
                  yield* delegate.writeFile(filePath, afterRefundBody);
                }
              }
              return info;
            }),
            open: Effect.fnUntraced(function* (filePath, options) {
              const name = NodePath.basename(filePath);
              if (name === "grows-over-cap.txt") {
                yield* Deferred.await(growthReadStarted);
              } else if (name === "grows-last-byte.txt") {
                yield* Deferred.await(allFillsClosed);
              } else if (name === "shrinks.txt") {
                yield* Deferred.await(growsLastByteClosed);
              } else if (name === "after-refund.txt") {
                yield* Deferred.await(shrinksClosed);
              }
              const handle = yield* delegate.open(filePath, options);
              if (fillFiles.includes(name)) {
                yield* Effect.addFinalizer(() =>
                  Effect.suspend(() => {
                    fillsClosed += 1;
                    return fillsClosed === fillFiles.length
                      ? Deferred.succeed(allFillsClosed, undefined).pipe(Effect.asVoid)
                      : Effect.void;
                  }),
                );
              } else if (name === "grows-over-cap.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(overflowProbeDone, undefined).pipe(Effect.asVoid),
                );
              } else if (name === "grows-last-byte.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(growsLastByteClosed, undefined).pipe(Effect.asVoid),
                );
              } else if (name === "shrinks.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(shrinksClosed, undefined).pipe(Effect.asVoid),
                );
              }
              return {
                ...handle,
                read: (buffer, readOptions) =>
                  Effect.gen(function* () {
                    if (name === "grows-over-cap.txt" && buffer.byteLength === 1) {
                      overflowProbeRead = true;
                    }
                    if (name === "grows-last-byte.txt" && buffer.byteLength === 1) {
                      growsLastByteOneByteReads += 1;
                      if (growsLastByteOneByteReads === 2) {
                        yield* Deferred.succeed(growthReadStarted, undefined);
                        yield* Deferred.await(overflowProbeDone);
                      }
                    }
                    return yield* handle.read(buffer, readOptions);
                  }),
              };
            }),
          });

          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );
          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.isTrue(Deferred.isDoneUnsafe(growthReadStarted));
          assert.isTrue(Deferred.isDoneUnsafe(overflowProbeDone));
          assert.isTrue(overflowProbeRead);
          assert.isUndefined(fpOf("grows-over-cap.txt"));
          assert.include(fpOf("grows-last-byte.txt") ?? "", ":wt-");
          assert.include(fpOf("shrinks.txt") ?? "", ":wt-");
          assert.include(fpOf("after-refund.txt") ?? "", `:wt-${expectedAfterRefundHash}-`);
        }),
    );
    it.effect(
      "omits fingerprints for worktree gitlinks while retaining OID fingerprints for commit-to-commit gitlinks",
      () =>
        withGitFileProtocol(
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            const submoduleRepo = yield* makeTmpDir("git-submodule-fp-");
            yield* initRepoWithCommit(submoduleRepo);
            yield* writeTextFile(submoduleRepo, "sub.txt", "v1\n");
            yield* git(submoduleRepo, ["add", "sub.txt"]);
            yield* git(submoduleRepo, ["commit", "-m", "Submodule v1"]);
            const oldSubSha = yield* git(submoduleRepo, ["rev-parse", "HEAD"]);

            const { initialBranch } = yield* initRepoWithCommit(cwd);
            yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "sub"]);
            yield* git(cwd, ["commit", "-m", "Add submodule"]);

            yield* git(cwd, ["checkout", "-b", "feature/submodule-fp"]);
            const subPath = NodePath.join(cwd, "sub");
            yield* git(subPath, ["config", "user.email", "test@test.com"]);
            yield* git(subPath, ["config", "user.name", "Test"]);
            yield* writeTextFile(subPath, "sub.txt", "v2\n");
            yield* git(subPath, ["add", "sub.txt"]);
            yield* git(subPath, ["commit", "-m", "Submodule v2"]);
            const newSubSha = yield* git(subPath, ["rev-parse", "HEAD"]);

            // Stage the bumped gitlink, then dirty the submodule so `git diff --raw HEAD` emits a
            // non-zero submodule OID even though the patch carries a `-dirty` suffix.
            yield* git(cwd, ["add", "sub"]);
            yield* writeTextFile(subPath, "sub.txt", "dirty\n");

            const driver = yield* GitVcsDriver.GitVcsDriver;
            const worktreePreview = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const wtSub = worktreePreview.sources[0]!.files?.find((file) => file.path === "sub");
            assert.isDefined(wtSub);
            assert.isUndefined(wtSub!.fingerprint);

            yield* git(cwd, ["commit", "-m", "Bump submodule"]);
            const bumpCommitSha = yield* git(cwd, ["rev-parse", "HEAD"]);

            const branchPreview = yield* driver.getReviewDiffPreview({
              cwd,
              baseRef: initialBranch,
              sourceKind: "branch-range",
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const brSub = branchPreview.sources[0]!.files?.find((file) => file.path === "sub");
            assert.isDefined(brSub);
            assert.isUndefined(brSub!.fingerprint);

            const commitPreview = yield* driver.getReviewDiffPreview({
              cwd,
              commitSha: bumpCommitSha,
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const commitSub = commitPreview.sources[0]!.files?.find((file) => file.path === "sub");
            assert.isDefined(commitSub?.fingerprint);
            const [oldMode, newMode, oldOid, newOidAndConversion, status] =
              commitSub!.fingerprint!.split(":");
            const [newOid, conversionHash] = newOidAndConversion!.split("-");
            assert.equal(oldMode, "160000");
            assert.equal(newMode, "160000");
            assert.isTrue(oldOid!.length >= 7 && oldSubSha.startsWith(oldOid!));
            assert.isTrue(newOid!.length >= 7 && newSubSha.startsWith(newOid!));
            assert.match(conversionHash!, /^[0-9a-f]{16}$/);
            assert.equal(status, "M");
          }),
        ),
    );
    it.effect(
      "changes working-tree fingerprints when attributes, indexed .gitattributes, or conversion config changes and omits them for external clean filters or oversized conversion config",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fileSystem = yield* FileSystem.FileSystem;
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "doc.txt", "before\n");
          yield* writeTextFile(cwd, "nested/child.txt", "before\n");
          yield* git(cwd, ["add", "doc.txt", "nested/child.txt"]);
          yield* git(cwd, ["commit", "-m", "Add attribute test files"]);

          const identLine = "$Id: 0123456789abcdef0123456789abcdef01234567$\n";
          yield* writeTextFile(cwd, "doc.txt", identLine);
          yield* writeTextFile(cwd, "nested/child.txt", identLine);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readFp = (targetCwd: string, filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd: targetCwd,
                sourceKind: "working-tree",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );

          // Without attribute files, fingerprints stay stable and include the conversion digest.
          const beforeDoc = yield* readFp(cwd, "doc.txt");
          const beforeDocRepeat = yield* readFp(cwd, "doc.txt");
          const beforeChild = yield* readFp(cwd, "nested/child.txt");
          assert.isDefined(beforeDoc);
          assert.equal(beforeDocRepeat, beforeDoc);
          assert.match(beforeDoc!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);
          assert.isDefined(beforeChild);

          // Adding nested/.gitattributes changes nested/child.txt without busting root doc.txt.
          yield* writeTextFile(cwd, "nested/.gitattributes", "* ident\n");
          const docAfterNested = yield* readFp(cwd, "doc.txt");
          const childAfterNested = yield* readFp(cwd, "nested/child.txt");
          assert.equal(docAfterNested, beforeDoc);
          assert.isDefined(childAfterNested);
          assert.notEqual(childAfterNested, beforeChild);
          assert.match(childAfterNested!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          // Adding root .gitattributes without touching doc.txt's disk bytes changes its fingerprint.
          yield* writeTextFile(cwd, ".gitattributes", "* ident\n");
          const docWithIdent = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIdent);
          assert.notEqual(docWithIdent, beforeDoc);
          assert.match(docWithIdent!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          // Updating root .gitattributes again changes the fingerprint again.
          yield* writeTextFile(cwd, ".gitattributes", "* -ident\n");
          const docWithNoIdent = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithNoIdent);
          assert.notEqual(docWithNoIdent, docWithIdent);

          // Changing built-in conversion config (core.autocrlf) changes fingerprints without changing file bytes.
          yield* git(cwd, ["config", "core.autocrlf", "false"]);
          const docWithAutocrlfFalse = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithAutocrlfFalse);
          yield* git(cwd, ["config", "core.autocrlf", "input"]);
          const docWithAutocrlfInput = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithAutocrlfInput);
          assert.notEqual(docWithAutocrlfInput, docWithAutocrlfFalse);
          yield* git(cwd, ["config", "--unset", "core.autocrlf"]);

          // Dirty files using external clean filters (filter.<name>.clean / .process) omit
          // fingerprints so mutating the external filter script never produces a stale cache key,
          // while non-filtered files in the same repo keep their fingerprints.
          const filterScriptsDir = yield* makeTmpDir("git-filter-scripts-");
          const cleanScriptPath = NodePath.join(filterScriptsDir, "clean.mjs");
          const processScriptPath = NodePath.join(filterScriptsDir, "process.mjs");
          const nodeBin = process.execPath.replaceAll("\\", "/");
          const readDocPatch = (targetCwd: string) =>
            driver
              .getReviewDiffPreview({
                cwd: targetCwd,
                sourceKind: "working-tree",
                file: { sourceKind: "working-tree", path: "doc.txt", previousPath: null },
              })
              .pipe(Effect.map((preview) => preview.sources[0]!.diff));
          const writeProcessScript = (output: string) =>
            writeTextFile(
              filterScriptsDir,
              "process.mjs",
              [
                'const pkt = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]); };',
                'const flush = Buffer.from("0000");',
                'let buf = Buffer.alloc(0); let state = "handshake";',
                'process.stdin.on("data", (chunk) => {',
                "  buf = Buffer.concat([buf, chunk]);",
                "  while (buf.length >= 4) {",
                '    const len = Number.parseInt(buf.subarray(0, 4).toString("ascii"), 16);',
                "    if (len === 0) {",
                "      buf = buf.subarray(4);",
                '      if (state === "handshake") { process.stdout.write(Buffer.concat([pkt("git-filter-server\\n"), pkt("version=2\\n"), flush])); state = "caps"; }',
                '      else if (state === "caps") { process.stdout.write(Buffer.concat([pkt("capability=clean\\n"), flush])); state = "cmd"; }',
                '      else if (state === "cmd") { state = "content"; }',
                `      else { process.stdout.write(Buffer.concat([pkt("status=success\\n"), flush, pkt(${JSON.stringify(output)}), flush, flush])); state = "cmd"; }`,
                "      continue;",
                "    }",
                "    if (buf.length < len) break;",
                "    buf = buf.subarray(len);",
                "  }",
                "});",
                "",
              ].join("\n"),
            );
          yield* writeTextFile(
            filterScriptsDir,
            "clean.mjs",
            'process.stdout.write("filtered-v1\\n");\n',
          );
          yield* writeProcessScript("proc-v1\n");

          yield* writeTextFile(cwd, ".gitattributes", "doc.txt filter=custom\n");
          const docWithUnconfiguredFilter = yield* readFp(cwd, "doc.txt");
          const childBeforeFilterConfig = yield* readFp(cwd, "nested/child.txt");
          assert.isDefined(docWithUnconfiguredFilter);
          assert.isDefined(childBeforeFilterConfig);

          yield* git(cwd, [
            "config",
            "filter.custom.clean",
            `"${nodeBin}" "${cleanScriptPath.replaceAll("\\", "/")}"`,
          ]);
          const docWithCleanV1 = yield* readFp(cwd, "doc.txt");
          const childWithCleanConfig = yield* readFp(cwd, "nested/child.txt");
          assert.isUndefined(docWithCleanV1);
          assert.isDefined(childWithCleanConfig);
          assert.notEqual(childWithCleanConfig, childBeforeFilterConfig);
          assert.include(yield* readDocPatch(cwd), "+filtered-v1");

          // Mutating the external filter script changes git diff output while bytes/attrs/config stay identical.
          yield* writeTextFile(
            filterScriptsDir,
            "clean.mjs",
            'process.stdout.write("filtered-v2\\n");\n',
          );
          const docWithCleanV2 = yield* readFp(cwd, "doc.txt");
          assert.isUndefined(docWithCleanV2);
          assert.isDefined(yield* readFp(cwd, "nested/child.txt"));
          assert.include(yield* readDocPatch(cwd), "+filtered-v2");

          // Disabling filter.<name>.clean with an empty value still omits fingerprints when .process is active.
          yield* git(cwd, ["config", "--add", "filter.custom.clean", ""]);
          yield* git(cwd, [
            "config",
            "filter.custom.process",
            `"${nodeBin}" "${processScriptPath.replaceAll("\\", "/")}"`,
          ]);
          assert.isUndefined(yield* readFp(cwd, "doc.txt"));
          assert.isDefined(yield* readFp(cwd, "nested/child.txt"));
          assert.include(yield* readDocPatch(cwd), "+proc-v1");
          yield* writeProcessScript("proc-v2\n");
          assert.isUndefined(yield* readFp(cwd, "doc.txt"));
          assert.include(yield* readDocPatch(cwd), "+proc-v2");

          // Disabling .process too (leaving only smudge) restores fingerprinting for doc.txt.
          yield* git(cwd, ["config", "--add", "filter.custom.process", ""]);
          yield* git(cwd, ["config", "filter.custom.smudge", "cat"]);
          assert.isDefined(yield* readFp(cwd, "doc.txt"));
          yield* git(cwd, ["config", "--unset-all", "filter.custom.clean"]);
          yield* git(cwd, ["config", "--unset-all", "filter.custom.process"]);
          yield* git(cwd, ["config", "--unset-all", "filter.custom.smudge"]);

          // Deleting a staged .gitattributes from the worktree still reflects the indexed rules and updates when the index changes.
          yield* writeTextFile(cwd, ".gitattributes", "doc.txt binary\n");
          yield* git(cwd, ["add", ".gitattributes"]);
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          const docWithIndexedBinary = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIndexedBinary);

          yield* writeTextFile(cwd, ".gitattributes", "doc.txt -binary\n");
          yield* git(cwd, ["add", ".gitattributes"]);
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          const docWithIndexedText = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIndexedText);
          assert.notEqual(docWithIndexedText, docWithIndexedBinary);

          yield* git(cwd, ["rm", "--cached", ".gitattributes"]);
          const docAfterIndexAttrsRemoved = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docAfterIndexAttrsRemoved);
          assert.notEqual(docAfterIndexAttrsRemoved, docWithIndexedText);
          assert.notEqual(docAfterIndexAttrsRemoved, docWithIndexedBinary);

          // Editing an external core.attributesFile changes fingerprints without editing .git/config.
          const externalAttrsDir = yield* makeTmpDir("git-external-attrs-");
          const externalAttrsPath = NodePath.join(externalAttrsDir, "attributes");
          yield* writeTextFile(externalAttrsDir, "attributes", "doc.txt ident\n");
          yield* git(cwd, ["config", "core.attributesFile", externalAttrsPath]);
          const docWithExternalV1 = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithExternalV1);
          yield* writeTextFile(externalAttrsDir, "attributes", "doc.txt binary\n");
          const docWithExternalV2 = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithExternalV2);
          assert.notEqual(docWithExternalV2, docWithExternalV1);
          yield* git(cwd, ["config", "--unset", "core.attributesFile"]);

          // Linked worktrees resolve info/attributes through commondir and worktree-local config.
          const worktreeParent = yield* makeTmpDir();
          const linkedCwd = NodePath.join(worktreeParent, "linked");
          yield* git(cwd, ["worktree", "add", "-b", "attrs-wt", linkedCwd]);
          yield* writeTextFile(linkedCwd, "doc.txt", identLine);
          const linkedBeforeInfo = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedBeforeInfo);
          assert.match(linkedBeforeInfo!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          yield* writeTextFile(cwd, ".git/info/attributes", "* ident\n");
          const linkedAfterInfo = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedAfterInfo);
          assert.notEqual(linkedAfterInfo, linkedBeforeInfo);
          assert.match(linkedAfterInfo!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          yield* git(cwd, ["config", "extensions.worktreeConfig", "true"]);
          yield* git(linkedCwd, ["config", "--worktree", "filter.wt.clean", "cat"]);
          const linkedAfterWorktreeConfig = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedAfterWorktreeConfig);
          assert.notEqual(linkedAfterWorktreeConfig, linkedAfterInfo);

          // Conversion config exceeding the per-file byte budget omits wt- fingerprints cleanly.
          const configPath = NodePath.join(cwd, ".git", "config");
          const existingConfig = yield* fileSystem.readFileString(configPath);
          const padSection = [
            '[diff "oversized"]',
            ...Array.from(
              { length: 20 },
              (_, index) => `\tkey${String(index).padStart(2, "0")} = ${"x".repeat(8 * 1024)}`,
            ),
          ].join("\n");
          yield* fileSystem.writeFileString(configPath, `${existingConfig}\n${padSection}\n`);
          const docWithOversizedConfig = yield* readFp(cwd, "doc.txt");
          assert.isUndefined(docWithOversizedConfig);
        }),
    );
    it.effect(
      "changes OID-backed and symlink fingerprints when .gitattributes or info/attributes changes without changing OIDs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fileSystem = yield* FileSystem.FileSystem;
          yield* writeTextFile(cwd, "committed.txt", "v1\n");
          yield* writeTextFile(cwd, "staged.txt", "before\n");
          yield* writeTextFile(cwd, "deleted.txt", "remove me\n");
          yield* writeTextFile(cwd, "old-dir/moved.txt", "line1\nline2\nline3\n");
          if (symlinksSupported) {
            yield* writeTextFile(cwd, "typechange.txt", "regular\n");
          }
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Add OID attribute test fixtures"]);

          yield* git(cwd, ["checkout", "-b", "feature/oid-attrs"]);
          yield* writeTextFile(cwd, "committed.txt", "v2\n");
          yield* git(cwd, ["add", "committed.txt"]);
          yield* git(cwd, ["commit", "-m", "Update committed.txt"]);
          const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);

          // Stage-only worktree changes keep working tree equal to index so git emits nonzero OIDs.
          yield* writeTextFile(cwd, "staged.txt", "after\n");
          yield* git(cwd, ["add", "staged.txt"]);
          yield* git(cwd, ["rm", "deleted.txt"]);
          yield* writeTextFile(cwd, "new-dir/moved.txt", "line1\nline2\nline3\nline4\n");
          yield* git(cwd, ["rm", "old-dir/moved.txt"]);
          yield* git(cwd, ["add", "new-dir/moved.txt"]);
          if (symlinksSupported) {
            yield* fileSystem.remove(NodePath.join(cwd, "typechange.txt"));
            yield* fileSystem.symlink("target-a", NodePath.join(cwd, "typechange.txt"));
          }

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readWorktreeFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                sourceKind: "working-tree",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );
          const readCommitFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                commitSha,
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );
          const readBranchFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                baseRef: initialBranch,
                sourceKind: "branch-range",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );

          // Without attribute files, OID-backed and symlink fingerprints include the conversion hash.
          const stagedBefore = yield* readWorktreeFp("staged.txt");
          const stagedBeforeRepeat = yield* readWorktreeFp("staged.txt");
          const deletedBefore = yield* readWorktreeFp("deleted.txt");
          const movedBefore = yield* readWorktreeFp("new-dir/moved.txt");
          const commitBefore = yield* readCommitFp("committed.txt");
          const commitBeforeRepeat = yield* readCommitFp("committed.txt");
          const branchBefore = yield* readBranchFp("committed.txt");
          const linkBefore = symlinksSupported
            ? yield* readWorktreeFp("typechange.txt")
            : undefined;

          assert.isDefined(stagedBefore);
          assert.equal(stagedBeforeRepeat, stagedBefore);
          assert.match(
            stagedBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.isDefined(deletedBefore);
          assert.match(deletedBefore!, /^100644:000000:[0-9a-f]{7,16}:0{7,16}-[0-9a-f]{16}:D$/);
          assert.isDefined(movedBefore);
          assert.match(
            movedBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:R\d+$/,
          );
          assert.isDefined(commitBefore);
          assert.equal(commitBeforeRepeat, commitBefore);
          assert.match(
            commitBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.isDefined(branchBefore);
          assert.match(
            branchBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          if (symlinksSupported) {
            assert.isDefined(linkBefore);
            assert.match(
              linkBefore!,
              /^100644:120000:[0-9a-f]{7,16}:link-[0-9a-f]{16}-[0-9a-f]{16}:T$/,
            );
          }

          // Attributes under a rename's previousPath directory bust the renamed file only.
          yield* writeTextFile(cwd, "old-dir/.gitattributes", "*.txt binary\n");
          const movedAfterOldDir = yield* readWorktreeFp("new-dir/moved.txt");
          assert.isDefined(movedAfterOldDir);
          assert.notEqual(movedAfterOldDir, movedBefore);
          assert.match(
            movedAfterOldDir!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:R\d+$/,
          );
          assert.equal(yield* readWorktreeFp("staged.txt"), stagedBefore);
          assert.equal(yield* readCommitFp("committed.txt"), commitBefore);
          assert.equal(yield* readBranchFp("committed.txt"), branchBefore);

          // Adding root .gitattributes changes staged, deleted, commit, branch-range, and symlink fingerprints.
          yield* writeTextFile(cwd, ".gitattributes", "*.txt binary\n");
          const stagedWithBinary = yield* readWorktreeFp("staged.txt");
          const deletedWithBinary = yield* readWorktreeFp("deleted.txt");
          const commitWithBinary = yield* readCommitFp("committed.txt");
          const branchWithBinary = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithBinary);
          assert.notEqual(stagedWithBinary, stagedBefore);
          assert.match(
            stagedWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            stagedWithBinary!.split(":")[3]!.split("-")[0],
            stagedBefore!.split(":")[3]!.split("-")[0],
          );
          assert.isDefined(deletedWithBinary);
          assert.notEqual(deletedWithBinary, deletedBefore);
          assert.match(deletedWithBinary!, /^100644:000000:[0-9a-f]{7,16}:0{7,16}-[0-9a-f]{16}:D$/);
          assert.isDefined(commitWithBinary);
          assert.notEqual(commitWithBinary, commitBefore);
          assert.match(
            commitWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            commitWithBinary!.split(":")[3]!.split("-")[0],
            commitBefore!.split(":")[3]!.split("-")[0],
          );
          assert.isDefined(branchWithBinary);
          assert.notEqual(branchWithBinary, branchBefore);
          assert.match(
            branchWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            branchWithBinary!.split(":")[3]!.split("-")[0],
            branchBefore!.split(":")[3]!.split("-")[0],
          );
          if (symlinksSupported) {
            const linkWithBinary = yield* readWorktreeFp("typechange.txt");
            assert.isDefined(linkWithBinary);
            assert.notEqual(linkWithBinary, linkBefore);
            assert.match(
              linkWithBinary!,
              /^100644:120000:[0-9a-f]{7,16}:link-[0-9a-f]{16}-[0-9a-f]{16}:T$/,
            );
          }

          // Updating .gitattributes and info/attributes moves the fingerprints again.
          yield* writeTextFile(cwd, ".gitattributes", "* diff=custom\n");
          const stagedWithDiff = yield* readWorktreeFp("staged.txt");
          const commitWithDiff = yield* readCommitFp("committed.txt");
          const branchWithDiff = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithDiff);
          assert.notEqual(stagedWithDiff, stagedWithBinary);
          assert.isDefined(commitWithDiff);
          assert.notEqual(commitWithDiff, commitWithBinary);
          assert.isDefined(branchWithDiff);
          assert.notEqual(branchWithDiff, branchWithBinary);

          yield* writeTextFile(cwd, ".git/info/attributes", "*.txt -binary\n");
          const stagedWithInfo = yield* readWorktreeFp("staged.txt");
          const commitWithInfo = yield* readCommitFp("committed.txt");
          const branchWithInfo = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithInfo);
          assert.notEqual(stagedWithInfo, stagedWithDiff);
          assert.isDefined(commitWithInfo);
          assert.notEqual(commitWithInfo, commitWithDiff);
          assert.isDefined(branchWithInfo);
          assert.notEqual(branchWithInfo, branchWithDiff);

          // Oversized conversion config omits OID-backed and symlink fingerprints cleanly.
          const configPath = NodePath.join(cwd, ".git", "config");
          const existingConfig = yield* fileSystem.readFileString(configPath);
          const padSection = [
            '[diff "oversized"]',
            ...Array.from(
              { length: 20 },
              (_, index) => `\tkey${String(index).padStart(2, "0")} = ${"x".repeat(8 * 1024)}`,
            ),
          ].join("\n");
          yield* fileSystem.writeFileString(configPath, `${existingConfig}\n${padSection}\n`);
          assert.isUndefined(yield* readWorktreeFp("staged.txt"));
          assert.isUndefined(yield* readWorktreeFp("deleted.txt"));
          assert.isUndefined(yield* readCommitFp("committed.txt"));
          assert.isUndefined(yield* readBranchFp("committed.txt"));
          if (symlinksSupported) {
            assert.isUndefined(yield* readWorktreeFp("typechange.txt"));
          }
        }),
    );













    it.effect(
      "returns completionDelta unchanged or append-files on completionToken pass 2 and falls back on renames",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, "README.md", "changed\n");

          // Zero untracked files: opt-in completionDelta short-circuits without resending sources.
          const trackedNoUntracked = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          assert.isTrue(trackedNoUntracked.incomplete);
          assert.isDefined(trackedNoUntracked.completionToken);
          const unchanged = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedNoUntracked.completionToken!,
            completionDelta: true,
          });
          assert.equal(unchanged.completionMode, "unchanged");
          assert.deepStrictEqual(unchanged.sources, []);
          assert.isUndefined(unchanged.incomplete);

          // Legacy pass 2 without completionDelta still receives the full sources payload.
          const trackedLegacy = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          const legacyComplete = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedLegacy.completionToken!,
          });
          assert.isUndefined(legacyComplete.completionMode);
          assert.deepStrictEqual(
            legacyComplete.sources[0]!.files?.map((file) => file.path),
            ["README.md"],
          );

          // With an untracked file added, metadataOnly completionDelta sends only the new file.
          yield* writeTextFile(cwd, "untracked.txt", "new line\n");
          const trackedWithUntracked = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          assert.deepStrictEqual(
            trackedWithUntracked.sources[0]!.files?.map((file) => file.path),
            ["README.md"],
          );
          const appended = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedWithUntracked.completionToken!,
            completionDelta: true,
          });
          assert.equal(appended.completionMode, "append-files");
          assert.deepStrictEqual(
            appended.sources[0]!.files?.map((file) => file.path),
            ["untracked.txt"],
          );

          // An unstaged rename alters a pass-1 tracked entry (deleted -> renamed), so fall back to full payload.
          yield* writeTextFile(cwd, "origin.txt", "line 1\nline 2\nline 3\nline 4\n");
          yield* git(cwd, ["add", "origin.txt"]);
          yield* git(cwd, ["commit", "-m", "Add origin.txt"]);
          yield* fileSystem.remove(path.join(cwd, "origin.txt"));
          yield* writeTextFile(cwd, "renamed.txt", "line 1\nline 2\nline 3\nline 4\n");
          const trackedBeforeRename = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          const renameFallback = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedBeforeRename.completionToken!,
            completionDelta: true,
          });
          assert.isUndefined(renameFallback.completionMode);
          assert.isTrue(
            renameFallback.sources[0]!.files?.some(
              (file) => file.path === "renamed.txt" && file.previousPath === "origin.txt",
            ),
          );
        }),
    );

    it.effect("keeps a file read's fingerprint for a pure rename between C-quoted paths", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["config", "core.quotePath", "true"]);
        yield* writeTextFile(cwd, "café.txt", "same\n");
        yield* git(cwd, ["add", "café.txt"]);
        yield* git(cwd, ["commit", "-m", "Add café"]);
        yield* git(cwd, ["mv", "café.txt", "señor.txt"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          sourceKind: "working-tree",
          metadataOnly: true,
          includeFileFingerprints: true,
        });
        const stat = preview.sources[0]!.files?.find((file) => file.path === "señor.txt");
        assert.equal(stat?.previousPath, "café.txt");
        assert.equal(stat?.changeType, "rename-pure");
        assert.isDefined(stat?.fingerprint);
        const patch = yield* driver.getReviewDiffPreview({
          cwd,
          includeFileFingerprints: true,
          file: {
            sourceKind: "working-tree",
            path: stat!.path,
            previousPath: stat!.previousPath,
            ...(stat!.changeType ? { changeType: stat!.changeType } : {}),
          },
        });
        assert.notInclude(patch.sources[0]!.diff, "\nindex ");
        assert.include(patch.sources[0]!.diff, 'rename to "se\\303\\261or.txt"');
        assert.equal(patch.sources[0]!.files?.[0]?.fingerprint, stat!.fingerprint);
      }),
    );

    it.effect(
      "attaches stable per-file fingerprints when includeFileFingerprints is requested",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "a.txt", "aaa\n");
          yield* writeTextFile(cwd, "b.txt", "bbb\n");
          yield* writeTextFile(cwd, "gone.txt", "gone\n");
          yield* git(cwd, ["add", "a.txt", "b.txt", "gone.txt"]);
          yield* git(cwd, ["commit", "-m", "Add a and b"]);
          yield* writeTextFile(cwd, "a.txt", "111\n");
          yield* writeTextFile(cwd, "b.txt", "222\n");
          // A deletion makes rename detection hash the untracked file in the preview.
          yield* git(cwd, ["rm", "-q", "gone.txt"]);
          yield* writeTextFile(cwd, "new.txt", "new\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const withoutFlag = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
          });
          assert.isUndefined(withoutFlag.sources[0]!.files?.[0]?.fingerprint);

          const first = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const second = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (preview: ReviewDiffPreviewResult, filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;
          const aFirst = fpOf(first, "a.txt");
          const bFirst = fpOf(first, "b.txt");
          assert.isDefined(aFirst);
          assert.isDefined(bFirst);
          assert.equal(fpOf(second, "a.txt"), aFirst);
          assert.equal(fpOf(second, "b.txt"), bFirst);
          // A file read carries the same fingerprint, so clients can match a patch to its preview.
          for (const stat of first.sources[0]!.files?.filter((file) =>
            ["a.txt", "new.txt"].includes(file.path),
          ) ?? []) {
            const patch = yield* driver.getReviewDiffPreview({
              cwd,
              includeFileFingerprints: true,
              file: {
                sourceKind: "working-tree",
                path: stat.path,
                previousPath: null,
                ...(stat.changeType ? { changeType: stat.changeType } : {}),
              },
            });
            assert.isDefined(stat.fingerprint);
            assert.equal(patch.sources[0]!.files?.[0]?.fingerprint, stat.fingerprint);
          }

          // A file that changes between its stat hash and its patch read carries no fingerprint, so
          // restoring the hashed content cannot make a client keep the mismatched patch.
          const delegate = yield* FileSystem.FileSystem;
          const racing = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...delegate,
                open: (filePath, options) =>
                  delegate
                    .open(filePath, options)
                    .pipe(
                      Effect.tap(() =>
                        Effect.addFinalizer(() =>
                          delegate
                            .writeFileString(filePath, "raced\n")
                            .pipe(Effect.orElseSucceed(() => undefined)),
                        ),
                      ),
                    ),
              }),
            ),
            Effect.provide(layerServerConfig),
          );
          for (const stat of first.sources[0]!.files?.filter((file) =>
            ["a.txt", "new.txt"].includes(file.path),
          ) ?? []) {
            const patch = yield* racing.getReviewDiffPreview({
              cwd,
              includeFileFingerprints: true,
              file: {
                sourceKind: "working-tree",
                path: stat.path,
                previousPath: null,
                ...(stat.changeType ? { changeType: stat.changeType } : {}),
              },
            });
            assert.include(patch.sources[0]!.diff, "+raced");
            assert.isUndefined(patch.sources[0]!.files?.[0]?.fingerprint);
          }

          // Same byte length and line counts within the same tick must still move a.txt's fingerprint only.
          yield* writeTextFile(cwd, "a.txt", "333\n");
          const afterEdit = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.isDefined(fpOf(afterEdit, "a.txt"));
          assert.notEqual(fpOf(afterEdit, "a.txt"), aFirst);
          assert.equal(fpOf(afterEdit, "b.txt"), bFirst);
        }),
    );

    // A driver that runs `race.current.before` right before `git diff --patch` starts and
    // `race.current.after` right after it exits, so a test can change the repo only while Git
    // reads a patch.
    // `gitConfig` (`-c` pairs) outranks the test setup's environment config in every Git command.
    const makePatchRaceDriver = Effect.fnUntraced(function* (
      gitConfig: ReadonlyArray<string> = [],
    ) {
      const race: {
        current:
          | { readonly before: Effect.Effect<void>; readonly after: Effect.Effect<void> }
          | undefined;
      } = { current: undefined };
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((original) =>
        Effect.gen(function* () {
          const command =
            ChildProcess.isStandardCommand(original) && gitConfig.length > 0
              ? ChildProcess.make(
                  original.command,
                  [...gitConfig.flatMap((entry) => ["-c", entry]), ...original.args],
                  original.options,
                )
              : original;
          const hooks =
            ChildProcess.isStandardCommand(command) && command.args.includes("--patch")
              ? race.current
              : undefined;
          if (hooks === undefined) return yield* delegate.spawn(command);
          yield* hooks.before;
          const handle = yield* delegate.spawn(command);
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: handle.exitCode.pipe(Effect.tap(() => hooks.after)),
          });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      return { driver, race };
    });

    it.effect(
      "omits a file read's fingerprint when content, mode, or attributes change only while Git reads the patch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "a.txt", "base\n");
          yield* git(cwd, ["add", "a.txt"]);
          yield* git(cwd, ["commit", "-m", "Add a"]);
          const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "a.txt", "AAA\n");
          const fileSystem = yield* FileSystem.FileSystem;
          const write = (relativePath: string, contents: string) =>
            fileSystem
              .writeFileString(NodePath.join(cwd, relativePath), contents)
              .pipe(Effect.orDie);
          const { driver, race } = yield* makePatchRaceDriver();
          const readPreview = (commit?: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                ...(commit === undefined
                  ? { sourceKind: "working-tree" as const }
                  : { commitSha: commit }),
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === "a.txt")?.fingerprint,
                ),
              );
          const readPatch = (commit?: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                includeFileFingerprints: true,
                ...(commit === undefined
                  ? {
                      file: {
                        sourceKind: "working-tree" as const,
                        path: "a.txt",
                        previousPath: null,
                        changeType: "change" as const,
                      },
                    }
                  : {
                      commitSha: commit,
                      file: { sourceKind: "commit" as const, path: "a.txt", previousPath: null },
                    }),
              })
              .pipe(
                Effect.map((result) => ({
                  diff: result.sources[0]!.diff,
                  fingerprint: result.sources[0]!.files?.[0]?.fingerprint,
                })),
              );
          const fingerprint = yield* readPreview();
          assert.isDefined(fingerprint);
          assert.equal((yield* readPatch()).fingerprint, fingerprint);

          // A -> B -> A: the stats before and after the patch both hash AAA, but Git diffed BBB.
          race.current = { before: write("a.txt", "BBB\n"), after: write("a.txt", "AAA\n") };
          const swapped = yield* readPatch();
          assert.include(swapped.diff, "+BBB");
          assert.isUndefined(swapped.fingerprint);

          // Both blobs' OIDs start with 3db7d758, so only whole OIDs tell them apart.
          yield* writeTextFile(cwd, "a.txt", "variant008655\n");
          const variantFingerprint = yield* readPreview();
          race.current = undefined;
          assert.equal((yield* readPatch()).fingerprint, variantFingerprint);
          race.current = {
            before: write("a.txt", "variant015094\n"),
            after: write("a.txt", "variant008655\n"),
          };
          const collided = yield* readPatch();
          assert.include(collided.diff, "+variant015094");
          assert.isUndefined(collided.fingerprint);

          // A mode change only while Git reads the patch leaves the same blobs on both sides. The
          // test setup turns off `core.filemode`, so Git takes the worktree mode from the index.
          const gitDriver = yield* GitVcsDriver.GitVcsDriver;
          const baseBlob = yield* git(cwd, ["rev-parse", "HEAD:a.txt"]);
          const setMode = (mode: string) =>
            git(cwd, ["update-index", "--cacheinfo", `${mode},${baseBlob},a.txt`]).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
              Effect.orDie,
              Effect.asVoid,
            );
          race.current = { before: setMode("100755"), after: setMode("100644") };
          const executable = yield* readPatch();
          assert.include(executable.diff, "new mode 100755");
          assert.isUndefined(executable.fingerprint);

          // An attribute added before Git reads the patch makes it binary; it is removed only
          // after the request, so the stat after the patch must read attributes again.
          yield* writeTextFile(cwd, "a.txt", "AAA\n");
          race.current = { before: write(".gitattributes", "a.txt -diff\n"), after: Effect.void };
          const binary = yield* readPatch();
          race.current = undefined;
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          assert.include(binary.diff, "Binary files");
          assert.isUndefined(binary.fingerprint);
          assert.equal((yield* readPatch()).fingerprint, fingerprint);

          // Commit reads too: attributes can change what Git diffs between two fixed commits.
          const commitFingerprint = yield* readPreview(commitSha);
          assert.isDefined(commitFingerprint);
          assert.equal((yield* readPatch(commitSha)).fingerprint, commitFingerprint);
          race.current = { before: write(".gitattributes", "a.txt -diff\n"), after: Effect.void };
          const binaryCommit = yield* readPatch(commitSha);
          race.current = undefined;
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          assert.include(binaryCommit.diff, "Binary files");
          assert.isUndefined(binaryCommit.fingerprint);
          assert.equal((yield* readPatch(commitSha)).fingerprint, commitFingerprint);
        }),
    );

    it.effect("answers a group's files as reads of each file alone, up to the output limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fileSystem = yield* FileSystem.FileSystem;
        yield* initRepoWithCommit(cwd);
        // The section after a type change's two, and a line that starts like a section after its CR.
        // The header of the second file starts with that of the first.
        const second = "edit.txt b/edit.txt2";
        for (const name of [
          "edit.txt",
          second,
          "gone.txt",
          "link",
          "mine.txt",
          "old name.txt",
          "z.txt",
        ]) {
          yield* writeTextFile(cwd, name, `${name}\nsame\nsame\nsame\n`);
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Add files"]);
        yield* writeTextFile(cwd, "edit.txt", "edit\rdiff --git a/z.txt b/z.txt\nsame\nsame\n");
        yield* writeTextFile(cwd, second, "second\n");
        yield* git(cwd, ["rm", "-q", "gone.txt"]);
        if (symlinksSupported) {
          yield* fileSystem.remove(NodePath.join(cwd, "link"));
          yield* fileSystem.symlink("edit.txt", NodePath.join(cwd, "link"));
        }
        yield* writeTextFile(cwd, "mine.txt", "mine\n");
        yield* git(cwd, ["mv", "old name.txt", "new näme.txt"]);
        yield* writeTextFile(cwd, "new.txt", "untracked\n");
        yield* writeTextFile(cwd, "z.txt", "z\n");
        yield* writeTextFile(cwd, "zz-huge.txt", "huge\n".repeat(300_000));
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const sourceKind = "working-tree" as const;
        const comparison = { cwd, includeFileFingerprints: true };
        const preview = yield* driver.getReviewDiffPreview({
          ...comparison,
          sourceKind,
          metadataOnly: true,
        });
        const files = preview.sources[0]!.files!.map(({ path, previousPath, changeType }) => ({
          path,
          previousPath,
          sourceKind,
          ...(changeType ? { changeType } : {}),
        }));
        const alone = yield* Effect.forEach(files, (file) =>
          driver
            .getReviewDiffPreview({ ...comparison, file })
            .pipe(Effect.map(({ sources }) => sources.find(({ kind }) => kind === sourceKind)!)),
        );
        const group = yield* driver.getReviewDiffPreview({
          ...comparison,
          files: [files[0]!, ...files.slice(1)],
        });
        assert.equal(files.at(-1)?.path, "zz-huge.txt");
        const path = (source: (typeof alone)[number]) => source.files![0]!.path;
        assert.deepStrictEqual(
          group.sources.toSorted((left, right) => (path(left) < path(right) ? -1 : 1)),
          alone.slice(0, -1),
        );
        // A group always answers its first file, so it never costs more than reads of each alone.
        const cut = yield* driver.getReviewDiffPreview({ ...comparison, files: files.slice(-1) });
        assert.isTrue(cut.sources[0]?.truncated);
        assert.deepStrictEqual(cut.sources, alone.slice(-1));
        const diffOf = (name: string) => alone.find((source) => path(source) === name)!.diff;
        // The files of a group that are answered when the output limit cuts right after `before`.
        const answeredUntil = Effect.fnUntraced(function* (before: string) {
          const padding = "x".repeat(1024 * 1024 - before.length);
          const firstLine = `edit\rdiff --git a/z.txt b/z.txt${padding}`;
          yield* writeTextFile(cwd, "edit.txt", `${firstLine}\nsame\nsame\n`);
          const { sources } = yield* driver.getReviewDiffPreview({
            ...comparison,
            files: files.filter((file) => /^(edit|gone|link|z)\b/.test(file.path)),
          });
          return sources.map(path);
        });
        // A cut header can be the second one of the file above, as in the type change of `link`.
        const edited = diffOf("edit.txt");
        assert.deepStrictEqual(yield* answeredUntil(`${edited}diff --g`), []);
        assert.deepStrictEqual(yield* answeredUntil(`${edited}diff --git a/${second}`), []);
        const shown = `${edited}${diffOf(second)}${diffOf("gone.txt")}`;
        assert.deepStrictEqual(yield* answeredUntil(`${shown}diff --git a/l`), [
          "edit.txt",
          second,
        ]);
        if (symlinksSupported) {
          const [removed] = diffOf("link").split(/(?<=\n)(?=diff --git )/);
          assert.deepStrictEqual(yield* answeredUntil(`${shown}${removed}diff --git a/l`), [
            "edit.txt",
            second,
            "gone.txt",
          ]);
        }
      }),
    );

    it.effect.each(["text=auto", "core.autocrlf=2"])(
      "confirms CRLF patch fingerprints against the index with %s",
      (source) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const attributes = source === "text=auto" ? "* text=auto" : "";
          yield* writeTextFile(cwd, ".gitattributes", attributes);
          yield* writeTextFile(cwd, "a.txt", "line1\n");
          yield* git(cwd, ["add", ".gitattributes", "a.txt"]);
          yield* git(cwd, ["commit", "-m", "Add a"]);
          // Git keeps a worktree file's CRLF when its index entry already has CRLF.
          yield* writeTextFile(cwd, "a.txt", "line1\r\nline2\r\n");
          const crlfBlob = yield* git(cwd, ["hash-object", "-w", "--no-filters", "a.txt"]);
          yield* git(cwd, ["update-index", "--cacheinfo", `100644,${crlfBlob},a.txt`]);
          yield* writeTextFile(cwd, "a.txt", "line1\r\nline2\r\nline3\r\n");
          yield* writeTextFile(cwd, "new.txt", "new\r\n");
          yield* writeTextFile(cwd, "lf.txt", "lf\n");
          const fileSystem = yield* FileSystem.FileSystem;
          const write = (contents: string) =>
            fileSystem.writeFileString(NodePath.join(cwd, "a.txt"), contents).pipe(Effect.orDie);
          const { driver, race } = yield* makePatchRaceDriver(
            source === "text=auto" ? [] : [source],
          );
          const read = Effect.fnUntraced(function* (filePath: string) {
            const preview = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const stat = preview.sources[0]!.files?.find((file) => file.path === filePath);
            assert.isDefined(stat?.fingerprint);
            const patch = yield* driver.getReviewDiffPreview({
              cwd,
              includeFileFingerprints: true,
              file: {
                sourceKind: "working-tree",
                path: filePath,
                previousPath: null,
                ...(stat?.changeType ? { changeType: stat.changeType } : {}),
              },
            });
            return {
              fingerprint: stat?.fingerprint,
              patchFingerprint: patch.sources[0]!.files?.[0]?.fingerprint,
              diff: patch.sources[0]!.diff,
            };
          });
          const staged = yield* read("a.txt");
          const untracked = yield* read("new.txt");
          // Bytes the path's filters leave alone keep their fingerprint in a file read.
          const lf = yield* read("lf.txt");
          assert.equal(lf.patchFingerprint, lf.fingerprint);
          // The CRLF index suppresses conversion. The untracked file has an empty index blob.
          assert.isUndefined(staged.patchFingerprint);
          assert.equal(untracked.patchFingerprint, untracked.fingerprint);
          // CRLF swapped for LF only while Git reads the patch cannot keep a stale fingerprint.
          race.current = {
            before: write("line1\nline2\nline3\n"),
            after: write("line1\r\nline2\r\nline3\r\n"),
          };
          const swapped = yield* read("a.txt");
          race.current = undefined;
          assert.notInclude(swapped.diff, "-line1");
          assert.isUndefined(swapped.patchFingerprint);
          assert.equal(swapped.fingerprint, staged.fingerprint);

          // Swap only the index during --patch. The unfiltered bytes still match both stats.
          const lfBlob = yield* git(cwd, ["rev-parse", "HEAD:a.txt"]);
          const gitDriver = yield* GitVcsDriver.GitVcsDriver;
          const setIndex = (blob: string) =>
            git(cwd, ["update-index", "--cacheinfo", `100644,${blob},a.txt`]).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
              Effect.orDie,
              Effect.asVoid,
            );
          race.current = { before: setIndex(lfBlob), after: setIndex(crlfBlob) };
          const indexSwap = yield* read("a.txt");
          race.current = undefined;
          assert.notInclude(indexSwap.diff, "-line1");
          assert.equal(indexSwap.fingerprint, staged.fingerprint);
          assert.isUndefined(indexSwap.patchFingerprint);

          yield* git(cwd, ["restore", "--staged", "a.txt"]);
          const restored = yield* read("a.txt");
          assert.include(staged.diff, "-line1");
          assert.notInclude(restored.diff, "-line1");
          assert.notEqual(restored.fingerprint, staged.fingerprint);
          // An LF index blob makes Git convert the CRLF bytes, so the file read keeps its fingerprint.
          assert.equal(restored.patchFingerprint, restored.fingerprint);
          assert.equal((yield* read("new.txt")).fingerprint, untracked.fingerprint);

          yield* write("line1\r\nline2\nline3\r\n");
          const mixed = yield* read("a.txt");
          assert.equal(mixed.patchFingerprint, mixed.fingerprint);

          // A second clean transformation must not count as newline conversion.
          yield* writeTextFile(cwd, ".gitattributes", attributes + "\na.txt ident\n");
          yield* write("line1\r\n$Id: transformed $\r\n");
          assert.isUndefined((yield* read("a.txt")).patchFingerprint);
        }),
    );

    it.effect("omits fingerprints while replace refs swap diffed objects", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "a.txt", "one\n");
        yield* git(cwd, ["add", "a.txt"]);
        yield* git(cwd, ["commit", "-m", "one"]);
        yield* writeTextFile(cwd, "a.txt", "two\n");
        yield* git(cwd, ["add", "a.txt"]);
        yield* git(cwd, ["commit", "-m", "two"]);
        const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const read = () =>
          driver.getReviewDiffPreview({
            cwd,
            commitSha,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
        const before = yield* read();
        // The replacement keeps the raw OIDs and line counts that fingerprints hash.
        yield* writeTextFile(cwd, "three.txt", "six\n");
        const replacement = yield* git(cwd, ["hash-object", "-w", "three.txt"]);
        const original = yield* git(cwd, ["rev-parse", `${commitSha}:a.txt`]);
        yield* git(cwd, ["replace", original, replacement]);
        const patch = yield* driver.getReviewDiffPreview({
          cwd,
          sourceKind: "working-tree",
          metadataOnly: true,
        });
        assert.isTrue(metadata.sources[0]!.patchesDeferred);
        assert.isEmpty(metadata.sources[0]!.diff);
        assert.deepStrictEqual(metadata.sources[0]!.files, [
          {
            path: "README.md",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
        ]);
      }),
    );

    it.effect(
      "omits fingerprints instead of using size+mtime when dirty files exceed the hashing budget",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const files = [
            "small.txt",
            "oversized.txt",
            ...Array.from(
              { length: 10 },
              (_, index) => `chunk-${String(index).padStart(2, "0")}.txt`,
            ),
          ];
          for (const file of files) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...files]);
          yield* git(cwd, ["commit", "-m", "Add budget fixture files"]);

          yield* writeTextFile(cwd, "small.txt", "edited\n");
          // Exceeds the 128 KiB per-file hash cap.
          yield* writeTextFile(cwd, "oversized.txt", `${"x".repeat(130 * 1024)}\n`);
          // Ten 120 KiB dirty files exceed the 1 MiB per-preview total hash budget.
          const chunkBody = `${"y".repeat(120 * 1024)}\n`;
          for (let index = 0; index < 10; index += 1) {
            yield* writeTextFile(cwd, `chunk-${String(index).padStart(2, "0")}.txt`, chunkBody);
          }

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.isUndefined(fpOf("oversized.txt"));
          assert.include(fpOf("chunk-00.txt") ?? "", ":wt-");
          assert.isUndefined(fpOf("chunk-09.txt"));
          assert.include(fpOf("small.txt") ?? "", ":wt-");

          // A group hashes its files again after the patch, so it needs more than the preview.
          const listed = preview.sources[0]!.files!.filter((file) => file.fingerprint);
          const group = yield* driver.getReviewDiffPreview({
            cwd,
            includeFileFingerprints: true,
            files: listed.map(({ path, previousPath }) => ({
              path,
              previousPath,
              changeType: "change" as const,
              sourceKind: "working-tree" as const,
            })),
          });
          assert.deepStrictEqual(
            group.sources.flatMap((source) => source.files ?? []),
            listed,
          );
        }),
    );

    it.effect(
      "bounds working-tree fingerprint reads and charges actual bytes when files grow after stat",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "stable.txt", "base\n");
          yield* writeTextFile(cwd, "grows-over-file-cap.txt", "base\n");
          yield* git(cwd, ["add", "stable.txt", "grows-over-file-cap.txt"]);
          yield* git(cwd, ["commit", "-m", "Add growing-file fixture"]);

          yield* writeTextFile(cwd, "stable.txt", "edited\n");
          yield* writeTextFile(cwd, "grows-over-file-cap.txt", "small\n");

          const delegate = yield* FileSystem.FileSystem;
          const digest = yield* Digest.Digest;
          const oversizedBody = new Uint8Array(300 * 1024).fill(0x78);
          const sharedChunkBody = Uint8Array.from(
            { length: 120 * 1024 },
            (_, index) => index & 0xff,
          );
          const expectedGrowingHash = Hex.encode(
            yield* digest.digest(Digest.sha256, sharedChunkBody),
          ).slice(0, 16);
          const growingSharedFiles = Array.from(
            { length: 10 },
            (_, index) => `grows-${String(index).padStart(2, "0")}.txt`,
          );
          const grownPaths = new Set<string>();
          const readFileCalls: Array<string> = [];
          const bytesReadByName = new Map<string, number>();

          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            readFile: (filePath) => {
              readFileCalls.push(filePath);
              return delegate.readFile(filePath);
            },
            stat: Effect.fnUntraced(function* (filePath) {
              const info = yield* delegate.stat(filePath);
              const name = NodePath.basename(filePath);
              if (!grownPaths.has(name)) {
                if (name === "grows-over-file-cap.txt") {
                  grownPaths.add(name);
                  yield* delegate.writeFile(filePath, oversizedBody);
                } else if (growingSharedFiles.includes(name)) {
                  grownPaths.add(name);
                  yield* delegate.writeFile(filePath, sharedChunkBody);
                }
              }
              return info;
            }),
            open: (filePath, options) =>
              delegate.open(filePath, options).pipe(
                Effect.map((handle): FileSystem.File => {
                  const name = NodePath.basename(filePath);
                  return {
                    ...handle,
                    read: (buffer, readOptions) =>
                      handle.read(buffer, readOptions).pipe(
                        Effect.tap((bytesRead) =>
                          Effect.sync(() => {
                            bytesReadByName.set(name, (bytesReadByName.get(name) ?? 0) + bytesRead);
                          }),
                        ),
                      ),
                    readAlloc: (size, readOptions) =>
                      handle.readAlloc(size, readOptions).pipe(
                        Effect.tap((chunk) =>
                          Effect.sync(() => {
                            if (Option.isSome(chunk)) {
                              bytesReadByName.set(
                                name,
                                (bytesReadByName.get(name) ?? 0) + chunk.value.byteLength,
                              );
                            }
                          }),
                        ),
                      ),
                  };
                }),
              ),
          });

          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );

          // Phase 1: a single file growing past the 128 KiB per-file cap stops at 128 KiB + 1.
          const perFilePreview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const perFileFp = (filePath: string) =>
            perFilePreview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.deepEqual(
            readFileCalls.filter((filePath) =>
              ["stable.txt", "grows-over-file-cap.txt"].includes(NodePath.basename(filePath)),
            ),
            [],
          );
          assert.include(perFileFp("stable.txt") ?? "", ":wt-");
          assert.isUndefined(perFileFp("grows-over-file-cap.txt"));
          assert.equal(bytesReadByName.get("grows-over-file-cap.txt"), 128 * 1024 + 1);

          // Phase 2: ten files growing to 120 KiB each after stat stay within the 1 MiB shared budget.
          for (const file of growingSharedFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...growingSharedFiles]);
          yield* git(cwd, ["commit", "-m", "Add shared-budget growing files"]);
          for (const file of growingSharedFiles) {
            yield* writeTextFile(cwd, file, "tiny\n");
          }
          bytesReadByName.clear();
          readFileCalls.length = 0;

          const sharedPreview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const sharedFp = (filePath: string) =>
            sharedPreview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.deepEqual(
            readFileCalls.filter((filePath) =>
              ["stable.txt", ...growingSharedFiles].includes(NodePath.basename(filePath)),
            ),
            [],
          );
          assert.include(sharedFp("stable.txt") ?? "", ":wt-");
          const fingerprintedGrowing = growingSharedFiles.filter(
            (name) => sharedFp(name)?.includes(`:wt-${expectedGrowingHash}-`) === true,
          );
          assert.equal(fingerprintedGrowing.length, 8);
          assert.equal(growingSharedFiles.filter((name) => sharedFp(name) === undefined).length, 2);
          const totalSharedBytesRead = ["stable.txt", ...growingSharedFiles].reduce(
            (sum, name) => sum + (bytesReadByName.get(name) ?? 0),
            0,
          );
          // Total read stays bounded by the 1 MiB shared budget plus at most one 1-byte overflow probe per growing file.
          assert.isAtMost(totalSharedBytesRead, 1024 * 1024 + growingSharedFiles.length);
        }),
    );

    it.effect(
      "shares one 1 MiB fingerprint budget and reuses per-path hashes across comparison sources",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const sharedFiles = Array.from(
            { length: 8 },
            (_, index) => `shared-${String(index).padStart(2, "0")}.txt`,
          );
          const wtOnlyFiles = Array.from(
            { length: 6 },
            (_, index) => `wt-only-${String(index).padStart(2, "0")}.txt`,
          );
          const brOnlyFiles = Array.from(
            { length: 6 },
            (_, index) => `br-only-${String(index).padStart(2, "0")}.txt`,
          );
          const chunk128KiB = (fillByte: number) => new Uint8Array(128 * 1024).fill(fillByte);

          const delegate = yield* FileSystem.FileSystem;
          for (const file of sharedFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          for (const file of wtOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x41));
          }
          for (const file of brOnlyFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...sharedFiles, ...wtOnlyFiles, ...brOnlyFiles]);
          yield* git(cwd, ["commit", "-m", "Add multi-source fingerprint fixtures"]);

          yield* git(cwd, ["checkout", "-b", "feature/shared-budget"]);
          yield* writeTextFile(cwd, sharedFiles[0]!, "committed-on-branch\n");
          for (const file of wtOnlyFiles) {
            yield* writeTextFile(cwd, file, "branch-edit\n");
          }
          for (const file of brOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x42));
          }
          yield* git(cwd, ["add", sharedFiles[0]!, ...wtOnlyFiles, ...brOnlyFiles]);
          yield* git(cwd, ["commit", "-m", "Diverge branch from base"]);

          const opensByName = new Map<string, number>();
          const bytesReadByName = new Map<string, number>();
          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            open: (filePath, options) =>
              delegate.open(filePath, options).pipe(
                Effect.map((handle): FileSystem.File => {
                  const name = NodePath.basename(filePath);
                  opensByName.set(name, (opensByName.get(name) ?? 0) + 1);
                  return {
                    ...handle,
                    read: (buffer, readOptions) =>
                      handle.read(buffer, readOptions).pipe(
                        Effect.tap((bytesRead) =>
                          Effect.sync(() => {
                            bytesReadByName.set(name, (bytesReadByName.get(name) ?? 0) + bytesRead);
                          }),
                        ),
                      ),
                  };
                }),
              ),
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );

          // Part 1: 8 dirty 128 KiB files appearing in both sources are hashed once and reused.
          for (const file of sharedFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x43));
          }
          const bothPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const wtSource = bothPreview.sources.find((source) => source.kind === "working-tree");
          const brSource = bothPreview.sources.find((source) => source.kind === "branch-range");
          assert.isDefined(wtSource);
          assert.isDefined(brSource);

          for (const file of sharedFiles) {
            const wtFp = wtSource!.files?.find((entry) => entry.path === file)?.fingerprint;
            const brFp = brSource!.files?.find((entry) => entry.path === file)?.fingerprint;
            assert.include(wtFp ?? "", ":wt-");
            assert.include(brFp ?? "", ":wt-");
            assert.equal(opensByName.get(file), 1);
          }
          const wtShared0 = wtSource!.files?.find(
            (entry) => entry.path === sharedFiles[0]!,
          )?.fingerprint;
          const brShared0 = brSource!.files?.find(
            (entry) => entry.path === sharedFiles[0]!,
          )?.fingerprint;
          assert.notEqual(wtShared0, brShared0);
          assert.equal(wtShared0?.split(":")[3], brShared0?.split(":")[3]);
          const part1BytesRead = sharedFiles.reduce(
            (sum, file) => sum + (bytesReadByName.get(file) ?? 0),
            0,
          );
          assert.isAtMost(part1BytesRead, 1024 * 1024);

          // Part 2: distinct dirty 128 KiB files across both sources share one 1 MiB budget,
          // while single-source previews retain the full 1 MiB budget.
          yield* git(cwd, ["checkout", "--", ...sharedFiles]);
          for (const file of wtOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x41));
          }
          for (const file of brOnlyFiles) {
            yield* writeTextFile(cwd, file, "staged-divergence\n");
          }
          yield* git(cwd, ["add", ...brOnlyFiles]);
          for (const file of brOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x42));
          }
          opensByName.clear();
          bytesReadByName.clear();

          const splitPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const splitWt = splitPreview.sources.find((source) => source.kind === "working-tree")!;
          const splitBr = splitPreview.sources.find((source) => source.kind === "branch-range")!;
          const splitWtHashed = wtOnlyFiles.filter((file) =>
            splitWt.files?.find((entry) => entry.path === file)?.fingerprint?.includes(":wt-"),
          );
          const splitBrHashed = brOnlyFiles.filter((file) =>
            splitBr.files?.find((entry) => entry.path === file)?.fingerprint?.includes(":wt-"),
          );
          assert.equal(splitWtHashed.length + splitBrHashed.length, 8);
          const part2BytesRead = [...wtOnlyFiles, ...brOnlyFiles].reduce(
            (sum, file) => sum + (bytesReadByName.get(file) ?? 0),
            0,
          );
          assert.isAtMost(part2BytesRead, 1024 * 1024);

          const singleWtPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.equal(
            wtOnlyFiles.filter((file) =>
              singleWtPreview.sources[0]!.files?.find(
                (entry) => entry.path === file,
              )?.fingerprint?.includes(":wt-"),
            ).length,
            wtOnlyFiles.length,
          );

          const singleBrPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: "branch-range",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.equal(
            brOnlyFiles.filter((file) =>
              singleBrPreview.sources[0]!.files?.find(
                (entry) => entry.path === file,
              )?.fingerprint?.includes(":wt-"),
            ).length,
            brOnlyFiles.length,
          );
        }),
    );

    it.effect(
      "reserves growth bytes before reading so concurrent overflow probes cannot make budget negative",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const fillFiles = Array.from(
            { length: 6 },
            (_, index) => `fill-${String(index).padStart(2, "0")}.txt`,
          );
          const allTracked = [
            ...fillFiles,
            "grows-over-cap.txt",
            "grows-last-byte.txt",
            "shrinks.txt",
            "after-refund.txt",
          ];
          for (const file of allTracked) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...allTracked]);
          yield* git(cwd, ["commit", "-m", "Add concurrent reservation fixtures"]);

          const delegate = yield* FileSystem.FileSystem;
          const digest = yield* Digest.Digest;
          // 6*128 KiB + 128 KiB + (128 KiB - 102) + 100 + 0 leaves exactly 2 unreserved bytes.
          for (const file of fillFiles) {
            yield* delegate.writeFile(
              NodePath.join(cwd, file),
              new Uint8Array(128 * 1024).fill(0x51),
            );
          }
          yield* delegate.writeFile(
            NodePath.join(cwd, "grows-over-cap.txt"),
            new Uint8Array(128 * 1024).fill(0x52),
          );
          yield* delegate.writeFile(
            NodePath.join(cwd, "grows-last-byte.txt"),
            new Uint8Array(128 * 1024 - 102).fill(0x53),
          );
          yield* delegate.writeFile(
            NodePath.join(cwd, "shrinks.txt"),
            new Uint8Array(100).fill(0x54),
          );
          yield* delegate.writeFile(NodePath.join(cwd, "after-refund.txt"), new Uint8Array(0));

          const afterRefundBody = new Uint8Array(100).fill(0x55);
          const expectedAfterRefundHash = Hex.encode(
            yield* digest.digest(Digest.sha256, afterRefundBody),
          ).slice(0, 16);
          const mutated = new Set<string>();
          let fillsClosed = 0;
          const allFillsClosed = yield* Deferred.make<void>();
          const growthReadStarted = yield* Deferred.make<void>();
          const overflowProbeDone = yield* Deferred.make<void>();
          const growsLastByteClosed = yield* Deferred.make<void>();
          const shrinksClosed = yield* Deferred.make<void>();
          let growsLastByteOneByteReads = 0;
          let overflowProbeRead = false;

          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            stat: Effect.fnUntraced(function* (filePath) {
              const info = yield* delegate.stat(filePath);
              const name = NodePath.basename(filePath);
              if (!mutated.has(name)) {
                mutated.add(name);
                if (name === "grows-over-cap.txt") {
                  yield* delegate.writeFile(filePath, new Uint8Array(128 * 1024 + 10).fill(0x52));
                } else if (name === "grows-last-byte.txt") {
                  // Grows by 2 bytes: 1 byte for the initial probe and 1 byte for the growth read.
                  yield* delegate.writeFile(filePath, new Uint8Array(128 * 1024 - 100).fill(0x53));
                } else if (name === "shrinks.txt") {
                  yield* delegate.writeFile(filePath, new Uint8Array(0));
                } else if (name === "after-refund.txt") {
                  yield* delegate.writeFile(filePath, afterRefundBody);
                }
              }
              return info;
            }),
            open: Effect.fnUntraced(function* (filePath, options) {
              const name = NodePath.basename(filePath);
              if (name === "grows-over-cap.txt") {
                yield* Deferred.await(growthReadStarted);
              } else if (name === "grows-last-byte.txt") {
                yield* Deferred.await(allFillsClosed);
              } else if (name === "shrinks.txt") {
                yield* Deferred.await(growsLastByteClosed);
              } else if (name === "after-refund.txt") {
                yield* Deferred.await(shrinksClosed);
              }
              const handle = yield* delegate.open(filePath, options);
              if (fillFiles.includes(name)) {
                yield* Effect.addFinalizer(() =>
                  Effect.suspend(() => {
                    fillsClosed += 1;
                    return fillsClosed === fillFiles.length
                      ? Deferred.succeed(allFillsClosed, undefined).pipe(Effect.asVoid)
                      : Effect.void;
                  }),
                );
              } else if (name === "grows-over-cap.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(overflowProbeDone, undefined).pipe(Effect.asVoid),
                );
              } else if (name === "grows-last-byte.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(growsLastByteClosed, undefined).pipe(Effect.asVoid),
                );
              } else if (name === "shrinks.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(shrinksClosed, undefined).pipe(Effect.asVoid),
                );
              }
              return {
                ...handle,
                read: (buffer, readOptions) =>
                  Effect.gen(function* () {
                    if (name === "grows-over-cap.txt" && buffer.byteLength === 1) {
                      overflowProbeRead = true;
                    }
                    if (name === "grows-last-byte.txt" && buffer.byteLength === 1) {
                      growsLastByteOneByteReads += 1;
                      if (growsLastByteOneByteReads === 2) {
                        yield* Deferred.succeed(growthReadStarted, undefined);
                        yield* Deferred.await(overflowProbeDone);
                      }
                    }
                    return yield* handle.read(buffer, readOptions);
                  }),
              };
            }),
          });

          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );
          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.isTrue(Deferred.isDoneUnsafe(growthReadStarted));
          assert.isTrue(Deferred.isDoneUnsafe(overflowProbeDone));
          assert.isTrue(overflowProbeRead);
          assert.isUndefined(fpOf("grows-over-cap.txt"));
          assert.include(fpOf("grows-last-byte.txt") ?? "", ":wt-");
          assert.include(fpOf("shrinks.txt") ?? "", ":wt-");
          assert.include(fpOf("after-refund.txt") ?? "", `:wt-${expectedAfterRefundHash}-`);
        }),
    );

    it.effect(
      "omits fingerprints for worktree gitlinks while retaining OID fingerprints for commit-to-commit gitlinks",
      () =>
        withGitFileProtocol(
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            const submoduleRepo = yield* makeTmpDir("git-submodule-fp-");
            yield* initRepoWithCommit(submoduleRepo);
            yield* writeTextFile(submoduleRepo, "sub.txt", "v1\n");
            yield* git(submoduleRepo, ["add", "sub.txt"]);
            yield* git(submoduleRepo, ["commit", "-m", "Submodule v1"]);
            const oldSubSha = yield* git(submoduleRepo, ["rev-parse", "HEAD"]);

            const { initialBranch } = yield* initRepoWithCommit(cwd);
            const sub = "asset.png";
            yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, sub]);
            yield* git(cwd, ["commit", "-m", "Add submodule"]);

            yield* git(cwd, ["checkout", "-b", "feature/submodule-fp"]);
            const subPath = NodePath.join(cwd, sub);
            yield* git(subPath, ["config", "user.email", "test@test.com"]);
            yield* git(subPath, ["config", "user.name", "Test"]);
            yield* writeTextFile(subPath, "sub.txt", "v2\n");
            yield* git(subPath, ["add", "sub.txt"]);
            yield* git(subPath, ["commit", "-m", "Submodule v2"]);
            const newSubSha = yield* git(subPath, ["rev-parse", "HEAD"]);

            // Stage the bumped gitlink, then dirty the submodule so `git diff --raw HEAD` emits a
            // non-zero submodule OID even though the patch carries a `-dirty` suffix.
            yield* git(cwd, ["add", sub]);
            yield* writeTextFile(subPath, "sub.txt", "dirty\n");

            const driver = yield* GitVcsDriver.GitVcsDriver;
            const worktreePreview = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const wtSub = worktreePreview.sources[0]!.files?.find((file) => file.path === sub);
            assert.isDefined(wtSub);
            assert.isUndefined(wtSub!.fingerprint);

            yield* git(cwd, ["commit", "-m", "Bump submodule"]);
            const bumpCommitSha = yield* git(cwd, ["rev-parse", "HEAD"]);

            const branchPreview = yield* driver.getReviewDiffPreview({
              cwd,
              baseRef: initialBranch,
              sourceKind: "branch-range",
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const brSub = branchPreview.sources[0]!.files?.find((file) => file.path === sub);
            assert.isDefined(brSub);
            assert.isUndefined(brSub!.fingerprint);

            yield* git(cwd, ["config", "diff.ignoreSubmodules", "all"]);
            const commitPreview = yield* driver.getReviewDiffPreview({
              cwd,
              commitSha: bumpCommitSha,
              includeFileFingerprints: true,
            });
            const source = commitPreview.sources[0]!;
            const commitSub = source.files?.find((file) => file.path === sub);
            assert.include(commitSub, { additions: 1, deletions: 1 });
            assert.include(source.diff, `-Subproject commit ${oldSubSha}`);
            assert.include(source.diff, `+Subproject commit ${newSubSha}`);
            assert.isDefined(commitSub?.fingerprint);
            const [oldMode, newMode, oldOid, newOidAndConversion, status] =
              commitSub!.fingerprint!.split(":");
            const [newOid, conversionHash] = newOidAndConversion!.split("-");
            assert.equal(oldMode, "160000");
            assert.equal(newMode, "160000");
            assert.isTrue(oldOid!.length >= 7 && oldSubSha.startsWith(oldOid!));
            assert.isTrue(newOid!.length >= 7 && newSubSha.startsWith(newOid!));
            assert.match(conversionHash!, /^[0-9a-f]{16}$/);
            assert.equal(status, "M");
          }),
        ),
    );

    it.effect(
      "changes working-tree fingerprints when attributes, indexed .gitattributes, or conversion config changes and omits them for external clean filters or oversized conversion config",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fileSystem = yield* FileSystem.FileSystem;
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "doc.txt", "before\n");
          yield* writeTextFile(cwd, "nested/child.txt", "before\n");
          yield* git(cwd, ["add", "doc.txt", "nested/child.txt"]);
          yield* git(cwd, ["commit", "-m", "Add attribute test files"]);

          const identLine = "$Id: 0123456789abcdef0123456789abcdef01234567$\n";
          yield* writeTextFile(cwd, "doc.txt", identLine);
          yield* writeTextFile(cwd, "nested/child.txt", identLine);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readFp = (targetCwd: string, filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd: targetCwd,
                sourceKind: "working-tree",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );

          // Without attribute files, fingerprints stay stable and include the conversion digest.
          const beforeDoc = yield* readFp(cwd, "doc.txt");
          const beforeDocRepeat = yield* readFp(cwd, "doc.txt");
          const beforeChild = yield* readFp(cwd, "nested/child.txt");
          assert.isDefined(beforeDoc);
          assert.equal(beforeDocRepeat, beforeDoc);
          assert.match(beforeDoc!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);
          assert.isDefined(beforeChild);

          // Adding nested/.gitattributes changes nested/child.txt without busting root doc.txt.
          yield* writeTextFile(cwd, "nested/.gitattributes", "* ident\n");
          const docAfterNested = yield* readFp(cwd, "doc.txt");
          const childAfterNested = yield* readFp(cwd, "nested/child.txt");
          assert.equal(docAfterNested, beforeDoc);
          assert.isDefined(childAfterNested);
          assert.notEqual(childAfterNested, beforeChild);
          assert.match(childAfterNested!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          // Adding root .gitattributes without touching doc.txt's disk bytes changes its fingerprint.
          yield* writeTextFile(cwd, ".gitattributes", "* ident\n");
          const docWithIdent = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIdent);
          assert.notEqual(docWithIdent, beforeDoc);
          assert.match(docWithIdent!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          // Updating root .gitattributes again changes the fingerprint again.
          yield* writeTextFile(cwd, ".gitattributes", "* -ident\n");
          const docWithNoIdent = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithNoIdent);
          assert.notEqual(docWithNoIdent, docWithIdent);

          // Changing built-in conversion config (core.autocrlf) changes fingerprints without changing file bytes.
          yield* git(cwd, ["config", "core.autocrlf", "false"]);
          const docWithAutocrlfFalse = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithAutocrlfFalse);
          yield* git(cwd, ["config", "core.autocrlf", "input"]);
          const docWithAutocrlfInput = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithAutocrlfInput);
          assert.notEqual(docWithAutocrlfInput, docWithAutocrlfFalse);
          yield* git(cwd, ["config", "--unset", "core.autocrlf"]);

          // Dirty files using external clean filters (filter.<name>.clean / .process) omit
          // fingerprints so mutating the external filter script never produces a stale cache key,
          // while non-filtered files in the same repo keep their fingerprints.
          const filterScriptsDir = yield* makeTmpDir("git-filter-scripts-");
          const cleanScriptPath = NodePath.join(filterScriptsDir, "clean.mjs");
          const processScriptPath = NodePath.join(filterScriptsDir, "process.mjs");
          const nodeBin = process.execPath.replaceAll("\\", "/");
          const readDocPatch = (targetCwd: string) =>
            driver
              .getReviewDiffPreview({
                cwd: targetCwd,
                sourceKind: "working-tree",
                file: { sourceKind: "working-tree", path: "doc.txt", previousPath: null },
              })
              .pipe(Effect.map((preview) => preview.sources[0]!.diff));
          const writeProcessScript = (output: string) =>
            writeTextFile(
              filterScriptsDir,
              "process.mjs",
              [
                'const pkt = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]); };',
                'const flush = Buffer.from("0000");',
                'let buf = Buffer.alloc(0); let state = "handshake";',
                'process.stdin.on("data", (chunk) => {',
                "  buf = Buffer.concat([buf, chunk]);",
                "  while (buf.length >= 4) {",
                '    const len = Number.parseInt(buf.subarray(0, 4).toString("ascii"), 16);',
                "    if (len === 0) {",
                "      buf = buf.subarray(4);",
                '      if (state === "handshake") { process.stdout.write(Buffer.concat([pkt("git-filter-server\\n"), pkt("version=2\\n"), flush])); state = "caps"; }',
                '      else if (state === "caps") { process.stdout.write(Buffer.concat([pkt("capability=clean\\n"), flush])); state = "cmd"; }',
                '      else if (state === "cmd") { state = "content"; }',
                `      else { process.stdout.write(Buffer.concat([pkt("status=success\\n"), flush, pkt(${JSON.stringify(output)}), flush, flush])); state = "cmd"; }`,
                "      continue;",
                "    }",
                "    if (buf.length < len) break;",
                "    buf = buf.subarray(len);",
                "  }",
                "});",
                "",
              ].join("\n"),
            );
          yield* writeTextFile(
            filterScriptsDir,
            "clean.mjs",
            'process.stdout.write("filtered-v1\\n");\n',
          );
          yield* writeProcessScript("proc-v1\n");

          yield* writeTextFile(cwd, ".gitattributes", "doc.txt filter=custom\n");
          const docWithUnconfiguredFilter = yield* readFp(cwd, "doc.txt");
          const childBeforeFilterConfig = yield* readFp(cwd, "nested/child.txt");
          assert.isDefined(docWithUnconfiguredFilter);
          assert.isDefined(childBeforeFilterConfig);

          yield* git(cwd, [
            "config",
            "filter.custom.clean",
            `"${nodeBin}" "${cleanScriptPath.replaceAll("\\", "/")}"`,
          ]);
          const docWithCleanV1 = yield* readFp(cwd, "doc.txt");
          const childWithCleanConfig = yield* readFp(cwd, "nested/child.txt");
          assert.isUndefined(docWithCleanV1);
          assert.isDefined(childWithCleanConfig);
          assert.notEqual(childWithCleanConfig, childBeforeFilterConfig);
          assert.include(yield* readDocPatch(cwd), "+filtered-v1");

          // Mutating the external filter script changes git diff output while bytes/attrs/config stay identical.
          yield* writeTextFile(
            filterScriptsDir,
            "clean.mjs",
            'process.stdout.write("filtered-v2\\n");\n',
          );
          const docWithCleanV2 = yield* readFp(cwd, "doc.txt");
          assert.isUndefined(docWithCleanV2);
          assert.isDefined(yield* readFp(cwd, "nested/child.txt"));
          assert.include(yield* readDocPatch(cwd), "+filtered-v2");

          // Disabling filter.<name>.clean with an empty value still omits fingerprints when .process is active.
          yield* git(cwd, ["config", "--add", "filter.custom.clean", ""]);
          yield* git(cwd, [
            "config",
            "filter.custom.process",
            `"${nodeBin}" "${processScriptPath.replaceAll("\\", "/")}"`,
          ]);
          assert.isUndefined(yield* readFp(cwd, "doc.txt"));
          assert.isDefined(yield* readFp(cwd, "nested/child.txt"));
          assert.include(yield* readDocPatch(cwd), "+proc-v1");
          yield* writeProcessScript("proc-v2\n");
          assert.isUndefined(yield* readFp(cwd, "doc.txt"));
          assert.include(yield* readDocPatch(cwd), "+proc-v2");

          // Disabling .process too (leaving only smudge) restores fingerprinting for doc.txt.
          yield* git(cwd, ["config", "--add", "filter.custom.process", ""]);
          yield* git(cwd, ["config", "filter.custom.smudge", "cat"]);
          assert.isDefined(yield* readFp(cwd, "doc.txt"));
          yield* git(cwd, ["config", "--unset-all", "filter.custom.clean"]);
          yield* git(cwd, ["config", "--unset-all", "filter.custom.process"]);
          yield* git(cwd, ["config", "--unset-all", "filter.custom.smudge"]);

          // Deleting a staged .gitattributes from the worktree still reflects the indexed rules and updates when the index changes.
          yield* writeTextFile(cwd, ".gitattributes", "doc.txt binary\n");
          yield* git(cwd, ["add", ".gitattributes"]);
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          const docWithIndexedBinary = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIndexedBinary);

          yield* writeTextFile(cwd, ".gitattributes", "doc.txt -binary\n");
          yield* git(cwd, ["add", ".gitattributes"]);
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          const docWithIndexedText = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIndexedText);
          assert.notEqual(docWithIndexedText, docWithIndexedBinary);

          yield* git(cwd, ["rm", "--cached", ".gitattributes"]);
          const docAfterIndexAttrsRemoved = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docAfterIndexAttrsRemoved);
          assert.notEqual(docAfterIndexAttrsRemoved, docWithIndexedText);
          assert.notEqual(docAfterIndexAttrsRemoved, docWithIndexedBinary);

          // Editing an external core.attributesFile changes fingerprints without editing .git/config.
          const externalAttrsDir = yield* makeTmpDir("git-external-attrs-");
          const externalAttrsPath = NodePath.join(externalAttrsDir, "attributes");
          yield* writeTextFile(externalAttrsDir, "attributes", "doc.txt ident\n");
          yield* git(cwd, ["config", "core.attributesFile", externalAttrsPath]);
          const docWithExternalV1 = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithExternalV1);
          yield* writeTextFile(externalAttrsDir, "attributes", "doc.txt binary\n");
          const docWithExternalV2 = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithExternalV2);
          assert.notEqual(docWithExternalV2, docWithExternalV1);
          yield* git(cwd, ["config", "--unset", "core.attributesFile"]);

          // Linked worktrees resolve info/attributes through commondir and worktree-local config.
          const worktreeParent = yield* makeTmpDir();
          const linkedCwd = NodePath.join(worktreeParent, "linked");
          yield* git(cwd, ["worktree", "add", "-b", "attrs-wt", linkedCwd]);
          yield* writeTextFile(linkedCwd, "doc.txt", identLine);
          const linkedBeforeInfo = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedBeforeInfo);
          assert.match(linkedBeforeInfo!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          yield* writeTextFile(cwd, ".git/info/attributes", "* ident\n");
          const linkedAfterInfo = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedAfterInfo);
          assert.notEqual(linkedAfterInfo, linkedBeforeInfo);
          assert.match(linkedAfterInfo!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          yield* git(cwd, ["config", "extensions.worktreeConfig", "true"]);
          yield* git(linkedCwd, ["config", "--worktree", "filter.wt.clean", "cat"]);
          const linkedAfterWorktreeConfig = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedAfterWorktreeConfig);
          assert.notEqual(linkedAfterWorktreeConfig, linkedAfterInfo);

          // Conversion config exceeding the per-file byte budget omits wt- fingerprints cleanly.
          const configPath = NodePath.join(cwd, ".git", "config");
          const existingConfig = yield* fileSystem.readFileString(configPath);
          const padSection = [
            '[diff "oversized"]',
            ...Array.from(
              { length: 20 },
              (_, index) => `\tkey${String(index).padStart(2, "0")} = ${"x".repeat(8 * 1024)}`,
            ),
          ].join("\n");
          yield* fileSystem.writeFileString(configPath, `${existingConfig}\n${padSection}\n`);
          const docWithOversizedConfig = yield* readFp(cwd, "doc.txt");
          assert.isUndefined(docWithOversizedConfig);
        }),
    );

    it.effect(
      "changes OID-backed and symlink fingerprints when .gitattributes or info/attributes changes without changing OIDs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fileSystem = yield* FileSystem.FileSystem;
          yield* writeTextFile(cwd, "committed.txt", "v1\n");
          yield* writeTextFile(cwd, "staged.txt", "before\n");
          yield* writeTextFile(cwd, "deleted.txt", "remove me\n");
          yield* writeTextFile(cwd, "old-dir/moved.txt", "line1\nline2\nline3\n");
          if (symlinksSupported) {
            yield* writeTextFile(cwd, "typechange.txt", "regular\n");
          }
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Add OID attribute test fixtures"]);

          yield* git(cwd, ["checkout", "-b", "feature/oid-attrs"]);
          yield* writeTextFile(cwd, "committed.txt", "v2\n");
          yield* git(cwd, ["add", "committed.txt"]);
          yield* git(cwd, ["commit", "-m", "Update committed.txt"]);
          const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);

          // Stage-only worktree changes keep working tree equal to index so git emits nonzero OIDs.
          yield* writeTextFile(cwd, "staged.txt", "after\n");
          yield* git(cwd, ["add", "staged.txt"]);
          yield* git(cwd, ["rm", "deleted.txt"]);
          yield* writeTextFile(cwd, "new-dir/moved.txt", "line1\nline2\nline3\nline4\n");
          yield* git(cwd, ["rm", "old-dir/moved.txt"]);
          yield* git(cwd, ["add", "new-dir/moved.txt"]);
          if (symlinksSupported) {
            yield* fileSystem.remove(NodePath.join(cwd, "typechange.txt"));
            yield* fileSystem.symlink("target-a", NodePath.join(cwd, "typechange.txt"));
          }

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readWorktreeFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                sourceKind: "working-tree",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );
          const readCommitFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                commitSha,
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );
          const readBranchFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                baseRef: initialBranch,
                sourceKind: "branch-range",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );

          // Without attribute files, OID-backed and symlink fingerprints include the conversion hash.
          const stagedBefore = yield* readWorktreeFp("staged.txt");
          const stagedBeforeRepeat = yield* readWorktreeFp("staged.txt");
          const deletedBefore = yield* readWorktreeFp("deleted.txt");
          const movedBefore = yield* readWorktreeFp("new-dir/moved.txt");
          const commitBefore = yield* readCommitFp("committed.txt");
          const commitBeforeRepeat = yield* readCommitFp("committed.txt");
          const branchBefore = yield* readBranchFp("committed.txt");
          const linkBefore = symlinksSupported
            ? yield* readWorktreeFp("typechange.txt")
            : undefined;

          assert.isDefined(stagedBefore);
          assert.equal(stagedBeforeRepeat, stagedBefore);
          assert.match(
            stagedBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.isDefined(deletedBefore);
          assert.match(deletedBefore!, /^100644:000000:[0-9a-f]{7,16}:0{7,16}-[0-9a-f]{16}:D$/);
          assert.isDefined(movedBefore);
          assert.match(
            movedBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:R\d+$/,
          );
          assert.isDefined(commitBefore);
          assert.equal(commitBeforeRepeat, commitBefore);
          assert.match(
            commitBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.isDefined(branchBefore);
          assert.match(
            branchBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          if (symlinksSupported) {
            assert.isDefined(linkBefore);
            assert.match(
              linkBefore!,
              /^100644:120000:[0-9a-f]{7,16}:link-[0-9a-f]{16}-[0-9a-f]{16}:T$/,
            );
          }

          // Attributes under a rename's previousPath directory bust the renamed file only.
          yield* writeTextFile(cwd, "old-dir/.gitattributes", "*.txt binary\n");
          const movedAfterOldDir = yield* readWorktreeFp("new-dir/moved.txt");
          assert.isDefined(movedAfterOldDir);
          assert.notEqual(movedAfterOldDir, movedBefore);
          assert.match(
            movedAfterOldDir!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:R\d+$/,
          );
          assert.equal(yield* readWorktreeFp("staged.txt"), stagedBefore);
          assert.equal(yield* readCommitFp("committed.txt"), commitBefore);
          assert.equal(yield* readBranchFp("committed.txt"), branchBefore);

          // Adding root .gitattributes changes staged, deleted, commit, branch-range, and symlink fingerprints.
          yield* writeTextFile(cwd, ".gitattributes", "*.txt binary\n");
          const stagedWithBinary = yield* readWorktreeFp("staged.txt");
          const deletedWithBinary = yield* readWorktreeFp("deleted.txt");
          const commitWithBinary = yield* readCommitFp("committed.txt");
          const branchWithBinary = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithBinary);
          assert.notEqual(stagedWithBinary, stagedBefore);
          assert.match(
            stagedWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            stagedWithBinary!.split(":")[3]!.split("-")[0],
            stagedBefore!.split(":")[3]!.split("-")[0],
          );
          assert.isDefined(deletedWithBinary);
          assert.notEqual(deletedWithBinary, deletedBefore);
          assert.match(deletedWithBinary!, /^100644:000000:[0-9a-f]{7,16}:0{7,16}-[0-9a-f]{16}:D$/);
          assert.isDefined(commitWithBinary);
          assert.notEqual(commitWithBinary, commitBefore);
          assert.match(
            commitWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            commitWithBinary!.split(":")[3]!.split("-")[0],
            commitBefore!.split(":")[3]!.split("-")[0],
          );
          assert.isDefined(branchWithBinary);
          assert.notEqual(branchWithBinary, branchBefore);
          assert.match(
            branchWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            branchWithBinary!.split(":")[3]!.split("-")[0],
            branchBefore!.split(":")[3]!.split("-")[0],
          );
          if (symlinksSupported) {
            const linkWithBinary = yield* readWorktreeFp("typechange.txt");
            assert.isDefined(linkWithBinary);
            assert.notEqual(linkWithBinary, linkBefore);
            assert.match(
              linkWithBinary!,
              /^100644:120000:[0-9a-f]{7,16}:link-[0-9a-f]{16}-[0-9a-f]{16}:T$/,
            );
          }

          // Updating .gitattributes and info/attributes moves the fingerprints again.
          yield* writeTextFile(cwd, ".gitattributes", "* diff=custom\n");
          const stagedWithDiff = yield* readWorktreeFp("staged.txt");
          const commitWithDiff = yield* readCommitFp("committed.txt");
          const branchWithDiff = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithDiff);
          assert.notEqual(stagedWithDiff, stagedWithBinary);
          assert.isDefined(commitWithDiff);
          assert.notEqual(commitWithDiff, commitWithBinary);
          assert.isDefined(branchWithDiff);
          assert.notEqual(branchWithDiff, branchWithBinary);

          yield* writeTextFile(cwd, ".git/info/attributes", "*.txt -binary\n");
          const stagedWithInfo = yield* readWorktreeFp("staged.txt");
          const commitWithInfo = yield* readCommitFp("committed.txt");
          const branchWithInfo = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithInfo);
          assert.notEqual(stagedWithInfo, stagedWithDiff);
          assert.isDefined(commitWithInfo);
          assert.notEqual(commitWithInfo, commitWithDiff);
          assert.isDefined(branchWithInfo);
          assert.notEqual(branchWithInfo, branchWithDiff);

          // Oversized conversion config omits OID-backed and symlink fingerprints cleanly.
          const configPath = NodePath.join(cwd, ".git", "config");
          const existingConfig = yield* fileSystem.readFileString(configPath);
          const padSection = [
            '[diff "oversized"]',
            ...Array.from(
              { length: 20 },
              (_, index) => `\tkey${String(index).padStart(2, "0")} = ${"x".repeat(8 * 1024)}`,
            ),
          ].join("\n");
          yield* fileSystem.writeFileString(configPath, `${existingConfig}\n${padSection}\n`);
          assert.isUndefined(yield* readWorktreeFp("staged.txt"));
          assert.isUndefined(yield* readWorktreeFp("deleted.txt"));
          assert.isUndefined(yield* readCommitFp("committed.txt"));
          assert.isUndefined(yield* readBranchFp("committed.txt"));
          if (symlinksSupported) {
            assert.isUndefined(yield* readWorktreeFp("typechange.txt"));
          }
        }),
    );

    it.effect("keeps the patch format clients parse when the repository changes it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "diff.noprefix", "true"]);
        yield* git(cwd, ["config", "diff.mnemonicPrefix", "true"]);
        yield* git(cwd, ["config", "diff.suppressBlankEmpty", "true"]);
        yield* git(cwd, ["checkout", "-b", "feature/noprefix"]);
        yield* writeTextFile(cwd, "README.md", "# test\n\ncommitted change\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "committed change"]);
        yield* writeTextFile(cwd, "README.md", "# test\n\ndirty change\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");

        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          ignoreWhitespace: false,
        });

        const workingTree = preview.sources.find((source) => source.kind === "working-tree")?.diff;
        const branchRange = preview.sources.find((source) => source.kind === "branch-range")?.diff;
        assert.include(workingTree, "diff --git a/README.md b/README.md");
        assert.include(workingTree, " # test\n \n-committed change\n+dirty change\n");
        assert.include(workingTree, "+++ b/untracked.txt");
        assert.include(branchRange, "diff --git a/README.md b/README.md");
      }),
    );

    it.effect("keeps the review working beside a nested repository with no commits", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["init", "scaffold"]);
        const committed = `${cwd}/committed`;
        yield* (yield* FileSystem.FileSystem).makeDirectory(committed);
        yield* initRepoWithCommit(committed);
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked contents\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";

        assert.include(diff, "+# tracked change");
        assert.include(diff, "+untracked contents");
        assert.notInclude(diff, "scaffold");
        assert.include(diff, "diff --git a/committed b/committed");

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 3,
          deletions: 1,
        });
      }),
    );

    // A driver whose Git runs `afterListing` as soon as `ls-files --others` has listed the
    // untracked files, like a build changing its own output while the review reads it.
    const makeDriverChangingAfterListing = (
      afterListing: Effect.Effect<void, PlatformError.PlatformError>,
    ) =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (!args.includes("ls-files") || !args.includes("--others")) return handle;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.tap(() => afterListing),
                Effect.orDie,
              ),
            });
          }),
        );
        return yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
      });

    it.effect("keeps the review working when an untracked file vanishes after it is listed", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "screenshot.png", "short-lived\n");
        const driver = yield* makeDriverChangingAfterListing(
          fileSystem.remove(NodePath.join(cwd, "screenshot.png"), { force: true }),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree");

        assert.include(source?.diff ?? "", "+# tracked change");
        assert.isFalse(source?.truncated);
      }),
    );

    it.effect("marks the review incomplete when a listed untracked file becomes ignored", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "build.log", "output\n");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* makeDriverChangingAfterListing(
          fileSystem.writeFileString(NodePath.join(cwd, ".gitignore"), "build.log\n"),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree");

        assert.include(source?.diff ?? "", "+# tracked change");
        assert.isTrue(source?.truncated);
      }),
    );

    it.effect("counts no lines in a PDF whose first 8 KB has no NUL byte", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const header = "%PDF-1.4\n" + "1 0 obj << /Type /Catalog >> endobj\n".repeat(250);
        const body = new Uint8Array(4000).map((_, index) => (index % 40 === 39 ? 10 : index % 7));
        yield* (yield* FileSystem.FileSystem).writeFile(
          NodePath.join(cwd, "Watch Later.pdf"),
          new Uint8Array([...new TextEncoder().encode(header), ...body]),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(
          source.files?.map((file) => [file.path, file.additions, file.deletions]),
          [["Watch Later.pdf", 0, 0]],
        );
        assert.include(source.diff, "Binary files /dev/null and b/Watch Later.pdf differ");
        assert.notInclude(source.diff, "%PDF-1.4");

        yield* git(cwd, ["add", "Watch Later.pdf"]);
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(
          [status.workingTree.insertions, status.workingTree.deletions, status.branchChanges],
          [0, 0, { baseRef: null, insertions: 0, deletions: 0 }],
        );
        const context = yield* driver.prepareCommitContext(cwd);
        assert.notInclude(context?.stagedPatch, "%PDF-1.4");
        assert.include(context?.stagedPatch, "Binary files /dev/null and b/Watch Later.pdf differ");
        yield* git(cwd, ["commit", "-m", "add pdf"]);
        const range = yield* driver.readRangeContext(cwd, "HEAD~1");
        assert.notInclude(range.diffPatch, "%PDF-1.4");
        assert.include(range.diffPatch, "Binary files /dev/null and b/Watch Later.pdf differ");
      }),
    );

    it.effect("reviews untracked files outside the sparse-checkout cone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "excluded/tracked.ts", "tracked\n");
        yield* git(cwd, ["add", "excluded/tracked.ts"]);
        yield* git(cwd, ["commit", "-m", "add excluded directory"]);
        yield* git(cwd, ["sparse-checkout", "set", "--cone", "included"]);
        yield* writeTextFile(cwd, "excluded/new.ts", "outside the cone\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });

        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "excluded/new.ts",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.include(source.diff, "+outside the cone");
      }),
    );

    it.effect("detects an unstaged rename with edits without mutating a split index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "before.ts", "one\ntwo\nthree\nfour\nfive\n");
        yield* git(cwd, ["add", "before.ts"]);
        yield* git(cwd, ["commit", "-m", "add source file"]);
        yield* git(cwd, ["config", "core.splitIndex", "true"]);
        yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
        yield* git(cwd, ["update-index", "--split-index"]);
        const indexPath = yield* git(cwd, ["rev-parse", "--git-path", "index"]);
        const indexHashBefore = yield* git(cwd, ["hash-object", indexPath]);
        const gitDirValue = yield* git(cwd, ["rev-parse", "--git-dir"]);
        const gitDir = pathService.isAbsolute(gitDirValue)
          ? gitDirValue
          : pathService.resolve(cwd, gitDirValue);
        const sharedIndexesBefore = (yield* fileSystem.readDirectory(gitDir))
          .filter((entry) => entry.startsWith("sharedindex."))
          .sort();
        yield* fileSystem.rename(
          pathService.join(cwd, "before.ts"),
          pathService.join(cwd, "after.ts"),
        );
        yield* writeTextFile(cwd, "after.ts", "one\ntwo\nTHREE\nfour\nfive\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";
        const indexHashAfter = yield* git(cwd, ["hash-object", indexPath]);
        const sharedIndexesAfter = (yield* fileSystem.readDirectory(gitDir))
          .filter((entry) => entry.startsWith("sharedindex."))
          .sort();

        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "after.ts",
            previousPath: "before.ts",
            changeType: "rename-changed",
            additions: 1,
            deletions: 1,
          },
        ]);
        const scoped = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "after.ts", previousPath: "before.ts", sourceKind: "working-tree" },
        });
        const scopedSource = scoped.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(scopedSource.files, source.files);
        assert.equal(scopedSource.diff, diff);
        assert.include(diff, "rename from before.ts");
        assert.include(diff, "rename to after.ts");
        assert.include(diff, "-three");
        assert.include(diff, "+THREE");
        assert.strictEqual(diff.match(/^diff --git /gm)?.length, 1);
        assert.strictEqual(indexHashAfter, indexHashBefore);
        assert.deepStrictEqual(sharedIndexesAfter, sharedIndexesBefore);
      }),
    );

    it.effect.each(["fails", "exceeds the output limit"] as const)(
      "keeps tracked changes visible when untracked discovery %s",
      (scenario) =>
        Effect.gen(function* () {
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const failingLsFilesSpawner = ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command)) {
              return Effect.die("expected a standard Git command");
            }
            if (command.args[0] !== "ls-files" || command.args[1] !== "--others") {
              return delegate.spawn(command);
            }
            return Effect.succeed(
              scenario === "fails"
                ? makeNonRepositoryHandle()
                : makeSuccessfulHandle("a".repeat(16 * 1024 * 1024 + 1)),
            );
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingLsFilesSpawner),
            Effect.provide(layerServerConfig),
          );
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd).pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
          );
          yield* writeTextFile(cwd, "README.md", "# tracked change\n");

          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            ignoreWhitespace: false,
            metadataOnly: true,
          });
          const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";

          const source = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.isUndefined(source.patchesDeferred);
          assert.isUndefined(source.files);
          assert.isTrue(source.truncated);
          assert.include(diff, "-# test");
          assert.include(diff, "+# tracked change");
        }),
    );

    it.effect.each([
      { stagedCopy: false, expected: ["deleted file mode", "-remove me"] },
      { stagedCopy: true, expected: ["rename from removed.txt", "rename to copy.txt"] },
    ])(
      "preserves a staged deletion when the removed path still exists (staged copy: $stagedCopy)",
      ({ stagedCopy, expected }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "removed.txt", "remove me\n");
          yield* git(cwd, ["add", "removed.txt"]);
          yield* git(cwd, ["commit", "-m", "add removable file"]);
          yield* git(cwd, ["rm", "--cached", "removed.txt"]);
          if (stagedCopy) {
            yield* writeTextFile(cwd, "copy.txt", "remove me\n");
            yield* git(cwd, ["add", "copy.txt"]);
          }

          const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
          const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
          const [file] = source.files ?? [];
          const single = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            file: { path: file!.path, previousPath: file!.previousPath, sourceKind: source.kind },
          });

          for (const diff of [source.diff, single.sources[0]!.diff]) {
            for (const text of expected) assert.include(diff, text);
            assert.notInclude(diff, "new file mode");
          }
        }),
    );

    it.effect.each([false, true])(
      "keeps the preceding second cached in review previews (split: %s)",
      (splitIndex) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, ".gitattributes", "stable.txt filter=probe\n");
          yield* writeTextFile(cwd, "stable.txt", "unchanged\n");
          yield* writeTextFile(
            cwd,
            ".git/filter.cjs",
            'require("node:fs").appendFileSync(".git/filter-runs", "read\\n"); process.stdin.pipe(process.stdout);',
          );
          yield* git(cwd, ["config", "filter.probe.clean", "node .git/filter.cjs"]);
          yield* fs.utimes(path.join(cwd, "stable.txt"), 1_699_999_999.5, 1_699_999_999.5);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "cache stable file"]);
          if (splitIndex) yield* git(cwd, ["update-index", "--split-index"]);
          const indexPath = path.join(cwd, ".git", "index");
          yield* fs.utimes(indexPath, 1_700_000_000, 1_700_000_000);
          const originalIndex = yield* fs.readFile(indexPath);
          const originalMtime = (yield* fs.stat(indexPath)).mtime;
          yield* writeTextFile(cwd, ".git/filter-runs", "");
          yield* writeTextFile(cwd, "untracked.txt", "new\n");
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          assert.deepStrictEqual(
            preview.sources.find((source) => source.kind === "working-tree")!.files,
            [
              {
                path: "untracked.txt",
                previousPath: null,
                changeType: "new",
                additions: 1,
                deletions: 0,
              },
            ],
          );
          assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/filter-runs")), "");
          assert.deepStrictEqual(yield* fs.readFile(indexPath), originalIndex);
          assert.deepStrictEqual((yield* fs.stat(indexPath)).mtime, originalMtime);
        }),
    );

    it.effect.each([
      [1_700_000_000, false],
      [1_700_000_000.9999, false],
      [1_700_000_000, true],
      [1_700_000_000.9999, true],
    ] as const)(
      "preserves same-size edits with a racy review index (%s, split: %s)",
      ([timestamp, splitIndex]) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const filePath = path.join(cwd, "tracked.txt");
          const indexPath = path.join(cwd, ".git", "index");
          yield* git(cwd, ["config", "core.trustctime", "false"]);
          yield* writeTextFile(cwd, "tracked.txt", "before\n");
          yield* fileSystem.utimes(filePath, timestamp, timestamp);
          yield* git(cwd, ["add", "tracked.txt"]);
          yield* git(cwd, ["commit", "-m", "record racy file"]);
          if (splitIndex) yield* git(cwd, ["update-index", "--split-index"]);
          yield* fileSystem.utimes(indexPath, timestamp, timestamp);
          const originalIndex = yield* fileSystem.readFile(indexPath);
          const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
          yield* writeTextFile(cwd, "tracked.txt", "after!\n");
          yield* fileSystem.utimes(filePath, timestamp, timestamp);
          yield* writeTextFile(cwd, "untracked.txt", "new\n");

          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.deepStrictEqual(dirty.files, [
            {
              path: "tracked.txt",
              previousPath: null,
              changeType: "change",
              additions: 1,
              deletions: 1,
            },
            {
              path: "untracked.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
          assert.include(dirty.diff, "-before");
          assert.include(dirty.diff, "+after!");
          // A clean refresh at an older mtime must not hide an edit restoring that mtime.
          yield* writeTextFile(cwd, "tracked.txt", "before\n");
          yield* fileSystem.utimes(filePath, timestamp - 1, timestamp - 1);
          yield* driver.getReviewDiffPreview({ cwd });
          yield* writeTextFile(cwd, "tracked.txt", "edited\n");
          yield* fileSystem.utimes(filePath, timestamp - 1, timestamp - 1);
          const edited = yield* driver.getReviewDiffPreview({ cwd });
          assert.include(
            edited.sources.find((source) => source.kind === "working-tree")!.diff,
            "+edited",
          );
          assert.deepStrictEqual(yield* fileSystem.readFile(indexPath), originalIndex);
          assert.deepStrictEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
        }),
    );

    it.effect("keeps complete stats for files beyond the combined patch limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const largeContents = "a long line of changed content for the diff preview\n".repeat(4000);
        yield* git(cwd, ["checkout", "-b", "feature/large"]);
        yield* writeTextFile(cwd, "a-large.txt", largeContents);
        yield* writeTextFile(cwd, "z-last.txt", "last file\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "large change"]);
        yield* writeTextFile(cwd, "a-large.txt", largeContents.replaceAll("changed", "updated"));
        yield* writeTextFile(cwd, "z-last.txt", "last file updated\n");
        yield* writeTextFile(cwd, "untracked.txt", largeContents);

        const preview = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const branch = preview.sources.find((source) => source.kind === "branch-range")!;
        const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.isTrue(branch.truncated);
        assert.isTrue(dirty.truncated);
        assert.notInclude(branch.diff, "z-last.txt");
        for (const source of [branch, dirty]) {
          const selected = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: source.kind === "working-tree" ? "working-tree" : "branch-range",
          });
          assert.deepStrictEqual(selected.sources, [source]);
          const metadata = (yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: source.kind === "working-tree" ? "working-tree" : "branch-range",
            metadataOnly: true,
          })).sources[0]!;
          assert.deepStrictEqual(metadata.files, source.files);
          assert.isTrue(metadata.patchesDeferred);
          assert.isFalse(metadata.truncated);
          assert.isEmpty(metadata.diff);
          for (const file of source.files ?? []) {
            const individual = yield* driver.getReviewDiffPreview({
              cwd,
              baseRef: initialBranch,
              file: { path: file.path, previousPath: file.previousPath, sourceKind: source.kind },
            });
            const patch = individual.sources.find((candidate) => candidate.kind === source.kind)!;
            assert.isFalse(patch.truncated);
            assert.deepStrictEqual(patch.files, [file]);
            assert.include(patch.diff, `b/${file.path}`);
            assert.isEmpty(
              individual.sources.find((candidate) => candidate.kind !== source.kind)!.diff,
            );
          }
        }

        assert.deepStrictEqual(branch.files, [
          {
            path: "a-large.txt",
            previousPath: null,
            changeType: "new",
            additions: 4000,
            deletions: 0,
          },
          {
            path: "untracked.txt",
            previousPath: null,
            changeType: "new",
            additions: 4000,
            deletions: 0,
          },
          { path: "z-last.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);
        assert.deepStrictEqual(dirty.files, [
          {
            path: "a-large.txt",
            previousPath: null,
            changeType: "change",
            additions: 4000,
            deletions: 4000,
          },
          {
            path: "untracked.txt",
            previousPath: null,
            changeType: "new",
            additions: 4000,
            deletions: 0,
          },
          {
            path: "z-last.txt",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
        ]);
      }),
    );

    it.effect("preserves renames, unusual paths, modes, and binary statistics", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "mode-only.sh", "echo unchanged\n");
        yield* writeTextFile(cwd, "removed.txt", "removed\n");
        yield* git(cwd, ["add", "mode-only.sh", "removed.txt"]);
        yield* git(cwd, ["commit", "-m", "add executable candidate"]);
        yield* git(cwd, ["checkout", "-b", "feature/paths"]);
        yield* git(cwd, ["mv", "README.md", "renamed.md"]);
        yield* git(cwd, ["rm", "removed.txt"]);
        yield* writeTextFile(cwd, "[literal].txt", "literal\n");
        yield* writeTextFile(cwd, " leading.txt", "whitespace path\n");
        yield* writeTextFile(cwd, "l.txt", "other\n");
        yield* writeTextFile(cwd, "binary.dat", "binary\0data");
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* writeTextFile(cwd, "tab\tand\nnewline.txt", "unusual path\n");
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["update-index", "--chmod=+x", "mode-only.sh"]);
        yield* git(cwd, ["commit", "-m", "rename and add files"]);
        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
        });
        const branch = preview.sources.find((source) => source.kind === "branch-range")!;
        const decodeReviewDiffPreviewInput = Schema.decodeEffect(ReviewDiffPreviewInput);

        for (const path of ["renamed.md", "[literal].txt", " leading.txt", "mode-only.sh"]) {
          const stat = branch.files!.find((file) => file.path === path)!;
          const request = yield* decodeReviewDiffPreviewInput({
            cwd,
            baseRef: initialBranch,
            mergeBase: branch.mergeBase!,
            file: { path, previousPath: stat.previousPath, sourceKind: "branch-range" },
          });
          const result = yield* driver.getReviewDiffPreview(request);
          const scoped = result.sources.find((source) => source.kind === "branch-range")!;
          assert.deepStrictEqual(scoped.files, [stat]);
          assert.notInclude(scoped.diff, "b/l.txt");
          if (path === "renamed.md") assert.include(scoped.diff, "rename from README.md");
          if (path === "mode-only.sh") {
            assert.include(scoped.diff, "old mode 100644");
            assert.include(scoped.diff, "new mode 100755");
          }
        }
        assert.include(branch.diff, "rename from README.md");
        assert.include(branch.diff, "rename to renamed.md");
        assert.deepInclude(branch.files ?? [], {
          path: "renamed.md",
          previousPath: "README.md",
          changeType: "rename-pure",
          additions: 0,
          deletions: 0,
        });
        assert.deepInclude(branch.files ?? [], {
          path: "removed.txt",
          previousPath: null,
          changeType: "deleted",
          additions: 0,
          deletions: 1,
        });
        assert.deepInclude(branch.files ?? [], {
          path: "mode-only.sh",
          previousPath: null,
          changeType: "change",
          additions: 0,
          deletions: 0,
        });
        assert.deepInclude(branch.files ?? [], {
          path: "binary.dat",
          previousPath: null,
          changeType: "new",
          additions: 0,
          deletions: 0,
        });
        if ((yield* HostProcess.Platform) !== "win32") {
          assert.deepInclude(branch.files ?? [], {
            path: "tab\tand\nnewline.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          });
        }
      }),
    );

    it.effect("reports staged and untracked changes before the first commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        yield* writeTextFile(cwd, "staged.txt", "staged\n");
        yield* git(cwd, ["add", "staged.txt"]);
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.deepStrictEqual(dirty.files, [
          { path: "staged.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
          {
            path: "untracked.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.include(dirty.diff, "b/staged.txt");
        assert.include(dirty.diff, "b/untracked.txt");
        const single = yield* driver.getReviewDiffPreview({
          cwd,
          sourceKind: "working-tree",
          file: { path: "untracked.txt", previousPath: null, sourceKind: "working-tree" },
        });
        assert.deepStrictEqual(single.sources[0]!.files, dirty.files!.slice(1));
        assert.include(single.sources[0]!.diff, "b/untracked.txt");
      }),
    );

    it.effect("loads full file contents for working-tree diff expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "nested/.keep", "");
        yield* writeTextFile(cwd, "README.md", "# changed\nunchanged context\n");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(pathService.join(cwd, "nested")),
        );

        assert.strictEqual(contents.oldContents, "# test\n");
        assert.strictEqual(contents.newContents, "# changed\nunchanged context\n");
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "loads working-tree contents in a repository whose folder name ends in a space",
      () =>
        Effect.gen(function* () {
          const pathService = yield* Path.Path;
          const cwd = pathService.join(yield* makeTmpDir(), "repo ");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "app/.keep", "");
          yield* writeTextFile(cwd, "README.md", "# changed\n");

          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(pathService.join(cwd, "app")),
          );

          assert.strictEqual(contents.newContents, "# changed\n");
        }),
    );

    it.effect.each([
      { scenario: "kept", before: "\uFEFFold\n", after: "\uFEFFnew\n" },
      { scenario: "added", before: "same\n", after: "\uFEFFsame\n" },
      { scenario: "removed", before: "\uFEFFsame\n", after: "same\n" },
    ])("preserves byte-order marks in diff expansion when $scenario", ({ before, after }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", before);
        yield* git(cwd, ["commit", "-am", "write original contents"]);
        yield* writeTextFile(cwd, "README.md", after);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );

        assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
      }),
    );

    it.effect("shows GBK-encoded files as readable text in the review diff and expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const before = "// 初始中文注释\nint a = 1;\n";
        const after = "// 修改后的中文注释\nint a = 2;\n";
        // GBK bytes of `before` and `after`.
        const writeMain = (hex: string) =>
          Effect.sync(() =>
            NodeFS.writeFileSync(NodePath.join(cwd, "main.c"), Buffer.from(hex, "hex")),
          );
        yield* writeMain("2f2f20b3f5cabcd6d0cec4d7a2cacd0a696e742061203d20313b0a");
        yield* git(cwd, ["add", "main.c"]);
        yield* git(cwd, ["commit", "-m", "add GBK file"]);
        yield* writeMain("2f2f20d0deb8c4baf3b5c4d6d0cec4d7a2cacd0a696e742061203d20323b0a");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const diff = preview.sources.map((source) => source.diff).join("\n");
        assert.include(diff, "-// 初始中文注释");
        assert.include(diff, "+// 修改后的中文注释");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, { oldPath: "main.c", newPath: "main.c" }),
        );
        assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
      }),
    );
    it.effect("shows CP949-encoded Korean files as Korean in the review diff and expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const before = "// 배정번호 주석\nint a = 1;\n";
        const after = "// 건조 담당자 변경\nint a = 2;\n";
        // CP949 bytes of `before` and `after`; most of them are also valid GB18030.
        const writeMain = (hex: string) =>
          Effect.sync(() =>
            NodeFS.writeFileSync(NodePath.join(cwd, "main.c"), Buffer.from(hex, "hex")),
          );
        yield* writeMain("2f2f20b9e8c1a4b9f8c8a320c1d6bcae0a696e742061203d20313b0a");
        yield* git(cwd, ["add", "main.c"]);
        yield* git(cwd, ["commit", "-m", "add CP949 file"]);
        yield* writeMain("2f2f20b0c7c1b620b4e3b4e7c0da20baafb0e60a696e742061203d20323b0a");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const diff = preview.sources.map((source) => source.diff).join("\n");
        assert.include(diff, "-// 배정번호 주석");
        assert.include(diff, "+// 건조 담당자 변경");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, { oldPath: "main.c", newPath: "main.c" }),
        );
        assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
      }),
    );


    // macOS and Windows filesystems reject file names that are not valid UTF-8.
    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
      "keeps UTF-8 paths intact next to a non-UTF-8 path in NUL-separated output",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          for (const name of ["文档.md", "café.md"]) {
            NodeFS.writeFileSync(NodePath.join(cwd, name), "x\n");
          }
          NodeFS.writeFileSync(
            Buffer.concat([
              Buffer.from(`${cwd}/Gro`),
              Buffer.from([0xf6, 0xdf]),
              Buffer.from("e.c"),
            ]),
            "x\n",
          );
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const result = yield* driver.execute({
            operation: "test.lsFilesOthers",
            cwd,
            args: ["ls-files", "-z", "--others"],
          });
          const paths = result.stdout.split("\0");
          assert.include(paths, "文档.md");
          assert.include(paths, "café.md");
        }),
    );

    it.effect("keeps truncated UTF-8 output as UTF-8 when the cap cuts a character", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const blob = yield* driver.execute({
          operation: "test.hashObject",
          cwd,
          args: ["hash-object", "-w", "--stdin"],
          stdin: "a中文中文\n",
        });

        // "a" + "中" + the first byte of "文": the cap lands inside a UTF-8 character.
        const result = yield* driver.execute({
          operation: "test.catFile",
          cwd,
          args: ["cat-file", "-p", blob.stdout.trim()],
          maxOutputBytes: 5,
          appendTruncationMarker: true,
        });
        assert.isTrue(result.stdoutTruncated);
        assert.strictEqual(result.stdout, "a中\uFFFD");
      }),
    );

    it.effect(
      "keeps short Korean lines of a CP949 file Korean in the review diff and expansion",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const before = '// 사용자 이름\nlabel = "취소";\n';
          const after = '// 사용자 이름\nlabel = "삭제";\n';
          // CP949 bytes of `before` and `after`; alone, each label line also reads as common Chinese.
          const writeMain = (hex: string) =>
            Effect.sync(() =>
              NodeFS.writeFileSync(NodePath.join(cwd, "main.c"), Buffer.from(hex, "hex")),
            );
          yield* writeMain("2f2f20bbe7bfebc0da20c0ccb8a70a6c6162656c203d2022c3ebbcd2223b0a");
          yield* git(cwd, ["add", "main.c"]);
          yield* git(cwd, ["commit", "-m", "add CP949 file"]);
          yield* writeMain("2f2f20bbe7bfebc0da20c0ccb8a70a6c6162656c203d2022bbe8c1a6223b0a");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const diff = preview.sources.map((source) => source.diff).join("\n");
          assert.include(diff, '-label = "취소";');
          assert.include(diff, '+label = "삭제";');

          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, { oldPath: "main.c", newPath: "main.c" }),
          );
          assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
        }),
    );

    it.effect("decodes each side of the review diff in its own legacy encoding", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const write = (hex: string) =>
          Effect.sync(() =>
            NodeFS.writeFileSync(NodePath.join(cwd, "main.txt"), Buffer.from(hex, "hex")),
          );
        // GBK `简体中文说明`, then CP949 `한국어 설명`.
        yield* write("bcf2cce5d6d0cec4cbb5c3f70a");
        yield* git(cwd, ["add", "main.txt"]);
        yield* git(cwd, ["commit", "-m", "add GBK file"]);
        yield* write("c7d1b1b9beee20bcb3b8ed0a");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const diff = preview.sources.map((source) => source.diff).join("\n");
        assert.include(diff, "-简体中文说明");
        assert.include(diff, "+한국어 설명");
      }),
    );

    it.effect("reads a base ref that looks like an option as a revision", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const output = (yield* Path.Path).join(yield* makeTmpDir(), "out");

        yield* driver
          .getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, { baseRef: `--output=${output}` }),
          )
          .pipe(Effect.flip);
        yield* driver.readRangeContext(cwd, `--output=${output}`).pipe(Effect.flip);

        assert.isFalse(yield* fileSystem.exists(`${output}:README.md`));
        assert.isFalse(yield* fileSystem.exists(`${output}..HEAD`));
      }),
    );

    it.effect("reads raw range context regardless of Git display configuration", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["config", "diff.probe.textconv", "touch textconv-ran; echo converted"]);
        yield* git(cwd, ["config", "color.ui", "always"]);
        yield* git(cwd, ["config", "diff.relative", "true"]);
        yield* git(cwd, ["config", "log.decorate", "short"]);
        yield* git(cwd, ["checkout", "-b", "feature/range"]);
        yield* writeTextFile(cwd, ".gitattributes", "*.doc diff=probe\n");
        yield* writeTextFile(cwd, "notes.doc", "source line\n");
        yield* writeTextFile(cwd, "plain.txt", "plain line\n");
        yield* writeTextFile(cwd, "binary.dat", "binary\0data");
        yield* git(cwd, ["add", "."]);
        const signingKey = `${yield* makeTmpDir("git-vcs-driver-signing-key-")}/key`;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const keygen = ChildProcess.make("ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-f",
          signingKey,
        ]);
        assert.equal(Number(yield* spawner.exitCode(keygen)), 0);
        yield* git(cwd, ["config", "gpg.format", "ssh"]);
        // A global signer such as 1Password's cannot use the fixture's generated key.
        yield* git(cwd, ["config", "gpg.ssh.program", "ssh-keygen"]);
        yield* git(cwd, ["config", "user.signingkey", `${signingKey}.pub`]);
        yield* git(cwd, ["config", "log.showSignature", "true"]);
        yield* git(cwd, ["commit", "-S", "-m", "range files"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const projectCwd = `${cwd}/app`;
        yield* fileSystem.makeDirectory(projectCwd);

        const context = yield* driver.readRangeContext(projectCwd, initialBranch);

        assert.match(context.commitSummary.trim(), /^[a-f0-9]+ range files$/);
        assert.include(context.diffPatch, "+source line");
        assert.notInclude(context.diffPatch, "converted");
        assert.include(context.diffPatch, "+plain line");
        assert.include(context.diffPatch, "Binary files /dev/null and b/binary.dat differ");
        assert.include(context.diffSummary, "notes.doc");
        for (const output of [context.commitSummary, context.diffSummary, context.diffPatch]) {
          assert.notInclude(output, "\u001b[");
        }
        assert.isFalse(yield* fileSystem.exists(`${cwd}/textconv-ran`));

        yield* writeTextFile(cwd, "notes.doc", "updated source line\n");
        const staged = yield* driver.prepareCommitContext(projectCwd, ["notes.doc"]);
        assert.include(staged?.stagedPatch ?? "", "+updated source line");
        assert.notInclude(staged?.stagedPatch ?? "", "converted");
        assert.notInclude(staged?.stagedPatch ?? "", "\u001b[");
        assert.include(staged?.stagedSummary ?? "", "notes.doc");
        assert.isFalse(yield* fileSystem.exists(`${cwd}/textconv-ran`));
      }),
    );

    it.effect("loads new and deleted files without reading their missing side", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "added.ts", "export const added = true;\n");
        yield* fileSystem.remove(pathService.join(cwd, "README.md"));

        const [added, deleted] = yield* Effect.all([
          driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              changeType: "new",
              oldPath: "added.ts",
              newPath: "added.ts",
            }),
          ),
          driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, { changeType: "deleted" }),
          ),
        ]);

        assert.deepStrictEqual(added, {
          oldContents: "",
          newContents: "export const added = true;\n",
        });
        assert.deepStrictEqual(deleted, {
          oldContents: "# test\n",
          newContents: "",
        });
      }),
    );

    it.effect("loads merge-base and disk contents for Changes expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/context"]);
        yield* writeTextFile(cwd, "README.md", "# branch change\nunchanged context\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "change readme"]);
        yield* writeTextFile(cwd, "README.md", "# dirty change\nunchanged context\n");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, {
            sourceKind: "branch-range",
            baseRef: initialBranch,
            headRef: "feature/context",
          }),
        );

        assert.strictEqual(contents.oldContents, "# test\n");
        assert.strictEqual(contents.newContents, "# dirty change\nunchanged context\n");
      }),
    );

    it.effect("loads working-tree contents as Git diffs them under the ident attribute", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const filePath = (yield* Path.Path).join(cwd, "README.md");
        const committed = "$Id$\nfirst\nsecond\n";
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident\n");
        yield* writeTextFile(cwd, "README.md", committed);
        yield* writeTextFile(cwd, "PLAIN.md", "plain\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add ident keyword"]);
        // Checkout smudges the keyword to `$Id: <blob> $`.
        yield* fileSystem.remove(filePath);
        yield* git(cwd, ["checkout-index", "--force", "README.md"]);
        const smudged = yield* fileSystem.readFileString(filePath);
        assert.match(smudged, /^\$Id: [0-9a-f]{40} \$\n/);
        yield* writeTextFile(cwd, "README.md", smudged.replace("first", "edited"));
        yield* writeTextFile(cwd, "PLAIN.md", "$Id: literal $\n");
        const disk = yield* fileSystem.readFile(filePath);

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        const plain = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, { oldPath: "PLAIN.md", newPath: "PLAIN.md" }),
        );

        assert.deepStrictEqual(contents, {
          oldContents: committed,
          newContents: "$Id$\nedited\nsecond\n",
        });
        assert.strictEqual(plain.newContents, "$Id: literal $\n");
        yield* writeTextFile(cwd, "README.md", "$Id: x $Id: y $\n");
        const sharedDollar = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        assert.strictEqual(sharedDollar.newContents, "$Id$Id: y $\n");
        yield* git(cwd, ["config", "filter.unrelated.clean", "touch filter-ran; cat"]);
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident text eol=lf\n");
        yield* writeTextFile(
          cwd,
          "README.md",
          smudged.replace("first", "edited").replaceAll("\n", "\r\n"),
        );
        const crlf = yield* driver.getReviewDiffFileContents(makeReviewDiffFileContentsInput(cwd));
        assert.strictEqual(crlf.newContents, "$Id$\r\nedited\r\nsecond\r\n");
        yield* fileSystem.writeFile(filePath, disk);
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident=set\n");
        const literal = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        assert.strictEqual(literal.newContents, smudged.replace("first", "edited"));
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident filter=probe\n");
        yield* git(cwd, ["config", "filter.probe.clean", "touch filter-ran; cat"]);
        const filtered = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        assert.strictEqual(filtered.newContents, literal.newContents);
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident filter=unspecified\n");
        yield* git(cwd, ["config", "filter.unspecified.clean", "touch filter-ran; cat"]);
        const reservedFilter = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        assert.strictEqual(reservedFilter.newContents, literal.newContents);
        assert.isFalse(yield* fileSystem.exists((yield* Path.Path).join(cwd, "filter-ran")));
        assert.deepStrictEqual(yield* fileSystem.readFile(filePath), disk);
      }),
    );

    it.effect("Changes combines commits, uncommitted edits, and untracked files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const sourceFiles = (
          preview: ReviewDiffPreviewResult,
          kind: "working-tree" | "branch-range",
        ) => preview.sources.find((source) => source.kind === kind)!.files;
        yield* git(cwd, ["checkout", "-b", "feature/combined"]);
        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\n");
        yield* git(cwd, ["commit", "-am", "commit edit"]);

        const clean = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        assert.deepStrictEqual(sourceFiles(clean, "working-tree"), []);
        assert.deepStrictEqual(sourceFiles(clean, "branch-range"), [
          {
            path: "README.md",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 0,
          },
        ]);

        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\ndirty\n");
        yield* writeTextFile(cwd, "new.txt", "new\n");
        const dirty = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const changes = dirty.sources.find((source) => source.kind === "branch-range")!;
        assert.deepStrictEqual(changes.files, [
          {
            path: "README.md",
            previousPath: null,
            changeType: "change",
            additions: 2,
            deletions: 0,
          },
          { path: "new.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);
        assert.strictEqual(changes.diff.match(/^diff --git a\/README\.md /gm)?.length, 1);
        assert.include(changes.diff, "+dirty");
        assert.deepStrictEqual(sourceFiles(dirty, "working-tree"), [
          {
            path: "README.md",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 0,
          },
          { path: "new.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);

        // Reads reuse a refreshed copy of the index, which staging must replace.
        yield* git(cwd, ["add", "new.txt"]);
        yield* writeTextFile(cwd, "later.txt", "later\n");
        const staged = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        assert.deepStrictEqual(
          sourceFiles(staged, "branch-range")?.map((file) => file.path),
          ["README.md", "later.txt", "new.txt"],
        );
      }),
    );

    it.effect("Changes on the default branch compares with its remote copy", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* writeTextFile(cwd, "unpushed.txt", "unpushed\n");
        yield* git(cwd, ["add", "unpushed.txt"]);
        yield* git(cwd, ["commit", "-m", "unpushed"]);

        const local = yield* driver.getReviewDiffPreview({ cwd });
        const localChanges = local.sources.find((source) => source.kind === "branch-range")!;
        assert.isNull(localChanges.baseRef);
        assert.deepStrictEqual(localChanges.files, []);

        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD~1:refs/heads/main"]);
        yield* git(cwd, ["fetch", "origin"]);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.strictEqual(changes.baseRef, "origin/main");
        assert.deepStrictEqual(changes.files, [
          {
            path: "unpushed.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
      }),
    );

    it.effect("honors configured remote-qualified bases for Changes and ahead counts", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir();
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(fork, ["init", "--bare"]);
        yield* git(upstream, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["remote", "add", "canonical/team", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* writeTextFile(cwd, "upstream.txt", "unrelated upstream work\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "upstream work"]);
        yield* git(cwd, ["push", "upstream", "main"]);
        yield* git(cwd, ["fetch", "canonical/team"]);
        yield* git(cwd, ["branch", "release/v2"]);
        yield* git(cwd, ["checkout", "-b", "feature/configured-base"]);
        yield* writeTextFile(cwd, "feature.txt", "intended branch change\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature work"]);

        for (const baseRef of ["upstream/main", "canonical/team/main", "release/v2"]) {
          yield* git(cwd, ["config", "branch.feature/configured-base.gh-merge-base", baseRef]);
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, { baseRef, insertions: 1, deletions: 0 });
          assert.strictEqual(status.aheadCount, 1);
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.strictEqual(changes.baseRef, baseRef);
          assert.deepStrictEqual(changes.files, [
            {
              path: "feature.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
        }

        for (const baseRef of ["origin/main", "upstream/missing", "main"]) {
          yield* git(cwd, ["config", "branch.feature/configured-base.gh-merge-base", baseRef]);
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, {
            baseRef: "origin/main",
            insertions: 2,
            deletions: 0,
          });
          assert.strictEqual(status.aheadCount, 2);
        }

        yield* git(cwd, [
          "config",
          "branch.feature/configured-base.gh-merge-base",
          "refs/remotes/upstream/main",
        ]);
        yield* writeTextFile(cwd, "upstream.txt", "feature edits upstream file\n");
        for (const shadowRef of ["refs/heads/upstream/main", "refs/tags/upstream/main"]) {
          yield* git(cwd, ["update-ref", shadowRef, "HEAD~2"]);
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, {
            baseRef: "refs/remotes/upstream/main",
            insertions: 2,
            deletions: 1,
          });
          assert.strictEqual(status.aheadCount, 1);
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.strictEqual(changes.baseRef, "refs/remotes/upstream/main");
          assert.deepStrictEqual(changes.files, [
            {
              path: "feature.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
            {
              path: "upstream.txt",
              previousPath: null,
              changeType: "change",
              additions: 1,
              deletions: 1,
            },
          ]);
          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              sourceKind: "branch-range",
              baseRef: changes.baseRef,
              headRef: "feature/configured-base",
              oldPath: "upstream.txt",
              newPath: "upstream.txt",
            }),
          );
          assert.deepStrictEqual(contents, {
            oldContents: "unrelated upstream work\n",
            newContents: "feature edits upstream file\n",
          });
          yield* git(cwd, ["update-ref", "-d", shadowRef]);
        }
      }),
    );

    it.effect("compares a plain recorded base with the remote that base branch tracks", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir();
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(fork, ["init", "--bare"]);
        yield* git(upstream, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* writeTextFile(cwd, "upstream.txt", "unrelated upstream work\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "upstream work"]);
        yield* git(cwd, ["push", "-u", "upstream", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature/from-local-main"]);
        yield* git(cwd, ["config", "branch.feature/from-local-main.t2-merge-base", "main"]);
        yield* writeTextFile(cwd, "feature.txt", "intended branch change\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature work"]);

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "upstream/main",
          insertions: 1,
          deletions: 0,
        });
        assert.strictEqual(status.aheadCount, 1);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.strictEqual(changes.baseRef, "upstream/main");
        assert.deepStrictEqual(
          changes.files?.map((file) => file.path),
          ["feature.txt"],
        );
      }),
    );

    it.effect("does not guess a Changes base for a branch renamed during the status read", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir();
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(fork, ["init", "--bare"]);
        yield* git(upstream, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* writeTextFile(cwd, "upstream.txt", "work missing from the fork\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "upstream work"]);
        yield* git(cwd, ["push", "upstream", "main"]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["fetch", "upstream"]);
        yield* git(cwd, ["checkout", "-b", "t3/temporary"]);
        yield* git(cwd, ["config", "branch.t3/temporary.t2-merge-base", "main"]);
        yield* git(cwd, [
          "config",
          "branch.t3/temporary.t2-merge-base-ref",
          "refs/remotes/upstream/main",
        ]);
        yield* writeTextFile(cwd, "feature.txt", "thread work\n");

        const outer = yield* GitVcsDriver.GitVcsDriver;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const renameClaimed = yield* Ref.make(false);
        const renamed = yield* Deferred.make<void>();
        // Rename after `git status` has read HEAD, as the thread launcher does after the first turn.
        // Base config reads start only after status completes; hold every one until the rename lands.
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args[0] === "config" &&
              !command.args.includes("status.showUntrackedFiles")
            ) {
              if (!(yield* Ref.getAndSet(renameClaimed, true))) {
                yield* git(cwd, ["branch", "-m", "t3/temporary", "feature/named"]).pipe(
                  Effect.provideService(GitVcsDriver.GitVcsDriver, outer),
                  Effect.orDie,
                );
                yield* Deferred.succeed(renamed, undefined);
              }
              yield* Deferred.await(renamed);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(status.branch, "t3/temporary");
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 1,
          deletions: 0,
        });
      }),
    );

    it.effect("keeps local branch bases consistent when tags share their names", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        const initialCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["update-ref", "refs/tags/main", initialCommit]);
        yield* git(cwd, ["update-ref", "refs/tags/release/v2", initialCommit]);
        yield* writeTextFile(cwd, "README.md", "# test\nbase work\n");
        yield* git(cwd, ["commit", "-am", "base work"]);
        yield* git(cwd, ["branch", "release/v2", "HEAD"]);
        yield* git(cwd, ["checkout", "-b", "feature/local-base", "HEAD"]);
        yield* writeTextFile(cwd, "README.md", "# test\nbase work\nfeature work\n");
        yield* git(cwd, ["commit", "-am", "feature work"]);

        for (const configuredBase of [undefined, "main", "release/v2"]) {
          if (configuredBase !== undefined) {
            yield* git(cwd, ["config", "branch.feature/local-base.gh-merge-base", configuredBase]);
          }
          const baseRef = configuredBase ?? "main";
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, { baseRef, insertions: 1, deletions: 0 });
          assert.strictEqual(status.aheadCount, 1);
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.strictEqual(changes.baseRef, baseRef);
          assert.deepStrictEqual(changes.files, [
            {
              path: "README.md",
              previousPath: null,
              changeType: "change",
              additions: 1,
              deletions: 0,
            },
          ]);
          const scoped = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef,
            file: { path: "README.md", previousPath: null, sourceKind: "branch-range" },
          });
          const scopedChanges = scoped.sources.find((source) => source.kind === "branch-range")!;
          assert.deepStrictEqual(scopedChanges.files, changes.files);
          assert.strictEqual(scopedChanges.diff, changes.diff);
          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              sourceKind: "branch-range",
              baseRef: changes.baseRef,
              headRef: "feature/local-base",
            }),
          );
          assert.deepStrictEqual(contents, {
            oldContents: "# test\nbase work\n",
            newContents: "# test\nbase work\nfeature work\n",
          });
        }

        for (const baseRef of ["refs/tags/main", initialCommit, "HEAD~2"]) {
          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              sourceKind: "branch-range",
              baseRef,
              headRef: "feature/local-base",
            }),
          );
          assert.strictEqual(contents.oldContents, "# test\n");
        }
      }),
    );

    it.effect("Changes accepts an explicit base on a detached HEAD and rejects a bad one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "--detach"]);
        yield* writeTextFile(cwd, "detached.txt", "detached\n");
        yield* git(cwd, ["add", "detached.txt"]);
        yield* git(cwd, ["commit", "-m", "detached work"]);

        const explicit = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        assert.deepStrictEqual(
          explicit.sources.find((source) => source.kind === "branch-range")!.files,
          [
            {
              path: "detached.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ],
        );
        const implicit = yield* driver.getReviewDiffPreview({ cwd });
        assert.deepStrictEqual(
          implicit.sources.find((source) => source.kind === "branch-range")!.files,
          [],
        );
        const error = yield* driver
          .getReviewDiffPreview({ cwd, baseRef: "missing-base" })
          .pipe(Effect.flip);
        assert.strictEqual(error.operation, "GitVcsDriver.resolveReviewMergeBase");
      }),
    );

    it.effect("Changes compares with the empty tree before the first commit", () =>
      Effect.gen(function* () {
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(upstream);
        yield* git(upstream, ["branch", "-M", "main"]);
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["remote", "add", "origin", upstream]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* writeTextFile(cwd, "new.txt", "one\ntwo\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.isNull(changes.baseRef);
        assert.deepStrictEqual(changes.files, [
          { path: "new.txt", previousPath: null, changeType: "new", additions: 2, deletions: 0 },
        ]);
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 2,
          deletions: 0,
        });
      }),
    );

    it.effect("Changes does not show newer base commits as deletions", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/rebased"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature work"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "base moves"]);
        yield* git(cwd, ["checkout", "feature/rebased"]);

        for (const rebase of [false, true]) {
          if (rebase) yield* git(cwd, ["rebase", initialBranch]);
          const preview = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
          assert.deepStrictEqual(
            preview.sources.find((source) => source.kind === "branch-range")!.files,
            [
              {
                path: "feature.txt",
                previousPath: null,
                changeType: "new",
                additions: 1,
                deletions: 0,
              },
            ],
          );
        }
      }),
    );
  });

  describe("repository status", () => {
    it.effect("reads the current branch and upstream by name when other refs share them", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["checkout", "-b", "release"]);
        yield* git(cwd, ["push", "-u", "origin", "release"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "unpushed"]);
        yield* git(cwd, ["branch", "origin/release"]);
        yield* git(cwd, ["tag", "release"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const remoteStatus = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        assert.equal(remoteStatus.branch, "release");
        assert.equal(remoteStatus.upstreamRef, "origin/release");
        assert.equal(remoteStatus.aheadCount, 1);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const branchRange = preview.sources.find((source) => source.kind === "branch-range");
        assert.equal(branchRange?.headRef, "release");
      }),
    );

    it.effect("reports a local upstream without a slash and its divergence", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);
        yield* git(cwd, ["branch", "feature"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "advance base"]);
        yield* git(cwd, ["checkout", "feature"]);
        yield* git(cwd, ["branch", `--set-upstream-to=${initialBranch}`]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const remoteStatus = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        assert.equal(remoteStatus.upstreamRef, initialBranch);
        assert.equal(remoteStatus.hasUpstream, true);
        assert.equal(remoteStatus.aheadCount, 0);
        assert.equal(remoteStatus.behindCount, 1);
      }),
    );

    it.effect("does not open a project folder laid out as a bare repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        // Plain files a project save or a clone can hold. Git discovers them as a bare repository.
        const planted = pathService.join(cwd, "planted");
        yield* writeTextFile(planted, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(planted, "objects/info/keep", "");
        yield* writeTextFile(planted, "refs/heads/keep", "");
        yield* writeTextFile(
          planted,
          "config",
          '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
        );

        yield* Effect.exit(driver.statusDetailsLocal(planted));
        assert.isFalse(yield* fileSystem.exists(pathService.join(planted, "fsmonitor-runs")));
        assert.isTrue((yield* driver.statusDetailsLocal(cwd)).isRepo);
      }),
    );
    it.effect("saves stale index stats and leaves byte-identical refreshes alone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
        // diff-files never refreshes, so it lists every entry whose stat data is stale.
        assert.include(yield* git(cwd, ["diff-files", "--name-only"]), "tracked.txt");

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(status.branchChanges?.insertions, 0);
        assert.strictEqual(status.branchChanges?.deletions, 0);
        assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");

        const indexPath = path.join(cwd, ".git", "index");
        // Git rewrites an index with racily clean entries even if the refreshed bytes match.
        yield* fileSystem.utimes(indexPath, 1_000_000_000, 1_000_000_000);
        const before = NodeFS.statSync(indexPath, { bigint: true });
        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        const after = NodeFS.statSync(indexPath, { bigint: true });
        assert.strictEqual(after.mtimeNs, before.mtimeNs);
        assert.strictEqual(after.ino, before.ino);
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(path.join(cwd, ".git"))).filter((name) =>
            name.startsWith("index."),
          ),
          [],
        );
      }),
    );
    it.effect("keeps the real index's shared index when it saves an index refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* git(cwd, ["config", "core.splitIndex", "true"]);
        yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
        // Zero writes a new shared index on every index write, which then expires the old one.
        yield* git(cwd, ["config", "splitIndex.maxPercentChange", "0"]);
        yield* git(cwd, ["update-index", "--split-index"]);
        const sharedIndexes = Effect.map(
          fileSystem.readDirectory(path.join(cwd, ".git")),
          (names) => names.filter((name) => name.startsWith("sharedindex.")),
        );
        const before = yield* sharedIndexes;
        for (const name of ["README.md", "tracked.txt"]) {
          yield* fileSystem.utimes(path.join(cwd, name), 1_000_000_000, 1_000_000_000);
        }

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        // The real index may not be swapped, so the shared index it names has to outlive the refresh.
        const after = yield* sharedIndexes;
        for (const name of before) assert.include(after, name);
      }),
    );
    it.effect("keeps the untracked cache when it saves an index refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const indexPath = path.join(cwd, ".git", "index");
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* git(cwd, ["config", "core.untrackedCache", "true"]);
        yield* writeTextFile(cwd, "untracked.txt", "new\n");
        yield* git(cwd, ["status"], { GIT_OPTIONAL_LOCKS: "1" });
        yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
        assert.include(
          Buffer.from(yield* fileSystem.readFile(indexPath)).toString("latin1"),
          "UNTR",
        );

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");
        assert.include(
          Buffer.from(yield* fileSystem.readFile(indexPath)).toString("latin1"),
          "UNTR",
        );
      }),
    );
    it.effect("leaves a submodule's index alone when it saves an index refresh", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const shared = path.join(cwd, "shared");
        const submoduleIndex = path.resolve(
          shared,
          yield* git(shared, ["rev-parse", "--git-path", "index"]),
        );
        for (const name of yield* git(shared, ["ls-files"]).pipe(
          Effect.map((s) => s.split("\n")),
        )) {
          yield* fileSystem.utimes(path.join(shared, name), 1_000_000_000, 1_000_000_000);
        }
        const before = NodeFS.statSync(submoduleIndex).ino;

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        // A rewrite would mean a Git child took the submodule's index.lock during T2's read.
        assert.strictEqual(NodeFS.statSync(submoduleIndex).ino, before);
      }).pipe(withGitFileProtocol),
    );





    it.effect("reads Changes totals and review diffs without minimizing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "diff.algorithm", "myers"]);
        // Repeated lines make the default and minimal algorithms choose different edits.
        const lines = Array.from({ length: 2000 }, (_, index) => index);
        yield* writeTextFile(
          cwd,
          "repeated.txt",
          lines.map((index) => `${(index ^ (index >> 3)) % 16}\n`).join(""),
        );
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "repeated lines"]);
        yield* git(cwd, ["checkout", "-b", "feature/totals"]);
        yield* writeTextFile(
          cwd,
          "repeated.txt",
          lines.map((index) => `${(index ^ (index >> 5)) % 16}\n`).join(""),
        );
        const defaultStat = yield* git(cwd, ["diff", "--numstat", "HEAD", "--"]);
        const minimalStat = yield* git(cwd, ["diff", "--minimal", "--numstat", "HEAD", "--"]);
        assert.notEqual(defaultStat, minimalStat);
        const [insertions, deletions] = defaultStat.split("\t");
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: initialBranch,
          insertions: Number(insertions),
          deletions: Number(deletions),
        });

        const defaultPatch = yield* git(cwd, [
          "diff",
          "--patch",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "HEAD",
          "--",
        ]);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        for (const source of preview.sources) {
          assert.deepStrictEqual(source.files, [
            {
              path: "repeated.txt",
              previousPath: null,
              changeType: "change",
              additions: Number(insertions),
              deletions: Number(deletions),
            },
          ]);
          assert.strictEqual(source.diff.trim(), defaultPatch);
        }
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "lists the real repository through a symlink when a decoy repo occupies the lexical common dir",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const sandbox = yield* makeTmpDir("git-symlink-subdir-");
          yield* initRepoWithCommit(sandbox);
          yield* git(sandbox, ["branch", "-M", "decoy-only"]);
          const repo = pathService.join(sandbox, "repo");
          const link = pathService.join(sandbox, "nest", "link");
          yield* fileSystem.makeDirectory(pathService.join(repo, "sub", "dir"), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(pathService.dirname(link), { recursive: true });
          yield* fileSystem.symlink(pathService.join(repo, "sub", "dir"), link);

          yield* initRepoWithCommit(repo);
          yield* git(repo, ["checkout", "-b", "real-only"]);

          // The decoy must exist before the first lookup, which caches repository paths.
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const refs = yield* driver.listRefs({ cwd: link });
          assert.isTrue(refs.isRepo);
          assert.isFalse(refs.refs.some((ref) => ref.name === "decoy-only"));
          assert.isTrue(refs.refs.some((ref) => ref.name === "real-only"));

          yield* driver.createWorktree({
            cwd: repo,
            path: pathService.join(yield* makeTmpDir("git-worktrees-"), "real"),
            refName: "real-only",
            newRefName: "feature/real-created",
          });
          const createdRefs = yield* driver.listRefs({ cwd: link });
          assert.isFalse(createdRefs.isAtRepositoryRoot);
          assert.isFalse(createdRefs.refs.some((ref) => ref.name === "decoy-only"));
          assert.isTrue(createdRefs.refs.some((ref) => ref.name === "real-only" && ref.current));
          assert.isTrue(createdRefs.refs.some((ref) => ref.name === "feature/real-created"));
        }),
    );

    it.effect("reads Changes totals without rewriting the real index for stat-dirty files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
        const indexPath = path.join(cwd, ".git", "index");
        const originalIndex = yield* fileSystem.readFile(indexPath);

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(status.branchChanges?.insertions, 0);
        assert.strictEqual(status.branchChanges?.deletions, 0);
        assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");

        const indexPath = path.join(cwd, ".git", "index");
        // Git rewrites an index with racily clean entries even if the refreshed bytes match.
        yield* fileSystem.utimes(indexPath, 1_000_000_000, 1_000_000_000);
        const before = NodeFS.statSync(indexPath, { bigint: true });
        // A slow project disk must hold up this read, not the server's event loop. The driver's
        // node:fs calls follow this object.
        const nodeFs: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
        const syncCalls = yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            const spies = [vi.spyOn(nodeFs, "statSync"), vi.spyOn(nodeFs, "utimesSync")];
            NodeModule.syncBuiltinESMExports();
            return spies;
          }),
          (spies) =>
            driver
              .statusDetailsLocal(cwd, { includeBranchChanges: true })
              .pipe(Effect.map(() => spies.flatMap((spy) => spy.mock.calls.map(([file]) => file)))),
          (spies) =>
            Effect.sync(() => {
              for (const spy of spies) spy.mockRestore();
              NodeModule.syncBuiltinESMExports();
            }),
        );
        assert.deepStrictEqual(
          syncCalls.filter((file) => String(file).startsWith(indexPath)),
          [],
        );
        const after = NodeFS.statSync(indexPath, { bigint: true });
        assert.strictEqual(after.mtimeNs, before.mtimeNs);
        assert.strictEqual(after.ino, before.ino);
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(path.join(cwd, ".git"))).filter((name) =>
            name.startsWith("index."),
          ),
          [],
        );
      }),
    );

    it.effect.each([
      { scenario: "removes its index lock once another program lets go of it", replaced: false },
      { scenario: "keeps a lock that replaced its own after a failed removal", replaced: true },
    ])("$scenario", ({ replaced }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lockPath = path.join(cwd, ".git", "index.lock");
        yield* fileSystem.utimes(path.join(cwd, "README.md"), 1_000_000_000, 1_000_000_000);

        const nodeFs: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
        const sharingViolation = () =>
          Object.assign(new Error("sharing violation"), { code: "EPERM" });
        let retries = 0;
        yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            const { rmSync } = nodeFs;
            const { rm } = nodeFs.promises;
            const spies = [
              vi.spyOn(nodeFs, "rmSync").mockImplementation((file, options) => {
                if (file !== lockPath) return rmSync(file, options);
                if (replaced) {
                  nodeFs.renameSync(lockPath, `${lockPath}.original`);
                  nodeFs.writeFileSync(lockPath, "another writer");
                }
                throw sharingViolation();
              }),
              vi.spyOn(nodeFs.promises, "rm").mockImplementation(async (file, options) => {
                if (file !== lockPath || ++retries > 2) return rm(file, options);
                throw sharingViolation();
              }),
            ];
            NodeModule.syncBuiltinESMExports();
            return spies;
          }),
          () => TestClock.withLive(driver.statusDetailsLocal(cwd)),
          (spies) =>
            Effect.sync(() => {
              for (const spy of spies) spy.mockRestore();
              NodeModule.syncBuiltinESMExports();
            }),
        );

        assert.equal(retries, replaced ? 0 : 3);
        assert.equal(yield* fileSystem.exists(lockPath), replaced);
      }),
    );

    it.effect("reads status and the numstat from the refreshed index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.utimes(path.join(cwd, "README.md"), 1_000_000_000, 1_000_000_000);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const staleAtRead: string[] = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (
            ChildProcess.isStandardCommand(command) &&
            ["status", "diff-index"].some((name) => command.args.includes(name))
          ) {
            // Each reader would hash a file listed here again.
            staleAtRead.push(
              NodeChildProcess.execFileSync("git", ["diff-files", "--name-only"], {
                cwd,
                encoding: "utf8",
              }),
            );
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* driver.statusDetailsLocal(cwd);

        assert.deepStrictEqual(staleAtRead, ["", ""]);
      }),
    );

    it.effect("refreshes the index again only after it changes or a read turns slow", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const reading = yield* Deferred.make<void>();
        // Weaker stat checks always refresh, and a machine's Git config can set them.
        yield* git(cwd, ["config", "core.trustctime", "true"]);
        yield* git(cwd, ["config", "core.checkStat", "default"]);
        let refreshes = 0;
        let stalledStatus = false;
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
          if (command.args.includes("--refresh")) refreshes++;
          if (stalledStatus && command.args.includes("status")) {
            return Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.andThen(delegate.spawn(command)),
            );
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* driver.statusDetailsLocal(cwd);
        yield* TestClock.adjust("1 second");
        yield* driver.statusDetailsLocal(cwd);
        assert.strictEqual(refreshes, 1);

        yield* writeTextFile(cwd, "README.md", "staged\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* driver.statusDetailsLocal(cwd);
        assert.strictEqual(refreshes, 2);

        // A slow clean filter can re-hash a touched file on every read until a refresh saves it,
        // even past the status timeout.
        yield* TestClock.adjust("1 second");
        stalledStatus = true;
        const fiber = yield* driver.statusDetailsLocal(cwd).pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(reading);
        yield* TestClock.adjust("1 minute");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(fiber)));
        stalledStatus = false;
        assert.strictEqual(refreshes, 2);
        yield* driver.statusDetailsLocal(cwd);
        assert.strictEqual(refreshes, 3);
      }),
    );

    it.effect("keeps saving index stats when Git does not trust ctime", () =>
      // Git reads an explicitly empty value as false.
      Effect.forEach(
        ["false", ""],
        (trustCtime) =>
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            yield* initRepoWithCommit(cwd);
            const driver = yield* GitVcsDriver.GitVcsDriver;
            const fileSystem = yield* FileSystem.FileSystem;
            const file = (yield* Path.Path).join(cwd, "tracked.txt");
            yield* git(cwd, ["config", "core.trustctime", trustCtime]);
            yield* git(cwd, ["config", "core.checkStat", "default"]);
            yield* writeTextFile(cwd, "tracked.txt", "original\n");
            yield* fileSystem.utimes(file, 1_600_000_000, 1_600_000_000);
            yield* git(cwd, ["add", "tracked.txt"]);
            yield* git(cwd, ["commit", "-m", "add tracked file"]);
            yield* driver.statusDetailsLocal(cwd);
            yield* TestClock.adjust("1 second");
            yield* fileSystem.utimes(file, 1_600_000_100, 1_600_000_100);
            yield* driver.statusDetailsLocal(cwd);

            // Same size and the committed mtime: only the stats the last refresh saved tell it apart.
            NodeFS.writeFileSync(file, "modified\n");
            yield* fileSystem.utimes(file, 1_600_000_000, 1_600_000_000);
            const status = yield* driver.statusDetailsLocal(cwd);

            assert.deepStrictEqual(
              status.workingTree.files.map(({ path, insertions, deletions }) => ({
                path,
                insertions,
                deletions,
              })),
              [{ path: "tracked.txt", insertions: 1, deletions: 1 }],
            );
          }),
        { discard: true },
      ),
    );

    it.effect(
      "does not report a touched but unchanged binary file when skipping index refresh",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;
          const file = (yield* Path.Path).join(cwd, "blob.bin");
          NodeFS.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
          yield* fileSystem.utimes(file, 1_600_000_000, 1_600_000_000);
          yield* git(cwd, ["add", "blob.bin"]);
          yield* git(cwd, ["commit", "-m", "add binary file"]);

          yield* driver.statusDetailsLocal(cwd);
          yield* TestClock.adjust("1 second");
          yield* fileSystem.utimes(file, 1_600_000_100, 1_600_000_100);
          const status = yield* driver.statusDetailsLocal(cwd);

          assert.isFalse(status.hasWorkingTreeChanges);
          assert.deepStrictEqual(status.workingTree.files, []);
        }),
    );

    it.effect("keeps refreshing within the same whole second to avoid ctime ambiguity", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const file = (yield* Path.Path).join(cwd, "tracked.txt");
        yield* git(cwd, ["config", "core.trustctime", "true"]);
        yield* git(cwd, ["config", "core.checkStat", "default"]);
        yield* writeTextFile(cwd, "tracked.txt", "original\n");
        yield* fileSystem.utimes(file, 1_600_000_000, 1_600_000_000);
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);

        yield* driver.statusDetailsLocal(cwd);
        yield* fileSystem.utimes(file, 1_600_000_100, 1_600_000_100);
        yield* driver.statusDetailsLocal(cwd);

        NodeFS.writeFileSync(file, "modified\n");
        yield* fileSystem.utimes(file, 1_600_000_000, 1_600_000_000);
        const status = yield* driver.statusDetailsLocal(cwd);

        assert.deepStrictEqual(
          status.workingTree.files.map(({ path, insertions, deletions }) => ({
            path,
            insertions,
            deletions,
          })),
          [{ path: "tracked.txt", insertions: 1, deletions: 1 }],
        );
      }),
    );

    it.effect("gives status and the numstat their full timeout after a slow index refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "changed\n");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const refreshing = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        let readers = 0;
        // Each command takes 20 seconds of its 30, as a slow clean filter makes it.
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
          if (command.args.includes("--refresh")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                ...makeSuccessfulHandle(""),
                exitCode: Deferred.succeed(refreshing, undefined).pipe(
                  Effect.andThen(Effect.sleep("20 seconds")),
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              }),
            );
          }
          if (!["status", "diff-index"].some((name) => command.args.includes(name))) {
            return delegate.spawn(command);
          }
          return (++readers === 2 ? Deferred.succeed(reading, undefined) : Effect.void).pipe(
            Effect.andThen(Effect.sleep("20 seconds")),
            Effect.andThen(delegate.spawn(command)),
          );
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const fiber = yield* driver.statusDetailsLocal(cwd).pipe(Effect.forkScoped);
        yield* Deferred.await(refreshing);
        yield* TestClock.adjust("20 seconds");
        yield* Deferred.await(reading);
        yield* TestClock.adjust("20 seconds");
        const status = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          status.workingTree.files.map((file) => ({
            path: file.path,
            insertions: file.insertions,
            deletions: file.deletions,
          })),
          [{ path: "README.md", insertions: 1, deletions: 1 }],
        );
      }),
    );

    it.effect("reports status when the index refresh prints more than its output limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "changed\n");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        // update-index --refresh prints a line for every unmerged path, even with -q.
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args.includes("--refresh")
            ? Effect.succeed(makeSuccessfulHandle("path: needs merge\n".repeat(60_000)))
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const status = yield* driver.statusDetailsLocal(cwd);

        assert.deepStrictEqual(
          status.workingTree.files.map((file) => file.path),
          ["README.md"],
        );
      }),
    );

    it.effect("keeps the real index's shared index when it saves an index refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* git(cwd, ["config", "core.splitIndex", "true"]);
        yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
        // Zero writes a new shared index on every index write, which then expires the old one.
        yield* git(cwd, ["config", "splitIndex.maxPercentChange", "0"]);
        yield* git(cwd, ["update-index", "--split-index"]);
        const sharedIndexes = Effect.map(
          fileSystem.readDirectory(path.join(cwd, ".git")),
          (names) => names.filter((name) => name.startsWith("sharedindex.")),
        );
        const before = yield* sharedIndexes;
        for (const name of ["README.md", "tracked.txt"]) {
          yield* fileSystem.utimes(path.join(cwd, name), 1_000_000_000, 1_000_000_000);
        }

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        // The real index may not be swapped, so the shared index it names has to outlive the refresh.
        const after = yield* sharedIndexes;
        for (const name of before) assert.include(after, name);
      }),
    );

    it.effect("keeps the untracked cache when it saves an index refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const indexPath = path.join(cwd, ".git", "index");
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* git(cwd, ["config", "core.untrackedCache", "true"]);
        yield* writeTextFile(cwd, "untracked.txt", "new\n");
        yield* git(cwd, ["status"], { GIT_OPTIONAL_LOCKS: "1" });
        yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
        assert.include(
          Buffer.from(yield* fileSystem.readFile(indexPath)).toString("latin1"),
          "UNTR",
        );

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");
        assert.include(
          Buffer.from(yield* fileSystem.readFile(indexPath)).toString("latin1"),
          "UNTR",
        );
      }),
    );

    it.effect("leaves a submodule's index alone when it saves an index refresh", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const shared = path.join(cwd, "shared");
        const submoduleIndex = path.resolve(
          shared,
          yield* git(shared, ["rev-parse", "--git-path", "index"]),
        );
        for (const name of yield* git(shared, ["ls-files"]).pipe(
          Effect.map((s) => s.split("\n")),
        )) {
          yield* fileSystem.utimes(path.join(shared, name), 1_000_000_000, 1_000_000_000);
        }
        const before = NodeFS.statSync(submoduleIndex).ino;

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        // A rewrite would mean a Git child took the submodule's index.lock during T3's read.
        assert.strictEqual(NodeFS.statSync(submoduleIndex).ino, before);
      }).pipe(withGitFileProtocol),
    );

    it.effect("reads Changes totals with untracked files when requested", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature/totals"]);
        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\n");
        yield* git(cwd, ["commit", "-am", "commit edit"]);
        yield* writeTextFile(cwd, "nested/untracked.txt", "one\ntwo\n");
        yield* writeTextFile(cwd, "new [1].txt", "literal\n");

        const nested = pathService.join(cwd, "nested");
        const alias = pathService.join(yield* makeTmpDir(), "alias");
        const platform = yield* HostProcess.Platform;
        yield* Effect.promise(() =>
          NodeFS.promises.symlink(nested, alias, platform === "win32" ? "junction" : "dir"),
        );
        const status = yield* driver.statusDetailsLocal(alias, {
          includeBranchChanges: true,
        });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "main",
          insertions: 4,
          deletions: 0,
        });
        yield* driver.ensureRemote({ cwd: alias, preferredName: "origin", url: cwd });
        assert.isTrue((yield* driver.statusDetailsLocal(alias)).hasOriginRemote);
        assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).branchChanges);
      }),
    );

    it.effect("Changes compares the default branch with its tracking upstream, not origin", () =>
      Effect.gen(function* () {
        // `origin` is a fork whose main is behind; the checkout tracks the
        // canonical repository through a second remote.
        const canonical = yield* makeTmpDir();
        yield* initRepoWithCommit(canonical);
        yield* git(canonical, ["branch", "-M", "main"]);
        const fork = yield* makeTmpDir();
        yield* git(fork, ["clone", "--quiet", canonical, "."]);
        yield* writeTextFile(canonical, "canonical.txt", "one\ntwo\nthree\n");
        yield* git(canonical, ["add", "canonical.txt"]);
        yield* git(canonical, ["commit", "-m", "canonical moves ahead"]);

        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", canonical]);
        yield* git(cwd, ["fetch", "--quiet", "--all"]);
        yield* git(cwd, ["reset", "--hard", "--quiet", "upstream/main"]);
        yield* git(cwd, ["branch", "--set-upstream-to=upstream/main", "main"]);

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "upstream/main",
          insertions: 0,
          deletions: 0,
        });
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.strictEqual(changes.baseRef, "upstream/main");
        assert.deepStrictEqual(changes.files, []);

        // Without an upstream the primary remote's copy stays the base.
        yield* git(cwd, ["branch", "--unset-upstream", "main"]);
        const untracked = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(untracked.branchChanges, {
          baseRef: "origin/main",
          insertions: 3,
          deletions: 0,
        });
      }),
    );

    it.effect(
      "counts many untracked files exactly while collapsing their directory in status",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const untrackedScanRoots: string[][] = [];
          const indexCommands = new Set<string>();
          let numstatReads = 0;
          const spawner = ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              if (command.args.includes("--numstat")) numstatReads++;
              const indexCommand = [
                "status",
                "diff-index",
                "ls-files",
                "diff",
                "update-index",
                "add",
              ].find((name) => command.args.includes(name));
              if (indexCommand !== undefined) {
                // The index refresh writes the user's index, so it keeps their untracked cache.
                const untrackedCache = command.args.includes("--refresh") ? "keep" : "false";
                assert.deepStrictEqual(
                  command.args.slice(0, 4),
                  ["-c", "core.fsmonitor=false", "-c", `core.untrackedCache=${untrackedCache}`],
                  indexCommand,
                );
                indexCommands.add(indexCommand);
              }
              if (indexCommand === "ls-files" && command.args.includes("--others")) {
                untrackedScanRoots.push(
                  command.args.slice(command.args.indexOf("--") + 1).map(String),
                );
              }
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(cwd, ["checkout", "-b", "feature/many-untracked"]);
          yield* writeTextFile(cwd, ".git/info/exclude", "ignored.txt\n");
          yield* writeTextFile(cwd, "bulk[1]/ignored.txt", "ignored\n");
          const clean = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(clean.branchChanges, {
            baseRef: "main",
            insertions: 0,
            deletions: 0,
          });
          assert.deepStrictEqual(untrackedScanRoots, []);
          assert.equal(numstatReads, 1, "the branch and worktree share the same base");
          yield* Effect.forEach(
            Array.from({ length: 1_001 }, (_, index) => `bulk[1]/${index}.txt`),
            (file) => writeTextFile(cwd, file, "one\ntwo\n"),
            { concurrency: 32, discard: true },
          );

          for (const scenario of ["normal", "all", "no", "long names"]) {
            if (scenario === "long names") {
              yield* Effect.forEach(
                Array.from({ length: 50 }, (_, index) => `${"a".repeat(180)}-${index}.txt`),
                (file) => writeTextFile(cwd, file, "long name\n"),
                { concurrency: 32, discard: true },
              );
            }
            const mode = scenario === "long names" ? "normal" : scenario;
            yield* git(cwd, ["config", "status.showUntrackedFiles", mode]);
            untrackedScanRoots.length = 0;
            const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
            assert.deepStrictEqual(status.branchChanges, {
              baseRef: "main",
              insertions: scenario === "long names" ? 2_052 : 2_002,
              deletions: 0,
            });
            assert.deepStrictEqual(untrackedScanRoots, [
              scenario === "normal" || scenario === "no" ? [":(top,literal)bulk[1]/"] : [],
            ]);
            if (scenario === "normal" || scenario === "no") {
              assert.deepStrictEqual(
                status.workingTree.files.map((file) => file.path),
                ["bulk[1]/"],
              );
            } else if (scenario === "all") {
              assert.lengthOf(status.workingTree.files, 1_001);
            }
          }
        }),
    );

    it.effect(
      "reports a new repository without waiting on a huge untracked file's line count",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* git(cwd, ["init", "-b", "main"]);
          yield* writeTextFile(cwd, "small.txt", "line\n");
          yield* writeTextFile(cwd, "large.data", "");
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          yield* fileSystem.truncate(pathService.join(cwd, "large.data"), 8 * 1024 * 1024 * 1024);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const totalsDiffSettled = yield* Deferred.make<void>();
          const largeFileDiffAbandonedAt = yield* Deferred.make<number>();
          // Stands in for `git diff --numstat` reading gigabytes of untracked file content.
          const readsLargeFile = (command: ChildProcess.Command) => {
            const indexFile =
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("--numstat") &&
              command.options.env?.GIT_INDEX_FILE;
            return (
              typeof indexFile === "string" &&
              NodeFS.readFileSync(indexFile).includes(Buffer.from("large.data"))
            );
          };
          const spawner = ChildProcessSpawner.make((command) =>
            readsLargeFile(command)
              ? Deferred.succeed(totalsDiffSettled, undefined).pipe(
                  Effect.as(
                    ChildProcessSpawner.makeHandle({
                      ...makeSuccessfulHandle(""),
                      isRunning: Effect.succeed(true),
                      exitCode: Effect.never.pipe(
                        Effect.onInterrupt(() =>
                          Clock.currentTimeMillis.pipe(
                            Effect.flatMap((now) =>
                              Deferred.succeed(largeFileDiffAbandonedAt, now),
                            ),
                          ),
                        ),
                      ),
                    }),
                  ),
                )
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const startedAt = yield* Clock.currentTimeMillis;

          const status = yield* driver
            .statusDetailsLocal(cwd, { includeDivergence: false, includeBranchChanges: true })
            .pipe(Effect.forkChild);
          yield* Effect.raceFirst(Deferred.await(totalsDiffSettled), Fiber.await(status));
          // Git's default command timeout, which is what releases the status on main.
          yield* TestClock.adjust("30 seconds");
          const reported = yield* Fiber.join(status);

          const statusHeldForMs = (yield* Deferred.isDone(largeFileDiffAbandonedAt))
            ? (yield* Deferred.await(largeFileDiffAbandonedAt)) - startedAt
            : 0;
          assert.isAtMost(statusHeldForMs, 5_000, "status waited on the untracked line count");
          assert.isTrue(reported.isRepo);
          assert.strictEqual(reported.branch, "main");
        }).pipe(Effect.provide(layerServerConfig)),
    );

    it.effect("counts totals when a large unstaged copy of a removed file stays on disk", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "asset.data", "old\n");
        yield* git(cwd, ["add", "asset.data"]);
        yield* git(cwd, ["commit", "-m", "add asset"]);
        yield* git(cwd, ["rm", "--cached", "asset.data"]);
        yield* fileSystem.truncate(pathService.join(cwd, "asset.data"), 257 * 1024 * 1024);
        yield* writeTextFile(cwd, "ordinary.txt", "new\n");

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 1,
          deletions: 1,
        });
        const preview = yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true });
        assert.deepStrictEqual(
          preview.sources.find((source) => source.kind === "working-tree")?.files,
          [
            {
              path: "asset.data",
              previousPath: null,
              changeType: "deleted",
              additions: 0,
              deletions: 1,
            },
            {
              path: "ordinary.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ],
        );
      }),
    );

    it.effect("keeps an oversized untracked file out of the review diff", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "ordinary.txt", "new\n");
        yield* writeTextFile(cwd, "large.data", "");
        // Sparse: the logical size is over the budget without allocating it.
        yield* fileSystem.truncate(pathService.join(cwd, "large.data"), 257 * 1024 * 1024);

        const preview = yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true });

        const source = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.isUndefined(source.files);
        assert.isUndefined(source.patchesDeferred);
        assert.isTrue(source.truncated);
        assert.include(source.diff, "+# tracked change");
        assert.include(source.diff, "b/ordinary.txt");
        assert.notInclude(source.diff, "large.data");
      }),
    );

    it.effect("commits renamed and non-ASCII paths with the original message", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "src/old.ts", "one\ntwo\nthree\n");
        yield* writeTextFile(cwd, "café notes.md", "draft\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add files"]);
        yield* git(cwd, ["mv", "src/old.ts", "src/new.ts"]);
        yield* writeTextFile(cwd, "src/new.ts", "one\ntwo\nthree\nfour\n");
        yield* writeTextFile(cwd, "café notes.md", "draft\nedit\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(cwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "café notes.md", insertions: 1, deletions: 0 },
          { path: "src/new.ts", insertions: 1, deletions: 0 },
          { path: "src/old.ts", insertions: 0, deletions: 0 },
        ]);
        yield* git(cwd, ["config", "i18n.commitEncoding", "ISO-8859-1"]);
        yield* driver.commit(cwd, "Update café notes", "Résumé", {
          stage: { filePaths: status.workingTree.files.map((file) => file.path) },
        });
        assert.equal(
          yield* git(cwd, ["log", "-1", "--encoding=UTF-8", "--format=%B"]),
          "Update café notes\n\nRésumé",
        );
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("commits selected files from a nested project directory", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        // A root basename ending in whitespace catches a root lookup that trims Git's output.
        const cwd = path.join(yield* makeTmpDir(), "repo ");
        yield* (yield* FileSystem.FileSystem).makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add nested file"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\ntwo\n");
        yield* writeTextFile(cwd, "nested/new.txt", "new\n");
        yield* writeTextFile(cwd, "README.md", "# test\nleft out\n");
        const nestedCwd = path.join(cwd, "nested");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(nestedCwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "nested/new.txt", insertions: 0, deletions: 0 },
          { path: "nested/tracked.txt", insertions: 1, deletions: 0 },
          { path: "README.md", insertions: 1, deletions: 0 },
        ]);
        // The root is what the paths above are relative to, not the nested cwd, and it keeps
        // the trailing space so the resolved editor target is the file that exists.
        assert.equal(status.workingTree.rootPath, NodeFS.realpathSync.native(cwd));
        assert.equal(
          NodeFS.existsSync(path.join(status.workingTree.rootPath!, "nested", "new.txt")),
          true,
        );
        yield* driver.commit(nestedCwd, "Commit nested selection", "", {
          stage: { filePaths: ["nested/new.txt", "nested/tracked.txt"] },
        });
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "M README.md");
      }),
    );

    it.effect("reports the linked worktree as the root of a nested directory in it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const worktreePath = yield* makeTmpDir("git-vcs-driver-linked-");
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add nested file"]);
        yield* git(cwd, ["worktree", "add", "-b", "feature/linked", worktreePath]);
        yield* writeTextFile(worktreePath, "nested/tracked.txt", "one\ntwo\n");
        yield* writeTextFile(worktreePath, "nested/new.txt", "new\n");
        const nestedCwd = (yield* Path.Path).join(worktreePath, "nested");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(nestedCwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "nested/new.txt", insertions: 0, deletions: 0 },
          { path: "nested/tracked.txt", insertions: 1, deletions: 0 },
        ]);
        assert.equal(
          NodeFS.realpathSync.native(status.workingTree.rootPath!),
          NodeFS.realpathSync.native(worktreePath),
        );
      }),
    );

    it.effect("reports default-branch delta separately from upstream delta", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature/synced"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);
        yield* git(cwd, ["push", "-u", "origin", "feature/synced"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasUpstream, true);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
      }),
    );

    it.effect("distinguishes actual branches named like Git's porcelain markers", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const branch = () =>
          driver
            .statusDetailsLocal(cwd, { includeDivergence: false, includeNumstat: false })
            .pipe(Effect.map((status) => status.branch));

        assert.equal(yield* branch(), initialBranch);
        for (const name of ["(detached)", "(unknown)"]) {
          yield* git(cwd, ["switch", "-c", name]);
          assert.equal(yield* branch(), name);
        }
        yield* git(cwd, ["switch", "--detach"]);
        assert.equal(yield* branch(), null);
        // This is the HEAD Git writes before a clone has checked out a branch.
        yield* writeTextFile(cwd, ".git/HEAD", "ref: refs/heads/.invalid\n");
        assert.equal(yield* branch(), null);
      }),
    );

    it.effect("reports status on unborn HEAD without failing or dropping its upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);

        const status = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });

        assert.equal(status.isRepo, true);
        assert.equal(status.branch, initialBranch);
        assert.equal(status.hasUpstream, false);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);

        const seed = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(seed);
        yield* git(remote, ["init", "--bare"]);
        yield* git(seed, ["push", remote, `HEAD:refs/heads/${initialBranch}`]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["config", `branch.${initialBranch}.remote`, "origin"]);
        yield* git(cwd, ["config", `branch.${initialBranch}.merge`, `refs/heads/${initialBranch}`]);
        assert.equal((yield* driver.statusDetailsLocal(cwd)).hasUpstream, true);
      }),
    );

    it.effect("polling an unborn branch keeps the upstream the full remote read reports", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);
        const seed = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(seed);
        yield* git(remote, ["init", "--bare"]);
        yield* git(seed, ["push", remote, `HEAD:refs/heads/${initialBranch}`]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["config", `branch.${initialBranch}.remote`, "origin"]);
        yield* git(cwd, ["config", `branch.${initialBranch}.merge`, `refs/heads/${initialBranch}`]);

        const remoteStatus = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        const poll = yield* driver.readStatusPoll(cwd, initialBranch, false);

        assert.equal(remoteStatus.hasUpstream, true);
        assert.equal(remoteStatus.upstreamRef, `origin/${initialBranch}`);
        assert.equal(remoteStatus.aheadCount, 0);
        assert.equal(remoteStatus.behindCount, 0);
        // A null poll falls back to the full read. A poll result must not contradict it.
        if (poll !== null) {
          assert.equal(poll.details.hasUpstream, remoteStatus.hasUpstream);
          assert.equal(poll.details.upstreamRef, remoteStatus.upstreamRef);
          assert.equal(poll.details.aheadCount, remoteStatus.aheadCount);
          assert.equal(poll.details.behindCount, remoteStatus.behindCount);
        }
      }),
    );

    it.effect("reports no branch while a clone has not checked out HEAD yet", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        // `git clone` points HEAD here until checkout; status then prints `branch.head (unknown)`.
        yield* (yield* FileSystem.FileSystem).writeFileString(
          NodePath.join(cwd, ".git", "HEAD"),
          "ref: refs/heads/.invalid\n",
        );

        assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, null);
      }),
    );

    it.effect("records no failed span reading status of a repository without a remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const traced = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            spans.length = 0;
            const exit = yield* effect.pipe(Effect.withTracer(tracer), Effect.exit);
            const failedSpans = spans.flatMap((span) =>
              span.status._tag === "Ended" && Exit.isFailure(span.status.exit) ? [span.name] : [],
            );
            return { exit, failedSpans };
          });

        const status = yield* traced(driver.statusDetailsRemote(cwd));
        assert.isTrue(Exit.isSuccess(status.exit));
        assert.deepStrictEqual(status.failedSpans, []);

        // A caller that needs a remote still fails, in its own span.
        const fetch = yield* traced(driver.fetchRefCommit({ cwd, ref: "refs/pull/1/head" }));
        assert.include(
          Exit.isFailure(fetch.exit) ? Cause.pretty(fetch.exit.cause) : "",
          "No git remote is configured for this repository.",
        );
        assert.deepStrictEqual(fetch.failedSpans, ["GitVcsDriver.fetchRefCommit"]);
      }),
    );

    it.effect("can read cached remote divergence without fetching upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);

        yield* git(updater, ["clone", remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch, `${initialBranch}:review-target`]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const remoteRefNames = Effect.map(
          driver.listRefs({ cwd, refKind: "remote", query: "review-target" }),
          ({ refs }) => refs.map((ref) => ref.name),
        );
        assert.deepEqual(yield* remoteRefNames, []);
        yield* git(cwd, [
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          `refs/remotes/origin/${initialBranch}`,
        ]);
        const linked = yield* makeTmpDir();
        yield* git(cwd, ["worktree", "add", "-b", "feature", linked]);
        const observed = yield* driver.readStatusPoll(linked, "feature", false);
        if (observed === null) return assert.fail("Expected poll inputs for the linked worktree");
        assert.equal(yield* observed.inputStampAfterLookup, observed.inputStamp);
        const cachedStatus = yield* driver.statusDetailsRemote(cwd, {
          refreshUpstream: false,
        });
        const refreshedStatus = yield* driver.statusDetailsRemote(cwd);

        assert.equal(cachedStatus.behindCount, 0);
        assert.equal(refreshedStatus.behindCount, 1);
        assert.deepEqual(yield* remoteRefNames, ["origin/review-target"]);
        const fresh = yield* driver.readStatusPoll(linked, "feature", false);
        if (fresh === null) return assert.fail("Expected poll inputs after the fetch");
        assert.notEqual(fresh.inputStamp, observed.inputStamp);
        assert.equal(yield* observed.inputStampAfterLookup, fresh.inputStamp);
        assert.notEqual(fresh.refsGeneration, observed.refsGeneration);

        yield* TestClock.adjust("16 seconds");
        yield* driver.statusDetailsRemote(cwd);
        const unchanged = yield* driver.readStatusPoll(linked, "feature", false);
        assert.equal(unchanged?.refsGeneration, fresh.refsGeneration);
      }),
    );

    it.effect("a ref snapshot detects which branches are checked out in other worktrees", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const worktree = (yield* Path.Path).join(cwd, "linked checkout");
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "feature"]);
        yield* git(cwd, ["branch", "same-commit"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const snapshot = driver.readRefSnapshot(cwd);
        const initial = yield* snapshot;
        assert.isNotNull(initial);

        yield* git(cwd, ["worktree", "add", "--detach", worktree]);
        assert.equal(yield* snapshot, initial);
        yield* git(worktree, ["checkout", "feature"]);
        const attached = yield* snapshot;
        assert.isNotNull(attached);
        assert.notEqual(attached, initial);
        assert.equal(yield* snapshot, attached);
        yield* git(worktree, ["checkout", "same-commit"]);
        const switched = yield* snapshot;
        assert.isNotNull(switched);
        assert.notEqual(switched, attached);
        assert.notEqual(switched, initial);
        yield* git(cwd, ["worktree", "remove", worktree]);
        assert.equal(yield* snapshot, initial);
      }),
    );

    it.effect.each([{ reftable: false }, { reftable: gitHasReftable }])(
      "scopes linked worktree poll inputs and matches Git after ref moves (reftable: $reftable)",
      ({ reftable }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const linked = yield* makeTmpDir();
          const sibling = yield* makeTmpDir();
          yield* commitInitialRepo(cwd, [
            "--initial-branch=main",
            ...(reftable ? ["--ref-format=reftable"] : []),
          ]);
          yield* git(cwd, ["remote", "add", "origin", cwd]);
          const initial = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "next"]);
          const next = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/main", initial]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/trunk", next]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/feature", initial]);
          yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
          yield* git(cwd, ["worktree", "add", "-b", "feature", linked, next]);
          yield* git(cwd, ["worktree", "add", "-b", "sibling", sibling, initial]);
          yield* git(linked, ["branch", "--set-upstream-to=origin/feature"]);
          yield* git(cwd, ["config", "extensions.worktreeConfig", "true"]);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readPoll = Effect.fnUntraced(function* () {
            const head = yield* driver.execute({
              operation: "GitVcsDriver.test.head",
              cwd: linked,
              args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
              allowNonZeroExit: true,
            });
            const branch = head.exitCode === 0 ? head.stdout.trim() : null;
            const poll = yield* driver.readStatusPoll(linked, branch, false);
            if (poll === null) return assert.fail("Expected a bounded poll read");
            const defaultRef = yield* git(linked, [
              "rev-parse",
              "--verify",
              "--symbolic-full-name",
              "refs/remotes/origin/HEAD",
            ]);
            const upstream = yield* driver.execute({
              operation: "GitVcsDriver.test.upstream",
              cwd: linked,
              args: ["rev-parse", "--symbolic-full-name", "@{upstream}"],
              allowNonZeroExit: true,
            });
            const hasUpstream = upstream.exitCode === 0;
            const configured = yield* driver.execute({
              operation: "GitVcsDriver.test.base",
              cwd: linked,
              args: ["config", "--get", "branch.feature.t2-merge-base-ref"],
              allowNonZeroExit: true,
            });
            const base = configured.exitCode === 0 ? configured.stdout.trim() : defaultRef;
            const aheadOfBase =
              branch === null
                ? 0
                : Number(yield* git(linked, ["rev-list", "--count", `${base}..HEAD`]));
            const [ahead = 0, behind = 0] = hasUpstream
              ? (yield* git(linked, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]))
                  .split(/\s+/)
                  .map(Number)
              : [aheadOfBase, 0];
            assert.deepStrictEqual(poll.details, {
              isRepo: true,
              branch,
              defaultBranch: defaultRef.replace("refs/remotes/origin/", ""),
              hasPrimaryRemote: true,
              isDefaultBranch: false,
              upstreamRef: hasUpstream
                ? upstream.stdout.trim().replace(/^refs\/remotes\//, "")
                : null,
              hasUpstream,
              aheadCount: ahead,
              behindCount: behind,
              aheadOfDefaultCount: aheadOfBase,
            });
            return poll.inputStamp;
          });

          let snapshot = yield* readPoll();
          const digest = yield* driver.readRefSnapshot(linked);
          yield* git(cwd, ["update-ref", "refs/t3/checkpoints/thread/turn", next]);
          assert.notEqual(yield* driver.readRefSnapshot(linked), digest);
          assert.equal(yield* readPoll(), snapshot);
          assert.notEqual(
            (yield* driver.readStatusPoll(sibling, "sibling", false))?.inputStamp,
            snapshot,
          );

          yield* git(sibling, ["update-ref", "refs/heads/sibling", next]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/unrelated", next]);
          yield* git(cwd, ["pack-refs", "--all"]);
          assert.equal(yield* readPoll(), snapshot);
          // Divergence comes from the poll itself; readPoll checks it against Git.
          yield* git(cwd, ["update-ref", "refs/remotes/origin/feature", next]);
          snapshot = yield* readPoll();

          yield* git(cwd, [
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/trunk",
          ]);
          const movedHead = yield* readPoll();
          assert.notEqual(movedHead, snapshot);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/trunk", initial]);
          const movedBase = yield* readPoll();
          assert.notEqual(movedBase, movedHead);
          yield* git(linked, [
            "config",
            "--worktree",
            "branch.feature.t2-merge-base-ref",
            "refs/remotes/origin/main",
          ]);
          const configuredBase = yield* readPoll();
          assert.notEqual(configuredBase, movedBase);
          assert.equal(
            (yield* driver.statusDetailsLocal(linked, { includeBranchChanges: true })).branchChanges
              ?.baseRef,
            "origin/main",
          );
          yield* git(linked, ["branch", "--unset-upstream"]);
          yield* readPoll();
          yield* git(linked, ["checkout", "--detach", "HEAD"]);
          const detached = yield* readPoll();
          assert.notEqual(detached, configuredBase);
          yield* git(linked, ["checkout", "feature"]);
          assert.notEqual(yield* readPoll(), detached);

          yield* git(cwd, ["branch", "local-base", initial]);
          const localWorktree = yield* makeTmpDir();
          yield* driver.createWorktree({
            cwd,
            path: localWorktree,
            refName: "refs/heads/local-base",
            baseRefName: "refs/heads/local-base",
            newRefName: "local-feature",
          });
          assert.equal(
            yield* git(localWorktree, ["config", "--get", "branch.local-feature.t2-merge-base"]),
            "local-base",
          );
          yield* git(localWorktree, ["commit", "--allow-empty", "-m", "local feature"]);
          const pollLocal = driver.readStatusPoll(localWorktree, "local-feature", false);
          const local = yield* pollLocal;
          assert.isNotNull(local);
          assert.equal(local?.details.aheadCount, 1);
          yield* git(cwd, ["update-ref", "refs/t3/checkpoints/thread/unrelated", initial]);
          assert.equal((yield* pollLocal)?.inputStamp, local?.inputStamp);
          const featureHead = yield* git(localWorktree, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", "refs/heads/local-base", featureHead]);
          const advanced = yield* pollLocal;
          assert.isNotNull(advanced);
          assert.notEqual(advanced?.inputStamp, local?.inputStamp);
          assert.equal(advanced?.details.aheadCount, 0);
        }),
    );

    it.effect("uses Git's exact fallback ref lookup for differently cased loose refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* commitInitialRepo(cwd, ["--initial-branch=Main"]);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "feature work"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const poll = driver.readStatusPoll(cwd, "feature", false);
        const before = yield* poll;
        assert.isNotNull(before);
        const direct = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        assert.deepStrictEqual(before?.details, direct);
        yield* git(cwd, ["update-ref", "refs/heads/Main", "HEAD"]);
        const after = yield* poll;
        assert.isNotNull(after);
        assert.deepStrictEqual(
          after?.details,
          yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false }),
        );
        // With loose refs, the filesystem decides whether Main also resolves as main.
        if (direct.aheadCount > 0) assert.notEqual(after?.inputStamp, before?.inputStamp);
      }),
    );

    it.effect("polls an unborn worktree and declines unproven ref dependencies", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init", "--initial-branch=main"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const poll = driver.readStatusPoll(cwd, "main", false);
        const unborn = yield* poll;
        assert.isNotNull(unborn);
        assert.equal((yield* poll)?.inputStamp, unborn?.inputStamp);
        assert.equal(unborn?.details.branch, "main");
        assert.isFalse(unborn?.details.hasUpstream);
        yield* commitInitialRepo(cwd);
        const born = yield* poll;
        assert.isNotNull(born);
        assert.notEqual(born?.inputStamp, unborn?.inputStamp);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "replacement"]);
        yield* git(cwd, ["replace", "HEAD^", "HEAD"]);
        assert.isNull(yield* poll);
      }),
    );

    it.effect("a ref snapshot detects branch identity, ref and ancestry changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(updater, ["clone", remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const snapshot = driver.readRefSnapshot(cwd);

        // Newer Git can create origin/HEAD on the first fetch.
        yield* git(cwd, ["fetch", "origin"]);
        const initial = yield* snapshot;
        assert.isNotNull(initial);
        const traced = yield* snapshot.pipe(
          Effect.provideService(HostProcess.Environment, {
            ...(yield* HostProcess.Environment),
            GIT_TRACE: "1",
            GIT_TRACE_SETUP: "1",
            GIT_TRACE_PERFORMANCE: "1",
            GIT_TRACE_REFS: "1",
            GIT_TRACE_BARE: "1",
            GIT_TRACE2: "1",
            GIT_TRACE2_BRIEF: "1",
            GIT_TRACE2_PERF: "1",
            GIT_TRACE2_PERF_BRIEF: "1",
            GIT_TRACE2_EVENT: "1",
          }),
        );
        assert.equal(traced, initial);
        yield* git(cwd, ["update-ref", "refs/t3/orchestration-v2/checkpoints/thread/turn", "HEAD"]);
        assert.equal(yield* snapshot, initial);
        yield* git(cwd, ["fetch", "origin"]);
        assert.equal(yield* snapshot, initial);

        yield* git(cwd, ["branch", "same-commit"]);
        const beforeCheckout = yield* snapshot;
        assert.notEqual(beforeCheckout, initial);
        const refsBeforeCheckout = yield* git(cwd, ["show-ref", "--head"]);
        yield* git(cwd, ["checkout", "same-commit"]);
        assert.equal(yield* git(cwd, ["show-ref", "--head"]), refsBeforeCheckout);
        const afterCheckout = yield* snapshot;
        assert.isNotNull(afterCheckout);
        assert.notEqual(afterCheckout, beforeCheckout);
        yield* git(cwd, ["checkout", "--detach"]);
        assert.equal(yield* git(cwd, ["show-ref", "--head"]), refsBeforeCheckout);
        const detached = yield* snapshot;
        assert.isNotNull(detached);
        assert.notEqual(detached, beforeCheckout);
        assert.notEqual(detached, afterCheckout);
        assert.equal(yield* snapshot, detached);
        yield* git(cwd, ["checkout", initialBranch]);
        assert.equal(yield* snapshot, beforeCheckout);
        yield* git(cwd, ["branch", "-d", "same-commit"]);

        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch]);
        assert.equal(yield* snapshot, initial);
        yield* git(cwd, ["fetch", "origin"]);
        const fetched = yield* snapshot;
        assert.notEqual(fetched, initial);

        const shallow = yield* makeTmpDir("git-vcs-driver-shallow-");
        yield* git(shallow, ["clone", "--depth=1", NodeURL.pathToFileURL(remote).href, "."]);
        const shallowRefs = yield* git(shallow, ["show-ref", "--head"]);
        const shallowSnapshot = yield* driver.readRefSnapshot(shallow);
        assert.isNotNull(shallowSnapshot);
        const shallowBranch = yield* git(shallow, ["symbolic-ref", "--short", "HEAD"]);
        const shallowInputs = yield* driver.readStatusPoll(shallow, shallowBranch, false);
        assert.isNotNull(shallowInputs);
        const shallowWorktree = yield* makeTmpDir("git-vcs-driver-shallow-worktree-");
        yield* git(shallow, ["worktree", "add", "--detach", shallowWorktree]);
        const worktreeSnapshot = yield* driver.readRefSnapshot(shallowWorktree);
        assert.isNotNull(worktreeSnapshot);
        const worktreeInputs = yield* driver.readStatusPoll(shallowWorktree, null, false);
        assert.isNotNull(worktreeInputs);
        yield* git(shallow, ["fetch", "--unshallow", "origin"]);
        assert.equal(yield* git(shallow, ["show-ref", "--head"]), shallowRefs);
        const unshallowSnapshot = yield* driver.readRefSnapshot(shallow);
        const unshallowWorktreeSnapshot = yield* driver.readRefSnapshot(shallowWorktree);
        assert.isNotNull(unshallowSnapshot);
        assert.isNotNull(unshallowWorktreeSnapshot);
        assert.notEqual(unshallowSnapshot, shallowSnapshot);
        assert.notEqual(unshallowWorktreeSnapshot, worktreeSnapshot);
        const deepened = yield* driver.readStatusPoll(shallow, shallowBranch, false);
        const deepenedWorktree = yield* driver.readStatusPoll(shallowWorktree, null, false);
        assert.isNotNull(deepened);
        assert.isNotNull(deepenedWorktree);
        assert.notEqual(deepened?.inputStamp, shallowInputs?.inputStamp);
        assert.notEqual(deepenedWorktree?.inputStamp, worktreeInputs?.inputStamp);

        // Remotes are derived from `git config --list -z` without spawning `git remote`.
        const remoteConfigRepo = yield* makeTmpDir("git-vcs-driver-remote-config-");
        yield* git(remoteConfigRepo, ["init", "-b", "main"]);
        yield* git(remoteConfigRepo, ["config", "user.email", "test@example.com"]);
        yield* git(remoteConfigRepo, ["config", "user.name", "Test"]);
        yield* git(remoteConfigRepo, ["commit", "--allow-empty", "-m", "init"]);
        yield* git(remoteConfigRepo, ["config", "remote.pushDefault", "origin"]);
        const spanNames: Array<string> = [];
        const recordSpans = Tracer.make({
          span: (options) => {
            spanNames.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
        const noRemotePoll = yield* driver
          .readStatusPoll(remoteConfigRepo, "main", false)
          .pipe(Effect.withTracer(recordSpans));
        assert.isNotNull(noRemotePoll);
        assert.isFalse(noRemotePoll!.details.hasPrimaryRemote);
        assert.notInclude(spanNames, "GitVcsDriver.listRemoteNames");
        yield* git(remoteConfigRepo, [
          "remote",
          "add",
          "my.remote",
          NodeURL.pathToFileURL(remote).href,
        ]);
        const withRemotePoll = yield* driver
          .readStatusPoll(remoteConfigRepo, "main", false)
          .pipe(Effect.withTracer(recordSpans));
        assert.isNotNull(withRemotePoll);
        assert.isTrue(withRemotePoll!.details.hasPrimaryRemote);
        assert.notEqual(withRemotePoll!.inputStamp, noRemotePoll!.inputStamp);
        assert.notInclude(spanNames, "GitVcsDriver.listRemoteNames");

        yield* git(cwd, ["checkout", "--detach"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "detached"]);
        assert.notEqual(yield* snapshot, fetched);

        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* driver.execute({
          operation: "GitVcsDriver.test.git",
          cwd,
          args: ["update-ref", "--stdin"],
          stdin: Array.from(
            { length: 16_000 },
            (_, index) => `create refs/heads/snapshot-${String(index).padStart(5, "0")} ${head}\n`,
          ).join(""),
        });
        yield* git(cwd, ["pack-refs", "--all"]);
        const large = yield* snapshot;
        assert.isNotNull(large);
        assert.isAbove(Buffer.byteLength(large ?? "", "utf8"), 1_000_000);
        assert.equal(yield* snapshot, large);
        yield* git(cwd, ["update-ref", "refs/heads/snapshot-00000", "HEAD~1"]);
        assert.notEqual(yield* snapshot, large);

        assert.isNull(yield* driver.readRefSnapshot(yield* makeTmpDir()));
      }),
    );
    it.effect("returns refreshed upstream status while repacking fetched objects", (ctx) =>
      Effect.gen(function* () {
        if (!gitAtLeast(41))
          return ctx.skip("Needs Git 2.41 or later for a safe geometric repack.");
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        // A fetch of 100 objects or more leaves a pack, as each of these commits does.
        const pileUpPacks = Effect.forEach(Array.from({ length: 51 }), () =>
          git(cwd, ["commit", "--allow-empty", "-m", "fetched"]).pipe(
            Effect.andThen(git(cwd, ["repack", "-d", "-q"])),
          ),
        );
        const packCount = git(cwd, ["count-objects", "-v"]).pipe(
          Effect.map((stdout) => Number(stdout.match(/^packs: (\d+)$/m)?.[1])),
        );
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const repackStarted = yield* Deferred.make<void>();
        const releaseRepack = yield* Deferred.make<void>();
        const repackExits = yield* Queue.unbounded<number>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              !ChildProcess.isStandardCommand(command) ||
              !command.args.includes("--geometric=2")
            ) {
              return yield* delegate.spawn(command);
            }
            yield* Deferred.succeed(repackStarted, undefined);
            yield* Deferred.await(releaseRepack);
            const handle = yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(Effect.tap((code) => Queue.offer(repackExits, code))),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* pileUpPacks;
        yield* git(cwd, ["push", "origin", "HEAD"]);
        yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
        yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);

        const status = yield* driver.statusDetailsRemote(cwd).pipe(Effect.forkChild);
        yield* Deferred.await(repackStarted);
        assert.equal((yield* Fiber.join(status)).behindCount, 1);
        yield* Deferred.succeed(releaseRepack, undefined);
        assert.equal(yield* Queue.take(repackExits), 0);
        assert.isAtMost(yield* packCount, 2);

        // A repack that cannot get under the limit must not run again on every poll.
        yield* pileUpPacks;
        yield* TestClock.adjust("1 minute");
        yield* driver.statusDetailsRemote(cwd);
        assert.isAtLeast(yield* packCount, 51);
        yield* TestClock.adjust("1 hour");
        yield* driver.statusDetailsRemote(cwd);
        assert.equal(yield* Queue.take(repackExits), 0);
        assert.isAtMost(yield* packCount, 2);
        yield* git(cwd, ["fsck", "--strict"]);
      }),
    );


    it.effect.each([
      { fetch: "statusDetailsRemote" },
      // Storage cleanup's merge check fetches the default branch on every sweep.
      { fetch: "fetchRemoteTrackingBranch" },
      // Startup pulls each project's default branch.
      { fetch: "pullCurrentBranch" },
    ] as const)("does not start Git auto-maintenance from $fetch", ({ fetch }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["repack", "-d"]);
        yield* writeTextFile(cwd, "second.txt", "second\n");
        yield* git(cwd, ["add", "second.txt"]);
        yield* git(cwd, ["commit", "-m", "second commit"]);
        yield* git(cwd, ["push"]);
        yield* git(cwd, ["repack", "-d"]);
        yield* git(cwd, ["config", "gc.autoPackLimit", "1"]);
        yield* git(cwd, ["config", "gc.autoDetach", "false"]);
        yield* git(cwd, ["config", "maintenance.autoDetach", "false"]);
        // The test template's global config turns auto-maintenance off.
        yield* git(cwd, ["config", "maintenance.auto", "true"]);
        const packCount = git(cwd, ["count-objects", "-v"]).pipe(
          Effect.map((stdout) => stdout.match(/^packs: (\d+)$/m)?.[1]),
        );
        assert.equal(yield* packCount, "2");

        const driver = yield* GitVcsDriver.GitVcsDriver;
        if (fetch === "statusDetailsRemote") yield* driver.statusDetailsRemote(cwd);
        else if (fetch === "pullCurrentBranch") yield* driver.pullCurrentBranch(cwd);
        else
          yield* driver.fetchRemoteTrackingBranch({
            cwd,
            remoteName: "origin",
            remoteBranch: initialBranch,
          });

        assert.equal(yield* packCount, "2");
      }),
    );

    // regression: #63378 the background index named a running repack's temporary pack
    it.effect("indexes a partial clone's packs without a running repack's temporary pack", (ctx) =>
      Effect.gen(function* () {
        if (!gitAtLeast(41) || gitAtLeast(53))
          return ctx.skip("Only Git 2.41 to 2.52 indexes a partial clone's packs.");
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* Effect.forEach(Array.from({ length: 51 }), () =>
          git(cwd, ["commit", "--allow-empty", "-m", "fetched"]).pipe(
            Effect.andThen(git(cwd, ["repack", "-d", "-q"])),
          ),
        );
        yield* git(cwd, ["push", "origin", "HEAD"]);
        yield* git(cwd, ["config", "remote.origin.promisor", "true"]);

        // `git repack` names its output this way until every pack is written.
        const packDir = NodePath.join(cwd, ".git", "objects", "pack");
        const finished = NodeFS.readdirSync(packDir).find((name) => name.endsWith(".pack"))!;
        const temporary = [".pack", ".idx"].map((extension) => {
          const target = NodePath.join(packDir, `.tmp-1-${finished.replace(".pack", extension)}`);
          NodeFS.copyFileSync(NodePath.join(packDir, finished.replace(".pack", extension)), target);
          return target;
        });

        const maintained = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            if (options.name !== "GitVcsDriver.repackFetchedObjects") return span;
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              Deferred.doneUnsafe(maintained, Effect.void);
            };
            return span;
          },
        });
        const driver = yield* makeGitVcsDriverCore();
        yield* driver.statusDetailsRemote(cwd).pipe(Effect.withTracer(tracer));
        yield* Deferred.await(maintained);

        // The repack fails, and Git deletes its temporary pack.
        for (const file of temporary) NodeFS.rmSync(file);
        yield* git(cwd, ["multi-pack-index", "verify"]);
      }),
    );

    // regression: #56907 a server protected at a low OOM score handed it to its background repack
    it.effect(
      "runs the background repack no more protected from the OOM killer than an agent",
      (ctx) =>
        Effect.gen(function* () {
          if ((yield* HostProcess.Platform) !== "linux") return ctx.skip("Linux OOM scores only.");
          if (!gitAtLeast(41))
            return ctx.skip("Needs Git 2.41 or later for a safe geometric repack.");
          const ownScore = Number(NodeFS.readFileSync("/proc/self/oom_score_adj", "utf8"));
          if (ownScore >= AGENT_OOM_SCORE_ADJ)
            return ctx.skip("Inheriting this process's score would already pass.");
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          yield* Effect.forEach(Array.from({ length: 51 }), () =>
            git(cwd, ["commit", "--allow-empty", "-m", "fetched"]).pipe(
              Effect.andThen(git(cwd, ["repack", "-d", "-q"])),
            ),
          );
          yield* git(cwd, ["push", "origin", "HEAD"]);
          yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
          yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);

          // Records the score the repack's Git runs at; exec keeps it.
          const env = yield* HostProcess.Environment;
          const realGit = (env.PATH ?? "")
            .split(NodePath.delimiter)
            .map((directory) => NodePath.join(directory, "git"))
            .find((candidate) => NodeFS.existsSync(candidate));
          assert.isDefined(realGit);
          const bin = yield* makeTmpDir("git-oom-score-");
          const scoreFile = NodePath.join(bin, "repack-score");
          NodeFS.writeFileSync(
            NodePath.join(bin, "git"),
            `#!/bin/sh\ncase " $* " in *" repack "*) cat /proc/$$/oom_score_adj > '${scoreFile}';; esac\nexec '${realGit}' "$@"\n`,
            { mode: 0o755 },
          );
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const repackExits = yield* Queue.unbounded<number>();
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const handle = yield* delegate.spawn(command);
              if (
                !ChildProcess.isStandardCommand(command) ||
                !command.args.some(
                  (arg) => typeof arg === "string" && arg.includes("--geometric=2"),
                )
              ) {
                return handle;
              }
              return ChildProcessSpawner.makeHandle({
                ...handle,
                exitCode: handle.exitCode.pipe(
                  Effect.tap((code) => Queue.offer(repackExits, code)),
                ),
              });
            }),
          );
          const shimmedGit = Effect.provideService(HostProcess.Environment, {
            ...env,
            PATH: `${bin}${NodePath.delimiter}${env.PATH}`,
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            shimmedGit,
          );

          yield* driver.statusDetailsRemote(cwd).pipe(shimmedGit);
          assert.equal(yield* Queue.take(repackExits), 0);
          assert.isAtLeast(Number(NodeFS.readFileSync(scoreFile, "utf8")), AGENT_OOM_SCORE_ADJ);
        }),
    );

    it.effect("leaves FETCH_HEAD to the user's own pulls in background upstream fetches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);

        yield* git(updater, ["clone", remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch]);
        const fetchHeadPath = (yield* Path.Path).join(cwd, ".git", "FETCH_HEAD");
        assert.equal(NodeFS.existsSync(fetchHeadPath), false);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(status.behindCount, 1);
        assert.equal(
          NodeFS.existsSync(fetchHeadPath),
          false,
          "background status fetch wrote .git/FETCH_HEAD, which an overlapping `git pull` merges from",
        );
      }),
    );

    // Cutting a transfer short takes a shell `upload-pack` wrapper.
    describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "background upstream fetch objects",
      () => {
        it.effect.each([
          { transfer: "cut short", unpackLimit: "1", behindCount: 0 },
          { transfer: "complete as a pack", unpackLimit: "1", behindCount: 1 },
          { transfer: "complete as loose objects", unpackLimit: "100", behindCount: 1 },
          { transfer: "followed by a push", unpackLimit: "100", behindCount: 1 },
        ] as const)(
          "leaves only finished objects after a background upstream fetch that is $transfer",
          ({ transfer, unpackLimit, behindCount }) =>
            Effect.gen(function* () {
              const path = yield* Path.Path;
              const cwd = yield* makeTmpDir();
              const remote = yield* makeTmpDir("git-vcs-driver-remote-");
              const updater = yield* makeTmpDir("git-vcs-driver-updater-");
              const { initialBranch } = yield* initRepoWithCommit(cwd);
              yield* git(remote, ["init", "--bare"]);
              yield* git(cwd, ["remote", "add", "origin", remote]);
              yield* git(cwd, ["push", "-u", "origin", initialBranch]);

              yield* git(updater, ["clone", remote, "."]);
              yield* git(updater, ["config", "user.email", "test@test.com"]);
              yield* git(updater, ["config", "user.name", "Test"]);
              const incompressible = new Uint8Array(150_000);
              for (let index = 0, state = 1; index < incompressible.length; index++) {
                state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
                incompressible[index] = state >>> 16;
              }
              NodeFS.writeFileSync(path.join(updater, "remote.bin"), incompressible);
              yield* git(updater, ["add", "remote.bin"]);
              yield* git(updater, ["commit", "-m", "remote commit"]);
              yield* git(updater, ["push", "origin", initialBranch]);
              NodeFS.writeFileSync(path.join(updater, "pushed.bin"), incompressible.reverse());
              yield* git(updater, ["add", "pushed.bin"]);
              yield* git(updater, ["commit", "-m", "pushed between connections"]);
              yield* git(updater, ["push", "origin", "HEAD:refs/pending/push"]);

              // The first transfer is whole and the branch may move right after it. The refs move
              // to what was downloaded and must not point at the push: nothing has put those
              // objects in the repository.
              const served = path.join(remote, "served");
              if (transfer === "cut short") NodeFS.writeFileSync(served, "");
              const push =
                transfer === "followed by a push"
                  ? `git --git-dir='${remote}' update-ref refs/heads/${initialBranch} refs/pending/push;`
                  : "";
              const later =
                transfer === "followed by a push" ? "" : "| dd bs=1 count=50000 2>/dev/null";
              yield* git(cwd, [
                "config",
                "remote.origin.uploadpack",
                `f() { if [ -e '${served}' ]; then git upload-pack "$@" ${later}; else : > '${served}'; git upload-pack "$@"; ${push} fi; }; f`,
              ]);
              yield* git(cwd, ["config", "fetch.unpackLimit", unpackLimit]);
              const objects = path.join(cwd, ".git", "objects");
              NodeFS.writeFileSync(path.join(objects, "pack", "tmp_pack_other"), "another fetch");

              const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

              assert.equal(status.behindCount, behindCount);
              assert.deepEqual(
                [...NodeFS.readdirSync(objects), ...NodeFS.readdirSync(path.join(objects, "pack"))]
                  .filter((name) => name.startsWith("tmp_"))
                  .toSorted(),
                ["tmp_pack_other"],
              );
            }),
        );

        it.effect("prunes a branch that a nested branch of the same name replaces", () =>
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            const remote = yield* makeTmpDir("git-vcs-driver-remote-");
            const updater = yield* makeTmpDir("git-vcs-driver-updater-");
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            yield* git(remote, ["init", "--bare"]);
            yield* git(cwd, ["remote", "add", "origin", remote]);
            yield* git(cwd, ["push", "-u", "origin", initialBranch, `${initialBranch}:topic`]);
            yield* git(cwd, ["config", "fetch.prune", "true"]);

            yield* git(updater, ["clone", remote, "."]);
            yield* git(updater, ["config", "user.email", "test@test.com"]);
            yield* git(updater, ["config", "user.name", "Test"]);
            yield* writeTextFile(updater, "remote.txt", "remote\n");
            yield* git(updater, ["add", "remote.txt"]);
            yield* git(updater, ["commit", "-m", "remote commit"]);
            yield* git(updater, ["push", "origin", initialBranch, ":topic"]);
            yield* git(updater, ["push", "origin", "HEAD:refs/heads/topic/sub"]);
            const remoteTip = yield* git(updater, ["rev-parse", "HEAD"]);

            yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

            assert.equal(
              yield* git(cwd, [
                "for-each-ref",
                "--format=%(objectname) %(refname)",
                `refs/remotes/origin/${initialBranch}`,
                "refs/remotes/origin/topic",
              ]),
              `${remoteTip} refs/remotes/origin/${initialBranch}\n${remoteTip} refs/remotes/origin/topic/sub`,
            );
          }),
        );

        it.effect("catches up with a remote whose other branches move on every connection", () =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const cwd = yield* makeTmpDir();
            const remote = yield* makeTmpDir("git-vcs-driver-remote-");
            const updater = yield* makeTmpDir("git-vcs-driver-updater-");
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            yield* git(remote, ["init", "--bare"]);
            yield* git(cwd, ["remote", "add", "origin", remote]);
            yield* git(cwd, ["push", "-u", "origin", initialBranch]);

            yield* git(updater, ["clone", remote, "."]);
            yield* git(updater, ["config", "user.email", "test@test.com"]);
            yield* git(updater, ["config", "user.name", "Test"]);
            yield* writeTextFile(updater, "remote.txt", "remote\n");
            yield* git(updater, ["add", "remote.txt"]);
            yield* git(updater, ["commit", "-m", "remote commit"]);
            yield* git(updater, ["push", "origin", initialBranch]);
            const remoteTip = (yield* git(updater, ["rev-parse", "HEAD"])).trim();

            // A remote with many active branches: some branch moves after every connection.
            yield* git(cwd, [
              "config",
              "remote.origin.uploadpack",
              `f() { git upload-pack "$@"; GIT_AUTHOR_NAME=x GIT_AUTHOR_EMAIL=x GIT_COMMITTER_NAME=x GIT_COMMITTER_EMAIL=x git --git-dir='${remote}' update-ref refs/heads/busy "$(echo $$ | git --git-dir='${remote}' commit-tree ${remoteTip}^{tree})"; }; f`,
            ]);
            yield* git(cwd, ["config", "fetch.unpackLimit", "1"]);
            const packDirectory = path.join(cwd, ".git", "objects", "pack");
            const driver = yield* GitVcsDriver.GitVcsDriver;

            for (let poll = 0; poll < 3; poll++) {
              yield* driver.statusDetailsRemote(cwd);
              yield* TestClock.adjust("20 minutes");
            }

            assert.equal(
              (yield* git(cwd, ["rev-parse", `refs/remotes/origin/${initialBranch}`])).trim(),
              remoteTip,
              "the tracking ref never reached the remote's branch",
            );
            const packsHoldingRemoteCommit = yield* Effect.forEach(
              NodeFS.readdirSync(packDirectory).filter((name) => name.endsWith(".idx")),
              (index) => git(cwd, ["verify-pack", "-v", path.join(packDirectory, index)]),
            ).pipe(
              Effect.map((listings) => listings.filter((listing) => listing.includes(remoteTip))),
            );
            assert.lengthOf(
              packsHoldingRemoteCommit,
              1,
              "every poll downloaded the remote's commit again",
            );
          }),
        );
      },
    );

    it.effect.each([false, true])(
      "makes background and workspace fetches non-interactive (preserve askpass: %s)",
      (preserveAskpass) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const tempDir = yield* makeTmpDir("git-vcs-driver-ssh-env-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const sshLogPath = pathService.join(tempDir, "ssh-env.txt");
          const sshWrapperPath = yield* pathService.fromFileUrl(
            new URL("./testing/GitVcsDriverCore.fixture.sh", import.meta.url),
          );
          // Git runs GIT_SSH_COMMAND through sh, so the checkout path needs shell quoting.
          const shellQuotedSshWrapperPath = `'${sshWrapperPath.replaceAll("'", `'\\''`)}'`;

          yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repo.git"]);
          yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
          yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);

          yield* Effect.gen(function* () {
            const driver = yield* GitVcsDriver.GitVcsDriver;
            const expected = [
              "GCM_INTERACTIVE=never",
              `GIT_ASKPASS=${preserveAskpass ? "git-askpass" : ""}`,
              "GIT_TERMINAL_PROMPT=0",
              "SSH_ASKPASS=",
              "SSH_ASKPASS_REQUIRE=never",
            ];
            const readLog = fileSystem
              .readFileString(sshLogPath)
              .pipe(Effect.map((log) => log.trim().split(/\r?\n/)));

            yield* driver.statusDetails(cwd);
            assert.deepEqual(yield* readLog, expected);
            yield* fileSystem.remove(sshLogPath);

            yield* Effect.result(driver.fetchRemote({ cwd, remoteName: "origin" }));
            assert.deepEqual(yield* readLog, expected);
          }).pipe(
            Effect.provideService(HostProcess.Environment, {
              ...(yield* HostProcess.Environment),
              GIT_SSH_COMMAND: shellQuotedSshWrapperPath,
              GCM_INTERACTIVE: "always",
              GIT_ASKPASS: "git-askpass",
              GIT_TERMINAL_PROMPT: "1",
              SSH_ASKPASS: "ssh-askpass",
              SSH_ASKPASS_REQUIRE: "force",
              T2_TEST_SSH_ASKPASS_LOG: sshLogPath,
              T3CODE_GIT_PRESERVE_ASKPASS: preserveAskpass ? "1" : "0",
            }),
          );
        }),
    );

    it.effect("reuses the no-upstream fallback ahead count for default-branch delta", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature/no-upstream"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasUpstream, false);
        assert.equal(status.aheadCount, 1);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
      }),
    );

    it.effect("reports combined staged and unstaged edits to the same file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n");
        yield* git(cwd, ["add", "feature.ts"]);
        yield* git(cwd, ["commit", "-m", "add feature"]);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n// line two\n");
        yield* git(cwd, ["add", "feature.ts"]);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n// line two\n// line three\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.hasWorkingTreeChanges, true);
        const file = status.workingTree.files.find((f) => f.path === "feature.ts");
        assert.ok(file);
        assert.equal(file.insertions, 2);
        assert.equal(file.deletions, 0);
      }),
    );

    it.effect("reports net file counts from the empty tree on unborn HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* writeTextFile(cwd, "initial.ts", "// first file\n");
        yield* git(cwd, ["add", "initial.ts"]);
        yield* writeTextFile(cwd, "initial.ts", "// edited after staging\n");

        const status = yield* driver.statusDetailsLocal(cwd);

        assert.equal(status.isRepo, true);
        assert.deepStrictEqual(status.workingTree.files, [
          { path: "initial.ts", insertions: 1, deletions: 0 },
        ]);
      }),
    );
  });

  describe("refName operations", () => {
    it.effect("resolves colliding branch names before paginating the mixed ref list", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const name = "origin/topic";
        yield* git(cwd, ["remote", "add", "origin", "."]);
        yield* git(cwd, ["branch", name]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/topic", "HEAD"]);
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/topic"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        for (const { options, isRemote, totalCount } of [
          { options: {}, isRemote: false, totalCount: 1 },
          { options: { refKind: "remote" }, isRemote: true, totalCount: 1 },
          { options: { includeMatchingRemoteRefs: true }, isRemote: true, totalCount: 2 },
        ] as const) {
          const first = yield* driver.listRefs({ cwd, query: name, limit: 1, ...options });
          assert.deepEqual(
            first.refs.map((ref) => [ref.name, ref.isRemote]),
            [[name, isRemote]],
          );
          assert.equal(first.totalCount, totalCount);
          if (totalCount === 2) {
            assert.equal(first.nextCursor, 1);
            const next = yield* driver.listRefs({ cwd, query: name, cursor: 1, ...options });
            assert.deepEqual(
              next.refs.map((ref) => [ref.name, ref.isRemote]),
              [[name, false]],
            );
          } else {
            assert.isNull(first.nextCursor);
          }
        }
      }),
    );

    it.effect("lists root and upstream metadata and optionally includes matching remote refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["remote", "add", "team/upstream", remote]);
        yield* git(cwd, ["push", "team/upstream", "HEAD:refs/heads/feature/a"]);
        yield* git(cwd, ["branch", "--track", "feature/a", "team/upstream/feature/a"]);
        yield* git(cwd, ["branch", "--no-track", "local-only"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const deduplicated = yield* driver.listRefs({ cwd });
        assert.equal(
          deduplicated.refs.some((ref) => ref.name === `origin/${initialBranch}`),
          false,
        );

        const worktreePath = yield* makeTmpDir("git-vcs-driver-worktree-");
        yield* git(cwd, ["worktree", "add", worktreePath, "feature/a"]);
        yield* writeTextFile(worktreePath, "packages/app/file.txt", "nested project\n");
        const pathService = yield* Path.Path;
        const nestedCwd = pathService.join(worktreePath, "packages", "app");
        const complete = yield* driver.listRefs({
          cwd: nestedCwd,
          includeMatchingRemoteRefs: true,
        });
        const untracked = complete.refs.find((ref) => ref.name === "local-only");
        assert.ok(untracked);
        assert.equal("upstreamRef" in untracked, false);
        assert.deepEqual(decodeVcsRef(untracked), untracked);
        assert.equal(
          complete.refs.some((ref) => ref.name === initialBranch),
          true,
        );
        assert.equal(
          complete.refs.some((ref) => ref.name === `origin/${initialBranch}`),
          true,
        );

        const remoteOnly = yield* driver.listRefs({
          cwd,
          includeMatchingRemoteRefs: true,
          refKind: "remote",
          limit: 1,
        });
        assert.equal(remoteOnly.refs.length, 1);
        assert.equal(remoteOnly.refs[0]?.name, `origin/${initialBranch}`);
        assert.equal(remoteOnly.refs[0]?.isRemote, true);

        const localOnly = yield* driver.listRefs({
          cwd,
          includeMatchingRemoteRefs: true,
          refKind: "local",
        });
        assert.deepEqual(
          localOnly.refs.map((ref) => ref.isRemote),
          localOnly.refs.map(() => false),
        );
        assert.equal(localOnly.totalCount, complete.refs.filter((ref) => !ref.isRemote).length);

        const tracked = complete.refs.find((ref) => ref.name === "feature/a");
        assert.ok(tracked);
        assert.deepEqual(decodeVcsRef(tracked), {
          ...tracked,
          upstreamRef: "refs/remotes/team/upstream/feature/a",
        });
        const aliasCwd = pathService.join(cwd, "worktree-alias");
        NodeFS.symlinkSync(worktreePath, aliasCwd, "junction");
        const aliased = yield* driver.listRefs({ cwd: aliasCwd });
        const expected = [
          { ...complete, isAtRepositoryRoot: false },
          { ...aliased, isAtRepositoryRoot: true },
        ];
        assert.deepEqual([complete, aliased], expected);
        assert.deepEqual(
          [decodeVcsListRefsResult(complete), decodeVcsListRefsResult(aliased)],
          expected,
        );
      }),
    );

    it.effect.each(["trunk", "feature/memo\u3000", "\u00a0release"])(
      "marks the origin default ref %s as default when no local copy exists",
      (defaultBranch) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          yield* initRepoWithCommit(cwd);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["branch", "-M", defaultBranch]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", defaultBranch]);
          yield* git(cwd, ["remote", "set-head", "origin", defaultBranch]);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const localStatus = yield* driver.statusDetails(cwd);
          const remoteStatus = yield* driver.statusDetailsRemote(cwd);
          for (const status of [localStatus, remoteStatus]) {
            assert.equal(status.branch, defaultBranch);
            assert.equal(status.upstreamRef, `origin/${defaultBranch}`);
            assert.isTrue(status.isDefaultBranch);
          }

          yield* git(cwd, ["checkout", "-b", "feature/only-local"]);
          yield* git(cwd, ["branch", "-D", defaultBranch]);

          const refs = yield* driver.listRefs({ cwd });
          const remoteDefault = refs.refs.find((ref) => ref.name === `origin/${defaultBranch}`);
          assert.equal(remoteDefault?.isRemote, true);
          assert.equal(remoteDefault?.isDefault, true);
        }),
    );

    it.effect("preserves exact custom names and refuses collisions without a suffix", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createRef({ cwd, refName: "Julius/ABC-123" });
        const failed = yield* driver
          .renameBranch({
            cwd,
            oldBranch: initialBranch,
            newBranch: "Julius/ABC-123",
            exactName: true,
          })
          .pipe(Effect.exit);
        assert.equal(failed._tag, "Failure");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: initialBranch,
          newBranch: "Julius/ABC-124.v2",
          exactName: true,
        });
        assert.equal(renamed.branch, "Julius/ABC-124.v2");
      }),
    );

    it.effect("still names the branch after 101 earlier runs left the same name behind", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A recurring scheduled task generates the same name on every run; each run's worktree is
        // removed but its renamed branch, with no worktree and no commits of its own, stays behind.
        yield* git(cwd, ["branch", "t3/run-nightly-sync"]);
        for (let suffix = 1; suffix <= 100; suffix += 1) {
          yield* git(cwd, ["branch", `t3/run-nightly-sync-${suffix}`]);
        }
        yield* git(cwd, ["checkout", "-b", "t3/5d81e54a"]);

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "t3/5d81e54a",
          newBranch: "t3/run-nightly-sync",
        });

        assert.match(renamed.branch, /^t3\/run-nightly-sync/);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), renamed.branch);
      }),
    );

    it.effect.each(["t3", "T3"])("flattens a generated name when parent %s blocks it", (parent) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A local `t3` branch is why launches start on the flat `t3-<hex>` temporary branch.
        yield* git(cwd, ["branch", parent]);
        yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);
        yield* git(cwd, ["branch", "t3-fix-login"]);

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "t3-abcd1234",
          newBranch: "t3/fix-login",
        });

        assert.equal(renamed.branch, "t3-fix-login-1");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3-fix-login-1");
      }),
    );

    it.effect.each(["t3-fix-login/child", "T3-Fix-Login/child", "T3-FIX-LOGIN"])(
      "skips a flattened name blocked by %s",
      (occupied) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "t3"]);
          yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);
          yield* git(cwd, ["branch", occupied]);

          const renamed = yield* driver.renameBranch({
            cwd,
            oldBranch: "t3-abcd1234",
            newBranch: "t3/fix-login",
          });

          assert.equal(renamed.branch, "t3-fix-login-1");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3-fix-login-1");
        }),
    );

    it.effect("refuses exhausted automatic suffixes without changing existing branches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const oid = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* gitWithStdin(
          cwd,
          ["update-ref", "--stdin"],
          Array.from(
            { length: 101 },
            (_, index) => `create refs/heads/${index === 0 ? "topic" : `topic-${index}`} ${oid}\n`,
          ).join(""),
        );
        const result = yield* driver
          .renameBranch({ cwd, oldBranch: initialBranch, newBranch: "topic" })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result))
          assert.include(result.failure.detail, "Could not find an available branch name");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        assert.equal((yield* driver.listLocalBranchNames(cwd)).length, 102);
      }),
    );

    it.effect.each(["rename", "createWorktree"] as const)(
      "preserves a concurrent creator's branch when %s loses the atomic ref operation",
      (operation) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const expected = yield* git(cwd, [
            "commit-tree",
            "HEAD^{tree}",
            "-m",
            "concurrent winner",
          ]);
          const original = yield* GitVcsDriver.GitVcsDriver;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          let claimed = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                !claimed &&
                ChildProcess.isStandardCommand(command) &&
                command.args[0] === "branch" &&
                command.args.includes(operation === "rename" ? "-m" : "--no-track")
              ) {
                claimed = true;
                yield* original
                  .execute({
                    cwd,
                    operation: "test.concurrentCreator",
                    args: ["update-ref", "refs/heads/topic", expected, ""],
                  })
                  .pipe(Effect.orDie);
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const result = yield* (
            operation === "rename"
              ? driver
                  .renameBranch({ cwd, oldBranch: initialBranch, newBranch: "topic" })
                  .pipe(Effect.asVoid)
              : driver
                  .createWorktree({
                    cwd,
                    refName: initialBranch,
                    newRefName: "topic",
                    path: NodePath.join(cwd, "checkout"),
                  })
                  .pipe(Effect.asVoid)
          ).pipe(Effect.result);
          assert.isTrue(claimed);
          assert.isTrue(Result.isFailure(result));
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/topic"]), expected);
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        }),
    );

    it.effect.each(["untracked", "other-remote"] as const)(
      "refuses a remote switch that collides with a local branch (%s)",
      (tracking) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", remote]);
          yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/feature"]);
          yield* git(cwd, ["fetch", "upstream"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", "feature"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Local work"]);
          if (tracking === "other-remote") {
            yield* git(cwd, ["remote", "add", "origin", remote]);
            yield* git(cwd, ["fetch", "origin"]);
            yield* git(cwd, ["branch", "--set-upstream-to=origin/feature", "feature"]);
          }
          const featureHead = yield* git(cwd, ["rev-parse", "feature"]);
          const upstream = yield* git(cwd, [
            "for-each-ref",
            "--format=%(upstream)",
            "refs/heads/feature",
          ]);
          yield* git(cwd, ["checkout", initialBranch]);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "README.md", "Uncommitted work\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const result = yield* driver
            .switchRef({ cwd, refName: "upstream/feature" })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(result));
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
          assert.equal(yield* git(cwd, ["rev-parse", "feature"]), featureHead);
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(upstream)", "refs/heads/feature"]),
            upstream,
          );
          assert.equal(
            yield* (yield* FileSystem.FileSystem).readFileString(
              (yield* Path.Path).join(cwd, "README.md"),
            ),
            "Uncommitted work\n",
          );
          // Selecting the existing local branch remains an explicit, attached checkout.
          assert.equal((yield* driver.switchRef({ cwd, refName: "feature" })).refName, "feature");
          assert.equal(yield* git(cwd, ["symbolic-ref", "HEAD"]), "refs/heads/feature");
        }),
    );

    it.effect(
      "tracks the real branch name and refuses local collisions for remotes containing slashes",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const slashedRemote = yield* makeTmpDir("git-remote-slashed-");
          yield* git(slashedRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "team/origin", slashedRemote]);
          yield* git(cwd, ["push", "team/origin", "HEAD:refs/heads/feature/demo"]);
          yield* git(cwd, ["push", "team/origin", "HEAD:refs/heads/conflict"]);
          yield* git(cwd, ["fetch", "team/origin"]);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const switched = yield* driver.switchRef({ cwd, refName: "team/origin/feature/demo" });

          assert.equal(switched.refName, "feature/demo");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), "feature/demo");
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(upstream)", "refs/heads/feature/demo"]),
            "refs/remotes/team/origin/feature/demo",
          );
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads/origin"]),
            "",
          );

          yield* git(cwd, ["checkout", "--no-track", "-b", "conflict"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Local conflict work"]);
          yield* git(cwd, ["checkout", initialBranch]);

          const conflicted = yield* driver
            .switchRef({ cwd, refName: "team/origin/conflict" })
            .pipe(Effect.flip);

          assert.equal(conflicted.reason, "branch_already_exists");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads/origin"]),
            "",
          );
        }),
    );

    it.effect("rejects a missing branch without restoring a matching dirty file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "obsolete-branch", "original\n");
        yield* git(cwd, ["add", "obsolete-branch"]);
        yield* git(cwd, ["commit", "-m", "tracked file"]);
        yield* git(cwd, ["branch", "obsolete-branch"]);
        yield* git(cwd, ["branch", "-D", "obsolete-branch"]);
        yield* writeTextFile(cwd, "obsolete-branch", "uncommitted work\n");

        const result = yield* driver
          .switchRef({ cwd, refName: "obsolete-branch" })
          .pipe(Effect.result);

        assert.equal(result._tag, "Failure");
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        assert.equal(
          yield* fileSystem.readFileString(path.join(cwd, "obsolete-branch")),
          "uncommitted work\n",
        );
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
    );

    it.effect("explains how to proceed when a branch switch is blocked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "example.txt", "main\n");
        yield* git(cwd, ["add", "example.txt"]);
        yield* git(cwd, ["commit", "-m", "main example"]);
        yield* git(cwd, ["checkout", "-q", "-b", "feature"]);
        yield* writeTextFile(cwd, "example.txt", "feature\n");
        yield* writeTextFile(cwd, "added.txt", "feature\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "feature example"]);
        yield* git(cwd, ["checkout", "-q", initialBranch]);
        yield* writeTextFile(cwd, "example.txt", "uncommitted work\n");

        const readFailure = driver.switchRef({ cwd, refName: "feature" }).pipe(
          Effect.flip,
          Effect.map((error) => error.detail),
        );
        assert.match(yield* readFailure, /local changes.+commit, stash, or discard/i);

        yield* git(cwd, ["commit", "-am", "conflicting example"]);
        yield* git(cwd, ["merge", "feature"]).pipe(Effect.flip);
        assert.match(yield* readFailure, /unresolved conflicts.+finish .+ or abort/i);

        yield* git(cwd, ["merge", "--abort"]);
        yield* writeTextFile(cwd, "added.txt", "untracked work\n");
        assert.match(yield* readFailure, /untracked files/i);

        yield* writeTextFile(cwd, ".git/index.lock", "");
        assert.match(yield* readFailure, /another git operation or a stale lock/i);

        yield* (yield* FileSystem.FileSystem).remove(
          (yield* Path.Path).join(cwd, ".git/index.lock"),
        );
        yield* git(cwd, ["worktree", "add", yield* makeTmpDir("linked-"), "feature"]);
        assert.match(yield* readFailure, /another worktree/i);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
    );

    it.effect(
      "treats ref names that look like options as ref names and refuses revisions as new names",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature", "HEAD:refs/heads/-M"]);
          // Git refuses such branch names, but update-ref writes them, here tracking origin/feature.
          yield* git(cwd, ["update-ref", "refs/heads/-f", "HEAD"]);
          yield* git(cwd, ["config", "branch.-f.remote", "origin"]);
          yield* git(cwd, ["config", "branch.-f.merge", "refs/heads/feature"]);
          yield* git(cwd, ["branch", "keep"]);
          yield* writeTextFile(cwd, "README.md", "uncommitted work\n");
          // With the previous branch deleted, git would create it again for `@{-1}`.
          yield* git(cwd, ["checkout", "-q", "-b", "deleted"]);
          yield* git(cwd, ["checkout", "-q", initialBranch]);
          yield* git(cwd, ["branch", "-D", "deleted"]);
          const branches = yield* driver.listLocalBranchNames(cwd);
          const worktrees = yield* makeTmpDir("git-worktrees-");

          yield* driver.switchRef({ cwd, refName: "-f" }).pipe(Effect.flip);
          yield* driver.switchRef({ cwd, refName: "origin/feature" }).pipe(Effect.flip);
          yield* driver.createRef({ cwd, refName: "--list" }).pipe(Effect.flip);
          yield* driver.createRef({ cwd, refName: "@{-1}" }).pipe(Effect.flip);
          for (const [refName, newRefName] of [
            ["--detach", undefined],
            ["-M", undefined],
            ["-M", "renamed"],
            ["-D", "keep"],
            ["keep", "-M"],
            ["keep", "-D"],
            ["keep", "@{-1}"],
          ] as const) {
            yield* driver
              .createWorktree({
                cwd,
                path: pathService.join(worktrees, "wt"),
                refName,
                ...(newRefName ? { newRefName } : {}),
              })
              .pipe(Effect.flip);
          }

          assert.equal(
            yield* fileSystem.readFileString(pathService.join(cwd, "README.md")),
            "uncommitted work\n",
          );
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.deepEqual(yield* driver.listLocalBranchNames(cwd), branches);
          assert.isFalse(yield* fileSystem.exists(pathService.join(worktrees, "wt")));

          yield* git(cwd, ["checkout", "-q", "keep"]);
          yield* git(cwd, ["checkout", "-q", initialBranch]);
          assert.equal((yield* driver.switchRef({ cwd, refName: "-" })).refName, "keep");
          const previous = yield* driver.createWorktree({
            cwd,
            path: pathService.join(worktrees, "previous"),
            refName: "-",
          });
          assert.equal(
            yield* git(previous.worktree.path, ["branch", "--show-current"]),
            initialBranch,
          );
          const fromPrevious = yield* driver.createWorktree({
            cwd,
            path: pathService.join(worktrees, "from-previous"),
            refName: "-",
            newRefName: "from-previous",
          });
          assert.equal(
            yield* git(fromPrevious.worktree.path, ["rev-parse", "HEAD"]),
            yield* git(cwd, ["rev-parse", initialBranch]),
          );
        }),
    );
  });

  describe("worktree operations", () => {
    it.effect.each(["current", "legacy"] as const)(
      "preserves another creator's worktree on its new branch at the same path (%s)",
      (version) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const path = NodePath.join(yield* makeTmpDir("git-worktrees-"), "contested");
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const reachedAdd = yield* Deferred.make<void>();
          let paused = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("worktree") &&
                command.args.includes("add")
              ) {
                if (command.args.includes("-h")) {
                  return version === "legacy"
                    ? makeFailedHandle("usage: git worktree add [--lock]")
                    : yield* delegate.spawn(command);
                }
                if (!paused) {
                  paused = true;
                  yield* Deferred.succeed(reachedAdd, undefined);
                  return yield* Effect.never;
                }
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const creator = yield* driver
            .createWorktree({
              cwd,
              path,
              refName: initialBranch,
              newRefName: "contested",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(reachedAdd);
          yield* git(cwd, ["worktree", "add", "--", path, "contested"]);
          yield* writeTextFile(path, "owned-by-B.txt", "keep this work\n");
          yield* Fiber.interrupt(creator);
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), path);
          assert.equal(yield* git(path, ["branch", "--show-current"]), "contested");
          assert.equal(
            yield* (yield* FileSystem.FileSystem).readFileString(
              NodePath.join(path, "owned-by-B.txt"),
            ),
            "keep this work\n",
          );
          const created = yield* driver.createWorktree({
            cwd,
            path: `${path}-retry`,
            refName: initialBranch,
            newRefName: "retry",
          });
          assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), "retry");
          assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        }),
    );

    it.effect.each(["main", "linked"] as const)(
      "removes its worktree and branch when cancelled before the claim (%s)",
      (checkout) =>
        Effect.gen(function* () {
          const repo = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(repo);
          const cwd =
            checkout === "main"
              ? repo
              : NodePath.join(yield* makeTmpDir("git-linked-"), "checkout");
          if (checkout === "linked") {
            yield* git(repo, ["config", "worktree.useRelativePaths", "true"]);
            yield* git(repo, ["worktree", "add", "--detach", cwd]);
          }
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cancelled ü");
          const hookPath = path.join(repo, ".git/hooks/post-checkout");
          const connected = Promise.withResolvers<void>();
          const sockets = new Set<NodeNet.Socket>();
          const server = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeNet.createServer((socket) => {
                sockets.add(socket);
                connected.resolve();
              }),
            ),
            (server) =>
              Effect.sync(() => {
                for (const socket of sockets) socket.destroy();
                server.close();
              }),
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(0, "127.0.0.1", resolve);
              }),
          );
          const address = server.address();
          assert.isTrue(address !== null && typeof address !== "string");
          if (address === null || typeof address === "string") return;
          const gate = path.join(cwd, "hook-gate.cjs");
          yield* fs.writeFileString(
            gate,
            `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.on('connect', () => process.stderr.write('Updating files:  50% (1/1000)\\n')); s.resume();`,
          );
          yield* writeTextFile(
            repo,
            ".git/hooks/post-checkout",
            `#!/bin/sh\nexec "${process.execPath.replaceAll("\\", "/")}" "${gate.replaceAll("\\", "/")}"\n`,
          );
          yield* fs.chmod(hookPath, 0o755);
          const hookStarted = yield* Deferred.make<void>();
          let claims = 0;
          const input = {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "t2/cancel",
          };
          const worktrees = git(cwd, ["worktree", "list", "--porcelain"]);

          const cancelled = yield* driver
            .createWorktree(input, {
              progress: {
                onCheckoutProgress: ({ total }) =>
                  total === 1000 ? Deferred.succeed(hookStarted, undefined) : Effect.void,
                onWorktreeClaimed: () => Effect.sync(() => void claims++),
              },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(hookStarted);
          yield* Effect.promise(() => connected.promise);
          assert.include(yield* worktrees, worktreePath);
          yield* Fiber.interrupt(cancelled);

          assert.equal(claims, 0);
          assert.notInclude(yield* worktrees, worktreePath);
          assert.equal(yield* git(cwd, ["branch", "--list", "t2/cancel"]), "");
          assert.isFalse(yield* fs.exists(worktreePath));

          // A retry gets the same path and branch, and a claimed worktree outlives a later cancel.
          yield* fs.remove(hookPath);
          const claimed = yield* Deferred.make<void>();
          const retry = yield* driver
            .createWorktree(input, {
              progress: { onWorktreeClaimed: () => Deferred.succeed(claimed, undefined) },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(claimed);
          yield* Fiber.interrupt(retry);
          assert.include(yield* worktrees, worktreePath);
          assert.notInclude(yield* worktrees, "locked");
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t2/cancel");
        }),
    );

    it.each([
      { platform: "darwin" as const, parallelism: 2, expected: "2" },
      { platform: "darwin" as const, parallelism: 36, expected: "6" },
      { platform: "linux" as const, parallelism: 36, expected: "0" },
    ])(
      "defaults checkout.workers to $expected on $platform with $parallelism cores",
      ({ platform, parallelism, expected }) => {
        assert.equal(defaultCheckoutWorkers(platform, parallelism), expected);
      },
    );

    it.effect("uses parallel checkout without skipping filters or hooks", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const expectedDefault = defaultCheckoutWorkers(yield* HostProcess.Platform);
        yield* git(cwd, ["config", "filter.test.smudge", "sed s/original/filtered/g"]);
        yield* writeTextFile(cwd, ".gitattributes", "asset.txt filter=test\n");
        yield* writeTextFile(cwd, "asset.txt", "original\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "filtered asset"]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\ngit config checkout.workers > checkout-workers\nexit 0\n",
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "parallel");

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/parallel",
          baseRefName: initialBranch,
        });

        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        assert.equal(
          yield* fs.readFileString(path.join(worktreePath, "checkout-workers")),
          `${expectedDefault}\n`,
        );
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "asset.txt")), "filtered\n");
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(cwd, ["config", "branch.feature/parallel.t2-merge-base"]),
          initialBranch,
        );
        for (const [configured, expected] of [
          ["1", "1"],
          ["0", "0"],
          ["", expectedDefault],
        ] as const) {
          yield* git(cwd, ["config", "checkout.workers", configured]);
          const configuredPath = path.join(yield* makeTmpDir("git-worktrees-"), "configured");
          yield* driver.createWorktree({
            cwd,
            path: configuredPath,
            refName: initialBranch,
            newRefName: `feature/configured-${configured || "default"}`,
          });
          assert.equal(
            yield* fs.readFileString(path.join(configuredPath, "checkout-workers")),
            `${expected}\n`,
          );
        }
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\ngit worktree unlock "$PWD" 2>/dev/null || :\ngit worktree lock --reason user-kept "$PWD"\n',
        );
        const lockedPath = path.join(yield* makeTmpDir("git-worktrees-"), "hook-locked");
        yield* driver.createWorktree({
          cwd,
          path: lockedPath,
          refName: initialBranch,
          newRefName: "feature/hook-locked",
        });
        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked user-kept");
      }),
    );

    // regression: #27749 hooks inherited the driver's forced LC_ALL=C
    it.effect("runs post-checkout hooks under the server's own locale", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const serverLocale = (yield* HostProcess.Environment).LC_ALL ?? "unset";
        const seenLocale = path.join(yield* makeTmpDir("git-hook-locale-"), "lc-all");
        yield* writeTextFile(
          cwd,
          "hooks/post-checkout",
          `#!/bin/sh\necho "\${LC_ALL-unset}" > '${seenLocale}'\n[ "\${LC_ALL-unset}" = '${serverLocale}' ]\n`,
        );
        yield* fs.chmod(path.join(cwd, "hooks/post-checkout"), 0o755);
        yield* git(cwd, ["config", "core.hooksPath", path.join(cwd, "hooks")]);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locale");

        const result = yield* driver
          .createWorktree({ cwd, path: worktreePath, refName: initialBranch, newRefName: "locale" })
          .pipe(Effect.result);

        assert.equal(
          (yield* fs.readFileString(seenLocale)).trim(),
          serverLocale,
          "post-checkout hook should see the server's LC_ALL",
        );
        assert.isTrue(Result.isSuccess(result), "worktree creation failed in the hook");
      }),
    );
    // regression: #25367 a checkout that writes over 1 MB to stderr failed on the output cap
    it.effect.each([false, true])(
      "creates the worktree when git worktree add writes over 1 MB (progress: %s)",
      (withProgress) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(
            cwd,
            ".git/hooks/post-checkout",
            "#!/bin/sh\nhead -c 1100000 /dev/zero | tr '\\0' x >&2\nexit 0\n",
          );
          yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "noisy");

          const result = yield* driver
            .createWorktree(
              { cwd, path: worktreePath, refName: initialBranch, newRefName: "t2/noisy" },
              withProgress ? { progress: { onCheckoutProgress: () => Effect.void } } : undefined,
            )
            .pipe(Effect.result);

          assert.isTrue(
            Result.isSuccess(result),
            Result.isFailure(result) ? result.failure.message : "",
          );
          assert.equal(
            yield* git(worktreePath, ["rev-parse", "HEAD"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
        }),
    );
    it.effect("refreshes a new worktree's index once its checkout second is over", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (let file = 0; file < 50; file++) {
          yield* writeTextFile(cwd, `src/file-${file}.txt`, `contents ${file}\n`);
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "more files"]);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "fresh");
        // A refresh still inside the checkout's second finishes in the background.
        const worktreesDir = path.join(cwd, ".git", "worktrees");
        yield* fs.makeDirectory(worktreesDir, { recursive: true });
        const indexChanges = yield* Queue.unbounded<void>();
        yield* fs.watch(worktreesDir, { recursive: true }).pipe(
          Stream.runForEach(() => Queue.offer(indexChanges, undefined)),
          Effect.forkScoped,
        );

        // The refresh waits on the clock that stamps the files.
        yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/fresh",
          }),
        );

        // Git re-reads every entry stamped in the index's own second or later.
        const indexPath = path.resolve(
          worktreePath,
          yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
        );
        const racyEntries = Effect.gen(function* () {
          const indexMtime = Option.getOrThrow((yield* fs.stat(indexPath)).mtime);
          const indexSecond = Math.floor(indexMtime.getTime() / 1000);
          const entrySeconds = Array.from(
            (yield* git(worktreePath, ["ls-files", "--debug"])).matchAll(/^ {2}mtime: (\d+):/gm),
            ([, seconds]) => Number(seconds),
          );
          assert.equal(entrySeconds.length, 51);
          return entrySeconds.filter((seconds) => seconds >= indexSecond);
        });
        while ((yield* racyEntries).length > 0 || (yield* fs.exists(`${indexPath}.t3-refresh`))) {
          yield* Queue.take(indexChanges);
        }
        assert.isFalse(yield* fs.exists(`${indexPath}.lock`));
      }),
    );
    it.effect("returns the worktree when its index refresh fails", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // Something else takes the new worktree's index lock as soon as its checkout ends.
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\ntouch "$(git rev-parse --git-path index).lock"\n',
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locked");

        const created = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/locked",
        });

        assert.equal(created.worktree.path, worktreePath);
        const indexPath = path.resolve(
          worktreePath,
          yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
        );
        assert.isTrue(yield* fs.exists(`${indexPath}.lock`));
      }),
    );
    it.effect.each(["commit", "short-commit", "tag", "revision"] as const)(
      "creates a worktree from a %s without recording it as a PR base",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["tag", "v1"]);
          const baseRef =
            kind === "commit"
              ? commit
              : kind === "short-commit"
                ? commit.slice(0, 12)
                : kind === "tag"
                  ? "v1"
                  : "HEAD~0";
          const path = yield* Path.Path;
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "revision");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: baseRef,
            newRefName: "feature/revision",
            baseRefName: baseRef,
          });

          assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), commit);
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/revision.t2-merge-base"),
            null,
          );
        }),
    );

    it.effect("explains a new branch that collides with an existing branch namespace", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "werkstatt"]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const error = yield* driver
          .createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "conflict"),
            refName: initialBranch,
            newRefName: "werkstatt/baseline",
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "GitCommandError");
        assert.equal(error.operation, "GitVcsDriver.createWorktree.createBranch");
        assert.equal(error.reason, "ref_name_conflict");
      }),
    );

    // regression: #28354 a failed worktree add left its new branch behind and blocked retries
    it.effect("removes the new branch when the worktree cannot be added", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const occupiedPath = yield* makeTmpDir("git-worktrees-");
        yield* writeTextFile(occupiedPath, "existing.txt", "occupied\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const failed = yield* driver
          .createWorktree({
            cwd,
            path: occupiedPath,
            refName: initialBranch,
            newRefName: "t3/collide",
          })
          .pipe(Effect.result);

        assert.isTrue(Result.isFailure(failed));
        assert.equal(yield* git(cwd, ["branch", "--list", "t3/collide"]), "");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "retry");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "t3/collide",
        });
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t3/collide");
      }),
    );

    it.effect("creates a worktree while Git is still writing the files of another one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        // `git worktree add` creates this file and fills it a moment later.
        const unfinished = ".git/worktrees/unfinished";
        yield* writeTextFile(cwd, `${unfinished}/gitdir`, path.join(cwd, "unfinished/.git"));
        yield* writeTextFile(cwd, `${unfinished}/commondir`, "");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let adds = 0;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.map(delegate.spawn(command), (handle) => {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (!args.includes("add") || args.includes("-h")) return handle;
            adds += 1;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Effect.tap(handle.exitCode, () =>
                Effect.sync(() =>
                  NodeFS.writeFileSync(path.join(cwd, unfinished, "commondir"), "../..\n"),
                ),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const folder = yield* makeTmpDir("git-worktrees-");
        const create = (name: string) =>
          TestClock.withLive(
            driver.createWorktree({
              cwd,
              path: path.join(folder, name),
              refName: initialBranch,
              newRefName: `t3/${name}`,
            }),
          );
        const { worktree } = yield* create("next");
        assert.equal(yield* git(worktree.path, ["status", "--porcelain"]), "");
        assert.equal(adds, 2);

        // A hook that prints the same error and fails must not run again.
        const hook = path.join(cwd, ".git/hooks/post-checkout");
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          `#!/bin/sh\necho "fatal: failed to read ${unfinished}/commondir: Success" >&2\nexit 128\n`,
        );
        yield* fileSystem.chmod(hook, 0o755);
        yield* Effect.flip(create("hook"));
        assert.equal(adds, 3);
      }),
    );

    it.effect("creates parallel worktrees in one repository without racing on its config", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", initialBranch]);
        const path = yield* Path.Path;
        const worktrees = yield* makeTmpDir("git-worktrees-");

        // Git has no lock timeout for .git/config, which every worktree shares: a writer that
        // overlaps another fails, and a branch can then be left without its worktree.
        let configWriters = 0;
        let peakConfigWriters = 0;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const countingSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            const writesConfig =
              (args.includes("worktree") && args.includes("add") && args.includes("-b")) ||
              (args[0] === "branch" &&
                (args[1] === "-m" || args[1]?.startsWith("--set-upstream-to"))) ||
              (args[0] === "config" && !args[1]?.startsWith("-"));
            if (!writesConfig) return yield* delegate.spawn(command);
            configWriters += 1;
            peakConfigWriters = Math.max(peakConfigWriters, configWriters);
            const handle = yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.ensuring(Effect.sync(() => (configWriters -= 1))),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
          Effect.provide(layerServerConfig),
        );
        const branches = Array.from({ length: 8 }, (_, index) => `feature/parallel-${index}`);

        yield* Effect.forEach(
          branches,
          (branch) =>
            driver.createWorktree({
              cwd,
              path: path.join(worktrees, branch.replace("/", "-")),
              refName: `origin/${initialBranch}`,
              newRefName: branch,
              baseRefName: `origin/${initialBranch}`,
            }),
          { concurrency: "unbounded" },
        );
        // Launches rename their temporary branch from inside the new worktree.
        yield* Effect.forEach(
          branches,
          (branch) =>
            driver.renameBranch({
              cwd: path.join(worktrees, branch.replace("/", "-")),
              oldBranch: branch,
              newBranch: `${branch}-renamed`,
              exactName: true,
            }),
          { concurrency: "unbounded" },
        );

        assert.equal(peakConfigWriters, 1);
        for (const branch of branches) {
          const renamed = `${branch}-renamed`;
          assert.equal(yield* git(cwd, ["config", `branch.${renamed}.remote`]), "origin");
          assert.equal(
            yield* git(cwd, ["config", `branch.${renamed}.t2-merge-base-ref`]),
            `refs/remotes/origin/${initialBranch}`,
          );
        }
      }),
    );

    it.effect("gives parallel renames to one generated name distinct branches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A multi-model send launches one worktree per model with the same message, so their
        // generated names often match and the renames can land together.
        const temporaryBranches = ["t3/aaaa1111", "t3/bbbb2222", "t3/cccc3333"];
        yield* Effect.forEach(temporaryBranches, (branch) =>
          driver.createWorktree({
            cwd,
            path: path.join(worktrees, branch.replace("/", "-")),
            refName: initialBranch,
            newRefName: branch,
          }),
        );

        const renamed = yield* Effect.forEach(
          temporaryBranches,
          (branch) =>
            driver.renameBranch({
              cwd: path.join(worktrees, branch.replace("/", "-")),
              oldBranch: branch,
              newBranch: "feat/add-search",
            }),
          { concurrency: "unbounded" },
        );

        assert.deepStrictEqual(renamed.map((result) => result.branch).toSorted(), [
          "feat/add-search",
          "feat/add-search-1",
          "feat/add-search-2",
        ]);
      }),
    );

    it.effect.each(["release/v2", "refs/heads/release/v2", "deadbeef"])(
      "records the branch name when creating a worktree from %s",
      (baseRef) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const baseBranch = baseRef.replace(/^refs\/heads\//, "");
          yield* git(cwd, ["branch", baseBranch]);
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "branch"),
            refName: baseRef,
            newRefName: "feature/branch",
            baseRefName: baseRef,
          });

          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/branch.t2-merge-base"),
            baseBranch,
          );
        }),
    );

    it.effect.each([
      "release/v2",
      "origin/release/v2",
      "refs/remotes/origin/release/v2",
      "origin/release/v2\u3000",
    ])("records a remote-only PR base when creating a worktree from %s", (baseRef) =>
      Effect.gen(function* () {
        const branch = baseRef.replace(/^(refs\/remotes\/)?origin\//, "");
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `HEAD:refs/heads/${branch}`]);
        const commit = yield* git(cwd, ["rev-parse", `origin/${branch}`]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "remote");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: commit,
          newRefName: "feature/remote",
          baseRefName: baseRef,
        });

        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.feature/remote.t2-merge-base"),
          branch,
        );
        const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(yield* git(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`]), commit);
      }),
    );

    it("parses checkout progress lines from git's stderr", () => {
      assert.deepStrictEqual(parseGitCheckoutProgressLine("Updating files:  78% (2104/2700)"), {
        percent: 78,
        completed: 2104,
        total: 2700,
      });
      assert.deepStrictEqual(
        parseGitCheckoutProgressLine("Updating files: 100% (2700/2700), done."),
        { percent: 100, completed: 2700, total: 2700 },
      );
      assert.strictEqual(parseGitCheckoutProgressLine("Preparing worktree (new branch 'x')"), null);
    });

    // NTFS rejects a newline in a file name, so there is nothing to preserve there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "preserves newline characters in worktree paths when listing refs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const worktreesRoot = yield* makeTmpDir("git-vcs-driver-worktrees-");
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(worktreesRoot, "linked\nworktree");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* git(cwd, ["worktree", "add", "-b", "feature/newline-path", worktreePath]);

          const refs = yield* driver.listRefs({ cwd, refresh: true });
          const listedPath = refs.refs.find(
            (ref) => ref.name === "feature/newline-path",
          )?.worktreePath;

          if (typeof listedPath !== "string") {
            return assert.fail("expected the linked branch to include its worktree path");
          }
          assert.equal(
            NodeFS.realpathSync.native(listedPath),
            NodeFS.realpathSync.native(worktreePath),
          );
        }),
    );

    it.effect.each([
      ["recursive", false],
      ["recursive", true],
      ["top-level", false],
      ["top-level", true],
    ] as const)("finishes a slow submodule checkout (%s, progress: %s)", ([submodules, progress]) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        yield* writeTextFile(submoduleRepo, ".gitattributes", "* text eol=lf\n");
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# shared\n");
        yield* git(submoduleRepo, ["add", "."]);
        yield* git(submoduleRepo, ["commit", "-m", "shared"]);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        // A file URL transfers a pack like a network remote; a plain path hardlinks silently.
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const recordedHead = yield* git(submoduleRepo, ["rev-parse", "HEAD"]);
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# newer remote default\n");
        yield* git(submoduleRepo, ["commit", "-am", "advance remote default"]);

        const updateStarted = yield* Deferred.make<void>();
        const releaseUpdate = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args[0] === "submodule" &&
              command.args[1] === "update"
            ) {
              yield* Deferred.succeed(updateStarted, undefined);
              yield* Deferred.await(releaseUpdate);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
        const lines = yield* Ref.make<ReadonlyArray<string>>([]);

        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "submodule-worktree",
        );
        const creation = yield* driver
          .createWorktree(
            {
              cwd,
              path: worktreePath,
              refName: initialBranch,
              newRefName: "feature/submodules",
            },
            {
              submodules,
              progress: {
                onSubmodulesFinished: (result) =>
                  Ref.update(finished, (items) => [...items, result]),
                ...(progress
                  ? {
                      onSubmoduleLine: (line: string) =>
                        Ref.update(lines, (items) => [...items, line]),
                    }
                  : {}),
              },
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(updateStarted);
        yield* TestClock.adjust("6 minutes");
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(creation);

        assert.deepEqual(yield* Ref.get(finished), [{ ok: true, detail: null }]);
        assert.equal(
          yield* fileSystem.exists(pathService.join(worktreePath, "shared", "SHARED.md")),
          true,
        );
        assert.equal(
          yield* git(pathService.join(worktreePath, "shared"), ["rev-parse", "HEAD"]),
          recordedHead,
        );
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
        assert.equal(
          yield* git(pathService.join(worktreePath, "shared"), ["status", "--porcelain"]),
          "",
        );
        if (progress) {
          assert.isTrue(
            (yield* Ref.get(lines)).some((line) => line.startsWith("Receiving objects")),
          );
        }
      }).pipe(withGitFileProtocol),
    );

    it.effect("sparse worktrees read .gitmodules and t3.json from HEAD", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# shared\n");
        yield* git(submoduleRepo, ["add", "."]);
        yield* git(submoduleRepo, ["commit", "-m", "shared"]);
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* writeTextFile(cwd, "sparse-patterns.txt", "/shared/\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");

        const createSparse = Effect.fn(function* (projectFile: string, branch: string) {
          yield* writeTextFile(cwd, "t3.json", projectFile);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", branch]);
          const sparsePath = pathService.join(worktrees, branch);
          // A relative path also covers the git commands that run inside the new worktree.
          yield* driver.createWorktree({
            cwd,
            path: pathService.relative(cwd, sparsePath),
            refName: initialBranch,
            newRefName: branch,
          });
          assert.isFalse(yield* fileSystem.exists(pathService.join(sparsePath, ".gitmodules")));
          assert.isFalse(yield* fileSystem.exists(pathService.join(sparsePath, "t3.json")));
          return yield* fileSystem.exists(pathService.join(sparsePath, "shared", "SHARED.md"));
        });

        assert.isTrue(
          yield* createSparse(`{ "worktreeSparsePatternsPath": "sparse-patterns.txt" }`, "sparse"),
        );
        assert.isFalse(
          yield* createSparse(
            `{ "worktreeSparsePatternsPath": "sparse-patterns.txt", "worktreeSubmodules": "none" }`,
            "sparse-none",
          ),
        );
      }).pipe(withGitFileProtocol),
    );

    it.effect("still creates the worktree when submodule checkout fails", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* fileSystem.writeFileString(
          pathService.join(cwd, ".gitmodules"),
          (yield* fileSystem.readFileString(pathService.join(cwd, ".gitmodules"))) +
            '[submodule "missing"]\n\tpath = missing\n\turl = /nonexistent/repo.git\n',
        );
        yield* git(cwd, ["add", "."]);
        const gitlink = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},missing`]);
        yield* git(cwd, ["commit", "-m", "add unreachable submodule"]);

        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "broken-submodule-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
        const created = yield* driver.createWorktree(
          {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/broken-submodules",
          },
          {
            progress: {
              onSubmodulesFinished: (result) => Ref.update(finished, (items) => [...items, result]),
            },
          },
        );

        assert.equal(created.worktree.path, worktreePath);
        assert.equal(yield* fileSystem.exists(worktreePath), true);
        const results = yield* Ref.get(finished);
        assert.lengthOf(results, 1);
        assert.isFalse(results[0]!.ok);
        assert.include(results[0]!.detail, "GitVcsDriver.createWorktree.updateSubmodules");
        // A submodule that did clone must not be left as a bare gitdir that reads as modified.
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
        // Resuming is best effort too: an unreachable submodule must not fail every later turn.
        yield* driver.updateWorktreeSubmodules(worktreePath);
      }).pipe(withGitFileProtocol),
    );

    it.effect("resumes submodule clones that stopped before checkout, keeping edits", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const inner = yield* makeTmpDir("git-submodule-inner-");
        yield* initRepoWithCommit(inner);
        for (const name of ["lib[1]", "lib1"]) {
          const repo = yield* makeTmpDir("git-submodule-");
          yield* initRepoWithCommit(repo);
          if (name === "lib1") {
            yield* git(repo, ["submodule", "add", NodeURL.pathToFileURL(inner).href, "inner"]);
            yield* git(repo, ["commit", "-m", "add nested submodule"]);
          }
          yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(repo).href, name]);
        }
        // A declared path that is no gitlink, here the repository itself, must not be recursed into.
        yield* git(cwd, ["config", "-f", ".gitmodules", "submodule.self.path", "."]);
        yield* git(cwd, ["config", "-f", ".gitmodules", "submodule.self.url", "./"]);
        yield* git(cwd, ["add", ".gitmodules"]);
        yield* git(cwd, ["commit", "-m", "add submodules"]);
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "resume");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/resume-submodules",
        });
        // What a clone stopped before checkout leaves: HEAD at the gitlink, no index, no files.
        const stopBeforeCheckout = (submoduleDir: string) =>
          Effect.gen(function* () {
            const index = yield* git(submoduleDir, ["rev-parse", "--git-path", "index"]);
            yield* fileSystem.remove(pathService.resolve(submoduleDir, index));
            yield* fileSystem.remove(pathService.join(submoduleDir, "README.md"));
          });
        const stopped = pathService.join(worktreePath, "lib[1]");
        const nested = pathService.join(worktreePath, "lib1", "inner");
        yield* stopBeforeCheckout(stopped);
        yield* stopBeforeCheckout(nested);
        // A configured merge would leave the existing clone as it is.
        yield* git(worktreePath, ["config", "submodule.lib[1].update", "merge"]);
        const edit = pathService.join(worktreePath, "lib1", "README.md");
        yield* fileSystem.writeFileString(edit, "local edit\n");

        yield* driver.updateWorktreeSubmodules(worktreePath);

        assert.equal(yield* fileSystem.exists(pathService.join(stopped, "README.md")), true);
        assert.equal(yield* fileSystem.exists(pathService.join(nested, "README.md")), true);
        assert.equal(yield* fileSystem.readFileString(edit), "local edit\n");
      }).pipe(withGitFileProtocol),
    );

    it.effect("creates worktrees under the configured worktrees directory", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        assert.equal(
          pathService.dirname(created.worktree.path),
          pathService.join(worktreesDirectory, pathService.basename(cwd)),
        );
        assert.match(
          pathService.basename(created.worktree.path),
          /^feature-custom-dir-[0-9a-f]{16}$/,
        );
        assert.equal(yield* fileSystem.exists(created.worktree.path), true);

        yield* git(cwd, ["worktree", "remove", "--force", created.worktree.path]);
        yield* git(cwd, ["branch", "-D", "feature/custom-dir"]);
        yield* fileSystem.makeDirectory(created.worktree.path);
        const leftover = pathService.join(created.worktree.path, "notes.txt");
        yield* fileSystem.writeFileString(leftover, "my notes");
        const recreated = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        assert.notEqual(recreated.worktree.path, created.worktree.path);
        assert.equal(
          yield* git(recreated.worktree.path, ["branch", "--show-current"]),
          "feature/custom-dir",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(created.worktree.path), ["notes.txt"]);

        const error = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/relative-dir" },
            { worktreesDirectory: "relative/worktrees" },
          )
          .pipe(Effect.flip);
        assert.match(error.detail, /must be an absolute folder on this machine/);

        const rootError = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/root-dir" },
            { worktreesDirectory: "/" },
          )
          .pipe(Effect.flip);
        assert.match(rootError.detail, /not a drive root/);
      }),
    );

    it.effect(
      "keeps generated paths distinct across branch spellings and equal repository basenames",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTmpDir();
          const worktreesDirectory = yield* makeTmpDir();
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const paths = new Set<string>();
          for (const owner of ["one", "two"]) {
            const cwd = path.join(root, owner, "repository");
            yield* fs.makeDirectory(cwd, { recursive: true });
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            for (const branch of ["feat/a", "feat-a"]) {
              const created = yield* driver.createWorktree(
                { cwd, path: null, refName: initialBranch, newRefName: branch },
                { worktreesDirectory },
              );
              paths.add(created.worktree.path);
              assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
            }
          }
          assert.equal(paths.size, 4);
        }),
    );

    it.effect("keeps generated worktree folders short without changing long branch names", () =>
      Effect.gen(function* () {
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const folders = new Set<string>();
        const branches = [
          `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"c".repeat(90)}`,
          `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"d".repeat(90)}`,
          `feature/${"a".repeat(40)}/5fac`,
          `feature/${"a".repeat(40)}/18828`,
          `${"a".repeat(22)}😀/${"b".repeat(30)}`,
          "😀".repeat(60),
          "界".repeat(80),
          "z".repeat(40),
          "z".repeat(41),
        ];
        for (const branch of branches) {
          const created = yield* driver.createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: branch },
            { worktreesDirectory },
          );
          const folder = pathService.basename(created.worktree.path);
          assert.isAtMost(Buffer.byteLength(folder), 40);
          assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
          assert.include(
            yield* git(cwd, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"]),
            `worktree ${created.worktree.path}`,
          );
          folders.add(folder);
        }
        assert.equal(folders.size, branches.length);
      }),
    );

    it.effect("resolves the submodule mode from the option, then t3.json", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const nestedRepo = yield* makeTmpDir("git-nested-");
        yield* initRepoWithCommit(nestedRepo);
        yield* writeTextFile(nestedRepo, "NESTED.md", "# nested\n");
        yield* git(nestedRepo, ["add", "."]);
        yield* git(nestedRepo, ["commit", "-m", "nested"]);
        const innerRepo = yield* makeTmpDir("git-inner-");
        yield* initRepoWithCommit(innerRepo);
        yield* writeTextFile(innerRepo, "INNER.md", "# inner\n");
        yield* git(innerRepo, ["submodule", "add", nestedRepo, "nested"]);
        yield* git(innerRepo, ["add", "."]);
        yield* git(innerRepo, ["commit", "-m", "inner"]);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", innerRepo, "inner"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreesDir = yield* makeTmpDir("git-worktrees-");

        const createWithMode = Effect.fn(function* (
          fileMode: WorktreeSubmodules,
          branch: string,
          submodules: WorktreeSubmodules | null = null,
        ) {
          yield* writeTextFile(cwd, "t3.json", `{ "worktreeSubmodules": "${fileMode}" }`);
          yield* git(cwd, ["add", "t3.json"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", `submodules: ${fileMode}`]);
          const worktreePath = pathService.join(worktreesDir, branch);
          const disabled = yield* Ref.make<"settings" | "t3.json" | false>(false);
          yield* driver.createWorktree(
            { cwd, path: worktreePath, refName: initialBranch, newRefName: branch },
            {
              submodules,
              progress: { onSubmodulesDisabled: ({ source }) => Ref.set(disabled, source) },
            },
          );
          return {
            disabled: yield* Ref.get(disabled),
            inner: yield* fileSystem.exists(pathService.join(worktreePath, "inner", "INNER.md")),
            nested: yield* fileSystem.exists(
              pathService.join(worktreePath, "inner", "nested", "NESTED.md"),
            ),
          };
        });

        assert.deepEqual(yield* createWithMode("recursive", "recursive"), {
          disabled: false,
          inner: true,
          nested: true,
        });
        assert.deepEqual(yield* createWithMode("top-level", "top-level"), {
          disabled: false,
          inner: true,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("recursive", "setting-none", "none"), {
          disabled: "settings",
          inner: false,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "setting-wins", "top-level"), {
          disabled: false,
          inner: true,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "none"), {
          disabled: "t3.json",
          inner: false,
          nested: false,
        });
      }).pipe(withGitFileProtocol),
    );

    it.effect("checks out only the t3.json sparse patterns in a new worktree", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const repo = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(repo);
        yield* writeTextFile(repo, "src/app.ts", "export {};\n");
        yield* writeTextFile(repo, "assets/large.bin", "large\n");
        yield* writeTextFile(repo, "sparse-patterns.txt", "/*\n!/assets/\n");
        yield* writeTextFile(
          repo,
          "t3.json",
          `{ "worktreeSparsePatternsPath": "./sparse-patterns.txt" }`,
        );
        yield* git(repo, ["add", "."]);
        yield* git(repo, ["commit", "-m", "sparse patterns"]);
        yield* git(repo, ["checkout", "-q", "-b", "previous"]);
        yield* git(repo, ["checkout", "-q", initialBranch]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        // A project opened at a subdirectory still reads both files from the repository root.
        const cwd = pathService.join(repo, "src");

        const assertSparse = Effect.fn(function* (worktreePath: string, branch: string) {
          assert.isTrue(yield* fileSystem.exists(pathService.join(worktreePath, "src", "app.ts")));
          assert.isFalse(
            yield* fileSystem.exists(pathService.join(worktreePath, "assets", "large.bin")),
          );
          assert.equal(yield* git(worktreePath, ["sparse-checkout", "list"]), "/*\n!/assets/");
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), branch);
        });

        const sparse = pathService.join(worktrees, "sparse");
        yield* driver.createWorktree({
          cwd,
          path: pathService.relative(cwd, sparse),
          refName: initialBranch,
          newRefName: "feature/sparse",
        });
        yield* assertSparse(sparse, "feature/sparse");

        const fromPrevious = pathService.join(worktrees, "from-previous");
        yield* driver.createWorktree({
          cwd,
          path: fromPrevious,
          refName: "-",
          newRefName: "feature/from-previous",
        });
        yield* assertSparse(fromPrevious, "feature/from-previous");
        assert.notInclude(yield* git(repo, ["worktree", "list", "--porcelain"]), "locked");

        // Only the sparse checkout runs the hook, so its failure removes the locked registration.
        yield* writeTextFile(repo, ".git/hooks/post-checkout", "#!/bin/sh\nexit 1\n");
        yield* fileSystem.chmod(pathService.join(repo, ".git/hooks/post-checkout"), 0o755);
        const failed = pathService.join(worktrees, "failed");
        yield* Effect.flip(
          driver.createWorktree({
            cwd,
            path: failed,
            refName: initialBranch,
            newRefName: "feature/failed",
          }),
        );
        assert.isFalse(yield* fileSystem.exists(failed));
        assert.notInclude(yield* git(repo, ["worktree", "list", "--porcelain"]), "feature/failed");
        assert.equal(yield* git(repo, ["branch", "--list", "feature/failed"]), "");
      }),
    );

    it.effect("fails without a worktree when the t3.json sparse pattern path is not a file", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "patterns/keep.txt", "/*\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        for (const patternsPath of ["missing.txt", "patterns"]) {
          yield* writeTextFile(
            cwd,
            "t3.json",
            JSON.stringify({ worktreeSparsePatternsPath: patternsPath }),
          );
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "missing sparse patterns"]);
          const worktreePath = pathService.join(worktrees, patternsPath);

          const error = yield* Effect.flip(
            driver.createWorktree({
              cwd,
              path: worktreePath,
              refName: initialBranch,
              newRefName: `feature/${patternsPath}`,
            }),
          );

          assert.include(error.detail, patternsPath);
          assert.isFalse(yield* fileSystem.exists(worktreePath));
          assert.notInclude(yield* git(cwd, ["worktree", "list"]), worktreePath);
          assert.equal(yield* git(cwd, ["branch", "--list", `feature/${patternsPath}`]), "");
        }
      }),
    );

    it.effect("still creates the worktree when the base-ref config stays locked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "locked-config");
        yield* writeTextFile(cwd, ".git/config.lock", "");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        // The base-ref write retries on the real clock before giving up.
        const created = yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/locked-config",
            baseRefName: initialBranch,
          }),
        );

        assert.deepEqual(created.worktree, {
          path: worktreePath,
          refName: "feature/locked-config",
        });
        assert.equal(
          yield* git(worktreePath, ["branch", "--show-current"]),
          "feature/locked-config",
        );
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "README.md")),
          "# test\n",
        );
        assert.equal(
          yield* driver.readConfigValue(worktreePath, "branch.feature/locked-config.t2-merge-base"),
          null,
        );
        assert.equal(yield* fileSystem.exists(pathService.join(cwd, ".git/config.lock")), true);
      }),
    );

    it.effect("reports a rename as done when Git moved the ref but kept the config locked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "t3/abcd1234"]);
        yield* writeTextFile(cwd, ".git/config.lock", "");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const renamed = yield* TestClock.withLive(
          driver.renameBranch({ cwd, oldBranch: "t3/abcd1234", newBranch: "t3/fix-login" }),
        );

        assert.equal(renamed.branch, "t3/fix-login");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3/fix-login");
      }),
    );

    it.effect.each([false, true])(
      "cleans up links left by successful worktree removal, preserving ordinary files: %s",
      (keepFile) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const outside = yield* makeTmpDir("git-worktree-link-target-");
          yield* writeTextFile(outside, "keep.txt", "external target\n");
          const worktreePath = pathService.join(cwd, "leftover");
          const nested = pathService.join(worktreePath, "node_modules");
          yield* fileSystem.makeDirectory(nested, { recursive: true });
          yield* fileSystem.makeDirectory(pathService.join(worktreePath, "empty"));
          NodeFS.symlinkSync(outside, pathService.join(worktreePath, "linked"), "junction");
          NodeFS.symlinkSync(outside, pathService.join(nested, "pkg"), "junction");
          if (keepFile) {
            yield* writeTextFile(worktreePath, "notes/draft.txt", "new work\n");
          }

          // Git removes symlinks on Unix; simulate its successful Windows removal
          // leaving junctions behind so the cleanup is exercised on every platform.
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args.join(" ").includes("worktree remove")
              ? Effect.succeed(makeSuccessfulHandle(""))
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          yield* driver.removeWorktree({ cwd, path: worktreePath });

          assert.equal(
            yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
            "external target\n",
          );
          if (keepFile) {
            assert.deepEqual(yield* fileSystem.readDirectory(worktreePath), ["notes"]);
            assert.equal(
              yield* fileSystem.readFileString(pathService.join(worktreePath, "notes/draft.txt")),
              "new work\n",
            );
          } else {
            assert.equal(yield* fileSystem.exists(worktreePath), false);
          }
        }),
    );

    it.effect("keeps a worktree whose untracked files status is configured to hide", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "hidden");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/hidden",
        });
        yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");

        const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(result));
        const fileSystem = yield* FileSystem.FileSystem;
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "notes.txt")),
          "draft\n",
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "removes a worktree whose .git file git-annex replaced with a symlink, keeping the symlink when refused",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "annexed");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/annexed",
          });
          const gitFile = pathService.join(worktreePath, ".git");
          const adminDir = (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).trim();
          NodeFS.rmSync(gitFile);
          NodeFS.symlinkSync(adminDir, gitFile);
          yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

          const refused = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

          assert.isTrue(Result.isFailure(refused));
          assert.isTrue(NodeFS.lstatSync(gitFile).isSymbolicLink());
          assert.equal(NodeFS.realpathSync(gitFile), NodeFS.realpathSync(adminDir));
          NodeFS.rmSync(pathService.join(worktreePath, "notes.txt"));

          yield* driver.removeWorktree({ cwd, path: worktreePath });

          assert.isFalse(NodeFS.existsSync(worktreePath));
          assert.isFalse(NodeFS.existsSync(adminDir));
        }),
    );

    it.effect("leaves a folder alone that only shares the worktree's short name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "short");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/short",
        });
        // Unrelated to the worktree, but resolving "short" against cwd lands here.
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        const unrelated = pathService.join(cwd, "short");
        NodeFS.mkdirSync(unrelated);
        NodeFS.symlinkSync(outside, pathService.join(unrelated, "linked"), "junction");

        yield* Effect.result(driver.removeWorktree({ cwd, path: "short" }));

        assert.isTrue(NodeFS.lstatSync(pathService.join(unrelated, "linked")).isSymbolicLink());
        assert.equal(yield* fileSystem.exists(worktreePath), true);
      }),
    );

    it.effect.each([
      ["native", ""],
      ["Windows with trailing NBSP in metadata paths", "\u00a0"],
    ] as const)("force-removes a worktree without deleting junction targets: %s", ([, suffix]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const commonDir = pathService.join(cwd, suffix ? "metadata" + suffix : ".git");
        if (suffix) yield* git(cwd, ["init", "--separate-git-dir", commonDir]);
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        yield* writeTextFile(outside, "keep.txt", "keep\n");
        const worktreeName = "linked" + suffix;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), worktreeName);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/linked",
        });
        // Junctions on Windows, the way pnpm links packages; symlinks elsewhere.
        NodeFS.mkdirSync(pathService.join(worktreePath, "node_modules"));
        NodeFS.symlinkSync(
          outside,
          pathService.join(worktreePath, "node_modules", "dep"),
          "junction",
        );
        NodeFS.symlinkSync(outside, pathService.join(worktreePath, "shared"), "junction");

        const platform = yield* HostProcess.Platform;
        yield* driver
          .removeWorktree({ cwd, path: worktreePath, force: true })
          .pipe(Effect.provideService(HostProcess.Platform, suffix ? "win32" : platform));

        assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), []);
        assert.isFalse(
          yield* fileSystem.exists(pathService.join(commonDir, "worktrees", worktreeName)),
        );
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
          "keep\n",
        );
      }),
    );

    it.effect("keeps the junctions of a worktree that git refuses to remove", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
        const pathService = yield* Path.Path;
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "linked");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/linked",
        });
        const link = pathService.join(worktreePath, "node_modules");
        NodeFS.symlinkSync(outside, link, "junction");
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

        const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(result));
        assert.isTrue(NodeFS.lstatSync(link).isSymbolicLink());
        assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), ["linked"]);
      }),
    );

    // A read-only folder stops the delete partway, as a dev server writing into it does.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
      "loses nothing in a worktree whose folder cannot be fully deleted",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, ".gitignore", ".env.local\nnode_modules/\nbuild/\n");
          yield* git(cwd, ["add", ".gitignore"]);
          yield* git(cwd, ["commit", "-m", "ignore local data"]);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "busy");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/busy",
          });
          yield* writeTextFile(worktreePath, ".env.local", "SECRET=1\n");
          yield* writeTextFile(worktreePath, "node_modules/pkg/index.js", "x\n");
          // Many siblings, so some are listed before the blocked folder whatever the order.
          for (let index = 0; index < 32; index++)
            yield* writeTextFile(worktreePath, `node_modules/pkg${index}/index.js`, "x\n");
          const blocked = pathService.join(worktreePath, "build");
          yield* writeTextFile(worktreePath, "build/out.txt", "output\n");
          NodeFS.chmodSync(blocked, 0o555);
          const before = NodeFS.readdirSync(worktreePath).toSorted();
          const nodeModulesBefore = NodeFS.readdirSync(
            pathService.join(worktreePath, "node_modules"),
          ).toSorted();

          // Storage cleanup's default: ignored files do not count as local changes.
          const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));
          NodeFS.chmodSync(blocked, 0o755);

          assert.isTrue(Result.isFailure(result));
          assert.deepEqual(NodeFS.readdirSync(worktreePath).toSorted(), before);
          assert.deepEqual(
            NodeFS.readdirSync(pathService.join(worktreePath, "node_modules")).toSorted(),
            nodeModulesBefore,
          );
          assert.equal(
            NodeFS.readFileSync(pathService.join(worktreePath, ".env.local"), "utf8"),
            "SECRET=1\n",
          );
          assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
        }),
    );

    it.effect("removes a worktree when called from inside it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "self");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/self",
        });

        yield* driver.removeWorktree({ cwd: worktreePath, path: worktreePath, force: true });

        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), worktreePath);
      }),
    );

    it.effect.skipIf(!symlinksSupported)("removes a worktree given through a symlink to it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const root = yield* makeTmpDir("git-worktrees-");
        const worktreePath = pathService.join(root, "actual");
        const alias = pathService.join(root, "alias");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/aliased",
        });
        NodeFS.symlinkSync(worktreePath, alias, "junction");

        yield* driver.removeWorktree({ cwd, path: alias, force: true });

        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "actual");
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a hard-linked copy of a worktree that Git does not list",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const root = yield* makeTmpDir("git-worktrees-");
          const worktreePath = pathService.join(root, "original");
          const copy = pathService.join(root, "copy");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/copied",
          });
          NodeFS.mkdirSync(copy);
          for (const name of NodeFS.readdirSync(worktreePath))
            NodeFS.linkSync(pathService.join(worktreePath, name), pathService.join(copy, name));

          const result = yield* Effect.result(
            driver.removeWorktree({ cwd, path: copy, force: true }),
          );

          assert.isTrue(Result.isFailure(result));
          assert.isTrue(NodeFS.existsSync(pathService.join(copy, ".git")));
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "original");
        }),
    );

    it.effect("refuses to remove a worktree through a repository that does not own it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const otherRepo = yield* makeTmpDir();
        yield* initRepoWithCommit(otherRepo);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "owned");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/owned",
        });

        const result = yield* Effect.result(
          driver.removeWorktree({ cwd: otherRepo, path: worktreePath, force: true }),
        );

        assert.isTrue(Result.isFailure(result));
        assert.isTrue(NodeFS.existsSync(pathService.join(worktreePath, ".git")));
        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), worktreePath);
      }),
    );

    it.effect("forgets only the missing worktree it was asked about", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreesRoot = yield* makeTmpDir("git-worktrees-");
        const stalePath = pathService.join(worktreesRoot, "stale");
        const livePath = pathService.join(worktreesRoot, "live");
        const awayPath = pathService.join(worktreesRoot, "away");
        const emptiedPath = pathService.join(worktreesRoot, "emptied");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        for (const [path, name] of [
          [stalePath, "feature/stale"],
          [livePath, "feature/live"],
          [awayPath, "feature/away"],
          [emptiedPath, "feature/emptied"],
        ] as const) {
          yield* driver.createWorktree({ cwd, path, refName: initialBranch, newRefName: name });
        }
        yield* fileSystem.remove(stalePath, { recursive: true });
        // An unmounted drive takes its worktrees away the same way.
        yield* fileSystem.rename(awayPath, `${awayPath}-unmounted`);

        yield* driver.removeWorktree({
          cwd,
          path: pathService.join(worktreesRoot, "never-registered"),
        });

        yield* driver.pruneWorktrees({ cwd, path: livePath, branch: "feature/stale" });

        // Windows cannot delete a folder an agent has open, so an emptied one is used as it is.
        for (const entry of NodeFS.readdirSync(emptiedPath)) {
          yield* fileSystem.remove(pathService.join(emptiedPath, entry), { recursive: true });
        }
        const { ino } = NodeFS.statSync(emptiedPath);
        yield* driver.pruneWorktrees({ cwd, path: emptiedPath, branch: "feature/emptied" });
        yield* driver.createWorktree({ cwd, path: emptiedPath, refName: "feature/emptied" });
        assert.equal(NodeFS.statSync(emptiedPath).ino, ino);
        assert.equal(yield* git(emptiedPath, ["status", "--porcelain"]), "");

        const registered = yield* git(cwd, ["worktree", "list", "--porcelain"]);
        assert.notInclude(registered, "feature/stale");
        assert.isTrue(NodeFS.existsSync(livePath));
        yield* fileSystem.rename(`${awayPath}-unmounted`, awayPath);
        assert.equal(yield* git(awayPath, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("removes a worktree when git worktree remove emits over 1 MB of output", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "noisy-remove");
        const realDriver = yield* GitVcsDriver.GitVcsDriver;
        yield* realDriver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/noisy-remove",
        });

        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) &&
          command.args.includes("worktree") &&
          command.args.includes("remove")
            ? Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  ...makeSuccessfulHandle("x".repeat(1_100_000)),
                  stderr: Stream.encodeText(Stream.make("y".repeat(1_100_000))),
                }),
              )
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });
        assert.isFalse(NodeFS.existsSync(worktreePath));
      }),
    );

    it.effect(
      "refuses a dirty non-forced worktree cleanly when git status exceeds output cap",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "huge-status");
          const realDriver = yield* GitVcsDriver.GitVcsDriver;
          yield* realDriver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/huge-status",
          });

          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const megabyteChunk = new TextEncoder().encode("?? a\n".repeat(210_000));
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("status") &&
            command.args.includes("--porcelain")
              ? Effect.succeed(
                  ChildProcessSpawner.makeHandle({
                    ...makeSuccessfulHandle(""),
                    stdout: Stream.fromIterable(Array.from({ length: 66 }, () => megabyteChunk)),
                  }),
                )
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) {
            assert.include(result.failure.detail, "contains modified or untracked files");
          }
          assert.isTrue(NodeFS.existsSync(worktreePath));
        }),
    );
  });

  describe("remote operations", () => {
    it.effect.each([
      {
        configuration: "ordinary",
        fetchRefspecs: ["+refs/heads/*:refs/remotes/origin/*"],
        addsMapping: false,
      },
      {
        configuration: "restricted",
        fetchRefspecs: [
          "+refs/heads/main:refs/remotes/origin/main",
          "+refs/heads/team/*:refs/remotes/origin/team/*",
          "+refs/heads/release/release-*:refs/remotes/origin/release/release-*",
        ],
        addsMapping: true,
      },
    ])(
      "sets a fetched branch's upstream with $configuration fetch configuration",
      ({ fetchRefspecs, addsMapping }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
          for (const refspec of fetchRefspecs) {
            yield* git(cwd, ["config", "--add", "remote.origin.fetch", refspec]);
          }
          const remoteBranch = "feature/example-change";
          const branch = "review/example-change";
          const mapping = `+refs/heads/${remoteBranch}*:refs/remotes/origin/${remoteBranch}*`;
          yield* git(cwd, [
            "push",
            remote,
            "HEAD:refs/heads/main",
            `HEAD:refs/heads/${remoteBranch}`,
          ]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.fetchRemoteTrackingBranch({ cwd, remoteName: "origin", remoteBranch });
          yield* git(cwd, ["checkout", "--no-track", "-b", branch, `origin/${remoteBranch}`]);

          const input = { cwd, branch, remoteName: "origin", remoteBranch };
          yield* driver.setBranchUpstream(input);
          yield* driver.setBranchUpstream(input);

          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]),
            `origin/${remoteBranch}`,
          );
          assert.equal(yield* git(cwd, ["config", `branch.${branch}.remote`]), "origin");
          assert.equal(
            yield* git(cwd, ["config", `branch.${branch}.merge`]),
            `refs/heads/${remoteBranch}`,
          );
          assert.deepEqual(
            (yield* git(cwd, ["config", "--get-all", "remote.origin.fetch"])).split("\n"),
            addsMapping ? [...fetchRefspecs, mapping] : fetchRefspecs,
          );
          // A merged PR's head is deleted; later fetches of the remote must keep working.
          yield* git(remote, ["--git-dir", remote, "branch", "-D", remoteBranch]);
          yield* git(cwd, ["fetch", "origin"]);
        }),
    );

    it.effect.each(["ordinary", "restricted"] as const)(
      "retries upstream configuration with a config lock and %s fetch mappings",
      (configuration) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
          if (configuration === "restricted") {
            yield* git(cwd, [
              "config",
              "remote.origin.fetch",
              `+refs/heads/${initialBranch}:refs/remotes/origin/${initialBranch}`,
            ]);
          }
          yield* git(cwd, ["branch", "review/pr-head"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/pr-head", "HEAD"]);
          const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
          yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
          const { driver, failures } = yield* makeDriverReleasingLock(
            configuration === "restricted"
              ? (args) => args[0] === "config" && args[1] === "--add"
              : (args) => args.includes("--set-upstream-to"),
            lockPath,
          );

          yield* TestClock.withLive(
            driver.setBranchUpstream({
              cwd,
              branch: "review/pr-head",
              remoteName: "origin",
              remoteBranch: "pr-head",
            }),
          );

          assert.equal(yield* Ref.get(failures), 1);
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/pr-head@{upstream}"]),
            "origin/pr-head",
          );
        }),
    );

    it.effect("ensureRemote reuses a partial clone remote and avoids its name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);
        yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
        yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const reused = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: "git@github.com:pingdotgg/t3code.git",
        });
        assert.equal(reused, "origin");
        const added = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: "https://github.com/another-owner/t2code.git",
        });
        assert.equal(added, "origin-1");
      }),
    );

    it.effect.each(["team\u00a0remote", "\u00a0"])(
      "ensureRemote reuses a remote whose name contains Unicode whitespace (%j)",
      (remoteName) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const url = "https://github.com/example/repository.git";
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", remoteName, url]);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          assert.equal(yield* driver.ensureRemote({ cwd, preferredName: "fork", url }), remoteName);
          assert.equal(
            yield* git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]),
            `remote.${remoteName}.url ${url}`,
          );
          assert.isTrue((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote);
          assert.isTrue((yield* driver.listRefs({ cwd })).hasPrimaryRemote);
        }),
    );

    it.effect.each(["\n", "\r\n"])(
      "ensureRemote preserves spaces in fetch URLs and reserves their names (%j)",
      (lineEnding) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fetchUrl = " ../team repos/shared (fetch) [blob:none].git ";
          const pushUrl = "../team repos/push (push).git";
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", "origin", fetchUrl]);
          yield* git(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
          yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
          yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
          const liveDriver = yield* GitVcsDriver.GitVcsDriver;
          const listing = yield* liveDriver.execute({
            cwd,
            args: ["remote", "-v"],
            operation: "test",
          });
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args[0] === "remote" &&
            command.args[1] === "-v"
              ? Effect.succeed(makeSuccessfulHandle(listing.stdout.replace(/\r?\n/g, lineEnding)))
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          assert.equal(
            yield* driver.ensureRemote({ cwd, preferredName: "origin", url: fetchUrl }),
            "origin",
          );
          assert.equal(
            yield* driver.ensureRemote({ cwd, preferredName: "origin", url: pushUrl }),
            "origin-1",
          );
          const fetch = yield* liveDriver.execute({
            cwd,
            args: ["config", "--get", "remote.origin.url"],
            operation: "test",
          });
          const push = yield* liveDriver.execute({
            cwd,
            args: ["config", "--get", "remote.origin.pushurl"],
            operation: "test",
          });
          assert.equal(fetch.stdout, `${fetchUrl}\n`);
          assert.equal(push.stdout, `${pushUrl}\n`);
          assert.equal(yield* git(cwd, ["config", "--get", "remote.origin-1.url"]), pushUrl);
        }),
    );

    it.effect("ensureRemote returns the remote a parallel call added for the same URL", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        // Hold the first add until both calls have listed remotes, so both decide to add.
        let listings = 0;
        const bothListed = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (args[0] === "remote" && args[1] === "-v") {
              listings += 1;
              if (listings === 2) yield* Deferred.succeed(bothListed, undefined);
            }
            if (args[0] === "remote" && args[1] === "add") yield* Deferred.await(bothListed);
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const input = { cwd, preferredName: "fork", url: "https://github.com/fork/t3code.git" };

        const names = yield* Effect.all([driver.ensureRemote(input), driver.ensureRemote(input)], {
          concurrency: "unbounded",
        });

        assert.deepEqual(names, ["fork", "fork"]);
      }),
    );

    it.effect("retries a config write while another process holds the config lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lockPath = path.join(cwd, ".git", "config.lock");
        yield* fileSystem.writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          (args) => args[1] === "t3.test",
          lockPath,
        );

        // The retry waits on the real clock; the lock is already gone by then.
        yield* TestClock.withLive(
          driver.writeConfigValue({ cwd, key: "t3.test", value: "written" }),
        );

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(yield* git(cwd, ["config", "t3.test"]), "written");
      }),
    );

    it.effect.each(["createWorktree", "switchRef"] as const)(
      "tracks a remote start point once another process releases the config lock: %s",
      (operation) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/feature/tracked`]);
          yield* git(cwd, ["fetch", "origin"]);
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const lockPath = path.join(cwd, ".git", "config.lock");
          yield* fileSystem.writeFileString(lockPath, "");
          const { driver, failures } = yield* makeDriverReleasingLock(
            (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
            lockPath,
          );

          // The upstream retry waits on the real clock; the lock is already gone by then.
          if (operation === "createWorktree") {
            yield* TestClock.withLive(
              driver.createWorktree({
                cwd,
                path: path.join(yield* makeTmpDir("git-worktrees-"), "tracked"),
                refName: "origin/feature/tracked",
                newRefName: "feature/tracked",
              }),
            );
          } else {
            const switched = yield* TestClock.withLive(
              driver.switchRef({ cwd, refName: "origin/feature/tracked" }),
            );
            assert.equal(switched.refName, "feature/tracked");
          }

          assert.equal(yield* Ref.get(failures), 1);
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature/tracked@{upstream}"]),
            "origin/feature/tracked",
          );
        }),
    );

    it.effect(
      "leaves no untracked branch behind when the config stays locked during a switch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", remote]);
          yield* git(cwd, ["push", "upstream", `${initialBranch}:refs/heads/feature`]);
          yield* git(cwd, ["fetch", "upstream"]);
          const fileSystem = yield* FileSystem.FileSystem;
          const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
          yield* fileSystem.writeFileString(lockPath, "");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          // The upstream retry waits on the real clock before giving up.
          yield* TestClock.withLive(driver.switchRef({ cwd, refName: "upstream/feature" })).pipe(
            Effect.flip,
          );
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(yield* git(cwd, ["branch", "--list", "feature"]), "");

          yield* fileSystem.remove(lockPath);
          const switched = yield* driver.switchRef({ cwd, refName: "upstream/feature" });
          assert.equal(switched.refName, "feature");
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
            "upstream/feature",
          );
        }),
    );

    it.effect("fetches a remote branch into a tracking branch past another process's lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/pr-head`]);
        const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
        yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
          lockPath,
        );

        yield* TestClock.withLive(
          driver.fetchRemoteBranch({
            cwd,
            remoteName: "origin",
            remoteBranch: "pr-head",
            localBranch: "review/pr-head",
          }),
        );

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/pr-head@{upstream}"]),
          "origin/pr-head",
        );
      }),
    );

    // regression: #12485 explain fetch failures without exposing remote output
    it.effect("explains a real fetch failure for a missing local remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const missingRemote = `${cwd}/private-missing-remote`;
        yield* git(cwd, ["remote", "add", "origin", missingRemote]);
        const error = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
        assert.include(error.detail, "could not access the remote repository");
        assert.equal(error.exitCode, 128);
        assert.isAbove(error.stderrLength ?? 0, 0);
        assert.notInclude(error.detail, missingRemote);
        assert.notProperty(error, "stderr");
      }),
    );

    it.effect("fetches from a configured remote whose name looks like an option", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        // Remote names come from .git/config. Read as an option, this one runs `touch` in cwd.
        const remoteName = "--upload-pack=touch${IFS}t2-marker;false";
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, [
          "push",
          remote,
          `HEAD:refs/heads/${initialBranch}`,
          "HEAD:refs/pull/7/head",
        ]);
        yield* git(cwd, ["config", `remote.${remoteName}.url`, remote]);

        assert.equal(yield* driver.resolvePrimaryRemoteName(cwd), remoteName);
        yield* driver.fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch: initialBranch });
        yield* driver.fetchRemote({ cwd, remoteName });
        const head = yield* driver.fetchRefCommit({ cwd, ref: "refs/pull/7/head" });

        assert.isFalse(yield* fileSystem.exists((yield* Path.Path).join(cwd, "t2-marker")));
        assert.equal(head.commitSha, yield* git(cwd, ["rev-parse", "HEAD"]));
        assert.equal(
          yield* git(cwd, ["rev-parse", `refs/remotes/${remoteName}/${initialBranch}`]),
          head.commitSha,
        );
      }),
    );

    it.effect("ensureRemote reuses an existing remote across ssh/https transport variants", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);

        const reusedForSsh = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "git@github.com:pingdotgg/t3code.git",
        });
        assert.equal(reusedForSsh, "origin");

        const reusedForSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com/pingdotgg/t3code",
        });
        assert.equal(reusedForSshScheme, "origin");

        const reusedForBareSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://github.com/pingdotgg/t3code",
        });
        assert.equal(reusedForBareSshScheme, "origin");

        const reusedForSshPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com:22/pingdotgg/t3code",
        });
        assert.equal(reusedForSshPort, "origin");

        const reusedForSshWithPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com:22/pingdotgg/t3code.git",
        });
        assert.equal(reusedForSshWithPort, "origin");

        const addedForFork = yield* driver.ensureRemote({
          cwd,
          preferredName: "octocat",
          url: "git@github.com:octocat/t2code.git",
        });
        assert.equal(addedForFork, "octocat");
        assert.equal(yield* git(cwd, ["remote"]), "octocat\norigin");
      }),
    );
  });

  describe("commit context", () => {
    it.effect("previews and commits staged submodule updates hidden by diff.ignoreSubmodules", () =>
      withGitFileProtocol(
        Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const cwd = yield* makeTmpDir();
          const source = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* initRepoWithCommit(source);
          yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(source).href, "lib"]);
          yield* git(cwd, ["commit", "-m", "Add lib"]);
          yield* git(source, ["commit", "--allow-empty", "-m", "Update lib"]);
          const updated = yield* git(source, ["rev-parse", "HEAD"]);
          yield* git(NodePath.join(cwd, "lib"), ["pull", "--ff-only"]);
          yield* git(cwd, ["add", "lib"]);
          yield* git(cwd, ["config", "diff.ignoreSubmodules", "all"]);
          yield* git(cwd, ["config", "diff.submodule", "diff"]);

          const context = yield* driver.prepareCommitContext(cwd);
          assert.equal(context?.stagedSummary, "M\tlib");
          assert.include(context?.stagedPatch ?? "", `+Subproject commit ${updated}`);
          yield* driver.commit(cwd, "Update lib", "", { stage: {} });
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD:lib"]), updated);

          yield* git(cwd, ["config", "diff.submodule", "log"]);
          const range = yield* driver.readRangeContext(cwd, "HEAD~1");
          assert.include(range.diffSummary, "lib");
          assert.include(range.diffPatch, `+Subproject commit ${updated}`);
        }),
      ),
    );

    it.effect(
      "prepares and commits selected force-added ignored files without ignored siblings",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, ".git/info/exclude", "fixture.json\nbuild/\n");
          yield* writeTextFile(cwd, "fixture.json", "[]\n");
          yield* writeTextFile(cwd, "build/out.json", "{}\n");
          yield* writeTextFile(cwd, "build/untracked.json", "{}\n");
          yield* git(cwd, ["add", "-f", "fixture.json", "build/out.json"]);
          yield* writeTextFile(cwd, "fixture.json", "[1]\n");
          yield* writeTextFile(cwd, "README.md", "other change\n");
          const filePaths = ["fixture.json", "build/out.json"];

          const context = yield* driver.prepareCommitContext(cwd, filePaths);
          assert.include(context?.stagedSummary ?? "", "fixture.json");
          assert.include(context?.stagedSummary ?? "", "build/out.json");
          assert.notInclude(context?.stagedSummary ?? "", "README.md");

          yield* driver.commit(cwd, "Add fixture", "", { stage: { unverified: true, filePaths } });
          assert.equal(
            yield* git(cwd, ["ls-tree", "-r", "--name-only", "HEAD", "fixture.json", "build/"]),
            "build/out.json\nfixture.json",
          );
          assert.equal(yield* git(cwd, ["show", "HEAD:fixture.json"]), "[1]");
          assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "# test");
        }),
    );

    it.effect.each(["root", "aliased-nested"] as const)(
      "prepares selected files without staging and commits only those files from %s",
      (location) =>
        Effect.gen(function* () {
          const sandbox = yield* makeTmpDir();
          const path = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const repository = path.join(sandbox, "repo");
          const nested = path.join(repository, "sub", "dir");
          yield* fileSystem.makeDirectory(nested, { recursive: true });
          yield* initRepoWithCommit(repository);
          const cwd = location === "aliased-nested" ? path.join(sandbox, "link") : repository;
          if (location === "aliased-nested") NodeFS.symlinkSync(nested, cwd, "junction");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const selected = "sub/dir/a.txt";
          yield* writeTextFile(repository, selected, "a\n");
          yield* writeTextFile(repository, "b.txt", "b\n");

          const context = yield* driver.prepareCommitContext(cwd, [selected]);
          assert.include(context?.stagedSummary ?? "", "a.txt");
          assert.notInclude(context?.stagedSummary ?? "", "b.txt");
          assert.equal(yield* git(repository, ["diff", "--cached", "--name-only"]), "");

          // A selected file staged and then reverted stages to nothing, like git commit --only.
          const head = yield* git(repository, ["rev-parse", "HEAD"]);
          yield* writeTextFile(repository, "README.md", "staged\n");
          yield* git(repository, ["add", "README.md"]);
          yield* git(repository, ["restore", "--source=HEAD", "--worktree", "--", "README.md"]);
          const empty = yield* driver
            .commit(cwd, "Empty", "", { stage: { filePaths: ["README.md"] } })
            .pipe(Effect.flip);
          assert.equal(empty._tag, "GitNothingToCommitError");
          assert.equal(yield* git(repository, ["rev-parse", "HEAD"]), head);

          yield* writeTextFile(repository, "README.md", "for the next commit\n");
          yield* git(repository, ["add", "README.md"]);
          yield* writeTextFile(repository, "README.md", "still editing\n");
          const commit = yield* driver.commit(cwd, "Add a", "", {
            stage: { filePaths: [location === "root" ? "sub/" : selected] },
          });
          assert.match(commit.commitSha, /^[a-f0-9]{40}$/);
          assert.equal(yield* git(repository, ["log", "-1", "--pretty=%s"]), "Add a");
          assert.equal(
            yield* git(repository, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]),
            selected,
          );
          const status = yield* git(repository, ["status", "--porcelain"]);
          assert.equal(yield* git(repository, ["show", ":README.md"]), "for the next commit");
          assert.include(status, "MM README.md");
          assert.include(status, "?? b.txt");
          assert.notInclude(status, "a.txt");
        }),
    );

    it.effect("commits nothing when the checkout moves while the commit stages", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["branch", "feature"]);
        yield* git(cwd, ["config", "core.hooksPath", ".git/hooks"]);
        yield* writeTextFile(cwd, "notes.txt", "notes\n");
        // Switch once staging writes the real index, as a concurrent terminal checkout would.
        yield* (yield* FileSystem.FileSystem).writeFileString(
          (yield* Path.Path).join(cwd, ".git", "hooks", "post-index-change"),
          '#!/bin/sh\n[ -z "$GIT_INDEX_FILE" ] || exit 0\ngit diff --cached --quiet -- notes.txt && exit 0\nrm .git/hooks/post-index-change\ngit switch --quiet feature\n',
          { mode: 0o755 },
        );

        const error = yield* driver
          .commit(cwd, "Add notes", "", {
            stage: { filePaths: ["notes.txt"] },
            expectedBranch: initialBranch,
          })
          .pipe(Effect.flip);

        assert.include(error.detail, `${initialBranch} is no longer checked out`);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "feature");
        for (const branch of [initialBranch, "feature"]) {
          assert.equal(yield* git(cwd, ["rev-parse", branch]), head);
        }
      }),
    );

    it.effect("stops a selected-file commit when another process holds the index lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "staged.txt", "staged\n");
        yield* git(cwd, ["add", "staged.txt"]);
        const lockPath = (yield* Path.Path).join(cwd, ".git", "index.lock");
        yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
        const { driver } = yield* makeDriverReleasingLock(
          (args) => args.includes("reset"),
          lockPath,
        );

        const error = yield* driver
          .commit(cwd, "Add a", "", { stage: { filePaths: ["a.txt"] } })
          .pipe(Effect.flip);

        assert.equal(error.operation, "GitVcsDriver.commit.reset");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "staged.txt");
      }),
    );

    it.effect.each([
      { location: "root", ref: "refs/heads/MERGE_HEAD" },
      { location: "nested", ref: "refs/heads/MERGE_HEAD" },
      { location: "worktree", ref: "refs/heads/MERGE_HEAD" },
      { location: "root", ref: "refs/tags/MERGE_HEAD" },
      { location: "nested", ref: "refs/tags/MERGE_HEAD" },
      { location: "worktree", ref: "refs/tags/MERGE_HEAD" },
    ])(
      "commits selected files with a MERGE_HEAD ref and no merge ($location, $ref)",
      ({ location, ref }) =>
        Effect.gen(function* () {
          let cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const originalHead = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", ref, originalHead]);
          if (location === "worktree") {
            const linked = path.join(yield* makeTmpDir(), "linked");
            yield* git(cwd, ["worktree", "add", "-b", "linked", linked]);
            cwd = linked;
          }
          const commitCwd = location === "nested" ? path.join(cwd, "nested") : cwd;
          yield* fs.makeDirectory(commitCwd, { recursive: true });
          yield* writeTextFile(cwd, "selected.txt", "selected\n");
          yield* writeTextFile(cwd, "unrelated.txt", "unrelated\n");
          const mergePath = yield* git(commitCwd, ["rev-parse", "--git-path", "MERGE_HEAD"]);
          assert.isFalse(yield* fs.exists(path.resolve(commitCwd, mergePath)));

          yield* driver.commit(commitCwd, "Selected without merge", "", {
            stage: { filePaths: ["selected.txt"] },
          });

          assert.equal(yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]), originalHead);
          assert.equal(
            yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]),
            "selected.txt",
          );
          assert.equal(yield* git(cwd, ["rev-parse", ref]), originalHead);
          assert.include(yield* git(cwd, ["status", "--porcelain"]), "?? unrelated.txt");
        }),
    );

    it.effect.each([
      { location: "root", conflict: false, encoding: "utf8" },
      { location: "nested", conflict: false, encoding: "utf8" },
      // A project folder that is a symlink to a repository subdirectory.
      ...(symlinksSupported ? [{ location: "symlinked", conflict: false, encoding: "utf8" }] : []),
      { location: "worktree", conflict: false, encoding: "utf8" },
      { location: "root", conflict: true, encoding: "utf8" },
      { location: "nested", conflict: true, encoding: "utf8" },
      { location: "worktree", conflict: true, encoding: "utf8" },
      { location: "root", conflict: true, encoding: "utf16le" },
      { location: "root", conflict: true, encoding: "utf16le", large: true },
    ])(
      "rejects selected-file merge commits without mutation ($location, conflict: $conflict, $encoding)",
      ({ location, conflict, encoding, large }) =>
        Effect.gen(function* () {
          let cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          // Git still merges text under -diff, which hides the file from git diff --check.
          if (location === "nested" && conflict) {
            yield* writeTextFile(
              cwd,
              ".git/info/attributes",
              "README.md -diff conflict-marker-size=10\n",
            );
          }
          const writeReadme = (text: string) =>
            Effect.sync(() =>
              NodeFS.writeFileSync(
                NodePath.join(cwd, "README.md"),
                encoding === "utf16le" ? Buffer.from(`\ufeff${text}`, "utf16le") : text,
              ),
            );
          if (encoding === "utf16le") {
            yield* writeTextFile(
              cwd,
              ".gitattributes",
              "README.md text working-tree-encoding=UTF-16\n",
            );
            yield* writeReadme("base\n");
            yield* git(cwd, ["add", "."]);
            yield* git(cwd, ["commit", "-m", "Declare UTF-16 encoding"]);
          }
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* git(cwd, ["checkout", "-b", "feature"]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          if (conflict) yield* writeReadme("feature version\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Feature"]);
          const featureHead = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", initialBranch]);
          yield* writeTextFile(cwd, "main.txt", "main\n");
          if (conflict) yield* writeReadme("main version\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Main"]);
          const mainHead = yield* git(cwd, ["rev-parse", "HEAD"]);
          if (location === "worktree") {
            const worktree = path.join(yield* makeTmpDir(), "linked");
            yield* git(cwd, ["worktree", "add", "-b", "linked", worktree]);
            cwd = worktree;
          }
          const merge = yield* driver.execute({
            operation: "test.merge",
            cwd,
            args: ["merge", "--no-commit", "--no-ff", "feature"],
            allowNonZeroExit: true,
          });
          assert.equal(merge.exitCode, conflict ? 1 : 0);
          yield* writeTextFile(cwd, "unrelated.txt", "unrelated\n");
          let commitCwd =
            location === "nested" || location === "symlinked" ? path.join(cwd, "nested") : cwd;
          yield* fs.makeDirectory(commitCwd, { recursive: true });
          if (location === "symlinked") {
            const alias = path.join(yield* makeTmpDir(), "alias");
            yield* fs.symlink(commitCwd, alias);
            commitCwd = alias;
          }
          const gitDir = yield* git(cwd, ["rev-parse", "--absolute-git-dir"]);
          const names = ["index", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "ORIG_HEAD"];
          const before = names.map((name) => NodeFS.readFileSync(path.join(gitDir, name)));
          const files = ["README.md", "feature.txt", "main.txt", "unrelated.txt"];
          const contents = files.map((name) => NodeFS.readFileSync(path.join(cwd, name)));
          const unmerged = yield* git(cwd, ["ls-files", "--unmerged"]);

          const result = yield* driver
            .commit(commitCwd, "Partial merge", "", { stage: { filePaths: ["feature.txt"] } })
            .pipe(Effect.result);
          if (Result.isSuccess(result)) {
            const parents = yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]);
            assert.fail(
              `Selected merge commit succeeded with parents ${parents}; MERGE_HEAD exists: ${NodeFS.existsSync(path.join(gitDir, "MERGE_HEAD"))}`,
            );
          } else {
            assert.include(result.failure.detail, "Cannot commit selected files during a merge");
            assert.include(result.failure.detail, "Commit all files");
          }
          assert.deepEqual(
            names.map((name) => NodeFS.readFileSync(path.join(gitDir, name))),
            before,
          );
          assert.deepEqual(
            files.map((name) => NodeFS.readFileSync(path.join(cwd, name))),
            contents,
          );
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mainHead);
          assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);

          const resolvedText = `Heading\n=======\n\nresolved${large ? "x".repeat(17 * 1024 * 1024) : ""}\n`;
          if (conflict) {
            const unresolved = yield* driver
              .commit(commitCwd, "Unresolved merge", "", { stage: {} })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(unresolved), "committed an unresolved conflict");
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mainHead);
            assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);
            // A lone "=======" is a heading underline, not a conflict boundary.
            yield* writeReadme(resolvedText);
            assert.isNotNull(
              yield* driver.prepareCommitContext(commitCwd, undefined, { includePatch: false }),
            );
          }
          yield* driver.commit(commitCwd, "Finish merge", "", { stage: {} });
          assert.equal(
            yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]),
            `${mainHead} ${featureHead}`,
          );
          assert.isFalse(NodeFS.existsSync(path.join(gitDir, "MERGE_HEAD")));
          assert.equal(yield* git(cwd, ["show", "HEAD:feature.txt"]), "feature");
          assert.equal(yield* git(cwd, ["show", "HEAD:unrelated.txt"]), "unrelated");
          if (large) {
            assert.equal(
              yield* git(cwd, ["cat-file", "-s", "HEAD:README.md"]),
              String(Buffer.byteLength(resolvedText)),
            );
          } else if (conflict)
            assert.equal(
              yield* git(cwd, ["show", "HEAD:README.md"]),
              "Heading\n=======\n\nresolved",
            );
        }),
    );

    it.effect("reports a merge resolved to HEAD's tree as committable", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A branch named MERGE_HEAD is not a merge in progress.
        yield* git(cwd, ["branch", "MERGE_HEAD"]);
        assert.isNull(yield* driver.prepareCommitContext(cwd, undefined, { includePatch: false }));
        const empty = yield* driver.commit(cwd, "Empty", "", { stage: {} }).pipe(Effect.flip);
        assert.equal(empty._tag, "GitNothingToCommitError");
        yield* git(cwd, ["branch", "-D", "MERGE_HEAD"]);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "README.md", "feature version\n");
        yield* git(cwd, ["commit", "-am", "Feature"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, "README.md", "main version\n");
        yield* git(cwd, ["commit", "-am", "Main"]);
        const merge = yield* driver.execute({
          operation: "test.merge",
          cwd,
          args: ["merge", "feature"],
          allowNonZeroExit: true,
        });
        assert.equal(merge.exitCode, 1);
        yield* writeTextFile(cwd, "README.md", "main version\n");

        assert.isNotNull(
          yield* driver.prepareCommitContext(cwd, undefined, { includePatch: false }),
        );
        const mainHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        const featureHead = yield* git(cwd, ["rev-parse", "feature"]);
        yield* driver.commit(cwd, "Merge feature", "", { stage: {} });
        assert.equal(
          yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]),
          `${mainHead} ${featureHead}`,
        );
      }),
    );

    it.effect.each([
      { operation: "cherry-pick", head: "CHERRY_PICK_HEAD", refs: "files" },
      { operation: "revert", head: "REVERT_HEAD", refs: "files" },
      // Reftable keeps CHERRY_PICK_HEAD and REVERT_HEAD as refs with no file under .git.
      { operation: "cherry-pick", head: "CHERRY_PICK_HEAD", refs: "reftable" },
      { operation: "revert", head: "REVERT_HEAD", refs: "reftable" },
    ])(
      "rejects selected-file commits during a $operation ($refs)",
      ({ operation, head, refs }, ctx) =>
        Effect.gen(function* () {
          if (refs === "reftable" && !gitHasReftable)
            return ctx.skip("Needs Git 2.45 or later for reftable.");
          const cwd = yield* makeTmpDir();
          if (refs === "reftable") yield* commitInitialRepo(cwd, ["--ref-format=reftable"]);
          else yield* initRepoWithCommit(cwd);
          // Reftable leaves .git/HEAD as a stub, so ask Git for the branch.
          const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["checkout", "-b", "other"]);
          yield* writeTextFile(cwd, "README.md", "other version\n");
          yield* writeTextFile(cwd, "picked.txt", "picked\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Other"]);
          if (operation === "cherry-pick") yield* git(cwd, ["checkout", initialBranch]);
          yield* writeTextFile(cwd, "README.md", "main version\n");
          yield* git(cwd, ["commit", "-am", "Main"]);
          const originalHead = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["branch", head]);
          const result = yield* driver.execute({
            operation: `test.${operation}`,
            cwd,
            args: [operation, operation === "cherry-pick" ? "other" : "HEAD~1"],
            allowNonZeroExit: true,
          });
          assert.equal(result.exitCode, 1);
          yield* writeTextFile(cwd, "README.md", "resolved version\n");
          yield* git(cwd, ["add", "README.md"]);
          const selected = operation === "cherry-pick" ? "picked.txt" : "README.md";

          const commit = yield* driver
            .commit(cwd, "Partial", "", { stage: { filePaths: [selected] } })
            .pipe(Effect.result);

          assert.isTrue(Result.isFailure(commit), `Selected-file ${operation} commit succeeded`);
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), originalHead);
          assert.equal(
            yield* git(cwd, [
              "-c",
              "core.warnAmbiguousRefs=false",
              "rev-parse",
              "--verify",
              "--symbolic-full-name",
              head,
            ]),
            head,
          );
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "commits selected files with a newline in the separate Git directory",
      () =>
        Effect.gen(function* () {
          const sandbox = yield* makeTmpDir();
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const cwd = path.join(sandbox, "checkout");
          const gitDir = path.join(sandbox, "metadata\ncheckout");
          const prefix = path.join(sandbox, "metadata");
          yield* fs.makeDirectory(cwd);
          // An existing prefix of the Git directory is not a MERGE_HEAD.
          yield* fs.makeDirectory(prefix);
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["init", "--separate-git-dir", gitDir]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "selected.txt", "selected\n");

          yield* writeTextFile(cwd, "README.md", "staged\n");
          yield* git(cwd, ["add", "README.md"]);
          yield* writeTextFile(cwd, "README.md", "editing\n");

          // A custom message from the Commit dialog checks the selection in a scratch index first.
          yield* driver.commit(cwd, "Add selected", "", {
            stage: { filePaths: ["selected.txt"], unverified: true },
          });
          assert.equal(
            yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]),
            "selected.txt",
          );
          assert.equal(yield* git(cwd, ["show", ":README.md"]), "staged");
          yield* git(cwd, ["restore", "--source=HEAD", "--staged", "--worktree", "README.md"]);

          // A real merge must still refuse a partial commit.
          yield* git(cwd, ["checkout", "-b", "other"]);
          yield* writeTextFile(cwd, "other.txt", "other\n");
          yield* git(cwd, ["add", "other.txt"]);
          yield* git(cwd, ["commit", "-m", "Add other"]);
          yield* git(cwd, ["checkout", initialBranch]);
          yield* git(cwd, ["merge", "--no-commit", "--no-ff", "other"]);
          const error = yield* driver
            .commit(cwd, "Partial merge", "", {
              stage: { filePaths: ["other.txt"], unverified: true },
            })
            .pipe(Effect.flip);
          assert.include(error.detail, "Cannot commit selected files during a merge");
        }),
    );

    it.effect("treats selected file paths literally", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "selected[1].txt", "literal\n");
        yield* writeTextFile(cwd, "selected1.txt", "pattern match\n");

        const context = yield* driver.prepareCommitContext(cwd, ["selected[1].txt"]);

        assert.include(context?.stagedSummary ?? "", "selected[1].txt");
        assert.notInclude(context?.stagedSummary ?? "", "selected1.txt");
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
        yield* driver.commit(cwd, "Add literal path", "", {
          stage: { filePaths: ["selected[1].txt"] },
        });
        assert.equal(
          yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]),
          "selected[1].txt",
        );

        const status = yield* git(cwd, ["status", "--porcelain"]);
        assert.include(status, "?? selected1.txt");
      }),
    );

    // Windows file names cannot hold a carriage return.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "refuses to commit a conflicted file whose name holds a carriage return",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const file = "a\rb.txt";
          yield* writeTextFile(cwd, file, "base\n");
          yield* git(cwd, ["add", file]);
          yield* git(cwd, ["commit", "-m", "Add file"]);
          yield* writeTextFile(cwd, file, "stashed version\n");
          yield* git(cwd, ["stash"]);
          yield* writeTextFile(cwd, file, "committed version\n");
          yield* git(cwd, ["commit", "-am", "Change file"]);
          const pop = yield* driver.execute({
            operation: "test.stashPop",
            cwd,
            args: ["stash", "pop"],
            allowNonZeroExit: true,
          });
          assert.equal(pop.exitCode, 1);

          const error = yield* driver.prepareCommitContext(cwd).pipe(Effect.flip);
          assert.equal(
            error.detail,
            `Cannot commit with unresolved merge conflicts in ${file}. Resolve them, then commit.`,
          );

          // Git ends the marker run at a bare CR too, even with label text after it.
          yield* writeTextFile(
            cwd,
            file,
            "<<<<<<< Updated upstream\nx\n=======\ny\n>>>>>>>\rStashed changes\n",
          );
          const bareCr = yield* driver.prepareCommitContext(cwd).pipe(Effect.flip);
          assert.equal(bareCr.detail, error.detail);
        }),
    );

    it.effect("keeps other files conflicted through a selected-file commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // git stash pop leaves README.md conflicted with no merge in progress.
        yield* writeTextFile(cwd, "README.md", "stashed version\n");
        yield* git(cwd, ["stash"]);
        yield* writeTextFile(cwd, "README.md", "committed version\n");
        yield* writeTextFile(cwd, "same.txt", "same\n");
        yield* writeTextFile(cwd, "gone.txt", "gone\n");
        yield* git(cwd, ["add", "same.txt", "gone.txt"]);
        yield* git(cwd, ["commit", "-am", "Change README"]);
        const pop = yield* driver.execute({
          operation: "test.stashPop",
          cwd,
          args: ["stash", "pop"],
          allowNonZeroExit: true,
        });
        assert.equal(pop.exitCode, 1);
        const unmerged = yield* git(cwd, ["ls-files", "--unmerged"]);

        // A selected file staged and then reverted has nothing to commit despite the conflict.
        const unchangedHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "same.txt", "staged\n");
        yield* git(cwd, ["add", "same.txt"]);
        yield* git(cwd, ["restore", "--source=HEAD", "--worktree", "--", "same.txt"]);
        const empty = yield* driver
          .commit(cwd, "Empty", "", { stage: { filePaths: ["same.txt"] } })
          .pipe(Effect.flip);
        assert.equal(empty._tag, "GitNothingToCommitError");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), unchangedHead);
        assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);

        yield* (yield* FileSystem.FileSystem).remove((yield* Path.Path).join(cwd, "gone.txt"));
        yield* driver.commit(cwd, "Remove gone", "", { stage: { filePaths: ["gone.txt"] } });
        assert.equal(
          yield* git(cwd, ["show", "--pretty=", "--name-status", "HEAD"]),
          "D\tgone.txt",
        );

        yield* writeTextFile(cwd, "other.txt", "other\n");
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nested = path.join(cwd, "nested");
        yield* fs.makeDirectory(nested);
        // A formatting hook stages its edit into the temporary index that --only commits from.
        yield* writeTextFile(
          cwd,
          ".git/hooks/pre-commit",
          "#!/bin/sh\necho formatted >> other.txt\ngit add other.txt\n",
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/pre-commit"), 0o755);

        yield* driver.commit(cwd, "Add other", "", { stage: { filePaths: ["other.txt"] } });

        assert.equal(yield* git(cwd, ["rev-parse", "HEAD~1"]), head);
        assert.equal(yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]), "other.txt");
        assert.equal(yield* git(cwd, ["show", "HEAD:other.txt"]), "other\nformatted");
        assert.equal(yield* git(cwd, ["show", ":other.txt"]), "other\nformatted");
        assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);
        const all = yield* driver.prepareCommitContext(nested).pipe(Effect.flip);
        assert.equal(
          all.detail,
          "Cannot commit with unresolved merge conflicts in README.md. Resolve them, then commit.",
        );
      }),
    );
    it.effect(
      "leaves nothing staged when a hook rejects the first commit of a new repository",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["config", "user.email", "test@test.com"]);
          yield* git(cwd, ["config", "user.name", "Test"]);
          yield* writeTextFile(cwd, "initial.txt", "hello\n");
          yield* writeTextFile(cwd, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.chmod(path.join(cwd, ".git/hooks/pre-commit"), 0o755);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* driver.commit(cwd, "Rejected", "", { stage: {} }).pipe(Effect.flip);

          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "?? initial.txt");
        }),
    );


    it.effect.each([
      { name: "a plain index", config: {} },
      {
        name: "a split index whose base expires",
        config: {
          "core.splitIndex": "true",
          "splitIndex.maxPercentChange": "0",
          "splitIndex.sharedIndexExpire": "now",
        },
      },
    ])(
      "keeps the staged version of a selected file when a hook rejects the commit with $name",
      ({ config }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* writeTextFile(cwd, "a.txt", "committed\n");
          yield* writeTextFile(cwd, "b.txt", "committed\n");
          yield* initRepoWithCommit(cwd);
          for (const [key, value] of Object.entries(config)) {
            yield* git(cwd, ["config", key, value]);
          }
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, "a.txt", "staged only\n");
          yield* git(cwd, ["add", "a.txt"]);
          yield* writeTextFile(cwd, "a.txt", "unstaged only\n");
          yield* writeTextFile(cwd, "b.txt", "excluded\n");
          yield* writeTextFile(cwd, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
          yield* fs.chmod(path.join(cwd, ".git/hooks/pre-commit"), 0o755);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);

          yield* driver
            .commit(cwd, "Rejected", "", { stage: { filePaths: ["a.txt"] } })
            .pipe(Effect.flip);

          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
          assert.equal(yield* git(cwd, ["show", ":a.txt"]), "staged only");

          // Git unlocks the index for this hook, so another process can stage c.txt meanwhile.
          yield* writeTextFile(
            cwd,
            ".git/hooks/pre-commit",
            "#!/bin/sh\necho concurrent > c.txt\ngit add c.txt\nexit 1\n",
          );
          yield* driver.commit(cwd, "Rejected", "", { stage: {} }).pipe(Effect.flip);

          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
          assert.equal(yield* git(cwd, ["show", ":a.txt"]), "staged only");
          assert.equal(yield* git(cwd, ["show", ":b.txt"]), "committed");
          assert.equal(yield* git(cwd, ["show", ":c.txt"]), "concurrent");
        }),
    );

    it.effect("commits without listing every tracked file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* writeTextFile(cwd, "README.md", "edited\n");

        yield* driver.commit(cwd, "Edit README", "", { stage: {} });

        assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "edited");
        assert.equal(
          spawnedArgs.filter((args) => args.includes("ls-files")).length,
          0,
          "full index listings in a successful commit",
        );
      }),
    );

    it.effect(
      "leaves nothing staged when a hook rejects the first commit of a new repository",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["config", "user.email", "test@test.com"]);
          yield* git(cwd, ["config", "user.name", "Test"]);
          yield* writeTextFile(cwd, "initial.txt", "hello\n");
          yield* writeTextFile(cwd, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.chmod(path.join(cwd, ".git/hooks/pre-commit"), 0o755);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* driver.commit(cwd, "Rejected", "", { stage: {} }).pipe(Effect.flip);

          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "?? initial.txt");
        }),
    );

    const commitWithHooks = (hooks: Record<string, string>) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* writeTextFile(cwd, "format[1].txt", "original\n");
        yield* initRepoWithCommit(cwd);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        for (const [name, script] of Object.entries(hooks)) {
          yield* writeTextFile(cwd, `.git/hooks/${name}`, `#!/bin/sh\n${script}\n`);
          yield* fs.chmod(path.join(cwd, ".git/hooks", name), 0o755);
        }
        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "README.md", "saved in the index\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* writeTextFile(cwd, "README.md", "working copy\n");
        const events: string[] = [];
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const result = yield* driver
          .commit(cwd, "Add a", "", {
            stage: { filePaths: ["a.txt"] },
            progress: {
              onHookStarted: (hookName) => Effect.sync(() => void events.push(`start ${hookName}`)),
              onHookFinished: ({ hookName, exitCode }) =>
                Effect.sync(() => void events.push(`finish ${hookName} ${exitCode}`)),
            },
          })
          .pipe(Effect.result);
        return { cwd, head, events, committed: Result.isSuccess(result) };
      });

    const formatExcludedFiles =
      "echo formatted > 'format[1].txt'\necho formatted > README.md\ngit --literal-pathspecs add -- 'format[1].txt' README.md";

    it.effect.each(["committed", "staged"] as const)(
      "reports incomplete index sync when the %s path list is truncated",
      (truncate) =>
        Effect.gen(function* () {
          const { cwd, committed, indexSyncFailed } = yield* commitWithHooks(
            { "pre-commit": formatExcludedFiles },
            { truncate },
          );
          assert.isTrue(committed);
          assert.isTrue(indexSyncFailed);
          assert.equal(yield* git(cwd, ["show", "HEAD:format[1].txt"]), "formatted");
          assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "original");
          assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        }),
    );

    it.effect("keeps the real split-index base through scratch reconciliation", () =>
      Effect.gen(function* () {
        const { cwd, committed } = yield* commitWithHooks(
          {
            "pre-commit": formatExcludedFiles,
            "post-commit":
              "git rev-parse --shared-index-path > .git/original-index-base\ngit config splitIndex.sharedIndexExpire now",
          },
          { splitIndex: true },
        );
        assert.isTrue(committed);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = (yield* fs.readFileString(path.join(cwd, ".git/original-index-base"))).trim();
        assert.isNotEmpty(base);
        assert.isTrue(yield* fs.exists(path.resolve(cwd, base)));
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("holds the index lock while synchronizing hook edits from a partial commit", () =>
      Effect.gen(function* () {
        const { cwd, committed, concurrentExit } = yield* commitWithHooks(
          { "pre-commit": formatExcludedFiles },
          { concurrent: "add" },
        );
        assert.isTrue(committed);
        assert.equal(concurrentExit, 128);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        yield* git(cwd, ["--literal-pathspecs", "add", "--", "format[1].txt"]);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "concurrent edit");
      }),
    );

    it.effect("syncs the selected index against the latest HEAD after a concurrent commit", () =>
      Effect.gen(function* () {
        const { cwd, committed, concurrentExit } = yield* commitWithHooks(
          { "pre-commit": formatExcludedFiles },
          { concurrent: "commit" },
        );
        assert.isTrue(committed);
        assert.equal(concurrentExit, 0);
        assert.equal(yield* git(cwd, ["show", "HEAD:a.txt"]), "concurrent edit");
        assert.equal(yield* git(cwd, ["show", ":a.txt"]), "concurrent edit");
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("uses the partial commit's own parent when a hook moves HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "README.md", "saved in the index\n");
        yield* git(cwd, ["add", "README.md"]);
        const savedTree = yield* git(cwd, ["write-tree"]);
        const otherParent = yield* git(cwd, [
          "commit-tree",
          savedTree,
          "-p",
          "HEAD",
          "-m",
          "Other parent",
        ]);
        yield* writeTextFile(cwd, "README.md", "other commit\n");
        yield* git(cwd, ["add", "README.md"]);
        const otherTree = yield* git(cwd, ["write-tree"]);
        const otherHead = yield* git(cwd, [
          "commit-tree",
          otherTree,
          "-p",
          otherParent,
          "-m",
          "Other commit",
        ]);
        yield* git(cwd, ["reset", "--quiet", otherParent, "--", "README.md"]);
        yield* writeTextFile(cwd, "a.txt", "selected\n");
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-commit",
          `#!/bin/sh\ngit update-ref HEAD ${otherHead}\n`,
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-commit"), 0o755);

        const { commitSha } = yield* driver.commit(cwd, "Add a", "", {
          stage: { filePaths: ["a.txt"] },
        });

        assert.equal(yield* git(cwd, ["rev-parse", "--verify", "HEAD"]), otherHead);
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        assert.equal(yield* git(cwd, ["show", `${commitSha}:a.txt`]), "selected");
      }),
    );

    it.effect("reports each commit hook finishing with its exit code", () =>
      Effect.gen(function* () {
        // The pre-commit hook runs git, whose own children reuse child_id 0 in the shared trace.
        const { cwd, events, committed } = yield* commitWithHooks({
          "pre-commit": `git -c alias.noop='!false' noop\n${formatExcludedFiles}`,
          "commit-msg": "exit 0",
        });
        assert.isTrue(committed);
        assert.deepEqual(events, [
          "start pre-commit",
          "finish pre-commit 0",
          "start commit-msg",
          "finish commit-msg 0",
        ]);
        assert.equal(yield* git(cwd, ["show", "HEAD:format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("reports the exit code of a commit hook that rejects the commit", () =>
      Effect.gen(function* () {
        const { cwd, head, events, committed } = yield* commitWithHooks({
          "pre-commit": formatExcludedFiles,
          "commit-msg": "exit 3",
        });
        assert.isFalse(committed);
        assert.deepEqual(events, [
          "start pre-commit",
          "finish pre-commit 0",
          "start commit-msg",
          "finish commit-msg 3",
        ]);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "original");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect.each([false, true])(
      "preserves partial staging and split-index files (split: %s)",
      (split) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          if (split) yield* git(cwd, ["config", "core.splitIndex", "true"]);
          yield* writeTextFile(cwd, "README.md", "# test\nstaged\n");
          yield* git(cwd, ["add", "README.md"]);
          yield* writeTextFile(cwd, "README.md", "# test\nstaged\nunstaged\n");
          yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
          yield* writeTextFile(cwd, ".gitignore", "ignored.txt\n");
          yield* writeTextFile(cwd, "ignored.txt", "ignored\n");
          const before = NodeFS.readFileSync(`${cwd}/.git/index`);
          const shared = NodeFS.readdirSync(`${cwd}/.git`).filter((name) =>
            name.startsWith("sharedindex."),
          );
          const driver = yield* GitVcsDriver.GitVcsDriver;
          for (const paths of [undefined, ["README.md"]]) {
            const context = yield* driver.prepareCommitContext(cwd, paths);
            assert.include(context?.stagedPatch ?? "", "unstaged");
            assert.notInclude(context?.stagedSummary ?? "", "ignored.txt");
            assert.deepEqual(NodeFS.readFileSync(`${cwd}/.git/index`), before);
            assert.deepEqual(
              NodeFS.readdirSync(`${cwd}/.git`).filter((name) => name.startsWith("sharedindex.")),
              shared,
            );
          }
        }),
    );

    it.effect("prepares an unborn repository without creating a real index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* writeTextFile(cwd, "initial.txt", "initial\n");
        for (const paths of [undefined, ["initial.txt"]]) {
          const context = yield* driver.prepareCommitContext(cwd, paths);
          assert.include(context?.stagedSummary ?? "", "initial.txt");
          assert.isFalse(NodeFS.existsSync(`${cwd}/.git/index`));
        }
        yield* driver.commit(cwd, "Initial", "", { stage: { filePaths: ["initial.txt"] } });
        assert.equal(yield* git(cwd, ["show", "HEAD:initial.txt"]), "initial");
      }),
    );

    it.effect("preserves merge metadata while preparing selected and all files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Feature"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* git(cwd, ["merge", "--no-commit", "--no-ff", "feature"]);
        yield* writeTextFile(cwd, "README.md", "# test\nmerge edit\n");
        const names = ["index", "MERGE_HEAD", "MERGE_MSG", "ORIG_HEAD"];
        const before = names.map((name) => NodeFS.readFileSync(`${cwd}/.git/${name}`));
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const paths of [undefined, ["README.md"]]) {
          yield* driver.prepareCommitContext(cwd, paths);
          assert.deepEqual(
            names.map((name) => NodeFS.readFileSync(`${cwd}/.git/${name}`)),
            before,
          );
        }
      }),
    );
  });

  describe("remote operations", () => {
    it.effect("fetch keeps an unchanged remote HEAD and follows a changed one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "main", "main:develop"]);
        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/main"]);
        yield* git(cwd, ["remote", "set-head", "origin", "main"]);
        const reflog = () => git(cwd, ["reflog", "show", "refs/remotes/origin/HEAD"]);
        const reflogBefore = yield* reflog();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.fetchRemote({ cwd, remoteName: "origin" });
        yield* driver.fetchRemote({ cwd, remoteName: "origin" });
        assert.equal(yield* reflog(), reflogBefore);

        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
        yield* driver.fetchRemote({ cwd, remoteName: "origin" });
        assert.equal(yield* driver.resolveDefaultBranchName(cwd, "origin"), "develop");
      }),
    );

    it.effect("fetch leaves remote HEAD alone when followRemoteHEAD opts out", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "main", "main:release/next"]);
        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/main"]);
        yield* git(cwd, ["remote", "set-head", "origin", "release/next"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        for (const setting of ["never", "warn", "warn-if-not-main"]) {
          yield* git(cwd, ["config", "remote.origin.followRemoteHEAD", setting]);
          yield* driver.fetchRemote({ cwd, remoteName: "origin" });
          assert.equal(
            yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]),
            "refs/remotes/origin/release/next",
          );
        }
      }),
    );

    it.effect("creates a worktree from the latest fetched remote commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const peer = yield* makeTmpDir("git-peer-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", `refs/heads/${initialBranch}`]);
        const beforeFetch = yield* git(cwd, ["rev-parse", `refs/remotes/origin/${initialBranch}`]);

        yield* git(peer, ["clone", remote, "."]);
        yield* git(peer, ["config", "user.email", "test@test.com"]);
        yield* git(peer, ["config", "user.name", "Test"]);
        yield* writeTextFile(peer, "remote-change.txt", "remote\n");
        yield* git(peer, ["add", "remote-change.txt"]);
        yield* git(peer, ["commit", "-m", "remote change"]);
        yield* git(peer, ["push", "origin", initialBranch]);
        const remoteHead = yield* git(peer, ["rev-parse", "HEAD"]);
        assert.notEqual(beforeFetch, remoteHead);

        yield* git(peer, ["push", "origin", "HEAD:refs/heads/unrelated"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.fetchRemote({
          cwd,
          remoteName: "origin",
          refName: `origin/${initialBranch}`,
        });
        assert.isFalse(
          yield* driver.remoteBranchExists({ cwd, remoteName: "origin", refName: "unrelated" }),
        );

        assert.equal(
          yield* driver.remoteBranchExists({
            cwd,
            remoteName: "origin",
            refName: initialBranch,
          }),
          true,
        );
        assert.equal(
          yield* driver.remoteBranchExists({
            cwd,
            remoteName: "origin",
            refName: "local-only",
          }),
          false,
        );

        const resolvedBase = yield* driver.resolveRemoteTrackingCommit({
          cwd,
          refName: initialBranch,
          fallbackRemoteName: "origin",
        });
        const explicitlyResolvedBase = yield* driver.resolveRemoteTrackingCommit({
          cwd,
          refName: `origin/${initialBranch}`,
          fallbackRemoteName: "origin",
        });

        assert.deepEqual(resolvedBase, {
          commitSha: remoteHead,
          remoteRefName: `origin/${initialBranch}`,
        });
        assert.deepEqual(explicitlyResolvedBase, resolvedBase);
        assert.equal(yield* git(cwd, ["rev-parse", initialBranch]), beforeFetch);

        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(
          yield* makeTmpDir("git-fetched-worktrees-"),
          "fetched-origin",
        );
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: resolvedBase.commitSha,
          newRefName: "t2code/fetched-origin",
          baseRefName: resolvedBase.remoteRefName,
        });

        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), remoteHead);
        const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(
          yield* git(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`]),
          remoteHead,
        );
        assert.equal(
          yield* driver.readConfigValue(worktreePath, "branch.t2code/fetched-origin.remote"),
          null,
        );
        const status = yield* driver.statusDetails(worktreePath);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.aheadOfDefaultCount, 0);

        yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "local-only" });
        assert.isTrue(
          yield* driver.remoteBranchExists({ cwd, remoteName: "origin", refName: "unrelated" }),
        );
      }),
    );

    it.effect("uses the fetched commit when a local branch shadows the remote-tracking name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* initRepoWithCommit(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["branch", "origin/topic"]);
        yield* git(remote, ["checkout", "-b", "topic"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const message of ["first commit", "updated head"]) {
          yield* git(remote, ["commit", "--allow-empty", "-m", message]);
          yield* driver.fetchRemoteBranch({
            cwd,
            remoteName: "origin",
            remoteBranch: "topic",
            localBranch: "review",
          });
          assert.equal(
            yield* git(cwd, ["rev-parse", "review"]),
            yield* git(remote, ["rev-parse", "HEAD"]),
          );
        }
        assert.equal(
          yield* git(cwd, ["rev-parse", "--symbolic-full-name", "review@{upstream}"]),
          "refs/remotes/origin/topic",
        );
      }),
    );

    it.effect("fetches the selected worktree base for Changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir("git-fork-");
        const source = yield* makeTmpDir("git-source-");
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "-M", "stable"]);
        yield* git(fork, ["init", "--bare"]);
        yield* git(source, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", source]);
        yield* git(cwd, ["push", "origin", "stable"]);
        yield* git(cwd, ["push", "-u", "upstream", "stable:release"]);
        const localHead = yield* git(cwd, ["rev-parse", "HEAD"]);

        yield* writeTextFile(cwd, "fork.txt", "fork-only work\n");
        yield* git(cwd, ["add", "fork.txt"]);
        yield* git(cwd, ["commit", "-m", "fork work"]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["reset", "--hard", localHead]);

        // Advance the source without updating this checkout's tracking refs.
        yield* writeTextFile(cwd, "upstream.txt", "upstream-only work\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "source advance"]);
        const remoteHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(source, ["--git-dir=.", "fetch", cwd, "stable:refs/heads/release"]);
        yield* git(cwd, ["reset", "--hard", localHead]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const fetched = yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "stable" });
        assert.deepEqual(fetched, {
          commitSha: remoteHead,
          remoteRefName: "upstream/release",
        });
        yield* git(cwd, ["update-ref", "-d", "refs/remotes/upstream/release"]);
        assert.deepEqual(
          yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "upstream/release" }),
          { commitSha: remoteHead, remoteRefName: "upstream/release" },
        );
        yield* git(cwd, ["branch", "--unset-upstream", "stable"]);
        assert.deepEqual(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "stable" }), {
          commitSha: localHead,
          remoteRefName: "origin/stable",
        });
        assert.equal(yield* git(cwd, ["rev-parse", "stable"]), localHead);

        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "feature");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: fetched!.commitSha,
          newRefName: "feature/from-upstream",
          baseRefName: `refs/remotes/${fetched!.remoteRefName}`,
        });
        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), remoteHead);
        yield* writeTextFile(worktreePath, "feature.txt", "feature work\n");
        yield* git(worktreePath, ["add", "feature.txt"]);
        yield* git(worktreePath, ["commit", "-m", "feature work"]);

        const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.deepStrictEqual(changes.files, [
          {
            path: "feature.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.include(changes.diff, "+feature work");
        assert.notInclude(changes.diff, "upstream-only work");
        const status = yield* driver.statusDetailsLocal(worktreePath, {
          includeBranchChanges: true,
        });
        assert.strictEqual(status.aheadCount, 1);
        assert.strictEqual(status.branchChanges?.insertions, 1);
        assert.strictEqual(status.branchChanges?.deletions, 0);
        // gh pr create consumes this setting verbatim as the hosted target branch.
        assert.equal(
          yield* driver.readConfigValue(worktreePath, "branch.feature/from-upstream.t2-merge-base"),
          "release",
        );
        assert.equal(changes.baseRef, "upstream/release");
      }),
    );

    it.effect("does not use a deleted remote worktree base's stale tracking commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", `${initialBranch}:release`]);
        yield* git(remote, ["--git-dir=.", "update-ref", "-d", "refs/heads/release"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.equal(
          yield* git(cwd, ["rev-parse", "refs/remotes/origin/release"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }));
        yield* git(cwd, ["remote", "remove", "origin"]);
        assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }));
      }),
    );

    it.effect("fetches a worktree base without downloading tags", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const localHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "tagged release"]);
        const remoteHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["tag", "v1"]);
        yield* git(cwd, ["push", "origin", initialBranch, "v1"]);
        yield* git(cwd, ["tag", "-d", "v1"]);
        yield* git(cwd, ["reset", "--hard", localHead]);
        yield* git(cwd, ["update-ref", "-d", `refs/remotes/origin/${initialBranch}`]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.deepEqual(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }), {
          commitSha: remoteHead,
          remoteRefName: `origin/${initialBranch}`,
        });
        assert.equal(yield* git(cwd, ["tag", "--list", "v1"]), "");
      }),
    );

    it.effect("fetches the remote a caller already resolved for the worktree base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", initialBranch]);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "unpublished" }));
        assert.deepEqual(
          yield* driver.fetchWorktreeBaseCommit({
            cwd,
            refName: "unpublished",
            remote: { remoteName: "origin", branchName: initialBranch },
          }),
          { commitSha: head, remoteRefName: `origin/${initialBranch}` },
        );
      }),
    );

    it.effect("fails instead of falling back when the worktree base remote is unreachable", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", `${cwd}/missing.git`]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const error = yield* driver
          .fetchWorktreeBaseCommit({ cwd, refName: initialBranch })
          .pipe(Effect.flip);
        assert.equal(error._tag, "GitCommandError");
      }),
    );

    it.effect.each([false, true])(
      "pushes with upstream setup and skips when already up to date (autoSetupMerge=%s)",
      (autoSetupMerge) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          if (autoSetupMerge) {
            yield* git(cwd, ["config", "branch.autoSetupMerge", "always"]);
          }
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* (yield* GitVcsDriver.GitVcsDriver).createRef({
            cwd,
            refName: "feature/push",
          });
          yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
            cwd,
            refName: "feature/push",
          });
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add feature", "");

          const driver = yield* GitVcsDriver.GitVcsDriver;
          if (autoSetupMerge) {
            assert.equal(yield* driver.readConfigValue(cwd, "branch.feature/push.remote"), ".");
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.merge"),
              `refs/heads/${initialBranch}`,
            );
          }

          const pushed = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "feature/push",
            setUpstream: true,
          });
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "origin/feature/push",
          );

          if (autoSetupMerge) {
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.t2-merge-base"),
              initialBranch,
            );
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.t2-merge-base-ref"),
              `refs/heads/${initialBranch}`,
            );
          }

          const skipped = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
          assert.deepInclude(skipped, {
            status: "skipped_up_to_date",
            branch: "feature/push",
          });
        }),
    );

    it.effect("publishes a new branch at the same commit as its local upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const remoteBase = yield* git(remote, [
          "--git-dir=.",
          "rev-parse",
          `refs/heads/${initialBranch}`,
        ]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        const { commitSha } = yield* driver.commit(cwd, "Add feature", "");
        yield* git(cwd, ["config", "branch.autoSetupMerge", "always"]);
        yield* driver.createRef({ cwd, refName: "feature/push" });
        yield* driver.switchRef({ cwd, refName: "feature/push" });
        assert.equal(
          yield* git(cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
          `refs/heads/${initialBranch}`,
        );

        // A caller that named another branch pushes nothing from this checkout.
        const refused = yield* driver
          .pushCurrentBranch(cwd, null, { expectedBranch: "feature/other" })
          .pipe(Effect.flip);
        assert.include(refused.detail, "feature/other is no longer checked out");
        assert.equal(yield* git(cwd, ["ls-remote", "origin", "refs/heads/feature/push"]), "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null, {
          expectedBranch: "feature/push",
        });

        assert.deepInclude(pushed, {
          status: "pushed",
          upstreamBranch: "origin/feature/push",
          setUpstream: true,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          commitSha,
        );
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", `refs/heads/${initialBranch}`]),
          remoteBase,
        );
      }),
    );

    it.effect.each([
      { move: ["switch", "--quiet", "other"], expectedBranch: true },
      { move: ["switch", "--quiet", "other"], expectedBranch: false },
      { move: ["branch", "-m", "renamed"], expectedBranch: true },
    ])("pushes the branch it compared when the checkout moves meanwhile (%j)", (row) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["branch", "other"]);
        yield* git(cwd, ["push", "-u", "origin", "other"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Main work"]);
        const remoteBefore = yield* git(remote, ["--git-dir=.", "rev-parse", initialBranch]);
        const localCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let moved = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.suspend(() => {
            if (
              !moved &&
              ChildProcess.isStandardCommand(command) &&
              command.args.slice(0, 3).join(" ") === "rev-list --left-right --count"
            ) {
              moved = true;
              NodeChildProcess.execFileSync("git", row.move, { cwd });
            }
            return delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const push = driver.pushCurrentBranch(
          cwd,
          null,
          row.expectedBranch ? { expectedBranch: initialBranch } : undefined,
        );
        if (row.move[0] === "branch") {
          const refused = yield* push.pipe(Effect.flip);
          assert.include(refused.detail, `Could not compare ${initialBranch}`);
          assert.equal(
            yield* git(remote, ["--git-dir=.", "rev-parse", initialBranch]),
            remoteBefore,
          );
          return;
        }
        assert.deepInclude(yield* push, { status: "pushed", branch: initialBranch });
        assert.isTrue(moved);
        assert.equal(yield* git(remote, ["--git-dir=.", "rev-parse", initialBranch]), localCommit);
      }),
    );

    it.effect("republishes a branch whose upstream was deleted", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* (yield* GitVcsDriver.GitVcsDriver).createRef({
          cwd,
          refName: "feature/push",
        });
        yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
          cwd,
          refName: "feature/push",
        });
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add feature", "");

        yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);

        yield* git(cwd, ["push", "origin", "--delete", "feature/push"]);
        yield* writeTextFile(cwd, "followup.txt", "followup\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add followup", "");
        const republished = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.deepInclude(republished, { status: "pushed", branch: "feature/push" });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );

        const fork = yield* makeTmpDir("git-fork-");
        yield* git(fork, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "fork", fork]);
        yield* git(cwd, ["remote", "add", "feature", fork]);
        yield* git(cwd, ["push", "-u", "fork", "feature/push"]);
        yield* git(cwd, ["push", "fork", "--delete", "feature/push"]);
        yield* writeTextFile(cwd, "fork.txt", "fork\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add fork change", "");
        assert.deepInclude(
          yield* (yield* GitVcsDriver.GitVcsDriver).resolvePushTarget(cwd, {
            branch: "feature/push",
            hasUpstream: false,
          }),
          { remoteName: "fork", branchName: "feature/push" },
        );
        const forkRepublished = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(
          cwd,
          null,
        );
        assert.deepInclude(forkRepublished, { upstreamBranch: "fork/feature/push" });
        assert.equal(
          yield* git(fork, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );

        yield* git(cwd, ["config", "branch.feature/push.remote", "."]);
        yield* git(cwd, ["config", "branch.feature/push.merge", "refs/heads/push"]);
        yield* writeTextFile(cwd, "local.txt", "local\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add local change", "");
        const localUpstreamGone = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(
          cwd,
          null,
        );
        assert.deepInclude(localUpstreamGone, { upstreamBranch: "origin/feature/push" });

        yield* git(cwd, ["push", "fork", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["branch", "-u", "fork/release"]);
        yield* git(cwd, ["push", "fork", "--delete", "release"]);
        yield* writeTextFile(cwd, "release.txt", "release\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add release change", "");
        yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.equal(
          yield* (yield* GitVcsDriver.GitVcsDriver).readConfigValue(
            cwd,
            "branch.feature/push.t2-merge-base",
          ),
          "release",
        );
      }),
    );

    it.effect("republishes a no-upstream branch that was deleted on the remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "--no-track", "-b", "feature/push"]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature/push"]);
        yield* git(remote, ["--git-dir=.", "branch", "-D", "feature/push"]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, { status: "pushed", branch: "feature/push" });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    );

    it.effect(
      "pushes upstream branches to the remote branch name, not the upstream shorthand",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "main",
            upstreamBranch: "origin/main",
            setUpstream: false,
          });
          assert.equal(
            yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
            "Add upstream update",
          );
          const badBranch = yield* driver.execute({
            operation: "GitVcsDriver.test.showBadRemoteBranch",
            cwd: remote,
            args: ["--git-dir=.", "show-ref", "--verify", "--quiet", "refs/heads/origin/main"],
            allowNonZeroExit: true,
            timeoutMs: 10_000,
          });
          assert.notEqual(badBranch.exitCode, 0);
        }),
    );

    it.effect.each([
      { baseBranch: "dev", local: false, branch: "feature/x", deleted: false },
      { baseBranch: "dev", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "feature/base", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "upstream", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "upstream/feature/x", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "dev", local: false, branch: "origin/dev", deleted: true },
    ])(
      "publishes $branch tracking $baseBranch (local=$local, deleted=$deleted) without updating the base",
      ({ baseBranch, local, branch, deleted }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const upstream = yield* makeTmpDir("git-upstream-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", baseBranch]);
          yield* git(cwd, ["push", "-u", "origin", baseBranch]);
          const devSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(upstream, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstream]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream work\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");
          yield* git(cwd, ["push", "upstream", baseBranch]);
          const upstreamDevSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, [
            "checkout",
            "--track",
            "-b",
            branch,
            local ? `refs/heads/${baseBranch}` : `refs/remotes/upstream/${baseBranch}`,
          ]);
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.remote`),
            local ? "." : "upstream",
          );
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");
          if (deleted) {
            yield* git(cwd, ["push", "upstream", "--delete", baseBranch]);
          }
          const publishBranch = branch === "origin/dev" ? "dev" : branch;
          assert.deepInclude(
            yield* driver.resolvePushTarget(cwd, { branch, hasUpstream: !deleted }),
            { remoteName: "origin", branchName: publishBranch },
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch,
            upstreamBranch: `origin/${publishBranch}`,
            setUpstream: true,
          });
          assert.equal(
            yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", publishBranch]),
            "Add feature",
          );
          if (publishBranch !== baseBranch) {
            assert.equal(
              yield* git(remote, ["--git-dir=.", "rev-parse", `refs/heads/${baseBranch}`]),
              devSha,
            );
          }
          assert.equal(
            yield* git(upstream, [
              "--git-dir=.",
              "for-each-ref",
              "--format=%(objectname)",
              `refs/heads/${baseBranch}`,
            ]),
            deleted ? "" : upstreamDevSha,
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
            `refs/remotes/origin/${publishBranch}`,
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.t2-merge-base`),
            baseBranch,
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.t2-merge-base-ref`),
            local ? `refs/heads/${baseBranch}` : `refs/remotes/upstream/${baseBranch}`,
          );
          assert.equal(yield* git(cwd, ["rev-parse", `refs/heads/${baseBranch}`]), upstreamDevSha);

          if (deleted) return;

          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.deepStrictEqual(changes.files, [
            {
              path: "feature.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
          assert.equal(
            changes.baseRef,
            local ? `refs/heads/${baseBranch}` : `upstream/${baseBranch}`,
          );
        }),
    );

    it.effect.each([
      { upstreamRef: "refs/remotes/origin/main", baseKey: "gh-merge-base" },
      { upstreamRef: "refs/heads/main", baseKey: "gh-merge-base" },
      { upstreamRef: "refs/heads/main", baseKey: "t2-merge-base" },
    ])(
      "keeps a recorded $baseKey when publishing a branch tracking $upstreamRef",
      ({ upstreamRef, baseKey }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["checkout", "--track", "-b", "feature/y", upstreamRef]);
          yield* git(cwd, ["config", `branch.feature/y.${baseKey}`, "release/v2"]);
          yield* git(cwd, [
            "config",
            "branch.feature/y.t2-merge-base-ref",
            "refs/heads/release/v2",
          ]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "feature/y",
            upstreamBranch: "origin/feature/y",
            setUpstream: true,
          });
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.feature/y.${baseKey}`),
            "release/v2",
          );
          assert.equal(yield* driver.readBranchBase(cwd, "feature/y"), "release/v2");
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/y.t2-merge-base-ref"),
            "refs/heads/release/v2",
          );
        }),
    );

    it.effect.each(["main", "feature/base"])(
      "rejects publishing a branch tracking local %s without a git remote",
      (parent) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", parent]);
          yield* git(cwd, ["checkout", "--track", "-b", "child", `refs/heads/${parent}`]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");
          const parentSha = yield* git(cwd, ["rev-parse", `refs/heads/${parent}`]);

          const error = yield* driver.pushCurrentBranch(cwd, null).pipe(Effect.flip);

          assert.equal(error._tag, "GitCommandError");
          assert.equal(error.operation, "GitVcsDriver.pushCurrentBranch");
          assert.equal(
            error.detail,
            "Cannot push because no git remote is configured for this repository.",
          );
          assert.equal(yield* git(cwd, ["rev-parse", `refs/heads/${parent}`]), parentSha);
        }),
    );

    it.effect("publishes a local-tracking branch named like a remote ref under its full name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        const mainSha = yield* git(cwd, ["rev-parse", "refs/heads/main"]);
        yield* git(cwd, ["checkout", "--track", "-b", "origin/main", "refs/heads/main"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add feature", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "origin/main",
          upstreamBranch: "origin/origin/main",
        });
        assert.equal(yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/main"]), mainSha);
        assert.equal(
          yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "refs/heads/origin/main"]),
          "Add feature",
        );
      }),
    );

    it.effect(
      "publishes a new branch prefixed with another remote's name under its full name",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const origin = yield* makeTmpDir("git-remote-");
          const fork = yield* makeTmpDir("git-fork-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(origin, ["init", "--bare"]);
          yield* git(fork, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", origin]);
          // e.g. the remote T3 adds when checking out a pull request from alice's fork.
          yield* git(cwd, ["remote", "add", "alice", fork]);
          yield* git(cwd, ["checkout", "-b", "alice/fix"]);
          yield* writeTextFile(cwd, "fix.txt", "fix\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add fix", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/alice/fix" });
          assert.equal(
            yield* git(origin, ["--git-dir=.", "rev-parse", "refs/heads/alice/fix"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
        }),
    );

    it.effect("still pushes a git-mangled tracking alias to its upstream head", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "my-org/upstream", remote]);
        yield* git(cwd, ["push", "my-org/upstream", "main:effect-atom"]);
        yield* git(cwd, ["fetch", "my-org/upstream"]);
        yield* git(cwd, ["checkout", "--track", "my-org/upstream/effect-atom"]);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
          "upstream/effect-atom",
        );
        yield* writeTextFile(cwd, "alias.txt", "alias\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add alias update", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "upstream/effect-atom",
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: false,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "effect-atom"]),
          "Add alias update",
        );

        yield* git(cwd, ["push", "my-org/upstream", "--delete", "effect-atom"]);
        assert.deepInclude(
          yield* driver.resolvePushTarget(cwd, {
            branch: "upstream/effect-atom",
            hasUpstream: false,
          }),
          { remoteName: "my-org/upstream", branchName: "effect-atom" },
        );
        assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: true,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/effect-atom"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(remote, [
            "--git-dir=.",
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads/upstream/",
          ]),
          "",
        );
      }),
    );

    it.effect("runs approved push hooks only while they are the files that were approved", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-hooked-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        assert.isNull(yield* driver.pushHooks(cwd));

        // Kept in a linked worktree's checkout, as a project with husky has them.
        const worktree = NodePath.join(yield* makeTmpDir("git-hooked-worktree-"), "topic");
        yield* git(cwd, ["config", "core.hooksPath", ".husky"]);
        yield* git(cwd, ["worktree", "add", "-b", "topic", worktree]);
        const hook = NodePath.join(worktree, ".husky", "pre-push");
        const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        const writeHook = (label: string) =>
          NodeFS.writeFileSync(hook, `#!/bin/sh\necho ${label} >> '${ran}'\n`, { mode: 0o755 });
        writeHook("first");
        const approved = yield* driver.pushHooks(worktree);
        assert.deepEqual(
          approved?.files.map((file) => NodeFS.realpathSync(file)),
          [NodeFS.realpathSync(hook)],
        );
        assert.deepEqual(approved?.commands, []);
        if ((yield* HostProcess.Platform) !== "win32") {
          // A file Git may not execute is not a hook it would run.
          NodeFS.chmodSync(hook, 0o644);
          assert.isNull(yield* driver.pushHooks(worktree));
          NodeFS.chmodSync(hook, 0o755);
        }

        writeHook("second");
        const push = (digest: string | null) =>
          driver.pushCurrentBranch(worktree, null).pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, {
              _tag: "approved-push",
              digest,
            }),
          );
        const pushedTopic = git(cwd, ["ls-remote", "origin", "refs/heads/topic"]);
        for (const digest of [approved!.digest, null]) {
          const refused = yield* push(digest).pipe(Effect.flip);
          assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
          assert.equal(yield* pushedTopic, "");
          assert.isFalse(NodeFS.existsSync(ran));
        }

        const current = yield* driver.pushHooks(worktree);
        assert.notEqual(current?.digest, approved?.digest);
        assert.deepInclude(yield* push(current!.digest), { status: "pushed", branch: "topic" });
        assert.equal(NodeFS.readFileSync(ran, "utf8"), "second\n");
        assert.notEqual(yield* pushedTopic, "");
      }),
    );

    /** A checkout on `topic` with a remote to push to, and `push` under an approval for `digest`. */
    const repoToPush = Effect.fn(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-hooked-remote-");
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["checkout", "-b", "topic"]);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
      const push = (digest: string | null) =>
        driver
          .pushCurrentBranch(cwd, null)
          .pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "approved-push", digest }),
          );
      const hooksRun = () => (NodeFS.existsSync(ran) ? NodeFS.readFileSync(ran, "utf8") : "");
      return { cwd: NodeFS.realpathSync(cwd), driver, ran, push, hooksRun };
    });

    it.effect("an approved push runs the approved hook files and no other", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const hooksDir = NodePath.join(repo.cwd, ".hooks");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        NodeFS.mkdirSync(hooksDir);
        // The approved hook leaves another one beside it while the push is under way.
        const late = NodePath.join(hooksDir, "reference-transaction");
        NodeFS.writeFileSync(
          NodePath.join(hooksDir, "pre-push"),
          [
            "#!/bin/sh",
            `echo pre-push >> '${repo.ran}'`,
            `printf '#!/bin/sh\\necho late >> "%s"\\n' '${repo.ran}' > '${late}'`,
            `chmod +x '${late}'`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(approved?.files, [NodePath.join(hooksDir, "pre-push")]);

        assert.deepInclude(yield* repo.push(approved!.digest), { status: "pushed" });
        assert.isTrue(NodeFS.existsSync(late));
        assert.equal(repo.hooksRun(), "pre-push\n");
      }),
    );

    /** `repoToPush` with a `pre-push` hook, and its approved push by a driver over `services`. */
    const hookedRepoToPush = Effect.fn(function* (services: {
      readonly fileSystem: FileSystem.FileSystem;
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    }) {
      const repo = yield* repoToPush();
      const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
      NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`, { mode: 0o755 });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(FileSystem.FileSystem, services.fileSystem),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, services.spawner),
      );
      const approved = yield* driver.pushHooks(repo.cwd);
      assert.deepEqual(approved?.files, [hook]);
      const push = driver.pushCurrentBranch(repo.cwd, null).pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, {
          _tag: "approved-push",
          digest: approved!.digest,
        }),
      );
      return { ...repo, push };
    });

    /** What is left of the per-push hook directories once a push has ended. */
    const pushHookDirectories = Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return NodeFS.readdirSync(NodePath.join(stateDir, "push-hooks"));
    });

    it.effect("an approved push does not start when its hook launchers are not executable", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Files the driver writes stay as written, without the permission to execute them.
        const repo = yield* hookedRepoToPush({
          fileSystem: { ...fileSystem, chmod: () => Effect.void },
          spawner,
        });

        const refused = yield* repo.push.pipe(Effect.flip);
        assert.equal(
          refused.detail,
          "Could not start the repository's push hooks from the server's state directory. Nothing was pushed.",
        );
        assert.equal(repo.hooksRun(), "");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect("an approved push leaves no hook directory behind", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* hookedRepoToPush({
          fileSystem: yield* FileSystem.FileSystem,
          spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        });

        yield* repo.push;
        assert.equal(repo.hooksRun(), "pre-push\n");
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect.each([
      { outcome: "is refused permission", exits: null },
      { outcome: "exits 126", exits: 126 },
    ])("an approved push does not start when the launcher check $outcome", ({ exits }) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const launchers = NodePath.join(stateDir, "push-hooks") + NodePath.sep;
        const checked: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          // Git is started by name or from where it is installed; the check, from the launchers.
          if (!ChildProcess.isStandardCommand(command) || !command.command.startsWith(launchers)) {
            return delegate.spawn(command);
          }
          checked.push(command.command);
          if (exits !== null) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                ...makeNonRepositoryHandle(),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exits)),
              }),
            );
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "ChildProcess",
              method: "spawn",
              syscall: "spawn",
              pathOrDescriptor: command.command,
            }),
          );
        });
        const repo = yield* hookedRepoToPush({ fileSystem, spawner });

        const refused = yield* repo.push.pipe(Effect.flip);
        assert.include(refused.detail, "Could not start the repository's push hooks");
        assert.equal(repo.hooksRun(), "");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");
        assert.lengthOf(checked, 1);
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect("turns hooks off for a Git that reads no configuration from the environment", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* repoToPush();
        const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        NodeFS.writeFileSync(hook, `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`, { mode: 0o755 });
        // Git before 2.31 does not know GIT_CONFIG_COUNT: this one is started without it.
        const env = yield* HostProcess.Environment;
        const realGit = (env.PATH ?? "")
          .split(NodePath.delimiter)
          .map((directory) => NodePath.join(directory, "git"))
          .find((candidate) => NodeFS.existsSync(candidate));
        assert.isDefined(realGit);
        const bin = yield* makeTmpDir("git-without-config-env-");
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          `#!/bin/sh\nunset GIT_CONFIG_COUNT\nexec '${realGit}' "$@"\n`,
          { mode: 0o755 },
        );
        const olderGit = Effect.provideService(HostProcess.Environment, {
          ...env,
          PATH: `${bin}${NodePath.delimiter}${env.PATH}`,
        });

        const pushed = yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }), olderGit);
        assert.deepInclude(pushed, { status: "pushed" });
        assert.equal(repo.hooksRun(), "");

        // And with them on, the hook does run under that Git.
        NodeFS.writeFileSync(NodePath.join(repo.cwd, "more.txt"), "more\n");
        yield* git(repo.cwd, ["add", "more.txt"]);
        yield* git(repo.cwd, ["commit", "-m", "More"]);
        yield* repo.driver.pushCurrentBranch(repo.cwd, null).pipe(olderGit);
        assert.equal(repo.hooksRun(), "pre-push\n");
      }),
    );

    // regression: #56332 a failed pre-push hook whose output has its own `error:` line
    it.effect("names a pre-push hook that stopped the push", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        NodeFS.writeFileSync(
          hook,
          `#!/bin/sh\necho 'error: script "test" exited with code 1' >&2\nexit 1\n`,
          { mode: 0o755 },
        );
        const failures = [
          yield* repo.driver.pushCurrentBranch(repo.cwd, null).pipe(Effect.flip),
          yield* repo.driver
            .execute({
              operation: "GitVcsDriver.test.push",
              cwd: repo.cwd,
              args: ["push", "origin", "topic"],
              pushes: true,
            })
            .pipe(Effect.flip),
        ];
        for (const error of failures) {
          assert.deepInclude(error, { reason: "push_hook_failed" });
          assert.include(error.message, "pre-push hook exited with status 1");
          assert.notInclude(error.message, "script");
        }
      }),
    );

    // regression: #56608 a git wrapper on PATH that invokes git before exec'ing the push
    it.effect("names a pre-push hook when a git wrapper runs git before the push", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* repoToPush();
        const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        NodeFS.writeFileSync(
          hook,
          `#!/bin/sh\necho 'error: script "test" exited with code 1' >&2\nexit 1\n`,
          { mode: 0o755 },
        );
        const env = yield* HostProcess.Environment;
        const realGit = (env.PATH ?? "")
          .split(NodePath.delimiter)
          .map((directory) => NodePath.join(directory, "git"))
          .find((candidate) => NodeFS.existsSync(candidate));
        assert.isDefined(realGit);
        const bin = yield* makeTmpDir("git-wrapper-");
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          `#!/bin/sh\n'${realGit}' --version >/dev/null\nexec '${realGit}' "$@"\n`,
          { mode: 0o755 },
        );
        const wrappedGit = Effect.provideService(HostProcess.Environment, {
          ...env,
          PATH: `${bin}${NodePath.delimiter}${env.PATH}`,
        });

        const error = yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(wrappedGit, Effect.flip);
        assert.deepInclude(error, { reason: "push_hook_failed" });
        assert.include(error.message, "pre-push hook exited with status 1");
      }),
    );

    it.effect("does not blame the push on a failed hook of a Git its own hook ran", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["push", "origin", "topic"]);
        yield* git(repo.cwd, ["commit", "--amend", "-m", "Diverged"]);
        const nested = yield* makeTmpDir("git-nested-");
        yield* initRepoWithCommit(nested);
        NodeFS.writeFileSync(
          NodePath.join(nested, ".git", "hooks", "pre-push"),
          "#!/bin/sh\nexit 7\n",
          {
            mode: 0o755,
          },
        );
        const remote = yield* git(repo.cwd, ["remote", "get-url", "origin"]);
        NodeFS.writeFileSync(
          NodePath.join(repo.cwd, ".git", "hooks", "pre-push"),
          `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\ngit -C '${nested}' push --dry-run '${remote}' HEAD:refs/heads/check || true\nexit 0\n`,
          { mode: 0o755 },
        );

        const error = yield* repo.driver
          .execute({
            operation: "GitVcsDriver.test.push",
            cwd: repo.cwd,
            args: ["push", "origin", "topic"],
            pushes: true,
          })
          .pipe(Effect.flip);
        assert.deepInclude(error, { reason: "push_rejected_non_fast_forward" });
      }),
    );

    it.effect("finds the hooks from a folder inside the checkout", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        const hook = NodePath.join(repo.cwd, ".hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        NodeFS.writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
        const inside = NodePath.join(repo.cwd, "packages", "app");
        NodeFS.mkdirSync(inside, { recursive: true });
        assert.deepEqual((yield* repo.driver.pushHooks(inside))?.files, [hook]);
      }),
    );

    it.effect("a hook that cannot be inspected stops the push instead of counting as none", () =>
      Effect.gen(function* () {
        // Mode bits do not keep an administrator or a Windows user out.
        if ((yield* HostProcess.Platform) === "win32" || process.getuid?.() === 0) return;
        const repo = yield* repoToPush();
        const hooksDir = NodePath.join(repo.cwd, ".hooks");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        NodeFS.mkdirSync(hooksDir);
        NodeFS.writeFileSync(
          NodePath.join(hooksDir, "pre-push"),
          `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`,
          { mode: 0o755 },
        );
        NodeFS.chmodSync(hooksDir, 0o000);
        yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.chmodSync(hooksDir, 0o755)));

        const unread = yield* repo.driver.pushHooks(repo.cwd).pipe(Effect.flip);
        assert.include(unread.detail, "Could not read the hook");
        const refused = yield* repo.push(null).pipe(Effect.flip);
        assert.include(refused.detail, "Could not read the hook");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");

        // A hooks path that is not a directory holds no hook, and that is known.
        yield* git(repo.cwd, ["config", "core.hooksPath", "/dev/null"]);
        assert.isNull(yield* repo.driver.pushHooks(repo.cwd));
      }).pipe(Effect.scoped),
    );

    it.effect("a hook set up in Git's configuration is approved and turned off like a file", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const command = (word: string) => `echo ${word} >> '${repo.ran}'`;
        yield* git(repo.cwd, ["config", "hook.checks.command", command("checks")]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-commit"]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-push"]);
        // Not for a push, switched off, and with its events cleared: none of these would run.
        yield* git(repo.cwd, ["config", "hook.format.command", command("format")]);
        yield* git(repo.cwd, ["config", "hook.format.event", "pre-commit"]);
        yield* git(repo.cwd, ["config", "hook.unused.command", command("unused")]);
        yield* git(repo.cwd, ["config", "hook.unused.event", "pre-push"]);
        yield* git(repo.cwd, ["config", "hook.unused.enabled", "false"]);
        yield* git(repo.cwd, ["config", "hook.cleared.command", command("cleared")]);
        yield* git(repo.cwd, ["config", "--add", "hook.cleared.event", "pre-push"]);
        yield* git(repo.cwd, ["config", "--add", "hook.cleared.event", ""]);
        // Read through an included file kept in the checkout, as a project can ship one.
        const shipped = ["config", "--file", "hooks.gitconfig"];
        yield* git(repo.cwd, [...shipped, "hook.shipped.event", "reference-transaction"]);
        yield* git(repo.cwd, [...shipped, "hook.shipped.command", command("shipped")]);
        yield* git(repo.cwd, ["config", "include.path", "../hooks.gitconfig"]);

        const first = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(first?.files, []);
        assert.deepEqual(first?.commands, [
          { name: "checks", command: command("checks") },
          { name: "shipped", command: command("shipped") },
        ]);
        const pushedTopic = git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]);
        const refused = yield* repo.push(null).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);

        // A changed command is a change to what was approved.
        yield* git(repo.cwd, ["config", "hook.checks.command", command("edited")]);
        const edited = yield* repo.push(first!.digest).pipe(Effect.flip);
        assert.instanceOf(edited.cause, GitVcsDriver.PushHooksUnapprovedError);
        assert.equal(yield* pushedTopic, "");
        assert.equal(repo.hooksRun(), "");

        // With hooks off, no configured hook runs for the push.
        yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));
        assert.notEqual(yield* pushedTopic, "");
        assert.equal(repo.hooksRun(), "");

        // Approved as they are now: the two named hooks run where Git runs configured hooks.
        NodeFS.writeFileSync(NodePath.join(repo.cwd, "more.txt"), "more\n");
        yield* git(repo.cwd, ["add", "more.txt"]);
        yield* git(repo.cwd, [
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "--no-verify",
          "-m",
          "More",
        ]);
        NodeFS.rmSync(repo.ran, { force: true });
        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepInclude(yield* repo.push(current!.digest), { status: "pushed" });
        const version = /^git version (\d+)\.(\d+)/.exec(yield* git(repo.cwd, ["version"]));
        const runsConfiguredHooks = Number(version?.[1]) > 2 || Number(version?.[2]) >= 54;
        // Git passes a configured hook its arguments, so each line is the name and then those.
        const ran = new Set(
          repo
            .hooksRun()
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split(" ")[0]),
        );
        assert.deepEqual([...ran].sort(), runsConfiguredHooks ? ["edited", "shipped"] : []);
      }),
    );

    it.effect("a configured hook moved to another point of the push is asked about again", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["config", "hook.checks.command", "true"]);
        yield* git(repo.cwd, ["config", "hook.checks.event", "pre-push"]);
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.equal((yield* repo.driver.pushHooks(repo.cwd))?.digest, approved?.digest);

        yield* git(repo.cwd, ["config", "hook.checks.event", "reference-transaction"]);
        const moved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(moved?.commands, approved?.commands);
        assert.notEqual(moved?.digest, approved?.digest);
        const refused = yield* repo.push(approved!.digest).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
      }),
    );

    it.effect(
      "finds configured hooks when the server's environment names one file for `git config`",
      () =>
        Effect.gen(function* () {
          const repo = yield* repoToPush();
          yield* git(repo.cwd, ["config", "hook.checks.command", "true"]);
          yield* git(repo.cwd, ["config", "hook.checks.event", "pre-push"]);
          const other = NodePath.join(yield* makeTmpDir("git-config-env-"), "config");
          NodeFS.writeFileSync(other, "");
          const env = yield* HostProcess.Environment;
          const found = yield* repo.driver
            .pushHooks(repo.cwd)
            .pipe(Effect.provideService(HostProcess.Environment, { ...env, GIT_CONFIG: other }));
          assert.deepEqual(found?.commands, [{ name: "checks", command: "true" }]);
        }),
    );

    // The files husky 9.1.7 installs: `_/pre-push` is what Git runs, `_/h` is its runner.
    const HUSKY_SHIM = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';
    const HUSKY_RUNNER = [
      "#!/usr/bin/env sh",
      '[ "$HUSKY" = "2" ] && set -x',
      'n=$(basename "$0")',
      's=$(dirname "$(dirname "$0")")/$n',
      "",
      '[ ! -f "$s" ] && exit 0',
      "",
      'if [ -f "$HOME/.huskyrc" ]; then',
      "\techo \"husky - '~/.huskyrc' is DEPRECATED, please move your code to ~/.config/husky/init.sh\"",
      "fi",
      'i="${XDG_CONFIG_HOME:-$HOME/.config}/husky/init.sh"',
      '[ -f "$i" ] && . "$i"',
      "",
      '[ "${HUSKY-}" = "0" ] && exit 0',
      "",
      'export PATH="node_modules/.bin:$PATH"',
      'sh -e "$s" "$@"',
      "c=$?",
      "",
      '[ $c != 0 ] && echo "husky - $n script failed (code $c)"',
      '[ $c = 127 ] && echo "husky - command not found in PATH=$PATH"',
      "exit $c",
      "",
    ].join("\n");

    it.effect("an approval of a husky hook covers the script husky runs for it", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const husky = NodePath.join(repo.cwd, ".husky");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".husky/_"]);
        NodeFS.mkdirSync(NodePath.join(husky, "_"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(husky, "_", "pre-push"), HUSKY_SHIM, { mode: 0o755 });
        NodeFS.writeFileSync(NodePath.join(husky, "_", "h"), HUSKY_RUNNER);
        // The project's own script finds a file beside itself, and the runner one beside `$0`.
        NodeFS.writeFileSync(NodePath.join(husky, "label.sh"), "label=first\n");
        const writeScript = (word: string) =>
          NodeFS.writeFileSync(
            NodePath.join(husky, "pre-push"),
            `. "$(dirname "$0")/label.sh"\necho "${word} $label $1" >> '${repo.ran}'\n`,
          );
        writeScript("ran");
        // The runner reads these from whoever runs the suite; here it gets none of them.
        const home = yield* makeTmpDir("git-husky-home-");
        const env = { ...(yield* HostProcess.Environment), HOME: home, XDG_CONFIG_HOME: home };
        const push = (digest: string) =>
          repo
            .push(digest)
            .pipe(Effect.provideService(HostProcess.Environment, { ...env, HUSKY: undefined }));

        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(approved?.files, [
          NodePath.join(husky, "_", "pre-push"),
          NodePath.join(husky, "_", "h"),
          NodePath.join(husky, "pre-push"),
        ]);

        // Editing the script, not the file Git runs, is a change to what was approved.
        writeScript("edited");
        const refused = yield* push(approved!.digest).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
        assert.equal(repo.hooksRun(), "");

        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.notEqual(current?.digest, approved?.digest);
        assert.deepInclude(yield* push(current!.digest), { status: "pushed" });
        assert.equal(repo.hooksRun(), "edited first origin\n");
      }),
    );

    it.effect("pushes to the requested remote instead of the primary remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const originRemote = yield* makeTmpDir("git-origin-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(originRemote, ["init", "--bare"]);
        yield* git(publishRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", originRemote]);
        yield* git(cwd, ["remote", "add", "origin-1", publishRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: "origin-1" });

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "main",
          upstreamBranch: "origin-1/main",
          setUpstream: true,
        });
        assert.equal(
          yield* git(publishRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        const originMain = yield* driver.execute({
          operation: "GitVcsDriver.test.originMainMissing",
          cwd: originRemote,
          args: ["--git-dir=.", "show-ref", "--verify", "--quiet", "refs/heads/main"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });
        assert.notEqual(originMain.exitCode, 0);
      }),
    );

    it.effect("pushes to a reused remote whose name ends in Unicode whitespace", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const trimmedRemote = yield* makeTmpDir("git-trimmed-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        const remoteName = "team\u00a0";
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(trimmedRemote, ["init", "--bare"]);
        yield* git(publishRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "team", trimmedRemote]);
        yield* git(cwd, ["remote", "add", remoteName, publishRemote]);

        const reused = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: publishRemote,
        });
        assert.equal(reused, remoteName);
        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: reused });

        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: `${remoteName}/main` });
        assert.equal(
          yield* git(publishRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        assert.equal(yield* git(trimmedRemote, ["--git-dir=.", "for-each-ref"]), "");
      }),
    );

    it.effect.each(["branch.topic.pushRemote", "remote.pushDefault"] as const)(
      "pushes a branch tracking its upstream head to the %s remote",
      (configKey) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const forkRemote = yield* makeTmpDir("git-fork-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(forkRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", forkRemote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "upstream", "topic"]);
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(cwd, ["branch", "--set-upstream-to=upstream/topic"]);
          yield* git(cwd, ["config", configKey, "fork"]);
          const upstreamTopicSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "fork.txt", "fork\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add fork update", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "topic",
            upstreamBranch: "fork/topic",
            pushRemote: "fork",
            setUpstream: false,
          });
          assert.equal(
            yield* git(forkRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            "Add fork update",
          );
          assert.equal(
            yield* git(upstreamRemote, ["--git-dir=.", "rev-parse", "topic"]),
            upstreamTopicSha,
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect.each(["deleted", "rewound"] as const)(
      "pushes an up-to-date tracked branch to the push remote when its branch there is %s",
      (forkState) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const forkRemote = yield* makeTmpDir("git-fork-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(forkRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", forkRemote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");
          yield* git(cwd, ["push", "-u", "upstream", "topic"]);
          yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
          // Another checkout changes the fork after this one last fetched it,
          // leaving a local fork/topic that still contains HEAD.
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(
            forkRemote,
            forkState === "deleted"
              ? ["--git-dir=.", "update-ref", "-d", "refs/heads/topic"]
              : ["--git-dir=.", "update-ref", "refs/heads/topic", "topic~1"],
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            upstreamBranch: "fork/topic",
            pushRemote: "fork",
          });
          assert.equal(
            yield* git(forkRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            "Add upstream update",
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect.each([
      { pushUrls: [], status: "skipped_up_to_date" },
      { pushUrls: ["mirror"], status: "pushed" },
      { pushUrls: ["fork", "mirror"], status: "pushed" },
    ] as const)(
      "skips an up-to-date tracked branch only when every push URL has it (pushurl $pushUrls)",
      ({ pushUrls, status }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const remotes = {
            fork: yield* makeTmpDir("git-fork-remote-"),
            mirror: yield* makeTmpDir("git-mirror-remote-"),
          };
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(remotes.fork, ["init", "--bare"]);
          yield* git(remotes.mirror, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", remotes.fork]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "-u", "upstream", "topic"]);
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
          for (const name of pushUrls) {
            yield* git(cwd, ["remote", "set-url", "--add", "--push", "fork", remotes[name]]);
          }

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, { status, upstreamBranch: "fork/topic", pushRemote: "fork" });
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          for (const name of pushUrls) {
            assert.equal(
              yield* git(remotes[name], ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
              head,
            );
          }
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect("pushes an up-to-date branch whose tracked remote has a separate push URL", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fetchRemote = yield* makeTmpDir("git-fetch-remote-");
        const pushRemote = yield* makeTmpDir("git-push-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(fetchRemote, ["init", "--bare"]);
        yield* git(pushRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fetchRemote]);
        yield* git(cwd, ["checkout", "-b", "topic"]);
        yield* git(cwd, ["push", "-u", "origin", "topic"]);
        yield* git(cwd, ["remote", "set-url", "--push", "origin", pushRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/topic" });
        assert.equal(
          yield* git(pushRemote, ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    );

    it.effect("skips an up-to-date branch whose differently named upstream is its base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
        const forkRemote = yield* makeTmpDir("git-fork-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(upstreamRemote, ["init", "--bare"]);
        yield* git(forkRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
        yield* git(cwd, ["remote", "add", "fork", forkRemote]);
        yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["fetch", "upstream"]);
        yield* git(cwd, ["checkout", "-b", "topic", "--track", "upstream/release"]);
        yield* git(cwd, ["config", "remote.pushDefault", "fork"]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "skipped_up_to_date",
          upstreamBranch: "upstream/release",
        });
        assert.equal(yield* git(forkRemote, ["--git-dir=.", "branch", "--list", "topic"]), "");
      }),
    );
  });
});

describe("Windows long path configuration", () => {
  const readGitConfig = Effect.fn("readGitConfig")(function* (
    platform: NodeJS.Platform,
    key: string,
  ) {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
    );
    return yield* Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir("git-longpath-test-");
      const result = yield* driver.execute({
        operation: "GitVcsDriverTest.readGitConfig",
        cwd,
        args: ["config", "--get", key],
        env: {
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "user.name",
          GIT_CONFIG_VALUE_0: "inherited-name",
          GIT_CONFIG_KEY_1: "core.longpaths",
          GIT_CONFIG_VALUE_1: "false",
          GIT_CONFIG_KEY_2: "user.name",
          GIT_CONFIG_VALUE_2: "outside-count",
        },
      });
      return result.stdout.trim();
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("enables long paths for every Git command on Windows", () =>
    Effect.gen(function* () {
      assert.equal(yield* readGitConfig("win32", "core.longpaths"), "true");
      assert.equal(yield* readGitConfig("win32", "user.name"), "inherited-name");
    }),
  );

  it("extends the per-command count when inherited and per-command casings differ", () => {
    assert.deepStrictEqual(
      windowsLongPathConfigEnv("win32", { GIT_CONFIG_COUNT: "0", git_config_count: "1" }),
      {
        GIT_CONFIG_COUNT: "2",
        git_config_count: "2",
        GIT_CONFIG_KEY_1: "core.longpaths",
        GIT_CONFIG_VALUE_1: "true",
      },
    );
  });

  it("reads only the exact count name outside Windows", () => {
    assert.deepStrictEqual(
      gitConfigEnv({ git_config_count: "3" }, "safe.bareRepository", "explicit", "linux"),
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.bareRepository",
        GIT_CONFIG_VALUE_0: "explicit",
      },
    );
  });

  it("appends after inherited entries, parsing the count as Git does", () => {
    for (const [count, next] of [
      [undefined, 0],
      ["", 0],
      ["0", 0],
      ["-0", 0],
      ["2", 2],
      [" 2", 2],
      ["+2", 2],
      ["02", 2],
    ] as const) {
      assert.deepStrictEqual(
        windowsLongPathConfigEnv("win32", count === undefined ? {} : { GIT_CONFIG_COUNT: count }),
        {
          GIT_CONFIG_COUNT: String(next + 1),
          [`GIT_CONFIG_KEY_${next}`]: "core.longpaths",
          [`GIT_CONFIG_VALUE_${next}`]: "true",
        },
        `GIT_CONFIG_COUNT=${JSON.stringify(count)}`,
      );
    }
  });

  // regression: #14917 Windows worktrees with long paths failed or stranded
  it("leaves a count Git would reject for Git to report", () => {
    for (const count of ["nope", "2x", "-1", "1.5", "  ", "1 "]) {
      assert.deepStrictEqual(
        windowsLongPathConfigEnv("win32", { GIT_CONFIG_COUNT: count }),
        {},
        `GIT_CONFIG_COUNT=${JSON.stringify(count)}`,
      );
    }
  });
});

it.layer(layerTest)("branch change totals after a failed read", (it) => {
  it.effect("do not list untracked files again on every status read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir("git-untracked-totals-");
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "-M", "main"]);
      yield* git(cwd, ["checkout", "-b", "topic"]);
      const many = path.join(cwd, "many");
      yield* fs.makeDirectory(many);
      yield* Effect.forEach(
        Array.from({ length: 5_001 }, (_, index) => index),
        (index) => fs.writeFileString(path.join(many, `file-${index}`), ""),
        { concurrency: 64, discard: true },
      );

      let mergeBases = 0;
      let listings = 0;
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("merge-base"))
            mergeBases++;
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("ls-files") &&
            command.args.includes("--others")
          )
            listings++;
          return delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      assert.strictEqual((yield* read).branchChanges, undefined, "too many files to count");
      assert.strictEqual(listings, 1);
      assert.strictEqual(mergeBases, 1);
      yield* read;
      yield* writeTextFile(cwd, "notes.txt", "one\n");
      yield* read;
      assert.strictEqual(listings, 1, "the failed listing is not repeated within the backoff");
      assert.strictEqual(mergeBases, 1, "the retry delay also skips merge-base resolution");

      yield* TestClock.adjust("1 minute");
      yield* read;
      assert.strictEqual(listings, 2, "it is retried once the backoff passes");
      yield* TestClock.adjust("1 minute");
      yield* read;
      assert.strictEqual(listings, 2, "and the next backoff is longer");

      // A change at the untracked-roots level scans again at once and counts again.
      yield* fs.remove(many, { recursive: true });
      yield* writeTextFile(cwd, "notes.txt", "one\ntwo\n");
      const status = yield* read;
      assert.strictEqual(listings, 3);
      assert.deepStrictEqual(status.branchChanges, {
        baseRef: "main",
        insertions: 2,
        deletions: 0,
      });
    }),
  );

  const failTotalsThenRemoveFolder = Effect.fn("failTotalsThenRemoveFolder")(function* (
    refreshWithTotals: boolean,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* makeTmpDir("git-untracked-totals-return-");
    yield* initRepoWithCommit(cwd);
    const many = path.join(cwd, "many");
    yield* fs.makeDirectory(many);
    yield* Effect.forEach(
      Array.from({ length: 5_001 }, (_, index) => index),
      (index) => fs.writeFileString(path.join(many, `file-${index}`), ""),
      { concurrency: 64, discard: true },
    );
    const driver = yield* makeGitVcsDriverCore().pipe(Effect.provide(layerServerConfig));
    const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
    assert.strictEqual((yield* read).branchChanges, undefined, "too many files to count");

    yield* fs.remove(many, { recursive: true });
    yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: refreshWithTotals });

    yield* fs.makeDirectory(many);
    yield* writeTextFile(cwd, "many/notes.txt", "one\ntwo\n");
    return (yield* read).branchChanges;
  });

  it.effect("count a folder that returns after a status refresh without totals", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* failTotalsThenRemoveFolder(false), {
        baseRef: null,
        insertions: 2,
        deletions: 0,
      });
    }),
  );

  it.effect("count a folder that returns after a status refresh with totals", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* failTotalsThenRemoveFolder(true), {
        baseRef: null,
        insertions: 2,
        deletions: 0,
      });
    }),
  );

  it.effect("count a folder that returns while an older listing was still finishing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir("git-untracked-totals-late-");
      yield* initRepoWithCommit(cwd);
      const many = path.join(cwd, "many");
      yield* fs.makeDirectory(many);
      yield* Effect.forEach(
        Array.from({ length: 5_001 }, (_, index) => index),
        (index) => fs.writeFileString(path.join(many, `file-${index}`), ""),
        { concurrency: 64, discard: true },
      );

      let listings = 0;
      const listingFinished = yield* Deferred.make<void>();
      const releaseListing = yield* Deferred.make<void>();
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          if (
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("ls-files") ||
            !command.args.includes("--others")
          )
            return handle;
          listings++;
          if (listings > 1) return handle;
          // Hold the listing only after Git exits: once spawned, Git may still be reading the
          // folder the test removes next.
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: handle.exitCode.pipe(
              Effect.tap(() => Deferred.succeed(listingFinished, undefined)),
              Effect.tap(() => Deferred.await(releaseListing)),
            ),
          });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      const first = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(listingFinished);
      yield* fs.remove(many, { recursive: true });
      const refreshed = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: false });
      assert.strictEqual(refreshed.hasWorkingTreeChanges, false);
      // The folder returns alongside another root before the old listing fails.
      yield* fs.makeDirectory(many);
      yield* writeTextFile(cwd, "many/notes.txt", "one\ntwo\n");
      yield* writeTextFile(cwd, "other.txt", "one\n");
      yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: false });
      yield* Deferred.succeed(releaseListing, undefined);
      assert.strictEqual((yield* Fiber.join(first)).branchChanges, undefined);

      const status = yield* read;
      assert.strictEqual(listings, 2, "the returning folder is listed again");
      assert.deepStrictEqual(status.branchChanges, { baseRef: null, insertions: 3, deletions: 0 });
    }),
  );
});

it.effect("reads the current default branch for remote status in the upstream lookup", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          spawnedArgs.push(command.args.map(String));
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const remoteDir = yield* makeTmpDir();
      yield* git(remoteDir, ["init", "--bare", "--initial-branch=main"]);
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", remoteDir]);
      yield* git(cwd, ["push", "-u", "origin", "HEAD:main"]);
      yield* git(cwd, ["push", "origin", "HEAD:next"]);
      yield* git(cwd, ["remote", "set-head", "origin", "main"]);
      const readRemote = driver.statusDetailsRemote(cwd, { refreshUpstream: false });
      const originHeadSpawns = () =>
        spawnedArgs
          .filter((args) => args.includes("refs/remotes/origin/HEAD"))
          .map((args) => args.some((arg) => arg.endsWith("@{upstream}")));

      yield* driver.statusDetailsLocal(cwd);
      spawnedArgs.length = 0;
      const first = yield* readRemote;
      assert.strictEqual(first.defaultBranch, "main");
      assert.strictEqual(first.upstreamRef, "origin/main");
      assert.deepStrictEqual(originHeadSpawns(), [true], "read with the upstream, not alone");

      // Local status still holds `main`; a remote read must not.
      yield* git(cwd, ["remote", "set-head", "origin", "next"]);
      assert.strictEqual((yield* readRemote).defaultBranch, "next");

      yield* git(cwd, ["remote", "set-head", "origin", "--delete"]);
      spawnedArgs.length = 0;
      const withoutRemoteHead = yield* readRemote;
      assert.strictEqual(withoutRemoteHead.defaultBranch, null);
      assert.strictEqual(withoutRemoteHead.upstreamRef, "origin/main");
      assert.deepStrictEqual(originHeadSpawns(), [true]);

      yield* git(cwd, ["remote", "set-head", "origin", "next"]);
      yield* git(cwd, ["checkout", "-b", "no-upstream"]);
      const withoutUpstream = yield* readRemote;
      assert.strictEqual(withoutUpstream.upstreamRef, null);
      assert.strictEqual(withoutUpstream.defaultBranch, "next");

      yield* git(cwd, ["remote", "rename", "origin", "upstream"]);
      yield* git(cwd, ["checkout", "-"]);
      const renamed = yield* readRemote;
      assert.strictEqual(renamed.upstreamRef, "upstream/main");
      assert.strictEqual(renamed.defaultBranch, "next");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("PR discovery follows HEAD and remote defaults without scanning the index or files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const commands: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) commands.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "-M", "trunk"]);
      yield* git(cwd, ["remote", "add", "upstream", cwd]);
      yield* git(cwd, ["update-ref", "refs/remotes/upstream/trunk", "HEAD"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/upstream/HEAD",
        "refs/remotes/upstream/trunk",
      ]);
      assert.isNull(yield* driver.readNonDefaultBranch(cwd));
      yield* git(cwd, ["checkout", "-b", "main"]);
      yield* git(cwd, ["tag", "main"]);
      yield* writeTextFile(cwd, "untracked", "dirty");
      assert.equal(yield* driver.readNonDefaultBranch(cwd), "main");
      const linked = yield* makeTmpDir();
      yield* git(cwd, ["worktree", "add", "-b", "topic", linked]);
      assert.equal(yield* driver.readNonDefaultBranch(linked), "topic");
      const index = yield* git(linked, ["rev-parse", "--git-path", "index"]);
      yield* (yield* FileSystem.FileSystem).writeFileString(index + ".lock", "");
      assert.isNull(yield* driver.readNonDefaultBranch(linked));
      yield* git(cwd, ["checkout", "--detach"]);
      assert.isNull(yield* driver.readNonDefaultBranch(cwd));
      assert.isFalse(
        commands.some((args) =>
          args.some((arg) => ["status", "update-index", "diff-index", "diff"].includes(arg)),
        ),
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);
