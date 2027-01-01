import { PairingService } from "@t3tools/tailscale";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as Doctor from "../../../doctor/EnvironmentDoctorService.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as HostStorage from "../../../resourceTelemetry/HostStorage.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as WindowsFixedDrives from "../../../resourceTelemetry/windowsFixedDrives.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import * as WorktreeManagement from "../../../vcs/WorktreeManagement.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly host?: Layer.Layer<never>;
    readonly peerCall?: PeerForwarding.PeerForwarding["Service"]["call"];
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: {
            threadId,
            providerSessionId: "provider:preferences",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(overrides.host ?? Layer.empty),
          Layer.provide(layerSignIn),
        ),
        overrides.peerCall === undefined
          ? Layer.empty
          : Layer.effect(
              PeerForwarding.PeerForwarding,
              Effect.map(PeerForwarding.PeerForwarding, (real) =>
                PeerForwarding.PeerForwarding.of({ ...real, call: overrides.peerCall! }),
              ),
            ).pipe(Layer.provide(layerSignIn)),
      ),
    ),
  );
};

it.effect(
  "the read-only doctor tool forwards only the requested checks and cannot execute a fix",
  () =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const summary = { ok: 0, warning: 0, error: 0, skipped: 0 };
      const results = yield* toolkit
        .handle("t3_environment_doctor", { categories: ["mobile"] })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(Doctor.EnvironmentDoctorService, {
            run: ({ categories }) => {
              expect(categories).toEqual(["mobile"]);
              return Effect.succeed({
                summary,
                platform: "linux",
                arch: "x64",
                checkedAt: "2026-01-01T00:00:00.000Z",
                checks: [],
              });
            },
            applyFix: () => Effect.die("Unexpected mutation"),
          }),
        );
      expect(results.at(-1)?.result).toMatchObject({ summary });
    }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("environment load skips hardware probes until requested", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const snapshot = {
      sampledAt: 10,
      cpuCount: 4,
      cpuUtilization: 0.25,
      availableMemoryBytes: 4e9,
      totalMemoryBytes: 8e9,
    };
    const hardware = {
      cpuModel: "Test CPU",
      uptimeSeconds: 100,
      gpus: [{ name: "GPU", utilization: null, usedMemoryBytes: null, totalMemoryBytes: null }],
    };
    let probes = 0;
    const read = (input: { includeGpu?: boolean }) =>
      toolkit.handle("t3_environment_read", input).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
        Effect.provideService(HostResources.HostResources, {
          read: Effect.succeed(snapshot),
          readWithGpu: Effect.sync(() => {
            probes++;
            return { ...snapshot, ...hardware };
          }),
          readStorage: Effect.die("Unexpected storage probe"),
          readLiveWithGpu: Effect.succeed({ ...snapshot, ...hardware }),
          readDetailed: Effect.succeed({ ...snapshot, ...hardware }),
          readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, unmeasured: [] }),
          pressure: Stream.empty,
        }),
      );
    expect(yield* read({})).toMatchObject({ machine: { cpuUsedPercent: 25 } });
    expect(probes).toBe(0);
    expect(yield* read({ includeGpu: true })).toMatchObject({ machine: hardware });
    expect(probes).toBe(1);
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("pairing and storage recheck local full access before changes", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const local = yield* McpInvocationContext.McpInvocationContext;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const item = {
      path: "/data/file",
      mount: "/data",
      action: "trash" as const,
      revision: "rev",
    };
    let scanned = 0;
    let changed = 0;
    let linked = false;
    let revoke = false;
    let fullAccess = true;
    let nextRun = false;
    let activeRunId = runId;
    const storage = HostStorage.HostStorage.of({
      watchAnalysis: () => Stream.empty,
      startAnalysis: () => Effect.sync(() => ++scanned),
      cancelAnalysis: () =>
        Effect.sync(() => {
          changed++;
        }),
      clearAnalysis: () =>
        Effect.sync(() => {
          changed++;
        }),
      scanHostDevCaches: () => Effect.succeed({ entries: [], partial: false }),
      cleanHostDevCaches: ({ ids }, beforeChange) =>
        Effect.gen(function* () {
          if (revoke) fullAccess = false;
          yield* beforeChange ?? Effect.die("Missing live authorization check");
          return { deletedIds: ids, failed: [] };
        }),
      scanBuildArtifacts: () =>
        Effect.succeed({
          entries: [],
          totalBytes: 0,
          scannedRoots: [],
          truncated: false,
          skippedCount: 0,
        }),
      cleanBuildArtifacts: (_, beforeChange) =>
        Effect.gen(function* () {
          yield* beforeChange ?? Effect.die("Missing live authorization check");
          return { deletedPaths: [], reclaimedBytes: 0, failed: [] };
        }),
      analyze: ({ mount }) =>
        Effect.sync(() => {
          scanned++;
          if (nextRun) activeRunId = RunId.make("run:next");
          return { mount, path: mount, parent: null, totalBytes: 0, entries: [], partial: false };
        }),
      manage: (request, beforeChange) =>
        Effect.gen(function* () {
          expect(request).toEqual(item);
          if (nextRun) activeRunId = RunId.make("run:another");
          if (revoke) fullAccess = false;
          yield* beforeChange ?? Effect.die("Missing live authorization check");
          changed++;
        }),
    });
    const services = Layer.mergeAll(
      Layer.succeed(HostStorage.HostStorage, storage),
      Layer.succeed(ThreadManagement.ThreadManagementService, {
        ...threads,
        getThreadShell: (id) =>
          Effect.sync(() => ({
            ...liveThreadShell(id, {
              runtimeMode: fullAccess ? "full-access" : "approval-required",
              activeRunId,
            }),
            ...(linked
              ? {
                  linkOrigin: {
                    sessionId: "linked",
                    label: "peer",
                    access: "full-access" as const,
                  },
                }
              : {}),
          })),
      }),
    );
    let repairs = 0;
    const repair = (scope = local, confirm = true) =>
      toolkit
        .handle("t3_tailscale_pairing_repair", {
          host: "pc.example.ts.net",
          sshUser: "example",
          expectedEnvironmentId: EnvironmentId.make("pc"),
          openPairing: false,
          confirm,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(PairingService, {
            check: () => Effect.die("unexpected check"),
            repair: (_, authorize) =>
              Effect.gen(function* () {
                if (revoke) fullAccess = false;
                yield* authorize;
                repairs++;
                return { status: "verified" as const };
              }),
          }),
          Effect.provide(services),
        );
    const scan = (scope = local) =>
      toolkit.handle("t3_storage_analyze", { mount: item.mount }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provide(Layer.merge(WorktreeManagement.layer, services)),
      );
    const manage = (scope = local, confirm = true) =>
      toolkit.handle("t3_storage_manage", { ...item, confirm }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provide(services),
      );
    const cacheScan = (scope = local) =>
      toolkit.handle("t3_storage_dev_caches_scan", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provide(services),
      );
    const cacheClean = (scope = local, confirm = true) =>
      toolkit
        .handle("t3_storage_dev_caches_clean", {
          ids: ["cache:gradle-caches"],
          mode: "trash",
          confirm,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provide(services),
        );
    const clean = (scope = local, confirm = true) =>
      toolkit.handle("t3_storage_clean_build_artifacts", { paths: ["/data/build"], confirm }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provide(services),
      );
    const client = (access: "read-only" | "full-access") => ({
      ...local,
      thread: undefined,
      client: { sessionId: "outside", label: "client", access },
    });
    const denied = { code: "capability_denied" };
    for (const scope of [
      client("read-only"),
      client("full-access"),
      { ...local, runtimeModeCeiling: "auto" as const },
    ]) {
      expect(yield* repair(scope)).toMatchObject(denied);
      expect(yield* scan(scope)).toMatchObject(denied);
      expect(yield* manage(scope)).toMatchObject(denied);
      expect(yield* clean(scope)).toMatchObject(denied);
      expect(yield* cacheScan(scope)).toMatchObject(denied);
      expect(yield* cacheClean(scope)).toMatchObject(denied);
    }
    linked = true;
    expect(yield* repair()).toMatchObject(denied);
    expect(yield* scan()).toMatchObject(denied);
    expect(yield* manage()).toMatchObject(denied);
    expect(scanned).toBe(0);
    linked = false;
    expect(yield* repair(local, false)).toMatchObject({ code: "invalid_request" });
    expect(repairs).toBe(0);
    expect(yield* repair()).toMatchObject({ status: "verified" });
    revoke = true;
    expect(yield* repair()).toMatchObject(denied);
    expect(repairs).toBe(1);
    fullAccess = true;
    revoke = false;
    expect(yield* scan()).toMatchObject({ analysis: { mount: "/data" } });
    expect(yield* clean(local, false)).toMatchObject({ code: "invalid_request" });
    expect(yield* clean()).toMatchObject({ failed: [] });
    expect(yield* cacheScan()).toMatchObject({ entries: [] });
    expect(yield* cacheClean(local, false)).toMatchObject({ code: "invalid_request" });
    expect(yield* cacheClean()).toMatchObject({ deletedIds: ["cache:gradle-caches"] });
    expect(yield* manage(local, false)).toMatchObject({ code: "invalid_request" });
    expect(changed).toBe(0);
    expect(yield* manage()).toEqual({ path: item.path, action: item.action });
    nextRun = true;
    expect(yield* scan()).toMatchObject({ code: "parent_not_active" });
    expect(yield* manage()).toMatchObject(denied);
    nextRun = false;
    revoke = true;
    expect(yield* cacheClean()).toMatchObject(denied);
    fullAccess = true;
    expect(yield* manage()).toMatchObject(denied);
    expect(yield* scan()).toMatchObject(denied);
    expect(changed).toBe(1);
    expect(scanned).toBe(2);
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

const layerSaturatedWindows = () => {
  let reads = 0;
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(WindowsFixedDrives.NativeModulePath, null),
    Layer.succeed(HostResources.HostSystemProbes, {
      statfs: () => Promise.resolve({ bavail: 2 ** 30, blocks: 2 ** 31, bsize: 512 }),
      realpath: (path) => Promise.resolve(path),
      cpu: () => Promise.resolve({ manufacturer: "", brand: "" }),
      gpu: () => Promise.resolve([]),
      time: () => Promise.resolve(null),
      // Every CPU is fully busy between readings; Windows always reports a zero load average.
      cpus: () => {
        const times = { user: 100 * reads++, nice: 0, sys: 0, idle: 0, irq: 0 };
        return Array.from({ length: 8 }, () => ({ times }));
      },
      totalmem: () => 16 * 1024 ** 3,
      freemem: () => 64 * 1024 ** 2,
      loadavg: () => [0, 0, 0],
      availableParallelism: () => 8,
    }),
  );
};

it.effect("t3_environment_read never calls a saturated Windows machine calm", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const readMachine = Effect.gen(function* () {
      const fiber = yield* toolkit
        .handle("t3_environment_read", {})
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const result = (yield* Fiber.join(fiber)).at(-1)?.result;
      return result !== undefined && "machine" in result ? result.machine : undefined;
    });
    yield* readMachine;
    const machine = yield* readMachine;

    expect(machine?.cpuUsedPercent).toBe(100);
    expect(machine?.pressure.cpu).not.toBe("none");
    expect(machine?.pressure.memory).not.toBe("none");
    expect(machine?.pressure.io).not.toBe("none");
  }).pipe(Effect.provide(layerEnvironment({ host: layerSaturatedWindows() }))),
);

it.effect("a link carries unmeasured pressure in a form older servers still decode", () => {
  const read = (params: { readonly environmentId?: EnvironmentId }) =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const fiber = yield* toolkit
        .handle("t3_environment_read", params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const result = (yield* Fiber.join(fiber)).at(-1)?.result;
      if (result === undefined || !("machine" in result)) return yield* Effect.die("no machine");
      return result;
    });
  return Effect.gen(function* () {
    const answer = yield* Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return yield* read({}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          thread: undefined,
          client: { sessionId: "link", label: "Peer", access: "full-access", linked: true },
        }),
      );
    }).pipe(Effect.provide(layerEnvironment({ host: layerSaturatedWindows() })));
    expect(answer.machine?.pressure).toEqual({
      memory: "none",
      cpu: "none",
      io: "none",
      disk: "none",
    });

    const shown = yield* read({ environmentId: EnvironmentId.make("windows-peer") }).pipe(
      Effect.provide(
        layerEnvironment({
          peerCall: () => Effect.succeed(answer as never),
        }),
      ),
    );
    expect(shown.machine?.pressure).toEqual({
      memory: "unknown",
      cpu: "unknown",
      io: "unknown",
      disk: "none",
    });
    expect(shown.machine).not.toHaveProperty("unmeasuredPressure");
  });
});

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});
