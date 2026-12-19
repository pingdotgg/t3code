import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  DeviceHostUnavailableError,
  DeviceId,
  DeviceOperationError,
  EnvironmentId,
  EventId,
  LOCAL_DEVICE_HOST_ID,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import type * as DeviceHost from "../device/DeviceHost.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project:device-test");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");

const environmentId = EnvironmentId.make("environment-device-test");
const threadId = ThreadId.make("thread-device-test");
const invocation = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) => ({
  environmentId,
  requestNamespace: "provider-session-device-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-device-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const device = {
  hostId: "local",
  id: "UDID-1",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};
const state = {
  hosts: [
    {
      id: "local",
      kind: "local" as const,
      label: "This machine",
      platforms: [
        { platform: "ios" as const, available: true },
        { platform: "android" as const, available: false, reason: "No SDK" },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready" as const,
  hostStatuses: { local: { status: "ready" as const } },
  devices: [device],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
const png = new Uint8Array(8 + 25 + 12);
const pngView = new DataView(png.buffer);
pngView.setUint32(0, 0x89504e47);
pngView.setUint32(4, 0x0d0a1a0a);
pngView.setUint32(8, 13);
pngView.setUint32(12, 0x49484452);
pngView.setUint32(16, 1206);
pngView.setUint32(20, 2622);
pngView.setUint32(33, 0);
pngView.setUint32(37, 0x49454e44);

const unused = Effect.die("not used");
const readiness = {
  hostId: "local",
  nodePath: process.execPath,
  hub: { origin: "http://hub.test" },
  devices: {
    list: unused,
    boot: () => unused,
    attach: () => unused,
    shutdown: () => unused,
    screenshot: () => unused,
  },
  run: () => unused,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  agentDevice: null,
};
const seedThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  title: string,
  status: "running" | "completed",
) => {
  const runId = RunId.make(`run:${id}`);
  return Effect.gen(function* () {
    yield* projections.apply({
      id: EventId.make(`thread:${id}`),
      type: "thread.created",
      threadId: id,
      occurredAt: EPOCH,
      payload: McpToolAccessTestkit.idleThreadProjection({
        ...McpToolAccessTestkit.liveThreadShell(id),
        projectId,
        title,
      }).thread,
    });
    yield* projections.apply({
      id: EventId.make(`run-${status}:${id}`),
      type: "run.updated",
      threadId: id,
      runId,
      occurredAt: EPOCH,
      payload: {
        id: runId,
        threadId: id,
        ordinal: 1,
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: EPOCH,
        startedAt: EPOCH,
        completedAt: status === "completed" ? EPOCH : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  });
};

const seedIdleThreadWithBackground = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  title: string,
  pendingBackgroundTasks: ReadonlyArray<{
    readonly taskId: string;
    readonly kind: "command" | "background_task";
    readonly description?: string;
  }>,
) =>
  Effect.gen(function* () {
    yield* seedThread(projections, id, title, "completed");
    yield* projections.apply({
      id: EventId.make(`provider-thread:${id}`),
      type: "provider-thread.updated",
      threadId: id,
      driver: codexDriver,
      providerInstanceId: codexInstanceId,
      occurredAt: EPOCH,
      payload: {
        id: ProviderThreadId.make(`provider-thread:${id}`),
        driver: codexDriver,
        providerInstanceId: codexInstanceId,
        providerSessionId: null,
        appThreadId: id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks,
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
    });
  });

const makeToolkitLayer = <SeedError = never>(
  deviceOverrides: Partial<DeviceService.DeviceService["Service"]>,
  seedExtraThreads: Effect.Effect<void, SeedError, ProjectionStore.ProjectionStoreV2> = Effect.void,
) => {
  const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-device-toolkit-test-",
    name: "mcp-device-toolkit",
    environmentDescriptor: descriptorOf(environmentId, "Device Test"),
  });
  const layerDevices = Layer.effect(
    DeviceService.DeviceService,
    Effect.map(DeviceService.DeviceService, (real) =>
      DeviceService.DeviceService.of({ ...real, ...deviceOverrides }),
    ),
  ).pipe(
    Layer.provide(
      DeviceService.layer.pipe(
        Layer.provide(NetService.layer),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
  );
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* seedThread(projections, threadId, threadId, "running");
      yield* seedExtraThreads;
    }),
  );
  return McpHttpServer.layerDeviceToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerSeed),
    Layer.provideMerge(layerDevices),
    Layer.provideMerge(layerSupport),
  );
};

const openSession = {
  threadId,
  hostId: "local",
  deviceId: DeviceId.make("UDID-1"),
  platform: "ios" as const,
  openedAt: "2026-09-08T00:00:00.000Z",
};
const defaultDeviceOverrides: Partial<DeviceService.DeviceService["Service"]> = {
  state: Effect.succeed(state),
  list: Effect.succeed(state),
  agentReadinessIfSupported: () => Effect.succeed(readiness),
  open: (input) =>
    Effect.succeed({
      threadId: input.threadId,
      hostId: "local",
      deviceId: input.deviceId,
      platform: input.platform,
      openedAt: "2026-09-08T00:00:00.000Z",
    }),
  sessionsForThread: (id) => Effect.succeed(id === threadId ? [openSession] : []),
  agentClaims: () => Effect.succeed([]),
  locateSession: (input) =>
    Effect.succeed(
      input.threadId === threadId && input.deviceId === openSession.deviceId
        ? Option.some(openSession)
        : Option.none(),
    ),
  screenshot: () => Effect.succeed({ device, png }),
  close: () => Effect.void,
  // As for an Expo device, agent-device knows the device by a different id than T3.
  agentTarget: () =>
    Effect.succeed({
      agentDeviceId: "SIM-UDID",
      session: "thread-device",
      args: ["--config", "/host.json", "--session", "thread-device"],
    }),
  agentLauncher: ({ targetArgs }) =>
    Effect.succeedSome(`/state/device/targets/thread-device/${targetArgs.join("_")}/agent-device`),
};

const layerTest = makeToolkitLayer(defaultDeviceOverrides);

it.effect("registers the device tools and returns the screenshot as image content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name).toSorted();
      expect(names).toEqual(["device_close", "device_list", "device_open", "device_screenshot"]);

      const callWith = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities));

      const opened = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(opened.isError).toBe(false);
      const openedContent = opened.structuredContent as {
        agentDevice: { command: string; targetArgs: ReadonlyArray<string>; session: string };
        quickStart: string;
      };
      // Callers that pass the target flags, like test-t3-mobile's pair-client.sh, keep working.
      expect(openedContent.agentDevice).toMatchObject({
        targetArgs: [
          "--platform",
          "ios",
          "--udid",
          "SIM-UDID",
          "--config",
          "/host.json",
          "--session",
          "thread-device",
        ],
        session: "thread-device",
      });
      expect(openedContent.quickStart).toContain(
        `${openedContent.agentDevice.command} snapshot -i`,
      );
      // The launcher selects the device by agent-device's id for it, not T3's.
      expect(openedContent.agentDevice.command).toBe(
        "/state/device/targets/thread-device/--platform_ios_--udid_SIM-UDID_--config_/host.json_--session_thread-device/agent-device",
      );

      const shot = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-1" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(shot.isError).toBe(false);
      expect(shot.content.map((entry) => entry.type)).toEqual(["text", "image"]);
      expect(shot.structuredContent).toMatchObject({
        screenshot: { mimeType: "image/png", width: 1206, height: 2622 },
      });

      const foreign = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-2" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(foreign.isError).toBe(true);
      expect(foreign.content.map((entry) => entry.type)).toEqual(["text"]);

      const listed = yield* server
        .callTool({ name: "device_list", arguments: { hostId: "THIS MACHINE" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(listed.structuredContent).toMatchObject({
        hosts: [{ id: "local" }],
        devices: [device],
      });

      const unknownHost = yield* server
        .callTool({ name: "device_screenshot", arguments: { hostId: "oliverMac" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(unknownHost.isError).toBe(true);
      expect(unknownHost.content).toEqual([
        { type: "text", text: "No device host oliverMac. Known hosts: This machine (local)." },
      ]);

      const denied = yield* server
        .callTool({ name: "device_list", arguments: {} })
        .pipe(callWith(["preview"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(denied.isError).toBe(true);
      // The agent can't see Settings, and a running session keeps the capabilities it started with,
      // so the error says where the user turns access on and when it applies.
      expect(denied.content).toEqual([
        {
          type: "text",
          text: "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("rejects unavailable agent access before booting or opening a device", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_open", arguments: { platform: "ios" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Agent access is disabled."),
        }),
      ]),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      makeToolkitLayer({
        list: Effect.succeed(state),
        agentReadinessIfSupported: () =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: "local",
              reason: "Agent access is disabled.",
            }),
          ),
        open: () => Effect.die("Must not boot or register a device when agent access fails"),
      }),
    ),
  ),
);

describe("device targeting across hosts", () => {
  const macHost = {
    id: "mac-mini",
    kind: "ssh" as const,
    label: "Mac Mini",
    platforms: [
      { platform: "ios" as const, available: true },
      { platform: "android" as const, available: true },
    ],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const macIphone = { ...device, hostId: "mac-mini", id: "MAC-UDID" };
  const localPixel = {
    hostId: "local",
    id: "Pixel_10",
    platform: "android" as const,
    name: "Pixel 10",
    version: "Android 16",
    booted: false,
    physical: false,
  };
  const macPixel = { ...localPixel, hostId: "mac-mini" };
  const multiHostState = {
    ...state,
    hosts: [...state.hosts, macHost],
    hostStatuses: {
      local: { status: "ready" as const },
      "mac-mini": { status: "ready" as const },
    },
    devices: [device, macIphone, localPixel, macPixel],
  };
  const session = (hostId: string, deviceId: string, platform: "ios" | "android") => ({
    threadId,
    hostId,
    deviceId: DeviceId.make(deviceId),
    platform,
    openedAt: "2026-09-08T00:00:00.000Z",
  });

  const run = <A, E, SeedError = never>(
    sessions: ReadonlyArray<ReturnType<typeof session>>,
    program: (calls: {
      readonly opened: Array<{ hostId: string; deviceId: string }>;
      readonly closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }>;
      readonly call: (
        name: string,
        args: Record<string, unknown>,
      ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.McpErrorBase, McpServer.McpServer>;
    }) => Effect.Effect<A, E, McpServer.McpServer>,
    overrides: Partial<DeviceService.DeviceService["Service"]> = {},
    seedExtraThreads: Effect.Effect<
      void,
      SeedError,
      ProjectionStore.ProjectionStoreV2
    > = Effect.void,
  ) => {
    const opened: Array<{ hostId: string; deviceId: string }> = [];
    const closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }> = [];
    const deviceOverrides: Partial<DeviceService.DeviceService["Service"]> = {
      state: Effect.succeed(multiHostState),
      list: Effect.succeed({ ...multiHostState, sessions }),
      agentReadinessIfSupported: () => Effect.succeed(readiness),
      open: (input) =>
        Effect.sync(() => {
          opened.push({ hostId: input.hostId ?? "local", deviceId: input.deviceId });
          return session(input.hostId ?? "local", input.deviceId, input.platform);
        }),
      sessionsForThread: () => Effect.succeed(sessions),
      agentClaims: () => Effect.succeed([]),
      locateDevice: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            multiHostState.devices.find(
              (candidate) =>
                candidate.id === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      locateSession: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            sessions.find(
              (candidate) =>
                candidate.deviceId === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      screenshot: (target) =>
        Effect.succeed({
          device:
            multiHostState.devices.find(
              (candidate) => candidate.hostId === target.hostId && candidate.id === target.deviceId,
            ) ?? device,
          png,
        }),
      close: (input) =>
        Effect.sync(() => {
          closed.push({ hostId: input.hostId, deviceId: input.deviceId });
        }),
      agentTarget: () =>
        Effect.succeed({
          agentDeviceId: "MAC-UDID",
          session: "thread-device",
          args: ["--config", "/mac.json", "--session", "thread-device"],
        }),
      agentLauncher: () => Effect.succeedSome("/state/device/targets/thread-device/agent-device"),
      ...overrides,
    };
    return program({ opened, closed, call: callTool }).pipe(
      Effect.scoped,
      Effect.provide(makeToolkitLayer(deviceOverrides, seedExtraThreads)),
    );
  };
  const text = (result: McpSchema.CallToolResult) =>
    result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])).join("\n");
  const callTool = (name: string, args: Record<string, unknown>) =>
    McpServer.McpServer.pipe(
      Effect.flatMap((server) => server.callTool({ name, arguments: args })),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
      Effect.provideService(McpSchema.McpServerClient, client),
    );

  const localOpen = { hostId: device.hostId, deviceId: device.id };
  const macOpen = { hostId: macIphone.hostId, deviceId: macIphone.id };

  it.effect("lists open devices for the current thread", () =>
    run(
      [
        openSession,
        session(macIphone.hostId, macIphone.id, macIphone.platform),
        {
          ...session(macPixel.hostId, macPixel.id, macPixel.platform),
          threadId: ThreadId.make("other-thread"),
        },
      ],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_list", {});
          expect(result.structuredContent).toHaveProperty("open", [localOpen, macOpen]);
        }),
    ),
  );

  it.effect("opens a device id that exists only on another host", () =>
    run([], ({ opened, call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_open", { deviceId: "MAC-UDID" });
        const byLabel = yield* call("device_open", { platform: "ios", hostId: "MAC MINI" });
        expect(byLabel.isError).toBe(false);
        expect(text(result)).not.toContain("No device");
        expect(result.isError).toBe(false);
        expect(opened).toEqual([
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
        ]);
      }),
    ),
  );

  it.effect(
    "frees a device from a thread that stopped running and names one that is still running",
    () => {
      const idle = ThreadId.make("thread-idle");
      const gone = ThreadId.make("thread-deleted");
      const running = ThreadId.make("thread-running");
      const waking = ThreadId.make("thread-waking");
      const released: Array<string> = [];
      return run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(false);
            expect(released).toEqual([idle, gone]);
            const { quickStart } = result.structuredContent as { quickStart: string };
            expect(quickStart.split("\n")[0]).toBe(
              "Threads 'Fix login' (thread-running), 'Nightly check' (thread-waking) also have this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for those threads.",
            );
          }),
        {
          agentClaims: (opened) =>
            Effect.succeed(
              [idle, gone, running, waking].map((holder) => ({
                ...session(opened.hostId, opened.deviceId, "ios"),
                threadId: holder,
              })),
            ),
          releaseIdleClaim: (claim, idle) =>
            idle.pipe(
              Effect.tap((isIdle) =>
                Effect.sync(() => {
                  if (isIdle) released.push(claim.threadId);
                }),
              ),
            ),
        },
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          // A dev server left running does not keep the device.
          yield* seedIdleThreadWithBackground(projections, idle, "Idle thread", [
            { kind: "command", taskId: "task-1", description: "vp run dev" },
          ]);
          // A scheduled wakeup resumes the thread, so it keeps the device.
          yield* seedIdleThreadWithBackground(projections, waking, "Nightly check", [
            { kind: "background_task", taskId: "claude-scheduled-wakeup" },
          ]);
          yield* seedThread(projections, running, "Fix login", "running");
        }),
      );
    },
  );

  it.effect("writes a Windows launcher path as a PowerShell command", () =>
    run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { platform: "android", hostId: "local" });
          const { quickStart } = result.structuredContent as { quickStart: string };
          expect(quickStart).toContain(
            "  & 'C:\\Users\\O''Neil\\T3 Code\\O’’Brien\\agent-device.cmd' snapshot -i  #",
          );
        }),
      {
        agentLauncher: () =>
          Effect.succeedSome("C:\\Users\\O'Neil\\T3 Code\\O’Brien\\agent-device.cmd"),
      },
    ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("binds the launcher to the id the device booted with", () => {
    const targets: Array<string> = [];
    return run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "Pixel_10", hostId: "mac-mini" });
          expect(result.isError).toBe(false);
          expect(targets).toEqual(["emulator-5554", "emulator-5554"]);
        }),
      {
        open: (input) =>
          Effect.succeed(session(input.hostId ?? "local", "emulator-5554", "android")),
        agentTarget: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return { agentDeviceId: target.deviceId, session: "thread-device", args: [] };
          }),
        agentLauncher: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return Option.some("/state/device/targets/thread-device/agent-device");
          }),
      },
    );
  });

  it.effect("advises calling device_list when locateDevice or open reports a listing failure", () =>
    Effect.gen(function* () {
      const listFailure = new DeviceService.DeviceListFailedError({
        deviceId: DeviceId.make("Medium_Phone"),
        hosts: [{ id: "local", label: "This machine", detail: "hub unreachable" }],
      });
      const expected =
        "Device Medium_Phone is not in the last device list, and listing devices failed on This machine (hub unreachable). Call device_list to retry.";
      yield* run(
        [],
        ({ opened, call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "Medium_Phone" });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
            expect(opened).toEqual([]);
          }),
        { locateDevice: () => Effect.fail(listFailure) },
      );
      yield* run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", {
              deviceId: "Pixel_10",
              hostId: "local",
            });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
          }),
        {
          open: () =>
            Effect.fail(
              new DeviceOperationError({
                operation: "list",
                reason: "request_failed",
                cause: listFailure,
              }),
            ),
        },
      );
    }),
  );
  it.effect("screenshots an open device by id on whichever host it is on", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
        const byLabel = yield* call("device_screenshot", { hostId: "MAC MINI" });
        expect(byLabel.isError).toBe(false);
        expect(byLabel.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
      }),
    ),
  );

  it.effect("closes an open device on its host and treats an unopened one as closed", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ closed, call }) =>
      Effect.gen(function* () {
        expect((yield* call("device_close", { deviceId: "MAC-UDID" })).isError).toBe(false);
        expect((yield* call("device_close", { deviceId: "Pixel_9" })).isError).toBe(false);
        expect((yield* call("device_close", { hostId: "MAC MINI" })).isError).toBe(false);
        const unknown = yield* call("device_close", { hostId: "unknown-host" });
        expect(unknown.isError).toBe(true);
        expect(text(unknown)).toContain("No device host unknown-host.");
        expect(closed).toEqual([
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
          { hostId: undefined, deviceId: "Pixel_9" },
          { hostId: "mac-mini", deviceId: undefined },
        ]);
      }),
    ),
  );

  it.effect(
    "keeps an already-running Android AVD name usable for screenshot and close after device_open",
    () => {
      const shutdowns: Array<string> = [];
      let avdBooted = true;
      let easBooted = false;
      const makeHost = (
        id: string,
        kind: "local" | "eas",
        label: string,
        listDevices: () => ReadonlyArray<DeviceHost.HostDevice>,
        boot: (entry: DeviceHost.HostDevice) => string,
        onShutdown: (id: string) => void,
      ): DeviceHost.DeviceHost["Service"] => {
        const readyHost: DeviceHost.DeviceHostAgentReady = {
          nodePath: process.execPath,
          hub: { origin: "http://hub.test" },
          agentDevice: { baseUrl: "http://agent.test", token: "token", entryPath: "/entry" },
          devices: {
            list: Effect.sync(() => ({ devices: listDevices(), detail: undefined })),
            boot: (entry) => Effect.sync(() => boot(entry)),
            attach: () => Effect.void,
            shutdown: (entry) =>
              Effect.sync(() => {
                shutdowns.push(entry.id);
                onShutdown(entry.id);
              }),
            screenshot: () => Effect.succeed(png),
          },
          run: () => Effect.succeed({ code: 0, stdout: " V....D libx264", stderr: "" }),
          helpers: { serveSimAxSettings: null, serveSimCli: null },
        };
        return {
          id,
          label,
          summary: Effect.succeed({
            id,
            kind,
            label,
            platforms: [{ platform: "android", available: true }],
            hubInstalled: true,
            agentDeviceInstalled: true,
          }),
          platformAvailability: (platform) =>
            Effect.succeed({ platform, available: platform === "android" }),
          ensureReady: () => Effect.succeed(readyHost),
          ensureAgentReady: () => Effect.succeed(readyHost),
          current: Effect.succeed(readyHost),
          stopAgent: Effect.void,
          stop: Effect.void,
        };
      };
      const localHost = makeHost(
        LOCAL_DEVICE_HOST_ID,
        "local",
        "This machine",
        () => [
          avdBooted
            ? {
                id: "emulator-5554",
                name: "Medium_Phone",
                platform: "android",
                version: "Android 16",
                booted: true,
                physical: false,
              }
            : {
                id: "Medium_Phone",
                name: "Medium_Phone",
                platform: "android",
                version: "Android 16",
                booted: false,
                physical: false,
              },
        ],
        (entry) => entry.id,
        () => {
          avdBooted = false;
        },
      );
      const easHost = makeHost(
        "eas-host",
        "eas",
        "Expo Simulators",
        () => [
          easBooted
            ? {
                id: "eas-session-1",
                name: "Android (Expo Simulator)",
                platform: "android",
                version: "Android 16",
                booted: true,
                physical: false,
              }
            : {
                id: "eas-android",
                name: "Android (Expo Simulator)",
                platform: "android",
                version: "Android 16",
                booted: false,
                physical: false,
              },
        ],
        () => {
          easBooted = true;
          return "eas-session-1";
        },
        () => {
          easBooted = false;
        },
      );
      const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-mcp-device-avd-test-",
        name: "mcp-device-avd",
        environmentDescriptor: descriptorOf(environmentId, "Device Test"),
        settings: { enableDeviceSupport: true, enableAgentDeviceAccess: true },
      });
      const layerDevices = Layer.effect(
        DeviceService.DeviceService,
        DeviceService.makeWithHosts(
          new Map([
            [LOCAL_DEVICE_HOST_ID, localHost],
            [easHost.id, easHost],
          ]),
          undefined,
          () => Effect.succeed("/tmp/agent.json"),
          undefined,
          {
            bind: ({ session }) => Effect.succeed(`/state/device/targets/${session}/agent-device`),
            prune: () => Effect.void,
          },
        ).pipe(Effect.provide(NodeCrypto.layer)),
      );
      const layerSeed = Layer.effectDiscard(
        Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
          seedThread(projections, threadId, threadId, "running"),
        ),
      );
      const layerReal = McpHttpServer.layerDeviceToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(layerSeed),
        Layer.provideMerge(layerDevices),
        Layer.provideMerge(layerSupport),
      );
      return Effect.gen(function* () {
        const opened = yield* callTool("device_open", { deviceId: "Medium_Phone" });
        expect(opened.isError).toBe(false);
        expect(opened.structuredContent).toMatchObject({
          device: { id: "emulator-5554", name: "Medium_Phone" },
        });

        const shot = yield* callTool("device_screenshot", { deviceId: "Medium_Phone" });
        expect(shot.isError).toBe(false);

        const closed = yield* callTool("device_close", {
          deviceId: "Medium_Phone",
          shutdown: true,
        });
        expect(closed.isError).toBe(false);
        expect(shutdowns).toEqual(["emulator-5554"]);

        // Reopening an EAS device by its display name must not replace its original openedAs id.
        const openedEas = yield* callTool("device_open", {
          hostId: "eas-host",
          deviceId: "eas-android",
        });
        expect(openedEas.isError).toBe(false);
        const reopenedEas = yield* callTool("device_open", {
          hostId: "eas-host",
          deviceId: "Android (Expo Simulator)",
        });
        expect(reopenedEas.isError).toBe(false);
        const closedEas = yield* callTool("device_close", {
          hostId: "eas-host",
          deviceId: "eas-android",
          shutdown: true,
        });
        expect(closedEas.isError).toBe(false);
        expect(shutdowns).toEqual(["emulator-5554", "eas-session-1"]);

        const listed = yield* callTool("device_list", {});
        expect(listed.isError).toBe(false);
        expect(listed.structuredContent).toHaveProperty("open", []);
      }).pipe(Effect.scoped, Effect.provide(layerReal));
    },
  );
});
