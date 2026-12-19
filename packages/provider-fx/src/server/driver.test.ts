import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { FxSettings } from "../settings.ts";
import { FxDriver } from "./driver.ts";

const enabledFxSettings = Schema.decodeSync(FxSettings)({ enabled: true });

const testProviderHostLayer = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-fx-driver-test-" })
      .pipe(Effect.orDie);
    const stateDir = path.join(baseDir, "userdata");
    const providerStatusCacheDir = path.join(baseDir, "caches");
    const attachmentsDir = path.join(stateDir, "attachments");
    for (const directory of [stateDir, providerStatusCacheDir, attachmentsDir]) {
      yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
    }
    const credentials = new Map<string, Uint8Array>();
    return ProviderHost.ProviderHost.of({
      compatibility: noCompatibilityPolicy,
      paths: {
        cwd: process.cwd(),
        baseDir,
        stateDir,
        providerStatusCacheDir,
        attachmentsDir,
      },
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(false),
      resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
      credentials: (namespace, bindingId) =>
        Effect.sync(() => {
          const key = `${namespace}:${bindingId}`;
          return {
            binding: { owner: "t3" as const, key },
            get: Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
            set: (value: Uint8Array) => Effect.sync(() => void credentials.set(key, value)),
            remove: Effect.sync(() => void credentials.delete(key)),
          };
        }),
    });
  }),
);

const layerTest = testProviderHostLayer.pipe(
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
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

it.layer(layerTest)("FxDriver usage limits", (it) => {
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
        yield* instance.snapshot.refreshUsage?.() ?? Effect.void;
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
        yield* instance.snapshot.refreshUsage?.() ?? Effect.void;
        const teamBLimits = yield* instance.snapshot.getSnapshot;
        assert.equal(teamBLimits.usageLimits?.windows[0]?.usedPercent, 70);
      }),
  );

  it.effect("defers partial-failure usage recovery to the next health check without looping", () =>
    Effect.gen(function* () {
      let codexFail = true;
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
          if (args === "--version") return { stdout: "fx 0.0.21\n", code: 0 };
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
          if (args === "status --json" && backend === "codex") {
            return {
              stdout: JSON.stringify({
                kind: "status",
                auth: "chatgpt subscription",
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
          if (args === "models --json" && backend === "codex") {
            return {
              stdout: JSON.stringify({ kind: "models", ids: ["gpt-5.5"] }),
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
          if (args === "usage --period today --json" && backend === "codex") {
            if (codexFail) return { stdout: "", code: 1 };
            return {
              stdout: JSON.stringify({
                kind: "usage",
                status: "ready",
                codex: {
                  plan: "Pro",
                  limits: [
                    {
                      name: "Codex",
                      primary: { used_percent: 15, window_seconds: 18_000, resets_at_ms: null },
                    },
                  ],
                },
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

      // Startup health check triggers one background usage refresh; Codex fails while Gateway succeeds.
      const partialIds = yield* Deferred.await(partialPublished);
      assert.deepEqual(partialIds, ["gateway_budget"]);
      assert.equal(usageCalls, 1);

      // Next health check promotes `retryOnNextHealthCheck` and recovers the Codex window.
      codexFail = false;
      yield* instance.snapshot.refresh;
      const recoveredIds = yield* Deferred.await(recoveredPublished);
      assert.deepEqual(recoveredIds, ["gateway_budget", "codex_codex_primary"]);
      assert.equal(usageCalls, 2);

      // A subsequent healthy health check preserves cached limits without re-running `fx usage`.
      const healthySnapshot = yield* instance.snapshot.refresh;
      assert.deepEqual(
        healthySnapshot.usageLimits?.windows.map((window) => window.id),
        ["gateway_budget", "codex_codex_primary"],
      );
      assert.equal(usageCalls, 2);
    }),
  );
});
