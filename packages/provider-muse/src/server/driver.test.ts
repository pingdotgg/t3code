import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as managedProvider from "@t3tools/provider-core/server/managedProvider";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as sdk from "./sdk.ts";
import { MuseDriver } from "./driver.ts";

vi.mock("./sdk.ts", { spy: true });
vi.mock("@t3tools/provider-core/server/managedProvider", { spy: true });

const layerTest = TestProviderHost.layer({
  runBackgroundWork: false,
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    enableProviderUpdateChecks: false,
    // Tests refresh status themselves.
    backgroundActivity: {
      ...DEFAULT_SERVER_SETTINGS.backgroundActivity,
      profile: "custom",
      overrides: { providerHealthRefreshInterval: Duration.zero },
    },
  },
}).pipe(
  Layer.provideMerge(NodeServices.layer),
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
  Layer.provideMerge(NodeCrypto.layer),
);

function nativeHost() {
  let notify: Parameters<sdk.MuseSdkHost["connection"]["onNotification"]>[0] = () => {};
  let close!: () => void;
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const host: sdk.MuseSdkHost = {
    connection: {
      mintCommandId: () => "command",
      request: async (method) =>
        method.startsWith("session/")
          ? {
              session: { sessionId: "command", modelId: "muse-wonder-1.0", activeTurnId: null },
              history: { items: [] },
            }
          : method === "model/list"
            ? {
                providerId: "meta",
                models: [
                  {
                    modelId: "muse-wonder-1.0",
                    displayLabel: "Muse",
                    providerId: "meta",
                    isDefault: true,
                  },
                ],
              }
            : {},
      command: async (_method, params) => ({
        session: { sessionId: params.sessionId, modelId: "muse-wonder-1.0", activeTurnId: null },
        history: { items: [] },
      }),
      onNotification: (handler) => {
        notify = handler;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed,
    },
    initializeResult: { grantedCapabilities: [] },
    exited: closed.then(() => ({ code: 0, signal: null })),
    close: async () => {
      close();
    },
  };
  return {
    host,
    emit: (method: string, params: Record<string, unknown>) =>
      notify({ jsonrpc: "2.0", method, params }),
  };
}

const usageOutput = (asOfMs: number, usedPercent: number) =>
  JSON.stringify({
    schemaVersion: 1,
    allowance: {
      tier: "tier-1",
      window: { usedPercent, resetsAtMs: 1791465557000 },
      weekly: { usedPercent: 40, resetsAtMs: 1791763200000 },
      asOfMs,
    },
  });

const mockMuseCli = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  readUsage: () => string,
) =>
  vi.spyOn(spawner, "spawn").mockImplementation((command) =>
    Effect.sync(() =>
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(
          Stream.make(
            ChildProcess.isStandardCommand(command) && command.args.includes("usage")
              ? readUsage()
              : "muse 1.0.3-R2198.1",
          ),
        ),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

it.layer(layerTest)("MuseDriver usage", (it) => {
  it.effect(
    "reads limits at startup without a turn and keeps the newest report across turns, CLI reads and refresh",
    () =>
      Effect.gen(function* () {
        const hosts: ReturnType<typeof nativeHost>[] = [];
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        let usage = usageOutput(1791447760610, 25);
        using _spawn = mockMuseCli(spawner, () => usage);
        // Run a CLI read between a turn's store and apply, or a turn between a CLI's store and commit.
        let beforeApply = Effect.void;
        let beforeCommit = Effect.void;
        const { makeManagedServerProvider } = yield* Effect.promise(() =>
          vi.importActual<typeof managedProvider>("@t3tools/provider-core/server/managedProvider"),
        );
        using _managed = vi
          .spyOn(managedProvider, "makeManagedServerProvider")
          .mockImplementation((input) =>
            makeManagedServerProvider({
              ...input,
              checkUsageLimits: input.checkUsageLimits!.pipe(
                Effect.tap(() => Effect.suspend(() => beforeCommit)),
              ),
            }).pipe(
              Effect.map((snapshot) => ({
                ...snapshot,
                applyUsageLimits: (update) =>
                  Effect.suspend(() => beforeApply).pipe(
                    Effect.andThen(snapshot.applyUsageLimits(update)),
                  ),
              })),
            ),
          );
        const createHost: typeof sdk.createMuseSdkHost = async () => {
          const fake = nativeHost();
          hosts.push(fake);
          return fake.host;
        };
        const original = (yield* Effect.promise(() => vi.importActual<typeof sdk>("./sdk.ts")))
          .createMuseSdkHostEffect;
        using _hostEffect = vi
          .spyOn(sdk, "createMuseSdkHostEffect")
          .mockImplementation((options) => original(options, createHost));
        using _host = vi.spyOn(sdk, "createMuseSdkHost").mockImplementation(createHost);
        const instanceId = ProviderInstanceId.make("muse-test");
        const instance = yield* MuseDriver.create({
          instanceId,
          displayName: "Muse test",
          enabled: true,
          environment: [],
          config: { ...MuseDriver.defaultConfig(), binaryPath: process.execPath },
        });
        yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((current) => current.usageLimits !== undefined),
          Stream.take(1),
          Stream.runDrain,
        );
        const started = yield* instance.snapshot.getSnapshot;
        expect(started.status).toBe("ready");
        expect(started.usageLimits?.windows).toMatchObject([
          { id: "session", usedPercent: 25, windowDurationMins: 300 },
          { id: "weekly", usedPercent: 40, windowDurationMins: 10080 },
        ]);
        const policy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: null,
        });
        const sessions = yield* Effect.forEach(
          ["one", "two"],
          Effect.fnUntraced(function* (id) {
            const runtime = yield* instance.orchestrationAdapter.openSession({
              threadId: ThreadId.make(id),
              providerSessionId: ProviderSessionId.make(id),
              modelSelection: { instanceId, model: "muse-wonder-1.0", options: [] },
              runtimePolicy: policy,
            });
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            yield* runtime.events.pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkScoped,
            );
            yield* runtime.ensureThread({
              threadId: ThreadId.make(id),
              modelSelection: { instanceId, model: "muse-wonder-1.0", options: [] },
              runtimePolicy: policy,
            });
            return { fake: hosts.at(-1)!, events };
          }),
        );
        const reading = (observedAtMs: number, usedPercent: number, tier: string) => ({
          window: { usedPercent, windowDurationMins: 300, resetsAtMs: 1791465557000 },
          weekly: { usedPercent: 50, resetsAtMs: 1791763200000 },
          observedAtMs,
          tier,
        });
        const publish = Effect.fnUntraced(function* (
          index: number,
          report: ReturnType<typeof reading>,
        ) {
          const session = sessions[index]!;
          session.fake.emit("usage/changed", report);
          // The following context event acknowledges that this host has processed the report.
          session.fake.emit("session/contextUsage", {
            sessionId: "command",
            usedTokens: report.observedAtMs,
          });
          yield* Queue.take(session.events).pipe(
            Effect.repeat({
              until: (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.contextUsage?.usedTokens === report.observedAtMs,
            }),
          );
        });
        yield* publish(1, reading(1791447762610, 70, "tier-2"));
        const latest = yield* instance.snapshot.getSnapshot;
        expect(latest.usageLimits?.unavailable).toBeUndefined();
        expect(latest.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([70, 50]);
        expect(latest.auth.label).toBeUndefined();
        yield* publish(0, reading(1791447761610, 10, "tier-1"));
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toEqual(latest.usageLimits);
        expect((yield* instance.snapshot.getSnapshot).auth.label).toBeUndefined();
        yield* instance.snapshot.refreshUsage!();
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toEqual(latest.usageLimits);
        const refreshed = yield* instance.snapshot.refresh;
        expect(refreshed.usageLimits).toEqual(latest.usageLimits);
        expect(refreshed.auth.label).toBeUndefined();
        usage = usageOutput(1791447862610, 80);
        yield* instance.snapshot.refreshUsage!();
        const reread = (yield* instance.snapshot.getSnapshot).usageLimits;
        expect(reread?.windows).toMatchObject([
          { usedPercent: 80, windowDurationMins: 300 },
          { usedPercent: 40 },
        ]);
        usage = JSON.stringify({ schemaVersion: 1, allowance: null });
        yield* instance.snapshot.refreshUsage!();
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toEqual(reread);

        const published = yield* Queue.unbounded<number | undefined>();
        yield* instance.snapshot.streamChanges.pipe(
          Stream.runForEach((current) =>
            Queue.offer(published, current.usageLimits?.windows[0]?.usedPercent),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        const sessionPercent = instance.snapshot.getSnapshot.pipe(
          Effect.map((current) => current.usageLimits?.windows[0]?.usedPercent),
        );
        // A newer CLI read lands between a turn's store and apply.
        beforeApply = Effect.suspend(() => {
          beforeApply = Effect.void;
          usage = usageOutput(1791447882610, 90);
          return instance.snapshot.refreshUsage!().pipe(Effect.orDie);
        });
        yield* publish(0, reading(1791447872610, 85, "tier-1"));
        expect(yield* sessionPercent).toBe(90);
        expect(yield* Queue.takeN(published, 3)).toEqual([90, 85, 90]);
        // A newer turn lands between a CLI read's store and commit.
        beforeCommit = Effect.suspend(() => {
          beforeCommit = Effect.void;
          return publish(0, reading(1791447902610, 95, "tier-1"));
        });
        usage = usageOutput(1791447892610, 92);
        yield* instance.snapshot.refreshUsage!();
        expect(yield* sessionPercent).toBe(95);
        // The next reading marks the end of what the late commit published.
        usage = usageOutput(1791447912610, 99);
        yield* instance.snapshot.refreshUsage!();
        const late = yield* Queue.take(published).pipe(
          Effect.repeat({ until: (percent) => percent === 99 || percent === 92 }),
        );
        expect(late).toBe(99);
      }),
  );

  it.effect("retries an empty startup read only while a client needs provider status", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const host = yield* ProviderHost.ProviderHost;
      const instanceId = ProviderInstanceId.make("muse-retry");
      const events = yield* Queue.unbounded<"read" | "refused">();
      let demand = false;
      using _spawn = mockMuseCli(spawner, () => {
        Queue.offerUnsafe(events, "read");
        return JSON.stringify({ schemaVersion: 1, allowance: null });
      });
      using _demand = vi.spyOn(host, "shouldRunBackgroundWork").mockImplementation((scope) =>
        Effect.sync(() => {
          const instanceScope = scope.type === "provider-status" && scope.instanceId === instanceId;
          if (instanceScope && !demand) Queue.offerUnsafe(events, "refused");
          return instanceScope && demand;
        }),
      );
      using _host = vi
        .spyOn(sdk, "createMuseSdkHostEffect")
        .mockImplementation((options) =>
          Effect.promise(() => vi.importActual<typeof sdk>("./sdk.ts")).pipe(
            Effect.flatMap((actual) =>
              actual.createMuseSdkHostEffect(options, async () => nativeHost().host),
            ),
          ),
        );
      const instance = yield* MuseDriver.create({
        instanceId,
        displayName: "Muse retry",
        enabled: true,
        environment: [],
        config: { ...MuseDriver.defaultConfig(), binaryPath: process.execPath },
      });
      // The first read needs no demand.
      expect(yield* Queue.take(events)).toBe("read");
      yield* TestClock.adjust("5 minutes");
      yield* instance.snapshot.refresh;
      expect(yield* Queue.take(events)).toBe("refused");
      // The refused retry spent no cooldown, so the next ready status reads at once.
      demand = true;
      yield* instance.snapshot.refresh;
      yield* Queue.take(events).pipe(Effect.repeat({ until: (event) => event === "read" }));
    }),
  );
});
