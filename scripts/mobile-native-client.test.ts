import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import {
  androidSdk,
  buildRunTitle,
  buildOnGitHubActions,
  NativeClientError,
  nativeBuildMode,
  prebuildAndroid,
  remoteBuildState,
  resolveArtifact,
} from "./mobile-native-client.ts";

const caches = [".gradle/history", "app/.cxx/object"];

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mobile = yield* fs.makeTempDirectoryScoped({ prefix: "mobile-native-client-" });
  const android = path.join(mobile, "android");
  for (const cache of caches) {
    yield* fs.makeDirectory(path.dirname(path.join(android, cache)), { recursive: true });
    yield* fs.writeFileString(path.join(android, cache), cache);
  }
  const cleanPrebuild = Effect.gen(function* () {
    yield* fs.remove(android, { recursive: true });
    yield* fs.makeDirectory(path.join(android, "app"), { recursive: true });
    yield* fs.writeFileString(path.join(android, "app/build.gradle"), "regenerated");
  });
  const assertCachesRestored = Effect.gen(function* () {
    for (const cache of caches) {
      assert.strictEqual(yield* fs.readFileString(path.join(android, cache)), cache);
    }
    assert.deepStrictEqual(yield* fs.readDirectory(mobile), ["android"]);
  });
  return { fs, path, mobile, android, cleanPrebuild, assertCachesRestored };
});

it.layer(NodeServices.layer)("prebuildAndroid", (it) => {
  it.effect("keeps Gradle and native caches through a clean prebuild", () =>
    Effect.gen(function* () {
      const { fs, path, mobile, android, cleanPrebuild, assertCachesRestored } = yield* fixture;

      yield* prebuildAndroid(mobile, cleanPrebuild);

      assert.strictEqual(
        yield* fs.readFileString(path.join(android, "app/build.gradle")),
        "regenerated",
      );
      yield* assertCachesRestored;
    }),
  );

  it.effect("restores the caches and returns the error when prebuild fails", () =>
    Effect.gen(function* () {
      const { mobile, cleanPrebuild, assertCachesRestored } = yield* fixture;
      const failure = new NativeClientError({ message: "prebuild failed" });

      const error = yield* prebuildAndroid(
        mobile,
        cleanPrebuild.pipe(Effect.andThen(Effect.fail(failure))),
      ).pipe(Effect.flip);

      assert.strictEqual(error, failure);
      yield* assertCachesRestored;
    }),
  );
});

const fingerprint = "b".repeat(40);
// No PATH and no shared cache: a build or GitHub Actions dispatch that slips through fails fast.
const isolatedHome = (environment: Record<string, string> = {}, marker = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-home-" });
    if (marker) {
      yield* fs.makeDirectory(path.join(home, ".config/t3-task-cache"), { recursive: true });
      yield* fs.writeFileString(path.join(home, ".config/t3-task-cache/remote-only"), "");
    }
    const env = { HOME: home, PATH: "", T3_NATIVE_CLIENT_CACHE: "off", ...environment };
    return { fs, path, home, env };
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer))(
  "remote-only builds",
  (it) => {
    it.effect("the marker wins over T3_NATIVE_CLIENT_BUILD=local", () =>
      Effect.gen(function* () {
        const mode = (environment: Record<string, string>, marker: boolean) =>
          isolatedHome(environment, marker).pipe(
            Effect.flatMap(({ home, env }) =>
              nativeBuildMode(home).pipe(Effect.provideService(HostProcess.Environment, env)),
            ),
            Effect.map((result) => result.mode),
          );
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, true), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "remote" }, false), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, false), "local");
        assert.strictEqual(yield* mode({}, false), "default");
      }),
    );

    it.effect("keeps local builds off if the marker cannot be checked", () =>
      Effect.gen(function* () {
        const { home, env, fs, path } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" });
        yield* fs.writeFileString(path.join(home, ".config"), "not a directory");
        const result = yield* nativeBuildMode(home).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        assert.strictEqual(result.mode, "remote");
      }),
    );

    it.effect("fails with next steps instead of building after a miss", () =>
      Effect.gen(function* () {
        const { env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" }, true);
        const error = yield* resolveArtifact(home, "android", "arm64-v8a", fingerprint).pipe(
          Effect.provideService(HostProcess.Environment, env),
          Effect.flip,
        );
        assert.instanceOf(error, NativeClientError);
        assert.include(error.message, "never builds one (~/.config/t3-task-cache/remote-only");
        assert.include(error.message, "Configure ~/.config/t3-task-cache/credentials.json");
        assert.include(error.message, "vp run mobile:install android --prepare --abi arm64-v8a");
      }),
    );
  },
);

it.layer(NodeServices.layer)("androidSdk", (it) => {
  it.effect("skips a configured SDK path that holds no SDK", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "android-sdk-home-" });
      const sdk = path.join(home, "sdk");
      yield* fs.makeDirectory(path.join(sdk, "platform-tools"), { recursive: true });

      const resolved = yield* androidSdk.pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: home,
          ANDROID_HOME: path.join(home, "stale"),
          ANDROID_SDK_ROOT: sdk,
        }),
      );

      assert.strictEqual(resolved, sdk);
    }),
  );
});

it("finds a GitHub Actions build by its run title and reads its state", () => {
  const fingerprint = "a".repeat(40);
  const title = buildRunTitle("android", "x86_64", fingerprint);
  assert.strictEqual(title, `Dev client android x86_64 ${fingerprint}`);
  assert.strictEqual(buildRunTitle("ios", null, fingerprint), `Dev client ios ${fingerprint}`);
  const run = (
    createdAt: string,
    status: string,
    conclusion: string | null,
    displayTitle = title,
  ) => ({
    displayTitle,
    status,
    conclusion,
    createdAt,
  });
  const since = Date.parse("2026-11-09T12:00:00Z");
  assert.strictEqual(remoteBuildState([], title, since), "none");
  // Another client's run, and a run from before this wait, say nothing about this build.
  assert.strictEqual(
    remoteBuildState(
      [
        run(
          "2026-11-09T12:05:00Z",
          "in_progress",
          null,
          buildRunTitle("android", "arm64-v8a", fingerprint),
        ),
        run("2026-11-09T11:00:00Z", "completed", "failure"),
      ],
      title,
      since,
    ),
    "none",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "queued", null)], title, since),
    "running",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "completed", "success")], title, since),
    "succeeded",
  );
  // The newest run decides: a retry that is running outranks the failure before it.
  assert.strictEqual(
    remoteBuildState(
      [
        run("2026-11-09T12:01:00Z", "completed", "failure"),
        run("2026-11-09T12:09:00Z", "in_progress", null),
      ],
      title,
      since,
    ),
    "running",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "completed", "cancelled")], title, since),
    "failed",
  );
});

it.layer(NodeServices.layer)("buildOnGitHubActions", (it) => {
  it.effect.each([
    { platform: "ios" as const, abi: null, dispatch: false },
    { platform: "android" as const, abi: "x86_64", dispatch: false },
    { platform: "android" as const, abi: null, dispatch: false },
    { platform: "android" as const, abi: "arm64-v8a", dispatch: true },
  ])("only dispatches Android ARM64: $platform $abi", ({ platform, abi, dispatch }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-gh-" });
      const gh = path.join(home, "gh");
      yield* fs.writeFileString(gh, "");
      yield* fs.chmod(gh, 0o755);
      const calls: Array<ReadonlyArray<string>> = [];
      const sha = "a".repeat(40);
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return Effect.die("Unexpected pipeline");
        const args = command.args.map(String);
        calls.push([command.command, ...args]);
        // Reject dispatch so a supported target returns without polling or touching the network.
        const rejected = args[0] === "workflow";
        const output = args[0] === "run" ? "[]" : sha;
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(rejected ? 1 : 0)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(rejected ? 1 : 0),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const result = yield* buildOnGitHubActions(
        { url: "https://unused.invalid", name: "test", token: "test" },
        platform,
        abi,
        sha,
        "unused",
        home,
        "default",
      ).pipe(
        Effect.provideService(HostProcess.Environment, { HOME: home, PATH: home }),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Unexpected HTTP request")),
        ),
        Effect.provide(NodeCrypto.layer),
      );
      assert.strictEqual(result, false);
      if (!dispatch) assert.deepStrictEqual(calls, []);
      else {
        const dispatched = calls.find((call) => call[1] === "workflow");
        assert.ok(dispatched);
        assert.ok(dispatched.includes("platform=android"));
        assert.ok(dispatched.includes("abi=arm64-v8a"));
      }
    }),
  );
});
