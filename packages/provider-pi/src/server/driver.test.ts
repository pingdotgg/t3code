import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import type { PiSettings } from "../settings.ts";
import { PiDriver } from "./driver.ts";

const layerTest = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const decodeRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encoder = new TextEncoder();
const personalSkill = {
  name: "skill:personal",
  source: "skill",
  sourceInfo: { scope: "user", path: "/home/.pi/agent/skills/personal/SKILL.md" },
};

const SHELL_LOGIN_HELP = "Usage:\n  pi auth login <provider>\n  pi auth logout <provider>\n";
// Pi before 1.5.1 has only these auth commands.
const CHECK_ONLY_HELP =
  "Usage:\n  pi auth print-api-key\n  pi auth print-bearer-token\n  pi auth check\n";

const makePiSpawner = Effect.fnUntraced(function* (
  discovery: {
    readonly state?: unknown;
    readonly models?: ReadonlyArray<unknown>;
    readonly authCheck?: string;
    readonly authHelp?: string;
  } = {},
) {
  const pendingCommand = yield* Deferred.make<void>();
  const launches: Array<ChildProcess.StandardCommand> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("Unexpected pipeline");
      launches.push(command);
      const auth = command.args[0] === "auth";
      const version = auth || command.args.includes("--version");
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const cwd = command.options.cwd;
      return ChildProcessSpawner.makeHandle({
        // Outside the valid PID range, so transport cleanup cannot signal a real process.
        pid: ChildProcessSpawner.ProcessId(999_999_999),
        exitCode: version ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
        exitStatus: version
          ? Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) })
          : Effect.never,
        isRunning: Effect.succeed(!version),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) => {
          const request = decodeRequest(new TextDecoder().decode(chunk).trim());
          if (cwd === "/pending" && request.type === "get_commands") {
            return Deferred.succeed(pendingCommand, undefined).pipe(Effect.asVoid);
          }
          const failed = cwd === "/failed" && request.type === "get_commands";
          const data =
            request.type === "get_commands"
              ? {
                  commands: [
                    personalSkill,
                    ...(cwd?.endsWith("/pi-status-probe")
                      ? []
                      : [
                          {
                            name: `skill:${cwd?.slice(1)}`,
                            source: "skill",
                            sourceInfo: {
                              scope: "project",
                              path: `${cwd}/.agents/skills/SKILL.md`,
                            },
                          },
                          { name: `prompt-${cwd?.slice(1)}`, source: "prompt" },
                        ]),
                  ],
                }
              : request.type === "get_available_models"
                ? { models: discovery.models ?? [{ provider: "test", id: "model" }] }
                : request.type === "get_state"
                  ? (discovery.state ?? {})
                  : {};
          return Queue.offer(
            stdout,
            encoder.encode(
              `${JSON.stringify({ type: "response", id: request.id, success: !failed, data, ...(failed ? { error: "commands unavailable" } : {}) })}\n`,
            ),
          ).pipe(Effect.asVoid);
        }),
        stdout: auth
          ? Stream.succeed(
              encoder.encode(
                command.args[1] === "--help"
                  ? (discovery.authHelp ?? SHELL_LOGIN_HELP)
                  : (discovery.authCheck ?? ""),
              ),
            )
          : version
            ? Stream.succeed(encoder.encode("pi 1.0.2\n"))
            : Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, launches, pendingCommand };
});

const create = (config: Partial<PiSettings> = {}, enabled = true) =>
  PiDriver.create({
    instanceId: ProviderInstanceId.make("pi-workspace-test"),
    displayName: "My Pi",
    accentColor: "#abcdef",
    environment: [{ name: "PI_CODING_AGENT_DIR", value: "/isolated-pi", sensitive: false }],
    enabled,
    config: { ...PiDriver.defaultConfig(), binaryPath: "custom-pi", ...config },
  });

it.layer(layerTest)("PiDriver workspace discovery", (it) => {
  it.effect("keeps each workspace's skills and commands separate from the machine catalog", () =>
    Effect.gen(function* () {
      const { spawner, launches } = yield* makePiSpawner();
      const instance = yield* create({
        launchArgs: '--approve --skill "extra skill" --agent-dir="/other pi"',
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      yield* instance.snapshot.refresh;
      assert.isDefined(instance.snapshotForCwd);
      const [first, second] = yield* Effect.all(
        [instance.snapshotForCwd!("/first"), instance.snapshotForCwd!("/second")],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        first.skills.map((skill) => skill.name),
        ["personal", "first"],
      );
      assert.deepEqual(
        second.skills.map((skill) => skill.name),
        ["personal", "second"],
      );
      assert.deepEqual(
        first.slashCommands.map((command) => command.name),
        ["compact", "prompt-first"],
      );
      const machine = yield* instance.snapshot.getSnapshot;
      assert.deepEqual(
        machine.skills.map((skill) => skill.name),
        ["personal"],
      );
      assert.deepEqual(
        machine.slashCommands.map((command) => command.name),
        ["compact"],
      );
      assert.equal(first.instanceId, instance.instanceId);
      assert.equal(first.displayName, "My Pi");
      assert.equal(first.accentColor, "#abcdef");
      assert.deepEqual(first.models, machine.models);
      const workspaceLaunch = launches.find((launch) => launch.options.cwd === "/first");
      assert.isDefined(workspaceLaunch);
      assert.equal(workspaceLaunch!.command, "custom-pi");
      assert.includeMembers(
        [...workspaceLaunch!.args],
        ["--approve", "--skill", "extra skill", "--no-session"],
      );
      assert.equal(workspaceLaunch!.options.env?.PI_CODING_AGENT_DIR, "/other pi");
      assert.notInclude(workspaceLaunch!.args, "--agent-dir");
      // Discovery processes are stopped as soon as they answer, so neither may start Pi's
      // network refresh at launch.
      assert.isFalse(launches.some((launch) => launch.options.cwd === "/machine"));
      for (const isLaunch of [
        (cwd: string | undefined) => cwd?.endsWith("/pi-status-probe") === true,
        (cwd: string | undefined) => cwd === "/first",
      ]) {
        const discovery = launches.find(
          (launch) => isLaunch(launch.options.cwd) && launch.args.includes("--mode"),
        );
        assert.deepEqual(
          discovery?.args.filter((arg) => arg === "--offline"),
          ["--offline"],
        );
      }
    }),
  );

  it.effect.each([true])(
    "limits discovered thinking defaults to the known active model, known=%s",
    (known) =>
      Effect.gen(function* () {
        const { spawner } = yield* makePiSpawner({
          state: {
            thinkingLevel: "high",
            ...(known ? { model: { provider: "test", id: "model" } } : {}),
          },
          models: [
            { provider: "test", id: "model", reasoning: true },
            { provider: "other", id: "model", reasoning: true },
            { provider: "test", id: "other", reasoning: true },
          ],
        });
        const instance = yield* create().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* instance.snapshot.refresh;
        const snapshot = yield* instance.snapshot.getSnapshot;
        assert.deepEqual(
          snapshot.models.map((model) => [
            model.slug,
            (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
              descriptor.type === "select"
                ? descriptor.options.filter((option) => option.isDefault).map((option) => option.id)
                : [],
            ),
          ]),
          [
            ["default", known ? ["high"] : []],
            ["test/model", known ? ["high"] : []],
            ["other/model", []],
            ["test/other", []],
          ],
        );
      }),
  );

  it.effect.each([
    JSON.stringify({ status: "ready", authType: "api_key" }),
    "not json",
    // What Pi prints when it cannot read auth.json or models.json.
    JSON.stringify({ status: "invalid", provider: "openai-codex", reason: "invalid_state" }),
  ])("keeps sessions running when the selected Pi profile reports %s", (authCheck) =>
    Effect.gen(function* () {
      const { spawner, launches } = yield* makePiSpawner({ authCheck });
      const instance = yield* create({ launchArgs: "--agent-dir /profile-b" }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(instance.auth?.credentialBinding, {
        owner: "provider",
        key: "pi:/profile-b",
      });
      yield* Effect.flip(instance.auth!.logout(Effect.die("Unexpected session stop")));
      const checks = launches.filter((launch) => launch.args[0] === "auth");
      assert.isNotEmpty(checks);
      for (const check of checks) {
        assert.deepEqual(check.args.slice(0, 2), ["auth", "check"]);
        assert.equal(check.options.env?.PI_CODING_AGENT_DIR, "/profile-b");
      }
    }),
  );

  const fakePty = Effect.fnUntraced(function* () {
    const printer = yield* Deferred.make<(data: string) => void>();
    const exit = yield* Deferred.make<(event: PtyAdapter.PtyExitEvent) => void>();
    const spawned: Array<PtyAdapter.PtySpawnInput["args"]> = [];
    const pty: PtyAdapter.PtyAdapter["Service"] = {
      spawn: (input) =>
        Effect.sync(() => {
          spawned.push(input.args);
          return {
            pid: 123,
            write: () => {},
            resize: () => {},
            kill: () => {},
            onData: (callback) => {
              Deferred.doneUnsafe(printer, Effect.succeed(callback));
              return () => {};
            },
            onExit: (callback) => {
              Deferred.doneUnsafe(exit, Effect.succeed(callback));
              return () => {};
            },
          };
        }),
    };
    return { pty, spawned, print: Deferred.await(printer), exit: Deferred.await(exit) };
  });

  it.effect("opens the authorization page, not the terms link Pi prints after it", () =>
    Effect.gen(function* () {
      const { spawner } = yield* makePiSpawner();
      const { pty, spawned, print } = yield* fakePty();
      const instance = yield* create().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(PtyAdapter.PtyAdapter, pty),
      );
      const authorize =
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=pi&response_type=code&code_challenge=x";
      yield* instance.auth!.start("owner", Effect.void, "google-ai-ultra");
      (yield* print)(
        `Open ${authorize}\r\nUnpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services\r\n`,
      );
      const waiting = yield* instance.auth!.subscribe("owner").pipe(
        Stream.filter((state) => state.interaction?.type === "browser"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(waiting.interaction?.type === "browser" && waiting.interaction.url, authorize);
      assert.deepEqual(spawned, [["auth", "login", "google-ai-ultra"]]);
    }),
  );

  it.effect("keeps legacy Pi in the terminal and rejects /quit with only an API key", () =>
    Effect.gen(function* () {
      const { spawner } = yield* makePiSpawner({
        authHelp: CHECK_ONLY_HELP,
        authCheck: JSON.stringify({ status: "ready", authType: "api_key" }),
      });
      const { pty, spawned, print, exit } = yield* fakePty();
      const instance = yield* create().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(PtyAdapter.PtyAdapter, pty),
      );
      yield* instance.auth!.start("owner", Effect.void, "openai-codex");
      // Pi stays open after /login, so its sign-in link must not replace the terminal.
      (yield* print)("Open https://auth.openai.com/oauth/authorize?client_id=pi\r\n");
      const waiting = yield* instance.auth!.subscribe("owner").pipe(
        Stream.filter(
          (state) =>
            state.interaction?.type === "terminal" &&
            state.interaction.output.includes("auth.openai.com"),
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      const terminal = waiting.interaction;
      assert(terminal?.type === "terminal");
      assert.include(terminal.output, "/login openai-codex");
      assert.include(terminal.output, "/quit");
      assert.equal(terminal.outputOffset, terminal.output.length);
      assert.deepEqual(spawned, [["--no-session"]]);
      (yield* exit)({ exitCode: 0, signal: null });
      const result = yield* instance.auth!.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "failed" || state.phase === "succeeded"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(result.phase, "failed");
    }),
  );

  it.effect("does not report a sign-out that Pi without auth logout cannot do", () =>
    Effect.gen(function* () {
      const { spawner, launches } = yield* makePiSpawner({
        authHelp: CHECK_ONLY_HELP,
        authCheck: JSON.stringify({ status: "ready", authType: "oauth" }),
      });
      const instance = yield* create().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const exit = yield* Effect.exit(instance.auth!.logout(Effect.void));
      assert.isTrue(exit._tag === "Failure");
      assert.include(JSON.stringify(exit), "/logout");
      assert.isFalse(launches.some((launch) => launch.args[1] === "logout"));
    }),
  );
});

it.layer(layerTest)("PiDriver maintenance", (it) => {
  // Arch-style packages ship Pi's standalone release under /usr/lib and launch it from a
  // /usr/bin wrapper script; that build refuses `pi update --self`.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "does not offer `pi update --self` for a package-managed standalone release behind a wrapper",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-package-" });
        const releaseDir = path.join(root, "usr", "lib", "pi-coding-agent");
        const releaseBinary = path.join(releaseDir, "pi");
        yield* fileSystem.makeDirectory(path.join(releaseDir, "export-html"), { recursive: true });
        yield* fileSystem.writeFileString(releaseBinary, "#!/bin/sh\n");
        yield* fileSystem.chmod(releaseBinary, 0o755);
        const wrapper = path.join(root, "usr", "bin", "pi");
        yield* fileSystem.makeDirectory(path.dirname(wrapper), { recursive: true });
        yield* fileSystem.writeFileString(
          wrapper,
          `#!/bin/sh\nexport PI_SKIP_VERSION_CHECK=1\nexec ${releaseBinary} "$@"\n`,
        );
        yield* fileSystem.chmod(wrapper, 0o755);
        const { spawner } = yield* makePiSpawner();
        const instance = yield* create({ binaryPath: wrapper }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const capabilities = yield* instance.snapshot.resolveMaintenance();

        assert.isNull(capabilities.update);
      }).pipe(Effect.scoped),
  );
});
