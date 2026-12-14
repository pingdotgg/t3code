import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import { vi } from "vite-plus/test";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as sdk from "./sdk.ts";
import { MuseDriver } from "./driver.ts";

vi.mock("./sdk.ts", { spy: true });

const layerTest = TestProviderHost.layer({
  runBackgroundWork: false,
  settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(Digest.layerWebCrypto),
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

type AccountRead = () => Promise<Record<string, unknown>>;

const olderHostAccount: AccountRead = () =>
  Promise.reject(new Error("Method not found: account/read"));
const accountLogin =
  (label: string): AccountRead =>
  async () => ({ state: "accountLogin", label, credentialRequired: true });

function nativeHost(readAccount: AccountRead) {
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
            : method === "account/read"
              ? readAccount()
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

/** Fakes the Muse CLI; `account` is what the next status probe's account/read answers. */
const fakeMuse = Effect.fnUntraced(function* () {
  const hosts: ReturnType<typeof nativeHost>[] = [];
  const muse = { account: olderHostAccount };
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawn = vi.spyOn(spawner, "spawn").mockImplementation(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make("muse 1.0.3-R2198.1")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );
  const createHost: typeof sdk.createMuseSdkHost = async () => {
    const fake = nativeHost(() => muse.account());
    hosts.push(fake);
    return fake.host;
  };
  const original = (yield* Effect.promise(() => vi.importActual<typeof sdk>("./sdk.ts")))
    .createMuseSdkHostEffect;
  const hostEffect = vi
    .spyOn(sdk, "createMuseSdkHostEffect")
    .mockImplementation((options) => original(options, createHost));
  const host = vi.spyOn(sdk, "createMuseSdkHost").mockImplementation(createHost);
  return {
    muse,
    hosts,
    spawn,
    [Symbol.dispose]: () => {
      spawn.mockRestore();
      hostEffect.mockRestore();
      host.mockRestore();
    },
  };
});

const createMuse = Effect.fnUntraced(function* (id: string) {
  const instance = yield* MuseDriver.create({
    instanceId: ProviderInstanceId.make(id),
    displayName: "Muse test",
    enabled: true,
    environment: [],
    config: { ...MuseDriver.defaultConfig(), binaryPath: process.execPath },
  });
  yield* Stream.take(instance.snapshot.streamChanges, 1).pipe(Stream.runDrain);
  return instance;
});

type MuseInstance = Effect.Success<ReturnType<typeof createMuse>>;

const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});

const openSession = Effect.fnUntraced(function* (
  instance: MuseInstance,
  hosts: ReturnType<typeof nativeHost>[],
  id: string,
) {
  const modelSelection = { instanceId: instance.instanceId, model: "muse-wonder-1.0", options: [] };
  const runtime = yield* instance.orchestrationAdapter.openSession({
    threadId: ThreadId.make(id),
    providerSessionId: ProviderSessionId.make(id),
    modelSelection,
    runtimePolicy: policy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  yield* runtime.ensureThread({
    threadId: ThreadId.make(id),
    modelSelection,
    runtimePolicy: policy,
  });
  return { fake: hosts.at(-1)!, events };
});

type MuseSession = Effect.Success<ReturnType<typeof openSession>>;

const reading = (observedAtMs: number, usedPercent: number, tier: string) => ({
  window: { usedPercent, windowDurationMins: 300, resetsAtMs: 1791465557000 },
  weekly: { usedPercent: 50, resetsAtMs: 1791763200000 },
  observedAtMs,
  tier,
});

const publish = Effect.fnUntraced(function* (
  session: MuseSession,
  report: ReturnType<typeof reading>,
) {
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

const linkedEnvironments = (snapshots: ReadonlyArray<ServerProvider>) =>
  new Map(
    snapshots.map((provider, index) => [
      EnvironmentId.make(`env-${index}`),
      { entry: { target: { label: `Machine ${index}` } }, serverConfig: { providers: [provider] } },
    ]),
  );

it.layer(layerTest)("MuseDriver usage", (it) => {
  it.effect(
    "keeps the newest complete account report across late reports and refresh without probing for usage",
    () =>
      Effect.gen(function* () {
        using fake = yield* fakeMuse();
        const instance = yield* createMuse("muse-test");
        expect((yield* instance.snapshot.getSnapshot).status).toBe("ready");
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
        const sessions = [
          yield* openSession(instance, fake.hosts, "one"),
          yield* openSession(instance, fake.hosts, "two"),
        ];

        yield* publish(sessions[1]!, reading(1791447762610, 70, "tier-2"));
        const latest = yield* instance.snapshot.getSnapshot;
        expect(latest.usageLimits?.unavailable).toBeUndefined();
        expect(latest.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([70, 50]);
        expect(latest.auth.label).toBe("tier-2");
        yield* publish(sessions[0]!, reading(1791447761610, 10, "tier-1"));
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toEqual(latest.usageLimits);
        expect((yield* instance.snapshot.getSnapshot).auth.label).toBe("tier-2");
        const callsBeforeUsageRefresh = fake.spawn.mock.calls.length;
        yield* instance.snapshot.refreshUsage!();
        expect(fake.spawn.mock.calls.length).toBe(callsBeforeUsageRefresh);
        const refreshed = yield* instance.snapshot.refresh;
        expect(refreshed.usageLimits).toEqual(latest.usageLimits);
        expect(refreshed.auth.label).toBe("tier-2");
      }),
  );

  it.effect("shows one email login's limits once across linked environments", () =>
    Effect.gen(function* () {
      using fake = yield* fakeMuse();
      fake.muse.account = accountLogin("Alice@Meta.com");
      const laptop = yield* createMuse("muse-laptop");
      fake.muse.account = accountLogin("alice@meta.com");
      const desktop = yield* createMuse("muse-desktop");

      yield* publish(
        yield* openSession(laptop, fake.hosts, "laptop"),
        reading(1791447761610, 10, "tier-2"),
      );
      yield* publish(
        yield* openSession(desktop, fake.hosts, "desktop"),
        reading(1791447762610, 30, "tier-2"),
      );
      const accounts = collectLimitAccounts(
        linkedEnvironments([
          yield* laptop.snapshot.getSnapshot,
          yield* desktop.snapshot.getSnapshot,
        ]),
      );

      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.environments.map((environment) => environment.label)).toEqual([
        "Machine 0",
        "Machine 1",
      ]);
      expect(accounts[0]?.limits.windows.map((window) => window.usedPercent)).toEqual([30, 50]);
    }),
  );

  it.effect("keeps an email login's limits pooled when a later probe cannot read the account", () =>
    Effect.gen(function* () {
      using fake = yield* fakeMuse();
      fake.muse.account = accountLogin("alice@meta.com");
      const laptop = yield* createMuse("muse-laptop");
      const desktop = yield* createMuse("muse-desktop");
      yield* publish(
        yield* openSession(laptop, fake.hosts, "laptop"),
        reading(1791447761610, 10, "tier-2"),
      );
      yield* publish(
        yield* openSession(desktop, fake.hosts, "desktop"),
        reading(1791447762610, 30, "tier-2"),
      );

      fake.muse.account = olderHostAccount;
      const unreadable = yield* desktop.snapshot.refresh;
      const accounts = collectLimitAccounts(
        linkedEnvironments([yield* laptop.snapshot.getSnapshot, unreadable]),
      );

      expect(unreadable.auth.status).toBe("unknown");
      expect(unreadable.auth.email).toBe("alice@meta.com");
      expect(unreadable.auth.label).toBe("tier-2");
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.environments.map((environment) => environment.label)).toEqual([
        "Machine 0",
        "Machine 1",
      ]);
    }),
  );

  it.effect("shows a login labelled without an email once and keeps other logins apart", () =>
    Effect.gen(function* () {
      using fake = yield* fakeMuse();
      fake.muse.account = accountLogin("Team @ Meta");
      const laptop = yield* createMuse("muse-laptop");
      fake.muse.account = accountLogin(" team @ meta ");
      const desktop = yield* createMuse("muse-desktop");
      fake.muse.account = accountLogin("Other Team");
      const server = yield* createMuse("muse-server");

      yield* publish(
        yield* openSession(laptop, fake.hosts, "laptop"),
        reading(1791447761610, 10, "tier-2"),
      );
      yield* publish(
        yield* openSession(desktop, fake.hosts, "desktop"),
        reading(1791447762610, 30, "tier-2"),
      );
      yield* publish(
        yield* openSession(server, fake.hosts, "server"),
        reading(1791447763610, 90, "tier-2"),
      );
      const snapshots = [
        yield* laptop.snapshot.getSnapshot,
        yield* desktop.snapshot.getSnapshot,
        yield* server.snapshot.getSnapshot,
      ];
      const accounts = collectLimitAccounts(linkedEnvironments(snapshots));

      expect(snapshots[0]?.usageLimits?.credentialFingerprint).toMatch(/^account:[0-9a-f]{64}$/);
      expect(snapshots[1]?.usageLimits?.credentialFingerprint).toBe(
        snapshots[0]?.usageLimits?.credentialFingerprint,
      );
      expect(snapshots[2]?.usageLimits?.credentialFingerprint).not.toBe(
        snapshots[0]?.usageLimits?.credentialFingerprint,
      );
      expect(
        accounts.map((account) => ({
          plan: account.plan,
          environments: account.environments.map((environment) => environment.label),
          usedPercent: account.limits.windows.map((window) => window.usedPercent),
        })),
      ).toEqual([
        { plan: "tier-2", environments: ["Machine 0", "Machine 1"], usedPercent: [30, 50] },
        { plan: "tier-2", environments: ["Machine 2"], usedPercent: [90, 50] },
      ]);
    }),
  );

  it.effect("attributes usage that arrives before the first status probe reads the account", () =>
    Effect.gen(function* () {
      using fake = yield* fakeMuse();
      let answerAccount = (_account: Record<string, unknown>) => {};
      fake.muse.account = () =>
        new Promise((resolve) => {
          answerAccount = resolve;
        });
      const instance = yield* MuseDriver.create({
        instanceId: ProviderInstanceId.make("muse-test"),
        displayName: "Muse test",
        enabled: true,
        environment: [],
        config: { ...MuseDriver.defaultConfig(), binaryPath: process.execPath },
      });

      yield* publish(
        yield* openSession(instance, fake.hosts, "one"),
        reading(1791447762610, 70, "tier-2"),
      );
      expect((yield* instance.snapshot.getSnapshot).usageLimits?.credentialFingerprint).toBe(
        undefined,
      );
      answerAccount({ state: "accountLogin", label: "Team @ Meta" });
      fake.muse.account = accountLogin("Team @ Meta");
      // A refresh waits for the probe already in flight.
      const probed = yield* instance.snapshot.refresh;
      fake.muse.account = olderHostAccount;
      const unreadable = yield* instance.snapshot.refresh;

      expect(probed.usageLimits?.credentialFingerprint).toMatch(/^account:[0-9a-f]{64}$/);
      expect(probed.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([70, 50]);
      expect(probed.auth.label).toBe("tier-2");
      expect(unreadable.usageLimits).toEqual(probed.usageLimits);
    }),
  );

  it.effect("drops the previous login's limits when the host signs into another account", () =>
    Effect.gen(function* () {
      using fake = yield* fakeMuse();
      fake.muse.account = accountLogin("Team @ Meta");
      const instance = yield* createMuse("muse-test");
      const session = yield* openSession(instance, fake.hosts, "one");
      yield* publish(session, reading(1791447761610, 70, "tier-2"));
      const before = yield* instance.snapshot.getSnapshot;

      fake.muse.account = accountLogin("Other Team");
      const switched = yield* instance.snapshot.refresh;
      yield* publish(session, reading(1791447762610, 20, "tier-1"));
      const after = yield* instance.snapshot.getSnapshot;

      expect(switched.usageLimits).toBeUndefined();
      expect(after.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([20, 50]);
      expect(after.usageLimits?.credentialFingerprint).toMatch(/^account:[0-9a-f]{64}$/);
      expect(after.usageLimits?.credentialFingerprint).not.toBe(
        before.usageLimits?.credentialFingerprint,
      );
    }),
  );

  it.effect(
    "drops cached limits when a login loses or gains its identity between successful probes",
    () =>
      Effect.gen(function* () {
        using fake = yield* fakeMuse();
        fake.muse.account = accountLogin("Team @ Meta");
        const instance = yield* createMuse("muse-test");
        const session = yield* openSession(instance, fake.hosts, "one");
        yield* publish(session, reading(1791447761610, 70, "tier-2"));

        fake.muse.account = async () => ({ state: "accountLogin" });
        const unlabelled = yield* instance.snapshot.refresh;
        expect(unlabelled.usageLimits).toBeUndefined();

        yield* publish(session, reading(1791447762610, 40, "tier-2"));
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toBeDefined();

        fake.muse.account = accountLogin("Other Team");
        const identified = yield* instance.snapshot.refresh;
        expect(identified.usageLimits).toBeUndefined();
      }),
  );

  it.effect.each([
    {
      name: "signs out",
      account: { state: "loggedOut", credentialRequired: true },
      status: "error",
    },
    {
      name: "signs out on a keyless host",
      account: { state: "loggedOut", credentialRequired: false },
      status: "ready",
    },
    { name: "switches to an API key", account: { state: "apiKey" }, status: "ready" },
  ])("drops and ignores subscription limits after the host $name", ({ account, status }) =>
    Effect.gen(function* () {
      using fake = yield* fakeMuse();
      fake.muse.account = accountLogin("alice@meta.com");
      const instance = yield* createMuse("muse-test");
      const session = yield* openSession(instance, fake.hosts, "one");
      yield* publish(session, reading(1791447761610, 70, "tier-2"));

      fake.muse.account = async () => account;
      const refreshed = yield* instance.snapshot.refresh;
      yield* publish(session, reading(1791447762610, 20, "tier-2"));

      expect(refreshed.status).toBe(status);
      expect(refreshed.auth.email).toBeUndefined();
      expect(refreshed.usageLimits).toBeUndefined();
      expect((yield* instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
    }),
  );

  it.effect.each([
    { name: "signed out", account: { state: "loggedOut", credentialRequired: true } },
    { name: "on an API key", account: { state: "apiKey" } },
  ])("applies limits reported while $name once a refresh reads the new login", ({ account }) =>
    Effect.gen(function* () {
      using fake = yield* fakeMuse();
      fake.muse.account = async () => account;
      const instance = yield* createMuse("muse-test");
      const session = yield* openSession(instance, fake.hosts, "one");
      yield* publish(session, reading(1791447761610, 70, "tier-2"));
      const hidden = yield* instance.snapshot.getSnapshot;

      fake.muse.account = accountLogin("Team @ Meta");
      const signedIn = yield* instance.snapshot.refresh;

      expect(hidden.usageLimits).toBeUndefined();
      expect(signedIn.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([70, 50]);
      expect(signedIn.usageLimits?.credentialFingerprint).toMatch(/^account:[0-9a-f]{64}$/);
    }),
  );

  it.effect(
    "drops limits reported while signed out once a refresh finds the host still signed out",
    () =>
      Effect.gen(function* () {
        using fake = yield* fakeMuse();
        fake.muse.account = async () => ({ state: "loggedOut", credentialRequired: true });
        const instance = yield* createMuse("muse-test");
        yield* publish(
          yield* openSession(instance, fake.hosts, "one"),
          reading(1791447761610, 70, "tier-2"),
        );

        const stillSignedOut = yield* instance.snapshot.refresh;
        fake.muse.account = accountLogin("Team @ Meta");
        const signedIn = yield* instance.snapshot.refresh;

        expect(stillSignedOut.usageLimits).toBeUndefined();
        expect(signedIn.usageLimits).toBeUndefined();
      }),
  );
});
