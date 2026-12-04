import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { FxSettings } from "../settings.ts";
import { FxDriver } from "./driver.ts";

const homeRelativeSettings = Schema.decodeSync(FxSettings)({ binaryPath: "~/.local/bin/fx" });
const enabledFxSettings = Schema.decodeSync(FxSettings)({ enabled: true });

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
);

/** Records each spawned command and answers only `--version`. */
function recordingSpawner(launches: Array<string>) {
  return ChildProcessSpawner.make((command) => {
    const standard = ChildProcess.isStandardCommand(command);
    if (standard) launches.push(command.command);
    const version = standard && command.args.join(" ") === "--version";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(version ? 0 : 2)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(version ? 0 : 2),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: version ? Stream.encodeText(Stream.make("fx 0.0.13\n")) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.layer(layerTest)("FxDriver binary path", (it) => {
  it.effect("probes a ~/ binary path from the home directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const launches: Array<string> = [];
      const instance = yield* FxDriver.create({
        instanceId: ProviderInstanceId.make("fx-home"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: homeRelativeSettings,
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner(launches)),
      );
      const snapshot = yield* instance.snapshot.refresh;
      assert.isNotEmpty(launches);
      assert.deepEqual([...new Set(launches)], [path.join("/test-home", ".local", "bin", "fx")]);
      assert.isTrue(snapshot.installed);
    }),
  );

  it.effect(
    "preserves usage limits across health refreshes and reloads them after a team switch",
    () =>
      Effect.gen(function* () {
        let currentTeam = "team-a";
        let currentSpent = 25;
        let usageCalls = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          const standard = ChildProcess.isStandardCommand(command) ? command : undefined;
          const args = standard?.args.join(" ") ?? "";
          const backendValue = standard?.options.env?.FX_PROVIDER;
          const backend =
            typeof backendValue === "string" || backendValue === undefined
              ? (backendValue ?? "")
              : Redacted.value(backendValue);
          const makeStdout = (): { readonly stdout: string; readonly code: number } => {
            if (args === "--version") return { stdout: "fx 0.0.18\n", code: 0 };
            if (args === "status --json" && (backend === "" || backend === "gateway")) {
              return {
                stdout: JSON.stringify({
                  kind: "status",
                  model: "anthropic/claude-opus-5.5",
                  auth: "fx login",
                  team: currentTeam,
                }),
                code: 0,
              };
            }
            if (args === "status --json") {
              return { stdout: JSON.stringify({ kind: "status", auth: "missing" }), code: 0 };
            }
            if (args === "models --json" && backend === "gateway") {
              return {
                stdout: JSON.stringify({
                  kind: "models",
                  ids: ["anthropic/claude-opus-5.5"],
                }),
                code: 0,
              };
            }
            if (args === "usage --period today --json" && backend === "gateway") {
              usageCalls += 1;
              return {
                stdout: JSON.stringify({
                  kind: "usage",
                  status: "ready",
                  budget: { limit: 100, spent: currentSpent, period: "monthly" },
                }),
                code: 0,
              };
            }
            if (args === "credits --json" && backend === "gateway") {
              return {
                stdout: JSON.stringify({ kind: "credits", token_pass: null }),
                code: 0,
              };
            }
            return { stdout: "", code: 1 };
          };
          const { stdout, code } = makeStdout();
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(2),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(code),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: stdout.length === 0 ? Stream.empty : Stream.encodeText(Stream.make(stdout)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const instance = yield* FxDriver.create({
          instanceId: ProviderInstanceId.make("fx-usage-lifecycle"),
          displayName: undefined,
          enabled: true,
          environment: [],
          config: enabledFxSettings,
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        // Initial health check populates auth/workspaceId; explicit refreshUsage populates limits.
        const first = yield* instance.snapshot.refresh;
        assert.equal(first.auth.workspaceId, "team-a");
        yield* instance.snapshot.refreshUsage ?? Effect.void;
        const withLimits = yield* instance.snapshot.getSnapshot;
        assert.equal(withLimits.usageLimits?.windows[0]?.usedPercent, 25);

        // An ordinary health check for the same team preserves existing limits without clearing them.
        const callsBeforeHealthCheck = usageCalls;
        const afterHealthCheck = yield* instance.snapshot.refresh;
        assert.equal(afterHealthCheck.usageLimits?.windows[0]?.usedPercent, 25);
        assert.equal(usageCalls, callsBeforeHealthCheck);

        // Switching teams clears the stale team-a limits on refresh so team-b can be loaded cleanly.
        currentTeam = "team-b";
        currentSpent = 70;
        const afterSwitch = yield* instance.snapshot.refresh;
        assert.equal(afterSwitch.auth.workspaceId, "team-b");
        assert.isUndefined(afterSwitch.usageLimits);
        yield* instance.snapshot.refreshUsage ?? Effect.void;
        const teamBLimits = yield* instance.snapshot.getSnapshot;
        assert.equal(teamBLimits.usageLimits?.windows[0]?.usedPercent, 70);
      }),
  );

  it.effect("defers partial-failure usage recovery to the next health check without looping", () =>
    Effect.gen(function* () {
      let creditsFail = true;
      let usageCalls = 0;
      const partialPublished = yield* Deferred.make<ReadonlyArray<string>>();
      const recoveredPublished = yield* Deferred.make<ReadonlyArray<string>>();
      const spawner = ChildProcessSpawner.make((command) => {
        const standard = ChildProcess.isStandardCommand(command) ? command : undefined;
        const args = standard?.args.join(" ") ?? "";
        const backendValue = standard?.options.env?.FX_PROVIDER;
        const backend =
          typeof backendValue === "string" || backendValue === undefined
            ? (backendValue ?? "")
            : Redacted.value(backendValue);
        const makeStdout = (): { readonly stdout: string; readonly code: number } => {
          if (args === "--version") return { stdout: "fx 0.0.18\n", code: 0 };
          if (args === "status --json" && (backend === "" || backend === "gateway")) {
            return {
              stdout: JSON.stringify({
                kind: "status",
                model: "anthropic/claude-opus-5.5",
                auth: "fx login",
                team: "team-a",
              }),
              code: 0,
            };
          }
          if (args === "status --json") {
            return { stdout: JSON.stringify({ kind: "status", auth: "missing" }), code: 0 };
          }
          if (args === "models --json" && backend === "gateway") {
            return {
              stdout: JSON.stringify({ kind: "models", ids: ["anthropic/claude-opus-5.5"] }),
              code: 0,
            };
          }
          if (args === "usage --period today --json" && backend === "gateway") {
            usageCalls += 1;
            return {
              stdout: JSON.stringify({
                kind: "usage",
                status: "ready",
                budget: { limit: 100, spent: 25, period: "monthly" },
              }),
              code: 0,
            };
          }
          if (args === "credits --json" && backend === "gateway") {
            if (creditsFail) return { stdout: "", code: 1 };
            return {
              stdout: JSON.stringify({
                kind: "credits",
                token_pass: { remaining: 75 },
              }),
              code: 0,
            };
          }
          return { stdout: "", code: 1 };
        };
        const { stdout, code } = makeStdout();
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(3),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(code),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: stdout.length === 0 ? Stream.empty : Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });

      const instance = yield* FxDriver.create({
        instanceId: ProviderInstanceId.make("fx-usage-partial-recovery"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: enabledFxSettings,
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const recordPublished = (ids: ReadonlyArray<string>) => {
        if (ids.length === 1 && ids[0] === "gateway_budget") {
          return Deferred.succeed(partialPublished, ids).pipe(Effect.asVoid);
        }
        if (ids.length === 2) {
          return Deferred.succeed(recoveredPublished, ids).pipe(Effect.asVoid);
        }
        return Effect.void;
      };
      yield* instance.snapshot.streamChanges.pipe(
        Stream.runForEach((next) =>
          recordPublished(next.usageLimits?.windows.map((window) => window.id) ?? []),
        ),
        Effect.forkScoped,
      );
      const initialSnapshot = yield* instance.snapshot.getSnapshot;
      yield* recordPublished(initialSnapshot.usageLimits?.windows.map((window) => window.id) ?? []);

      // Startup health check triggers one background usage refresh; credits fails while budget succeeds.
      const partialIds = yield* Deferred.await(partialPublished);
      assert.deepEqual(partialIds, ["gateway_budget"]);
      assert.equal(usageCalls, 1);

      // Next health check promotes `retryOnNextHealthCheck` and recovers the Token Pass window.
      creditsFail = false;
      yield* instance.snapshot.refresh;
      const recoveredIds = yield* Deferred.await(recoveredPublished);
      assert.deepEqual(recoveredIds, ["gateway_budget", "gateway_token_pass"]);
      assert.equal(usageCalls, 2);

      // A subsequent healthy health check preserves cached limits without re-running `fx usage`.
      const healthySnapshot = yield* instance.snapshot.refresh;
      assert.deepEqual(
        healthySnapshot.usageLimits?.windows.map((window) => window.id),
        ["gateway_budget", "gateway_token_pass"],
      );
      assert.equal(usageCalls, 2);
    }),
  );
});
