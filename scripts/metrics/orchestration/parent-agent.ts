#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-date -- A standalone ACP agent process with no Effect runtime.
// The orchestrator's ACP agent for orchestration-scale: it calls the MCP tools its session was
// handed when the harness posts to its loopback /call, and a `[[hold]]` prompt stays open until
// /release. The port lands in <control dir>/parent-agent.json on each prompt, which the probe
// session never sends. Usage: parent-agent.ts <control dir>
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface McpEndpoint {
  readonly url: string;
  readonly authorization: string;
}

interface PromptRecord {
  readonly text: string;
  /** The prompt without T3's instruction blocks, for reading what a wake says. */
  readonly body: string;
  readonly receivedAt: number;
  endedAt: number | null;
  stopReason: string | null;
}

const MODEL = { modelId: "bench-parent", name: "Bench parent" };
const MCP_PROTOCOL_VERSION = "2025-06-18";

const controlDir = process.argv[2];
if (controlDir === undefined) throw new Error("usage: parent-agent.ts <control dir>");

const send = (message: JsonRpcMessage) => {
  const line = JSON.stringify({ jsonrpc: "2.0", ...message });
  trace(`out ${line}`);
  process.stdout.write(`${line}\n`);
};

let endpoint: McpEndpoint | undefined;
let mcpSessionId: string | undefined;
let mcpReady: Promise<void> | undefined;
let nextMcpId = 1;
const sessions = new Map<string, { release: (() => void) | undefined }>();
const prompts: PromptRecord[] = [];
let holding: string | null = null;

/** The T3 server entry in session/new: a stdio bridge carries its URL and bearer in env. */
function endpointFrom(params: Record<string, unknown>): McpEndpoint | undefined {
  const servers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
  for (const server of servers as ReadonlyArray<Record<string, unknown>>) {
    if (server.name !== "t3-code") continue;
    const pairs = (
      Array.isArray(server.env) ? server.env : Array.isArray(server.headers) ? server.headers : []
    ) as ReadonlyArray<{
      name: string;
      value: string;
    }>;
    const value = (name: string) => pairs.find((pair) => pair.name.toLowerCase() === name)?.value;
    const url = typeof server.url === "string" ? server.url : value("t3_acp_mcp_endpoint");
    const authorization = value("authorization") ?? value("t3_acp_mcp_authorization");
    if (url !== undefined && authorization !== undefined) return { url, authorization };
  }
  return undefined;
}

/** One MCP request; answers come as JSON or as a server-sent event stream. */
async function mcpPost(message: Record<string, unknown>): Promise<unknown> {
  if (endpoint === undefined) throw new Error("no T3 MCP server in this session");
  const response = await fetch(endpoint.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: endpoint.authorization,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      ...(mcpSessionId === undefined ? {} : { "mcp-session-id": mcpSessionId }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  });
  mcpSessionId = response.headers.get("mcp-session-id") ?? mcpSessionId;
  const body = await response.text();
  if (response.status >= 300) throw new Error(`MCP ${response.status}: ${body.slice(0, 500)}`);
  if (!("id" in message) || body.trim() === "") return undefined;
  const payloads = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? body
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)) as JsonRpcMessage)
    : [JSON.parse(body) as JsonRpcMessage];
  const answer = payloads.find((payload) => payload.id === message.id);
  if (answer === undefined) throw new Error(`MCP gave no answer to ${String(message.method)}`);
  if (answer.error !== undefined) throw new Error(`MCP error: ${JSON.stringify(answer.error)}`);
  return answer.result;
}

function ensureMcp() {
  mcpReady ??= (async () => {
    await mcpPost({
      id: nextMcpId++,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "t3-bench-parent", version: "1" },
      },
    });
    await mcpPost({ method: "notifications/initialized" });
  })().catch((error: unknown) => {
    mcpReady = undefined;
    throw error;
  });
  return mcpReady;
}

async function callTool(name: string, args: unknown) {
  await ensureMcp();
  const started = performance.now();
  const result = (await mcpPost({
    id: nextMcpId++,
    method: "tools/call",
    params: { name, arguments: args },
  })) as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: ReadonlyArray<{ text?: string }>;
  };
  const ms = performance.now() - started;
  const text = result.content?.map((part) => part.text ?? "").join("") ?? "";
  let value: unknown = result.structuredContent;
  if (value === undefined) {
    try {
      value = JSON.parse(text);
    } catch {
      value = text;
    }
  }
  return { ms, isError: result.isError === true, value };
}

const server = NodeHttp.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const answer = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const body =
      chunks.length === 0
        ? {}
        : (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
    const handle = async () => {
      switch (`${request.method} ${request.url}`) {
        case "GET /state":
          return { holding, hasEndpoint: endpoint !== undefined, prompts };
        case "GET /tools": {
          await ensureMcp();
          const listed = (await mcpPost({ id: nextMcpId++, method: "tools/list", params: {} })) as {
            tools: ReadonlyArray<{
              name: string;
              inputSchema?: { properties?: Record<string, unknown> };
            }>;
          };
          return {
            tools: listed.tools.map((tool) => tool.name),
            inputs: Object.fromEntries(
              listed.tools.map((tool) => [
                tool.name,
                Object.keys(tool.inputSchema?.properties ?? {}),
              ]),
            ),
          };
        }
        case "POST /call":
          return await callTool(String(body.name), body.arguments ?? {});
        case "POST /release": {
          const session = holding === null ? undefined : sessions.get(holding);
          const release = session?.release;
          if (release === undefined) return { released: false };
          release();
          return { released: true };
        }
        default:
          throw Object.assign(new Error(`unknown ${request.method} ${request.url}`), {
            status: 404,
          });
      }
    };
    handle().then(
      (value) => answer(200, value),
      (error: Error & { status?: number }) => answer(error.status ?? 500, { error: error.message }),
    );
  });
});
const listening = new Promise<number>((resolve) =>
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    resolve(typeof address === "object" && address !== null ? address.port : 0);
  }),
);

async function announce(sessionId: string) {
  const port = await listening;
  const file = NodePath.join(controlDir!, "parent-agent.json");
  NodeFS.writeFileSync(`${file}.tmp`, JSON.stringify({ port, pid: process.pid, sessionId }));
  NodeFS.renameSync(`${file}.tmp`, file);
}

function promptText(params: Record<string, unknown>) {
  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  return (blocks as ReadonlyArray<{ type?: string; text?: string; resource?: { text?: string } }>)
    .map((block) => block.text ?? block.resource?.text ?? "")
    .join("\n");
}

async function handleRequest(message: JsonRpcMessage): Promise<unknown> {
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
        },
        authMethods: [],
        agentInfo: { name: "t3-bench-parent", version: "1" },
      };
    case "session/new":
    case "session/load": {
      const sessionId =
        message.method === "session/load"
          ? String(params.sessionId)
          : `parent-${process.pid}-${Date.now()}`;
      endpoint = endpointFrom(params) ?? endpoint;
      mcpSessionId = undefined;
      mcpReady = undefined;
      sessions.set(sessionId, { release: undefined });
      return {
        ...(message.method === "session/new" ? { sessionId } : {}),
        models: { currentModelId: MODEL.modelId, availableModels: [MODEL] },
      };
    }
    case "session/prompt": {
      const sessionId = String(params.sessionId);
      const session = sessions.get(sessionId) ?? { release: undefined };
      sessions.set(sessionId, session);
      const text = promptText(params);
      const record: PromptRecord = {
        text: text.slice(-2_000),
        body: text
          .replace(/<(t3_code_instructions|pull_request_linking)>[\s\S]*?<\/\1>/g, "")
          .trim()
          .slice(0, 1_500),
        receivedAt: Date.now(),
        endedAt: null,
        stopReason: null,
      };
      prompts.push(record);
      // A busy server can evict the ACP process between turns. Keep the delivery evidence across loads.
      NodeFS.appendFileSync(
        NodePath.join(controlDir!, "prompts.ndjson"),
        JSON.stringify({
          receivedAt: record.receivedAt,
          wake: !text.includes("[[hold]]") && !text.includes("[[reply:"),
          sample: record.body.slice(0, 600),
          completed: Array.from(
            text.matchAll(/Delegated task (\S+)[^\n]*?\[completed\]/g),
            (match) => match[1],
          ),
        }) + "\n",
      );
      let stopReason = "end_turn";
      // Registered before announcing, so a cancel sent meanwhile still ends the hold.
      let held: Promise<string> | undefined;
      if (text.includes("[[hold]]")) {
        holding = sessionId;
        held = new Promise<string>((resolve) => {
          session.release = () => resolve("end_turn");
          (session as { cancel?: () => void }).cancel = () => resolve("cancelled");
        });
      }
      await announce(sessionId);
      if (held !== undefined) {
        stopReason = await held;
        holding = null;
        session.release = undefined;
      }
      const marker = /\[\[reply:([\w-]+)\]\]/.exec(text)?.[1];
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: marker === undefined ? "ok" : `pong ${marker}` },
          },
        },
      });
      record.endedAt = Date.now();
      record.stopReason = stopReason;
      return { stopReason };
    }
    case "session/close":
      sessions.delete(String(params.sessionId));
      return {};
    case "authenticate":
    case "session/set_mode":
    case "session/set_model":
    case "session/set_config_option":
      return {};
    default:
      throw Object.assign(new Error(`Method not found: ${message.method}`), { code: -32601 });
  }
}

const trace = (line: string) => {
  if (process.env.T3_BENCH_PARENT_TRACE)
    NodeFS.appendFileSync(
      NodePath.join(controlDir, "trace.log"),
      `${Date.now()} ${line.slice(0, 400)}\n`,
    );
};
const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  trace(`in ${line}`);
  if (line.trim().length === 0) return;
  const message = JSON.parse(line) as JsonRpcMessage;
  if (message.method === undefined) return;
  if (message.id === undefined || message.id === null) {
    if (message.method === "session/cancel") {
      const session = sessions.get(String(message.params?.sessionId)) as
        | { cancel?: () => void }
        | undefined;
      session?.cancel?.();
    }
    return;
  }
  const id = message.id;
  handleRequest(message).then(
    (result) => send({ id, result }),
    (error: Error & { code?: number }) =>
      send({ id, error: { code: error.code ?? -32603, message: error.message } }),
  );
});
input.on("close", () => process.exit(0));
