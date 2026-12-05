import {
  AuthSessionId,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadTranscript,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import * as OrchestrationHttp from "./http.ts";
import { OrchestratorProjectionError } from "./Orchestrator.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  encodeThreadHistoryCursor,
  THREAD_HISTORY_DETACH_MIN_ROWS,
} from "./threadHistoryPaging.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

class TranscriptTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.orchestration,
) {}
const decodeTranscript = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadTranscript),
);

const now = DateTime.makeUnsafe("2026-09-29T00:00:00.000Z");
const environmentId = EnvironmentId.make("source-بيئة");
const output = "Full tool output. ".repeat(4_000);
const thread = Schema.decodeSync(OrchestrationV2AppThread)({
  id: "source-thread",
  projectId: "source-project",
  title: "Source 界\nconversation",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: "source-thread", parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});
const items = Schema.decodeUnknownSync(Schema.Array(OrchestrationV2TurnItem))(
  Array.from({ length: 200 }, (_, position) => ({
    id: `item-${position}`,
    threadId: "source-thread",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: position,
    type: "command_execution",
    status: "completed",
    title: "Read notes",
    input: "cat notes.md",
    output: position === 0 ? output : "Done",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  })),
);

const rolledBackRun = Schema.decodeSync(OrchestrationV2Run)({
  id: "run:rolled-back",
  threadId: "source-thread",
  ordinal: 1,
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: "message:rolled-back",
  rootNodeId: null,
  activeAttemptId: null,
  status: "rolled_back",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
});

// Serves the orchestration HTTP routes over real stores; `allowed` gates the read scope.
const serveOrchestrationHttp = (
  allowed: () => boolean,
  getThreadSnapshot?: ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshot"],
) =>
  Effect.gen(function* () {
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-transcript" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false },
    );
    const services = yield* Layer.build(
      Layer.mergeAll(
        runtime,
        ThreadManagementService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(runtime, CommandReceiptStore.layer, ServerSettings.layerTest({})),
          ),
        ),
        OrchestrationEventStore.layer,
        ProjectStore.layer,
      ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    );
    const eventSink = Context.get(services, EventSinkV2);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("create-source"),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        },
      ],
    });
    const routes = HttpApiBuilder.layer(TranscriptTestApi).pipe(
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          Effect.suspend(() =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test-session"),
                subject: "test",
                method: "bearer-access-token",
                scopes: new Set<AuthEnvironmentScope>(allowed() ? ["orchestration:read"] : []),
              }),
            ),
          ),
        ),
      ),
      Layer.provide(
        Layer.succeedContext(
          getThreadSnapshot === undefined
            ? services
            : Context.add(services, ThreadManagementService.ThreadManagementService, {
                ...Context.get(services, ThreadManagementService.ThreadManagementService),
                getThreadSnapshot,
              }),
        ),
      ),
      Layer.provide(Layer.mock(ProjectEnrichmentService)({})),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    return { services, eventSink, handler };
  });

it.effect("exports full history with size, scope, and missing-thread checks", () =>
  Effect.gen(function* () {
    let allowed = true;
    const { services, eventSink, handler } = yield* serveOrchestrationHttp(() => allowed);
    const read = (threadId: ThreadId) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost/api/orchestration/threads/${threadId}/transcript`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        ),
      );

    const readTranscriptError = Context.get(
      services,
      ThreadManagementService.ThreadManagementService,
    )
      .getThreadTranscript(thread.id)
      .pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        Effect.flip,
      );

    const emptyResponse = yield* read(thread.id);
    expect(emptyResponse.status).toBe(200);
    expect(
      (yield* decodeTranscript(yield* Effect.promise(() => emptyResponse.json()))).items,
    ).toEqual([]);
    yield* eventSink.write({
      events: items.map((item) => ({
        id: EventId.make(`create-${item.id}`),
        type: "turn-item.updated" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: item,
      })),
    });

    const response = yield* read(thread.id);
    expect(response.status).toBe(200);
    const transcript = yield* decodeTranscript(yield* Effect.promise(() => response.json()));
    expect(transcript.items).toHaveLength(200);
    expect(transcript.items[0]?.item).toMatchObject({ output });
    expect(transcript.items[0]?.visibility).toBe("local");
    expect(transcript.items[199]?.position).toBe(199);

    const emptyOutputRows = transcript.items.map((row, position) =>
      position === 0 ? { ...row, item: { ...row.item, output: "" } } : row,
    );
    const header = threadTranscriptHeader(environmentId, transcript);
    const baseSize =
      Buffer.byteLength(header, "utf8") +
      emptyOutputRows.reduce(
        (size, row) => size + Buffer.byteLength(`${JSON.stringify(row)}\n`, "utf8"),
        0,
      );
    const boundaryOutput = "界" + "x".repeat(PROVIDER_SEND_TURN_MAX_FILE_BYTES - baseSize - 3);
    for (const [suffix, expectedStatus] of [
      ["", 200],
      ["x", 400],
    ] as const) {
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`boundary-${expectedStatus}`),
            type: "turn-item.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: {
              ...items.find((item) => item.type === "command_execution")!,
              output: boundaryOutput + suffix,
            },
          },
        ],
      });
      const response = yield* read(thread.id);
      expect(response.status).toBe(expectedStatus);
      if (expectedStatus === 200) continue;
      expect(yield* readTranscriptError).toBeInstanceOf(
        ThreadManagementService.ThreadTranscriptTooLargeError,
      );
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        _tag: "EnvironmentRequestInvalidError",
        reason: "thread_transcript_too_large",
      });
    }

    const sql = Context.get(services, SqlClient.SqlClient);
    const commandItemId = items.find((item) => item.type === "command_execution")!.id;
    const setCommandPayload = (payload: Statement.Fragment) => sql`
      UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload}
      WHERE turn_item_id = ${commandItemId}
    `;
    const fill = (bytes: number) => sql`printf('%.*c', ${bytes}, 'x')`;
    // Stored bytes the export drops do not count, and neither does a row SQLite cannot parse:
    // only what the export keeps can reject it.
    yield* setCommandPayload(sql`json_set(
      payload_json, '$.output', 'x',
      '$.droppedLegacyField', ${fill(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)}
    )`);
    expect((yield* read(thread.id)).status).toBe(200);
    const deepField = sql`'"droppedDeepField":' || printf('%.*c', 1001, '[') || printf('%.*c', 1001, ']') || ','`;
    yield* setCommandPayload(
      sql`replace(payload_json, '"droppedLegacyField":', ${deepField} || '"droppedLegacyField":')`,
    );
    expect((yield* read(thread.id)).status).toBe(200);
    // Tool output over the limit rejects the export, here as the content array a dynamic tool
    // stores. Its only read is the size.
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool'
      WHERE turn_item_id = ${commandItemId}
    `;
    yield* setCommandPayload(sql`json_set(
      replace(payload_json, ${deepField}, ''), '$.type', 'dynamic_tool', '$.toolName', NULL,
      '$.output',
      json_array(json_object('type', 'text', 'text', ${fill(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)}))
    )`);
    const reads: Array<string> = [];
    expect(
      yield* readTranscriptError.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          reads.push(statement.compile()[0]);
          return Effect.succeed(statement);
        }),
      ),
    ).toBeInstanceOf(ThreadManagementService.ThreadTranscriptTooLargeError);
    expect(reads).toEqual([expect.stringContaining("octet_length(payload_json)")]);
    expect((yield* read(thread.id)).status).toBe(400);
    // The export leaves a rolled back run out, so its output cannot reject it.
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("create-rolled-back-run"),
          type: "run.created",
          threadId: thread.id,
          occurredAt: now,
          payload: rolledBackRun,
        },
      ],
    });
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items SET run_id = ${rolledBackRun.id}
      WHERE turn_item_id = ${commandItemId}
    `;
    yield* setCommandPayload(sql`json_set(payload_json, '$.runId', ${rolledBackRun.id})`);
    const withoutRolledBackRun = yield* read(thread.id);
    expect(withoutRolledBackRun.status).toBe(200);
    expect(
      (yield* decodeTranscript(yield* Effect.promise(() => withoutRolledBackRun.json()))).items,
    ).toHaveLength(199);

    expect((yield* read(ThreadId.make("missing"))).status).toBe(404);
    allowed = false;
    expect((yield* read(thread.id)).status).toBe(403);
  }),
);

const decodeThreadSnapshot = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadDetailSnapshot),
);

it.effect("streams the full snapshot with the endpoint's errors", () =>
  Effect.gen(function* () {
    const { services, eventSink, handler } = yield* serveOrchestrationHttp(() => true);
    yield* eventSink.write({
      events: items.map((item) => ({
        id: EventId.make(`create-${item.id}`),
        type: "turn-item.updated" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: item,
      })),
    });
    const read = (serve: typeof handler, threadId: ThreadId) =>
      Effect.promise(() =>
        serve(
          new Request(`http://localhost/api/orchestration/threads/${threadId}`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        ),
      );
    const snapshot = yield* Context.get(
      services,
      ThreadManagementService.ThreadManagementService,
    ).getThreadSnapshot(thread.id);

    const response = yield* read(handler, thread.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    const body = decodeThreadSnapshot(yield* Effect.promise(() => response.json()));
    expect(body.snapshotSequence).toBe(snapshot.snapshotSequence);
    expect(body.projection.turnItems).toHaveLength(snapshot.projection.turnItems.length);

    const missing = yield* read(handler, ThreadId.make("missing"));
    expect(missing.status).toBe(404);
    expect(yield* Effect.promise(() => missing.json())).toMatchObject({
      _tag: "EnvironmentResourceNotFoundError",
      reason: "thread_not_found",
    });
    const failing = yield* serveOrchestrationHttp(
      () => true,
      (threadId) =>
        Effect.fail(new OrchestratorProjectionError({ threadId, cause: new Error("disk I/O") })),
    );
    const failed = yield* read(failing.handler, thread.id);
    expect(failed.status).toBe(500);
    expect(yield* Effect.promise(() => failed.json())).toMatchObject({
      _tag: "EnvironmentInternalError",
      reason: "orchestration_thread_snapshot_failed",
    });
    // A projection its schema rejects is an empty 500, as a failed response encoding is.
    const [first, ...rest] = snapshot.projection.turnItems;
    const unencodable = yield* serveOrchestrationHttp(
      () => true,
      () =>
        Effect.succeed({
          ...snapshot,
          projection: {
            ...snapshot.projection,
            turnItems: [
              { ...first!, status: "unknown" } as unknown as OrchestrationV2TurnItem,
              ...rest,
            ],
          },
        }),
    );
    const rejected = yield* read(unencodable.handler, thread.id);
    expect(rejected.status).toBe(500);
    expect(yield* Effect.promise(() => rejected.text())).toBe("");
  }),
);

it.effect("leaves older settled threads out of the HTTP shell only when asked", () =>
  Effect.gen(function* () {
    const { eventSink, handler } = yield* serveOrchestrationHttp(() => true);
    yield* eventSink.write({
      events: Array.from({ length: 26 }, (_, index) => {
        const id = ThreadId.make(`settled-${index}`);
        return {
          id: EventId.make(`create-${id}`),
          type: "thread.created" as const,
          threadId: id,
          occurredAt: now,
          payload: {
            ...thread,
            id,
            lineage: { ...thread.lineage, rootThreadId: id },
            settledOverride: "settled" as const,
            settledAt: DateTime.makeUnsafe(Date.UTC(2026, 8, 1 + index)),
          },
        };
      }),
    });
    const shell = (query: string) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost/api/orchestration/shell${query}`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        );
        return (await response.json()) as {
          readonly snapshotSequence: number;
          readonly projectIdentities?: string;
          readonly threads: ReadonlyArray<{ readonly id: string }>;
          readonly olderSettled?: { readonly counts: ReadonlyArray<unknown> };
        };
      });

    const full = yield* shell("");
    expect(full.threads).toHaveLength(27);
    expect(full.olderSettled).toBeUndefined();
    const cut = yield* shell("?omitOlderSettled=1");
    expect(cut.threads.map((row) => row.id).toSorted()).toEqual(
      [thread.id, ...Array.from({ length: 25 }, (_, index) => `settled-${index + 1}`)].toSorted(),
    );
    expect(cut.olderSettled?.counts).toEqual([{ projectId: thread.projectId, count: 1 }]);

    // A client that holds rows the socket can replay from keeps them; any other cursor reloads.
    expect(full.projectIdentities).toBeTypeOf("string");
    expect(yield* shell(`?resumeFrom=${full.snapshotSequence}`)).toEqual({ resumable: true });
    expect(yield* shell(`?resumeFrom=${full.snapshotSequence - 1}`)).toEqual({ resumable: true });
    for (const cursor of [full.snapshotSequence + 1, "x"]) {
      expect((yield* shell(`?omitOlderSettled=1&resumeFrom=${cursor}`)).threads).toHaveLength(26);
    }
  }),
);

it.effect(
  "gates turn deferral behind additive deferWork=1&deferTurns=1 for old/new client compatibility",
  () =>
    Effect.gen(function* () {
      const { eventSink, handler } = yield* serveOrchestrationHttp(() => true);
      const driver = ProviderDriverKind.make("codex");
      const runId = "run:compat-turn" as OrchestrationV2Run["id"];
      const nodeId = "node:compat-turn" as never;
      const promptMsgId = "msg:compat-prompt" as never;
      const midMsgId = "msg:compat-mid" as never;
      const finalMsgId = "msg:compat-final" as never;
      const events: Parameters<typeof eventSink.write>[0]["events"] = [
        {
          id: EventId.make("compat-run"),
          type: "run.created",
          threadId: thread.id,
          runId,
          nodeId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: thread.id,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: promptMsgId,
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make("compat-prompt"),
          type: "turn-item.updated",
          threadId: thread.id,
          runId,
          nodeId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            id: "item:compat:u" as never,
            type: "user_message",
            threadId: thread.id,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            createdBy: "user",
            creationSource: "web",
            messageId: promptMsgId,
            inputIntent: "turn_start",
            text: "Do work",
            attachments: [],
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
        ...Array.from({ length: 80 }, (_, index) => ({
          id: EventId.make(`compat-work-a-${index}`),
          type: "turn-item.updated" as const,
          threadId: thread.id,
          runId,
          nodeId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            id: `item:compat:wa:${index}` as never,
            type: "command_execution" as const,
            threadId: thread.id,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2 + index,
            status: "completed" as const,
            title: `step ${index}`,
            input: `echo ${index}`,
            output: "ok",
            exitCode: 0,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        })),
        {
          id: EventId.make("compat-mid"),
          type: "turn-item.updated",
          threadId: thread.id,
          runId,
          nodeId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            id: "item:compat:mid" as never,
            type: "assistant_message",
            threadId: thread.id,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 82,
            status: "completed",
            title: null,
            messageId: midMsgId,
            text: "Mid-turn progress update",
            streaming: false,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
        ...Array.from({ length: 80 }, (_, index) => ({
          id: EventId.make(`compat-work-b-${index}`),
          type: "turn-item.updated" as const,
          threadId: thread.id,
          runId,
          nodeId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            id: `item:compat:wb:${index}` as never,
            type: "command_execution" as const,
            threadId: thread.id,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 83 + index,
            status: "completed" as const,
            title: `step b ${index}`,
            input: `echo b ${index}`,
            output: "ok",
            exitCode: 0,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        })),
        {
          id: EventId.make("compat-final"),
          type: "turn-item.updated",
          threadId: thread.id,
          runId,
          nodeId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            id: "item:compat:final" as never,
            type: "assistant_message",
            threadId: thread.id,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 163,
            status: "completed",
            title: null,
            messageId: finalMsgId,
            text: "All done.",
            streaming: false,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ];
      yield* eventSink.write({ events });

      const bounded = (query: string) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request(`http://localhost/api/orchestration/threads/${thread.id}/bounded${query}`, {
              headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
            }),
          );
          expect(response.status).toBe(200);
          return (await response.json()) as {
            readonly projection: {
              readonly visibleTurnItems: ReadonlyArray<{
                readonly sourceItemId: string;
                readonly item: { readonly deferredWork?: { readonly deferredTurn?: true } };
              }>;
            };
          };
        });

      // Old client (deferWork=1 only): defers work items, keeps mid-turn reply inline, no deferredTurn.
      const workOnly = yield* bounded("?deferWork=1");
      expect(
        workOnly.projection.visibleTurnItems.some((r) => r.sourceItemId === "item:compat:mid"),
      ).toBe(true);
      const workOnlyAnchor = workOnly.projection.visibleTurnItems.find(
        (r) => r.item.deferredWork !== undefined,
      );
      expect(workOnlyAnchor?.item.deferredWork).toBeDefined();
      expect(workOnlyAnchor?.item.deferredWork?.deferredTurn).toBeUndefined();

      // New client (deferWork=1&deferTurns=1): defers work + mid-turn reply with deferredTurn=true.
      const turnDefer = yield* bounded("?deferWork=1&deferTurns=1");
      expect(
        turnDefer.projection.visibleTurnItems.some((r) => r.sourceItemId === "item:compat:mid"),
      ).toBe(false);
      const turnAnchor = turnDefer.projection.visibleTurnItems.find(
        (r) => r.item.deferredWork !== undefined,
      );
      expect(turnAnchor?.item.deferredWork?.deferredTurn).toBe(true);

      // Without deferWork=1, deferTurns=1 alone does not defer.
      const turnsAlone = yield* bounded("?deferTurns=1");
      expect(
        turnsAlone.projection.visibleTurnItems.some((r) => r.item.deferredWork !== undefined),
      ).toBe(false);

      const historyCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: thread.id,
        sourceItemId: "item:compat:final",
        position: 162,
        ordinal: 163,
      });
      const historyPage = (query: string, cursor = historyCursor) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request(
              `http://localhost/api/orchestration/threads/${thread.id}/history?cursor=${encodeURIComponent(cursor)}${query}`,
              {
                headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
              },
            ),
          );
          expect(response.status).toBe(200);
          return (await response.json()) as {
            readonly detached?: true;
            readonly items: ReadonlyArray<{
              readonly sourceItemId: string;
              readonly item: {
                readonly runId?: string | null;
                readonly deferredWork?: { readonly deferredTurn?: true };
              };
            }>;
          };
        });

      // Conversation history must use work-only folding even when deferTurns=1 (and detach=1) are set,
      // because the conversation filter strips command anchors needed to expand deferred replies.
      for (const extra of ["", "&detach=1"]) {
        const conversation = yield* historyPage(
          `&view=conversation&deferWork=1&deferTurns=1${extra}`,
        );
        expect(conversation.items.some((r) => r.sourceItemId === "item:compat:mid")).toBe(true);
        expect(conversation.items.some((r) => r.item.deferredWork !== undefined)).toBe(false);

        const activity = yield* historyPage(`&deferWork=1&deferTurns=1${extra}`);
        expect(activity.items.some((r) => r.sourceItemId === "item:compat:mid")).toBe(false);
        const activityAnchor = activity.items.find((r) => r.item.deferredWork !== undefined);
        expect(activityAnchor?.item.deferredWork?.deferredTurn).toBe(true);
      }

      // Detached conversation history (throughEntryId past THREAD_HISTORY_DETACH_MIN_ROWS)
      // must also stay work-only so intermediate replies are not dropped behind stripped anchors.
      const tailRunId = "run:compat-detached-tail" as OrchestrationV2Run["id"];
      const tailNodeId = "node:compat-detached-tail" as never;
      const tailPromptMsgId = "msg:compat-detached-tail-prompt" as never;
      const tailFinalMsgId = "msg:compat-detached-tail-final" as never;
      const detachedGapRows = THREAD_HISTORY_DETACH_MIN_ROWS + 20;
      const tailBaseOrdinal = 164;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("compat-detached-tail-run"),
            type: "run.created",
            threadId: thread.id,
            runId: tailRunId,
            nodeId: tailNodeId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: {
              id: tailRunId,
              threadId: thread.id,
              ordinal: 2,
              providerInstanceId: thread.providerInstanceId,
              modelSelection: thread.modelSelection,
              providerThreadId: null,
              userMessageId: tailPromptMsgId,
              rootNodeId: tailNodeId,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("compat-detached-tail-prompt"),
            type: "turn-item.updated",
            threadId: thread.id,
            runId: tailRunId,
            nodeId: tailNodeId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: {
              id: "item:compat:tail-u" as never,
              type: "user_message",
              threadId: thread.id,
              runId: tailRunId,
              nodeId: tailNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: tailBaseOrdinal,
              status: "completed",
              title: null,
              createdBy: "user",
              creationSource: "web",
              messageId: tailPromptMsgId,
              inputIntent: "turn_start",
              text: "Later work",
              attachments: [],
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          ...Array.from({ length: detachedGapRows }, (_, index) => ({
            id: EventId.make(`compat-detached-tail-w-${index}`),
            type: "turn-item.updated" as const,
            threadId: thread.id,
            runId: tailRunId,
            nodeId: tailNodeId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: {
              id: `item:compat:tail-w:${index}` as never,
              type: "command_execution" as const,
              threadId: thread.id,
              runId: tailRunId,
              nodeId: tailNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: tailBaseOrdinal + 1 + index,
              status: "completed" as const,
              title: `later step ${index}`,
              input: `echo later ${index}`,
              output: "ok",
              exitCode: 0,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          })),
          {
            id: EventId.make("compat-detached-tail-final"),
            type: "turn-item.updated",
            threadId: thread.id,
            runId: tailRunId,
            nodeId: tailNodeId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: {
              id: "item:compat:tail-final" as never,
              type: "assistant_message",
              threadId: thread.id,
              runId: tailRunId,
              nodeId: tailNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: tailBaseOrdinal + 1 + detachedGapRows,
              status: "completed",
              title: null,
              messageId: tailFinalMsgId,
              text: "Later done.",
              streaming: false,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      const detachedCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: thread.id,
        sourceItemId: "item:compat:tail-final",
        position: tailBaseOrdinal + detachedGapRows,
        ordinal: tailBaseOrdinal + 1 + detachedGapRows,
      });
      const detachedQuery = `&deferWork=1&deferTurns=1&detach=1&throughEntryId=${encodeURIComponent(promptMsgId)}`;
      const detachedConversation = yield* historyPage(
        `&view=conversation${detachedQuery}`,
        detachedCursor,
      );
      expect(detachedConversation.detached).toBe(true);
      expect(detachedConversation.items.some((r) => r.sourceItemId === "item:compat:mid")).toBe(
        true,
      );
      expect(detachedConversation.items.some((r) => r.item.deferredWork !== undefined)).toBe(false);

      const detachedActivity = yield* historyPage(detachedQuery, detachedCursor);
      expect(detachedActivity.detached).toBe(true);
      expect(detachedActivity.items.some((r) => r.sourceItemId === "item:compat:mid")).toBe(false);
      const detachedActivityAnchor = detachedActivity.items.find(
        (r) => r.item.runId === runId && r.item.deferredWork !== undefined,
      );
      expect(detachedActivityAnchor?.item.deferredWork?.deferredTurn).toBe(true);
    }),
);
