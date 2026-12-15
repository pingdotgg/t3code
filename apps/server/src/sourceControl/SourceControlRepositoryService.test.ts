import { SourceControlProviderKind } from "@t3tools/contracts";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  SourceControlProviderError,
  SourceControlRepositoryError,
  type SourceControlCloneRepositoryInput,
} from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./SourceControlRepositoryService.ts";

const CLONE_URLS = {
  nameWithOwner: "octocat/t3code",
  url: "https://github.com/octocat/t3code",
  sshUrl: "git@github.com:octocat/t3code.git",
};

function makeProvider(
  overrides: Partial<SourceControlProvider.SourceControlProvider["Service"]> = {},
): SourceControlProvider.SourceControlProvider["Service"] {
  const unsupported = (operation: string) =>
    Effect.die(`unexpected provider operation ${operation}`) as Effect.Effect<
      never,
      SourceControlProviderError
    >;

  return {
    kind: SourceControlProviderKind.make("github"),
    listChangeRequests: () => unsupported("listChangeRequests"),
    getChangeRequest: () => unsupported("getChangeRequest"),
    createChangeRequest: () => unsupported("createChangeRequest"),
    getRepositoryCloneUrls: () => Effect.succeed(CLONE_URLS),
    createRepository: () => Effect.succeed(CLONE_URLS),
    getDefaultBranch: () => Effect.succeed(null),
    checkoutChangeRequest: () => unsupported("checkoutChangeRequest"),
    ...overrides,
  };
}

function processOutput(): GitVcsDriver.ExecuteGitResult {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

/** Like git, a clone that succeeds leaves its checkout where it was told to. */
const checkingOut =
  (execute: GitVcsDriver.GitVcsDriver["Service"]["execute"]) =>
  (input: GitVcsDriver.ExecuteGitInput) =>
    execute(input).pipe(
      Effect.tap(() =>
        input.args[0] === "clone"
          ? Effect.all([FileSystem.FileSystem, Path.Path]).pipe(
              Effect.flatMap(([fs, path]) =>
                fs.makeDirectory(path.resolve(input.cwd, input.args.at(-1)!), { recursive: true }),
              ),
              Effect.provide(NodeServices.layer),
              Effect.orDie,
            )
          : Effect.void,
      ),
    );

function layer(input: {
  readonly provider?: SourceControlProvider.SourceControlProvider["Service"];
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly fileSystem?: FileSystem.FileSystem;
}) {
  const layerService = SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        resolveLink: () => Effect.undefined,
        get: () => Effect.succeed(input.provider ?? makeProvider()),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        invalidateRefs: () => Effect.void,
        ensureRemote: () => Effect.succeed("origin"),
        pushCurrentBranch: () =>
          Effect.succeed({
            status: "pushed" as const,
            branch: "feature/remote-v1",
            upstreamBranch: "origin/feature/remote-v1",
            setUpstream: true,
          }),
        ...input.git,
        execute: checkingOut(input.git?.execute ?? (() => Effect.succeed(processOutput()))),
      }),
    ),
    Layer.provide(
      ServerConfig.layerTest(
        process.cwd(),
        input.fileSystem ? "/tmp/t3-source-control-repos" : { prefix: "t3-source-control-repos-" },
      ),
    ),
  );

  return input.fileSystem
    ? layerService.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, input.fileSystem)),
        Layer.provideMerge(NodePath.layer),
      )
    : layerService.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const lookupFailingWith = (cause: unknown, detail: string) =>
  Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    return yield* service
      .lookupRepository({ provider: SourceControlProviderKind.make("bitbucket"), repository: "x" })
      .pipe(Effect.flip);
  }).pipe(
    Effect.provide(
      layer({
        provider: makeProvider({
          getRepositoryCloneUrls: (input) =>
            Effect.fail(
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "getRepositoryCloneUrls",
                cwd: input.cwd,
                detail,
                cause,
              }),
            ),
        }),
      }),
    ),
  );

it.effect("keeps a host's raw response text out of a failed repository lookup", () =>
  Effect.gen(function* () {
    const error = yield* lookupFailingWith(
      new Error("upstream"),
      "<html>internal token=abc</html>",
    );
    assert.strictEqual(error.detail, "The source control operation could not be completed.");
  }),
);

it.effect("clones a looked-up repository after creating missing parent directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temporaryDirectory = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-parent-",
    });
    const parent = path.join(temporaryDirectory, "missing", "nested");
    const destinationPath = path.join(parent, "t3code");
    const cloneCalls: Array<{ cwd: string; args: ReadonlyArray<string> }> = [];

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const result = yield* service.cloneRepository({
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
        destinationPath,
        protocol: "https",
      });

      assert.deepStrictEqual(result, {
        cwd: destinationPath,
        remoteUrl: CLONE_URLS.url,
        repository: { provider: SourceControlProviderKind.make("github"), ...CLONE_URLS },
      });
      // Git runs from the destination's folder and writes beside the destination, in a folder
      // of the clone's own, gone once it lands.
      assert.strictEqual(cloneCalls.length, 1);
      const [call] = cloneCalls;
      assert.strictEqual(call!.cwd, parent);
      const staged = call!.args.at(-1)!;
      assert.deepStrictEqual(call!.args.slice(0, -1), [
        "clone",
        "--progress",
        "--",
        CLONE_URLS.url,
      ]);
      assert.strictEqual(path.dirname(path.dirname(staged)), parent);
      assert.match(path.basename(path.dirname(staged)), /^\.t3-clone-/);
      assert.strictEqual(path.basename(staged), "t3code");
      assert.deepStrictEqual(yield* fs.readDirectory(parent), ["t3code"]);
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                assert.isTrue(yield* fs.exists(parent).pipe(Effect.orDie));
                cloneCalls.push({ cwd: input.cwd, args: input.args });
                return processOutput();
              }),
          },
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reports clone progress from git's stderr and keeps its error text on failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-progress-",
    });
    const destinationPath = path.join(parent, "t3code");
    const progress: Array<{ stage: string; percent: number | null; detail: string | null }> = [];

    const stderrLines = [
      "Cloning into 't3code'...",
      "remote: Enumerating objects: 10, done.",
      "Receiving objects:  40% (4/10), 1.00 MiB | 2.00 MiB/s",
      "Receiving objects: 100% (10/10), 2.50 MiB | 2.00 MiB/s, done.",
      "fatal: early EOF",
      "fatal: unable to access 'https://user:s3c@ret@github.com/octocat/t3code.git/': could not resolve host",
    ];
    const error = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* Effect.flip(
        service.cloneRepository(
          { remoteUrl: CLONE_URLS.sshUrl, destinationPath },
          { onProgress: (line) => Effect.sync(() => void progress.push(line)) },
        ),
      );
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                for (const line of stderrLines) {
                  yield* input.progress?.onStderrLine?.(line) ?? Effect.void;
                }
                return yield* new GitCommandError({
                  operation: input.operation,
                  command: "git",
                  cwd: input.cwd,
                  detail: "Git command exited with a non-zero status.",
                  exitCode: 128,
                });
              }),
          },
        }),
      ),
    );

    assert.deepStrictEqual(progress, [
      { stage: "counting", percent: null, detail: null },
      { stage: "receiving", percent: 40, detail: "1.00 MiB | 2.00 MiB/s" },
      { stage: "receiving", percent: 100, detail: "2.50 MiB | 2.00 MiB/s" },
    ]);
    assert.strictEqual(
      error.detail,
      "fatal: early EOF fatal: unable to access 'https://github.com/octocat/t3code.git/': could not resolve host",
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

function rejectingSsh(
  urls: Array<string>,
  httpsFails: boolean,
  reason: GitCommandError["reason"] = "authentication_failed",
) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        urls.push(url);
        if (url.startsWith("https://") && !httpsFails) return processOutput();
        yield* (
          input.progress?.onStderrLine?.(
            url.startsWith("https://")
              ? "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
              : "git@github.com: Permission denied (publickey).",
          ) ?? Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason,
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

const cloneInTemporaryDirectory = (
  git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
  input: Omit<SourceControlCloneRepositoryInput, "destinationPath">,
  options?: SourceControlRepositoryService.SourceControlCloneOptions,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-clone-fallback-" })
      .pipe(Effect.orDie);
    return yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.cloneRepository(
        { ...input, destinationPath: path.join(parent, "t3code") },
        options,
      );
    }).pipe(Effect.provide(layer({ git }).pipe(Layer.orDie)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("retries a clone over HTTPS when the SSH login is refused", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls, false), {
      remoteUrl: CLONE_URLS.sshUrl,
    });

    assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl, "https://github.com/octocat/t3code.git"]);
    assert.strictEqual(result.remoteUrl, "https://github.com/octocat/t3code.git");
  }),
);

it.effect.each(["git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo"])(
  "retries Azure SSH URL %s using its HTTPS host and repository path",
  (remoteUrl) =>
    Effect.gen(function* () {
      const urls: Array<string> = [];
      const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls, false), {
        remoteUrl,
      });

      assert.deepStrictEqual(urls, [
        remoteUrl,
        "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
      ]);
      assert.strictEqual(result.remoteUrl, "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo");
    }),
);

it.effect.each([["the caller asked for SSH", "ssh", "authentication_failed"]] as const)(
  "does not retry over HTTPS when %s",
  ([, protocol, reason]) =>
    Effect.gen(function* () {
      const urls: Array<string> = [];
      yield* Effect.flip(
        cloneInTemporaryDirectory(rejectingSsh(urls, false, reason), {
          remoteUrl: CLONE_URLS.sshUrl,
          ...(protocol === undefined ? {} : { protocol }),
        }),
      );

      assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl]);
    }),
);

function rejectingHttps(
  calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }>,
  sshFails: boolean,
  reason: GitCommandError["reason"] = "authentication_failed",
) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        calls.push({ url, env: input.env });
        if (!url.startsWith("http") && !sshFails) return processOutput();
        yield* (
          input.progress?.onStderrLine?.(
            url.startsWith("http")
              ? "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
              : "git@github.com: Permission denied (publickey).",
          ) ?? Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason,
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

it.effect("retries a GitHub HTTPS clone over SSH when HTTPS authentication is refused", () =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingHttps(calls, false), {
      remoteUrl: "https://github.com/octocat/t3code.git",
    });

    assert.deepStrictEqual(
      calls.map((call) => call.url),
      ["https://github.com/octocat/t3code.git", "git@github.com:octocat/t3code.git"],
    );
    assert.strictEqual(calls[1]?.env?.SSH_ASKPASS, "");
    assert.strictEqual(calls[1]?.env?.SSH_ASKPASS_REQUIRE, "never");
    assert.strictEqual(result.remoteUrl, "git@github.com:octocat/t3code.git");
  }),
);

it.effect.each([
  [
    "the caller asked for HTTPS",
    "https://github.com/octocat/t3code.git",
    undefined,
    "https",
    "authentication_failed",
  ],
  [
    "the remote is not GitHub",
    "https://gitlab.com/octocat/t3code.git",
    SourceControlProviderKind.make("github"),
    undefined,
    "authentication_failed",
  ],
] as const)("does not retry over SSH when %s", ([, remoteUrl, provider, protocol, reason]) =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    yield* Effect.flip(
      cloneInTemporaryDirectory(rejectingHttps(calls, false, reason), {
        remoteUrl,
        ...(provider === undefined ? {} : { provider }),
        ...(protocol === undefined ? {} : { protocol }),
      }),
    );

    assert.deepStrictEqual(
      calls.map((call) => call.url),
      [remoteUrl],
    );
  }),
);

it.effect.each([
  ["a plain token", "s3cret"],
  ["a token with an apostrophe", "s3'cret"],
  ["a token with a double quote", 's3"cret'],
  ["a host-only token with an at sign", "abc@secret"],
  ["an unquoted token with an apostrophe", "s3'cret", true],
  ["an unquoted token with a double quote", 's3"cret', true],
  ["an unquoted URL with an apostrophe in its path", "path-token", true],
] as const)("keeps %s in the query out of a failed clone's error text", ([, token, unquoted]) =>
  Effect.gen(function* () {
    const remote =
      token === "abc@secret"
        ? "https://github.com"
        : token === "path-token"
          ? "https://github.com/octocat/t3code's.git"
          : "https://github.com/octocat/t3code.git";
    const error = yield* Effect.flip(
      cloneInTemporaryDirectory(
        {
          execute: (input) =>
            Effect.gen(function* () {
              const cloneUrl = input.args.at(-2)!;
              // Git treats @ in a pathless URL's query as userinfo, losing the query delimiter.
              const diagnosticUrl =
                cloneUrl === "https://github.com?access_token=abc@secret"
                  ? "https://secret"
                  : cloneUrl;
              yield* (
                input.progress?.onStderrLine?.(
                  unquoted
                    ? `fatal: ${diagnosticUrl}/info/refs not valid: is this a git repository?`
                    : `fatal: unable to access '${diagnosticUrl}/': Could not resolve host: github.com`,
                ) ?? Effect.void
              );
              return yield* new GitCommandError({
                operation: input.operation,
                command: "git",
                cwd: input.cwd,
                detail: "Git command exited with a non-zero status.",
                exitCode: 128,
              });
            }),
        },
        { remoteUrl: `${remote}?access_token=${token}` },
      ),
    );

    assert.strictEqual(
      error.detail,
      unquoted
        ? `fatal: ${remote} not valid: is this a git repository?`
        : `fatal: unable to access '${remote}${token === "abc@secret" ? "/" : ""}': Could not resolve host: github.com`,
    );
  }),
);

it.effect("strips embedded credentials from the remote URL it reports", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-redact-" });
    const destinationPath = path.join(parent, "t3code");
    const cloneArgs: Array<ReadonlyArray<string>> = [];
    const result = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.prepareClone({
        remoteUrl: "https://user:s3cret@github.com/octocat/t3code.git",
        destinationPath,
      });
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.sync(() => {
                cloneArgs.push(input.args);
                return processOutput();
              }),
          },
        }),
      ),
    );
    assert.equal(result.remoteUrl, "https://github.com/octocat/t3code.git");
    assert.equal(result.cloneUrl, "https://user:s3cret@github.com/octocat/t3code.git");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("redacts query tokens and userinfo containing '@' from reported URLs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-redact2-" });
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const query = yield* service.prepareClone({
        remoteUrl: "https://github.com/octocat/t3code.git?access_token=s3cret",
        destinationPath: path.join(parent, "a"),
      });
      assert.equal(query.remoteUrl, "https://github.com/octocat/t3code.git");
      const nested = yield* service.prepareClone({
        remoteUrl: "https://user:pa@rt@github.com/octocat/t3code.git",
        destinationPath: path.join(parent, "b"),
      });
      assert.equal(nested.remoteUrl, "https://github.com/octocat/t3code.git");
    }).pipe(Effect.provide(layer({})));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("preserves destination probe failures instead of treating them as missing paths", () => {
  const fileSystemCause = PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method: "exists",
    pathOrDescriptor: "/restricted/t3code",
  });

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const error = yield* Effect.flip(
      service.cloneRepository({
        remoteUrl: CLONE_URLS.sshUrl,
        destinationPath: "/restricted/t3code",
      }),
    );

    assert.strictEqual(error.provider, "unknown");
    assert.strictEqual(error.operation, "cloneRepository");
    assert.strictEqual(error.cause, fileSystemCause);
  }).pipe(
    Effect.provide(
      layer({
        fileSystem: FileSystem.makeNoop({
          exists: () => Effect.fail(fileSystemCause),
          makeDirectory: () => Effect.void,
        }),
      }),
    ),
  );
});

it.effect("publishes to the remote name returned by ensureRemote", () => {
  const pushCalls: Array<{ cwd: string; remoteName: string | null | undefined }> = [];

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.equal(result.remoteName, "origin-1");
    assert.deepStrictEqual(pushCalls, [{ cwd: "/workspace", remoteName: "origin-1" }]);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          ensureRemote: () => Effect.succeed("origin-1"),
          pushCurrentBranch: (cwd, _fallbackBranch, options) =>
            Effect.sync(() => {
              pushCalls.push({ cwd, remoteName: options?.remoteName });
              return {
                status: "pushed" as const,
                branch: "feature/remote-v1",
                upstreamBranch: `${options?.remoteName ?? "missing"}/feature/remote-v1`,
                setUpstream: true,
              };
            }),
        },
      }),
    ),
  );
});

function failingPush(reason?: GitCommandError["reason"]) {
  return {
    pushCurrentBranch: (cwd: string) =>
      Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
          command: "git",
          cwd,
          ...(reason === undefined ? {} : { reason }),
          detail: "Git command exited with a non-zero status.",
        }),
      ),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

// regression: an auto-selected SSH remote kept failing every later fetch after a refused push
it.effect("switches an auto-selected remote to HTTPS when the SSH push is refused", () => {
  const gitArgs: Array<ReadonlyArray<string>> = [];
  let pushAttempts = 0;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
    });

    assert.strictEqual(result.status, "pushed");
    assert.strictEqual(result.remoteUrl, CLONE_URLS.url);
    assert.strictEqual(pushAttempts, 2);
    assert.deepStrictEqual(gitArgs, [
      ["rev-parse", "--verify", "HEAD"],
      ["remote", "set-url", "origin", CLONE_URLS.url],
    ]);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          execute: (input) =>
            Effect.sync(() => {
              gitArgs.push(input.args);
              return processOutput();
            }),
          pushCurrentBranch: (cwd) => {
            pushAttempts += 1;
            return pushAttempts === 1
              ? failingPush("authentication_failed").pushCurrentBranch(cwd)
              : Effect.succeed({
                  status: "pushed" as const,
                  branch: "main",
                  upstreamBranch: "origin/main",
                  setUpstream: true,
                });
          },
        },
      }),
    ),
  );
});

it.effect("publish succeeds with status remote_added when the local repo has no commits", () => {
  let pushCalls = 0;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.deepStrictEqual(result, {
      repository: { provider: SourceControlProviderKind.make("github"), ...CLONE_URLS },
      remoteName: "origin",
      remoteUrl: CLONE_URLS.sshUrl,
      branch: "main",
      status: "remote_added",
    });
    assert.strictEqual(pushCalls, 0);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          execute: (input) =>
            input.args[0] === "rev-parse"
              ? Effect.fail(
                  new GitCommandError({
                    operation: input.operation,
                    command: "git rev-parse --verify HEAD",
                    cwd: input.cwd,
                    detail: "fatal: Needed a single revision",
                  }),
                )
              : Effect.succeed(processOutput()),
          statusDetails: () =>
            Effect.succeed({
              isRepo: true,
              hasOriginRemote: true,
              isDefaultBranch: true,
              branch: "main",
              upstreamRef: null,
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              hasUpstream: false,
              aheadCount: 0,
              behindCount: 0,
              aheadOfDefaultCount: 0,
            }),
          pushCurrentBranch: () =>
            Effect.sync(() => {
              pushCalls += 1;
              return {
                status: "pushed" as const,
                branch: "main",
                upstreamBranch: "origin/main",
                setUpstream: true,
              };
            }),
        },
      }),
    ),
  );
});

it.effect("a clone for a move runs every attempt under the https-and-ssh-only rules", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const envs: Array<NodeJS.ProcessEnv | undefined> = [];
    const rejecting = rejectingSsh(urls, false);
    yield* cloneInTemporaryDirectory(
      {
        execute: (input) =>
          Effect.sync(() => void envs.push(input.env)).pipe(
            Effect.andThen(rejecting.execute(input)),
          ),
      },
      { remoteUrl: CLONE_URLS.sshUrl },
      { restrictProtocols: true },
    );

    assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl, "https://github.com/octocat/t3code.git"]);
    for (const env of envs) {
      assert.include(env, {
        GIT_ALLOW_PROTOCOL: "https:ssh",
        GIT_PROTOCOL_FROM_USER: "0",
        GIT_LFS_SKIP_SMUDGE: "1",
        GIT_TERMINAL_PROMPT: "0",
      });
    }
  }),
);

// Git's protocol allowlist is case-sensitive: given `HTTPS://`, it refuses the transport outright.
it.effect("a clone for a move of an HTTPS:// address hands git the scheme in lowercase", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    yield* cloneInTemporaryDirectory(
      {
        execute: (input) =>
          Effect.sync(() => void urls.push(input.args.at(-2)!)).pipe(Effect.as(processOutput())),
      },
      { remoteUrl: "HTTPS://github.com/Octocat/T3code" },
      { restrictProtocols: true },
    );
    assert.deepStrictEqual(urls, ["https://github.com/Octocat/T3code"]);
  }),
);

it.effect.each([
  { remoteUrl: "ext::sh -c touch% /tmp/pwned" },
  { remoteUrl: "file:///etc" },
  { remoteUrl: "git@-oProxyCommand=sh:repo.git" },
  { repository: "octocat/t3code", provider: SourceControlProviderKind.make("github") },
])("a clone for a move refuses %o before running git or making a folder", (input) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clone-restricted-" });
    const ran: Array<string> = [];
    const error = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* Effect.flip(
        service.cloneRepository(
          { ...input, destinationPath: path.join(parent, "nested", "t3code") },
          { restrictProtocols: true },
        ),
      );
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (execute) =>
              Effect.sync(() => void ran.push(execute.args.join(" "))).pipe(
                Effect.as(processOutput()),
              ),
          },
        }),
      ),
    );

    assert.include(error.detail, "cannot be cloned automatically");
    assert.deepStrictEqual(ran, []);
    assert.deepStrictEqual(yield* fs.readDirectory(parent), []);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  ["authentication_failed", "could not sign in to github.com"],
  ["host_key_unverified", "does not trust github.com's SSH host key"],
] as const)(
  "a clone for a move that fails with %s says how to set up access instead of git's output",
  ([reason, guidance]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        cloneInTemporaryDirectory(
          rejectingSsh([], true, reason),
          { remoteUrl: CLONE_URLS.sshUrl },
          { restrictProtocols: true },
        ),
      );
      assert.include(error.detail, guidance);
      assert.notInclude(error.detail, "Permission denied");
    }),
);

it.effect(
  "undoing a clone git never started removes only empty folders, never a file or link",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clone-unprepare-" });
      const file = path.join(parent, "file");
      yield* fs.writeFileString(file, "mine");
      const target = path.join(parent, "target");
      yield* fs.makeDirectory(target);
      const link = path.join(parent, "link");
      yield* fs.symlink(target, link);
      const made = path.join(parent, "made");
      yield* fs.makeDirectory(made);
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        for (const destinationPath of [file, link]) {
          yield* service.unprepareClone({
            destinationPath,
            destinationExisted: false,
            createdDirectories: [],
          });
        }
        yield* service.unprepareClone({
          destinationPath: path.join(made, "repo"),
          destinationExisted: false,
          createdDirectories: [made],
        });
      }).pipe(Effect.provide(layer({})));

      assert.strictEqual(yield* fs.readFileString(file), "mine");
      assert.strictEqual(yield* fs.readLink(link), target);
      assert.isFalse(yield* fs.exists(made));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

/** The service over the real git, for clones whose outcome depends on what git does. */
const realGitLayer = SourceControlRepositoryService.layer.pipe(
  Layer.provide(
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.undefined,
      get: () => Effect.succeed(makeProvider()),
    }),
  ),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-real-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A repository with one commit at `root/source`, and where clones of it go. */
const sourceRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clone-relative-" });
  const source = path.join(root, "source");
  yield* fs.makeDirectory(path.join(source, "packages", "app"), { recursive: true });
  yield* fs.writeFileString(path.join(source, "packages", "app", "index.ts"), "1;\n");
  const run = (args: ReadonlyArray<string>) =>
    git.execute({ operation: "test", cwd: source, args: [...args] });
  yield* run(["init", "--quiet"]);
  yield* run(["add", "."]);
  yield* run(["-c", "user.name=T", "-c", "user.email=t@e", "commit", "--quiet", "-m", "start"]);
  return { root, parent: path.join(root, "clones"), destination: path.join(root, "clones", "app") };
});

it.effect("a relative clone source resolves from the destination's folder, not git's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { parent, destination } = yield* sourceRepository;
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const staging: Array<string> = [];
      const result = yield* service.cloneRepository(
        { remoteUrl: "../source", destinationPath: destination },
        { onStagingCreated: (folder) => Effect.sync(() => void staging.push(folder)) },
      );
      assert.strictEqual(result.cwd, destination);
      assert.isTrue(yield* fs.exists(path.join(destination, "packages", "app", "index.ts")));
      assert.strictEqual(staging.length, 1);
      assert.strictEqual(path.dirname(staging[0]!), parent);
      assert.match(path.basename(staging[0]!), /^\.t3-clone-/);
      // The staging folder went once the checkout landed.
      assert.deepStrictEqual(yield* fs.readDirectory(parent), ["app"]);
    }),
  ).pipe(Effect.provide(realGitLayer)),
);

it.effect("a checkout refused before landing never reaches the destination", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { parent, destination } = yield* sourceRepository;
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const checked: Array<string> = [];
      const error = yield* Effect.flip(
        service.cloneRepository(
          { remoteUrl: "../source", destinationPath: destination },
          {
            beforeLand: (checkout) =>
              Effect.gen(function* () {
                checked.push(checkout);
                assert.isTrue(
                  yield* fs.exists(path.join(checkout, "packages", "app")).pipe(Effect.orDie),
                );
                return yield* new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "The cloned repository has no folder packages/gone.",
                });
              }),
            onLanded: Effect.die("the checkout must not land"),
          },
        ),
      );
      assert.include(error.detail, "has no folder packages/gone");
      assert.strictEqual(path.basename(checked[0]!), "app");
      assert.match(path.basename(path.dirname(checked[0]!)), /^\.t3-clone-/);
      // Neither the checkout nor its staging folder is left; the prepared folder is untouched.
      assert.deepStrictEqual(yield* fs.readDirectory(parent), []);
    }),
  ).pipe(Effect.provide(realGitLayer)),
);
