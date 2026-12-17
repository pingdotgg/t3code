// oxlint-disable effecttsgo/node-builtin-import -- Node owns the eval's loopback transport and command-line parsing.
import { t3AcpPromptWithInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- the fixture reads tool definitions registered by McpHttpServer.
import { McpServer, Tool } from "effect/ai";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeHttp from "node:http";
import * as NodeUtil from "node:util";

import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import * as McpHttpServer from "../../apps/server/src/mcp/McpHttpServer.ts";
import * as McpToolExposure from "../../apps/server/src/mcp/McpToolExposure.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { makeAntigravityAcpRuntime } from "../../apps/server/src/provider/acp/AntigravityAcpSupport.ts";
import { cases, passed, taskId } from "./acp-background-wait-cases.ts";
import { makeBackgroundWait } from "./backgroundWait.ts";

const exposureMode = "deferred-proxy";
const sessionKey = "background-wait-eval";
const validation = {
  name: "validation_start",
  description: "Start the requested validation in the background. Returns the running task's ID.",
  inputSchema: { type: "object", properties: {} },
};
const describeTool = (tool: Tool.Any) => ({
  name: tool.name,
  description: Tool.getDescription(tool) ?? "",
  inputSchema: advertisedJsonSchema(tool),
});
const orchestratorTools = Object.values(OrchestratorToolkit.tools).map(describeTool);
const request = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      method: Schema.String,
      params: Schema.optional(
        Schema.Struct({
          protocolVersion: Schema.optional(Schema.String),
          name: Schema.optional(Schema.String),
          arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      ),
    }),
  ),
);
const isArguments = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isWaitResult = Schema.is(Schema.Struct({ matched: Schema.Array(Schema.String) }));

const serveFixture = Effect.fn("AcpBackgroundWaitEval.serveFixture")(function* (
  listTools: (url: string) => ReadonlyArray<unknown>,
  onCall: (
    url: string,
    params: ReturnType<typeof request>["params"],
  ) => Promise<{ value: unknown; isError: boolean }>,
) {
  const server = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const http = NodeHttp.createServer(async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        let body = "";
        try {
          for await (const chunk of req) body += String(chunk);
          const { id, method, params } = request(body);
          if (id === undefined) {
            res.writeHead(202).end();
            return;
          }
          let result;
          switch (method) {
            case "initialize":
              result = {
                protocolVersion: params?.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "background-wait-eval", version: "1" },
              };
              break;
            case "tools/list":
              result = { tools: listTools(req.url ?? "") };
              break;
            case "tools/call": {
              const { value, isError } = await onCall(req.url ?? "", params);
              result = {
                content: [{ type: "text", text: JSON.stringify(value) }],
                structuredContent: value,
                isError,
              };
              break;
            }
            default:
              result = {};
          }
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        } catch {
          res.writeHead(400).end();
        }
      });
      return new Promise<typeof http>((resolve, reject) => {
        http.once("error", reject);
        http.listen(0, "127.0.0.1", () => resolve(http));
      });
    }),
    (http) =>
      Effect.sync(() => {
        http.close();
        http.closeAllConnections();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* Effect.die(new Error("The validation fixture did not bind a TCP port."));
  }
  return `http://127.0.0.1:${address.port}`;
});

const sample = Effect.fn("AcpBackgroundWaitEval.sample")(function* (
  testCase: (typeof cases)[number],
  options: { tokenFile: string; baseline: boolean; model: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-background-wait-" });
  const gemini = path.join(temp, "gemini");
  const profile = path.join(gemini, "antigravity-acp");
  const cwd = path.join(temp, "workspace");
  yield* fs.makeDirectory(profile, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(cwd);
  const tokenPath = path.join(profile, "antigravity-oauth-token");
  yield* fs.copyFile(options.tokenFile, tokenPath);
  yield* fs.chmod(tokenPath, 0o600);

  const registry = yield* Layer.build(
    McpHttpServer.layerToolSearch.pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer)),
  );
  const proxyTools = Context.get(registry, McpServer.McpServer).tools.map(({ tool }) => ({
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
  }));
  const t3Tools = [...orchestratorTools, ...proxyTools];
  const exposure = McpToolExposure.make(
    () => t3Tools,
    () => Effect.void,
  );
  const wait = yield* makeBackgroundWait([taskId], { holdsTurnForBackgroundWait: true });
  const runPromise = Effect.runPromiseWith(yield* Effect.context());

  let started = false;
  let calls = 0;
  let matched = false;
  const onCall = async (server: string, input: ReturnType<typeof request>["params"]) => {
    const args = input?.arguments;
    if (server === "/validation" && input?.name === validation.name) {
      started = true;
      return { value: { taskId, status: "running" }, isError: false };
    }
    if (server === "/mcp" && input?.name === McpToolExposure.TOOL_SEARCH) {
      const tools = await runPromise(
        exposure.search(sessionKey, typeof args?.query === "string" ? args.query : "", {
          mode: exposureMode,
        }),
      );
      return { value: { tools }, isError: false };
    }
    if (
      server === "/mcp" &&
      input?.name === McpToolExposure.TOOL_CALL &&
      args?.name === "t3_background_wait"
    ) {
      calls++;
      if (started && isArguments(args.arguments)) {
        const { toolSummary: _toolSummary, ...parameters } = args.arguments;
        const result = await runPromise(wait(parameters));
        const value: unknown = JSON.parse(result.text);
        if (!result.isError && isWaitResult(value) && value.matched.includes(taskId)) {
          matched = parameters.waiting !== false;
        }
        return { value, isError: result.isError };
      }
    }
    return {
      value: { message: "This validation fixture does not handle that call." },
      isError: true,
    };
  };
  const origin = yield* serveFixture(
    (url) =>
      url === "/validation"
        ? [validation]
        : t3Tools.filter(({ name }) => exposure.isListed(sessionKey, name, exposureMode)),
    onCall,
  );
  const runtime = yield* makeAntigravityAcpRuntime({
    cwd,
    childProcessSpawner,
    spawn: {
      command: "agy",
      args: [
        "acp",
        "--gemini-dir",
        gemini,
        "--app-data-dir",
        "antigravity-acp",
        "--disable-telemetry",
      ],
      cwd,
    },
    httpMcpServers: [
      { type: "http", name: "t3-code", url: origin + "/mcp", headers: [] },
      { type: "http", name: "validation", url: origin + "/validation", headers: [] },
    ],
    eagerMcpServers: ["t3-code", "validation"],
  });
  yield* runtime.handleRequestPermission(({ toolCall, options: choices }) => {
    const allowed =
      /^(?:Run mcp_(?:validation_validation_start|t3-code_(?:tool_search|tool_call))\??|MCP Tool (?:validation_start|tool_search|tool_call)\??)$/.test(
        toolCall.title ?? "",
      );
    const choice = allowed ? choices.find(({ kind }) => kind === "allow_once") : undefined;
    return Effect.succeed({
      outcome: choice
        ? { outcome: "selected" as const, optionId: choice.optionId }
        : { outcome: "cancelled" as const },
    });
  });
  yield* runtime.start();
  yield* runtime.setModel(options.model);
  const prompt = t3AcpPromptWithInstructions({
    prompt: testCase.prompt,
    state: {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      hasBackgroundWait: !options.baseline,
      toolExposure: exposureMode,
    },
  });
  const response = yield* runtime.prompt({ prompt: [{ type: "text", text: prompt }] });
  const result = { started, completed: response.stopReason === "end_turn", calls, matched };
  return { ...result, passed: passed(testCase.expectWait, result) };
});

export const runAcpBackgroundWait = Effect.fn("AcpBackgroundWaitEval.run")(function* (
  args: ReadonlyArray<string>,
) {
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: {
      "token-file": { type: "string" },
      out: { type: "string" },
      model: { type: "string", default: "gemini-4-neon" },
      samples: { type: "string", default: "3" },
      baseline: { type: "boolean", default: false },
    },
  });
  const samples = Number(values.samples);
  if (!values["token-file"] || !values.out || !Number.isSafeInteger(samples) || samples < 1) {
    return yield* Effect.die(
      new Error("Pass --token-file <path> --out <directory> and an optional positive --samples."),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const options = {
    tokenFile: values["token-file"],
    model: values.model,
    baseline: values.baseline,
  };
  const rows: Array<
    Effect.Success<ReturnType<typeof sample>> & {
      id: string;
      sample: number;
      model: string;
      baseline: boolean;
    }
  > = [];
  for (const testCase of cases) {
    for (let index = 1; index <= samples; index++) {
      const result = yield* sample(testCase, options).pipe(
        Effect.scoped,
        Effect.timeout("75 seconds"),
        Effect.tapError(() => Effect.logError(`${testCase.id} sample ${index} did not complete.`)),
      );
      rows.push({
        id: testCase.id,
        sample: index,
        model: options.model,
        baseline: options.baseline,
        ...result,
      });
    }
  }
  const summary = cases.map(({ id }) => {
    const count = rows.filter((row) => row.id === id && row.passed).length;
    return { id, passed: count, total: samples, success: count * 2 > samples };
  });
  yield* fs.makeDirectory(values.out, { recursive: true });
  yield* fs.writeFileString(
    path.join(values.out, "results.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  yield* fs.writeFileString(
    path.join(values.out, "summary.md"),
    summary.map(({ id, passed, total }) => `- ${id}: ${passed}/${total}\n`).join(""),
  );
  if (summary.some(({ success }) => !success)) process.exitCode = 1;
});
