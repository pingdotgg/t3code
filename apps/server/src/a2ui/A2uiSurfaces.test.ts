import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId, type A2uiSubmitActionInput } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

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
    NodeCrypto.layer,
  ),
);

const threadId = ThreadId.make("thread-a2ui");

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
      assert.deepEqual(submitted?.dataModel, { name: "Ada" });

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
      const sent = yield* Ref.make<
        ReadonlyArray<ThreadManagementService.ThreadManagementSendInput>
      >([]);
      const threadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: (() =>
          Effect.succeed({ thread: { projectId: ProjectId.make("project") } })) as never,
        sendToThread: (input) =>
          input.threadId === threadId && input.text.includes('"failing"')
            ? Effect.die("provider unavailable")
            : Ref.update(sent, (all) => [...all, input]).pipe(Effect.as({} as never)),
      });

      const result = yield* submitA2uiAction(submit("message", 0, "Ada")).pipe(
        Effect.provide(threadManagement),
      );
      assert.deepEqual(result, { outcome: "submitted", delivery: "message" });
      const [message] = yield* Ref.get(sent);
      assert.strictEqual(message?.mode, "queue");
      assert.strictEqual(message?.createdBy, "user");
      assert.include(message?.text, '"sourceComponentId": "go"');
      assert.include(message?.text, '"a2uiRendererDataModel"');

      const failed = yield* Effect.exit(
        submitA2uiAction(submit("failing", 0, "Ada")).pipe(Effect.provide(threadManagement)),
      );
      assert.isTrue(failed._tag === "Failure");
      assert.strictEqual((yield* surfaces.get(threadId, "failing"))?.status, "open");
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
      // A re-emitted call keeps the surface; a new payload from the server replaces it.
      const again = yield* ingestMcpA2uiSurfaces(surfaces, {
        threadId,
        server: "recipes",
        tool: "get_recipe",
        result,
      });
      assert.strictEqual(again?.[0]?.generation, 0);
      const changed = form("recipe");
      changed[0]!.createSurface.dataModel = { name: "Grace" };
      const replaced = yield* ingestMcpA2uiSurfaces(surfaces, {
        threadId,
        server: "recipes",
        tool: "get_recipe",
        result: {
          content: [
            {
              type: "resource",
              resource: { mimeType: "application/a2ui+json", text: JSON.stringify(changed) },
            },
          ],
        },
      });
      assert.strictEqual(replaced?.[0]?.generation, 1);
      const invalid = yield* ingestMcpA2uiSurfaces(surfaces, {
        threadId,
        server: "recipes",
        tool: "get_recipe",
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
