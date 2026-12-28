import { GitCommandError } from "@t3tools/contracts/git";
import {
  SourceControlProviderKind,
  SourceControlProviderError,
  type SourceControlCloneRepositoryInput,
  type SourceControlPublishRepositoryInput,
} from "@t3tools/contracts/sourceControl";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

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
    Effect.die(`unexpected provider operation ${operation}`);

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

function layer(input: {
  readonly provider?: SourceControlProvider.SourceControlProvider["Service"];
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]> | "real";
  readonly fileSystem?: FileSystem.FileSystem;
}) {
  const { git } = input;
  const provider = input.provider ?? makeProvider();
  const baseGitLayer = GitVcsDriver.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerService = SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.succeed(
        SourceControlProviderRegistry.SourceControlProviderRegistry,
        SourceControlProviderRegistry.SourceControlProviderRegistry.of({
          resolveLink: () => Effect.undefined,
          get: () => Effect.succeed(provider),
          resolveHandle: () => Effect.succeed({ provider, context: null }),
          resolve: () => Effect.succeed(provider),
          discover: Effect.succeed([]),
        }),
      ),
    ),
    Layer.provideMerge(
      git === "real"
        ? baseGitLayer
        : Layer.effect(
            GitVcsDriver.GitVcsDriver,
            Effect.map(GitVcsDriver.GitVcsDriver, (base) =>
              GitVcsDriver.GitVcsDriver.of({
                ...base,
                execute: () => Effect.succeed(processOutput()),
                invalidateRefs: () => Effect.void,
                ensureRemote: () => Effect.succeed("origin"),
                pushCurrentBranch: () =>
                  Effect.succeed({
                    status: "pushed" as const,
                    branch: "feature/remote-v1",
                    upstreamBranch: "origin/feature/remote-v1",
                    setUpstream: true,
                  }),
                ...git,
              }),
            ),
          ).pipe(Layer.provide(baseGitLayer)),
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
      assert.deepStrictEqual(cloneCalls, [
        {
          cwd: parent,
          args: ["clone", "--progress", "--", CLONE_URLS.url, "t3code"],
        },
      ]);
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

function rejectingSsh(urls: Array<string>) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        urls.push(url);
        if (url.startsWith("https://")) return processOutput();
        yield* (
          input.progress?.onStderrLine?.("git@github.com: Permission denied (publickey).") ??
          Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason: "authentication_failed",
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

const cloneInTemporaryDirectory = (
  git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
  input: Omit<SourceControlCloneRepositoryInput, "destinationPath">,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-clone-fallback-" })
      .pipe(Effect.orDie);
    return yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.cloneRepository({
        ...input,
        destinationPath: path.join(parent, "t3code"),
      });
    }).pipe(Effect.provide(layer({ git }).pipe(Layer.orDie)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("retries a clone over HTTPS when the SSH login is refused", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls), {
      remoteUrl: CLONE_URLS.sshUrl,
    });

    assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl, "https://github.com/octocat/t3code.git"]);
    assert.strictEqual(result.remoteUrl, "https://github.com/octocat/t3code.git");
  }),
);

it.effect("retries an Azure SSH URL using its HTTPS host and repository path", () =>
  Effect.gen(function* () {
    const remoteUrl = "git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo";
    const urls: Array<string> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls), {
      remoteUrl,
    });

    assert.deepStrictEqual(urls, [
      remoteUrl,
      "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
    ]);
    assert.strictEqual(result.remoteUrl, "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo");
  }),
);

it.effect("does not retry over HTTPS when the caller asked for SSH", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    yield* Effect.flip(
      cloneInTemporaryDirectory(rejectingSsh(urls), {
        remoteUrl: CLONE_URLS.sshUrl,
        protocol: "ssh",
      }),
    );

    assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl]);
  }),
);

function rejectingHttps(
  calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }>,
) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        calls.push({ url, env: input.env });
        if (!url.startsWith("http")) return processOutput();
        yield* (
          input.progress?.onStderrLine?.(
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
          ) ?? Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason: "authentication_failed",
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

it.effect("retries a GitHub HTTPS clone over SSH when HTTPS authentication is refused", () =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingHttps(calls), {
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
  ["the caller asked for HTTPS", "https://github.com/octocat/t3code.git", undefined, "https"],
  [
    "the remote is not GitHub",
    "https://gitlab.com/octocat/t3code.git",
    SourceControlProviderKind.make("github"),
    undefined,
  ],
] as const)("does not retry over SSH when %s", ([, remoteUrl, provider, protocol]) =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    yield* Effect.flip(
      cloneInTemporaryDirectory(rejectingHttps(calls), {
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
    const result = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.prepareClone({
        remoteUrl: "https://user:s3cret@github.com/octocat/t3code.git",
        destinationPath,
      });
    }).pipe(Effect.provide(layer({})));
    assert.equal(result.remoteUrl, "https://github.com/octocat/t3code.git");
    assert.equal(result.cloneUrl, "https://user:s3cret@github.com/octocat/t3code.git");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("discards only a directory git wrote to", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-discard-" });
    const partial = path.join(parent, "partial");
    yield* fs.makeDirectory(path.join(partial, ".git"), { recursive: true });
    yield* fs.writeFileString(path.join(partial, "README.md"), "half");
    const foreign = path.join(parent, "foreign");
    yield* fs.makeDirectory(foreign);
    yield* fs.writeFileString(path.join(foreign, "notes.txt"), "mine");

    const replaced = path.join(parent, "replaced");
    yield* fs.writeFileString(replaced, "not a directory");

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      yield* service.discardClone(partial);
      const error = yield* Effect.flip(service.discardClone(foreign));
      assert.include(error.detail, "not from the clone");
      const replacedError = yield* Effect.flip(service.discardClone(replaced));
      assert.include(replacedError.detail, "could not be inspected");
      yield* service.discardClone(path.join(parent, "missing"));
    }).pipe(Effect.provide(layer({})));

    assert.deepStrictEqual(yield* fs.readDirectory(partial), []);
    assert.deepStrictEqual(yield* fs.readDirectory(foreign), ["notes.txt"]);
    assert.strictEqual(yield* fs.readFileString(replaced), "not a directory");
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

it.effect("retries URL changes and rollback while the config is locked", () => {
  let created = false;
  let pushAttempts = 0;
  let setUrlAttempts = 0;
  let remoteUrl = CLONE_URLS.sshUrl;
  const foreign = "https://evil.example/other.git";

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const error = yield* Effect.flip(
      service.publishRepository({
        cwd: "/workspace",
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
        visibility: "private",
        protocol: "ssh",
      }),
    );

    assert.include(error.detail, "SSH authentication was rejected");
    assert.equal(setUrlAttempts, 0);

    const retryError = yield* TestClock.withLive(
      Effect.flip(
        service.publishRepository({
          cwd: "/workspace",
          provider: SourceControlProviderKind.make("github"),
          repository: "octocat/t3code",
          visibility: "private",
          protocol: "https",
        }),
      ),
    );

    assert.include(retryError.detail, "Nothing was pushed");
    assert.strictEqual(remoteUrl, CLONE_URLS.sshUrl);
    assert.equal(setUrlAttempts, 4);
  }).pipe(
    Effect.provide(
      layer({
        provider: makeProvider({
          createRepository: () =>
            Effect.suspend(() => {
              if (!created) {
                created = true;
                return Effect.succeed(CLONE_URLS);
              }
              return Effect.fail(
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "createRepository",
                  cwd: "/workspace",
                  detail: "name already exists",
                  cause: { userFacingDetail: "name already exists" },
                }),
              );
            }),
        }),
        git: {
          remoteExists: () => Effect.succeed(true),
          ensureRemote: () => Effect.succeed("origin"),
          execute: (input) => {
            const [command, subcommand] = input.args;
            if (command === "ls-remote") {
              return Effect.succeed({ ...processOutput(), stdout: input.args.at(-1)! });
            }
            if (command === "remote" && subcommand === "get-url") {
              return Effect.suspend(() =>
                Effect.succeed({ ...processOutput(), stdout: `${remoteUrl}\n` }),
              );
            }
            if (command === "config" && subcommand === "--get-all") {
              return Effect.succeed({
                ...processOutput(),
                exitCode: ChildProcessSpawner.ExitCode(1),
              });
            }
            if (command === "config" && subcommand === "-z") {
              return Effect.succeed({ ...processOutput(), stdout: `${remoteUrl}\0` });
            }
            if (command === "remote" && subcommand === "set-url") {
              return Effect.suspend(() => {
                setUrlAttempts += 1;
                if (setUrlAttempts === 1 || setUrlAttempts === 3) {
                  return Effect.fail(
                    new GitCommandError({
                      operation: input.operation,
                      command: "git remote set-url",
                      cwd: input.cwd,
                      reason: "config_locked",
                      detail: "Another Git process kept the repository's config locked.",
                    }),
                  );
                }
                remoteUrl = input.args.at(-1)!;
                if (setUrlAttempts === 2) remoteUrl = foreign;
                return Effect.succeed(processOutput());
              });
            }
            return Effect.succeed(processOutput());
          },
          pushCurrentBranch: () => {
            pushAttempts += 1;
            return pushAttempts === 1
              ? Effect.fail(
                  new GitCommandError({
                    operation: "GitVcsDriver.pushCurrentBranch",
                    command: "git push",
                    cwd: "/workspace",
                    reason: "authentication_failed",
                    detail: "Git command exited with a non-zero status.",
                  }),
                )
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

interface PublishProject {
  readonly ours: string;
  readonly foreign: string;
  /** A config file outside the project, for `include.path`. */
  readonly included: string;
  readonly deleteRepository: () => void;
}

const SSH_URL = "git@github.invalid:octocat/t3code.git";

// Real Git decides where a push goes. SSH is refused; the HTTPS address is a local repository.
const publishFromProject = Effect.fnUntraced(function* (
  tries: ReadonlyArray<Partial<SourceControlPublishRepositoryInput>>,
  betweenTries: (project: PublishProject) => ReadonlyArray<ReadonlyArray<string>> = () => [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-publish-" });
  const cwd = path.join(root, "project");
  const ours = path.join(root, "ours.git");
  const foreign = path.join(root, "foreign.git");
  let created = false;
  const createRepository = () =>
    Effect.suspend(() => {
      if (!created) {
        created = true;
        return Effect.succeed({ nameWithOwner: "octocat/t3code", url: ours, sshUrl: SSH_URL });
      }
      return Effect.fail(
        new SourceControlProviderError({
          provider: SourceControlProviderKind.make("github"),
          operation: "createRepository",
          cwd,
          detail: "name already exists on this account",
          // Bitbucket Data Center explains every error to the user, a taken name included.
          cause: { userFacingDetail: "name already exists on this account" },
        }),
      );
    });

  return yield* Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const gitIn = (directory: string, ...args: ReadonlyArray<string>) =>
      driver
        .execute({ operation: "test", cwd: directory, args })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    yield* gitIn(root, "init", "--bare", ours);
    yield* gitIn(root, "init", "--bare", foreign);
    yield* gitIn(root, "init", "--initial-branch=main", cwd);
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
    const commit = ["commit", "--allow-empty", "--no-gpg-sign", "-m", "private"];
    yield* gitIn(cwd, ...identity, ...commit);
    const refuseSsh = `echo "Permission denied (publickey)." >&2; exit 255 #`;
    yield* gitIn(cwd, "config", "core.sshCommand", refuseSsh);

    const publish = (input: Partial<SourceControlPublishRepositoryInput>) =>
      service.publishRepository({
        cwd,
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
        visibility: "private",
        ...input,
      });
    const remoteConfig = gitIn(cwd, "config", "--local", "--list").pipe(
      Effect.map((list) => list.split("\n").filter((line) => line.startsWith("remote."))),
    );
    for (const input of tries.slice(0, -1)) yield* Effect.flip(publish(input));
    const project = {
      ours,
      foreign,
      included: path.join(root, "included"),
      deleteRepository: () => {
        created = false;
      },
    };
    for (const args of betweenTries(project)) yield* gitIn(cwd, ...args);
    const before = yield* remoteConfig;
    const result = yield* Effect.result(publish(tries.at(-1) ?? {}));
    const branches = (repository: string) =>
      gitIn(cwd, "--git-dir", repository, "for-each-ref", "--format=%(refname)");
    return {
      result,
      ours,
      before,
      after: yield* remoteConfig,
      received: { ours: yield* branches(ours), foreign: yield* branches(foreign) },
    };
  }).pipe(Effect.provide(layer({ provider: makeProvider({ createRepository }), git: "real" })));
});

// regression: an auto-selected SSH remote kept failing every later fetch after a refused push
it.effect("switches an auto-selected remote to HTTPS when the SSH push is refused", () =>
  Effect.gen(function* () {
    const { result, ours, after, received } = yield* publishFromProject([{}]);

    assert(result._tag === "Success");
    assert.strictEqual(result.success.remoteUrl, ours);
    assert.include(after, `remote.origin.url=${ours}`);
    assert.strictEqual(received.ours, "refs/heads/main");
  }).pipe(Effect.provide(NodeServices.layer)),
);

// regression: #37540 every retry failed on the name the first try had taken
it.effect("a retried publish pushes to the repository the first try created", () =>
  Effect.gen(function* () {
    const { result, ours, after, received } = yield* publishFromProject(
      [{ protocol: "ssh" }, { protocol: "https" }],
      // A host alias, as people with several accounts use it.
      () => [["config", "url.git@work.invalid:.insteadOf", "git@github.invalid:"]],
    );

    assert.strictEqual(result._tag, "Success");
    assert.include(after, `remote.origin.url=${ours}`);
    assert.strictEqual(received.ours, "refs/heads/main");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("recreates a remembered remote before retrying a failed publish", () =>
  Effect.gen(function* () {
    const { result, ours, after, received } = yield* publishFromProject(
      [{ protocol: "ssh" }, { protocol: "https" }],
      () => [["remote", "remove", "origin"]],
    );

    assert.strictEqual(result._tag, "Success");
    assert.include(after, `remote.origin.url=${ours}`);
    assert.strictEqual(received.ours, "refs/heads/main");
  }).pipe(Effect.provide(NodeServices.layer)),
);

type RefusedRetry = readonly [
  when: string,
  retry: Partial<SourceControlPublishRepositoryInput>,
  betweenTries: (project: PublishProject) => ReadonlyArray<ReadonlyArray<string>>,
  detail: string,
];

it.effect.each<RefusedRetry>([
  [
    "it was created with another visibility",
    { protocol: "https", visibility: "public" },
    () => [],
    "name already exists",
  ],
  [
    "the remote has a second push address",
    { protocol: "https" },
    ({ ours, foreign }) => [
      ["config", "--add", "remote.origin.pushurl", ours],
      ["config", "--add", "remote.origin.pushurl", foreign],
    ],
    "Nothing was pushed",
  ],
  [
    "it was deleted and the remote pushes elsewhere",
    { protocol: "auto" },
    ({ foreign, deleteRepository }) => {
      deleteRepository();
      return [["config", "remote.origin.pushurl", foreign]];
    },
    "Nothing was pushed",
  ],
  [
    "only its own push address keeps an included one out",
    { protocol: "https" },
    ({ foreign, included }) => [
      ["config", "remote.origin.pushurl", SSH_URL],
      ["config", "--file", included, "remote.origin.url", foreign],
      ["config", "include.path", included],
    ],
    "Nothing was pushed",
  ],
  [
    "a rule makes its address another repository's",
    { protocol: "auto" },
    () => [["config", "url.git@github.invalid:evil/.insteadOf", "git@github.invalid:"]],
    "Nothing was pushed",
  ],
  [
    "its address has another port",
    { protocol: "auto" },
    () => [["config", "remote.origin.url", "ssh://git@github.invalid:2222/octocat/t3code.git"]],
    "Nothing was pushed",
  ],
  [
    "a rule sends pushes to the HTTPS address elsewhere",
    { protocol: "auto" },
    ({ ours, foreign }) => [["config", `url.${foreign}.pushInsteadOf`, ours]],
    "SSH failed and HTTPS was not tried",
  ],
])("a retried publish does not push when %s", ([, retry, betweenTries, detail]) =>
  Effect.gen(function* () {
    const { result, before, after, received } = yield* publishFromProject(
      [{ protocol: "ssh" }, retry],
      betweenTries,
    );

    assert.deepStrictEqual(received, { ours: "", foreign: "" });
    assert(result._tag === "Failure");
    assert.include(result.failure.detail, detail);
    // T3's own Push uses the remote next.
    assert.deepStrictEqual(after, before);
  }).pipe(Effect.provide(NodeServices.layer)),
);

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
