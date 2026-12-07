import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

/** One app as Executor declares it: tools named `<slug>.<tool>`, pages wrapped as `ui://<slug>/…`. */
export interface FakeExecutorApp {
  readonly slug: string;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly title?: string;
    readonly required?: ReadonlyArray<string>;
    readonly visibility?: ReadonlyArray<"model" | "app">;
    /** The app's own `ui://` URI; Executor wraps it per app. */
    readonly uri: string;
  }>;
  /** HTML each of the app's own `ui://` URIs serves. */
  readonly pages: Readonly<Record<string, string>>;
  /** `list_items` answer; the tool is declared only when this is set. */
  readonly items?: ReadonlyArray<unknown>;
}

export interface FakeExecutorRequest {
  readonly method: string;
  readonly session: string | undefined;
  readonly authorization: string | undefined;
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

export const pageUri = (slug: string, uri: string) => `ui://${slug}/${encodeURIComponent(uri)}`;

const declaredTools = (apps: ReadonlyArray<FakeExecutorApp>) =>
  apps.flatMap((app) => {
    const tools = [
      ...app.tools,
      ...(app.items === undefined
        ? []
        : [{ name: "list_items", visibility: ["app"] as const, uri: Object.keys(app.pages)[0]! }]),
    ];
    return tools.map((tool) => ({
      app,
      tool: {
        name: `${app.slug}.${tool.name}`,
        ...("title" in tool && tool.title !== undefined ? { title: tool.title } : {}),
        inputSchema: {
          type: "object",
          ...("required" in tool && tool.required !== undefined ? { required: tool.required } : {}),
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
        _meta: {
          ui: {
            resourceUri: pageUri(app.slug, tool.uri),
            ...(tool.visibility === undefined ? {} : { visibility: tool.visibility }),
          },
        },
      },
    }));
  });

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
  const sessions = new Set<string>();
  let sessionCount = 0;
  let apps = options.apps;

  const result = (method: string, params: Readonly<Record<string, unknown>>): unknown => {
    const tools = declaredTools(apps);
    switch (method) {
      case "initialize":
        return {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "executor", version: "1" },
        };
      case "tools/list": {
        const size = options.pageSize ?? tools.length;
        const start = typeof params.cursor === "string" ? Number(params.cursor) : 0;
        const next = start + size;
        return {
          tools: tools.slice(start, next).map(({ tool }) => tool),
          ...(next < tools.length ? { nextCursor: String(next) } : {}),
        };
      }
      case "tools/call": {
        const found = tools.find(({ tool }) => tool.name === params.name);
        if (found === undefined) {
          return { content: [{ type: "text", text: "Unknown tool" }], isError: true };
        }
        if (found.tool.name === `${found.app.slug}.list_items`) {
          const structuredContent = { items: found.app.items ?? [] };
          return { content: [{ type: "text", text: "items" }], structuredContent };
        }
        const structuredContent = { tool: found.tool.name, arguments: params.arguments ?? {} };
        return {
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
      }
      case "resources/read": {
        const app = apps.find((candidate) =>
          Object.keys(candidate.pages).some((uri) => pageUri(candidate.slug, uri) === params.uri),
        );
        const own = Object.keys(app?.pages ?? {}).find(
          (uri) => pageUri(app!.slug, uri) === params.uri,
        );
        return {
          contents:
            app === undefined || own === undefined
              ? []
              : [
                  {
                    uri: params.uri,
                    mimeType: MCP_APP_MIME_TYPE,
                    text: app.pages[own],
                    _meta: { ui: { prefersBorder: false } },
                  },
                ],
        };
      }
      default:
        return {};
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
    const reply = {
      jsonrpc: "2.0",
      id: message.id,
      result: result(message.method, message.params ?? {}),
    };
    return options.stream === true
      ? new Response(eventStream(reply), {
          headers: { ...responseHeaders, "content-type": "text/event-stream" },
        })
      : Response.json(reply, { headers: responseHeaders });
  };

  const client = HttpClient.make((request) => {
    const body =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
    const response =
      request.method === "DELETE"
        ? new Response(null, { status: 200 })
        : answer(body, request.headers);
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });

  return {
    client,
    requests,
    /** Forgets every session, as a restarted server does. */
    expireSessions: () => sessions.clear(),
    /** Redeploys the apps, as a new app version does. */
    deploy: (next: ReadonlyArray<FakeExecutorApp>) => {
      apps = next;
    },
  };
};
