import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ServerProviderModel } from "@t3tools/contracts";
import { BobSettings } from "@t3tools/provider-bob/settings";
import { checkBobProviderStatus } from "@t3tools/provider-bob/testing";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(BobSettings)({ enabled: true });

// `bob --version` on Bob Shell 2.1.0.
const BOB_VERSION_OUTPUT = "2.1.0\ncommit: 8afc0007b\n";

function processHandle(stdout: string) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_004),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.succeed(encoder.encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

/**
 * Runs the status check against a `bob` that answers `--version` only, in a
 * temp HOME holding the given `~/.bob/settings` files. `installed: false` is a
 * `bob` that is not on PATH.
 */
const check = (
  input: {
    readonly installed?: boolean;
    readonly files?: Readonly<Record<string, string>>;
    readonly liveModes?: Parameters<typeof checkBobProviderStatus>[2];
  } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bob-home-" });
    const settingsDir = path.join(home, ".bob", "settings");
    yield* fileSystem.makeDirectory(settingsDir, { recursive: true });
    yield* Effect.forEach(Object.entries(input.files ?? {}), ([name, text]) =>
      fileSystem.writeFileString(path.join(settingsDir, name), text),
    );
    const invoked: Array<string> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
      invoked.push(args);
      return input.installed !== false && args === "--version"
        ? Effect.succeed(processHandle(BOB_VERSION_OUTPUT))
        : Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: "bob",
            }),
          );
    });
    const snapshot = yield* checkBobProviderStatus(settings, { HOME: home }, input.liveModes).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    return { snapshot, invoked };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

// The login Bob Shell 2.1.0 stores, with a synthetic token.
const STORED_LOGIN = JSON.stringify({
  "bob.auth.tokens-https://gateway.example.test/v1": JSON.stringify({
    refreshToken: "test-refresh-token",
  }),
});

const modeChoices = (snapshot: { readonly models: ReadonlyArray<ServerProviderModel> }) => {
  const descriptor = snapshot.models[0]?.capabilities?.optionDescriptors?.find(
    (option) => option.role === "mode",
  );
  return {
    ids: descriptor?.type === "select" ? descriptor.options.map((option) => option.id) : undefined,
    current: descriptor?.currentValue,
  };
};

describe("BobProvider", () => {
  it.effect("reports Bob Shell as not installed when `bob` is not on PATH", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({ installed: false });
      assert.isFalse(snapshot.installed);
      assert.equal(snapshot.status, "error");
      assert.isNull(snapshot.version);
      assert.include(snapshot.message ?? "", "not installed");
    }),
  );

  it.effect("is ready with a stored login, reading it without starting a session", () =>
    Effect.gen(function* () {
      const { snapshot, invoked } = yield* check({
        files: { "auth-secrets.json": STORED_LOGIN },
      });
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.version, "2.1.0");
      assert.deepEqual(snapshot.auth, { status: "authenticated", label: "IBM Bob account" });
      // `bob acp` would start MCP servers and could open a browser sign-in.
      assert.deepEqual(invoked, ["--version"]);
      assert.deepEqual(modeChoices(snapshot), { ids: ["agent", "plan", "ask"], current: "agent" });
    }),
  );

  it.effect("asks for sign-in when Bob has no stored login", () =>
    Effect.gen(function* () {
      const { snapshot, invoked } = yield* check();
      assert.isTrue(snapshot.installed);
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.include(snapshot.message ?? "", "/login");
      assert.deepEqual(invoked, ["--version"]);
    }),
  );

  it.effect("offers the modes the last session advertised, starting in Bob's default mode", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        files: {
          "auth-secrets.json": STORED_LOGIN,
          "settings.json": JSON.stringify({ session: { defaultMode: "reviewer" } }),
        },
        liveModes: Effect.succeed([
          { id: "agent", name: "Agent" },
          { id: "reviewer", name: "Reviewer", description: "A custom mode" },
        ]),
      });
      assert.deepEqual(modeChoices(snapshot), { ids: ["agent", "reviewer"], current: "reviewer" });
    }),
  );
});
