import { it, expect } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ThreadId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2AppThread,
  DeviceOperationError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as ServerConfig from "../config.ts";
import * as Devices from "../device/DeviceService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Ports from "../preview/PortScanner.ts";
import * as Previews from "../preview/Manager.ts";
import * as Tasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Terminals from "../terminal/Manager.ts";
import * as Projections from "./ProjectionStore.ts";
import * as Cleanup from "./ResourceCleanupService.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";

it.effect.each(["idle", "deleted", "running", "waking", "command", "unreadable"] as const)(
  "releases only an idle device claim (%s)",
  (state) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("claim-owner");
      const shell = liveThreadShell(threadId, {
        activeRunId: state === "running" ? RunId.make("running") : null,
      });
      const cleanup = yield* Cleanup.ResourceCleanupService.pipe(
        Effect.provide(
          Cleanup.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                FileSystem.layerNoop({}),
                ServerConfig.layerTest("/test", { prefix: "t3-claim-cleanup-" }).pipe(
                  Layer.provide(NodeServices.layer),
                ),
                Layer.mock(Devices.DeviceService)({ releaseIdleClaim: (_claim, idle) => idle }),
                Layer.mock(Previews.PreviewManager)({}),
                Layer.mock(Tasks.ScheduledTaskService)({}),
                Layer.mock(Terminals.TerminalManager)({}),
                Layer.mock(Ports.PortDiscovery)({ trackAgent: () => () => undefined }),
                Layer.mock(Projections.ProjectionStoreV2)({
                  getThreadShell: () =>
                    state === "unreadable"
                      ? Effect.fail(
                          new Projections.ProjectionStoreThreadNotFoundError({ threadId }),
                        )
                      : Effect.succeed(
                          state === "deleted"
                            ? null
                            : {
                                ...shell,
                                pendingBackgroundTasks:
                                  state === "waking" || state === "command"
                                    ? [
                                        {
                                          kind: state === "waking" ? "background_task" : "command",
                                          taskId: "pending",
                                        },
                                      ]
                                    : [],
                              },
                        ),
                }),
              ),
            ),
          ),
        ),
      );
      const released = yield* cleanup.cleanupRuntime({
        mode: "idle-device-claim",
        claim: {
          threadId,
          hostId: "local",
          deviceId: "phone",
          platform: "android",
          openedAt: "2026-11-14T00:00:00Z",
        },
      });
      expect(released).toBe(state === "idle" || state === "deleted" || state === "command");
    }).pipe(Effect.scoped),
);

it.effect("preserves services reactivated while archive cleanup waits for discovery", () =>
  Effect.gen(function* () {
    const discovered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let archivedAt: DateTime.Utc | null = DateTime.makeUnsafe("2026-11-14T00:00:00Z");
    let stopped = false;
    let testFailures = false;
    const released: string[] = [];
    const cleanup = yield* Cleanup.ResourceCleanupService.pipe(
      Effect.provide(
        Cleanup.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({}),
              ServerConfig.layerTest("/test", { prefix: "t3-cleanup-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
              Layer.mock(Devices.DeviceService)({
                sessionsForThread: (threadId) =>
                  Effect.succeed(
                    testFailures
                      ? ["remote", "local"].map((hostId) => ({
                          threadId,
                          hostId,
                          deviceId: "phone",
                          platform: "android" as const,
                          openedAt: "2026-11-14T00:00:00Z",
                        }))
                      : [],
                  ),
                closeRetired: (session, shouldClose) =>
                  shouldClose.pipe(
                    Effect.flatMap((allowed) =>
                      !allowed
                        ? Effect.void
                        : session.hostId === "remote"
                          ? Effect.fail(
                              new DeviceOperationError({
                                operation: "close",
                                reason: "request_failed",
                                cause: new Error("offline fixture"),
                              }),
                            )
                          : Effect.sync(() => {
                              released.push(session.hostId);
                            }),
                    ),
                  ),
              }),
              Layer.mock(Previews.PreviewManager)({}),
              Layer.mock(Tasks.ScheduledTaskService)({}),
              Layer.mock(Projections.ProjectionStoreV2)({
                getThread: () =>
                  Effect.sync((): OrchestrationV2AppThread => ({
                    id: ThreadId.make("retiring"),
                    projectId: ProjectId.make("project"),
                    title: "Thread",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: null,
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: ThreadId.make("retiring"),
                    },
                    forkedFrom: null,
                    createdBy: "user",
                    creationSource: "web",
                    createdAt: DateTime.makeUnsafe(0),
                    updatedAt: DateTime.makeUnsafe(0),
                    archivedAt,
                    deletedAt: null,
                    settledAt: null,
                    settledOverride: null,
                    lastVisitedAt: null,
                  })),
              }),
              Layer.mock(Terminals.TerminalManager)({
                close: () => Effect.void,
                closeOnSettle: () => Effect.void,
              }),
              Layer.mock(Ports.PortDiscovery)({
                trackAgent: () => () => undefined,
                stopThreadServers: ({ shouldStop }) =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(discovered, undefined);
                    yield* Deferred.await(resume);
                    if (!shouldStop || (yield* shouldStop)) stopped = true;
                  }),
              }),
            ),
          ),
        ),
      ),
    );
    const running = yield* cleanup
      .cleanupRuntime({ threadId: ThreadId.make("retiring"), mode: "removed" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(discovered);
    archivedAt = null;
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(running);
    expect(stopped).toBe(false);
    archivedAt = DateTime.makeUnsafe("2026-11-14T00:00:01Z");
    testFailures = true;
    const retry = yield* Effect.result(
      cleanup.cleanupRuntime({ threadId: ThreadId.make("retiring"), mode: "removed" }),
    );
    expect(retry._tag).toBe("Failure");
    expect(released).toEqual(["local"]);
  }).pipe(Effect.scoped),
);

it.effect("marks only idle-device runtime cleanups as routine spans", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("settled-thread");
    const ended: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          ended.push(span);
        };
        return span;
      },
    });
    const cleanup = yield* Cleanup.ResourceCleanupService.pipe(
      Effect.provide(
        Cleanup.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({}),
              ServerConfig.layerTest("/test", { prefix: "t3-routine-cleanup-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
              Layer.mock(Devices.DeviceService)({
                cleanupIdleLocalDevices: () => Effect.void,
                releaseIdleClaim: (_claim, idle) => idle,
                sessionsForThread: () => Effect.succeed([]),
              }),
              Layer.mock(Previews.PreviewManager)({}),
              Layer.mock(Tasks.ScheduledTaskService)({}),
              Layer.mock(Terminals.TerminalManager)({
                closeOnSettle: () => Effect.void,
              }),
              Layer.mock(Ports.PortDiscovery)({
                trackAgent: () => () => undefined,
                stopThreadServers: () => Effect.void,
              }),
              Layer.mock(Projections.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
                getThread: () =>
                  Effect.succeed({
                    id: threadId,
                    projectId: ProjectId.make("project"),
                    title: "Thread",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: null,
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: threadId,
                    },
                    forkedFrom: null,
                    createdBy: "user",
                    creationSource: "web",
                    createdAt: DateTime.makeUnsafe(0),
                    updatedAt: DateTime.makeUnsafe(0),
                    archivedAt: DateTime.makeUnsafe("2026-11-14T00:00:00Z"),
                    deletedAt: null,
                    settledAt: DateTime.makeUnsafe("2026-11-14T00:00:00Z"),
                    settledOverride: "settled",
                    lastVisitedAt: null,
                  }),
              }),
            ),
          ),
        ),
      ),
    );

    yield* cleanup.cleanupRuntime({ mode: "idle-devices" }).pipe(Effect.withTracer(tracer));
    yield* cleanup
      .cleanupRuntime({
        mode: "idle-device-claim",
        claim: {
          threadId,
          hostId: "local",
          deviceId: "phone",
          platform: "android",
          openedAt: "2026-11-14T00:00:00Z",
        },
      })
      .pipe(Effect.withTracer(tracer));
    yield* cleanup.cleanupRuntime({ mode: "settled", threadId }).pipe(Effect.withTracer(tracer));
    yield* cleanup.cleanupRuntime({ mode: "removed", threadId }).pipe(Effect.withTracer(tracer));

    const spans = ended.filter((span) => span.name === "ResourceCleanupService.cleanupRuntime");
    expect(spans).toHaveLength(4);
    expect(spans.map((span) => span.attributes.get("t3.trace.routine"))).toEqual([
      true,
      true,
      undefined,
      undefined,
    ]);
  }).pipe(Effect.scoped),
);

const makeCleanupThread = (
  threadId: ThreadId,
  overrides: Partial<
    Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt" | "settledOverride">
  >,
): OrchestrationV2AppThread => ({
  id: threadId,
  projectId: ProjectId.make("project"),
  title: "Thread",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: threadId,
  },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: DateTime.makeUnsafe(0),
  updatedAt: DateTime.makeUnsafe(0),
  archivedAt: null,
  deletedAt: null,
  settledAt: null,
  settledOverride: null,
  lastVisitedAt: null,
  ...overrides,
});

it.effect.each([
  {
    name: "active terminal only",
    registrations: [{ threadId: ThreadId.make("active"), keepOnSettle: false, hasProcesses: true }],
    threads: new Map<ThreadId, OrchestrationV2AppThread | null>([
      [ThreadId.make("active"), makeCleanupThread(ThreadId.make("active"), {})],
    ]),
    expectScanTerminals: false,
    expectedIds: [ThreadId.make("device-thread"), ThreadId.make("agent-thread")],
  },
  {
    name: "settled thread with keepOnSettle terminal and idle non-kept terminal without processes",
    registrations: [
      { threadId: ThreadId.make("settled-kept"), keepOnSettle: true, hasProcesses: true },
      { threadId: ThreadId.make("settled-kept"), keepOnSettle: false, hasProcesses: false },
    ],
    threads: new Map<ThreadId, OrchestrationV2AppThread | null>([
      [
        ThreadId.make("settled-kept"),
        makeCleanupThread(ThreadId.make("settled-kept"), { settledOverride: "settled" }),
      ],
    ]),
    expectScanTerminals: false,
    expectedIds: [ThreadId.make("device-thread"), ThreadId.make("agent-thread")],
  },
  {
    name: "settled thread with non-kept terminal",
    registrations: [
      { threadId: ThreadId.make("settled-drop"), keepOnSettle: false, hasProcesses: true },
    ],
    threads: new Map<ThreadId, OrchestrationV2AppThread | null>([
      [
        ThreadId.make("settled-drop"),
        makeCleanupThread(ThreadId.make("settled-drop"), { settledOverride: "settled" }),
      ],
    ]),
    expectScanTerminals: true,
    expectedIds: [
      ThreadId.make("device-thread"),
      ThreadId.make("settled-drop"),
      ThreadId.make("agent-thread"),
    ],
  },
  {
    name: "archived thread with keepOnSettle terminal",
    registrations: [
      { threadId: ThreadId.make("archived-kept"), keepOnSettle: true, hasProcesses: true },
    ],
    threads: new Map<ThreadId, OrchestrationV2AppThread | null>([
      [
        ThreadId.make("archived-kept"),
        makeCleanupThread(ThreadId.make("archived-kept"), {
          archivedAt: DateTime.makeUnsafe("2026-11-14T00:00:00Z"),
        }),
      ],
    ]),
    expectScanTerminals: true,
    expectedIds: [
      ThreadId.make("device-thread"),
      ThreadId.make("archived-kept"),
      ThreadId.make("agent-thread"),
    ],
  },
  {
    name: "deleted thread missing from projections with keepOnSettle terminal",
    registrations: [
      { threadId: ThreadId.make("deleted-kept"), keepOnSettle: true, hasProcesses: true },
    ],
    threads: new Map<ThreadId, OrchestrationV2AppThread | null>([
      [ThreadId.make("deleted-kept"), null],
    ]),
    expectScanTerminals: true,
    expectedIds: [
      ThreadId.make("device-thread"),
      ThreadId.make("deleted-kept"),
      ThreadId.make("agent-thread"),
    ],
  },
])(
  "runtimeThreadIds gates terminal scanning by thread retirement and keepOnSettle ($name)",
  ({ registrations, threads, expectScanTerminals, expectedIds }) =>
    Effect.gen(function* () {
      const scanCalls: Array<{
        readonly configuredUrls?: ReadonlyArray<string>;
        readonly options?: {
          readonly refreshAgents?: true | "backoff";
          readonly includeTerminals?: boolean;
        };
      }> = [];
      const terminalThreadId = registrations[0]!.threadId;
      const cleanup = yield* Cleanup.ResourceCleanupService.pipe(
        Effect.provide(
          Cleanup.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                FileSystem.layerNoop({}),
                ServerConfig.layerTest("/test", { prefix: "t3-runtime-ids-" }).pipe(
                  Layer.provide(NodeServices.layer),
                ),
                Layer.effect(
                  Devices.DeviceService,
                  Devices.makeWithHosts(new Map(), undefined, undefined, undefined, undefined, {
                    initial: [
                      {
                        threadId: ThreadId.make("device-thread"),
                        hostId: "local",
                        deviceId: "phone",
                        platform: "android",
                        openedAt: "2026-11-14T00:00:00Z",
                      },
                    ],
                    save: () => Effect.void,
                  }),
                ).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      NodeServices.layer,
                      NodeCrypto.layer,
                      ServerSettings.layerTest(),
                    ),
                  ),
                ),
                Previews.layer.pipe(Layer.provide(NodeCrypto.layer)),
                Layer.succeed(Tasks.ScheduledTaskService, {
                  deleteForThread: () => Effect.void,
                } as unknown as Tasks.ScheduledTaskService["Service"]),
                Layer.succeed(Terminals.TerminalManager, {
                  closeOnSettle: () => Effect.void,
                } as unknown as Terminals.TerminalManager["Service"]),
                Layer.effect(
                  Ports.PortDiscovery,
                  Effect.map(Ports.PortDiscovery, (scanner) => ({
                    ...scanner,
                    terminalRegistrations: Effect.succeed(registrations),
                    scan: (configuredUrls, options) =>
                      Effect.sync(() => {
                        scanCalls.push({
                          ...(configuredUrls ? { configuredUrls } : {}),
                          ...(options ? { options } : {}),
                        });
                        return [
                          {
                            host: "localhost",
                            port: 43_210,
                            url: "http://localhost:43210",
                            processName: "node",
                            pid: 1001,
                            terminal: { threadId: terminalThreadId, terminalId: "term-1" },
                            agent: null,
                          },
                          {
                            host: "localhost",
                            port: 43_211,
                            url: "http://localhost:43211",
                            processName: "node",
                            pid: 1002,
                            terminal: null,
                            agent: { threadId: ThreadId.make("agent-thread") },
                          },
                        ];
                      }),
                  })),
                ).pipe(Layer.provide(Ports.layerTest)),
                Layer.effect(
                  Projections.ProjectionStoreV2,
                  Effect.map(Projections.ProjectionStoreV2, (store) => ({
                    ...store,
                    getThread: (threadId) => {
                      const thread = threads.get(threadId) ?? null;
                      return thread === null
                        ? Effect.fail(
                            new Projections.ProjectionStoreThreadNotFoundError({ threadId }),
                          )
                        : Effect.succeed(thread);
                    },
                  })),
                ).pipe(
                  Layer.provide(
                    Projections.layer.pipe(
                      Layer.provide(
                        Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );

      expect(yield* cleanup.runtimeThreadIds).toEqual(expectedIds);
      expect(yield* cleanup.runtimeThreadIds).toEqual(expectedIds);
      expect(scanCalls).toEqual([
        {
          configuredUrls: [],
          options: expectScanTerminals
            ? { refreshAgents: "backoff" }
            : { refreshAgents: "backoff", includeTerminals: false },
        },
        {
          configuredUrls: [],
          options: expectScanTerminals
            ? { refreshAgents: "backoff" }
            : { refreshAgents: "backoff", includeTerminals: false },
        },
      ]);
    }).pipe(Effect.scoped),
);
