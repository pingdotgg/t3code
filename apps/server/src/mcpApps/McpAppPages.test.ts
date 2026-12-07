import { assert, describe, it } from "@effect/vitest";
import type { McpAppRequestError } from "@t3tools/contracts";
import { readMcpAppReference } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../config.ts";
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
            hidden: false,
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
            hidden: false,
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
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(fake.requests.length, 1);
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "items.show_items", arguments: {} })),
        "unauthorized",
      );
      assert.strictEqual(fake.requests.length, 2);
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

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

      fake.deploy([inbox, { ...items, pages: { "ui://items/list.html": "<ol></ol>" } }]);
      const redeployed = yield* open("items.show_item", { id: "1" });
      assert.notStrictEqual(redeployed.document.attachmentId, first.document.attachmentId);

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
        hidden._tag === "ready" ? hidden.apps.map((app) => [app.id, app.hidden, app.rows]) : [],
        [
          ["mcp-apps-inbox", true, []],
          ["items", true, []],
        ],
      );

      yield* settings.updateSettings({ mcpAppPages: { hidden: [], server: "" } });
      assert.deepStrictEqual(yield* pages.list, { _tag: "off" });
      assert.strictEqual(yield* reason(open("items.show_items")), "pages-off");
      assert.isFalse(yield* pages.documentAllowed(first.document.attachmentId));
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("keeps a page to its own app's tools and documents", () => {
    const fake = makeFakeExecutor({ apps: [inbox, items] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const source = yield* pages.source("mcp-apps-inbox.list_inbox");
      assert.strictEqual(
        yield* reason(source.callTool("items.show_items", {})),
        "tool-not-callable",
      );
      assert.strictEqual(
        yield* reason(source.readResource(pageUri("items", "ui://items/list.html"))),
        "not-a-page",
      );
      const result = yield* source.callTool("mcp-apps-inbox.mark_read", { id: "m1" });
      assert.deepStrictEqual(plain(result.structuredContent), { id: "m1", unread: false });
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });
});
