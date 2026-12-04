import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  HttpClient,
  HttpClientResponse,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

export interface McpCall {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | undefined;
}

export interface FakeExecutorOptions {
  /** Each app's slug and the HTML its root `ui://` resource returns. */
  readonly apps?: Readonly<Record<string, string>>;
  readonly tools?: ReadonlyArray<string>;
  /** Every request gets this HTTP status and an empty body, as a server refusing the token. */
  readonly status?: number;
  readonly answerToolCall?: (attempt: number) => Response;
}

const uiUri = (slug: string) => `ui://executor/${slug}/index.html`;

/** How a fake Executor answers one MCP request. */
const answer = (
  calls: Array<McpCall>,
  options: FakeExecutorOptions,
  call: McpCall,
  params: { readonly uri?: string },
): Response => {
  calls.push(call);
  if (options.status !== undefined) return new Response("", { status: options.status });
  if (call.method === "tools/call" && options.answerToolCall) {
    return options.answerToolCall(calls.filter(({ method }) => method === "tools/call").length);
  }
  const apps = Object.entries(options.apps ?? { "plana-mallar": "<!doctype html><p>Mallar</p>" });
  const result =
    call.method === "resources/list"
      ? {
          resources: apps.map(([slug]) => ({
            uri: uiUri(slug),
            name: slug,
            mimeType: MCP_APP_MIME_TYPE,
          })),
        }
      : call.method === "resources/read"
        ? {
            contents: apps
              .filter(([slug]) => uiUri(slug) === params.uri)
              .map(([slug, html]) => ({
                uri: uiUri(slug),
                mimeType: MCP_APP_MIME_TYPE,
                text: html,
              })),
          }
        : call.method === "tools/list"
          ? { tools: (options.tools ?? ["search", "describe", "call"]).map((name) => ({ name })) }
          : {};
  return Response.json({ jsonrpc: "2.0", id: 1, result }, { headers: { "mcp-session-id": "s1" } });
};

const parseRpc = (body: string) =>
  JSON.parse(body) as { readonly method: string; readonly params?: { readonly uri?: string } };

/** An Executor MCP server, reached in memory as an `HttpClient`. */
export const fakeExecutor = (calls: Array<McpCall>, options: FakeExecutorOptions = {}) =>
  HttpClient.make((request) => {
    const body =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
    const rpc = body === "" ? { method: request.method } : parseRpc(body);
    const call = {
      url: request.url,
      method: rpc.method,
      authorization: request.headers.authorization,
    };
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, answer(calls, options, call, rpc.params ?? {})),
    );
  });

/** The same fake Executor on a local port, for code that brings its own `HttpClient`. */
export const serveFakeExecutor = (calls: Array<McpCall>, options: FakeExecutorOptions = {}) =>
  Effect.gen(function* () {
    const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const rpc = parseRpc(yield* request.text.pipe(Effect.orDie));
        const call = {
          url: request.url,
          method: rpc.method,
          authorization: request.headers.authorization,
        };
        return HttpServerResponse.fromWeb(answer(calls, options, call, rpc.params ?? {}));
      }),
    ).pipe(Effect.provideContext(server));
    const { address } = yield* HttpServer.HttpServer.pipe(Effect.provideContext(server));
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    return `http://127.0.0.1:${address.port}`;
  });
