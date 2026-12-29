import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../config.ts";
import * as GitAccountConfig from "../vcs/GitAccountConfig.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

const kind = SourceControlProviderKind.make;
const layerTest = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  NodeCrypto.layer,
  TestSourceControlHost.layer(),
  SourceControlRateLimit.layer,
  FeatureFlags.layerTest(),
);

function setup() {
  const built: string[] = [];
  const closed: string[] = [];
  const failing = new Set<string>();
  const makeDriver = (name: string) =>
    Effect.gen(function* () {
      if (failing.delete(name)) return yield* Effect.die(new Error(`${name} failed to load`));
      built.push(name);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed.push(name);
        }),
      );
      return fakeSourceControlDriverInstance(name);
    });
  return {
    built,
    closed,
    failing,
    loaders: {
      ...BuiltInDrivers.DriverLoaders.defaultValue(),
      github: async () => ({ driver: { make: makeDriver("github") } }),
      gitlab: async () => ({ driver: { make: makeDriver("gitlab") } }),
    },
  };
}

it.effect(
  "loads selected drivers once, retries failed loads, and exposes loaded instances in order",
  () => {
    const { built, closed, failing, loaders } = setup();
    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const drivers = yield* BuiltInDrivers.make.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(BuiltInDrivers.DriverLoaders, loaders),
      );
      assert.deepStrictEqual(
        drivers.kinds,
        sourceControlDefinitions.definitions.map(({ kind }) => kind),
      );
      assert.deepStrictEqual(drivers.loaded(), []);
      assert.strictEqual(yield* drivers.get(kind("missing")), null);
      assert.deepStrictEqual(built, []);
      failing.add("gitlab");
      assert.isTrue(Exit.hasDies(yield* Effect.exit(drivers.get(kind("gitlab")))));
      const gitlab = yield* drivers.get(kind("gitlab"));
      const [first, second] = yield* Effect.all(
        [drivers.get(kind("github")), drivers.get(kind("github"))],
        { concurrency: "unbounded" },
      );
      assert.ok(first);
      assert.ok(gitlab);
      assert.strictEqual(first, second);
      assert.deepStrictEqual(built, ["gitlab", "github"]);
      assert.deepStrictEqual(drivers.loaded(), [first, gitlab]);
      assert.deepStrictEqual(closed, []);
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(closed.sort(), ["github", "gitlab"]);
    }).pipe(Effect.provide(layerTest));
  },
);

// Git runs `git-remote-local` for a remote with this `vcs`: a stand-in for its HTTPS transport that
// signs in through Git's credential helpers and serves only the login a repository accepts.
const TRANSPORT = (root: string) => `#!/bin/sh
repository="\${2#https://github.com/}"
while read -r line; do
case "$line" in
capabilities) printf 'connect\\n\\n' ;;
connect*)
password=$(printf 'url=%s\\n\\n' "$2" | git credential fill | sed -n 's/^password=//p')
printf '%s %s %s\\n' "$repository" "$password" "\${GH_TOKEN-none}" >> '${root}/signed-in'
[ "$password" = "$(cat "${root}/$repository/accepts")" ] || exit 1
printf '\\n'
exec git "\${line#connect git-}" "${root}/$repository"
;;
esac
done
`;
const GH = `#!/bin/sh
case "$*" in
"auth token"*) for account in "$@"; do :; done; echo "$account-token" ;;
"auth git-credential get") cat > /dev/null; printf 'username=x\\npassword=%s\\n' "\${GH_TOKEN:-personal-token}" ;;
esac
`;

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "signs Git in as the account chosen for each repository one command contacts",
  () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sourceControlHosts: {
        github: { hosts: { "github.com": { enabled: true, owners: { acme: "work" } } } },
      },
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* HostProcess.Environment;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-account-" });
      const write = (name: string, content: string) =>
        fileSystem.writeFileString(path.join(root, name), content, { mode: 0o755 });
      yield* write("git-remote-local", TRANSPORT(root));
      yield* write("gh", GH);
      yield* write(
        "gitconfig",
        `[user]
name = T
email = t@t.test
[init]
defaultBranch = main
[credential "https://github.com"]
helper = !gh auth git-credential
[protocol "local"]
allow = always
`,
      );
      yield* Effect.gen(function* () {
        yield* BuiltInDrivers.make;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const run = (cwd: string, ...args: ReadonlyArray<string>) =>
          git
            .execute({ operation: "test", cwd, args })
            .pipe(Effect.map((out) => out.stdout.trim()));
        const repository = Effect.fnUntraced(function* (name: string, login: string) {
          const directory = path.join(root, name);
          yield* fileSystem.makeDirectory(directory, { recursive: true });
          yield* run(directory, "init", "--bare");
          yield* write(`${name}/accepts`, login);
          return directory;
        });
        const web = yield* repository("acme/web.git", "work-token");
        const lib = yield* repository("other/lib.git", "personal-token");
        const tools = yield* repository("acme/tools.git", "work-token");
        yield* repository("other/web.git", "personal-token");

        const checkout = path.join(root, "checkout");
        const child = path.join(checkout, "lib");
        const commitTo = Effect.fnUntraced(function* (origin: string, cwd: string) {
          yield* run(cwd, "commit", "--allow-empty", "-m", "change");
          yield* run(cwd, "push", origin, "HEAD:refs/heads/main");
          return yield* run(cwd, "rev-parse", "HEAD");
        });
        yield* fileSystem.makeDirectory(child, { recursive: true });
        yield* write(
          "checkout/.gitmodules",
          `[submodule "lib"]
path = lib
url = local::https://github.com/other/lib.git
[submodule "tools"]
path = tools
url = local::https://github.com/acme/tools.git
`,
        );
        for (const [cwd, url] of [
          [checkout, "https://github.com/acme/web.git"],
          [child, "https://github.com/other/lib.git"],
        ] as const) {
          yield* run(cwd, "init");
          yield* run(cwd, "remote", "add", "origin", url);
          yield* run(cwd, "config", "remote.origin.vcs", "local");
        }
        const toolsHead = yield* commitTo(tools, child);
        yield* commitTo(lib, child);
        yield* run(checkout, "update-index", "--add", "--cacheinfo", `160000,${toolsHead},tools`);
        yield* run(checkout, "config", "fetch.recurseSubmodules", "true");
        yield* run(checkout, "add", ".gitmodules", "lib");
        yield* commitTo(web, checkout);

        // The parent's remote moves to a child commit this checkout does not have yet.
        const [parentHead, childHead] = [
          yield* run(checkout, "rev-parse", "HEAD"),
          yield* run(child, "rev-parse", "HEAD"),
        ];
        const advanced = yield* commitTo(lib, child);
        yield* run(checkout, "add", "lib");
        yield* commitTo(web, checkout);
        yield* run(checkout, "reset", "--hard", parentHead);
        yield* run(child, "reset", "--hard", childHead);
        yield* run(child, "reflog", "expire", "--expire=now", "--all");
        yield* run(child, "prune", "--expire=now");

        const signedIn = fileSystem
          .readFileString(path.join(root, "signed-in"))
          .pipe(Effect.map((lines) => [...new Set(lines.trim().split("\n"))]));
        yield* git.fetchRemote({ cwd: checkout, remoteName: "origin" });
        assert.strictEqual(yield* run(child, "rev-parse", "origin/main"), advanced);
        assert.deepStrictEqual(yield* signedIn, [
          "acme/web.git work-token none",
          "other/lib.git personal-token none",
        ]);

        yield* fileSystem.remove(path.join(root, "signed-in"));
        const worktree = path.join(root, "worktree");
        yield* git.createWorktree({
          cwd: checkout,
          refName: "main",
          newRefName: "feature",
          path: worktree,
        });
        assert.strictEqual(
          yield* run(path.join(worktree, "tools"), "rev-parse", "HEAD"),
          toolsHead,
        );
        assert.strictEqual(yield* run(path.join(worktree, "lib"), "rev-parse", "HEAD"), childHead);
        assert.sameMembers(yield* signedIn, [
          "acme/tools.git work-token none",
          "other/lib.git personal-token none",
        ]);

        yield* run(
          checkout,
          "remote",
          "set-url",
          "--push",
          "origin",
          "https://github.com/other/web.git",
        );
        yield* git.pushCurrentBranch(checkout, null);
        assert.include(yield* signedIn, "other/web.git personal-token none");
      }).pipe(
        Effect.provide(
          Layer.merge(GitVcsDriver.layer, TestSourceControlHost.layer({ settings })).pipe(
            Layer.provideMerge(GitAccountConfig.layer),
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-account-" })),
          ),
        ),
        Effect.provideService(HostProcess.Environment, {
          ...environment,
          GH_TOKEN: undefined,
          GITHUB_TOKEN: undefined,
          GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
          GIT_CONFIG_NOSYSTEM: "1",
          PATH: `${root}:${environment.PATH}`,
        }),
      );
    }).pipe(Effect.provide(layerTest));
  },
);
