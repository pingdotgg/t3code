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
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../config.ts";
import * as GitRemoteEnvironment from "../vcs/GitRemoteEnvironment.ts";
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

// Git runs `git-remote-capture` for a remote with this `vcs`, so no command reaches the network.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "hands Git the account chosen for the remote each command contacts",
  () => {
    const contacted: Array<string | undefined> = [];
    const loaders = {
      ...BuiltInDrivers.DriverLoaders.defaultValue(),
      github: async () => ({
        driver: {
          make: Effect.succeed({
            ...fakeSourceControlDriverInstance("github"),
            agentEnvironment: (_cwd: string, remoteUrl?: string) =>
              Effect.sync(() => {
                contacted.push(remoteUrl);
                return { GH_TOKEN: Redacted.make("work-token") };
              }),
          }),
        },
      }),
    };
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
      const captured = path.join(root, "captured");
      yield* fileSystem.writeFileString(
        path.join(root, "git-remote-capture"),
        `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > '${captured}'\nexit 1\n`,
        { mode: 0o755 },
      );
      yield* Effect.gen(function* () {
        yield* BuiltInDrivers.make;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const run = (...args: ReadonlyArray<string>) =>
          git.execute({ operation: "test", cwd: root, args, allowNonZeroExit: true });
        yield* run("init", "--initial-branch=main");
        yield* run(
          "-c",
          "user.name=T",
          "-c",
          "user.email=t@t.test",
          "commit",
          "--allow-empty",
          "-m",
          "a",
        );
        for (const [key, value] of [
          ["url", "https://github.com/upstream/web.git"],
          ["pushurl", "https://github.com/acme/web.git"],
          ["fetch", "+refs/heads/*:refs/remotes/origin/*"],
          ["vcs", "capture"],
        ] as const) {
          yield* run("config", `remote.origin.${key}`, value);
        }
        assert.deepStrictEqual(contacted, []);
        yield* Effect.flip(git.pushCurrentBranch(root, null));
        assert.strictEqual(contacted.at(-1), "https://github.com/acme/web.git");
        assert.strictEqual(yield* fileSystem.readFileString(captured), "work-token");

        yield* fileSystem.remove(captured);
        yield* Effect.flip(git.fetchRemote({ cwd: root, remoteName: "origin" }));
        assert.strictEqual(contacted.at(-1), "https://github.com/upstream/web.git");
        assert.strictEqual(yield* fileSystem.readFileString(captured), "work-token");

        // One push contacts both, so neither account may stand in for the other.
        yield* fileSystem.remove(captured);
        yield* run("config", "--add", "remote.origin.pushurl", "https://github.com/other/web.git");
        yield* Effect.flip(git.pushCurrentBranch(root, null));
        assert.strictEqual(yield* fileSystem.readFileString(captured), "");
      }).pipe(
        Effect.provide(
          Layer.merge(GitVcsDriver.layer, TestSourceControlHost.layer({ settings })).pipe(
            Layer.provideMerge(GitRemoteEnvironment.layer),
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-account-" })),
          ),
        ),
        Effect.provideService(BuiltInDrivers.DriverLoaders, loaders),
        Effect.provideService(HostProcess.Environment, {
          ...environment,
          GH_TOKEN: undefined,
          PATH: `${root}:${environment.PATH}`,
        }),
      );
    }).pipe(Effect.provide(layerTest));
  },
);
