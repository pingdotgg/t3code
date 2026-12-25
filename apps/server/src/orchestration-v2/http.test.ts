import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadTranscript,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { restoreHistoryPageBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import {
  type ProjectEnrichmentChange,
  ProjectEnrichmentService,
} from "../project/ProjectEnrichmentService.ts";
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
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

class TranscriptTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.orchestration,
) {}
const decodeTranscript = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadTranscript),
);
const decodeShellHttp = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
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
      Layer.provide(
        Layer.effect(
          ProjectEnrichmentService,
          Effect.gen(function* () {
            const changes = yield* PubSub.unbounded<ProjectEnrichmentChange>();
            const empty = {
              repositoryIdentity: null,
              faviconPath: null,
              repositoryIdentityResolved: false,
            };
            return ProjectEnrichmentService.of({
              peek: () => Effect.succeed(empty),
              request: () => Effect.void,
              getAvailable: () => Effect.succeed(empty),
              readRepositoryIdentity: () => Effect.succeed(null),
              invalidate: () => Effect.void,
              refreshRepositoryIdentity: () => Effect.void,
              subscribeChanges: PubSub.subscribe(changes),
            });
          }),
        ),
      ),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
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

    const readText = (query: string) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost/api/orchestration/shell${query}`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        );
        expect(response.status).toBe(200);
        return await response.text();
      });
    const plainText = yield* readText("?omitOlderSettled=1");
    const compactText = yield* readText("?omitOlderSettled=1&compactShell=1&compactIds=1");
    const plainJson = JSON.parse(plainText) as Record<string, unknown>;
    const compactJson = JSON.parse(compactText) as Record<string, unknown>;
    expect(plainJson.compactShell).toBeUndefined();
    expect(plainJson.ids).toBeUndefined();
    expect(compactJson.compactShell).toBe(true);
    expect(Array.isArray(compactJson.ids)).toBe(true);
    expect(compactText.length).toBeLessThanOrEqual(plainText.length * 0.4);
    expect(yield* decodeShellHttp(compactJson)).toEqual(yield* decodeShellHttp(plainJson));
  }),
);

const decodeTurnItemSync = Schema.decodeUnknownSync(OrchestrationV2TurnItem);
const decodeBoundedThreadSnapshot = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);

it.effect("returns weak ETag and 304 Not Modified for unchanged bounded thread snapshots", () =>
  Effect.gen(function* () {
    let allowed = true;
    const { eventSink, handler } = yield* serveOrchestrationHttp(() => allowed);
    yield* eventSink.write({
      events: items.slice(0, 3).map((item) => ({
        id: EventId.make(`bounded-create-${item.id}`),
        type: "turn-item.updated" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: item,
      })),
    });

    const readBounded = (query: string, headers?: Record<string, string>) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost/api/orchestration/threads/${thread.id}/bounded${query}`, {
            headers: {
              [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
              ...headers,
            },
          }),
        ),
      );

    const query = "?compactTurnItems=1&dedupeBodies=1&compactIds=1";
    const initial = yield* readBounded(query);
    expect(initial.status).toBe(200);
    expect(initial.headers.get("content-type")).toBe("application/json");
    expect(initial.headers.get("cache-control")).toBe("private, no-cache");
    const etag = initial.headers.get("etag");
    expect(etag).toMatch(/^W\/"tbs-[0-9a-f]{32}"$/);
    const initialRaw = yield* Effect.promise(() => initial.json());
    expect(initialRaw).toHaveProperty("ids");
    const initialBody = decodeBoundedThreadSnapshot(initialRaw);
    expect(initialBody.turnItemsOmitLocalVisible).toBe(true);
    expect(initialBody.projection.visibleTurnItems).toHaveLength(3);

    for (const ifNoneMatch of [etag!, etag!.replace(/^W\//, ""), `"other", ${etag!}`, "*"]) {
      const unchanged = yield* readBounded(query, { "if-none-match": ifNoneMatch });
      expect(unchanged.status).toBe(304);
      expect(unchanged.headers.get("etag")).toBe(etag);
      expect(unchanged.headers.get("cache-control")).toBe("private, no-cache");
      expect(unchanged.headers.get("vary")).toBe("Accept-Encoding");
      expect(yield* Effect.promise(() => unchanged.text())).toBe("");
    }

    // Different query flags produce a distinct representation and ETag.
    const differentFlags = yield* readBounded("?compactTurnItems=1", { "if-none-match": etag! });
    expect(differentFlags.status).toBe(200);
    expect(differentFlags.headers.get("etag")).not.toBe(etag);

    // Writing a new event advances snapshotSequence and invalidates the previous ETag.
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("bounded-create-next"),
          type: "turn-item.updated" as const,
          threadId: thread.id,
          occurredAt: now,
          payload: items[3]!,
        },
      ],
    });
    const updated = yield* readBounded(query, { "if-none-match": etag! });
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).not.toBe(etag);
    const updatedBody = decodeBoundedThreadSnapshot(yield* Effect.promise(() => updated.json()));
    expect(updatedBody.snapshotSequence).toBeGreaterThan(initialBody.snapshotSequence);

    // Authorization still gates before returning 304.
    allowed = false;
    const forbidden = yield* readBounded(query, {
      "if-none-match": updated.headers.get("etag")!,
    });
    expect(forbidden.status).toBe(403);
  }),
);

it.effect("answers a first look for each named thread in one response", () =>
  Effect.gen(function* () {
    let allowed = true;
    const { eventSink, handler } = yield* serveOrchestrationHttp(() => allowed);
    const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 30, 0, minute));
    const base = { nodeId: null, providerThreadId: null, providerTurnId: null } as const;
    const seed = (
      id: string,
      finishedAt: number | null,
      turns: number,
      overrides: Partial<typeof thread> = {},
    ) => {
      const threadId = ThreadId.make(id);
      const updatedAt = at(finishedAt ?? 9);
      const event = { threadId, occurredAt: updatedAt };
      const seeded = {
        ...thread,
        lineage: { ...thread.lineage, rootThreadId: threadId },
        ...overrides,
        id: threadId,
        updatedAt,
      };
      return [
        {
          ...event,
          id: EventId.make(`${id}:created`),
          type: "thread.created" as const,
          payload: seeded,
        },
        ...Array.from({ length: turns }, (_, turn) => {
          const runId = RunId.make(`${id}:run:${turn}`);
          const running = finishedAt === null && turn === turns - 1;
          const item = (index: number, fields: object) => {
            const ordinal = turn * 10 + index;
            return {
              ...event,
              id: EventId.make(`${id}:item:${ordinal}`),
              type: "turn-item.updated" as const,
              payload: decodeTurnItemSync({
                ...base,
                id: `${id}:item:${ordinal}`,
                threadId,
                runId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal,
                status: "completed",
                title: null,
                startedAt: updatedAt,
                completedAt: updatedAt,
                updatedAt,
                ...fields,
              }),
            };
          };
          return [
            {
              ...event,
              id: EventId.make(`${runId}:created`),
              type: "run.created" as const,
              payload: {
                ...rolledBackRun,
                id: runId,
                threadId,
                ordinal: turn + 1,
                userMessageId: MessageId.make(`${runId}:prompt`),
                status: running ? ("running" as const) : ("completed" as const),
                completedAt: running ? null : updatedAt,
              },
            },
            item(0, {
              type: "user_message",
              messageId: `${runId}:prompt`,
              inputIntent: "turn_start",
              text: `Prompt ${turn}`,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            }),
            ...[1, 2, 3].map((index) =>
              item(index, { type: "command_execution", input: "cat notes.md", output: "Done" }),
            ),
            item(4, {
              type: "assistant_message",
              messageId: `${runId}:reply`,
              text: `Reply ${turn}. ${"word ".repeat(400)}`,
              streaming: false,
            }),
          ];
        }).flat(),
      ];
    };
    yield* eventSink.write({
      events: [
        ...seed("finished-last", 30, 9),
        ...seed("finished-fork", 20, 1, {
          forkedFrom: {
            type: "run",
            threadId: ThreadId.make("finished-last"),
            runId: RunId.make("finished-last:run:8"),
          },
        }),
        ...seed("asking", null, 2),
        {
          id: EventId.make("asking:question"),
          type: "runtime-request.updated",
          threadId: ThreadId.make("asking"),
          occurredAt: at(9),
          payload: {
            id: RuntimeRequestId.make("asking:question"),
            nodeId: NodeId.make("asking:node"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("asking:session"),
            },
            createdAt: at(9),
            resolvedAt: null,
          },
        },
        // Follow-ups the user queued behind the run that asks. They have no row yet.
        ...[1, 2].flatMap((index) => {
          const threadId = ThreadId.make("asking");
          const runId = RunId.make(`asking:queued:${index}`);
          const messageId = MessageId.make(`${runId}:prompt`);
          const event = { threadId, occurredAt: at(9) };
          return [
            {
              ...event,
              id: EventId.make(`${runId}:message`),
              type: "message.updated" as const,
              payload: {
                id: messageId,
                threadId,
                runId,
                nodeId: null,
                role: "user" as const,
                text: `Follow-up ${index}`,
                attachments: [],
                streaming: false,
                createdBy: "user" as const,
                creationSource: "web" as const,
                createdAt: at(9),
                updatedAt: at(9),
              },
            },
            {
              ...event,
              id: EventId.make(`${runId}:created`),
              type: "run.created" as const,
              payload: {
                ...rolledBackRun,
                id: runId,
                threadId,
                ordinal: 2 + index,
                userMessageId: messageId,
                status: "queued" as const,
                startedAt: null,
                completedAt: null,
              },
            },
          ];
        }),
      ],
    });

    const request = Effect.promise(() =>
      handler(
        new Request(
          "http://localhost/api/orchestration/first-looks?threadIds=finished-last&threadIds=missing&threadIds=finished-fork&threadIds=asking",
          { headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT } },
        ),
      ),
    );
    const response = yield* request;
    expect(response.status).toBe(200);
    const body = (yield* Effect.promise(() => response.json())) as { looks: Array<unknown> };
    const looks = body.looks.map((look) => decodeBoundedThreadSnapshot(look));
    expect(looks.map((look) => look.projection.thread.id)).toEqual([
      "finished-last",
      "finished-fork",
      "asking",
    ]);
    // Without it a saved copy from before a restored backup would keep a look out.
    expect(looks.every((look) => look.eventLogId !== undefined)).toBe(true);
    const asking = looks[2]!.projection;
    expect(asking.runs.filter((run) => run.status === "queued")).toHaveLength(2);
    expect(asking.messages.map((message) => message.text)).toEqual(
      expect.arrayContaining(["Follow-up 1", "Follow-up 2"]),
    );
    expect(asking.runtimeRequests.map((request) => request.id)).toEqual(["asking:question"]);

    const [last, fork] = looks;
    const rows = last!.projection.visibleTurnItems.map((row) => row.item);
    // Whole turns from the end, each one its prompt, one header for its work, and its reply.
    expect(rows.slice(-3).map((item) => [item.type, item.deferredWork?.itemCount])).toEqual([
      ["user_message", undefined],
      ["command_execution", 3],
      ["assistant_message", undefined],
    ]);
    expect(rows.at(-1)).toMatchObject({ text: expect.stringContaining("Reply 8.") });
    expect(rows.length).toBeLessThan(9 * 3);
    expect(last!.hasMoreHistory).toBe(true);
    expect(last!.historyCursor).not.toBeNull();
    expect(last!.projection.runs.length).toBeLessThan(9);
    // The turns a fork inherits fold like its own.
    const inherited = fork!.projection.visibleTurnItems.filter(
      (row) => row.visibility === "inherited",
    );
    expect(
      inherited.slice(-3).map((row) => [row.item.type, row.item.deferredWork?.itemCount]),
    ).toEqual([
      ["user_message", undefined],
      ["command_execution", 3],
      ["assistant_message", undefined],
    ]);

    allowed = false;
    expect((yield* request).status).toBe(403);
  }),
);

const decodeHistoryPage = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);

it.effect(
  "compacts item bodies on /bounded and /history only when opted in and serves full detail on getTurnItem",
  () =>
    Effect.gen(function* () {
      const { services, eventSink, handler } = yield* serveOrchestrationHttp(() => true);
      const fullReasoning = "Detailed settled reasoning trace across paragraphs.\n".repeat(12);
      const fullPrompt = "Deeply inspect all subagent findings in the repo. ".repeat(14);
      const fullResult = "Subagent completed inspection with detailed notes. ".repeat(14);
      const checkpointFiles = [
        { path: "src/one.ts", kind: "modified", additions: 14, deletions: 3 },
        { path: "src/two.ts", kind: "added", additions: 21, deletions: 0 },
      ];
      const oldSubagentId = NodeId.make("node:old-subagent");
      const newSubagentId = NodeId.make("node:new-subagent");
      const oldCheckpointId = CheckpointId.make("checkpoint:old");
      const newCheckpointId = CheckpointId.make("checkpoint:new");
      const scopeId = CheckpointScopeId.make("scope:http-compact");
      const baseFields = {
        threadId: thread.id,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const makeSubagentRecord = (id: NodeId) => ({
        id,
        threadId: thread.id,
        runId: null,
        parentNodeId: NodeId.make("node:root"),
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: fullPrompt,
        title: "Audit repo",
        model: null,
        status: "completed" as const,
        result: fullResult,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const makeSubagentTurnItem = (id: string, ordinal: number, subagentId: NodeId) =>
        ({
          ...baseFields,
          id: TurnItemId.make(id),
          ordinal,
          type: "subagent" as const,
          subagentId,
          origin: "app_owned" as const,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: null,
          title: "Audit repo",
          prompt: fullPrompt,
          result: fullResult,
        }) satisfies OrchestrationV2TurnItem;
      const makeCheckpointItem = (id: string, ordinal: number, checkpointId: CheckpointId) =>
        ({
          ...baseFields,
          id: TurnItemId.make(id),
          ordinal,
          type: "checkpoint" as const,
          checkpointId,
          scopeId,
          files: checkpointFiles,
        }) satisfies OrchestrationV2TurnItem;
      const makeReasoningItem = (
        id: string,
        ordinal: number,
        running = false,
      ): OrchestrationV2TurnItem => ({
        ...baseFields,
        id: TurnItemId.make(id),
        ordinal,
        type: "reasoning",
        status: running ? "running" : "completed",
        completedAt: running ? null : now,
        text: fullReasoning,
        streaming: running,
      });
      const fillerItems = Array.from({ length: 80 }, (_, index) => ({
        ...baseFields,
        id: TurnItemId.make(`filler-${index}`),
        ordinal: 10 + index,
        type: "command_execution" as const,
        title: `Command ${index}`,
        input: `echo ${index}`,
        output: "ok",
      })) satisfies ReadonlyArray<OrchestrationV2TurnItem>;

      const oldReasoning = makeReasoningItem("old-reasoning", 1);
      const oldSubagentItem = makeSubagentTurnItem("old-subagent", 2, oldSubagentId);
      const oldCheckpointItem = makeCheckpointItem("old-checkpoint", 3, oldCheckpointId);
      const recentReasoning = makeReasoningItem("recent-reasoning", 100);
      const liveReasoning = makeReasoningItem("live-reasoning", 101, true);
      const recentSubagentItem = makeSubagentTurnItem("recent-subagent", 102, newSubagentId);
      const recentCheckpointItem = makeCheckpointItem("recent-checkpoint", 103, newCheckpointId);

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("subagent-old"),
            type: "subagent.updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: makeSubagentRecord(oldSubagentId),
          },
          {
            id: EventId.make("subagent-new"),
            type: "subagent.updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: makeSubagentRecord(newSubagentId),
          },
          {
            id: EventId.make("checkpoint-new"),
            type: "checkpoint.captured" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: {
              id: newCheckpointId,
              threadId: thread.id,
              scopeId,
              runId: null,
              nodeId: NodeId.make("node:root"),
              parentCheckpointId: null,
              ordinalWithinScope: 1,
              appRunOrdinal: 1,
              ref: CheckpointRef.make("refs/t3/checkpoints/new"),
              status: "ready" as const,
              files: checkpointFiles,
              capturedAt: now,
            },
          },
          ...[
            oldReasoning,
            oldSubagentItem,
            oldCheckpointItem,
            ...fillerItems,
            recentReasoning,
            liveReasoning,
            recentSubagentItem,
            recentCheckpointItem,
          ].map((item) => ({
            id: EventId.make(`item-${item.id}`),
            type: "turn-item.updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: item,
          })),
        ],
      });

      const getJson = (path: string) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request(`http://localhost${path}`, {
              headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
            }),
          );
          expect(response.status).toBe(200);
          return response.json();
        });

      const legacyBounded = decodeBoundedThreadSnapshot(
        yield* getJson(`/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1`),
      );
      const compactBounded = decodeBoundedThreadSnapshot(
        yield* getJson(
          `/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1&compactItemBodies=1`,
        ),
      );
      const findVisible = (snapshot: typeof legacyBounded, id: TurnItemId) =>
        snapshot.projection.visibleTurnItems.find((row) => row.item.id === id)?.item;

      expect(findVisible(legacyBounded, recentReasoning.id)).toMatchObject({ text: fullReasoning });
      expect("textOmitted" in (findVisible(legacyBounded, recentReasoning.id) ?? {})).toBe(false);
      expect(findVisible(legacyBounded, recentSubagentItem.id)).toMatchObject({
        prompt: fullPrompt,
        result: fullResult,
      });
      expect(findVisible(legacyBounded, recentCheckpointItem.id)).toMatchObject({
        files: checkpointFiles,
      });

      expect(findVisible(compactBounded, recentReasoning.id)).toMatchObject({ textOmitted: true });
      expect(findVisible(compactBounded, liveReasoning.id)).toMatchObject({ text: fullReasoning });
      expect("textOmitted" in (findVisible(compactBounded, liveReasoning.id) ?? {})).toBe(false);
      expect(findVisible(compactBounded, recentSubagentItem.id)).toMatchObject({
        prompt: "",
        promptOmitted: true,
        resultOmitted: true,
      });
      expect(findVisible(compactBounded, recentCheckpointItem.id)).toMatchObject({
        files: [],
        filesOmitted: true,
        filesTotal: { count: 2, additions: 35, deletions: 3 },
      });
      expect(compactBounded.projection.checkpoints[0]?.files).toEqual(checkpointFiles);

      expect(compactBounded.historyCursor).not.toBeNull();
      const cursor = encodeURIComponent(compactBounded.historyCursor!);
      const legacyHistory = decodeHistoryPage(
        yield* getJson(`/api/orchestration/threads/${thread.id}/history?cursor=${cursor}`),
      );
      const compactHistory = decodeHistoryPage(
        yield* getJson(
          `/api/orchestration/threads/${thread.id}/history?cursor=${cursor}&compactItemBodies=1`,
        ),
      );
      const findPageItem = (page: typeof legacyHistory, id: TurnItemId) =>
        page.items.find((row) => row.item.id === id)?.item;

      expect(findPageItem(legacyHistory, oldReasoning.id)).toMatchObject({ text: fullReasoning });
      expect(findPageItem(compactHistory, oldReasoning.id)).toMatchObject({ textOmitted: true });
      expect(findPageItem(compactHistory, oldSubagentItem.id)).toMatchObject({
        prompt: "",
        promptOmitted: true,
        resultOmitted: true,
      });
      expect(findPageItem(compactHistory, oldCheckpointItem.id)).toMatchObject({
        files: [],
        filesOmitted: true,
        filesTotal: { count: 2, additions: 35, deletions: 3 },
      });

      const threadManagement = Context.get(
        services,
        ThreadManagementService.ThreadManagementService,
      );
      const reasoningDetail = yield* threadManagement.getTurnItem({
        threadId: thread.id,
        itemId: recentReasoning.id,
      });
      const subagentDetail = yield* threadManagement.getTurnItem({
        threadId: thread.id,
        itemId: recentSubagentItem.id,
      });
      const checkpointDetail = yield* threadManagement.getTurnItem({
        threadId: thread.id,
        itemId: recentCheckpointItem.id,
      });
      expect(reasoningDetail.item).toMatchObject({ text: fullReasoning });
      expect("textOmitted" in (reasoningDetail.item ?? {})).toBe(false);
      expect(subagentDetail.item).toMatchObject({ prompt: fullPrompt, result: fullResult });
      expect("promptOmitted" in (subagentDetail.item ?? {})).toBe(false);
      expect("resultOmitted" in (subagentDetail.item ?? {})).toBe(false);
      expect(checkpointDetail.item).toMatchObject({ files: checkpointFiles });
      expect("filesOmitted" in (checkpointDetail.item ?? {})).toBe(false);
    }),
);

const decodeRun = Schema.decodeEffect(OrchestrationV2Run);
const decodeProviderThread = Schema.decodeEffect(OrchestrationV2ProviderThread);
const decodeConversationMessage = Schema.decodeEffect(OrchestrationV2ConversationMessage);
const decodeSubagent = Schema.decodeEffect(OrchestrationV2Subagent);
const decodeTurnItem = Schema.decodeUnknownEffect(OrchestrationV2TurnItem);
const decodeBoundedSnapshot = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);

it.effect(
  "prunes off-window running messages only when opted in and preserves pending task references across bounded snapshots and history pages",
  () =>
    Effect.gen(function* () {
      const { eventSink, handler } = yield* serveOrchestrationHttp(() => true);
      const runId = RunId.make("run-compact");
      const settledTaskRunId = RunId.make("run-bg-task");
      const userMessageId = MessageId.make("msg-compact-user");
      const bgTaskUserMessageId = MessageId.make("msg-bg-task-user");
      const bgTaskAssistantMessageId = MessageId.make("msg-bg-task-assistant");
      const subagentId = NodeId.make("sub-compact");
      const earlier = DateTime.makeUnsafe("2026-09-28T23:59:00.000Z");
      const settledTaskRun = yield* decodeRun({
        id: settledTaskRunId,
        threadId: thread.id,
        ordinal: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        providerThreadId: null,
        userMessageId: bgTaskUserMessageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: earlier,
        startedAt: earlier,
        completedAt: earlier,
        checkpointId: null,
        contextHandoffId: null,
      });
      const runningRun = yield* decodeRun({
        id: runId,
        threadId: thread.id,
        ordinal: 2,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        providerThreadId: null,
        userMessageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      });
      const activeProviderThread = yield* decodeProviderThread({
        id: ProviderThreadId.make("pt-active"),
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: null,
        appThreadId: thread.id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [
          {
            kind: "command",
            taskId: "bg_task_1",
            description: "tail -f dev.log",
            runId: settledTaskRunId,
          },
        ],
        contextUsage: null,
        nativeMetadata: null,
        goal: null,
        createdAt: earlier,
        updatedAt: now,
      });
      const bgTaskUserMsg = yield* decodeConversationMessage({
        id: bgTaskUserMessageId,
        threadId: thread.id,
        runId: settledTaskRunId,
        nodeId: null,
        role: "user",
        text: "Start background log tail",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: earlier,
        updatedAt: earlier,
      });
      const bgTaskAssistantMsg = yield* decodeConversationMessage({
        id: bgTaskAssistantMessageId,
        threadId: thread.id,
        runId: settledTaskRunId,
        nodeId: null,
        role: "assistant",
        text: "Started tail in background.",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: DateTime.makeUnsafe("2026-09-28T23:59:10.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-09-28T23:59:10.000Z"),
      });
      const userMsg = yield* decodeConversationMessage({
        id: userMessageId,
        threadId: thread.id,
        runId,
        nodeId: null,
        role: "user",
        text: "Run a long turn",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      });
      const subagentRecord = yield* decodeSubagent({
        id: subagentId,
        threadId: thread.id,
        runId,
        parentNodeId: NodeId.make("node-root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "native-task-1",
          strength: "strong",
        },
        prompt: "Prompt ".repeat(400),
        title: "Inspect history",
        model: null,
        status: "completed",
        result: "Result ".repeat(500),
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const nativeRef = {
        driver: ProviderDriverKind.make("codex"),
        nativeId: "toolu_compact",
        strength: "strong" as const,
      };
      const pendingTaskCommandItem = yield* decodeTurnItem({
        id: TurnItemId.make("item-bg-task-1"),
        threadId: thread.id,
        runId: settledTaskRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "bg_task_1",
          strength: "strong",
        },
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: "tail -f dev.log",
        type: "command_execution",
        input: "tail -f dev.log",
        exitCode: 0,
        startedAt: earlier,
        completedAt: earlier,
        updatedAt: earlier,
      });
      const offWindowMessages = yield* Effect.forEach(
        Array.from({ length: 20 }, (_, index) => index),
        (index) => {
          const msgId = MessageId.make(`msg-early-${index}`);
          const at = DateTime.makeUnsafe(Date.UTC(2026, 8, 29, 0, 0, index + 1));
          return Effect.all({
            message: decodeConversationMessage({
              id: msgId,
              threadId: thread.id,
              runId,
              nodeId: null,
              role: "assistant",
              text: `Early assistant step ${index}: ${"x".repeat(400)}`,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: at,
              updatedAt: at,
            }),
            item: decodeTurnItem({
              id: TurnItemId.make(`item-early-${index}`),
              threadId: thread.id,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: nativeRef,
              parentItemId: null,
              ordinal: index + 1,
              status: "completed",
              title: null,
              type: "assistant_message",
              messageId: msgId,
              text: `Early assistant step ${index}: ${"x".repeat(400)}`,
              streaming: false,
              startedAt: at,
              completedAt: at,
              updatedAt: at,
            }),
          });
        },
      );
      const subagentTurnItem = yield* decodeTurnItem({
        id: TurnItemId.make("item-sub-compact"),
        threadId: thread.id,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: nativeRef,
        parentItemId: null,
        ordinal: 21,
        status: "completed",
        title: "Inspect history",
        type: "subagent",
        subagentId,
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: null,
        prompt: subagentRecord.prompt,
        result: subagentRecord.result,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const checkpointTurnItem = yield* decodeTurnItem({
        id: TurnItemId.make("item-cp-compact"),
        threadId: thread.id,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: nativeRef,
        parentItemId: null,
        ordinal: 22,
        status: "completed",
        title: null,
        type: "checkpoint",
        checkpointId: CheckpointId.make("cp-compact"),
        scopeId: CheckpointScopeId.make("scope-compact"),
        files: Array.from({ length: 10 }, (_, index) => ({
          path: `src/file-${index}.ts`,
          kind: "modified",
          additions: 2,
          deletions: 1,
        })),
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const trailingCommands = yield* Effect.forEach(
        Array.from({ length: 85 }, (_, index) => index),
        (index) =>
          decodeTurnItem({
            id: TurnItemId.make(`item-tail-${index}`),
            threadId: thread.id,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: nativeRef,
            parentItemId: null,
            ordinal: 30 + index,
            status: "completed",
            title: null,
            type: "command_execution",
            input: `echo ${index}`,
            exitCode: 0,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          }),
      );

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("ev-settled-run"),
            type: "run.created",
            threadId: thread.id,
            occurredAt: earlier,
            payload: settledTaskRun,
          },
          {
            id: EventId.make("ev-bg-user-msg"),
            type: "message.updated",
            threadId: thread.id,
            occurredAt: earlier,
            payload: bgTaskUserMsg,
          },
          {
            id: EventId.make("ev-bg-asst-msg"),
            type: "message.updated",
            threadId: thread.id,
            occurredAt: earlier,
            payload: bgTaskAssistantMsg,
          },
          {
            id: EventId.make("ev-bg-cmd"),
            type: "turn-item.updated",
            threadId: thread.id,
            occurredAt: earlier,
            payload: pendingTaskCommandItem,
          },
          {
            id: EventId.make("ev-run"),
            type: "run.created",
            threadId: thread.id,
            occurredAt: now,
            payload: runningRun,
          },
          {
            id: EventId.make("ev-provider-thread"),
            type: "provider-thread.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: activeProviderThread,
          },
          {
            id: EventId.make("ev-user-msg"),
            type: "message.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: userMsg,
          },
          {
            id: EventId.make("ev-sub-rec"),
            type: "subagent.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: subagentRecord,
          },
          ...offWindowMessages.flatMap(({ message, item }, index) => [
            {
              id: EventId.make(`ev-m-${index}`),
              type: "message.updated" as const,
              threadId: thread.id,
              occurredAt: now,
              payload: message,
            },
            {
              id: EventId.make(`ev-i-${index}`),
              type: "turn-item.updated" as const,
              threadId: thread.id,
              occurredAt: now,
              payload: item,
            },
          ]),
          {
            id: EventId.make("ev-sub-item"),
            type: "turn-item.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: subagentTurnItem,
          },
          {
            id: EventId.make("ev-cp-item"),
            type: "turn-item.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: checkpointTurnItem,
          },
          ...trailingCommands.map((item, index) => ({
            id: EventId.make(`ev-tail-${index}`),
            type: "turn-item.updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: item,
          })),
        ],
      });

      const getJson = (path: string) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request(`http://localhost${path}`, {
              headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
            }),
          );
          expect(response.status).toBe(200);
          const text = await response.text();
          return { text, json: JSON.parse(text) as Record<string, unknown> };
        });

      const legacyBounded = yield* getJson(
        `/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1&dedupeBodies=1&compactIds=1`,
      );
      const prunedBounded = yield* getJson(
        `/api/orchestration/threads/${thread.id}/bounded?compactTurnItems=1&dedupeBodies=1&compactIds=1&pruneOffWindowMessages=1`,
      );
      expect(prunedBounded.json).not.toHaveProperty("cw");
      expect(Array.isArray(prunedBounded.json.ids)).toBe(true);
      expect(prunedBounded.text.length).toBeLessThan(legacyBounded.text.length);

      const decodedLegacyBounded = yield* decodeBoundedSnapshot(legacyBounded.json);
      const decodedPrunedBounded = yield* decodeBoundedSnapshot(prunedBounded.json);
      expect(decodedLegacyBounded.projection.messages.length).toBe(21);
      // Prunes off-window completed assistant prose while preserving pending-task run messages,
      // active user prompt, and latest assistant message.
      expect(decodedPrunedBounded.projection.messages.map((message) => message.id)).toEqual([
        bgTaskUserMessageId,
        bgTaskAssistantMessageId,
        userMessageId,
        MessageId.make("msg-early-19"),
      ]);
      const restoredBounded = boundedSnapshotProjection(decodedPrunedBounded);
      expect(restoredBounded.visibleTurnItems).toHaveLength(
        decodedLegacyBounded.projection.visibleTurnItems.length,
      );
      expect(restoredBounded.turnItems).toHaveLength(restoredBounded.visibleTurnItems.length);

      const cursor = decodedPrunedBounded.historyCursor!;
      const historyPage = yield* getJson(
        `/api/orchestration/threads/${thread.id}/history?cursor=${encodeURIComponent(cursor)}&compactIds=1`,
      );
      const decodedHistory = decodeHistoryPage(historyPage.json);
      const historyBgTask = decodedHistory.items.find(
        (row) => row.sourceItemId === pendingTaskCommandItem.id,
      )?.item;
      expect(historyBgTask?.nativeItemRef).toEqual(pendingTaskCommandItem.nativeItemRef);
      const historySubagent = decodedHistory.items.find(
        (row) => row.item.type === "subagent",
      )?.item;
      expect(historySubagent?.type).toBe("subagent");
      if (historySubagent?.type === "subagent") {
        // Subagent bodies stay unclipped here because history rows have no separate preview-fetch path.
        expect(historySubagent.prompt).toBe(subagentRecord.prompt);
        expect(historySubagent.result).toBe(subagentRecord.result);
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
          id: EventId.make("compat-mid-msg"),
          type: "message.updated",
          threadId: thread.id,
          runId,
          nodeId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            id: midMsgId,
            threadId: thread.id,
            runId,
            nodeId,
            role: "assistant",
            text: "Mid-turn progress update",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy: "agent",
            creationSource: "web",
          },
        },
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
      ) as
        | {
            readonly sourceItemId: string;
            readonly item: {
              readonly deferredWork?: { readonly cursor: string; readonly deferredTurn?: true };
            };
          }
        | undefined;
      expect(turnAnchor?.item.deferredWork?.deferredTurn).toBe(true);

      // view=work&dedupeBodies=1 marks deferredTurn=true and omits duplicated assistant_message.text
      // in page.items while preserving full text in page.messages and restoring losslessly.
      const fetchWorkPage = (extraQuery: string) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request(
              `http://localhost/api/orchestration/threads/${thread.id}/history?cursor=${encodeURIComponent(turnAnchor!.item.deferredWork!.cursor)}&view=work&throughEntryId=${encodeURIComponent(turnAnchor!.sourceItemId)}${extraQuery}`,
              {
                headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
              },
            ),
          );
          expect(response.status).toBe(200);
          return decodeHistoryPage(await response.json());
        });
      const dedupedWork = yield* fetchWorkPage("&dedupeBodies=1");
      expect(dedupedWork.deferredTurn).toBe(true);
      const dedupedMid = dedupedWork.items.find((r) => r.sourceItemId === "item:compat:mid")?.item;
      expect(dedupedMid?.type === "assistant_message" && dedupedMid.text).toBe("");
      expect(dedupedMid?.type === "assistant_message" && dedupedMid.textOmitted).toBe(true);
      expect(dedupedWork.messages?.find((m) => m.id === midMsgId)?.text).toBe(
        "Mid-turn progress update",
      );
      const restoredMid = restoreHistoryPageBodies(dedupedWork).items.find(
        (r) => r.sourceItemId === "item:compat:mid",
      )?.item;
      expect(restoredMid?.type === "assistant_message" && restoredMid.text).toBe(
        "Mid-turn progress update",
      );
      expect(restoredMid?.type === "assistant_message" && restoredMid.textOmitted).toBeUndefined();
      // Without dedupeBodies=1, older parsers still receive inline text on both items and messages.
      const legacyWork = yield* fetchWorkPage("");
      expect(legacyWork.deferredTurn).toBe(true);
      const legacyMid = legacyWork.items.find((r) => r.sourceItemId === "item:compat:mid")?.item;
      expect(legacyMid?.type === "assistant_message" && legacyMid.text).toBe(
        "Mid-turn progress update",
      );
      expect(legacyMid?.type === "assistant_message" && legacyMid.textOmitted).toBeUndefined();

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

      const start = yield* historyPage(
        "&deferWork=1&deferTurns=1&detach=1&throughStart=1",
        detachedCursor,
      );
      expect(start.detached).toBe(true);
      expect(start.items[0]?.sourceItemId).toBe("item:compat:u");
    }),
);
