// oxlint-disable effecttsgo/node-builtin-import -- realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const normalizeResolvedPath = (value: string) => value.replaceAll("\\", "/");

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    return yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
    });
  }).pipe(Effect.provide(ProcessRunner.layer));

it.layer(NodeServices.layer)("RepositoryIdentityResolverLive", (it) => {
  it.effect("normalizes equivalent GitHub remotes into a stable repository identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      // Native realpath matches git's long paths when Windows temp dirs use 8.3 names.
      const resolvedIdentityRoot =
        identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
      const resolvedCwd = NodeFS.realpathSync.native(cwd);

      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(normalizeResolvedPath(resolvedCwd));
      expect(identity?.displayName).toBe("T3Tools/t3code");
      expect(identity?.provider).toBe("github");
      expect(identity?.owner).toBe("T3Tools");
      expect(identity?.name).toBe("t3code");
      expect(yield* resolver.resolve(path.join(cwd, ".git"))).toBeNull();
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("keys a remote behind an SSH host alias by the host ssh config resolves it to", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const aliasDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-ssh-alias-test-",
      });
      const plainDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-ssh-plain-test-",
      });

      yield* git(aliasDir, ["init"]);
      yield* git(aliasDir, ["remote", "add", "origin", "git@github.com-personal:owner/repo.git"]);
      yield* git(plainDir, ["init"]);
      yield* git(plainDir, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);

      const runner = yield* ProcessRunner.ProcessRunner;
      // Stands in for `Host github.com-personal` / `HostName github.com` in ~/.ssh/config.
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            input.command === "ssh" && input.args.includes("-G")
              ? Effect.succeed({
                  stdout: input.args.some((arg) => arg.includes("github.com-personal"))
                    ? "user git\nhostname github.com\nport 22\n"
                    : `hostname ${input.args.at(-1) ?? ""}\nport 22\n`,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                })
              : runner.run(input),
        }),
      );

      const aliasIdentity = yield* resolver.resolve(aliasDir);
      const plainIdentity = yield* resolver.resolve(plainDir);

      expect(plainIdentity?.canonicalKey).toBe("github.com/owner/repo");
      expect(aliasIdentity?.canonicalKey).toBe(plainIdentity?.canonicalKey);
      expect(aliasIdentity?.locator.remoteUrl).toBe("git@github.com-personal:owner/repo.git");
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("keeps a login embedded in a remote URL out of the identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-credentials-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, [
        "remote",
        "add",
        "origin",
        "https://me:origin-secret@github.com/me/t3code.git",
      ]);
      yield* git(cwd, [
        "remote",
        "add",
        "upstream",
        "https://x-access-token:upstream-secret@github.com/T3Tools/t3code.git?token=query-secret",
      ]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.locator.remoteUrl).toBe("https://github.com/T3Tools/t3code.git");
      expect(identity?.origin?.remoteUrl).toBe("https://github.com/me/t3code.git");
      expect(JSON.stringify(identity)).not.toContain("secret");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("follows Git past remote URLs that an empty url value cleared", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-cleared-url-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "https://github.com/old-owner/old-repo.git"]);
      yield* git(cwd, ["config", "--add", "remote.origin.url", ""]);
      yield* git(cwd, [
        "config",
        "--add",
        "remote.origin.url",
        "https://github.com/T3Tools/t3code.git",
      ]);
      yield* git(cwd, ["config", "url.https://mirror.example/.insteadOf", "https://github.com/"]);
      // Git 2.46+ treats the empty value as a reset; older Git still fetches from the first URL.
      const fetchUrl = (yield* git(cwd, ["remote", "get-url", "origin"])).stdout;

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.canonicalKey).toBe(
        fetchUrl.includes("/old-owner/")
          ? "github.com/old-owner/old-repo"
          : "github.com/t3tools/t3code",
      );
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("returns the git top-level root path when resolving from a nested workspace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-nested-root-test-",
      });
      const repoRoot = path.join(tempDir, "repo");
      const nestedWorkspace = path.join(repoRoot, "packages", "web");

      yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
      yield* git(repoRoot, ["init"]);
      yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(nestedWorkspace);
      const resolvedIdentityRoot =
        identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
      const resolvedRepoRoot = NodeFS.realpathSync.native(repoRoot);

      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
        normalizeResolvedPath(resolvedRepoRoot),
      );
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect(
    "returns null for non-git, missing and no-remote folders, probing only what can exist",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nonGitDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-non-git-",
        });
        const gitDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-no-remote-",
        });

        yield* git(gitDir, ["init"]);

        const runner = yield* ProcessRunner.ProcessRunner;
        const runs: Array<ReadonlyArray<string>> = [];
        const resolver = yield* RepositoryIdentityResolver.make().pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.suspend(() => {
                runs.push(input.args);
                return runner.run(input);
              }),
          }),
        );
        const bareProbes = () =>
          runs.filter((args) => args.some((arg) => arg.startsWith("--git-dir=")));

        expect(yield* resolver.resolve(path.join(nonGitDir, "deleted"))).toBeNull();
        expect(runs).toEqual([]);

        const child = path.join(nonGitDir, "child");
        yield* fileSystem.makeDirectory(child);
        expect(yield* resolver.resolve(child)).toBeNull();
        expect(bareProbes()).toEqual([]);

        // Git already found nothing here, so an expired miss does not start it again.
        runs.length = 0;
        yield* TestClock.adjust("2 minutes");
        expect(yield* resolver.resolve(child)).toBeNull();
        expect(runs).toEqual([]);

        // Git before 2.38 also finds a Git directory in a parent, which has a HEAD but no .git.
        const parentHead = path.join(nonGitDir, "HEAD");
        yield* fileSystem.writeFileString(parentHead, "ref: refs/heads/main\n");
        yield* TestClock.adjust("2 minutes");
        expect(yield* resolver.resolve(child)).toBeNull();
        expect(runs).toEqual([["-C", child, "rev-parse", "--show-toplevel"]]);
        yield* fileSystem.remove(parentHead);

        yield* git(nonGitDir, ["init"]);
        yield* git(nonGitDir, ["remote", "add", "origin", "https://github.com/me/new.git"]);
        yield* TestClock.adjust("2 minutes");
        expect((yield* resolver.resolve(child))?.canonicalKey).toBe("github.com/me/new");

        expect(yield* resolver.resolve(gitDir)).toBeNull();
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("keeps a no-remote miss across sweeps until a config file behind it changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const makeRepository = Effect.fnUntraced(function* (name: string) {
        const dir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-repository-identity-${name}-`,
        });
        yield* git(dir, ["init"]);
        return dir;
      });
      const localDir = yield* makeRepository("local");
      const worktreeConfigDir = yield* makeRepository("worktree-config");
      yield* git(worktreeConfigDir, ["config", "extensions.worktreeConfig", "true"]);
      const globalDir = yield* makeRepository("global");
      const includedDir = yield* makeRepository("included");
      const includedConfig = path.join(includedDir, "remotes.gitconfig");
      yield* fileSystem.writeFileString(includedConfig, "");
      yield* git(includedDir, ["config", "include.path", includedConfig]);
      // Keeps the developer's own Git config out; the global file starts out missing.
      const globalConfig = path.join(globalDir, "home.gitconfig");

      const runner = yield* ProcessRunner.ProcessRunner;
      const runs: Array<ReadonlyArray<string>> = [];
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.suspend(() => {
              runs.push(input.args);
              return runner.run({
                ...input,
                env: {
                  GIT_CONFIG: includedConfig,
                  ...input.env,
                  GIT_CONFIG_GLOBAL: globalConfig,
                  GIT_CONFIG_NOSYSTEM: "1",
                },
              });
            }),
        }),
      );
      const repositories = [localDir, worktreeConfigDir, globalDir, includedDir];
      const sweep = Effect.forEach(repositories, (dir) => resolver.resolve(dir));

      expect(yield* sweep).toEqual([null, null, null, null]);

      // The stamp cannot cover an included file, so that repository alone asks Git again, with
      // the same two processes as before.
      runs.length = 0;
      yield* TestClock.adjust("2 minutes");
      expect(yield* sweep).toEqual([null, null, null, null]);
      expect(runs.map((args) => args[2])).toEqual(["remote", "config"]);

      yield* git(localDir, ["remote", "add", "origin", "git@github.com:T3Tools/local.git"]);
      yield* git(worktreeConfigDir, [
        "config",
        "--worktree",
        "remote.origin.url",
        "git@github.com:T3Tools/worktree.git",
      ]);
      yield* git(globalDir, [
        "config",
        "--file",
        globalConfig,
        `includeIf.gitdir:${path.join(yield* fileSystem.realPath(globalDir), ".git")}.path`,
        includedConfig,
      ]);
      yield* git(includedDir, [
        "config",
        "--file",
        includedConfig,
        "remote.origin.url",
        "git@github.com:T3Tools/included.git",
      ]);
      yield* TestClock.adjust("2 minutes");
      expect((yield* sweep).map((identity) => identity?.canonicalKey)).toEqual([
        "github.com/t3tools/local",
        "github.com/t3tools/worktree",
        "github.com/t3tools/included",
        "github.com/t3tools/included",
      ]);
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("retries a no-remote miss when Git names a relative global config file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-relative-global-",
      });
      yield* git(cwd, ["init"]);

      // Git reads a relative path from the folder it runs in, not from the server's.
      const env = { GIT_CONFIG_GLOBAL: "custom.gitconfig", GIT_CONFIG_NOSYSTEM: "1" };
      const runner = yield* ProcessRunner.ProcessRunner;
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => runner.run({ ...input, env: { ...input.env, ...env } }),
        }),
      );
      expect(yield* resolver.resolve(cwd)).toBeNull();

      yield* runner.run({
        command: "git",
        args: [
          "-C",
          cwd,
          "config",
          "--global",
          "remote.origin.url",
          "git@github.com:T3Tools/t3code.git",
        ],
        env: { ...process.env, ...env },
      });
      yield* TestClock.adjust("2 minutes");
      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe("github.com/t3tools/t3code");
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect.each(["add", "replace"] as const)(
    "refreshes the primary upstream after %s before cache expiry",
    (change) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-upstream-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code.git"]);
        if (change === "replace") {
          yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/previous.git"]);
        }

        const runner = yield* ProcessRunner.ProcessRunner;
        const runs: Array<ReadonlyArray<string>> = [];
        const resolver = yield* RepositoryIdentityResolver.make().pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.suspend(() => {
                runs.push(input.args);
                return runner.run({
                  ...input,
                  env: { ...input.env, GIT_CONFIG_GLOBAL: `${cwd}/none`, GIT_CONFIG_NOSYSTEM: "1" },
                });
              }),
          }),
        );
        // Git reports the physical root; a symlinked temp folder would always be read again.
        const root = NodeFS.realpathSync.native(cwd);
        const initialIdentity = yield* resolver.resolve(root);
        expect(initialIdentity?.canonicalKey).toBe(
          change === "add" ? "github.com/julius/t3code" : "github.com/t3tools/previous",
        );
        runs.length = 0;
        expect(yield* resolver.resolve(root, { refresh: true })).toEqual(initialIdentity);
        expect(runs).toEqual([]);

        yield* git(cwd, [
          "remote",
          change === "add" ? "add" : "set-url",
          "upstream",
          "git@github.com:T3Tools/t3code.git",
        ]);
        expect(yield* resolver.resolve(root)).toEqual(initialIdentity);
        const identity = yield* resolver.resolve(root, { refresh: true });

        expect(identity?.locator.remoteName).toBe("upstream");
        expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(identity?.displayName).toBe("T3Tools/t3code");
        expect(yield* resolver.resolve(root)).toEqual(identity);
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("reports a fork's own remote as origin next to the upstream identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-fork-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code-fork.git"]);
      yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(identity?.displayName).toBe("T3Tools/t3code");
      expect(identity?.origin).toEqual({
        canonicalKey: "github.com/julius/t3code-fork",
        remoteUrl: "git@github.com:julius/t3code-fork.git",
        displayName: "julius/t3code-fork",
      });
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("keeps an origin that differs from the resolved upstream only in its web port", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      const origin = "https://forgejo.example.com:3000/team/app.git";
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", origin]);
      yield* git(cwd, [
        "remote",
        "add",
        "upstream",
        "ssh://git@forgejo.example.com:2222/team/app.git",
      ]);
      const resolveWith = (webUrl: string) =>
        RepositoryIdentityResolver.make({
          refine: (identity) => Effect.succeed({ ...identity, webUrl }),
        }).pipe(Effect.flatMap((resolver) => resolver.resolve(cwd)));

      const otherServer = yield* resolveWith("https://forgejo.example.com:3001/team/app");
      expect(otherServer?.origin).toEqual({
        canonicalKey: "forgejo.example.com/team/app",
        remoteUrl: origin,
        displayName: "team/app",
      });
      const sameServer = yield* resolveWith("https://forgejo.example.com:3000/team/app");
      expect(sameServer?.origin).toBeUndefined();
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("uses the fork as the identity when gh repo set-default points at it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-gh-default-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code-fork.git"]);
      yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/t3code.git"]);
      yield* git(cwd, ["config", "remote.origin.gh-resolved", "base"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.canonicalKey).toBe("github.com/julius/t3code-fork");
      expect(identity?.locator.remoteName).toBe("origin");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("uses the last remote path segment as the repository name for nested groups", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-nested-group-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@gitlab.com:T3Tools/platform/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.canonicalKey).toBe("gitlab.com/t3tools/platform/t3code");
      expect(identity?.displayName).toBe("T3Tools/platform/t3code");
      expect(identity?.owner).toBe("T3Tools");
      expect(identity?.name).toBe("t3code");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  // A stalled filesystem (a FUSE mount, a slow disk) makes Git time out. That says nothing about
  // the repository, so it must not read as a confirmed "no identity" that splits a project group.
  it.effect.each([["rev-parse"], ["remote"]] as const)(
    "does not report a timed-out git %s as a resolved folder without a repository",
    ([stalledCommand]) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-timeout-test-",
        });
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

        const runner = yield* ProcessRunner.ProcessRunner;
        let stalled = false;
        const resolver = yield* RepositoryIdentityResolver.make().pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              stalled && input.command === "git" && input.args.includes(stalledCommand)
                ? Effect.succeed({
                    stdout: "",
                    stderr: "",
                    code: null,
                    timedOut: true,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  })
                : runner.run(input),
          }),
        );

        const resolved = yield* resolver.resolve(cwd);
        expect(resolved?.canonicalKey).toBe("github.com/t3tools/t3code");

        // An unchanged config would answer from the cache without running the stalled command.
        yield* git(cwd, ["remote", "set-url", "origin", "git@github.com:T3Tools/renamed.git"]);
        stalled = true;
        const exit = yield* Effect.exit(resolver.resolve(cwd, { refresh: true }));

        expect(Exit.isFailure(exit), "a Git timeout should fail the lookup").toBe(true);
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );
});
