import { MCP_SERVER_NAME, MCP_TOOLS } from "../protocol/index.ts";
import type { SocietyEngine } from "./engine.ts";

/**
 * The `base` MCP server over stateless Streamable HTTP: plain JSON-RPC 2.0 per request, no
 * session, no server-initiated stream. Browser `Origin` headers are refused outright, the same
 * boundary as T3's own `/mcp`.
 */

export interface McpHttpRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
}

export interface McpHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
};

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const SERVER_VERSION = "1.0.0";

type JsonRpcId = string | number | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerOf(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function jsonResponse(status: number, value: unknown): McpHttpResponse {
  return { status, headers: JSON_HEADERS, body: JSON.stringify(value) };
}

function rpcError(id: JsonRpcId, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", error: { code, message }, id };
}

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", result, id };
}

interface MessageOutcome {
  /** The JSON-RPC response to send, or null for a notification (HTTP 202, empty body). */
  readonly response: Record<string, unknown> | null;
  /** True when the message itself was malformed (HTTP 400). */
  readonly invalid: boolean;
}

async function handleMessage(
  engine: SocietyEngine,
  callerId: string,
  raw: unknown,
): Promise<MessageOutcome> {
  if (!isRecord(raw)) {
    return {
      response: rpcError(null, -32600, "Invalid Request: not a JSON-RPC object"),
      invalid: true,
    };
  }
  const id = raw.id;
  const rpcId: JsonRpcId =
    typeof id === "string" || typeof id === "number" || id === null ? id : null;
  const hasId = "id" in raw && id !== undefined;
  const method = raw.method;

  // Any notification (no id) is accepted silently: nothing to answer.
  if (!hasId) return { response: null, invalid: false };

  if (typeof method !== "string" || method.length === 0) {
    return {
      response: rpcError(rpcId, -32600, "Invalid Request: method must be a non-empty string"),
      invalid: true,
    };
  }

  switch (method) {
    case "initialize": {
      const params = isRecord(raw.params) ? raw.params : {};
      const requested = params.protocolVersion;
      const protocolVersion =
        typeof requested === "string" && requested.length > 0
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
      return {
        response: rpcResult(rpcId, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: SERVER_VERSION },
        }),
        invalid: false,
      };
    }
    case "ping":
      return { response: rpcResult(rpcId, {}), invalid: false };
    case "tools/list":
      return { response: rpcResult(rpcId, { tools: MCP_TOOLS }), invalid: false };
    case "tools/call": {
      const params = isRecord(raw.params) ? raw.params : {};
      const name = params.name;
      if (typeof name !== "string" || name.length === 0) {
        return {
          response: rpcError(rpcId, -32602, "Invalid params: tools/call needs a tool name"),
          invalid: false,
        };
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        const result = await engine.callTool(callerId, name, args);
        return {
          response: rpcResult(rpcId, {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          }),
          invalid: false,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A tool error the calling model can read and act on: never a hung call or a 500.
        return {
          response: rpcResult(rpcId, {
            isError: true,
            content: [{ type: "text", text: message }],
          }),
          invalid: false,
        };
      }
    }
    default:
      return {
        response: rpcError(rpcId, -32601, `Method not found: ${method}`),
        invalid: false,
      };
  }
}

export async function handleMcpRequest(
  engine: SocietyEngine,
  req: McpHttpRequest,
): Promise<McpHttpResponse> {
  // A browser always sends Origin on cross-origin requests (and on same-origin POSTs); refusing
  // it keeps a web page from reaching the endpoint even if it learns a token.
  const origin = headerOf(req.headers, "origin");
  if (origin !== undefined && origin.length > 0) {
    return jsonResponse(
      403,
      rpcError(null, -32000, "Browser origins are not allowed on the MCP endpoint"),
    );
  }

  const authorization = headerOf(req.headers, "authorization");
  const caller = engine.registry.resolveToken(authorization);
  if (!caller) {
    return {
      status: 401,
      headers: {
        ...JSON_HEADERS,
        "www-authenticate": "Bearer",
      },
      body: JSON.stringify(
        rpcError(
          null,
          -32001,
          authorization
            ? "Unknown or revoked agent token"
            : "Missing agent token: send Authorization: Bearer <agent token>",
        ),
      ),
    };
  }

  const method = req.method.toUpperCase();

  if (method === "DELETE") {
    // Stateless: there is no session to close.
    return { status: 204, headers: {}, body: "" };
  }

  if (method === "GET") {
    // No server-initiated SSE stream: agents get their messages through their turns.
    return {
      status: 405,
      headers: { ...JSON_HEADERS, allow: "POST, DELETE" },
      body: JSON.stringify(
        rpcError(null, -32000, "Method not allowed: /mcp/base is stateless; use POST"),
      ),
    };
  }

  if (method !== "POST") {
    return {
      status: 405,
      headers: { ...JSON_HEADERS, allow: "POST, DELETE" },
      body: JSON.stringify(rpcError(null, -32000, `Method not allowed: ${req.method}`)),
    };
  }

  const body = req.body;
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return jsonResponse(400, rpcError(null, -32600, "Invalid Request: empty batch"));
    }
    const responses: Record<string, unknown>[] = [];
    let invalid = false;
    for (const item of body) {
      const outcome = await handleMessage(engine, caller.id, item);
      if (outcome.invalid) invalid = true;
      if (outcome.response) responses.push(outcome.response);
    }
    if (responses.length === 0) return { status: 202, headers: {}, body: "" };
    // A batch of nothing but malformed messages is a client error; anything else is a 200.
    const allInvalid = invalid && responses.every((response) => "error" in response);
    return jsonResponse(allInvalid ? 400 : 200, responses);
  }

  if (!isRecord(body)) {
    return jsonResponse(
      400,
      rpcError(null, -32600, "Invalid Request: body must be a JSON-RPC object or batch"),
    );
  }

  const outcome = await handleMessage(engine, caller.id, body);
  if (!outcome.response) return { status: 202, headers: {}, body: "" };
  return jsonResponse(outcome.invalid ? 400 : 200, outcome.response);
}
