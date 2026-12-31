import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { SocietyBusEvent, SocietyEngine } from "@t3tools/society/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { requestUrl } from "../requestUrl.ts";
import * as SocietyRuntime from "./societyRuntime.ts";

const SOCIETY_MCP_BASE_PATH = "/mcp/base";
const SOCIETY_API_PREFIX = "/api/society";
const SOCIETY_EVENTS_PATH = "/api/society/events";

class SocietyHttpError extends Schema.TaggedError<SocietyHttpError>()("SocietyHttpError", {
  cause: Schema.optional(Schema.Defect()),
}) {}

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
};

const SSE_KEEPALIVE_INTERVAL = "20 seconds";

/** A plain HTTP request as the society handlers see it, so they can be tested without a server. */
export interface SocietyHttpRequestInput {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly bodyText: string;
}

export interface SocietyHttpResponseOutput {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

function jsonError(
  status: number,
  error: string,
  message: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): SocietyHttpResponseOutput {
  return {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
    body: JSON.stringify({ error, message }),
  };
}

function parseBody(
  bodyText: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * The `POST`/`GET`/`DELETE` `/mcp/base` handler. Auth is the per-agent bearer token the society
 * issues, never a T3 session: the MCP server refuses browser origins itself.
 */
export async function handleSocietyMcpHttp(
  engine: SocietyEngine,
  request: SocietyHttpRequestInput,
): Promise<SocietyHttpResponseOutput> {
  const parsed = parseBody(request.bodyText);
  const body = parsed.ok ? parsed.value : undefined;
  return engine.handleMcpRequest({
    method: request.method,
    headers: request.headers,
    body,
  });
}

/** The `/api/society/*` handler for everything except the SSE event stream. */
export async function handleSocietyApiHttp(
  engine: SocietyEngine,
  request: SocietyHttpRequestInput,
): Promise<SocietyHttpResponseOutput> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "POST") {
    return jsonError(405, "invalid_request", `Method ${request.method} is not allowed`, {
      allow: "GET, POST",
    });
  }
  let body: unknown = undefined;
  if (method === "POST") {
    const parsed = parseBody(request.bodyText);
    if (!parsed.ok) {
      return jsonError(400, "invalid_request", "The request body must be valid JSON");
    }
    body = parsed.value;
  }
  return engine.handleApiRequest({
    method,
    pathname: request.pathname,
    searchParams: request.searchParams,
    body,
  });
}

function toHttpResponse(output: SocietyHttpResponseOutput): HttpServerResponse.HttpServerResponse {
  if (output.body.length === 0) {
    return HttpServerResponse.empty({ status: output.status, headers: output.headers });
  }
  const contentType = output.headers["content-type"];
  return HttpServerResponse.text(output.body, {
    status: output.status,
    headers: output.headers,
    ...(contentType === undefined ? {} : { contentType }),
  });
}

function authFailureResponse(error: unknown): HttpServerResponse.HttpServerResponse {
  if (EnvironmentAuth.isServerAuthCredentialError(error)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "unauthorized", message: "A valid T3 Code session is required." },
      { status: 401, headers: { "cache-control": "no-store", "www-authenticate": "Bearer" } },
    );
  }
  return HttpServerResponse.jsonUnsafe(
    { error: "internal", message: "The session could not be checked." },
    { status: 500, headers: { "cache-control": "no-store" } },
  );
}

function scopeRequiredResponse(): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    { error: "insufficient_scope", message: "This session lacks the scope this route requires." },
    { status: 403, headers: { "cache-control": "no-store" } },
  );
}

const readBodyText = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<string> =>
  request.text.pipe(Effect.catchCause(() => Effect.succeed("")));

const readUrl = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<URL> =>
  Effect.succeed(
    Option.getOrElse(requestUrl(request), () => new URL(request.url, "http://127.0.0.1")),
  );

const authenticate = Effect.fn("SocietyHttp.authenticate")(function* (
  request: HttpServerRequest.HttpServerRequest,
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const result = yield* auth.authenticateHttpRequest(request).pipe(Effect.result);
  if (result._tag === "Failure") {
    return { ok: false as const, response: authFailureResponse(result.failure) };
  }
  if (!result.success.scopes.includes(scope)) {
    return { ok: false as const, response: scopeRequiredResponse() };
  }
  return { ok: true as const, session: result.success };
});

const mcpBaseRoute = HttpRouter.add(
  "*",
  SOCIETY_MCP_BASE_PATH,
  Effect.gen(function* () {
    const runtime = yield* SocietyRuntime.SocietyRuntime;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = yield* readUrl(request);
    const bodyText = yield* readBodyText(request);
    const response = yield* Effect.tryPromise({
      try: () =>
        handleSocietyMcpHttp(runtime.engine, {
          method: request.method,
          pathname: url.pathname,
          searchParams: url.searchParams,
          headers: request.headers,
          bodyText,
        }),
      catch: (cause) => new SocietyHttpError({ cause }),
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("The society MCP handler failed", { cause }).pipe(
          Effect.as(jsonError(500, "internal", "The society MCP server could not answer.")),
        ),
      ),
    );
    return toHttpResponse(response);
  }),
);

function formatSseHelloFrame(instanceId: string, seq: number): string {
  return `event: hello\nid: ${instanceId}:${seq}\ndata: ${JSON.stringify({ instanceId, seq })}\n\n`;
}

function formatSseEventFrame(instanceId: string, event: SocietyBusEvent): string {
  return `event: society\nid: ${instanceId}:${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
}

const eventsRoute = HttpRouter.add(
  "GET",
  SOCIETY_EVENTS_PATH,
  Effect.gen(function* () {
    const runtime = yield* SocietyRuntime.SocietyRuntime;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = yield* readUrl(request);
    const authenticated = yield* authenticate(request, AuthOrchestrationReadScope);
    if (!authenticated.ok) return authenticated.response;

    const engine = runtime.engine;
    const instanceId = engine.events.instanceId;
    const rawAfter = (
      request.headers["last-event-id"] ??
      url.searchParams.get("after") ??
      url.searchParams.get("since") ??
      ""
    ).trim();
    const parseAfterSeq = (): number => {
      if (rawAfter.length === 0) return 0;
      const colon = rawAfter.indexOf(":");
      if (colon > 0) {
        const clientInstance = rawAfter.slice(0, colon);
        if (clientInstance !== instanceId) return 0;
        const parsed = Number(rawAfter.slice(colon + 1));
        return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
      }
      const parsed = Number(rawAfter);
      if (!Number.isFinite(parsed) || parsed < 0) return 0;
      const seq = Math.trunc(parsed);
      return seq > engine.events.latestSeq() ? 0 : seq;
    };
    const afterSeq = parseAfterSeq();

    const events = Stream.callback<SocietyBusEvent>((queue) =>
      Effect.gen(function* () {
        let lastSeq = afterSeq;
        const deliver = (event: SocietyBusEvent) => {
          if (event.seq <= lastSeq) return;
          lastSeq = event.seq;
          Queue.offerUnsafe(queue, event);
        };
        // Subscribe first so nothing emitted during the replay is lost; `deliver` drops the overlap.
        const unsubscribe = engine.events.subscribe(deliver);
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        for (const event of engine.events.since(afterSeq)) deliver(event);
        return Effect.void;
      }),
    );
    const heartbeat = Stream.tick(SSE_KEEPALIVE_INTERVAL).pipe(Stream.map(() => ": keepalive\n\n"));
    const hello = Stream.make(formatSseHelloFrame(instanceId, afterSeq));
    const frames = Stream.concat(
      hello,
      events.pipe(
        Stream.map((event) => formatSseEventFrame(instanceId, event)),
        Stream.merge(heartbeat, { haltStrategy: "left" }),
      ),
    ).pipe(Stream.encodeText);
    return HttpServerResponse.stream(frames, {
      contentType: "text/event-stream",
      headers: {
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }),
);

const apiHandler = Effect.gen(function* () {
  const runtime = yield* SocietyRuntime.SocietyRuntime;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = yield* readUrl(request);
  const method = request.method.toUpperCase();
  const authenticated = yield* authenticate(
    request,
    method === "GET" ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope,
  );
  if (!authenticated.ok) return authenticated.response;
  const bodyText = method === "POST" ? yield* readBodyText(request) : "";
  const response = yield* Effect.tryPromise({
    try: () =>
      handleSocietyApiHttp(runtime.engine, {
        method,
        pathname: url.pathname,
        searchParams: url.searchParams,
        headers: request.headers,
        bodyText,
      }),
    catch: (cause) => new SocietyHttpError({ cause }),
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("The society API handler failed", { cause }).pipe(
        Effect.as(jsonError(500, "internal", "The society API could not answer.")),
      ),
    ),
  );
  return toHttpResponse(response);
});

const apiRoutes = Layer.mergeAll(
  HttpRouter.add("GET", `${SOCIETY_API_PREFIX}/*`, apiHandler),
  HttpRouter.add("POST", `${SOCIETY_API_PREFIX}/*`, apiHandler),
);

export const layer = Layer.mergeAll(mcpBaseRoute, eventsRoute, apiRoutes);
