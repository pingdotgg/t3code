import {
  DEFAULT_SERVER_SETTINGS,
  EditorId,
  EnvironmentId,
  EventId,
  ForwardCompatibleArray,
  ForwardCompatibleUnionArray,
  KeybindingShortcut,
  KeybindingWhenNode,
  MessageId,
  NodeId,
  NonNegativeInt,
  OrchestrationV2Notification,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  SOCKET_BINARY_UNWRAPPED_AST_ANNOTATION,
  ServerConfig,
  ServerConfigIssue,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import type * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Socket from "effect/socket/Socket";

import {
  joinSocketFrameParts,
  layerSocketSchemaBinary,
  MAX_SOCKET_ACK_WINDOW,
  parseSocketAckWindow,
  parseSocketRpcCodec,
  SCHEMA_BINARY_PING_FRAME,
  SCHEMA_BINARY_PONG_FRAME,
  SOCKET_FRAME_PART_BYTES,
  SOCKET_RPC_CODEC_JSON,
  SOCKET_RPC_CODEC_SCHEMA_BINARY,
  splitBinarySocketFrame,
  splitLargeSocketFrames,
  splitSocketFrame,
  utf8ByteLength,
} from "./socketFrameParts.ts";

const makeChunkSocket = (chunks: ReadonlyArray<Arr.NonEmptyReadonlyArray<string | Uint8Array>>) => {
  let index = 0;
  const written: Array<string | Uint8Array | Socket.CloseEvent> = [];
  const socket = Socket.make({
    reader: Effect.succeed({
      upgrade: () => Effect.void,
      pull: Effect.suspend(() => {
        const next = chunks[index++];
        return next
          ? Effect.succeed(next)
          : Effect.fail(
              new Socket.SocketError({
                reason: new Socket.SocketCloseError({ code: 1000 }),
              }),
            );
      }),
    }),
    writer: Effect.succeed({
      write: (chunk) => Effect.sync(() => void written.push(chunk)),
      writeAll: (batch) => Effect.sync(() => void written.push(...batch)),
    }),
  });
  return { socket, written };
};

describe("socketFrameParts", () => {
  it("keeps frames up to SOCKET_FRAME_PART_BYTES unsplit and splits larger multi-byte frames cleanly", () => {
    const medium = "a".repeat(160 * 1024);
    expect(splitSocketFrame(medium)).toEqual([medium]);

    const large = "é€😀x".repeat(26 * 1024);
    const parts = splitSocketFrame(large);
    expect(parts.length).toBeGreaterThan(1);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const part of parts) {
      const encoded = encoder.encode(part);
      expect(encoded.length).toBeLessThanOrEqual(SOCKET_FRAME_PART_BYTES);
      expect(decoder.decode(encoded)).toBe(part);
    }
    const rejoined = parts.map((part, i) => (i < parts.length - 1 ? part.slice(1) : part)).join("");
    expect(rejoined).toBe(large);
  });

  it.effect(
    "reassembles new, legacy 48 KiB, and mixed part sizes while passing binary through",
    () =>
      Effect.gen(function* () {
        const large = "é€😀x".repeat(26 * 1024);
        const newParts = splitSocketFrame(large);
        const legacyParts = splitSocketFrame(large, 48 * 1024);
        const prefix = large.slice(0, 60 * 1024);
        const prefixParts = splitSocketFrame(prefix, 48 * 1024);
        expect(prefixParts.length).toBeGreaterThan(1);
        const lastPrefixPart = prefixParts[prefixParts.length - 1] ?? "";
        const mixedParts = [
          prefixParts[0],
          ...prefixParts.slice(1, -1),
          `\u001e${lastPrefixPart}`,
          large.slice(60 * 1024),
        ] as const;
        const binary = new Uint8Array([1, 2, 3, 4]);

        const { socket, written } = makeChunkSocket([newParts, legacyParts, mixedParts, [binary]]);

        const writerSocket = splitLargeSocketFrames(socket);
        const writer = yield* writerSocket.writer;
        yield* writer.write(large);
        yield* writer.write(binary);
        expect(written).toEqual([...newParts, binary]);

        const readerSocket = joinSocketFrameParts(socket);
        const reader = yield* readerSocket.reader;
        const firstBatch = yield* reader.pull;
        const secondBatch = yield* reader.pull;
        const thirdBatch = yield* reader.pull;
        const fourthBatch = yield* reader.pull;

        expect(firstBatch.slice(0, -1)).toEqual(
          Array.from({ length: newParts.length - 1 }, () => '{"_tag":"Pong"}'),
        );
        expect(firstBatch.at(-1)).toBe(large);
        expect(secondBatch.slice(0, -1)).toEqual(
          Array.from({ length: legacyParts.length - 1 }, () => '{"_tag":"Pong"}'),
        );
        expect(secondBatch.at(-1)).toBe(large);
        expect(thirdBatch.at(-1)).toBe(large);
        expect(fourthBatch).toEqual([binary]);
      }).pipe(Effect.scoped),
  );

  it("parses and clamps ackWindow query values safely", () => {
    expect(parseSocketAckWindow(null)).toBe(1);
    expect(parseSocketAckWindow(undefined)).toBe(1);
    expect(parseSocketAckWindow("")).toBe(1);
    expect(parseSocketAckWindow("0")).toBe(1);
    expect(parseSocketAckWindow("-4")).toBe(1);
    expect(parseSocketAckWindow("abc")).toBe(1);
    expect(parseSocketAckWindow("4abc")).toBe(1);
    expect(parseSocketAckWindow("1")).toBe(1);
    expect(parseSocketAckWindow("2")).toBe(2);
    expect(parseSocketAckWindow("4")).toBe(4);
    expect(parseSocketAckWindow("99")).toBe(MAX_SOCKET_ACK_WINDOW);
  });

  it("measures UTF-8 byte lengths matching TextEncoder", () => {
    const encoder = new TextEncoder();
    for (const sample of [
      "",
      "ascii-123",
      "café",
      "界",
      "😀",
      "\ud800",
      "\ud800界",
      "\udc00a",
      "é€😀x".repeat(64),
    ]) {
      expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).length);
    }
  });

  it("parses rpcCodec query values with safe JSON fallback", () => {
    expect(parseSocketRpcCodec(null)).toBe(SOCKET_RPC_CODEC_JSON);
    expect(parseSocketRpcCodec(undefined)).toBe(SOCKET_RPC_CODEC_JSON);
    expect(parseSocketRpcCodec("")).toBe(SOCKET_RPC_CODEC_JSON);
    expect(parseSocketRpcCodec("json")).toBe(SOCKET_RPC_CODEC_JSON);
    expect(parseSocketRpcCodec("SCHEMA-BINARY")).toBe(SOCKET_RPC_CODEC_JSON);
    expect(parseSocketRpcCodec("unknown")).toBe(SOCKET_RPC_CODEC_JSON);
    expect(parseSocketRpcCodec("schema-binary")).toBe(SOCKET_RPC_CODEC_SCHEMA_BINARY);
  });

  it.effect("encodes SchemaBinary Ping and Pong control frames with nonzero leading bytes", () =>
    Effect.gen(function* () {
      const serialization = yield* RpcSerialization.RpcSerialization;
      const parser = serialization.makeUnsafe();
      expect(SCHEMA_BINARY_PING_FRAME[0]).toBeGreaterThan(0);
      expect(SCHEMA_BINARY_PONG_FRAME[0]).toBeGreaterThan(0);
      expect(parser.decode(SCHEMA_BINARY_PING_FRAME)).toEqual([{ _tag: "Ping" }]);
      expect(parser.decode(SCHEMA_BINARY_PONG_FRAME)).toEqual([{ _tag: "Pong" }]);
    }).pipe(Effect.provide(layerSocketSchemaBinary)),
  );

  it.effect(
    "splits and reassembles large binary frames cleanly across interior magic bytes and interleaved heartbeats",
    () =>
      Effect.gen(function* () {
        const small = new Uint8Array([0x05, 0x00, 0x01, 0x02]);
        expect(splitBinarySocketFrame(small, 16)).toEqual([small]);

        // Leading byte >= 1 mirrors real SchemaBinary frames; interior bytes include 0x00/0x01/0x02.
        const large = new Uint8Array(64);
        large[0] = 0x40;
        for (let index = 1; index < large.length; index++) {
          large[index] = index % 4;
        }
        const parts = splitBinarySocketFrame(large, 20);
        expect(parts.length).toBeGreaterThan(2);
        for (const part of parts) {
          expect(part.byteLength).toBeLessThanOrEqual(20);
          expect(part[0]).toBe(0x00);
        }
        for (const part of parts.slice(0, -1)) {
          expect(part[1]).toBe(0x01);
        }
        expect(parts.at(-1)?.[1]).toBe(0x02);

        const interleaved: Arr.NonEmptyReadonlyArray<Uint8Array> = [
          parts[0],
          SCHEMA_BINARY_PONG_FRAME,
          ...parts.slice(1),
        ];
        const { socket, written } = makeChunkSocket([[small], interleaved]);

        const writerSocket = splitLargeSocketFrames(socket, 20);
        const writer = yield* writerSocket.writer;
        yield* writer.write(small);
        yield* writer.write(large);
        expect(written).toEqual([small, ...parts]);

        const readerSocket = joinSocketFrameParts(socket);
        const reader = yield* readerSocket.reader;
        expect(yield* reader.pull).toEqual([small]);
        const batch = yield* reader.pull;
        expect(batch.slice(0, -1)).toEqual(
          Array.from({ length: parts.length }, () => SCHEMA_BINARY_PONG_FRAME),
        );
        expect(batch.at(-1)).toEqual(large);
      }).pipe(Effect.scoped),
  );
});

describe("layerSocketSchemaBinary forward-compatibility under version skew", () => {
  const binaryTranscode = <FutureA, FutureE, CurrentA, CurrentE>(
    futureSchema: Schema.Codec<FutureA, FutureE, never, never>,
    currentSchema: Schema.Codec<CurrentA, CurrentE, never, never>,
    value: FutureA,
  ) =>
    Effect.gen(function* () {
      const serialization = yield* RpcSerialization.RpcSerialization;
      const futureCodec = serialization.codecFor(futureSchema);
      const currentCodec = serialization.codecFor(currentSchema);
      const encodeFuture = Schema.encodeUnknownEffect(futureCodec);
      const decodeCurrent = Schema.decodeUnknownEffect(currentCodec);
      const encoded = yield* encodeFuture(value);
      const bytes = encoded instanceof Uint8Array ? encoded.slice() : encoded;
      return yield* decodeCurrent(bytes);
    });

  const jsonTranscode = <FutureA, FutureE, CurrentA, CurrentE>(
    futureSchema: Schema.Codec<FutureA, FutureE, never, never>,
    currentSchema: Schema.Codec<CurrentA, CurrentE, never, never>,
    value: FutureA,
  ) =>
    Effect.gen(function* () {
      const encodeFuture = Schema.encodeUnknownEffect(Schema.toCodecJson(futureSchema));
      const decodeCurrent = Schema.decodeUnknownEffect(Schema.toCodecJson(currentSchema));
      const wire = yield* encodeFuture(value);
      return yield* decodeCurrent(wire);
    });

  const now = DateTime.makeUnsafe("2026-11-01T12:00:00.000Z");
  const nowIso = DateTime.formatIso(now);
  const threadId = ThreadId.make("thread:skew-1");
  const projectId = ProjectId.make("project:skew-1");
  const instanceId = ProviderInstanceId.make("codex");
  const runId = RunId.make("run:skew-1");
  const nodeId = NodeId.make("node:skew-1");
  const messageId = MessageId.make("msg:skew-1");
  const providerThreadId = ProviderThreadId.make("prov-thread:skew-1");

  const makeBaseShell = (): OrchestrationV2ThreadShell => ({
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Skew thread",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThreadId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    latestRunId: runId,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [instanceId],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  });

  const makeTurnItemBase = (id: string, ordinal: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId,
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: now,
  });

  const turnItemBaseFields = {
    id: TurnItemId,
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    nodeId: Schema.NullOr(NodeId),
    providerThreadId: Schema.NullOr(ProviderThreadId),
    providerTurnId: Schema.NullOr(Schema.String),
    nativeItemRef: Schema.NullOr(Schema.Unknown),
    parentItemId: Schema.NullOr(TurnItemId),
    ordinal: NonNegativeInt,
    status: Schema.Literals(["pending", "in_progress", "completed", "failed", "cancelled"]),
    title: Schema.NullOr(Schema.String),
    startedAt: Schema.NullOr(Schema.DateTimeUtc),
    completedAt: Schema.NullOr(Schema.DateTimeUtc),
    updatedAt: Schema.DateTimeUtc,
  };

  it.effect(
    "preserves full AST context (optionality, mutability, annotations, defaults) across binary AST unwrapping",
    () =>
      Effect.gen(function* () {
        const Inner = Schema.Struct({ value: Schema.String });
        const Wrapped = Schema.String.pipe(
          Schema.decodeTo(
            Inner,
            SchemaTransformation.transform({
              decode: (value) => ({ value }),
              encode: ({ value }) => value,
            }),
          ),
          Schema.annotate({ [SOCKET_BINARY_UNWRAPPED_AST_ANNOTATION]: Inner.ast }),
        );
        const Container = Schema.Struct({
          entry: Wrapped.pipe(
            Schema.optionalKey,
            Schema.mutableKey,
            Schema.annotateKey({ description: "Optional unwrapped entry" }),
            Schema.withConstructorDefault(Effect.succeed({ value: "default" })),
          ),
        });
        expect(yield* binaryTranscode(Container, Container, {})).toEqual({});
        expect(yield* binaryTranscode(Container, Container, { entry: { value: "ok" } })).toEqual({
          entry: { value: "ok" },
        });
      }).pipe(Effect.provide(layerSocketSchemaBinary)),
  );

  it.effect(
    "drops unknown future EditorId, ServerConfigIssue, KeybindingCommand, and KeybindingWhenNode entries identically to JSON",
    () =>
      Effect.gen(function* () {
        const FutureEditorId = Schema.Union([EditorId, Schema.Literal("future-editor")]);
        const FutureServerConfigIssue = Schema.Union([
          ...ServerConfigIssue.members,
          Schema.Struct({
            kind: Schema.Literal("keybindings.future-issue"),
            message: Schema.String,
            severity: Schema.Number,
          }),
        ]);
        const FutureWhenNode = Schema.Union([
          ...KeybindingWhenNode.members,
          Schema.Struct({
            type: Schema.Literal("xor"),
            left: KeybindingWhenNode,
            right: KeybindingWhenNode,
          }),
        ]);
        const FutureKeybindingRule = Schema.Struct({
          command: Schema.String,
          shortcut: KeybindingShortcut,
          whenAst: Schema.optional(FutureWhenNode),
        });
        const FutureServerConfig = ServerConfig.mapFields((fields) => ({
          ...fields,
          availableEditors: ForwardCompatibleArray(FutureEditorId),
          issues: ForwardCompatibleArray(FutureServerConfigIssue),
          keybindings: ForwardCompatibleArray(FutureKeybindingRule),
        }));

        const shortcut = {
          key: "k",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        };
        const futureConfig: typeof FutureServerConfig.Type = {
          environment: {
            environmentId: EnvironmentId.make("env:skew"),
            label: "Future Server",
            platform: { os: "linux", arch: "x64", machine: "desktop" },
            serverVersion: "2.0.0",
            capabilities: {
              repositoryIdentity: true,
              wsRpcCodecs: ["json", SOCKET_RPC_CODEC_SCHEMA_BINARY],
            },
          },
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3-session",
          },
          cwd: "/workspace/t3code",
          keybindingsConfigPath: "/home/dev/.t3/keybindings.json",
          keybindings: [
            {
              command: "terminal.toggle",
              shortcut,
              whenAst: { type: "identifier", name: "editorFocus" },
            },
            {
              command: "future.command",
              shortcut,
            },
            {
              command: "sidebar.toggle",
              shortcut,
              whenAst: {
                type: "xor",
                left: { type: "identifier", name: "a" },
                right: { type: "identifier", name: "b" },
              },
            },
          ],
          issues: [
            { kind: "keybindings.malformed-config", message: "bad syntax" },
            { kind: "keybindings.future-issue", message: "new warning", severity: 2 },
          ],
          providers: [
            {
              instanceId,
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: "2.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: nowIso,
              models: [],
              slashCommands: [],
              skills: [],
            },
          ],
          availableEditors: ["cursor", "future-editor", "vscode"],
          observability: {
            logsDirectoryPath: "/home/dev/.t3/logs",
            localTracingEnabled: false,
            otlpTracesEnabled: false,
            otlpMetricsEnabled: false,
            otlpLogsEnabled: false,
          },
          settings: DEFAULT_SERVER_SETTINGS,
        };

        const binaryDecoded = yield* binaryTranscode(
          FutureServerConfig,
          ServerConfig,
          futureConfig,
        );
        const jsonDecoded = yield* jsonTranscode(FutureServerConfig, ServerConfig, futureConfig);

        expect(binaryDecoded.availableEditors).toEqual(["cursor", "vscode"]);
        expect(binaryDecoded.issues).toEqual([
          { kind: "keybindings.malformed-config", message: "bad syntax" },
        ]);
        // Unknown command AND unknown optional whenAst rule must both be dropped (never made unconditional).
        expect(binaryDecoded.keybindings).toEqual([
          {
            command: "terminal.toggle",
            shortcut,
            whenAst: { type: "identifier", name: "editorFocus" },
          },
        ]);
        expect(binaryDecoded).toEqual(jsonDecoded);
      }).pipe(Effect.provide(layerSocketSchemaBinary)),
  );

  it.effect(
    "skips unknown future OrchestrationV2TurnItem variants across turnItems, visibleTurnItems, and history pages while rejecting malformed known variants",
    () =>
      Effect.gen(function* () {
        const FutureWidgetTurnItem = Schema.Struct({
          ...turnItemBaseFields,
          type: Schema.Literal("future_widget"),
          widgetLabel: Schema.String,
        });
        const FutureTurnItem = Schema.Union([
          ...OrchestrationV2TurnItem.members,
          FutureWidgetTurnItem,
        ]);
        const FutureProjectedTurnItem = OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
          ...fields,
          item: FutureTurnItem,
        }));
        const FutureThreadProjection = OrchestrationV2ThreadProjection.mapFields((fields) => ({
          ...fields,
          turnItems: ForwardCompatibleUnionArray(FutureTurnItem.members, "type"),
          visibleTurnItems: Schema.Array(FutureProjectedTurnItem),
        }));
        const FutureHistoryPage = Schema.Struct({
          snapshotSequence: NonNegativeInt,
          items: Schema.Array(FutureProjectedTurnItem),
          nextCursor: Schema.NullOr(Schema.String),
          hasMoreHistory: Schema.Boolean,
        });

        const knownAssistant: OrchestrationV2TurnItem = {
          ...makeTurnItemBase("item:assistant", 0),
          type: "assistant_message",
          messageId,
          text: "hello",
          streaming: false,
        };
        const futureWidget: typeof FutureWidgetTurnItem.Type = {
          ...makeTurnItemBase("item:widget", 1),
          type: "future_widget",
          widgetLabel: "Live chart",
        };
        const knownCommand: OrchestrationV2TurnItem = {
          ...makeTurnItemBase("item:cmd", 2),
          type: "command_execution",
          input: "echo hi",
        };
        const futureItems: ReadonlyArray<typeof FutureTurnItem.Type> = [
          knownAssistant,
          futureWidget,
          knownCommand,
        ];
        const futureProjected = futureItems.map((item, position) => ({
          position,
          visibility: "local" as const,
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        }));
        const futureProjection: typeof FutureThreadProjection.Type = {
          thread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Skew thread",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThreadId,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: now,
            deletedAt: null,
          },
          runs: [],
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          messages: [],
          plans: [],
          turnItems: futureItems,
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          contextTransfers: [],
          visibleTurnItems: futureProjected,
          updatedAt: now,
        };

        const binaryProjection = yield* binaryTranscode(
          FutureThreadProjection,
          OrchestrationV2ThreadProjection,
          futureProjection,
        );
        const jsonProjection = yield* jsonTranscode(
          FutureThreadProjection,
          OrchestrationV2ThreadProjection,
          futureProjection,
        );
        expect(binaryProjection.turnItems.map((item) => item.type)).toEqual([
          "assistant_message",
          "command_execution",
        ]);
        expect(binaryProjection.visibleTurnItems.map((row) => row.item.type)).toEqual([
          "assistant_message",
          "command_execution",
        ]);
        expect(binaryProjection).toEqual(jsonProjection);

        const futurePage: typeof FutureHistoryPage.Type = {
          snapshotSequence: 5,
          items: futureProjected,
          nextCursor: null,
          hasMoreHistory: false,
        };
        const binaryPage = yield* binaryTranscode(
          FutureHistoryPage,
          OrchestrationV2ThreadHistoryPage,
          futurePage,
        );
        expect(binaryPage.items.map((row) => row.item.type)).toEqual([
          "assistant_message",
          "command_execution",
        ]);

        // Malformed known variant (assistant_message missing required `text`) must still fail.
        const BrokenAssistant = Schema.Struct({
          ...turnItemBaseFields,
          type: Schema.Literal("assistant_message"),
          messageId: MessageId,
          streaming: Schema.Boolean,
        });
        const BrokenTurnItems = ForwardCompatibleUnionArray(
          [BrokenAssistant, FutureWidgetTurnItem],
          "type",
        );
        const BrokenProjection = OrchestrationV2ThreadProjection.mapFields((fields) => ({
          ...fields,
          turnItems: BrokenTurnItems,
          visibleTurnItems: Schema.Array(
            OrchestrationV2ProjectedTurnItem.mapFields((rowFields) => ({
              ...rowFields,
              item: Schema.Union([BrokenAssistant, FutureWidgetTurnItem]),
            })),
          ),
        }));
        const brokenItem: typeof BrokenAssistant.Type = {
          ...makeTurnItemBase("item:broken", 0),
          type: "assistant_message",
          messageId,
          streaming: false,
        };
        const brokenExit = yield* Effect.exit(
          binaryTranscode(BrokenProjection, OrchestrationV2ThreadProjection, {
            ...futureProjection,
            turnItems: [brokenItem],
            visibleTurnItems: [],
          }),
        );
        expect(Exit.isFailure(brokenExit)).toBe(true);

        const brokenVisibleExit = yield* Effect.exit(
          binaryTranscode(BrokenProjection, OrchestrationV2ThreadProjection, {
            ...futureProjection,
            turnItems: [],
            visibleTurnItems: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: threadId,
                sourceItemId: brokenItem.id,
                item: brokenItem,
              },
            ],
          }),
        );
        expect(Exit.isFailure(brokenVisibleExit)).toBe(true);
      }).pipe(Effect.provide(layerSocketSchemaBinary)),
  );

  it.effect(
    "decodes unknown future OrchestrationV2DomainEvent and turn-item.updated turn items to unknown-event while rejecting malformed known events",
    () =>
      Effect.gen(function* () {
        const FutureWidgetTurnItem = Schema.Struct({
          ...turnItemBaseFields,
          type: Schema.Literal("future_widget"),
          widgetLabel: Schema.String,
        });
        const FutureTurnItem = Schema.Union([
          ...OrchestrationV2TurnItem.members,
          FutureWidgetTurnItem,
        ]);
        const eventBaseFields = {
          id: EventId,
          threadId: ThreadId,
          occurredAt: Schema.DateTimeUtc,
        };
        const FutureCustomEvent = Schema.Struct({
          ...eventBaseFields,
          type: Schema.Literal("future.event"),
          payload: Schema.Struct({ flag: Schema.Boolean }),
        });
        const FutureTurnItemUpdatedEvent = Schema.Struct({
          ...eventBaseFields,
          type: Schema.Literal("turn-item.updated"),
          payload: FutureTurnItem,
        });
        const FutureStreamItem = Schema.Union([
          Schema.Struct({ kind: Schema.Literal("synchronized") }),
          Schema.Struct({
            kind: Schema.Literal("event"),
            sequence: NonNegativeInt,
            event: Schema.Union([FutureCustomEvent, FutureTurnItemUpdatedEvent]),
          }),
        ]);

        const unknownDomainDecoded = yield* binaryTranscode(
          FutureStreamItem,
          OrchestrationV2ThreadStreamItem,
          {
            kind: "event",
            sequence: 10,
            event: {
              id: EventId.make("evt:future-1"),
              threadId,
              occurredAt: now,
              type: "future.event",
              payload: { flag: true },
            },
          },
        );
        expect(unknownDomainDecoded).toEqual({
          kind: "unknown-event",
          sequence: 10,
          eventType: "unknown",
        });

        const unknownTurnItemDecoded = yield* binaryTranscode(
          FutureStreamItem,
          OrchestrationV2ThreadStreamItem,
          {
            kind: "event",
            sequence: 11,
            event: {
              id: EventId.make("evt:future-2"),
              threadId,
              occurredAt: now,
              type: "turn-item.updated",
              payload: {
                ...makeTurnItemBase("item:widget-stream", 0),
                type: "future_widget",
                widgetLabel: "Chart",
              },
            },
          },
        );
        expect(unknownTurnItemDecoded).toEqual({
          kind: "unknown-event",
          sequence: 11,
          eventType: "turn-item.updated",
        });

        const knownTurnItemDecoded = yield* binaryTranscode(
          FutureStreamItem,
          OrchestrationV2ThreadStreamItem,
          {
            kind: "event",
            sequence: 12,
            event: {
              id: EventId.make("evt:known-1"),
              threadId,
              occurredAt: now,
              type: "turn-item.updated",
              payload: {
                ...makeTurnItemBase("item:known-stream", 1),
                type: "assistant_message",
                messageId,
                text: "streamed",
                streaming: false,
              },
            },
          },
        );
        expect(knownTurnItemDecoded.kind).toBe("event");
        if (knownTurnItemDecoded.kind === "event") {
          expect(knownTurnItemDecoded.sequence).toBe(12);
          expect(knownTurnItemDecoded.event.type).toBe("turn-item.updated");
        }

        // Malformed known event (turn-item.updated carrying assistant_message missing `text`) must still fail.
        const BrokenAssistant = Schema.Struct({
          ...turnItemBaseFields,
          type: Schema.Literal("assistant_message"),
          messageId: MessageId,
          streaming: Schema.Boolean,
        });
        const BrokenStreamItem = Schema.Union([
          Schema.Struct({ kind: Schema.Literal("synchronized") }),
          Schema.Struct({
            kind: Schema.Literal("event"),
            sequence: NonNegativeInt,
            event: Schema.Union([
              FutureCustomEvent,
              Schema.Struct({
                ...eventBaseFields,
                type: Schema.Literal("turn-item.updated"),
                payload: Schema.Union([BrokenAssistant, FutureWidgetTurnItem]),
              }),
            ]),
          }),
        ]);
        const brokenExit = yield* Effect.exit(
          binaryTranscode(BrokenStreamItem, OrchestrationV2ThreadStreamItem, {
            kind: "event",
            sequence: 13,
            event: {
              id: EventId.make("evt:broken"),
              threadId,
              occurredAt: now,
              type: "turn-item.updated",
              payload: {
                ...makeTurnItemBase("item:broken-stream", 2),
                type: "assistant_message",
                messageId,
                streaming: false,
              },
            },
          }),
        );
        expect(Exit.isFailure(brokenExit)).toBe(true);
      }).pipe(Effect.provide(layerSocketSchemaBinary)),
  );

  it.effect(
    "degrades unknown OrchestrationV2PendingBackgroundTask, OrchestrationV2NotificationSource, and evolved opens identically to JSON while rejecting malformed known values",
    () =>
      Effect.gen(function* () {
        const FuturePendingTaskWire = Schema.Struct({
          taskId: Schema.String,
          description: Schema.optional(Schema.String),
          parentTaskId: Schema.optional(Schema.String),
          kind: Schema.optional(Schema.String),
          childThreadId: Schema.optional(Schema.String),
          schedule: Schema.optional(Schema.String),
        });
        const FutureThreadShell = OrchestrationV2ThreadShell.mapFields((fields) => ({
          ...fields,
          pendingBackgroundTasks: Schema.optional(Schema.Array(FuturePendingTaskWire)),
          opens: Schema.optional(Schema.Unknown),
        }));

        const futureShell = {
          ...makeBaseShell(),
          pendingBackgroundTasks: [
            {
              taskId: "bg-future",
              description: "Nightly",
              parentTaskId: "parent-1",
              kind: "workflow",
              schedule: "0 3 * * *",
            },
            {
              taskId: "bg-sub",
              kind: "subagent",
              childThreadId: "thread:child",
            },
          ],
          opens: { version: 2, rank: "hot", openedAt: "2026-11-01" },
        };

        const binaryShell = yield* binaryTranscode(
          FutureThreadShell,
          OrchestrationV2ThreadShell,
          futureShell,
        );
        const jsonShell = yield* jsonTranscode(
          FutureThreadShell,
          OrchestrationV2ThreadShell,
          futureShell,
        );
        expect(binaryShell.pendingBackgroundTasks).toEqual([
          {
            taskId: "bg-future",
            description: "Nightly",
            parentTaskId: "parent-1",
            kind: "background_task",
          },
          {
            taskId: "bg-sub",
            kind: "subagent",
            childThreadId: "thread:child",
          },
        ]);
        expect(binaryShell.opens).toBeNull();
        expect(binaryShell).toEqual(jsonShell);

        const validOpens = { openedAt: 1, score: 2, picks: [{ query: "ws", at: 1 }] };
        const binaryShellWithOpens = yield* binaryTranscode(
          OrchestrationV2ThreadShell,
          OrchestrationV2ThreadShell,
          { ...makeBaseShell(), opens: validOpens },
        );
        expect(binaryShellWithOpens.opens).toEqual(validOpens);

        const brokenTaskExit = yield* Effect.exit(
          binaryTranscode(FutureThreadShell, OrchestrationV2ThreadShell, {
            ...makeBaseShell(),
            pendingBackgroundTasks: [{ taskId: "", kind: "command" }],
          }),
        );
        expect(Exit.isFailure(brokenTaskExit)).toBe(true);

        const FutureNotificationSourceWire = Schema.Struct({
          kind: Schema.optional(Schema.String),
          work: Schema.optional(Schema.String),
          taskIds: Schema.optional(Schema.Array(Schema.String)),
          childThreadId: Schema.optional(Schema.String),
          workflowId: Schema.optional(Schema.String),
        });
        const FutureNotification = OrchestrationV2Notification.mapFields((fields) => ({
          ...fields,
          source: FutureNotificationSourceWire,
        }));
        const futureNotification = {
          source: { kind: "workflow", workflowId: "wf-1" },
          outcome: "completed" as const,
          summary: "Workflow finished",
        };
        const binaryNotification = yield* binaryTranscode(
          FutureNotification,
          OrchestrationV2Notification,
          futureNotification,
        );
        const jsonNotification = yield* jsonTranscode(
          FutureNotification,
          OrchestrationV2Notification,
          futureNotification,
        );
        expect(binaryNotification.source).toEqual({ kind: "background_task" });
        expect(binaryNotification).toEqual(jsonNotification);

        const knownNotification = yield* binaryTranscode(
          FutureNotification,
          OrchestrationV2Notification,
          {
            source: { kind: "delegated_task", taskIds: [nodeId] },
            outcome: "completed",
            summary: "Delegated task finished",
          },
        );
        expect(knownNotification.source).toEqual({ kind: "delegated_task", taskIds: [nodeId] });

        const brokenNotificationExit = yield* Effect.exit(
          binaryTranscode(FutureNotification, OrchestrationV2Notification, {
            source: { kind: "delegated_task" },
            outcome: "completed",
            summary: "Broken delegated task",
          }),
        );
        expect(Exit.isFailure(brokenNotificationExit)).toBe(true);
      }).pipe(Effect.provide(layerSocketSchemaBinary)),
  );
});
