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
  fastigheter,
  makeFakeExecutor,
  mallar,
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
  it.effect("lists page tools, sidebar pages and rows from every tools/list page", () => {
    const fake = makeFakeExecutor({ apps: [fastigheter, mallar], pageSize: 2 });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list;
      assert.deepStrictEqual(state, {
        _tag: "ready",
        server: "executor",
        apps: [
          {
            id: "fastigheter",
            hidden: false,
            pages: [
              {
                pageTool: "fastigheter.open",
                title: "Fastigheter",
                resourceUri: pageUri("fastigheter", "ui://fastigheter/index.html"),
                sidebar: true,
              },
              {
                pageTool: "fastigheter.property",
                title: "Fastighet",
                resourceUri: pageUri("fastigheter", "ui://fastigheter/property.html"),
                sidebar: false,
              },
            ],
            rows: [
              {
                id: "p1",
                title: "Södra Hamnen 11",
                subtitle: "Malmö",
                pageTool: "fastigheter.property",
                arguments: { id: "p1" },
              },
            ],
          },
          {
            id: "mallar",
            hidden: false,
            pages: [
              {
                pageTool: "mallar.open",
                title: "Mallar",
                resourceUri: pageUri("mallar", "ui://mallar/index.html"),
                sidebar: true,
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
      assert.isTrue(fake.requests.every((r) => r.authorization === "Bearer env-token"));

      // McpClient keeps app-only tools, so an app can call its own operations.
      const source = yield* pages.source("fastigheter.open");
      const tools = yield* source.listTools;
      assert.deepStrictEqual(
        tools.map((tool) => [tool.name, tool._meta]),
        [
          [
            "fastigheter.open",
            { ui: { resourceUri: pageUri("fastigheter", "ui://fastigheter/index.html") } },
          ],
          [
            "fastigheter.property",
            { ui: { resourceUri: pageUri("fastigheter", "ui://fastigheter/property.html") } },
          ],
          [
            "fastigheter.save",
            {
              ui: {
                resourceUri: pageUri("fastigheter", "ui://fastigheter/index.html"),
                visibility: ["app"],
              },
            },
          ],
          [
            "fastigheter.list_items",
            {
              ui: {
                resourceUri: pageUri("fastigheter", "ui://fastigheter/index.html"),
                visibility: ["app"],
              },
            },
          ],
        ],
      );
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("reads event-stream replies", () => {
    const fake = makeFakeExecutor({ apps: [mallar], stream: true });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list;
      assert.strictEqual(state._tag, "ready");
      assert.deepStrictEqual(state._tag === "ready" ? state.apps.map((app) => app.id) : [], [
        "mallar",
      ]);
      const opened = yield* pages.open({ pageTool: "mallar.open", arguments: {} });
      assert.deepStrictEqual(plain(opened.toolCall.result), {
        content: [{ type: "text", text: '{"tool":"mallar.open","arguments":{}}' }],
        structuredContent: { tool: "mallar.open", arguments: {} },
      });
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("auth denial is final until asked again", () => {
    const fake = makeFakeExecutor({ apps: [mallar], status: 401 });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const state = yield* pages.list;
      assert.strictEqual(state._tag, "denied");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(fake.requests.length, 1);
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "mallar.open", arguments: {} })),
        "unauthorized",
      );
      assert.strictEqual(fake.requests.length, 2);
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("rebuilds an expired session once and sends the call once", () => {
    const fake = makeFakeExecutor({ apps: [mallar] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      yield* pages.list;
      fake.expireSessions();
      const source = yield* pages.source("mallar.open");
      yield* source.callTool("mallar.open", { q: 1 });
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
    const fake = makeFakeExecutor({ apps: [fastigheter, mallar] });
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

      const first = yield* open("fastigheter.property", { id: "p1" });
      assert.deepStrictEqual(plain(first.toolCall), {
        arguments: { id: "p1" },
        result: {
          content: [
            { type: "text", text: '{"tool":"fastigheter.property","arguments":{"id":"p1"}}' },
          ],
          structuredContent: { tool: "fastigheter.property", arguments: { id: "p1" } },
        },
      });
      assert.match(
        first.document.attachmentId,
        /^mcp-app-pages-[0-9a-f]{12}-[0-9a-f]{12}-[0-9a-f-]{36}-html$/,
      );
      assert.strictEqual(first.document.server, "executor");
      assert.strictEqual(first.document.tool, "fastigheter.property");
      const stored = yield* fileSystem.readFileString(
        path.join(config.attachmentsDir, `${first.document.attachmentId}.html`),
      );
      assert.include(stored, "<p>Fastighet</p>");

      const again = yield* open("fastigheter.property", { id: "p2" });
      assert.strictEqual(again.document.attachmentId, first.document.attachmentId);

      fake.deploy([
        {
          ...fastigheter,
          pages: { ...fastigheter.pages, "ui://fastigheter/property.html": "<p>v2</p>" },
        },
        mallar,
      ]);
      const redeployed = yield* open("fastigheter.property", { id: "p1" });
      assert.notStrictEqual(redeployed.document.attachmentId, first.document.attachmentId);

      assert.isTrue(yield* pages.documentAllowed(first.document.attachmentId));
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "fastigheter.save", arguments: {} })),
        "not-a-page",
      );
      assert.strictEqual(
        yield* reason(pages.open({ pageTool: "fastigheter.gone", arguments: {} })),
        "not-a-page",
      );

      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ mcpAppPages: { hidden: ["fastigheter"] } });
      assert.strictEqual(yield* reason(open("fastigheter.open")), "app-hidden");
      assert.strictEqual(yield* reason(pages.source("fastigheter.open")), "app-hidden");
      assert.isFalse(yield* pages.documentAllowed(first.document.attachmentId));
      const hidden = yield* pages.list;
      assert.deepStrictEqual(
        hidden._tag === "ready"
          ? hidden.apps.map((app) => [app.id, app.hidden, app.rows.length])
          : [],
        [
          ["fastigheter", true, 0],
          ["mallar", false, 0],
        ],
      );

      yield* settings.updateSettings({ mcpAppPages: { hidden: [], server: "" } });
      assert.deepStrictEqual(yield* pages.list, { _tag: "off" });
      assert.strictEqual(yield* reason(open("mallar.open")), "pages-off");
      assert.isFalse(yield* pages.documentAllowed(first.document.attachmentId));
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });

  it.effect("keeps a page to its own app's tools and documents", () => {
    const fake = makeFakeExecutor({ apps: [fastigheter, mallar] });
    return Effect.gen(function* () {
      const pages = yield* McpAppPages.McpAppPages;
      const source = yield* pages.source("fastigheter.open");
      assert.strictEqual(yield* reason(source.callTool("mallar.open", {})), "tool-not-callable");
      assert.strictEqual(
        yield* reason(source.readResource(pageUri("mallar", "ui://mallar/index.html"))),
        "not-a-page",
      );
      const result = yield* source.callTool("fastigheter.save", { name: "x" });
      assert.deepStrictEqual(plain(result.structuredContent), {
        tool: "fastigheter.save",
        arguments: { name: "x" },
      });
    }).pipe(withToken, Effect.provide(pagesLayer(fake)));
  });
});
