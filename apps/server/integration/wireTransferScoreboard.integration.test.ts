// @effect-diagnostics nodeBuiltinImport:off - Measures real local HTTP and WebSocket sockets.
import * as NodeHttp from "node:http";
import * as NodeUtil from "node:util";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  ClientActivityReportInput,
  ClientServerSettingsPatch,
  CommandId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentAuthorizationError,
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  GitManagerServiceError,
  IsoDateTime,
  MessageId,
  NodeId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2CommandOutputError,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellResumable,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ProjectListEntriesError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInstanceMutation,
  PullRequestDiffResult,
  ReviewDiffPreviewError,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
  RunId,
  ServerLifecycleStreamEvent,
  ServerSettings,
  ServerSettingsError,
  SourceControlProviderKind,
  TerminalAttachInput,
  TerminalAttachStreamEvent,
  TerminalError,
  TerminalWriteInput,
  ThreadId,
  TurnItemId,
  VcsStatusStreamEvent,
  VcsStatusSubscriptionInput,
  WS_METHODS,
  WsSubscribeServerConfigRpc,
  serverProviderDeltas,
  type EnvironmentOrchestrationShellSnapshotQuery,
  type EnvironmentOrchestrationThreadBoundedSnapshotQuery,
  type EnvironmentOrchestrationThreadHistoryQuery,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2SubscribeShellInput,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadStreamItem,
  type ProjectEntry,
  type PullRequestDiffInput,
  type ResolvedKeybindingsConfig,
  type ReviewDiffFileStat,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@t3tools/shared/socketFrameParts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";

import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ServerHttp from "../src/http.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as OrchestrationHttp from "../src/orchestration-v2/http.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ServerLifecycleEvents from "../src/serverLifecycleEvents.ts";
import * as ServerSettingsModule from "../src/serverSettings.ts";
import { withSocketHeartbeat } from "../src/socketHeartbeat.ts";
import { terminalOutputStream, withOutputWindow } from "../src/terminal/OutputProtocol.ts";
import {
  WS_RPC_SERVER_OPTIONS,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  withLateConfigDiscovery,
} from "../src/ws.ts";
import {
  diffWebSocketTransferTotals,
  measureHttpGet,
  measureHttpPost,
  openMeasuredWsClient,
  type HttpTransferMeasurement,
  type MeasuredWsClient,
} from "./NetworkTransferMeasurement.integration.ts";
import {
  FLEET_PROJECT_IDENTITY,
  LONG_TURN_THREAD_ID,
  THREAD_ID,
  fleetProjectCreated,
  longTurnThreadBatches,
  shellFleetEvents,
  threadCreated,
  turnEvents,
} from "./TransferBudgetV2Fixture.integration.ts";
import {
  WIRE_SCOREBOARD_BUCKETS,
  buildWireTransferScoreboard,
  formatWireScoreboardJson,
  formatWireScoreboardMarkdown,
  httpScenarioMeasurement,
  wsScenarioMeasurement,
  type WireModeRun,
  type WireScenarioMeasurement,
  type WireTransportMode,
} from "./WireTransferScoreboardReport.integration.ts";

const PROVIDER = ProviderDriverKind.make("claudeAgent");
const SCOREBOARD_PROJECT_ID = ProjectId.make("transfer-project");
const SCOREBOARD_WORKSPACE_ROOT = "/tmp/transfer-budget";
const STREAM_THREAD_ID = ThreadId.make("wire-scoreboard-stream-thread");
const STREAM_RUN_ID = RunId.make("wire-scoreboard-stream-run");
const STREAM_NODE_ID = NodeId.make("wire-scoreboard-stream-node");
const STREAM_USER_MESSAGE_ID = MessageId.make("wire-scoreboard-user-msg");
const STREAM_ASSISTANT_MESSAGE_ID = MessageId.make("wire-scoreboard-assistant-msg");
const STREAM_ASSISTANT_ITEM_ID = TurnItemId.make("wire-scoreboard-assistant-item");
const STREAM_REASONING_ITEM_ID = TurnItemId.make("wire-scoreboard-reasoning-item");
const STREAM_CMD_ITEM_ID = TurnItemId.make("wire-scoreboard-cmd-item");
const STREAM_MCP_ITEM_ID = TurnItemId.make("wire-scoreboard-mcp-item");
const FIXED_TIME = DateTime.makeUnsafe("2026-06-01T00:00:00Z");
const FIXED_ISO = "2026-06-01T00:00:00.000Z";
const REFRESHED_ISO = "2026-06-01T00:05:00.000Z";
const STREAM_REASONING_CHUNKS = 15;
const STREAM_ASSISTANT_CHUNKS = 35;
const COMMAND_OUTPUT_BURSTS = 3;
const TERMINAL_OUTPUT_CHUNKS = 20;
const TERMINAL_KEYSTROKES = ["v", "p", " ", "t", "e", "s", "t", " ", "r", "\r"] as const;
const PROBE_COUNT = 6;

const CLIENT_BOUNDED_OPT_INS = {
  compactTurnItems: "1",
  dedupeBodies: "1",
  compactIds: "1",
  deferWork: "1",
} satisfies Required<typeof EnvironmentOrchestrationThreadBoundedSnapshotQuery.Type>;
const CLIENT_HISTORY_OPT_INS = { compactIds: "1", deferWork: "1" } satisfies Required<
  Omit<
    typeof EnvironmentOrchestrationThreadHistoryQuery.Type,
    "cursor" | "throughEntryId" | "view" | "detach"
  >
>;
const CLIENT_SHELL_OPT_INS = {
  omitIdleSubagents: "1",
  omitOlderSettled: "1",
} satisfies Required<Omit<typeof EnvironmentOrchestrationShellSnapshotQuery.Type, "resumeFrom">>;
const CLIENT_THREAD_SUBSCRIPTION = {
  requestCompletionMarker: true,
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptCompactTurnItems: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
} satisfies Required<Omit<OrchestrationV2SubscribeThreadInput, "threadId" | "afterSequence">>;
type ShellResumeField = "afterSequence" | "httpSnapshotFallback" | "knownProjectIdentities";
const CLIENT_SHELL_SUBSCRIPTION = {
  requestCompletionMarker: true,
  omitIdleSubagents: true,
  omitOlderSettled: true,
} satisfies Required<Omit<OrchestrationV2SubscribeShellInput, ShellResumeField>>;

const query = (optIns: Readonly<Record<string, string>>) => new URLSearchParams(optIns).toString();
const CLIENT_BOUNDED_QUERY = query(CLIENT_BOUNDED_OPT_INS);
const CLIENT_HISTORY_QUERY = query(CLIENT_HISTORY_OPT_INS);
const CLIENT_SHELL_QUERY = query(CLIENT_SHELL_OPT_INS);
const clientShellResumeQuery = (resumeFrom: number) =>
  query({
    ...CLIENT_SHELL_OPT_INS,
    resumeFrom: String(resumeFrom),
  } satisfies Required<typeof EnvironmentOrchestrationShellSnapshotQuery.Type>);

const decodeBoundedSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot)),
);
const decodeHistoryPage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage)),
);
const decodeShellSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot)),
);
const decodeShellResumable = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ShellResumable)),
);
const decodePullRequestDiff = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(PullRequestDiffResult)),
);

const SCOREBOARD_ENVIRONMENT: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("wire-scoreboard-env"),
  label: "Scoreboard Host",
  platform: { os: "linux", arch: "x64", machine: "server" },
  serverVersion: "0.1.13",
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: true,
    connectionProbe: true,
    pullRequests: true,
    commandOutputStreaming: true,
    shellThreadFamilies: true,
    shellOlderSettled: true,
    providerWorkspaceSnapshotsOnDemand: true,
  },
};

const SCOREBOARD_KEYBINDING_COMMANDS = [
  "sidebar.toggle",
  "terminal.toggle",
  "terminal.new",
  "rightPanel.toggle",
  "diff.toggle",
  "preview.toggle",
  "commandPalette.toggle",
  "filePicker.toggle",
  "projectSearch.toggle",
  "chat.new",
  "chat.find",
  "modelPicker.toggle",
] as const;

const SCOREBOARD_KEYBINDINGS: ResolvedKeybindingsConfig = SCOREBOARD_KEYBINDING_COMMANDS.map(
  (command, index) => ({
    command,
    shortcut: {
      key: String.fromCharCode(97 + index),
      metaKey: true,
      ctrlKey: false,
      shiftKey: index % 2 === 1,
      altKey: false,
      modKey: true,
    },
  }),
);

function makeScoreboardProviders(checkedAt: string): ReadonlyArray<ServerProvider> {
  const specs = [
    { driver: "codex", displayName: "Codex" },
    { driver: "claudeAgent", displayName: "Claude Code" },
    { driver: "cursor", displayName: "Cursor" },
    { driver: "opencode", displayName: "OpenCode" },
  ] as const;
  return specs.map(({ driver, displayName }) => ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    displayName,
    enabled: true,
    installed: true,
    version: "1.4.0",
    status: "ready",
    auth: { status: "authenticated", label: `${displayName} Account` },
    checkedAt,
    models: Array.from({ length: 6 }, (_, index) => ({
      slug: `${driver}-model-${index + 1}`,
      name: `${displayName} Model ${index + 1}`,
      isCustom: false,
      isDefault: index === 0,
      capabilities: null,
    })),
    slashCommands: Array.from({ length: 10 }, (_, index) => ({
      name: `${driver}-cmd-${index + 1}`,
      description: `Run ${displayName} workflow command ${index + 1} for repository checks`,
    })),
    skills: Array.from({ length: 10 }, (_, index) => ({
      name: `${driver}-skill-${index + 1}`,
      displayName: `${displayName} Skill ${index + 1}`,
      description: `Reusable automation skill ${index + 1} for ${displayName} sessions in this workspace`,
      shortDescription: `Skill ${index + 1} summary`,
      path: `/home/dev/.t3/skills/${driver}/skill-${index + 1}/SKILL.md`,
      scope: "user",
      enabled: true,
    })),
  }));
}

const INITIAL_PROVIDERS = makeScoreboardProviders(FIXED_ISO);
const REFRESHED_PROVIDERS = makeScoreboardProviders(REFRESHED_ISO);

function makeScoreboardServerConfig(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
): ServerConfig {
  return {
    environment: SCOREBOARD_ENVIRONMENT,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: SCOREBOARD_WORKSPACE_ROOT,
    keybindingsConfigPath: "/home/dev/.t3/keybindings.json",
    keybindings: SCOREBOARD_KEYBINDINGS,
    issues: [],
    providers,
    availableEditors: ["vscode"],
    observability: {
      logsDirectoryPath: "/tmp/t3-scoreboard-logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings,
    shellResumeCompletionMarker: true,
    shellThreadFamilies: true,
    shellOlderSettled: true,
    threadResumeCompletionMarker: true,
    threadSnapshotPagination: true,
    serverTime: FIXED_ISO,
  };
}

function makeUnifiedDiffText(
  fileCount: number,
  hunksPerFile: number,
): {
  readonly diff: string;
  readonly files: ReadonlyArray<ReviewDiffFileStat>;
} {
  const parts: string[] = [];
  const files: ReviewDiffFileStat[] = [];
  for (let fileIndex = 0; fileIndex < fileCount; fileIndex++) {
    const filePath = `apps/server/src/feature/module-${String(fileIndex).padStart(2, "0")}.ts`;
    let additions = 0;
    let deletions = 0;
    parts.push(`diff --git a/${filePath} b/${filePath}`);
    parts.push(`--- a/${filePath}`);
    parts.push(`+++ b/${filePath}`);
    for (let hunk = 0; hunk < hunksPerFile; hunk++) {
      const start = hunk * 24 + 10;
      parts.push(
        `@@ -${start},6 +${start},8 @@ export function handleBatch${fileIndex}_${hunk}() {`,
      );
      parts.push(
        `  const previousLimit = resolveWireWindow(${fileIndex}, ${hunk}, state.pendingBytes);`,
      );
      parts.push(`-  const legacyBuffer = serializeFullPayload(state, previousLimit);`);
      parts.push(`-  return emitWholeSnapshot(legacyBuffer, ${fileIndex}, ${hunk});`);
      parts.push(`+  const deltaChunk = computeIncrementalDelta(state, previousLimit, ${hunk});`);
      parts.push(`+  const compressedFrame = encodeCompactEnvelope(deltaChunk, ${fileIndex});`);
      parts.push(
        `+  metrics.recordWireSavings(deltaChunk.byteLength, compressedFrame.byteLength);`,
      );
      parts.push(`+  return emitDeltaFrame(compressedFrame, ${fileIndex}, ${hunk});`);
      parts.push(`  }`);
      additions += 4;
      deletions += 2;
    }
    files.push({
      path: filePath,
      previousPath: null,
      changeType: "change",
      additions,
      deletions,
    });
  }
  return { diff: `${parts.join("\n")}\n`, files };
}

const REVIEW_DIFF_DATA = makeUnifiedDiffText(12, 8);
const REVIEW_DIFF_PREVIEW_FIXTURE: ReviewDiffPreviewResult = {
  cwd: SCOREBOARD_WORKSPACE_ROOT,
  generatedAt: FIXED_TIME,
  sources: [
    {
      id: "working-tree",
      kind: "working-tree",
      title: "Working tree changes",
      baseRef: "main",
      headRef: "feat/wire-scoreboard",
      diff: REVIEW_DIFF_DATA.diff,
      diffHash: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      truncated: false,
      files: REVIEW_DIFF_DATA.files,
    },
  ],
};

const PR_DIFF_DATA = makeUnifiedDiffText(10, 7);
const PULL_REQUEST_DIFF_FIXTURE: PullRequestDiffResult = {
  patch: PR_DIFF_DATA.diff,
  truncated: false,
  nextCursor: null,
};

const WORKSPACE_ENTRIES_FIXTURE: ProjectListEntriesResult = {
  entries: Array.from({ length: 80 }, (_, index): ProjectEntry => ({
    path:
      index % 8 === 0
        ? `apps/server/src/domain/group-${String(index / 8).padStart(2, "0")}`
        : `apps/server/src/domain/group-${String(Math.floor(index / 8)).padStart(2, "0")}/service-${String(index).padStart(2, "0")}.ts`,
    kind: index % 8 === 0 ? "directory" : "file",
  })),
  truncated: false,
};

function makeVcsLocalStatus(fileCount: number) {
  const files = Array.from({ length: fileCount }, (_, index) => ({
    path: `apps/server/src/feature/module-${String(index).padStart(2, "0")}.ts`,
    insertions: 12 + (index % 7),
    deletions: 4 + (index % 5),
  }));
  let insertions = 0;
  let deletions = 0;
  for (const file of files) {
    insertions += file.insertions;
    deletions += file.deletions;
  }
  return {
    isRepo: true,
    sourceControlProvider: {
      kind: SourceControlProviderKind.make("github"),
      name: "GitHub",
      baseUrl: "https://github.com",
    },
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feat/wire-scoreboard",
    hasWorkingTreeChanges: true,
    workingTree: {
      rootPath: SCOREBOARD_WORKSPACE_ROOT,
      files,
      insertions,
      deletions,
    },
    branchChanges: {
      baseRef: "main",
      insertions,
      deletions,
    },
  };
}

const VCS_STATUS_EVENTS: ReadonlyArray<VcsStatusStreamEvent> = [
  {
    _tag: "snapshot",
    local: makeVcsLocalStatus(30),
    remote: {
      hasUpstream: true,
      aheadCount: 3,
      behindCount: 0,
      aheadOfDefaultCount: 5,
      pr: {
        number: 1420,
        title: "feat(server): bidirectional wire transfer scoreboard",
        url: "https://github.com/pingdotgg/t3code/pull/1420",
        baseRef: "main",
        headRef: "feat/wire-scoreboard",
        state: "open",
        isDraft: false,
        updatedAt: FIXED_ISO,
      },
      refsRevision: 4,
    },
  },
  {
    _tag: "localUpdated",
    local: makeVcsLocalStatus(31),
  },
];

function reasoningChunk(index: number): string {
  return `Step ${String(index + 1).padStart(2, "0")}: inspect socket bytesRead and bytesWritten deltas across RPC frames and verify streaming coalescing keeps sequence order intact.\n`;
}

function assistantChunk(index: number): string {
  return `Paragraph ${String(index + 1).padStart(2, "0")}: Measured bidirectional HTTP and WebSocket transfer totals across remote compressed and desktop-local uncompressed transports, keeping upgrade framing separate from steady-state payloads.\n`;
}

function commandOutputBurst(index: number): string {
  return Array.from(
    { length: 14 },
    (_, line) =>
      `[build ${index + 1}.${String(line + 1).padStart(2, "0")}] PASS apps/server/src/module-${index}-${line}.test.ts (14ms) -- verified 4 assertions\n`,
  ).join("");
}

function terminalOutputChunk(index: number): string {
  return (
    `\u001b[32m✓\u001b[0m apps/server/integration/suite-${String(index + 1).padStart(2, "0")}.test.ts (8 tests) ${12 + index}ms\r\n` +
    `  \u001b[90mmeasured rx=${4096 + index * 128}B tx=${512 + index * 32}B frames=${index + 4}\u001b[0m\r\n`
  );
}

function makeTerminalSnapshotEvent(
  threadId: string,
  terminalId: string,
): TerminalAttachStreamEvent {
  const history = Array.from(
    { length: 36 },
    (_, line) =>
      `\u001b[36m~/t3code\u001b[0m line-${String(line + 1).padStart(2, "0")}: compiled packages/contracts and apps/server cleanly with zero warnings\r\n`,
  ).join("");
  return {
    type: "snapshot",
    snapshot: {
      threadId,
      terminalId,
      cwd: SCOREBOARD_WORKSPACE_ROOT,
      worktreePath: null,
      status: "running",
      pid: 4242,
      history,
      exitCode: null,
      exitSignal: null,
      label: "zsh",
      updatedAt: FIXED_ISO,
      sequence: 0,
      cols: 120,
      rows: 36,
    },
  };
}

class ScoreboardControls extends Context.Service<
  ScoreboardControls,
  {
    readonly lateEditorsGate: Deferred.Deferred<void>;
    readonly providerUpdates: Queue.Queue<ReadonlyArray<ServerProvider>>;
    readonly terminalBurstGate: Deferred.Deferred<void>;
    readonly terminalWrites: Queue.Queue<string>;
    readonly activityReports: Queue.Queue<ClientActivityReportInput>;
  }
>()("t3/integration/wireTransferScoreboard.integration.test/ScoreboardControls") {}

const layerControls = Layer.effect(
  ScoreboardControls,
  Effect.gen(function* () {
    return {
      lateEditorsGate: yield* Deferred.make<void>(),
      providerUpdates: yield* Queue.unbounded<ReadonlyArray<ServerProvider>>(),
      terminalBurstGate: yield* Deferred.make<void>(),
      terminalWrites: yield* Queue.unbounded<string>(),
      activityReports: yield* Queue.unbounded<ClientActivityReportInput>(),
    };
  }),
);

const layerPersistence = EventSink.layer.pipe(
  Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
  Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
  Layer.provideMerge(OrchestrationEventStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const layerManagement = Layer.unwrap(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    return Layer.mock(ThreadManagementService.ThreadManagementService)({
      ensureLegacyTranscript: () => Effect.void,
      getThreadSnapshot: (id) => projections.getThreadSnapshot(id).pipe(Effect.orDie),
      getThreadSnapshotWindow: (id, options) =>
        projections.getThreadSnapshotWindow(id, options).pipe(Effect.orDie),
      getThreadHistoryPage: (id, cursor, throughEntryId, conversationOnly, workMode) =>
        projections
          .getThreadHistoryPage(id, cursor, throughEntryId, conversationOnly, workMode)
          .pipe(Effect.orDie),
      getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
      getShellSnapshot: (options) => projections.getShellSnapshot(options).pipe(Effect.orDie),
      listActiveShellIndex: () => projections.listActiveShellIndex().pipe(Effect.orDie),
      listActiveSubagentThreadIds: () =>
        projections.listActiveSubagentThreadIds().pipe(Effect.orDie),
      readShellSnapshot: (options) =>
        projections.readShellSnapshot(options).pipe(Effect.map(Effect.orDie), Effect.orDie),
      streamStoredEventsFrom: (input) =>
        sink.stream({ ...input, bounded: true }).pipe(Stream.orDie),
    });
  }),
);

const layerEnrichment = Layer.unwrap(
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<never>();
    return Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: FLEET_PROJECT_IDENTITY,
          faviconPath: null,
          repositoryIdentityResolved: true,
        }),
      subscribeChanges: PubSub.subscribe(changes),
    });
  }),
);

const layerServices = Layer.mergeAll(
  layerManagement,
  CommandOutputHub.layer,
  ServerLifecycleEvents.layer,
  ServerSettingsModule.layerTest(),
  layerControls,
).pipe(
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(SCOREBOARD_ENVIRONMENT.environmentId),
    }),
  ),
  Layer.provideMerge(ProjectStore.layer),
  Layer.provideMerge(Layer.mock(ProjectService.ProjectService)({})),
  Layer.provideMerge(layerEnrichment),
  Layer.provideMerge(layerPersistence),
);

class ScoreboardApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.orchestration)
  .add(EnvironmentHttpApi.groups.pullRequests) {}

const layerAuth = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
  effect.pipe(
    Effect.provideService(EnvironmentAuthenticatedPrincipal, {
      sessionId: AuthSessionId.make("scoreboard-session"),
      subject: "wire-scoreboard",
      method: "browser-session-cookie",
      scopes: new Set([AuthOrchestrationReadScope]),
    }),
  ),
);

const layerPullRequestHttp = HttpApiBuilder.group(ScoreboardApi, "pullRequests", (handlers) =>
  Effect.succeed(handlers.handle("diff", () => Effect.succeed(PULL_REQUEST_DIFF_FIXTURE))),
);

const scoreboardRpcGroup = RpcGroup.make(
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
    payload: OrchestrationV2RpcSchemas.subscribeThread.input,
    success: OrchestrationV2RpcSchemas.subscribeThread.output,
    error: OrchestrationV2GetThreadProjectionError,
    stream: true,
  }),
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
    payload: OrchestrationV2RpcSchemas.subscribeShell.input,
    success: OrchestrationV2RpcSchemas.subscribeShell.output,
    error: OrchestrationV2GetShellSnapshotError,
    stream: true,
  }),
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
    payload: OrchestrationV2RpcSchemas.dispatchCommand.input,
    success: OrchestrationV2RpcSchemas.dispatchCommand.output,
    error: OrchestrationV2DispatchCommandError,
  }),
  Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput, {
    payload: OrchestrationV2RpcSchemas.subscribeCommandOutput.input,
    success: OrchestrationV2RpcSchemas.subscribeCommandOutput.output,
    error: OrchestrationV2CommandOutputError,
    stream: true,
  }),
  WsSubscribeServerConfigRpc,
  Rpc.make(WS_METHODS.subscribeServerLifecycle, {
    payload: Schema.Struct({}),
    success: ServerLifecycleStreamEvent,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  Rpc.make(WS_METHODS.subscribeVcsStatus, {
    payload: VcsStatusSubscriptionInput,
    success: VcsStatusStreamEvent,
    error: GitManagerServiceError,
    stream: true,
  }),
  Rpc.make(WS_METHODS.reviewGetDiffPreview, {
    payload: ReviewDiffPreviewInput,
    success: ReviewDiffPreviewResult,
    error: ReviewDiffPreviewError,
  }),
  Rpc.make(WS_METHODS.projectsListEntries, {
    payload: ProjectListEntriesInput,
    success: ProjectListEntriesResult,
    error: ProjectListEntriesError,
  }),
  Rpc.make(WS_METHODS.terminalAttach, {
    payload: TerminalAttachInput,
    success: TerminalAttachStreamEvent,
    error: TerminalError,
    stream: true,
  }),
  Rpc.make(WS_METHODS.terminalWrite, {
    payload: TerminalWriteInput,
    error: TerminalError,
  }),
  Rpc.make(WS_METHODS.serverProbe, {
    payload: Schema.Struct({}),
    success: Schema.Struct({
      serverTime: Schema.optionalKey(IsoDateTime),
    }),
    error: EnvironmentAuthorizationError,
  }),
  Rpc.make(WS_METHODS.serverUpdateSettings, {
    payload: Schema.Struct({
      patch: ClientServerSettingsPatch,
      providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
    }),
    success: ServerSettings,
    error: ServerSettingsError,
  }),
  Rpc.make(WS_METHODS.serverReportClientActivity, {
    payload: ClientActivityReportInput,
    error: EnvironmentAuthorizationError,
  }),
);

const layerHandlers = scoreboardRpcGroup.toLayer({
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
    Stream.unwrap(subscribeOrchestrationV2Thread(input)),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
    Stream.unwrap(subscribeOrchestrationV2Shell(input)),
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      if (command.type === "message.dispatch") {
        const providerInstanceId = ProviderInstanceId.make(PROVIDER);
        const modelSelection = command.modelSelection ?? {
          instanceId: providerInstanceId,
          model: "claude-sonnet-4-6",
        };
        const common = {
          threadId: command.threadId,
          runId: STREAM_RUN_ID,
          nodeId: STREAM_NODE_ID,
          driver: PROVIDER,
          providerInstanceId,
          occurredAt: FIXED_TIME,
        };
        const stored = yield* sink
          .write({
            events: [
              {
                ...common,
                id: EventId.make(`run-created:${command.commandId}`),
                type: "run.created",
                payload: {
                  id: STREAM_RUN_ID,
                  threadId: command.threadId,
                  ordinal: 1,
                  providerInstanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: command.messageId,
                  rootNodeId: STREAM_NODE_ID,
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: FIXED_TIME,
                  startedAt: FIXED_TIME,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                ...common,
                id: EventId.make(`user-message:${command.commandId}`),
                type: "message.updated",
                payload: {
                  id: command.messageId,
                  threadId: command.threadId,
                  runId: STREAM_RUN_ID,
                  nodeId: STREAM_NODE_ID,
                  role: "user",
                  text: command.text,
                  attachments: command.attachments,
                  streaming: false,
                  createdAt: FIXED_TIME,
                  updatedAt: FIXED_TIME,
                  createdBy: command.createdBy,
                  creationSource: command.creationSource,
                },
              },
              {
                ...common,
                id: EventId.make(`user-item:${command.commandId}`),
                type: "turn-item.updated",
                payload: {
                  id: TurnItemId.make(`user-item:${command.commandId}`),
                  threadId: command.threadId,
                  runId: STREAM_RUN_ID,
                  nodeId: STREAM_NODE_ID,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed",
                  title: null,
                  startedAt: FIXED_TIME,
                  completedAt: FIXED_TIME,
                  updatedAt: FIXED_TIME,
                  type: "user_message",
                  createdBy: command.createdBy,
                  creationSource: command.creationSource,
                  messageId: command.messageId,
                  inputIntent: "turn_start",
                  text: command.text,
                  attachments: command.attachments,
                },
              },
            ],
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2DispatchCommandError({
                  commandId: command.commandId,
                  commandType: command.type,
                  message: "Failed to write message dispatch events.",
                  cause,
                }),
            ),
          );
        return { sequence: stored.at(-1)?.sequence ?? 0 };
      }
      if (command.type === "thread.visit") {
        const stored = yield* sink
          .write({
            events: [
              {
                id: EventId.make(`visit:${command.commandId}`),
                threadId: command.threadId,
                occurredAt: FIXED_TIME,
                type: "thread.visit-recorded",
                payload: {
                  lastVisitedAt: DateTime.makeUnsafe(command.visitedAt),
                },
              },
            ],
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2DispatchCommandError({
                  commandId: command.commandId,
                  commandType: command.type,
                  message: "Failed to record thread visit.",
                  cause,
                }),
            ),
          );
        return { sequence: stored.at(-1)?.sequence ?? 0 };
      }
      return { sequence: 0 };
    }),
  [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const commandOutputHub = yield* CommandOutputHub.CommandOutputHub;
        return commandOutputHub.subscribe(input);
      }),
    ),
  [WS_METHODS.subscribeServerConfig]: (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const controls = yield* ScoreboardControls;
        const settings = ServerSettingsModule.redactServerSettingsForClient(
          yield* serverSettings.getSettings,
          { secretReferences: true, httpUsageLimitSources: true },
        );
        const initialConfig = makeScoreboardServerConfig(settings, INITIAL_PROVIDERS);
        const liveUpdates = Stream.fromQueue(controls.providerUpdates).pipe(
          Stream.map((providers): ServerConfigStreamEvent => ({
            version: 1,
            type: "providerStatuses",
            payload: { providers },
          })),
        );
        const updates = withLateConfigDiscovery(
          initialConfig,
          liveUpdates,
          {
            resolveAvailableEditors: () =>
              Deferred.await(controls.lateEditorsGate).pipe(
                Effect.as(["vscode", "cursor", "file-manager"] as const),
              ),
            resolveFileManagerRevealKind: () => Effect.succeed("file-explorer" as const),
          },
          { resolveTargets: () => Effect.succeed([]) },
          { resolve: () => Effect.succeed([]) },
        );
        const shapedUpdates =
          input.providerStatusDeltas === true
            ? updates.pipe(
                Stream.mapAccum(
                  () => initialConfig.providers,
                  (
                    previous,
                    event,
                  ): readonly [
                    ReadonlyArray<ServerProvider>,
                    ReadonlyArray<ServerConfigStreamEvent>,
                  ] => {
                    if (event.type === "snapshot") return [event.config.providers, [event]];
                    if (event.type !== "providerStatuses") return [previous, [event]];
                    const { providers } = event.payload;
                    return [
                      providers,
                      [
                        {
                          version: 1,
                          type: "providerStatusDeltas",
                          payload: { providers: serverProviderDeltas(previous, providers) },
                        },
                      ],
                    ];
                  },
                ),
              )
            : updates;
        const initialEvent: ServerConfigStreamEvent = {
          version: 1,
          type: "snapshot",
          config: initialConfig,
        };
        return Stream.concat(Stream.make(initialEvent), shapedUpdates);
      }),
    ),
  [WS_METHODS.subscribeServerLifecycle]: () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
        const snapshot = yield* lifecycleEvents.snapshot;
        const ordered = Array.from(snapshot.events).toSorted(
          (left, right) => left.sequence - right.sequence,
        );
        return Stream.fromIterable(ordered);
      }),
    ),
  [WS_METHODS.subscribeVcsStatus]: () => Stream.fromIterable(VCS_STATUS_EVENTS),
  [WS_METHODS.reviewGetDiffPreview]: () => Effect.succeed(REVIEW_DIFF_PREVIEW_FIXTURE),
  [WS_METHODS.projectsListEntries]: () => Effect.succeed(WORKSPACE_ENTRIES_FIXTURE),
  [WS_METHODS.terminalAttach]: (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const controls = yield* ScoreboardControls;
        const listenerReady =
          yield* Deferred.make<(event: TerminalAttachStreamEvent) => Effect.Effect<void>>();
        yield* Effect.gen(function* () {
          const emit = yield* Deferred.await(listenerReady);
          yield* emit(makeTerminalSnapshotEvent(input.threadId, input.terminalId));
          yield* Deferred.await(controls.terminalBurstGate);
          for (let index = 0; index < TERMINAL_OUTPUT_CHUNKS; index++) {
            yield* emit({
              type: "output",
              threadId: input.threadId,
              terminalId: input.terminalId,
              sequence: index + 1,
              data: terminalOutputChunk(index),
            });
          }
          yield* emit({
            type: "exited",
            threadId: input.threadId,
            terminalId: input.terminalId,
            sequence: TERMINAL_OUTPUT_CHUNKS + 1,
            exitCode: 0,
            exitSignal: null,
          });
        }).pipe(Effect.forkScoped);
        return terminalOutputStream<TerminalAttachStreamEvent, never>((listener, registerCleanup) =>
          Effect.sync(() => {
            registerCleanup(() => {});
          }).pipe(
            Effect.andThen(Deferred.succeed(listenerReady, listener)),
            Effect.as(() => {}),
          ),
        );
      }),
    ),
  [WS_METHODS.terminalWrite]: (input) =>
    Effect.gen(function* () {
      const controls = yield* ScoreboardControls;
      yield* Queue.offer(controls.terminalWrites, input.data);
    }),
  [WS_METHODS.serverProbe]: () => Effect.succeed({ serverTime: FIXED_ISO }),
  [WS_METHODS.serverUpdateSettings]: ({ patch, providerInstanceMutation }) =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const settings =
        providerInstanceMutation === undefined
          ? yield* serverSettings.updateSettings(patch)
          : yield* serverSettings.updateProviderInstance(providerInstanceMutation, patch);
      return ServerSettingsModule.redactServerSettingsForClient(settings, {
        secretReferences: true,
        httpUsageLimitSources: true,
      });
    }),
  [WS_METHODS.serverReportClientActivity]: (input) =>
    Effect.gen(function* () {
      const controls = yield* ScoreboardControls;
      yield* Queue.offer(controls.activityReports, input);
    }),
});

const layerWsRpc = Layer.merge(layerHandlers, RpcSerialization.layerJson);

const layerWsRoute = HttpRouter.add(
  "GET",
  "/ws",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const splitFrames = new URL(request.url, "http://127.0.0.1").searchParams.has(
      SOCKET_FRAME_PARTS_QUERY_PARAM,
    );
    const rpcHttpEffect = yield* Effect.gen(function* () {
      const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
      yield* RpcServer.make(scoreboardRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
        Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol)),
        Effect.forkScoped,
      );
      return httpEffect;
    }).pipe(Effect.provide(layerWsRpc));
    return yield* rpcHttpEffect.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        Object.create(request, {
          upgrade: {
            value: Effect.map(request.upgrade, (socket) =>
              withSocketHeartbeat(splitFrames ? splitLargeSocketFrames(socket) : socket),
            ),
          },
        }),
      ),
    );
  }),
);

const layerRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(ScoreboardApi).pipe(
    Layer.provide(OrchestrationHttp.layer),
    Layer.provide(layerPullRequestHttp),
    Layer.provide(layerAuth),
  ),
  layerWsRoute,
).pipe(Layer.provide(ServerHttp.layerHttpCompression), Layer.provide(NodeHttpPlatform.layer));

type OrchestrationStreamItem = OrchestrationV2ThreadStreamItem | OrchestrationV2ShellStreamItem;

const collectUntil = Effect.fn("scoreboard.collectUntil")(function* <T>(
  queue: Queue.Queue<T>,
  done: (item: T) => boolean,
) {
  const items: T[] = [];
  while (true) {
    const item = yield* Queue.take(queue);
    items.push(item);
    if (done(item)) return items;
  }
});

const subscribeThreadQueue = Effect.fn("scoreboard.subscribeThreadQueue")(function* (
  client: MeasuredWsClient,
  input: Pick<OrchestrationV2SubscribeThreadInput, "threadId" | "afterSequence">,
) {
  const queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
  yield* client.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
    ...CLIENT_THREAD_SUBSCRIPTION,
    ...input,
  }).pipe(
    Stream.runForEach((item) => Queue.offer(queue, item)),
    Scope.provide(client.scope),
    Effect.forkIn(client.scope),
  );
  return queue;
});

const subscribeShellQueue = Effect.fn("scoreboard.subscribeShellQueue")(function* (
  client: MeasuredWsClient,
  input: Pick<OrchestrationV2SubscribeShellInput, ShellResumeField>,
) {
  const queue = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
  yield* client.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
    ...CLIENT_SHELL_SUBSCRIPTION,
    ...input,
  }).pipe(
    Stream.runForEach((item) => Queue.offer(queue, item)),
    Scope.provide(client.scope),
    Effect.forkIn(client.scope),
  );
  return queue;
});

const runModeScoreboard = Effect.fn("scoreboard.runMode")(function* (mode: WireTransportMode) {
  const perMessageDeflate = mode === "remote";
  const httpCompression = mode === "remote";
  const acceptEncoding = httpCompression ? "gzip" : "identity";

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const commandOutputHub = yield* CommandOutputHub.CommandOutputHub;
      const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      const controls = yield* ScoreboardControls;

      yield* lifecycleEvents.publish({
        version: 1,
        type: "welcome",
        payload: {
          environment: SCOREBOARD_ENVIRONMENT,
          cwd: SCOREBOARD_WORKSPACE_ROOT,
          projectName: "transfer-budget",
          bootstrapStatus: "complete",
        },
      });
      yield* lifecycleEvents.publish({
        version: 1,
        type: "ready",
        payload: {
          at: FIXED_ISO,
          environment: SCOREBOARD_ENVIRONMENT,
        },
      });

      yield* projectStore.apply(fleetProjectCreated);
      yield* sink.write({ events: [threadCreated(PROVIDER)] });
      const initialTurn = yield* sink.write({ events: turnEvents(PROVIDER, 0, false) });
      const staleShellSequence = initialTurn.at(-1)?.sequence;
      if (staleShellSequence === undefined) {
        return yield* Effect.die("Expected initial turn sequence");
      }

      const [finishLongTurn, ...longTurnHistoryReversed] =
        longTurnThreadBatches(PROVIDER).toReversed();
      if (finishLongTurn === undefined) {
        return yield* Effect.die("Expected long-turn fixture batches");
      }
      for (const events of longTurnHistoryReversed.toReversed()) {
        yield* sink.write({ events });
      }
      yield* sink.write({ events: shellFleetEvents(PROVIDER) });
      yield* sink.write({
        events: [
          threadCreated(PROVIDER, STREAM_THREAD_ID, {
            title: "Wire scoreboard streaming thread",
          }),
        ],
      });

      const context = yield* Effect.context<Layer.Success<typeof layerServices>>();
      const server = yield* Layer.build(
        HttpRouter.serve(layerRoutes, { disableListenLog: true }).pipe(
          Layer.provide(Layer.succeedContext(context)),
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
              websocket: { perMessageDeflate },
            }),
          ),
        ),
      );
      const address = Context.get(server, HttpServer.HttpServer).address;
      if (!("port" in address)) return yield* Effect.die("Expected TCP server");
      const base = `http://127.0.0.1:${address.port}`;
      const wsUrl = `${base.replace("http:", "ws:")}/ws`;

      const httpGet = (path: string, options?: { readonly expectGzip?: boolean }) =>
        measureHttpGet({
          url: `${base}${path}`,
          acceptEncoding,
          headers: { [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION) },
        }).pipe(
          Effect.tap((http) =>
            Effect.sync(() => {
              assert.equal(http.status, 200, Buffer.from(http.decodedBody).toString());
              if (!httpCompression) {
                assert.isNull(http.contentEncoding);
              } else if (options?.expectGzip === true) {
                assert.equal(http.contentEncoding, "gzip");
              }
            }),
          ),
        );
      const bodyText = (http: HttpTransferMeasurement) => Buffer.from(http.decodedBody).toString();
      const openWs = () =>
        openMeasuredWsClient({
          url: wsUrl,
          cookie: "",
          perMessageDeflate,
          frameParts: true,
        }).pipe(
          Effect.tap((socket) =>
            Effect.sync(() => {
              if (perMessageDeflate) {
                assert.include(socket.recorder.negotiatedExtensions(), "permessage-deflate");
              } else {
                assert.equal(socket.recorder.negotiatedExtensions(), "");
              }
            }),
          ),
        );

      const scenarios: WireScenarioMeasurement[] = [];

      const httpShell = yield* httpGet(`/api/orchestration/shell?${CLIENT_SHELL_QUERY}`, {
        expectGzip: true,
      });
      const decodedShell = yield* decodeShellSnapshot(bodyText(httpShell));
      assert.isDefined(decodedShell.projectIdentities);
      scenarios.push(
        httpScenarioMeasurement({
          bucket: "cold-connect-bootstrap",
          id: "b1-http-shell-snapshot",
          label: "HTTP shell snapshot",
          method: "GET",
          measurement: httpShell,
        }),
      );

      const wsBootstrap = yield* openWs();
      const bootstrapUpgrade = wsBootstrap.recorder.totals();
      assert.isAbove(bootstrapUpgrade.upgradeRxBytes, 0);
      assert.isAbove(bootstrapUpgrade.upgradeTxBytes, 0);
      assert.equal(bootstrapUpgrade.rxWireBytes, 0);
      assert.equal(bootstrapUpgrade.txWireBytes, 0);

      const configQueue = yield* Queue.unbounded<ServerConfigStreamEvent>();
      yield* wsBootstrap.client[WS_METHODS.subscribeServerConfig]({
        environmentThemes: true,
        usageLimitSources: true,
        hostPressure: true,
        usageLimitsCommand: true,
        workspaceSnapshotsOnDemand: true,
      }).pipe(
        Stream.runForEach((event) => Queue.offer(configQueue, event)),
        Scope.provide(wsBootstrap.scope),
        Effect.forkIn(wsBootstrap.scope),
      );
      const firstConfigEvent = yield* Queue.take(configQueue);
      assert.equal(firstConfigEvent.type, "snapshot");
      yield* Deferred.succeed(controls.lateEditorsGate, undefined);
      const lateDiscoveryEvent = yield* Queue.take(configQueue);
      assert.isDefined(lateDiscoveryEvent);
      yield* Queue.offer(controls.providerUpdates, REFRESHED_PROVIDERS);
      const providerRefreshEvent = yield* Queue.take(configQueue);
      assert.include(["providerStatuses", "providerStatusDeltas"], providerRefreshEvent.type);
      yield* wsBootstrap.recorder.awaitFlushed;
      const afterConfig = wsBootstrap.recorder.totals();
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "cold-connect-bootstrap",
          id: "b1-ws-server-config",
          label: "WS subscribeServerConfig + late discovery + refresh tick",
          totals: afterConfig,
        }),
      );

      const beforeShellSub = wsBootstrap.recorder.totals();
      const bootstrapShellQueue = yield* subscribeShellQueue(wsBootstrap, {
        afterSequence: decodedShell.snapshotSequence,
        ...(decodedShell.projectIdentities !== undefined
          ? { knownProjectIdentities: decodedShell.projectIdentities }
          : {}),
      });
      yield* collectUntil(bootstrapShellQueue, (item) => item.kind === "synchronized");
      yield* wsBootstrap.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "cold-connect-bootstrap",
          id: "b1-ws-subscribe-shell",
          label: "WS subscribeShell from snapshot cursor",
          totals: diffWebSocketTransferTotals(wsBootstrap.recorder.totals(), beforeShellSub),
        }),
      );

      const beforeLifecycle = wsBootstrap.recorder.totals();
      const lifecycleItems = yield* wsBootstrap.client[WS_METHODS.subscribeServerLifecycle](
        {},
      ).pipe(Stream.take(2), Stream.runCollect, Scope.provide(wsBootstrap.scope), Effect.orDie);
      assert.deepEqual(
        lifecycleItems.map((item) => item.type),
        ["welcome", "ready"],
      );
      yield* wsBootstrap.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "cold-connect-bootstrap",
          id: "b1-ws-server-lifecycle",
          label: "WS subscribeServerLifecycle (welcome + ready)",
          totals: diffWebSocketTransferTotals(wsBootstrap.recorder.totals(), beforeLifecycle),
        }),
      );
      yield* wsBootstrap.close;

      const longTurnPath = `/api/orchestration/threads/${LONG_TURN_THREAD_ID}`;
      const runningColdOpen = yield* httpGet(`${longTurnPath}/bounded?${CLIENT_BOUNDED_QUERY}`, {
        expectGzip: true,
      });
      const runningSnapshot = yield* decodeBoundedSnapshot(bodyText(runningColdOpen));
      if (runningSnapshot.historyCursor === null) {
        return yield* Effect.die("Expected history cursor on running long turn");
      }
      const httpHistoryPage = yield* httpGet(
        `${longTurnPath}/history?cursor=${encodeURIComponent(runningSnapshot.historyCursor)}&${CLIENT_HISTORY_QUERY}`,
        { expectGzip: true },
      );
      const historyPage = yield* decodeHistoryPage(bodyText(httpHistoryPage));
      assert.isTrue(historyPage.hasMoreHistory);

      yield* sink.write({ events: finishLongTurn });
      const httpColdOpen = yield* httpGet(`${longTurnPath}/bounded?${CLIENT_BOUNDED_QUERY}`, {
        expectGzip: true,
      });
      const boundedSnapshot = yield* decodeBoundedSnapshot(bodyText(httpColdOpen));
      const workAnchor = boundedSnapshot.projection.visibleTurnItems.find(
        (row) => row.item.deferredWork !== undefined,
      );
      if (workAnchor?.item.deferredWork === undefined) {
        return yield* Effect.die("Expected deferred work anchor on finished long turn");
      }
      const httpWorkPage = yield* httpGet(
        `${longTurnPath}/history?cursor=${encodeURIComponent(workAnchor.item.deferredWork.cursor)}&view=work&throughEntryId=${encodeURIComponent(workAnchor.sourceItemId)}&compactIds=1`,
        { expectGzip: true },
      );
      const workPage = yield* decodeHistoryPage(bodyText(httpWorkPage));
      assert.isAbove(workPage.items.length, 0);

      scenarios.push(
        httpScenarioMeasurement({
          bucket: "thread-open-paging",
          id: "b2-http-thread-cold-open",
          label: "HTTP bounded thread cold open",
          method: "GET",
          measurement: httpColdOpen,
        }),
        httpScenarioMeasurement({
          bucket: "thread-open-paging",
          id: "b2-http-thread-history-page",
          label: "HTTP thread history page",
          method: "GET",
          measurement: httpHistoryPage,
        }),
        httpScenarioMeasurement({
          bucket: "thread-open-paging",
          id: "b2-http-thread-work-page",
          label: "HTTP deferred work page",
          method: "GET",
          measurement: httpWorkPage,
        }),
      );

      const preTurnShell = yield* httpGet(`/api/orchestration/shell?${CLIENT_SHELL_QUERY}`);
      const decodedPreTurnShell = yield* decodeShellSnapshot(bodyText(preTurnShell));
      const preTurnSequence = decodedPreTurnShell.snapshotSequence;
      const wsTurn = yield* openWs();
      const turnThreadQueue = yield* subscribeThreadQueue(wsTurn, {
        threadId: STREAM_THREAD_ID,
        afterSequence: preTurnSequence,
      });
      const turnShellQueue = yield* subscribeShellQueue(wsTurn, {
        afterSequence: preTurnSequence,
        ...(decodedPreTurnShell.projectIdentities !== undefined
          ? { knownProjectIdentities: decodedPreTurnShell.projectIdentities }
          : {}),
      });
      yield* collectUntil(turnThreadQueue, (item) => item.kind === "synchronized");
      yield* collectUntil(turnShellQueue, (item) => item.kind === "synchronized");
      yield* wsTurn.recorder.awaitFlushed;

      const beforeDispatch = wsTurn.recorder.totals();
      const dispatchResult = yield* wsTurn.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "message.dispatch",
        commandId: CommandId.make("scoreboard-dispatch-1"),
        threadId: STREAM_THREAD_ID,
        messageId: STREAM_USER_MESSAGE_ID,
        text: "Audit WebSocket and HTTP wire bytes across bootstrap, streaming turns, diff previews, terminal output, and reconnects, and summarize the largest savings opportunities.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      }).pipe(Effect.orDie);
      yield* collectUntil(
        turnThreadQueue,
        (item) => "sequence" in item && item.sequence >= dispatchResult.sequence,
      );
      yield* wsTurn.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "active-streaming-turn",
          id: "b3-ws-dispatch-command",
          label: "WS message.dispatch TX + run start",
          totals: diffWebSocketTransferTotals(wsTurn.recorder.totals(), beforeDispatch),
        }),
      );

      const providerInstanceId = ProviderInstanceId.make(PROVIDER);
      const streamCommon = {
        threadId: STREAM_THREAD_ID,
        runId: STREAM_RUN_ID,
        nodeId: STREAM_NODE_ID,
        driver: PROVIDER,
        providerInstanceId,
        occurredAt: FIXED_TIME,
      };
      const baseStreamItem = (
        id: TurnItemId,
        ordinal: number,
        status: "running" | "completed",
        title: string | null,
      ) => ({
        id,
        threadId: STREAM_THREAD_ID,
        runId: STREAM_RUN_ID,
        nodeId: STREAM_NODE_ID,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status,
        title,
        startedAt: FIXED_TIME,
        completedAt: status === "completed" ? FIXED_TIME : null,
        updatedAt: FIXED_TIME,
      });

      const beforeStreaming = wsTurn.recorder.totals();
      let reasoningText = "";
      for (let index = 0; index < STREAM_REASONING_CHUNKS; index++) {
        reasoningText += reasoningChunk(index);
        const stored = yield* sink.write({
          events: [
            {
              ...streamCommon,
              id: EventId.make(`reasoning-chunk-${index}`),
              type: "turn-item.updated",
              payload: {
                ...baseStreamItem(STREAM_REASONING_ITEM_ID, 2, "running", "Reasoning"),
                type: "reasoning",
                text: reasoningText,
                streaming: true,
              },
            },
          ],
        });
        const targetSeq = stored.at(-1)?.sequence ?? 0;
        yield* collectUntil(
          turnThreadQueue,
          (item) => "sequence" in item && item.sequence >= targetSeq,
        );
      }
      const reasoningDone = yield* sink.write({
        events: [
          {
            ...streamCommon,
            id: EventId.make("reasoning-complete"),
            type: "turn-item.updated",
            payload: {
              ...baseStreamItem(STREAM_REASONING_ITEM_ID, 2, "completed", "Reasoning"),
              type: "reasoning",
              text: reasoningText,
              streaming: false,
            },
          },
        ],
      });
      yield* collectUntil(
        turnThreadQueue,
        (item) => "sequence" in item && item.sequence >= (reasoningDone.at(-1)?.sequence ?? 0),
      );
      yield* wsTurn.recorder.awaitFlushed;
      const reasoningTotals = diffWebSocketTransferTotals(
        wsTurn.recorder.totals(),
        beforeStreaming,
      );

      const beforeTools = wsTurn.recorder.totals();
      const toolsStarted = yield* sink.write({
        events: [
          {
            ...streamCommon,
            id: EventId.make("stream-cmd-start"),
            type: "turn-item.updated",
            payload: {
              ...baseStreamItem(STREAM_CMD_ITEM_ID, 3, "running", "Run wire checks"),
              type: "command_execution",
              input: "vp test run apps/server/integration/transferBudgetV2.integration.test.ts",
            },
          },
          {
            ...streamCommon,
            id: EventId.make("stream-mcp-start"),
            type: "turn-item.updated",
            payload: {
              ...baseStreamItem(STREAM_MCP_ITEM_ID, 4, "running", "Inspect wire profiles"),
              type: "dynamic_tool",
              toolName: "mcp__t3__inspect_wire",
              input: { scope: "session", buckets: 6 },
            },
          },
        ],
      });
      yield* collectUntil(
        turnThreadQueue,
        (item) => "sequence" in item && item.sequence >= (toolsStarted.at(-1)?.sequence ?? 0),
      );

      const cmdQueue = yield* Queue.unbounded<OrchestrationV2CommandOutputFrame>();
      yield* wsTurn.client[ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]({
        threadId: STREAM_THREAD_ID,
        itemId: STREAM_CMD_ITEM_ID,
      }).pipe(
        Stream.runForEach((frame) => Queue.offer(cmdQueue, frame)),
        Scope.provide(wsTurn.scope),
        Effect.forkIn(wsTurn.scope),
      );
      const initialCmdFrame = yield* Queue.take(cmdQueue);
      assert.isTrue(initialCmdFrame.running);

      let fullCmdOutput = "";
      for (let burst = 0; burst < COMMAND_OUTPUT_BURSTS; burst++) {
        const chunk = commandOutputBurst(burst);
        fullCmdOutput += chunk;
        yield* commandOutputHub.append({
          threadId: STREAM_THREAD_ID,
          itemId: STREAM_CMD_ITEM_ID,
          chunk,
        });
        const frame = yield* Queue.take(cmdQueue);
        assert.equal(frame.kind, "append");
        assert.isTrue(frame.running);
      }

      yield* commandOutputHub.finish({
        threadId: STREAM_THREAD_ID,
        itemId: STREAM_CMD_ITEM_ID,
      });
      const toolsFinished = yield* sink.write({
        events: [
          {
            ...streamCommon,
            id: EventId.make("stream-cmd-finish"),
            type: "turn-item.updated",
            payload: {
              ...baseStreamItem(STREAM_CMD_ITEM_ID, 3, "completed", "Run wire checks"),
              type: "command_execution",
              input: "vp test run apps/server/integration/transferBudgetV2.integration.test.ts",
              output: fullCmdOutput,
              exitCode: 0,
            },
          },
          {
            ...streamCommon,
            id: EventId.make("stream-mcp-finish"),
            type: "turn-item.updated",
            payload: {
              ...baseStreamItem(STREAM_MCP_ITEM_ID, 4, "completed", "Inspect wire profiles"),
              type: "dynamic_tool",
              toolName: "mcp__t3__inspect_wire",
              input: { scope: "session", buckets: 6 },
              output: {
                summary: "ok",
                samples: Array.from({ length: 40 }, (_, i) => `sample-${i}`),
              },
            },
          },
        ],
      });
      yield* collectUntil(cmdQueue, (frame) => !frame.running);
      yield* collectUntil(
        turnThreadQueue,
        (item) => "sequence" in item && item.sequence >= (toolsFinished.at(-1)?.sequence ?? 0),
      );
      yield* wsTurn.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "active-streaming-turn",
          id: "b3-ws-tools-command-output",
          label: "WS tool calls + CommandOutputHub burst",
          totals: diffWebSocketTransferTotals(wsTurn.recorder.totals(), beforeTools),
        }),
      );

      const beforeAssistant = wsTurn.recorder.totals();
      let assistantText = "";
      for (let index = 0; index < STREAM_ASSISTANT_CHUNKS; index++) {
        assistantText += assistantChunk(index);
        const stored = yield* sink.write({
          events: [
            {
              ...streamCommon,
              id: EventId.make(`assistant-msg-chunk-${index}`),
              type: "message.updated",
              payload: {
                id: STREAM_ASSISTANT_MESSAGE_ID,
                threadId: STREAM_THREAD_ID,
                runId: STREAM_RUN_ID,
                nodeId: STREAM_NODE_ID,
                role: "assistant",
                text: assistantText,
                attachments: [],
                streaming: true,
                createdAt: FIXED_TIME,
                updatedAt: FIXED_TIME,
                createdBy: "agent",
                creationSource: "provider",
              },
            },
            {
              ...streamCommon,
              id: EventId.make(`assistant-item-chunk-${index}`),
              type: "turn-item.updated",
              payload: {
                ...baseStreamItem(STREAM_ASSISTANT_ITEM_ID, 5, "running", null),
                type: "assistant_message",
                messageId: STREAM_ASSISTANT_MESSAGE_ID,
                text: assistantText,
                streaming: true,
              },
            },
          ],
        });
        const targetSeq = stored.at(-1)?.sequence ?? 0;
        yield* collectUntil(
          turnThreadQueue,
          (item) => "sequence" in item && item.sequence >= targetSeq,
        );
      }

      const finalTurnEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          ...streamCommon,
          id: EventId.make("assistant-msg-final"),
          type: "message.updated",
          payload: {
            id: STREAM_ASSISTANT_MESSAGE_ID,
            threadId: STREAM_THREAD_ID,
            runId: STREAM_RUN_ID,
            nodeId: STREAM_NODE_ID,
            role: "assistant",
            text: assistantText,
            attachments: [],
            streaming: false,
            createdAt: FIXED_TIME,
            updatedAt: FIXED_TIME,
            createdBy: "agent",
            creationSource: "provider",
          },
        },
        {
          ...streamCommon,
          id: EventId.make("assistant-item-final"),
          type: "turn-item.updated",
          payload: {
            ...baseStreamItem(STREAM_ASSISTANT_ITEM_ID, 5, "completed", null),
            type: "assistant_message",
            messageId: STREAM_ASSISTANT_MESSAGE_ID,
            text: assistantText,
            streaming: false,
          },
        },
        {
          ...streamCommon,
          id: EventId.make("stream-run-complete"),
          type: "run.updated",
          payload: {
            id: STREAM_RUN_ID,
            threadId: STREAM_THREAD_ID,
            ordinal: 1,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-6" },
            providerThreadId: null,
            userMessageId: STREAM_USER_MESSAGE_ID,
            rootNodeId: STREAM_NODE_ID,
            activeAttemptId: null,
            status: "completed",
            requestedAt: FIXED_TIME,
            startedAt: FIXED_TIME,
            completedAt: FIXED_TIME,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ];
      const settledTurn = yield* sink.write({ events: finalTurnEvents });
      const finalTurnSeq = settledTurn.at(-1)?.sequence ?? 0;
      yield* collectUntil(
        turnThreadQueue,
        (item) => "sequence" in item && item.sequence >= finalTurnSeq,
      );
      const finalStreamShell = yield* projection.getThreadShell(STREAM_THREAD_ID);
      yield* collectUntil(
        turnShellQueue,
        (item: OrchestrationStreamItem) =>
          item.kind === "thread.updated" &&
          NodeUtil.isDeepStrictEqual(item.thread, finalStreamShell),
      );
      yield* wsTurn.recorder.awaitFlushed;
      const assistantTotals = diffWebSocketTransferTotals(
        wsTurn.recorder.totals(),
        beforeAssistant,
      );
      const combinedStreamingTotals = {
        wireBytes: reasoningTotals.rxWireBytes + assistantTotals.rxWireBytes,
        decodedBytes: reasoningTotals.rxDecodedBytes + assistantTotals.rxDecodedBytes,
        messages: reasoningTotals.rxMessages + assistantTotals.rxMessages,
        rxWireBytes: reasoningTotals.rxWireBytes + assistantTotals.rxWireBytes,
        txWireBytes: reasoningTotals.txWireBytes + assistantTotals.txWireBytes,
        totalWireBytes: reasoningTotals.totalWireBytes + assistantTotals.totalWireBytes,
        rxDecodedBytes: reasoningTotals.rxDecodedBytes + assistantTotals.rxDecodedBytes,
        txDecodedBytes: reasoningTotals.txDecodedBytes + assistantTotals.txDecodedBytes,
        rxMessages: reasoningTotals.rxMessages + assistantTotals.rxMessages,
        txMessages: reasoningTotals.txMessages + assistantTotals.txMessages,
        upgradeRxBytes: 0,
        upgradeTxBytes: 0,
      };
      assert.isAbove(combinedStreamingTotals.txMessages, 0);
      assert.isAtLeast(
        combinedStreamingTotals.rxMessages,
        STREAM_REASONING_CHUNKS + STREAM_ASSISTANT_CHUNKS,
      );
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "active-streaming-turn",
          id: "b3-ws-streaming-chunks",
          label: "WS 50 streaming text+reasoning chunks + RPC Acks",
          totals: combinedStreamingTotals,
        }),
      );
      yield* wsTurn.close;

      const wsIdleResume = yield* openWs();
      const idleAtOpen = wsIdleResume.recorder.totals();
      assert.isAbove(idleAtOpen.upgradeRxBytes, 0);
      assert.isAbove(idleAtOpen.upgradeTxBytes, 0);
      assert.equal(idleAtOpen.rxWireBytes, 0);
      assert.equal(idleAtOpen.txWireBytes, 0);
      const idleItems = yield* wsIdleResume.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
        ...CLIENT_THREAD_SUBSCRIPTION,
        threadId: LONG_TURN_THREAD_ID,
        afterSequence: boundedSnapshot.snapshotSequence,
      }).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Scope.provide(wsIdleResume.scope),
        Effect.orDie,
      );
      assert.deepEqual(
        idleItems.map((item) => item.kind),
        ["synchronized"],
      );
      yield* wsIdleResume.recorder.awaitFlushed;
      const idleResumeTotals = wsIdleResume.recorder.totals();
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "reconnect-resume",
          id: "b4-ws-idle-thread-resume",
          label: "WS idle thread resume",
          totals: idleResumeTotals,
        }),
      );
      yield* wsIdleResume.close;

      const shortTurn = yield* sink.write({ events: turnEvents(PROVIDER, 1, false) });
      const shortTurnEndSeq = shortTurn.at(-1)?.sequence;
      if (shortTurnEndSeq === undefined) return yield* Effect.die("Expected short turn sequence");
      const wsShortResume = yield* openWs();
      const shortResumeItems = yield* wsShortResume.client[
        ORCHESTRATION_V2_WS_METHODS.subscribeThread
      ]({
        ...CLIENT_THREAD_SUBSCRIPTION,
        threadId: THREAD_ID,
        afterSequence: staleShellSequence,
      }).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Scope.provide(wsShortResume.scope),
        Effect.orDie,
      );
      assert.notInclude(
        shortResumeItems.map((item) => item.kind),
        "snapshot",
      );
      assert.isTrue(
        shortResumeItems.some((item) => "sequence" in item && item.sequence === shortTurnEndSeq),
      );
      yield* wsShortResume.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "reconnect-resume",
          id: "b4-ws-short-turn-resume",
          label: "WS short turn replay resume",
          totals: wsShortResume.recorder.totals(),
        }),
      );
      yield* wsShortResume.close;

      const latestShellHttp = yield* httpGet(`/api/orchestration/shell?${CLIENT_SHELL_QUERY}`);
      const latestShellSeq = (yield* decodeShellSnapshot(bodyText(latestShellHttp)))
        .snapshotSequence;
      const httpShellResume = yield* httpGet(
        `/api/orchestration/shell?${clientShellResumeQuery(latestShellSeq)}`,
      );
      yield* decodeShellResumable(bodyText(httpShellResume));
      scenarios.push(
        httpScenarioMeasurement({
          bucket: "reconnect-resume",
          id: "b4-http-shell-resume-check",
          label: "HTTP shell resumeFrom check",
          method: "GET",
          measurement: httpShellResume,
        }),
      );

      const httpStaleShellReload = yield* httpGet(
        `/api/orchestration/shell?${clientShellResumeQuery(staleShellSequence)}`,
        { expectGzip: true },
      );
      const reloadedShell = yield* decodeShellSnapshot(bodyText(httpStaleShellReload));
      assert.isAbove(reloadedShell.threads.length, 0);
      scenarios.push(
        httpScenarioMeasurement({
          bucket: "reconnect-resume",
          id: "b4-http-stale-shell-reload",
          label: "HTTP stale shell reload",
          method: "GET",
          measurement: httpStaleShellReload,
        }),
      );

      const wsWorkspace = yield* openWs();
      const beforeVcs = wsWorkspace.recorder.totals();
      const vcsEvents = yield* wsWorkspace.client[WS_METHODS.subscribeVcsStatus]({
        cwd: SCOREBOARD_WORKSPACE_ROOT,
        includeRemote: true,
      }).pipe(Stream.runCollect, Scope.provide(wsWorkspace.scope), Effect.orDie);
      assert.deepEqual(
        vcsEvents.map((event) => event._tag),
        ["snapshot", "localUpdated"],
      );
      yield* wsWorkspace.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "diff-vcs-pr-workspace",
          id: "b5-ws-vcs-status",
          label: "WS subscribeVcsStatus (snapshot + localUpdated)",
          totals: diffWebSocketTransferTotals(wsWorkspace.recorder.totals(), beforeVcs),
        }),
      );

      const beforeReviewDiff = wsWorkspace.recorder.totals();
      const diffPreview = yield* wsWorkspace.client[WS_METHODS.reviewGetDiffPreview]({
        cwd: SCOREBOARD_WORKSPACE_ROOT,
        sourceKind: "working-tree",
      }).pipe(Effect.orDie);
      assert.equal(diffPreview.sources.length, 1);
      yield* wsWorkspace.recorder.awaitFlushed;
      const reviewDiffTotals = diffWebSocketTransferTotals(
        wsWorkspace.recorder.totals(),
        beforeReviewDiff,
      );
      assert.isAtLeast(reviewDiffTotals.rxMessages, 1);
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "diff-vcs-pr-workspace",
          id: "b5-ws-review-diff-preview",
          label: "WS review.getDiffPreview (12-file split-frame diff)",
          totals: reviewDiffTotals,
        }),
      );

      const beforeEntries = wsWorkspace.recorder.totals();
      const entriesResult = yield* wsWorkspace.client[WS_METHODS.projectsListEntries]({
        cwd: SCOREBOARD_WORKSPACE_ROOT,
      }).pipe(Effect.orDie);
      assert.equal(entriesResult.entries.length, 80);
      yield* wsWorkspace.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "diff-vcs-pr-workspace",
          id: "b5-ws-projects-list-entries",
          label: "WS projects.listEntries (80 workspace entries)",
          totals: diffWebSocketTransferTotals(wsWorkspace.recorder.totals(), beforeEntries),
        }),
      );
      yield* wsWorkspace.close;

      const prDiffInput: PullRequestDiffInput = {
        projectId: SCOREBOARD_PROJECT_ID,
        repository: "pingdotgg/t3code",
        number: 1420,
      };
      const httpPrDiff = yield* measureHttpPost({
        url: `${base}/api/pull-requests/diff`,
        body: JSON.stringify(prDiffInput),
        acceptEncoding,
      });
      assert.equal(httpPrDiff.status, 200, bodyText(httpPrDiff));
      if (httpCompression) {
        assert.equal(httpPrDiff.contentEncoding, "gzip");
      } else {
        assert.isNull(httpPrDiff.contentEncoding);
      }
      assert.isAbove(httpPrDiff.txBodyBytes, 0);
      assert.isAbove(httpPrDiff.txWireBytes, httpPrDiff.txBodyBytes);
      const decodedPrDiff = yield* decodePullRequestDiff(bodyText(httpPrDiff));
      assert.equal(decodedPrDiff.truncated, false);
      scenarios.push(
        httpScenarioMeasurement({
          bucket: "diff-vcs-pr-workspace",
          id: "b5-http-pr-diff-post",
          label: "HTTP POST /api/pull-requests/diff",
          method: "POST",
          measurement: httpPrDiff,
        }),
      );

      const wsInteractive = yield* openWs();
      const beforeTerminal = wsInteractive.recorder.totals();
      const terminalQueue = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      yield* wsInteractive.client[WS_METHODS.terminalAttach]({
        threadId: STREAM_THREAD_ID,
        terminalId: "term-1",
        cwd: SCOREBOARD_WORKSPACE_ROOT,
        cols: 120,
        rows: 36,
        maxHistoryBytes: 65_536,
      }).pipe(
        Stream.runForEach((event) => Queue.offer(terminalQueue, event)),
        Scope.provide(wsInteractive.scope),
        Effect.forkIn(wsInteractive.scope),
      );
      const terminalSnapshot = yield* Queue.take(terminalQueue);
      assert.equal(terminalSnapshot.type, "snapshot");
      for (const data of TERMINAL_KEYSTROKES) {
        yield* wsInteractive.client[WS_METHODS.terminalWrite]({
          threadId: STREAM_THREAD_ID,
          terminalId: "term-1",
          data,
        }).pipe(Effect.orDie);
      }
      yield* Deferred.succeed(controls.terminalBurstGate, undefined);
      const terminalBurst = yield* collectUntil(terminalQueue, (event) => event.type === "exited");
      assert.equal(
        terminalBurst.filter((event) => event.type === "output").length,
        TERMINAL_OUTPUT_CHUNKS,
      );
      for (const expected of TERMINAL_KEYSTROKES) {
        assert.equal(yield* Queue.take(controls.terminalWrites), expected);
      }
      yield* wsInteractive.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "background-interactive",
          id: "b6-ws-terminal-session",
          label: "WS terminal.attach burst + 10 terminal.write TX",
          totals: diffWebSocketTransferTotals(wsInteractive.recorder.totals(), beforeTerminal),
        }),
      );

      const beforeProbes = wsInteractive.recorder.totals();
      for (let index = 0; index < PROBE_COUNT; index++) {
        const probe = yield* wsInteractive.client[WS_METHODS.serverProbe]({}).pipe(Effect.orDie);
        assert.equal(probe.serverTime, FIXED_ISO);
      }
      yield* wsInteractive.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "background-interactive",
          id: "b6-ws-heartbeat-probes",
          label: "WS liveness probes (6x server.probe)",
          totals: diffWebSocketTransferTotals(wsInteractive.recorder.totals(), beforeProbes),
        }),
      );

      const beforeSettings = wsInteractive.recorder.totals();
      const updatedSettings = yield* wsInteractive.client[WS_METHODS.serverUpdateSettings]({
        patch: { sidebarAutoSettleOnMerge: true },
      }).pipe(Effect.orDie);
      assert.isTrue(updatedSettings.sidebarAutoSettleOnMerge);
      yield* wsInteractive.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "background-interactive",
          id: "b6-ws-settings-edit",
          label: "WS server.updateSettings single-field edit",
          totals: diffWebSocketTransferTotals(wsInteractive.recorder.totals(), beforeSettings),
        }),
      );

      const beforeActivity = wsInteractive.recorder.totals();
      yield* wsInteractive.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.visit",
        commandId: CommandId.make("scoreboard-visit-1"),
        threadId: STREAM_THREAD_ID,
        visitedAt: REFRESHED_ISO,
        opened: true,
      }).pipe(Effect.orDie);
      for (let index = 0; index < 3; index++) {
        yield* wsInteractive.client[WS_METHODS.serverReportClientActivity]({
          environmentId: SCOREBOARD_ENVIRONMENT.environmentId,
          clientId: "scoreboard-web-client",
          clientKind: "web",
          visible: true,
          focused: true,
          recentlyInteracted: true,
          appState: "active",
          scopes: [
            { type: "server-config" },
            { type: "provider-status" },
            { type: "vcs-status", cwd: SCOREBOARD_WORKSPACE_ROOT },
            { type: "thread", threadId: STREAM_THREAD_ID },
          ],
          ttlMs: 45_000,
          observedAt: FIXED_TIME,
        }).pipe(Effect.orDie);
      }
      for (let index = 0; index < 3; index++) {
        const report = yield* Queue.take(controls.activityReports);
        assert.equal(report.clientId, "scoreboard-web-client");
      }
      yield* wsInteractive.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioMeasurement({
          bucket: "background-interactive",
          id: "b6-ws-visit-and-activity",
          label: "WS thread.visit + 3x server.reportClientActivity TX",
          totals: diffWebSocketTransferTotals(wsInteractive.recorder.totals(), beforeActivity),
        }),
      );
      yield* wsInteractive.close;

      return {
        mode,
        perMessageDeflate,
        httpCompression,
        scenarios,
      } satisfies WireModeRun;
    }).pipe(
      Effect.provide(Layer.fresh(layerServices).pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );
});

it.live("reports bidirectional RX+TX wire transfer scoreboard across 6 session buckets", () =>
  Effect.gen(function* () {
    const [remote, desktopLocal] = yield* Effect.all(
      [runModeScoreboard("remote"), runModeScoreboard("desktop-local")],
      { concurrency: 2 },
    );

    const scoreboard = buildWireTransferScoreboard({ remote, desktopLocal });
    const markdown = formatWireScoreboardMarkdown(scoreboard);
    const json = formatWireScoreboardJson(scoreboard);

    assert.equal(scoreboard.modes.remote.buckets.length, WIRE_SCOREBOARD_BUCKETS.length);
    assert.equal(scoreboard.modes["desktop-local"].buckets.length, WIRE_SCOREBOARD_BUCKETS.length);

    for (const modeSummary of [scoreboard.modes.remote, scoreboard.modes["desktop-local"]]) {
      assert.isAbove(modeSummary.composite.rxWireBytes, 0);
      assert.isAbove(modeSummary.composite.txWireBytes, 0);
      assert.equal(
        modeSummary.composite.totalWireBytes,
        modeSummary.composite.rxWireBytes + modeSummary.composite.txWireBytes,
      );
      for (const bucket of modeSummary.buckets) {
        assert.isAbove(bucket.scenarios.length, 0);
        assert.isAbove(bucket.raw.rxWireBytes, 0);
        assert.isAbove(bucket.raw.txWireBytes, 0);
        for (const scenario of bucket.scenarios) {
          assert.isAbove(scenario.rxWireBytes, 0, `${modeSummary.mode}:${scenario.id} rx`);
          assert.isAbove(scenario.txWireBytes, 0, `${modeSummary.mode}:${scenario.id} tx`);
        }
      }
    }

    assert.isBelow(
      scoreboard.modes.remote.composite.rxWireBytes,
      scoreboard.modes["desktop-local"].composite.rxWireBytes,
    );
    assert.isBelow(
      scoreboard.modes.remote.composite.totalWireBytes,
      scoreboard.modes["desktop-local"].composite.totalWireBytes,
    );
    assert.equal((JSON.parse(json) as { readonly schemaVersion: number }).schemaVersion, 1);

    const outputPath = yield* Config.String("T3_WIRE_SCOREBOARD_OUT").pipe(Config.withDefault(""));
    if (outputPath !== "") {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(outputPath, json);
    }

    yield* Effect.log(markdown);
  }).pipe(Effect.provide(NodeServices.layer)),
);
