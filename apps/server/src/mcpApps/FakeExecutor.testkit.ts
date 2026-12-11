import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpAppPages from "./McpAppPages.ts";

/**
 * One app as Executor's `native-apps.ts` declares it: each tool is `<slug>.<tool>`, carries its
 * app page wrapped as `ui://<slug>/<encodeURIComponent(own uri)>`, and answers a returned object
 * as JSON text plus `structuredContent`.
 */
export interface FakeExecutorApp {
  readonly slug: string;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly title?: string;
    readonly required?: ReadonlyArray<string>;
    readonly readOnly: boolean;
    readonly visibility?: ReadonlyArray<"model" | "app">;
    /** The app's own `ui://` URI. */
    readonly uri: string;
    readonly value: (args: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>;
  }>;
  /** HTML each of the app's own `ui://` URIs serves. */
  readonly pages: Readonly<Record<string, string>>;
}

export interface FakeExecutorRequest {
  readonly method: string;
  readonly session: string | undefined;
  readonly authorization: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface FakeExecutorOptions {
  readonly apps: ReadonlyArray<FakeExecutorApp>;
  /** Tools per `tools/list` page. */
  readonly pageSize?: number;
  /** Every request gets this status and an empty body, as a server refusing the token. */
  readonly status?: number;
  /** Answer every request as `text/event-stream`: a priming event, a notification, CRLF, split chunks. */
  readonly stream?: boolean;
}

export const pageUri = (slug: string, uri: string) =>
  slug === "" ? uri : `ui://${slug}/${encodeURIComponent(uri)}`;

const declaredTools = (apps: ReadonlyArray<FakeExecutorApp>) =>
  apps.flatMap((app) =>
    app.tools.map((tool) => ({
      app,
      value: tool.value,
      tool: {
        name: app.slug === "" ? tool.name : `${app.slug}.${tool.name}`,
        ...(tool.title === undefined ? {} : { title: tool.title }),
        description: tool.name,
        inputSchema: {
          type: "object",
          properties: {},
          ...(tool.required === undefined ? {} : { required: tool.required }),
        },
        annotations: { readOnlyHint: tool.readOnly, destructiveHint: !tool.readOnly },
        _meta: {
          ui: {
            resourceUri: pageUri(app.slug, tool.uri),
            ...(tool.visibility === undefined ? {} : { visibility: tool.visibility }),
          },
        },
      },
    })),
  );

/** SSE that a strict parser must reassemble: priming, an unrelated notification, CRLF, multi-line data. */
const eventStream = (message: unknown) => {
  const json = JSON.stringify(message, null, 1);
  const data = json
    .split("\n")
    .map((line) => `data: ${line}`)
    .join("\r\n");
  const text = [
    "id: 0\r\ndata: \r\n\r\n",
    `event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "working" } })}\r\n\r\n`,
    `event: message\r\nid: 1\r\n${data}\r\n\r\n`,
  ].join("");
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 7) {
        controller.enqueue(bytes.slice(offset, offset + 7));
      }
      controller.close();
    },
  });
};

/** An Executor MCP server reached in memory as an `HttpClient`, with a log of what it was asked. */
export const makeFakeExecutor = (options: FakeExecutorOptions) => {
  const requests: Array<FakeExecutorRequest> = [];
  const closedSessions: Array<string> = [];
  const sessions = new Set<string>();
  let sessionCount = 0;
  let apps = options.apps;

  const reply = (
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): { readonly result: unknown } | { readonly error: { code: number; message: string } } => {
    const tools = declaredTools(apps);
    switch (method) {
      case "initialize":
        return {
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "executor", version: "1" },
          },
        };
      case "tools/list": {
        const size = options.pageSize ?? tools.length;
        const start = typeof params.cursor === "string" ? Number(params.cursor) : 0;
        const next = start + size;
        return {
          result: {
            tools: tools.slice(start, next).map(({ tool }) => tool),
            ...(next < tools.length ? { nextCursor: String(next) } : {}),
          },
        };
      }
      case "tools/call": {
        const found = tools.find(({ tool }) => tool.name === params.name);
        if (found === undefined) {
          return { error: { code: -32602, message: `Tool '${String(params.name)}' not found` } };
        }
        const args = (params.arguments ?? {}) as Readonly<Record<string, unknown>>;
        const value = found.value(args);
        return {
          result: {
            content: [{ type: "text", text: JSON.stringify(value) }],
            structuredContent: value,
          },
        };
      }
      case "resources/read": {
        const html = apps
          .flatMap((app) => Object.entries(app.pages).map(([uri, page]) => ({ app, uri, page })))
          .find(({ app, uri }) => pageUri(app.slug, uri) === params.uri)?.page;
        if (html === undefined) {
          return { error: { code: -32603, message: `Resource '${String(params.uri)}' not found` } };
        }
        return {
          result: {
            contents: [
              {
                uri: params.uri,
                mimeType: MCP_APP_MIME_TYPE,
                text: html,
                _meta: {
                  ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
                },
              },
            ],
          },
        };
      }
      default:
        return { result: {} };
    }
  };

  const answer = (body: string, headers: Readonly<Record<string, string>>): Response => {
    const message = JSON.parse(body) as {
      readonly id?: number | string;
      readonly method: string;
      readonly params?: Readonly<Record<string, unknown>>;
    };
    const session = headers["mcp-session-id"];
    requests.push({
      method: message.method,
      session,
      authorization: headers.authorization,
      headers: { ...headers },
      params: message.params ?? {},
    });
    if (options.status !== undefined) return new Response("", { status: options.status });
    if (message.method !== "initialize" && (session === undefined || !sessions.has(session))) {
      return new Response("", { status: 404 });
    }
    if (message.id === undefined) return new Response(null, { status: 202 });
    const responseHeaders: Record<string, string> = {};
    if (message.method === "initialize") {
      sessionCount += 1;
      const assigned = `session-${sessionCount}`;
      sessions.add(assigned);
      responseHeaders["mcp-session-id"] = assigned;
    }
    const answered = {
      jsonrpc: "2.0",
      id: message.id,
      ...reply(message.method, message.params ?? {}),
    };
    return options.stream === true
      ? new Response(eventStream(answered), {
          headers: { ...responseHeaders, "content-type": "text/event-stream" },
        })
      : Response.json(answered, { headers: responseHeaders });
  };

  const client = HttpClient.make((request) => {
    const body =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
    if (request.method === "DELETE") {
      const session = request.headers["mcp-session-id"];
      if (session !== undefined) closedSessions.push(session);
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
      );
    }
    const response = answer(body, request.headers);
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });

  return {
    client,
    requests,
    closedSessions,
    /** Forgets every session, as a restarted server does. */
    expireSessions: () => sessions.clear(),
    /** Redeploys the apps, as a new app version does. */
    deploy: (next: ReadonlyArray<FakeExecutorApp>) => {
      apps = next;
    },
  };
};

const INBOX_URI = "ui://mcp-apps-inbox/inbox.html";

const MESSAGES = [
  { id: "m1", from: "Ada", subject: "Hello", date: "2026-12-01", snippet: "Hi", unread: true },
];

/**
 * Executor's `mcp-apps-inbox` test app, plus what the sidebar convention adds: `read_message`, a
 * page that needs an argument, `mark_read`, an app-only operation, and `list_items`, which lists
 * the messages as sidebar rows.
 */
export const inbox: FakeExecutorApp = {
  slug: "mcp-apps-inbox",
  tools: [
    {
      name: "list_inbox",
      readOnly: true,
      uri: INBOX_URI,
      value: () => ({ messages: MESSAGES }),
    },
    {
      name: "read_message",
      title: "Message",
      required: ["id"],
      readOnly: true,
      uri: INBOX_URI,
      value: (args) => ({ messages: MESSAGES.filter((message) => message.id === args.id) }),
    },
    {
      name: "list_items",
      readOnly: true,
      visibility: ["app"],
      uri: INBOX_URI,
      value: () => ({
        items: [
          ...MESSAGES.map((message) => ({
            id: message.id,
            title: message.subject,
            subtitle: message.from,
            tool: "read_message",
            arguments: { id: message.id },
          })),
          {
            id: "prefixed",
            title: "Slug included",
            tool: "mcp-apps-inbox.read_message",
            arguments: {},
          },
          { id: "operation", title: "Not a page", tool: "mark_read", arguments: {} },
          { id: "", title: "No id", tool: "read_message", arguments: {} },
        ],
      }),
    },
    {
      name: "mark_read",
      required: ["id"],
      readOnly: false,
      visibility: ["app"],
      uri: INBOX_URI,
      value: (args) => ({ id: args.id, unread: false }),
    },
  ],
  pages: { [INBOX_URI]: '<!doctype html><title>Inbox</title><ul id="messages"></ul>' },
};

const ITEMS_URI = "ui://items/list.html";

/** The app-authoring sample's `show_items`; `show_item` is a page that needs an argument. */
export const items: FakeExecutorApp = {
  slug: "items",
  tools: [
    {
      name: "show_items",
      title: "Items",
      readOnly: true,
      uri: ITEMS_URI,
      value: () => ({ items: [{ id: "1", text: "milk" }] }),
    },
    {
      name: "show_item",
      required: ["id"],
      readOnly: true,
      uri: ITEMS_URI,
      value: (args) => ({ items: [{ id: args.id, text: "milk" }] }),
    },
  ],
  pages: { [ITEMS_URI]: '<!doctype html><ul id="items"></ul>' },
};

const settingsWith = (overrides: { readonly server?: string; readonly hidden?: Array<string> }) =>
  ServerSettings.ServerSettingsService.layerTest({
    mcpServers: {
      executor: {
        enabled: false,
        transport: {
          type: "http",
          url: "https://executor.test/mcp",
          headers: [
            {
              name: "Authorization",
              value: "Bearer ${T3CODE_WORKSPACE_MCP_TOKEN}",
              sensitive: false,
            },
          ],
        },
      },
    },
    mcpAppPages: { server: overrides.server ?? "executor", hidden: overrides.hidden ?? [] },
  });

/** The real `McpAppPages` against a fake Executor named `executor` in `mcpServers`. */
export const pagesLayer = (
  fake: ReturnType<typeof makeFakeExecutor>,
  overrides: { readonly server?: string; readonly hidden?: Array<string> } = {},
) =>
  McpAppPages.layer.pipe(
    Layer.provideMerge(settingsWith(overrides)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "mcp-app-pages-" })),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
    Layer.provideMerge(NodeServices.layer),
    Layer.orDie,
  );

/** The token the `executor` entry's `${T3CODE_WORKSPACE_MCP_TOKEN}` header reads. */
export const withToken = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(HostProcess.Environment, { T3CODE_WORKSPACE_MCP_TOKEN: "env-token" }),
  );
