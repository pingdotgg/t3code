import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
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
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type { PiSettings } from "../settings.ts";
import { PiDriver } from "./driver.ts";
import { PI_T3_COMPACTION_POINT_STATUS } from "./mcpExtensionSource.ts";
import { makeFakePi, pi, sessionMessage } from "./fakePi.testkit.ts";

const layerTest = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  ProviderContinuationRequests.layer,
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

const makePiSpawner = Effect.fnUntraced(function* (
  discovery: {
    readonly state?: unknown;
    readonly models?: ReadonlyArray<unknown>;
    readonly noExtensionsModels?: () => ReadonlyArray<unknown>;
  } = {},
) {
  const pendingCommand = yield* Deferred.make<void>();
  const launches: Array<ChildProcess.StandardCommand> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("Unexpected pipeline");
      launches.push(command);
      const version = command.args.includes("--version");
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
                ? {
                    models:
                      command.args.includes("--no-extensions") &&
                      discovery.noExtensionsModels !== undefined
                        ? discovery.noExtensionsModels()
                        : (discovery.models ?? [{ provider: "test", id: "model" }]),
                  }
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
        stdout: version ? Stream.succeed(encoder.encode("pi 1.0.2\n")) : Stream.fromQueue(stdout),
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
      const instance = yield* create({ launchArgs: '--approve --skill "extra skill"' }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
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
      assert.equal(workspaceLaunch?.command, "custom-pi");
      assert.includeMembers(
        [...workspaceLaunch!.args],
        ["--approve", "--skill", "extra skill", "--no-session"],
      );
      assert.equal(workspaceLaunch!.options.env?.PI_CODING_AGENT_DIR, "/isolated-pi");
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

  it.effect("limits discovered thinking defaults to the known active model", () =>
    Effect.gen(function* () {
      const { spawner } = yield* makePiSpawner({
        state: {
          thinkingLevel: "high",
          model: { provider: "test", id: "model" },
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
          ["default", ["high"]],
          ["test/model", ["high"]],
          ["other/model", []],
          ["test/other", []],
        ],
      );
    }),
  );

  it.effect.each([
    {
      label: "single extension-only model",
      models: [
        { provider: "builtin", id: "model-a" },
        { provider: "ext", id: "model-x" },
      ],
      noExtensionsModels: [{ provider: "builtin", id: "model-a" }],
      checkedModel: { provider: "builtin", id: "model-a", contextWindow: 200_000 },
      checkedThreshold: 200_000 - 16_384,
      refreshSupported: true,
    },
    {
      label: "provider with no models loadable without extensions",
      models: [{ provider: "ext", id: "model-x" }],
      noExtensionsModels: [],
      checkedModel: { provider: "uncatalogued", id: "model-z", contextWindow: 200_000 },
      checkedThreshold: undefined,
      refreshSupported: false,
    },
  ])(
    "skips background compaction copies from discovery snapshot ($label)",
    ({ models, noExtensionsModels, checkedModel, checkedThreshold, refreshSupported }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const sessionFile = `${dir}/live.jsonl`;
        yield* fs.writeFileString(
          sessionFile,
          `${[
            JSON.stringify({ type: "session", version: 3, id: "s", cwd: dir }),
            JSON.stringify(sessionMessage("u1", null, "user", 1)),
            JSON.stringify(sessionMessage("a1", "u1", "assistant", 2)),
          ].join("\n")}\n`,
        );

        let currentNoExtensionsModels: ReadonlyArray<unknown> = noExtensionsModels;
        const { spawner: discoverySpawner } = yield* makePiSpawner({
          models,
          noExtensionsModels: () => currentNoExtensionsModels,
        });
        let rejectBuiltinOnce = true;
        const liveFake = yield* makeFakePi();
        const forkFake = yield* makeFakePi({
          override: (req, res) =>
            Effect.succeed(
              req["type"] === "compact"
                ? {
                    ...res,
                    data: {
                      summary: "Refreshed summary",
                      firstKeptEntryId: "a1",
                      tokensBefore: 24_000,
                      estimatedTokensAfter: 6_000,
                    },
                  }
                : req["type"] === "set_model" &&
                    req["provider"] === "builtin" &&
                    req["modelId"] === "model-a" &&
                    rejectBuiltinOnce
                  ? { ...res, success: false, error: "Model not found: builtin/model-a" }
                  : res,
            ),
        });
        const combinedSpawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            if (command.args.includes("--fork")) {
              return forkFake.spawner.spawn(command);
            }
            if (!command.args.includes("--version") && !command.args.includes("--no-session")) {
              return liveFake.spawner.spawn(command);
            }
          }
          return discoverySpawner.spawn(command);
        });

        const instance = yield* create().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, combinedSpawner),
        );
        yield* instance.snapshot.refresh;

        const extModel = { provider: "ext", id: "model-x", contextWindow: 32_000 };
        liveFake.queueState({ sessionFile, model: extModel });
        const harness = yield* AdapterHarness.open(instance.orchestrationAdapter, {
          threadId: ThreadId.make("thread-driver-compaction"),
          providerSessionId: ProviderSessionId.make("session-driver-compaction"),
          modelSelection: { instanceId: instance.instanceId, model: "default" },
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: dir },
          backgroundCompaction: Effect.succeed(true),
        });
        const thread = yield* harness.ensureThread();
        yield* thread.startTurn("Hello pi");
        yield* liveFake.takeRequest("prompt");
        yield* liveFake.emit(pi.agentStart);

        const emitPoint = (modelKey: string, tokens: number, totalTokens: number) =>
          Effect.gen(function* () {
            const seen = new Set(harness.events());
            yield* liveFake.emit(
              pi.status(PI_T3_COMPACTION_POINT_STATUS, JSON.stringify({ model: modelKey, tokens })),
            );
            yield* liveFake.emit({
              type: "message_end",
              message: { role: "assistant", content: [], usage: { input: 1, totalTokens } },
            });
            yield* harness.awaitEventOf(
              "provider_turn.updated",
              (e) => !seen.has(e) && e.providerTurn.tokenUsage?.usedTokens === totalTokens,
            );
          });

        yield* emitPoint("ext/model-x", 32_000 - 16_384, 12_000);
        assert.isUndefined(yield* harness.session.compactionThreshold!(sessionFile));

        liveFake.queueState({ sessionFile, model: extModel });
        assert.deepInclude(
          yield* harness.session.prepareCompaction!({
            providerThread: thread.currentProviderThread(),
            modelSelection: { instanceId: instance.instanceId, model: "default" },
          }).pipe(Effect.flip),
          { detail: "Pi cannot load ext/model-x without extensions" },
        );
        assert.isEmpty(forkFake.lastSpawn().args);
        assert.isEmpty(forkFake.requestsOf("set_model"));

        const checkedKey = `${checkedModel.provider}/${checkedModel.id}`;
        yield* emitPoint(checkedKey, checkedModel.contextWindow - 16_384, 13_000);
        assert.equal(yield* harness.session.compactionThreshold!(sessionFile), checkedThreshold);
        if (checkedThreshold === undefined) {
          liveFake.queueState({ sessionFile, model: checkedModel });
          assert.deepInclude(
            yield* harness.session.prepareCompaction!({
              providerThread: thread.currentProviderThread(),
              modelSelection: { instanceId: instance.instanceId, model: "default" },
            }).pipe(Effect.flip),
            { detail: `Pi cannot load ${checkedKey} without extensions` },
          );
          assert.isEmpty(forkFake.lastSpawn().args);
          assert.isEmpty(forkFake.requestsOf("set_model"));
        }

        if (refreshSupported) {
          liveFake.queueState({ sessionFile, model: checkedModel });
          yield* harness.session.prepareCompaction!({
            providerThread: thread.currentProviderThread(),
            modelSelection: { instanceId: instance.instanceId, model: "default" },
          }).pipe(Effect.flip);
          assert.isUndefined(yield* harness.session.compactionThreshold!(sessionFile));
          assert.lengthOf(
            forkFake.requestsOf("set_model").filter((r) => r["modelId"] === checkedModel.id),
            1,
          );

          liveFake.queueState({ sessionFile, model: checkedModel });
          assert.deepInclude(
            yield* harness.session.prepareCompaction!({
              providerThread: thread.currentProviderThread(),
              modelSelection: { instanceId: instance.instanceId, model: "default" },
            }).pipe(Effect.flip),
            { detail: `Pi cannot load ${checkedKey} without extensions` },
          );
          assert.lengthOf(
            forkFake.requestsOf("set_model").filter((r) => r["modelId"] === checkedModel.id),
            1,
          );

          rejectBuiltinOnce = false;
          currentNoExtensionsModels = models;
          yield* instance.snapshot.refresh;
          assert.equal(yield* harness.session.compactionThreshold!(sessionFile), checkedThreshold);

          liveFake.queueState({ sessionFile, model: checkedModel });
          liveFake.queueState({ sessionFile, model: checkedModel });
          const recoveredBuiltin = yield* harness.session.prepareCompaction!({
            providerThread: thread.currentProviderThread(),
            modelSelection: { instanceId: instance.instanceId, model: "default" },
          });
          assert.isNotNull(recoveredBuiltin);
          assert.lengthOf(
            forkFake.requestsOf("set_model").filter((r) => r["modelId"] === checkedModel.id),
            2,
          );

          yield* emitPoint("ext/model-x", 32_000 - 16_384, 14_000);
          assert.equal(yield* harness.session.compactionThreshold!(sessionFile), 32_000 - 16_384);
          liveFake.queueState({ sessionFile, model: extModel });
          liveFake.queueState({ sessionFile, model: extModel });
          const prepared = yield* harness.session.prepareCompaction!({
            providerThread: thread.currentProviderThread(),
            modelSelection: { instanceId: instance.instanceId, model: "default" },
          });
          assert.isNotNull(prepared);
          assert.lengthOf(
            forkFake.requestsOf("set_model").filter((r) => r["modelId"] === "model-x"),
            1,
          );
        }
      }).pipe(Effect.scoped),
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
