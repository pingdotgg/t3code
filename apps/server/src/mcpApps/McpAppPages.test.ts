import { assert, describe, it } from "@effect/vitest";
import type { McpAppRequestError } from "@t3tools/contracts";
import { readMcpAppReference } from "@t3tools/shared/mcpApp";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  inbox,
  items,
  makeFakeExecutor,
  pageUri,
  pagesLayer,
  withToken,
} from "./FakeExecutor.testkit.ts";
import * as McpAppPages from "./McpAppPages.ts";

/** As the result reaches a client: plain JSON. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("McpAppPages", () => {
  it.effect("lists pages, sidebar pages and list_items rows from every tools/list page", () => {
    const fake = makeFakeExecutor({ apps: [inbox, items], pageSize: 2 });
    const inboxUri = pageUri("mcp-apps-inbox", "ui://mcp-apps-inbox/inbox.html");
    const itemsUri = pageUri("items", "ui://items/list.html");
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list;
      assert.deepStrictEqual(state, {
        _tag: "ready",
        server: "executor",
        apps: [
          {
            id: "mcp-apps-inbox",
            pages: [
              {
                pageTool: "mcp-apps-inbox.list_inbox",
                title: "list_inbox",
                resourceUri: inboxUri,
                sidebar: true,
              },
              {
                pageTool: "mcp-apps-inbox.read_message",
                title: "Message",
                resourceUri: inboxUri,
                sidebar: false,
              },
            ],
            // Rows name a page of their own app without its slug; anything else is dropped.
            rows: [
              {
                id: "m1",
                title: "Hello",
                subtitle: "Ada",
                pageTool: "mcp-apps-inbox.read_message",
                arguments: { id: "m1" },
              },
            ],
          },
          {
            id: "items",
            pages: [
              {
                pageTool: "items.show_items",
                title: "Items",
                resourceUri: itemsUri,
                sidebar: true,
              },
              {
                pageTool: "items.show_item",
                title: "show_item",
                resourceUri: itemsUri,
                sidebar: false,
              },
            ],
            rows: [],
          },
        ],
      });
      assert.deepStrictEqual(
        fake.requests.filter((request) => request.method === "tools/list").map((r) => r.params),
        [{}, { cursor: "2" }, { cursor: "4" }],
      );
      assert.deepStrictEqual(
        fake.requests.filter((request) => request.method === "tools/call").map((r) => r.params),
        [{ name: "mcp-apps-inbox.list_items", arguments: {} }],
      );
      assert.isTrue(fake.requests.every((r) => r.authorization === "Bearer env-token"));

      // McpClient keeps app-only tools, so an app can call its own operations.
      const source = yield* pages.source("mcp-apps-inbox.list_inbox");
      const tools = yield* source.listTools;
      assert.deepStrictEqual(
        tools.map((tool) => [tool.name, tool._meta]),
        [
          ["mcp-apps-inbox.list_inbox", { ui: { resourceUri: inboxUri } }],
          ["mcp-apps-inbox.read_message", { ui: { resourceUri: inboxUri } }],
          ["mcp-apps-inbox.list_items", { ui: { resourceUri: inboxUri, visibility: ["app"] } }],
          ["mcp-apps-inbox.mark_read", { ui: { resourceUri: inboxUri, visibility: ["app"] } }],
        ],
      );
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("reads event-stream replies", () => {
    const fake = makeFakeExecutor({ apps: [items], stream: true });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list;
      assert.strictEqual(state._tag, "ready");
      assert.deepStrictEqual(state._tag === "ready" ? state.apps.map((app) => app.id) : [], [
        "items",
      ]);
      const opened = yield* pages.open({ pageTool: "items.show_items", arguments: {} });
      assert.deepStrictEqual(plain(opened.toolCall.result), {
        content: [{ type: "text", text: '{"items":[{"id":"1","text":"milk"}]}' }],
        structuredContent: { items: [{ id: "1", text: "milk" }] },
      });
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("auth denial is final until asked again", () => {
    const fake = makeFakeExecutor({ apps: [items], status: 401 });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list;
      assert.strictEqual(state._tag, "denied");
      assert.strictEqual(fake.requests.length, 1);
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "items.show_items", arguments: {} })),
        "unauthorized",
      );
      assert.strictEqual(fake.requests.length, 2);
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("stops sending T3's sign-in once the user signs out", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    let token: string | undefined = "signed-in-token";
    const oauth = Layer.mock(McpClientOAuth.McpClientOAuth)({
      holdsToken: () => Effect.sync(() => token !== undefined),
      accessToken: () => Effect.sync(() => token),
    });
    const carriesToken = (from: number) =>
      fake.requests.slice(from).some((r) => r.authorization?.includes("signed-in-token"));
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      yield* pages.list;
      assert.isTrue(carriesToken(0));
      const signedOut = fake.requests.length;
      token = undefined;
      yield* pages.list;
      assert.isAbove(fake.requests.length, signedOut);
      assert.isFalse(carriesToken(signedOut));
    }).pipe(withToken, Effect.provide(pagesLayer(fake).pipe(Layer.provide(oauth))));
  });

  it.effect("rotates tokens without aborting a request already using the old connection", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fake = makeFakeExecutor({ apps: [items] });
      let token = "first-token";
      const oauth = Layer.mock(McpClientOAuth.McpClientOAuth)({
        holdsToken: () => Effect.succeed(true),
        accessToken: () => Effect.sync(() => token),
      });
      const client = fake.client.pipe(
        HttpClient.transform((response, request) => {
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          return body.includes('"method":"resources/read"')
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(response),
              )
            : response;
        }),
      );
      yield* Effect.gen(function* () {
        const pages = yield* McpAppPages.McpAppPages;
        const source = yield* pages.source("items.show_items");
        const reading = yield* source
          .readResource(pageUri("items", "ui://items/list.html"))
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        token = "rotated-token";
        yield* source.callTool("items.show_item", { id: "1" });
        yield* Deferred.succeed(release, undefined);
        const resource = yield* Fiber.join(reading);
        assert.lengthOf(resource.contents, 1);
        assert.deepStrictEqual(
          fake.requests
            .filter((request) => request.method === "initialize")
            .map((request) => request.authorization),
          ["Bearer first-token", "Bearer rotated-token"],
        );
      }).pipe(
        withToken,
        Effect.provide(pagesLayer({ ...fake, client }).pipe(Layer.provide(oauth))),
      );
    }),
  );

  it.effect("rebuilds an expired session once and sends the call once", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      yield* pages.list;
      fake.expireSessions();
      const source = yield* pages.source("items.show_items");
      yield* source.callTool("items.show_item", { id: "1" });
      assert.deepStrictEqual(
        fake.requests.map((request) => [request.method, request.session]),
        [
          ["initialize", undefined],
          ["notifications/initialized", "session-1"],
          ["tools/list", "session-1"],
          ["tools/call", "session-1"],
          ["initialize", undefined],
          ["notifications/initialized", "session-2"],
          ["tools/call", "session-2"],
        ],
      );
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("opens a page into a content-addressed document", () => {
    const fake = makeFakeExecutor({ apps: [inbox, items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const open = (pageTool: string, args: Record<string, unknown> = {}) =>
        pages.open({ pageTool, arguments: args }).pipe(
          Effect.map((opened) => ({
            ...opened,
            document: readMcpAppReference(opened.document)!,
          })),
        );

      const first = yield* open("items.show_item", { id: "1" });
      assert.deepStrictEqual(plain(first.toolCall), {
        arguments: { id: "1" },
        result: {
          content: [{ type: "text", text: '{"items":[{"id":"1","text":"milk"}]}' }],
          structuredContent: { items: [{ id: "1", text: "milk" }] },
        },
      });
      assert.match(
        first.document.attachmentId,
        /^mcp-app-pages-[0-9a-f]{12}-[0-9a-f]{12}-[0-9a-f-]{36}-html$/,
      );
      assert.strictEqual(first.document.server, "executor");
      assert.strictEqual(first.document.tool, "items.show_item");
      assert.strictEqual(first.document.prefersBorder, true);
      const stored = yield* fileSystem.readFileString(
        path.join(config.attachmentsDir, `${first.document.attachmentId}.html`),
      );
      assert.include(stored, '<ul id="items"></ul>');

      const again = yield* open("items.show_item", { id: "2" });
      assert.strictEqual(again.document.attachmentId, first.document.attachmentId);

      const clear = {
        name: "clear",
        readOnly: false,
        visibility: ["app"] as const,
        uri: "ui://items/list.html",
        value: () => ({ items: [] }),
      };
      fake.deploy([
        inbox,
        {
          ...items,
          tools: [...items.tools, clear].map((tool) => ({
            ...tool,
            uri: "ui://items/redeployed.html",
          })),
          pages: { "ui://items/redeployed.html": "<ol></ol>" },
        },
      ]);
      const redeployed = yield* open("items.show_item", { id: "1" });
      assert.notStrictEqual(redeployed.document.attachmentId, first.document.attachmentId);
      // The redeployed document can call a tool the earlier listing lacked.
      const redeployedSource = yield* pages.source("items.show_item");
      yield* redeployedSource.callTool("items.clear", {});

      assert.isTrue(yield* pages.documentAllowed(first.document.attachmentId));
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "mcp-apps-inbox.mark_read", arguments: {} })),
        "not-a-page",
      );
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "items.gone", arguments: {} })),
        "not-a-page",
      );

      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ mcpAppPages: { hidden: ["items", "mcp-apps-inbox"] } });
      assert.strictEqual(yield* reason(open("items.show_items")), "app-hidden");
      assert.strictEqual(yield* reason(pages.source("items.show_items")), "app-hidden");
      assert.isFalse(yield* pages.documentAllowed(first.document.attachmentId));
      const hidden = yield* pages.list;
      // Hidden apps stay listed so they can be shown again, without rows.
      assert.deepStrictEqual(
        hidden._tag === "ready" ? hidden.apps.map((app) => [app.id, app.rows]) : [],
        [
          ["mcp-apps-inbox", []],
          ["items", []],
        ],
      );

      yield* settings.updateSettings({ mcpAppPages: { hidden: [], server: "" } });
      assert.deepStrictEqual(yield* pages.list, { _tag: "off" });
      assert.strictEqual(yield* reason(open("items.show_items")), "pages-off");
      assert.isFalse(yield* pages.documentAllowed(first.document.attachmentId));
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("closes the MCP session cleanly when the layer scope shuts down", () =>
    Effect.gen(function* () {
      const fake = makeFakeExecutor({ apps: [items] });
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(pagesLayer(fake), scope).pipe(withToken);
      const pages = Context.get(context, McpAppPages.McpAppPages);
      yield* pages.list.pipe(withToken);
      assert.deepStrictEqual(fake.closedSessions, []);
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(fake.closedSessions, ["session-1"]);
    }),
  );

  it.effect("strips case-variant Authorization headers before setting OAuth Bearer token", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    const oauth = Layer.mock(McpClientOAuth.McpClientOAuth)({
      holdsToken: () => Effect.succeed(true),
      accessToken: () => Effect.succeed("oauth-token"),
    });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      yield* pages.list;
      assert.isAbove(fake.requests.length, 0);
      for (const request of fake.requests) {
        const authKeys = Object.keys(request.headers).filter(
          (key) => key.toLowerCase() === "authorization",
        );
        assert.deepStrictEqual(authKeys, ["authorization"]);
        assert.strictEqual(request.authorization, "Bearer oauth-token");
      }
    }).pipe(withToken, Effect.provide(pagesLayer(fake).pipe(Layer.provide(oauth))));
  });

  it.effect("revokes cached documents when resolved credentials change", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const settings = yield* ServerSettings.ServerSettingsService;
      const opened = yield* pages.open({ pageTool: "items.show_items", arguments: {} });
      const ref = readMcpAppReference(opened.document)!;
      assert.isTrue(yield* pages.documentAllowed(ref.attachmentId));

      yield* settings.updateSettings({
        mcpServers: {
          executor: {
            enabled: false,
            transport: {
              type: "http",
              url: "https://executor.test/mcp",
              headers: [
                {
                  name: "Authorization",
                  value: "Bearer rotated-api-key",
                  sensitive: false,
                },
              ],
            },
          },
        },
      });
      assert.isFalse(yield* pages.documentAllowed(ref.attachmentId));
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("refreshes cached tools after TTL so removed tools cannot stay callable", () => {
    const fake = makeFakeExecutor({ apps: [items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      yield* pages.list;
      const before = yield* pages.source("items.show_items");
      yield* before.callTool("items.show_item", { id: "1" });

      // Remove show_item on the server.
      fake.deploy([
        {
          ...items,
          tools: items.tools.filter((tool) => tool.name !== "show_item"),
        },
      ]);

      // Advance past the 60s tools cache TTL so source() refreshes tools/list.
      yield* TestClock.adjust("61 seconds");
      const after = yield* pages.source("items.show_items");
      assert.strictEqual(
        yield* reason(after.callTool("items.show_item", { id: "1" })),
        "tool-not-callable",
      );
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("times out a stalled MCP handshake and a stalled OAuth lookup", () =>
    Effect.gen(function* () {
      const fake = makeFakeExecutor({ apps: [items] });
      const httpEntered = yield* Deferred.make<void>();
      const stalledClient = HttpClient.make(() =>
        Deferred.succeed(httpEntered, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const fiber = yield* Effect.gen(function* () {
        const pages = yield* McpAppPages.McpAppPages;
        return yield* reason(pages.open({ pageTool: "items.show_items", arguments: {} }));
      }).pipe(
        withToken,
        Effect.provide(pagesLayer({ ...fake, client: stalledClient })),
        Effect.forkChild,
      );
      yield* Deferred.await(httpEntered);
      yield* TestClock.adjust("31 seconds");
      assert.strictEqual(yield* Fiber.join(fiber), "request-failed");

      const oauthEntered = yield* Deferred.make<void>();
      const stalledOauth = Layer.mock(McpClientOAuth.McpClientOAuth)({
        holdsToken: () => Effect.succeed(true),
        accessToken: () =>
          Deferred.succeed(oauthEntered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const oauthFiber = yield* Effect.gen(function* () {
        const pages = yield* McpAppPages.McpAppPages;
        return yield* reason(pages.open({ pageTool: "items.show_items", arguments: {} }));
      }).pipe(
        withToken,
        Effect.provide(pagesLayer(fake).pipe(Layer.provide(stalledOauth))),
        Effect.forkChild,
      );
      yield* Deferred.await(oauthEntered);
      yield* TestClock.adjust("31 seconds");
      assert.strictEqual(yield* Fiber.join(oauthFiber), "request-failed");
    }),
  );

  it.effect("allows sibling tools and ui resources on non-namespaced standard MCP servers", () => {
    const standardServer = {
      slug: "",
      tools: [
        {
          name: "show_dashboard",
          title: "Dashboard",
          readOnly: true,
          uri: "ui://dashboard/index.html",
          value: () => ({ ok: true }),
        },
        {
          name: "save_item",
          readOnly: false,
          visibility: ["app"] as const,
          uri: "ui://dashboard/index.html",
          value: (args: Readonly<Record<string, unknown>>) => ({ saved: args.id }),
        },
      ],
      pages: { "ui://dashboard/index.html": "<!doctype html><main>Dashboard</main>" },
    };
    const fake = makeFakeExecutor({ apps: [standardServer] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const source = yield* pages.source("show_dashboard");
      const tools = yield* source.listTools;
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        ["show_dashboard", "save_item"],
      );
      const called = yield* source.callTool("save_item", { id: "42" });
      assert.deepStrictEqual(plain(called.structuredContent), { saved: "42" });
      const resource = yield* source.readResource("ui://dashboard/index.html");
      assert.lengthOf(resource.contents, 1);
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("emits pagesChanged when an agent completes a configured MCP server tool call", () =>
    Effect.gen(function* () {
      const fake = makeFakeExecutor({ apps: [items] });
      const pubsub = yield* PubSub.unbounded<any>();
      const sink = {
        latestSequence: () => Effect.succeed(0),
        stream: () => Stream.fromPubSub(pubsub),
      } as unknown as EventSink.EventSinkV2["Service"];
      const eventSinkLayer = Layer.succeed(EventSink.EventSinkV2, sink);

      yield* Effect.gen(function* () {
        const pages = yield* McpAppPages.McpAppPages;
        const settings = yield* ServerSettings.ServerSettingsService;
        const changes = yield* pages.subscribeChanges.pipe(Stream.toQueue({ capacity: 16 }));
        yield* Effect.yieldNow;

        const publishTool = (id: string, toolName: string, completedAt: string | null) =>
          PubSub.publish(pubsub, {
            sequence: 1,
            commandId: null,
            event: {
              type: "turn-item.updated",
              payload: { id, type: "dynamic_tool", toolName, completedAt },
            },
          });

        // Incomplete tool call should not notify.
        yield* publishTool("tool-1", "mcp__executor__linear.create_issue", null);
        yield* Effect.yieldNow;
        assert.isTrue((yield* Queue.poll(changes))._tag === "None");

        // Completed tool call notifies with app slug, and duplicate updates for same id are deduped.
        yield* publishTool("tool-1", "mcp__executor__linear.create_issue", "2026-12-09T12:00:00Z");
        yield* publishTool("tool-1", "mcp__executor__linear.create_issue", "2026-12-09T12:00:00Z");
        assert.deepStrictEqual(yield* Queue.take(changes), { app: "linear" });
        yield* Effect.yieldNow;
        assert.isTrue((yield* Queue.poll(changes))._tag === "None");

        // Tool call on another server is ignored.
        yield* publishTool("tool-2", "mcp__other__linear.create_issue", "2026-12-09T12:00:01Z");
        yield* Effect.yieldNow;
        assert.isTrue((yield* Queue.poll(changes))._tag === "None");

        // Non-namespaced tool notifies all apps, and hyphenated server names normalize `-` -> `_`.
        yield* publishTool("tool-3", "mcp__executor__global_action", "2026-12-09T12:00:02Z");
        assert.deepStrictEqual(yield* Queue.take(changes), {});

        yield* settings.updateSettings({ mcpAppPages: { server: "my-exec" } });
        yield* publishTool("tool-4", "mcp__my_exec__notes.update", "2026-12-09T12:00:03Z");
        assert.deepStrictEqual(yield* Queue.take(changes), { app: "notes" });
      }).pipe(
        Effect.scoped,
        withToken,
        Effect.provide(pagesLayer(fake).pipe(Layer.provide(eventSinkLayer))),
      );
    }),
  );
});
