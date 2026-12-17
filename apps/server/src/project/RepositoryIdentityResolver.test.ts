// oxlint-disable effecttsgo/node-builtin-import -- realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SourceControlProviderError, SourceControlProviderKind } from "@t3tools/contracts";
import { vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const normalizePathSeparators = (value: string) => value.replaceAll("\\", "/");
const normalizeResolvedPath = (value: string) => normalizePathSeparators(value);

// Windows forbids CR and LF in file names.
const lineBreakSuffixes = HostProcess.Platform.defaultValue() === "win32" ? [] : ["\r", "\n"];
const bareLayouts = [
  "bare clone",
  "dot-bare",
  ...lineBreakSuffixes.map((suffix) => `bare clone${suffix}`),
];

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    return yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
    });
  }).pipe(Effect.provide(ProcessRunner.layer));

it.layer(NodeServices.layer)("RepositoryIdentityResolverLive", (it) => {
  it.effect.each([
    "ssh://git@git.sankuai.com/SA/service.git",
    "https://git.sankuai.com/scm/SA/service.git",
  ])("identifies the Meituan repository behind %s", (remote) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-meituan-identity-" });
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.canonicalKey).toBe("git.sankuai.com/sa/service");
      expect(identity?.provider).toBe("meituan");
      expect(identity?.owner?.toLowerCase()).toBe("sa");
      expect(identity?.name).toBe("service");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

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

      expect(identity).not.toBeNull();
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
      yield* git(aliasDir, ["remote", "add", "origin", "git@work:owner/repo.git"]);
      yield* git(plainDir, ["init"]);
      yield* git(plainDir, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);

      const runner = yield* ProcessRunner.ProcessRunner;
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            input.command === "ssh" && input.args.includes("-G")
              ? Effect.succeed({
                  stdout: input.args.includes("git@work.alias")
                    ? "hostname forge.example.test\n"
                    : input.args.includes("git@work.alias.test")
                      ? "hostname ssh.github.com\nport 443\n"
                      : input.args.includes("git@work")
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
      expect(aliasIdentity?.provider).toBe(plainIdentity?.provider);
      expect(aliasIdentity?.locator.remoteUrl).toBe("git@work:owner/repo.git");
      yield* git(aliasDir, ["remote", "set-url", "origin", "git@work.alias.test:me/fork.git"]);
      const transport = yield* resolver.resolve(aliasDir, { refresh: true });
      expect(sourceControlDefinitions.issueBindings(transport)).toEqual([
        { tracker: "github", host: "github.com", scope: "me/fork" },
      ]);
      yield* git(aliasDir, ["remote", "add", "upstream", "https://github.com/org/parent.git"]);
      expect((yield* resolver.resolve(aliasDir, { refresh: true }))?.origin).toMatchObject({
        canonicalKey: "github.com/me/fork",
        remoteUrl: "git@work.alias.test:me/fork.git",
      });
      yield* git(aliasDir, ["remote", "set-url", "upstream", "git@work.alias:org/parent.git"]);
      for (const origin of [
        "https://forge.example.test/me/fork.git",
        "git@forge.example.test:me/fork.git",
        "ssh://git@forge.example.test/me/fork.git",
      ]) {
        yield* git(aliasDir, ["remote", "set-url", "origin", origin]);
        const fork = yield* resolver.resolve(aliasDir, { refresh: true });
        expect(fork?.canonicalKey).toBe("forge.example.test/org/parent");
        expect(fork?.locator.remoteUrl).toBe("git@work.alias:org/parent.git");
        expect(fork?.origin?.canonicalKey).toBe("forge.example.test/me/fork");
      }
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect.each(["origin", "team\u3000"])(
    "keys remote %j by its configured URL when insteadOf rewrites it",
    (remoteName) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-instead-of-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", remoteName, "https://github.com/T3Tools/t3code.git"]);
        yield* git(cwd, ["config", "url.https://proxy.example/.insteadOf", "https://github.com/"]);
        yield* git(cwd, ["config", `remote.${remoteName}.gh-resolved`, "base"]);
        const remotes = yield* git(cwd, ["remote", "-v"]);
        expect(remotes.stdout).toContain("https://proxy.example/T3Tools/t3code.git (fetch)");

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(cwd);

        expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(identity?.provider).toBe("github");
        expect(identity?.displayName).toBe("T3Tools/t3code");
        expect(identity?.locator).toEqual({
          source: "git-remote",
          remoteName,
          remoteUrl: "https://github.com/T3Tools/t3code.git",
        });
        expect(identity?.issueRepository).toMatchObject({
          provider: "unknown",
          locator: { remoteUrl: "https://proxy.example/T3Tools/t3code.git" },
        });

        yield* git(cwd, ["config", "--unset", "url.https://proxy.example/.insteadOf"]);
        yield* git(cwd, ["config", "url.file:///srv/mirror/.insteadOf", "https://github.com/"]);
        const mirroredIdentity = yield* resolver.resolve(cwd, { refresh: true });
        expect(mirroredIdentity).toMatchObject({
          canonicalKey: "github.com/t3tools/t3code",
          issueRepository: null,
        });
        expect(mirroredIdentity?.hasLocalOrigin).toBe(remoteName === "origin" ? true : undefined);

        const shorthandCwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-instead-of-shorthand-test-",
        });
        yield* git(shorthandCwd, ["init"]);
        for (const [prefix, target, provider, canonicalKey, keepConfigured] of [
          ["gh:", "https://github.com/", "github", "github.com/t3tools/t3code", false],
          ["github:", "https://github.com/", "github", "github.com/t3tools/t3code", false],
          ["https://gitlab/", "https://github.com/", "gitlab", "gitlab/t3tools/t3code", true],
        ] as const) {
          yield* git(shorthandCwd, ["config", `url.${target}.insteadOf`, prefix]);
          yield* git(shorthandCwd, [
            "remote",
            prefix === "gh:" ? "add" : "set-url",
            remoteName,
            `${prefix}T3Tools/t3code.git`,
          ]);
          const rewritten = yield* git(shorthandCwd, ["remote", "-v"]);
          expect(rewritten.stdout).toContain(`${target}T3Tools/t3code.git (fetch)`);

          const shorthandIdentity = yield* resolver.resolve(shorthandCwd, { refresh: true });

          expect(shorthandIdentity?.canonicalKey).toBe(canonicalKey);
          expect(shorthandIdentity?.provider).toBe(provider);
          expect(shorthandIdentity?.locator.remoteUrl).toBe(
            `${keepConfigured ? prefix : target}T3Tools/t3code.git`,
          );
        }
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("keeps the rewritten issue origin even when it fetches the grouping repository", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const rewritten = "https://github.com/org/upstream.git";
      const configured = "https://github.com/me/old-fork.git";
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "upstream", rewritten]);
      yield* git(cwd, ["remote", "add", "origin", configured]);
      yield* git(cwd, ["config", `url.${rewritten}.insteadOf`, configured]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd, { refresh: true });
      expect(identity?.origin?.remoteUrl).toBe(configured);
      expect(identity?.issueRepository?.locator).toMatchObject({
        remoteName: "origin",
        remoteUrl: rewritten,
      });
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect(
    "never falls back to the configured issue forge when the effective HTTPS remote is unknown",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const configured = "https://github.com/team/old.git";
        const rewritten = "https://forge.example.test/team/new.git";
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", configured]);
        yield* git(cwd, ["config", `url.${rewritten}.insteadOf`, configured]);
        let probe: "offline" | "forge" | "unknown" = "offline";
        const resolver = yield* RepositoryIdentityResolver.make({
          refine: (identity) => {
            if (identity.locator.remoteUrl !== rewritten) return Effect.succeed(identity);
            if (probe === "offline")
              return Effect.fail(
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("unknown"),
                  operation: "detectProvider",
                  cwd,
                  detail: "Credential lookup timed out.",
                }),
              );
            return Effect.succeed(
              probe === "forge"
                ? { ...identity, provider: SourceControlProviderKind.make("github") }
                : identity,
            );
          },
        });
        const strict = { refresh: true, onUnavailable: () => Effect.fail("unavailable") };
        expect(yield* resolver.resolve(cwd, strict).pipe(Effect.flip)).toBe("unavailable");
        probe = "forge";
        expect(yield* resolver.resolve(cwd, strict)).toMatchObject({
          canonicalKey: "github.com/team/old",
          issueRepository: { provider: "github", locator: { remoteUrl: rewritten } },
        });
        probe = "unknown";
        expect(yield* resolver.resolve(cwd, strict)).toMatchObject({
          canonicalKey: "github.com/team/old",
          issueRepository: { provider: "unknown", locator: { remoteUrl: rewritten } },
        });
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("resolves an Azure DevOps remote as generic Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-azure-git-suffix-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, [
        "remote",
        "add",
        "origin",
        "https://dev.azure.com/Acme/Platform/_git/Tool.git",
      ]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.provider).toBe("unknown");
      expect(identity?.displayName).toBe("Acme/Platform/_git/Tool");
      expect(identity?.name).toBe("Tool");
      expect(sourceControlDefinitions.repositorySelector(identity)).toBe("Acme/Platform/_git/Tool");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("does not treat an unanswered enterprise provider probe as a settled unknown", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "https://forge.example.test/team/web.git"]);
      let offline = true;
      let probes = 0;
      const resolver = yield* RepositoryIdentityResolver.make({
        refine: (identity) => {
          probes++;
          return offline && identity.provider !== "github"
            ? Effect.fail(
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("unknown"),
                  operation: "detectProvider",
                  cwd,
                  detail: "Credential lookup timed out.",
                }),
              )
            : Effect.succeed({ ...identity, provider: SourceControlProviderKind.make("github") });
        },
      });
      expect((yield* resolver.resolve(cwd, { remoteOnly: true }))?.canonicalKey).toBe(
        "forge.example.test/team/web",
      );
      expect(probes).toBe(0);
      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe("forge.example.test/team/web");
      const strict = { onUnavailable: () => Effect.fail("unavailable") };
      expect((yield* resolver.resolve(cwd, strict).pipe(Effect.result))._tag).toBe("Failure");
      offline = false;
      expect((yield* resolver.resolve(cwd, strict))?.provider).toBe("github");
      yield* git(cwd, ["remote", "set-url", "origin", "https://forge.example.test/team/new.git"]);
      expect(
        (yield* resolver.resolve(cwd, { remoteOnly: true, refresh: true }))?.canonicalKey,
      ).toBe("forge.example.test/team/new");
      expect((yield* resolver.resolve(cwd, strict))?.canonicalKey).toBe(
        "forge.example.test/team/new",
      );
      yield* git(cwd, ["remote", "rename", "origin", "upstream"]);
      yield* git(cwd, ["remote", "add", "origin", "https://github.com/team/fork.git"]);
      offline = true;
      expect((yield* resolver.resolve(cwd, { ...strict, refresh: true }))?.canonicalKey).toBe(
        "forge.example.test/team/new",
      );
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("resolves the fetch remote of a partial clone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-partial-clone-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);
      yield* git(cwd, ["remote", "set-url", "--push", "origin", "git@github.com:T3Tools/push.git"]);
      yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
      yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);

      const remotes = yield* git(cwd, ["remote", "-v"]);
      expect(remotes.stdout).toContain("(fetch) [blob:none]");

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(identity?.locator.remoteUrl).toBe("git@github.com:T3Tools/t3code.git");
      expect(identity?.locator.remoteName).toBe("origin");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("resolves a remote whose URL contains a space", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-spaced-url-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "ssh://git@git.example.test/team repos/app.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.locator.remoteUrl).toBe("ssh://git@git.example.test/team repos/app.git");
      expect(identity?.locator.remoteName).toBe("origin");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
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
      expect(identity?.issueRepository?.locator.remoteUrl).toBe("https://github.com/me/t3code.git");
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

  it.effect.each(["repo"])(
    "returns the git top-level root path when resolving from a nested workspace in %j",
    (rootName) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-nested-root-test-",
        });
        const repoRoot = path.join(tempDir, rootName);
        const nestedWorkspace = path.join(repoRoot, "packages", "web");

        yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
        yield* git(repoRoot, ["init"]);
        yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(nestedWorkspace);
        const resolvedIdentityRoot =
          identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
        const resolvedRepoRoot = NodeFS.realpathSync.native(repoRoot);

        expect(identity).not.toBeNull();
        expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
          normalizeResolvedPath(resolvedRepoRoot),
        );
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect.each(bareLayouts)(
    "resolves a %j to its Git directory and the same identity as a checkout",
    (layout) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkout = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-checkout-",
        });
        const parent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-bare-",
        });
        const root = path.join(parent, layout);
        yield* fileSystem.makeDirectory(root);
        const bareGitDir = layout === "dot-bare" ? path.join(root, ".bare") : root;

        yield* git(checkout, ["init"]);
        yield* git(checkout, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);
        yield* git(root, ["init", "--bare", bareGitDir]);
        if (layout === "dot-bare") {
          yield* fileSystem.writeFileString(path.join(root, ".git"), "gitdir: ./.bare\n");
        }
        yield* git(root, [
          "--git-dir",
          bareGitDir,
          "remote",
          "add",
          "origin",
          "https://github.com/T3Tools/t3code.git",
        ]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const checkoutIdentity = yield* resolver.resolve(checkout);
        expect(checkoutIdentity?.canonicalKey).toBe("github.com/t3tools/t3code");
        const resolvedBareGitDir = NodeFS.realpathSync.native(bareGitDir);
        const projectRoots = layout === "dot-bare" ? [root, bareGitDir] : [root];

        for (const projectRoot of projectRoots) {
          const identity = yield* resolver.resolve(projectRoot);
          const resolvedIdentityRoot =
            identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);

          expect(identity).not.toBeNull();
          expect(identity?.canonicalKey).toBe(checkoutIdentity?.canonicalKey);
          expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
            normalizeResolvedPath(resolvedBareGitDir),
          );
        }

        yield* git(root, ["--git-dir", bareGitDir, "remote", "remove", "origin"]);
        for (const projectRoot of projectRoots) {
          expect(yield* resolver.resolve(projectRoot, { refresh: true })).toBeNull();
        }
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect.each(["HEAD", "objects", "refs"])(
    "does not inherit a parent repository or report no remote for a bare clone missing %s",
    (entry) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parent = yield* fs.makeTempDirectoryScoped();
        const bare = path.join(parent, "child.git");
        yield* git(parent, ["init", "--bare", bare]);
        yield* git(bare, [
          "--git-dir=.",
          "remote",
          "add",
          "origin",
          "https://github.com/team/child.git",
        ]);
        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const strict = { refresh: true, onUnavailable: () => Effect.fail("unavailable") };
        expect((yield* resolver.resolve(bare, strict))?.provider).toBe("github");
        yield* fs.rename(path.join(bare, entry), path.join(bare, `${entry}.offline`));
        const standalone = yield* resolver.resolve(bare, strict).pipe(Effect.result);
        yield* git(parent, ["init"]);
        yield* git(parent, ["remote", "add", "origin", "https://git.sankuai.com/team/parent.git"]);
        const nested = yield* resolver.resolve(bare, strict).pipe(Effect.result);
        expect([standalone._tag, nested._tag]).toEqual(["Failure", "Failure"]);
        yield* fs.rename(path.join(bare, `${entry}.offline`), path.join(bare, entry));
        expect((yield* resolver.resolve(bare, strict))?.provider).toBe("github");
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
                return runner.run({ ...input, env: { ...input.env, GIT_TRACE: "1" } });
              }),
          }),
        );
        const bareProbes = () =>
          runs.filter((args) => args.some((arg) => arg.startsWith("--git-dir=")));

        expect(yield* resolver.resolve(path.join(nonGitDir, "deleted"))).toBeNull();
        expect(
          yield* resolver
            .resolve(path.join(nonGitDir, "deleted"), {
              onUnavailable: (remote, reason) => Effect.fail({ remote, reason }),
            })
            .pipe(Effect.flip),
        ).toEqual({ remote: null, reason: "missing-directory" });
        expect(runs).toEqual([]);

        yield* fileSystem.writeFileString(
          path.join(nonGitDir, "config"),
          "ordinary project configuration\n",
        );
        expect(
          yield* resolver.resolve(nonGitDir, { onUnavailable: () => Effect.fail("unavailable") }),
        ).toBeNull();
        expect(bareProbes()).toEqual([]);

        expect(yield* resolver.resolve(gitDir)).toBeNull();
        const ceiling = path.join(gitDir, "projects");
        const plain = path.join(ceiling, "plain");
        yield* fileSystem.makeDirectory(plain, { recursive: true });
        vi.stubEnv("GIT_CEILING_DIRECTORIES", ceiling);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        const strict = { refresh: true, onUnavailable: () => Effect.fail("unavailable") };
        expect(yield* resolver.resolve(plain, strict)).toBeNull();
        const physicalCeiling = yield* fileSystem.realPath(ceiling);
        vi.stubEnv(
          "GIT_CEILING_DIRECTORIES",
          `${path.sep === "\\" ? ";" : ":"}${physicalCeiling.split(path.sep).join("/")}/`,
        );
        expect(yield* resolver.resolve(plain, strict)).toBeNull();
        yield* fileSystem.makeDirectory(path.join(plain, ".git"));
        const below = path.join(plain, "nested");
        yield* fileSystem.makeDirectory(below);
        expect(yield* resolver.resolve(below, strict).pipe(Effect.flip)).toBe("unavailable");
        expect(
          yield* resolver
            .resolve(below, {
              refresh: true,
              onUnavailable: (remote, reason) => Effect.fail({ remote, reason }),
            })
            .pipe(Effect.flip),
        ).toEqual({ remote: null, reason: "unavailable" });
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("caches missing directories and resolved repository roots with their TTLs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-cache-test-",
      });
      const missingRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-missing-test-",
      });
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);
      const missing = path.join(missingRoot, "missing");
      const runner = yield* ProcessRunner.ProcessRunner;
      const runs = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Ref.update(runs, (current) => [...current, input.args]).pipe(
              Effect.andThen(runner.run(input)),
            ),
        }),
      );
      const runCount = Effect.map(Ref.get(runs), (current) => current.length);

      expect(yield* resolver.resolve(missing)).toBeNull();
      expect(yield* runCount).toBe(0);
      // The missing-directory miss is cached briefly, so creating it does not re-probe yet.
      yield* fileSystem.makeDirectory(missing);
      expect(yield* resolver.resolve(missing)).toBeNull();
      expect(yield* runCount).toBe(0);
      yield* TestClock.adjust("2 minutes");
      expect(yield* resolver.resolve(missing)).toBeNull();
      expect(yield* runCount).toBeGreaterThan(0);

      const first = yield* resolver.resolve(cwd);
      expect(first?.canonicalKey).toBe("github.com/t3tools/t3code");
      const afterFirst = yield* runCount;
      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(yield* runCount).toBe(afterFirst);
      yield* TestClock.adjust("16 minutes");
      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(yield* runCount).toBeGreaterThan(afterFirst);
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("ignores local-path remotes such as GitButler's gb-local", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const localOnlyDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-local-remote-",
      });
      const mixedDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-mixed-remote-",
      });

      yield* git(localOnlyDir, ["init"]);
      yield* git(localOnlyDir, ["remote", "add", "gb-local", "."]);
      yield* git(localOnlyDir, ["remote", "add", "backup", "/srv/git/repo.git"]);
      yield* git(localOnlyDir, ["remote", "add", "archive", "file:///srv/git/repo.git"]);
      yield* git(mixedDir, ["init"]);
      yield* git(mixedDir, ["remote", "add", "gb-local", "."]);
      yield* git(mixedDir, ["remote", "add", "mirror", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      expect(yield* resolver.resolve(localOnlyDir)).toBeNull();

      const mixedIdentity = yield* resolver.resolve(mixedDir);
      expect(mixedIdentity?.locator.remoteName).toBe("mirror");
      expect(mixedIdentity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(mixedIdentity?.issueRepository).toBeUndefined();
      const backup = { refresh: true, onUnavailable: () => Effect.fail("unavailable") };
      yield* git(mixedDir, ["remote", "rename", "mirror", "upstream"]);
      yield* git(mixedDir, ["remote", "add", "fork", "/srv/git/fork.git"]);
      expect((yield* resolver.resolve(mixedDir, backup))?.issueRepository).toBeNull();
      yield* git(mixedDir, ["remote", "remove", "fork"]);
      yield* git(mixedDir, ["remote", "rename", "upstream", "mirror"]);
      yield* git(mixedDir, ["remote", "add", "origin", "file://127.0.0.1/mirror/fork.git"]);
      const mirrored = yield* resolver.resolve(mixedDir, backup);
      expect(mirrored).toMatchObject({
        canonicalKey: mixedIdentity?.canonicalKey,
        hasLocalOrigin: true,
      });
      expect(mirrored?.origin).toBeUndefined();
      yield* git(mixedDir, ["remote", "remove", "mirror"]);
      expect(yield* resolver.resolve(mixedDir, backup)).toBeNull();
      yield* fileSystem.remove(mixedDir, { recursive: true });
      expect(yield* resolver.resolve(mixedDir, backup).pipe(Effect.flip)).toBe("unavailable");
      expect(yield* resolver.resolve(mixedDir)).toBeNull();
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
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
                env: { ...input.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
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

  it.effect(
    "reuses stamped remote identities across cache expiry until config changes or include.path is used",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const plainDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-stamped-plain-",
        });
        const includedDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-stamped-included-",
        });
        const globalConfig = path.join(plainDir, "missing-global.gitconfig");
        const includedConfig = path.join(includedDir, "remotes.gitconfig");

        yield* git(plainDir, ["init"]);
        yield* git(plainDir, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

        yield* git(includedDir, ["init"]);
        yield* fileSystem.writeFileString(
          includedConfig,
          '[remote "origin"]\n\turl = git@github.com:T3Tools/included.git\n',
        );
        yield* git(includedDir, ["config", "include.path", includedConfig]);

        const runner = yield* ProcessRunner.ProcessRunner;
        const runs: Array<ReadonlyArray<string>> = [];
        const resolver = yield* RepositoryIdentityResolver.make().pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.suspend(() => {
                runs.push(input.args);
                return runner.run({
                  ...input,
                  env: { ...input.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
                });
              }),
          }),
        );

        expect((yield* resolver.resolve(plainDir))?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect((yield* resolver.resolve(includedDir))?.canonicalKey).toBe(
          "github.com/t3tools/included",
        );

        runs.length = 0;
        yield* TestClock.adjust("16 minutes");
        expect((yield* resolver.resolve(plainDir))?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(runs.map((args) => args[2])).toEqual(["rev-parse"]);

        runs.length = 0;
        expect((yield* resolver.resolve(includedDir))?.canonicalKey).toBe(
          "github.com/t3tools/included",
        );
        expect(runs.map((args) => args[2])).toEqual(["rev-parse", "remote", "config"]);

        yield* git(plainDir, ["remote", "set-url", "origin", "git@github.com:T3Tools/updated.git"]);
        runs.length = 0;
        yield* TestClock.adjust("16 minutes");
        expect((yield* resolver.resolve(plainDir))?.canonicalKey).toBe(
          "github.com/t3tools/updated",
        );
        expect(runs.map((args) => args[2])).toEqual(["rev-parse", "remote", "config"]);

        runs.length = 0;
        expect((yield* resolver.resolve(plainDir, { refresh: true }))?.canonicalKey).toBe(
          "github.com/t3tools/updated",
        );
        expect(runs.map((args) => args[2])).toEqual(["rev-parse", "remote", "config"]);

        yield* git(plainDir, [
          "remote",
          "set-url",
          "origin",
          "git@github.com:T3Tools/refreshed.git",
        ]);
        runs.length = 0;
        expect((yield* resolver.resolve(plainDir, { refresh: true }))?.canonicalKey).toBe(
          "github.com/t3tools/refreshed",
        );
        expect(runs.map((args) => args[2])).toEqual(["rev-parse", "remote", "config"]);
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

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const initialIdentity = yield* resolver.resolve(cwd);
        expect(initialIdentity?.canonicalKey).toBe(
          change === "add" ? "github.com/julius/t3code" : "github.com/t3tools/previous",
        );

        yield* git(cwd, [
          "remote",
          change === "add" ? "add" : "set-url",
          "upstream",
          "git@github.com:T3Tools/t3code.git",
        ]);
        expect(yield* resolver.resolve(cwd)).toEqual(initialIdentity);
        const identity = yield* resolver.resolve(cwd, { refresh: true });

        expect(identity).not.toBeNull();
        expect(identity?.locator.remoteName).toBe("upstream");
        expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(identity?.displayName).toBe("T3Tools/t3code");
        expect(yield* resolver.resolve(cwd)).toEqual(identity);
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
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

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("gitlab.com/t3tools/platform/t3code");
      expect(identity?.displayName).toBe("T3Tools/platform/t3code");
      expect(identity?.owner).toBe("T3Tools");
      expect(identity?.name).toBe("t3code");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );
});
