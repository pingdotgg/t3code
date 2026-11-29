// Invoked by the server's provider MCP watch test, using only its loopback fixtures.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { PI_T3_MCP_EXTENSION_SOURCE } from "../src/server/mcpExtensionSource.ts";
import { buildPiRpcLaunch } from "../src/server/mcpInjection.ts";

const [binary, url] = process.argv.slice(2);
const { T3_TEST_MCP_ENDPOINT: endpoint, T3_TEST_MCP_AUTH: authorizationHeader } = process.env;
NodeAssert.ok(
  binary && NodePath.isAbsolute(binary) && url && endpoint && authorizationHeader,
  "Expected an absolute Codey binary path and native MCP fixture config",
);
NodeAssert.equal(new URL(endpoint).hostname, "127.0.0.1");

const link = "link_pull_request";
const watch = "watch_pull_request";
const toolId = (name: string) => `mcp__t3-code__${name}`;
type ModelRequest = {
  model: string;
  tools?: ReadonlyArray<{ name: string }>;
  messages: ReadonlyArray<{ content: ReadonlyArray<{ content?: string; is_error?: boolean }> }>;
};
type Step = (request: ModelRequest) => { tool: string; input: object } | void;
type RpcEvent = {
  type: string;
  id?: string;
  success?: boolean;
  data?: { sessionFile?: string };
  messages?: ReadonlyArray<{ stopReason: string }>;
};
const search =
  (name: string, alreadyLoaded = false): Step =>
  (request) => {
    if (alreadyLoaded)
      NodeAssert.ok(
        request.tools?.some((tool) => tool.name === toolId(name)),
        toolId(name),
      );
    else NodeAssert.ok(!request.tools?.some((tool) => tool.name === toolId(name)), toolId(name));
    return { tool: "tool_search", input: { query: name, limit: 1 } };
  };
const lastResult = (request: ModelRequest) => {
  const block = request.messages.at(-1)?.content[0];
  NodeAssert.ok(
    block && !block.is_error && typeof block.content === "string",
    JSON.stringify(block),
  );
  return block.content;
};
const call =
  (name: string, alreadyLoaded = false): Step =>
  (request) => {
    const expected = alreadyLoaded ? "Already loaded in this session:" : "Loaded 1 tool.";
    const result = lastResult(request);
    NodeAssert.ok(
      result.includes(expected) && result.includes(toolId(name)),
      `Expected ${toolId(name)} in the ${alreadyLoaded ? "already-loaded" : "newly loaded"} result. Got: ${result}`,
    );
    return { tool: toolId(name), input: { url } };
  };
const expectResult =
  (fields: Record<string, boolean>): Step =>
  (request) => {
    const result = JSON.parse(lastResult(request)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(fields)) NodeAssert.equal(result[name], value);
  };

let steps: Step[] = [];
let callOrdinal = 0;
let failure: unknown;
const server = NodeHttp.createServer(async (req, res) => {
  try {
    NodeAssert.equal(req.url?.split("?")[0], "/v1/messages");
    const request = JSON.parse(
      Buffer.concat(await Array.fromAsync(req)).toString(),
    ) as ModelRequest;
    const step = steps.shift();
    NodeAssert.ok(step, "Unexpected model request");
    const action = step(request);
    if (action)
      NodeAssert.ok(
        request.tools?.some(({ name }) => name === action.tool),
        action.tool,
      );
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const emit = (type: string, fields: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    emit("message_start", {
      message: {
        id: "fixture",
        type: "message",
        role: "assistant",
        content: [],
        model: request.model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    });
    emit("content_block_start", {
      index: 0,
      content_block: action
        ? { type: "tool_use", id: `call_${++callOrdinal}`, name: action.tool, input: {} }
        : { type: "text", text: "" },
    });
    emit("content_block_delta", {
      index: 0,
      delta: action
        ? { type: "input_json_delta", partial_json: JSON.stringify(action.input) }
        : { type: "text_delta", text: "Fixture done" },
    });
    emit("content_block_stop", { index: 0 });
    emit("message_delta", {
      delta: { stop_reason: action ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 12 },
    });
    emit("message_stop", {});
    res.end();
  } catch (error) {
    failure = error;
    res.writeHead(400).end();
  }
});

const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "y3-codey-pr-mcp-"));
try {
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  const address = server.address();
  NodeAssert.ok(address && typeof address !== "string");
  const agentDir = NodePath.join(home, "agent");
  const workspace = NodePath.join(home, "workspace");
  const extensionPath = NodePath.join(home, "mcp.ts");
  await NodeFSP.mkdir(agentDir);
  await NodeFSP.mkdir(workspace);
  await NodeFSP.writeFile(extensionPath, PI_T3_MCP_EXTENSION_SOURCE);
  await NodeFSP.writeFile(
    NodePath.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: `http://127.0.0.1:${address.port}`,
          api: "anthropic-messages",
          apiKey: "synthetic-test-key",
          models: [{ id: "fixture" }],
        },
      },
    }),
  );

  const run = async (turns: Step[][], sessionPath?: string) => {
    const launch = buildPiRpcLaunch({
      family: "codey",
      runtimeMode: "full-access",
      launchArgs: ["--offline", "--no-approve", "--provider", "fixture", "--model", "fixture"],
      environment: { HOME: home, CODEY_CODING_AGENT_DIR: agentDir, PATH: process.env.PATH },
      extensionPath,
      mcpSession: {
        endpoint,
        authorizationHeader,
        environmentId: EnvironmentId.make("fixture"),
        threadId: ThreadId.make("fixture"),
        providerInstanceId: ProviderInstanceId.make("codey"),
        providerSessionId: "fixture",
        browserToolsAvailable: false,
      },
      sessionPath,
    });
    const child = NodeChildProcess.spawn(binary, launch.args, {
      cwd: workspace,
      env: launch.env,
      stdio: ["pipe", "pipe", "inherit"],
      signal: AbortSignal.timeout(15_000),
    });
    // Subscribe before reading stdout so an early exit cannot race the assertion below.
    const exited = NodeEvents.once(child, "exit").then(
      ([status]) => status,
      () => null,
    );
    const lines = NodeReadline.createInterface({ input: child.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    const next = async () => {
      const item = await iterator.next();
      NodeAssert.ok(!item.done, "Native Codey exited without completing the fixture");
      const event = JSON.parse(item.value) as RpcEvent;
      if (
        (event.type === "response" && !event.success) ||
        (event.type === "agent_end" && event.messages?.at(-1)?.stopReason === "error")
      ) {
        throw failure ?? new Error(JSON.stringify(event));
      }
      return event;
    };
    try {
      for (const turn of turns) {
        steps = [...turn];
        child.stdin.write(
          JSON.stringify({ type: "prompt", message: "Use the Y3 PR fixture tools" }) + "\n",
        );
        for (;;) {
          if ((await next()).type === "agent_settled") break;
        }
        NodeAssert.ifError(failure);
        NodeAssert.equal(steps.length, 0);
      }
      child.stdin.write(JSON.stringify({ type: "get_state", id: "state" }) + "\n");
      for (;;) {
        const event = await next();
        if (event.id !== "state") continue;
        const sessionFile = event.data?.sessionFile;
        NodeAssert.ok(typeof sessionFile === "string");
        return sessionFile;
      }
    } finally {
      child.stdin.end();
      lines.close();
      NodeAssert.equal(await exited, 0, "Native Codey fixture did not exit cleanly");
    }
  };
  const sessionPath = await run([
    [search(link), call(link), expectResult({ alreadyLinked: false })],
    [search(watch), call(watch), expectResult({ watching: true, wasWatching: false })],
    [search(watch, true), call(watch, true), expectResult({ watching: true, wasWatching: true })],
  ]);
  await run(
    [
      [
        search(link, true),
        call(link, true),
        (request) => {
          expectResult({ alreadyLinked: true })(request);
          return search(watch, true)(request);
        },
        call(watch, true),
        expectResult({ watching: true, wasWatching: true }),
      ],
    ],
    sessionPath,
  );
} finally {
  server.closeAllConnections();
  server.close();
  await NodeFSP.rm(home, { recursive: true, force: true });
}
