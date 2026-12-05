import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ThreadId,
  type A2uiSubmitActionInput,
  type A2uiSurfaceSnapshot,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as ServerSettings from "../serverSettings.ts";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { submitA2uiAction } from "./A2uiActions.ts";
import * as A2uiSurfaces from "./A2uiSurfaces.ts";
import { ingestMcpA2uiSurfaces } from "./McpA2uiResources.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const labOn = Layer.mock(ServerSettings.ServerSettingsService)({
  getSettings: Effect.succeed({ a2uiSurfacesEnabled: true } as never),
});
const layer = it.layer(
  Layer.mergeAll(
    database,
    A2uiSurfaces.layer.pipe(Layer.provide(Layer.merge(database, labOn))),
    OrchestrationCommandReceipts.layer.pipe(Layer.provide(database)),
    NodeCrypto.layer,
  ),
);

const threadId = ThreadId.make("thread-a2ui");

/** Records the orchestrator's acceptance of a message, as dispatch does. */
const acceptMessage = (
  receipts: OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository["Service"],
  commandId: string,
) =>
  receipts
    .upsert({
      commandId: CommandId.make(commandId),
      aggregateKind: "thread",
      aggregateId: threadId,
      commandType: "message.dispatch",
      acceptedAt: "2026-12-05T00:00:00.000Z",
      resultSequence: 1,
      status: "accepted",
      error: null,
    })
    .pipe(Effect.orDie);

const form = (surfaceId: string) => [
  {
    version: "1.0",
    createSurface: {
      surfaceId,
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      sendDataModel: true,
      components: [
        { id: "root", component: "Column", children: ["name", "go"] },
        { id: "name", component: "TextField", label: "Name", value: { "@path": "/name" } },
        { id: "go_label", component: "Text", text: "Go" },
        {
          id: "go",
          component: "Button",
          child: "go_label",
          action: { event: { name: "go", context: { name: { "@path": "/name" } } } },
        },
      ],
      dataModel: { name: "" },
    },
  },
];

const submit = (surfaceKey: string, revision: number, name: string): A2uiSubmitActionInput => ({
  threadId,
  surfaceKey,
  generation: 0,
  revision,
  action: {
    name: "go",
    sourceComponentId: "go",
    timestamp: "2026-12-05T00:00:00.000Z",
    context: { name },
  },
  dataModel: { name },
  creationSource: "web",
});

layer("A2uiSurfaces", (it) => {
  it.effect("lets exactly one action win, rejects stale ones, and reopens on an agent update", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const surfaces = yield* A2uiSurfaces.A2uiSurfaces;
      const { references } = yield* surfaces.apply({
        threadId,
        messages: form("once"),
        origin: { type: "t3" },
      });
      assert.deepEqual(references, [
        { surfaceKey: "once", surfaceId: "once", generation: 0, created: true },
      ]);

      const first = yield* surfaces.claim(submit("once", 0, "Ada"));
      const second = yield* surfaces.claim(submit("once", 0, "Grace"));
      assert.strictEqual(first.outcome, "submitted");
      assert.strictEqual(second.outcome, "already_submitted");
      const submitted = yield* surfaces.get(threadId, "once");
      assert.strictEqual(submitted?.status, "submitted");
      assert.deepEqual(submitted?.submission?.dataModel, { name: "Ada" });
      assert.deepEqual(submitted?.dataModel, { name: "" });

      yield* surfaces.apply({
        threadId,
        messages: [
          { version: "1.0", updateDataModel: { surfaceId: "once", path: "/name", value: "" } },
        ],
        origin: { type: "t3" },
      });
      const reopened = yield* surfaces.get(threadId, "once");
      assert.strictEqual(reopened?.status, "open");
      assert.strictEqual((yield* surfaces.claim(submit("once", 0, "Old"))).outcome, "stale");
      assert.strictEqual((yield* surfaces.claim(submit("once", 1, "New"))).outcome, "submitted");

      const duplicate = yield* Effect.flip(
        surfaces.apply({ threadId, messages: form("once"), origin: { type: "t3" } }),
      );
      assert.strictEqual(duplicate._tag, "A2uiRenderError");
    }),
  );

  it.effect("hands the action to a waiting tool call, and to a message after it times out", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const surfaces = yield* A2uiSurfaces.A2uiSurfaces;
      // The tool call registers its waiter before the surface reaches any client.
      const waiting = (surfaceKey: string) =>
        surfaces.stream(threadId, surfaceKey).pipe(
          Stream.filter((surface) => surface?.waiting === true),
          Stream.runHead,
        );
      const wait = (surfaceId: string) =>
        Effect.forkChild(
          surfaces.applyAndWait({
            threadId,
            messages: form(surfaceId),
            origin: { type: "t3" },
            timeout: "1 minute",
          }),
        );

      const fiber = yield* wait("waited");
      yield* waiting("waited");
      const claim = yield* surfaces.claim(submit("waited", 0, "Ada"));
      assert.deepEqual(claim, { outcome: "submitted", delivery: "tool_result" });
      const { delivered } = yield* Fiber.join(fiber);
      assert.deepEqual(Option.getOrUndefined(delivered)?.action.context, { name: "Ada" });
      assert.deepEqual(Option.getOrUndefined(delivered)?.a2uiRendererDataModel, {
        version: "1.0",
        surfaces: { waited: { name: "Ada" } },
      });

      const late = yield* wait("late");
      yield* waiting("late");
      yield* TestClock.adjust("2 minutes");
      assert.isTrue(Option.isNone((yield* Fiber.join(late)).delivered));
      assert.isFalse((yield* surfaces.get(threadId, "late"))?.waiting);
      assert.strictEqual((yield* surfaces.claim(submit("late", 0, "Ada"))).outcome, "submitted");
    }),
  );

  it.effect("queues an unawaited action as the user's message, and reopens if sending fails", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const surfaces = yield* A2uiSurfaces.A2uiSurfaces;
      yield* surfaces.apply({ threadId, messages: form("message"), origin: { type: "t3" } });
      yield* surfaces.apply({ threadId, messages: form("failing"), origin: { type: "t3" } });
      yield* surfaces.apply({ threadId, messages: form("queued"), origin: { type: "t3" } });
      const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
      const sent = yield* Ref.make<
        ReadonlyArray<ThreadManagementService.ThreadManagementSendInput>
      >([]);
      const threadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: (() =>
          Effect.succeed({ thread: { projectId: ProjectId.make("project") } })) as never,
        sendToThread: (input) =>
          input.text.includes('"failing"')
            ? Effect.die("provider unavailable")
            : input.text.includes('"queued"')
              ? // The message commits, then reading back its result fails.
                acceptMessage(receipts, input.commandId).pipe(
                  Effect.andThen(Effect.die("projection read failed")),
                )
              : Ref.update(sent, (all) => [...all, input]).pipe(Effect.as({} as never)),
      });

      const result = yield* submitA2uiAction(submit("message", 0, "Ada")).pipe(
        Effect.provide(threadManagement),
      );
      assert.deepEqual(result, { outcome: "submitted", delivery: "message" });
      const [message] = yield* Ref.get(sent);
      assert.strictEqual(message?.mode, "queue");
      // A retried send reuses the id, so the queue cannot hold the answer twice.
      assert.strictEqual(message?.commandId, "a2ui-action:thread-a2ui:message:0:0");
      assert.strictEqual(message?.createdBy, "user");
      assert.include(message?.text, '"sourceComponentId": "go"');
      assert.include(message?.text, '"a2uiRendererDataModel"');

      const failed = yield* Effect.exit(
        submitA2uiAction(submit("failing", 0, "Ada")).pipe(Effect.provide(threadManagement)),
      );
      assert.isTrue(failed._tag === "Failure");
      const reopened = yield* surfaces.get(threadId, "failing");
      assert.strictEqual(reopened?.status, "open");
      // A new revision, so the next answer is a new message rather than a replay of this one.
      assert.strictEqual(reopened?.revision, 1);

      // Its message is queued, so the form stays answered instead of inviting a second answer.
      const queued = yield* submitA2uiAction(submit("queued", 0, "Ada")).pipe(
        Effect.provide(threadManagement),
      );
      assert.deepEqual(queued, { outcome: "submitted", delivery: "message" });
      const locked = yield* surfaces.get(threadId, "queued");
      assert.strictEqual(locked?.status, "submitted");
      assert.isUndefined(locked?.submission?.pending);
    }),
  );
  it.effect("on restart, keeps delivered answers and reopens ones that never left", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const surfaces = yield* A2uiSurfaces.A2uiSurfaces;
      const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
      for (const surfaceId of ["lost", "landed"]) {
        yield* surfaces.apply({ threadId, messages: form(surfaceId), origin: { type: "t3" } });
        // Claimed, then the server stopped before it confirmed the send.
        yield* surfaces.claim(submit(surfaceId, 0, "Ada"));
      }
      yield* acceptMessage(receipts, "a2ui-action:thread-a2ui:landed:0:0");
      const restarted = yield* A2uiSurfaces.A2uiSurfaces.pipe(
        Effect.provide(Layer.fresh(A2uiSurfaces.layer).pipe(Layer.provide(labOn))),
      );
      assert.strictEqual((yield* restarted.get(threadId, "lost"))?.status, "open");
      const landed = yield* restarted.get(threadId, "landed");
      assert.strictEqual(landed?.status, "submitted");
      assert.isUndefined(landed?.submission?.pending);
    }),
  );
  it.effect("keeps each waiting call to its own surfaces and generation", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const surfaces = yield* A2uiSurfaces.A2uiSurfaces;
      const until = (surfaceKey: string, ready: (surface: A2uiSurfaceSnapshot | null) => boolean) =>
        surfaces.stream(threadId, surfaceKey).pipe(Stream.filter(ready), Stream.runHead);
      const wait = (messages: ReadonlyArray<unknown>) =>
        Effect.forkChild(
          surfaces.applyAndWait({
            threadId,
            messages,
            origin: { type: "t3" },
            timeout: "1 minute",
          }),
        );

      // A second call takes over one of the first call's surfaces.
      const first = yield* wait([...form("left"), ...form("right")]);
      yield* until("left", (surface) => surface?.waiting === true);
      const second = yield* wait([
        { version: "1.0", updateDataModel: { surfaceId: "right", path: "/name", value: "x" } },
      ]);
      yield* until("right", (surface) => surface?.revision === 1 && surface.waiting);
      // Answering the first call's other surface must leave the second call waiting.
      yield* surfaces.claim(submit("left", 0, "Ada"));
      assert.strictEqual(
        Option.getOrUndefined((yield* Fiber.join(first)).delivered)?.action.surfaceId,
        "left",
      );
      assert.deepEqual(yield* surfaces.claim(submit("right", 1, "Grace")), {
        outcome: "submitted",
        delivery: "tool_result",
      });
      assert.strictEqual(
        Option.getOrUndefined((yield* Fiber.join(second)).delivered)?.action.surfaceId,
        "right",
      );

      // A surface deleted and created again is new: its answer is not the old call's.
      const stale = yield* wait(form("again"));
      yield* until("again", (surface) => surface?.waiting === true);
      yield* surfaces.apply({
        threadId,
        messages: [{ version: "1.0", deleteSurface: { surfaceId: "again" } }, ...form("again")],
        origin: { type: "t3" },
      });
      const claim = yield* surfaces.claim({ ...submit("again", 1, "Ada"), generation: 1 });
      assert.strictEqual(claim.outcome === "submitted" ? claim.delivery : claim.outcome, "message");
      yield* TestClock.adjust("2 minutes");
      assert.isTrue(Option.isNone((yield* Fiber.join(stale)).delivered));
    }),
  );
});

layer("McpA2uiResources", (it) => {
  it.effect("stores another server's embedded A2UI resource under that server's key", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const surfaces = yield* A2uiSurfaces.A2uiSurfaces;
      const result = {
        content: [
          { type: "text", text: "Recipe ready" },
          {
            type: "resource",
            resource: {
              uri: "a2ui://recipe-card/data",
              mimeType: "application/a2ui+json",
              text: JSON.stringify(form("recipe")),
            },
          },
        ],
      };
      const references = yield* ingestMcpA2uiSurfaces(surfaces, {
        threadId,
        server: "recipes",
        tool: "get_recipe",
        callId: "call-1",
        result,
      });
      assert.deepEqual(references, [
        {
          surfaceKey: "mcp:recipes/recipe",
          surfaceId: "recipe",
          generation: 0,
          created: true,
          mcp: { server: "recipes", tool: "get_recipe" },
        },
      ]);
      // A re-emitted call keeps the surface; a new call from the server replaces it.
      const again = yield* ingestMcpA2uiSurfaces(surfaces, {
        threadId,
        server: "recipes",
        tool: "get_recipe",
        callId: "call-1",
        result,
      });
      assert.strictEqual(again?.[0]?.generation, 0);
      const replaced = yield* ingestMcpA2uiSurfaces(surfaces, {
        threadId,
        server: "recipes",
        tool: "get_recipe",
        callId: "call-2",
        result,
      });
      assert.strictEqual(replaced?.[0]?.generation, 1);
      // A server may delete and recreate its surface within one result.
      const recreated = yield* ingestMcpA2uiSurfaces(surfaces, {
        threadId,
        server: "recipes",
        tool: "get_recipe",
        callId: "call-4",
        result: {
          content: [
            {
              type: "resource",
              resource: {
                mimeType: "application/a2ui+json",
                text: JSON.stringify([
                  { version: "1.0", deleteSurface: { surfaceId: "recipe" } },
                  ...form("recipe"),
                ]),
              },
            },
          ],
        },
      });
      assert.strictEqual(recreated?.[0]?.generation, 2);
      const invalid = yield* ingestMcpA2uiSurfaces(surfaces, {
        threadId,
        server: "recipes",
        tool: "get_recipe",
        callId: "call-3",
        result: {
          content: [
            { type: "resource", resource: { mimeType: "application/a2ui+json", text: "[{}]" } },
          ],
        },
      });
      assert.isUndefined(invalid);
    }),
  );
});
