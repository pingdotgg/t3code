#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import
// ACP v1 test agent: advertises the session capabilities in --capabilities (or
// T3_ACP_LIFECYCLE_CAPABILITIES), answers each method minimally and appends every
// message it receives to the --log (or T3_ACP_REQUEST_LOG_PATH) JSON-lines file.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const argument = (name: string) =>
  process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);

const capabilities = new Set(
  (argument("capabilities") ?? process.env.T3_ACP_LIFECYCLE_CAPABILITIES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0),
);
const logPath = argument("log") ?? process.env.T3_ACP_REQUEST_LOG_PATH;

interface JsonRpcMessage {
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: { readonly sessionId?: string; readonly cwd?: string };
}

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const advertise = (name: string) => (capabilities.has(name) ? { [name]: {} } : {});
const sessions = new Map<string, { cwd: string }>();
let nextSession = 1;

const results: Record<string, (params: JsonRpcMessage["params"]) => unknown> = {
  initialize: () => ({
    protocolVersion: 1,
    agentInfo: { name: "acp-session-lifecycle-agent", version: "0.0.0" },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: {
        ...advertise("list"),
        ...advertise("resume"),
        ...advertise("close"),
        ...advertise("delete"),
      },
    },
  }),
  authenticate: () => ({}),
  "session/new": (params) => {
    const sessionId = `lifecycle-${process.pid}-${nextSession++}`;
    sessions.set(sessionId, { cwd: params?.cwd ?? process.cwd() });
    return { sessionId };
  },
  "session/load": () => ({}),
  "session/resume": () => ({}),
  "session/list": () => ({
    sessions: [...sessions].map(([sessionId, session]) => ({ sessionId, ...session })),
  }),
  "session/prompt": (params) => {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
      },
    });
    return { stopReason: "end_turn" };
  },
  "session/close": () => ({}),
  "session/delete": () => ({}),
};

const gatedBy: Record<string, string> = {
  "session/list": "list",
  "session/resume": "resume",
  "session/close": "close",
  "session/delete": "delete",
};

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim().length === 0) return;
  const message = JSON.parse(line) as JsonRpcMessage;
  if (message.method === undefined) return;
  if (logPath !== undefined) {
    NodeFS.appendFileSync(
      logPath,
      `${JSON.stringify({ method: message.method, params: message.params })}\n`,
    );
  }
  if (message.id === undefined || message.id === null) return;
  const gate = gatedBy[message.method];
  const result = gate === undefined || capabilities.has(gate) ? results[message.method] : undefined;
  send(
    result === undefined
      ? {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        }
      : { jsonrpc: "2.0", id: message.id, result: result(message.params) },
  );
});
