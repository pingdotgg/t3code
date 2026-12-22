#!/usr/bin/env node
// The server's `t3_learning_search` over stdio, for an agent that runs outside T3 Code.
import * as NodeReadline from "node:readline";
import type { LearningListInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Tool } from "effect/ai";

import * as LearningRecall from "../../apps/server/src/learning/LearningRecall.ts";
import { LearningToolkit } from "../../apps/server/src/mcp/toolkits/learning/tools.ts";
import { layer } from "./memory.ts";

const tool = LearningToolkit.tools.t3_learning_search;
const runtime = ManagedRuntime.make(layer(process.argv[2]!));

const search = Effect.fn("search")(function* (input: Pick<LearningListInput, "query" | "kind">) {
  const recall = yield* LearningRecall.LearningRecall;
  const learnings = yield* recall.search({ ...input, limit: 10 });
  return {
    learnings: learnings.map(({ kind, situation, guidance, reason, projectId }) => ({
      kind,
      situation,
      guidance,
      reason,
      project: projectId,
    })),
  };
});

const answer = async (method: string, params: any) => {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "t3-code", version: "1.0.0" },
      };
    case "tools/list":
      return {
        tools: [
          {
            name: tool.name,
            description: tool.description,
            inputSchema: Tool.getJsonSchema(tool),
            annotations: { readOnlyHint: true },
          },
        ],
      };
    case "tools/call": {
      const found = await runtime.runPromise(search(params.arguments));
      return { content: [{ type: "text", text: JSON.stringify(found) }] };
    }
    default:
      return {};
  }
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = await answer(method, params).then(
    (value) => ({ result: value }),
    (error) => ({ error: { code: -32603, message: String(error) } }),
  );
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...result })}\n`);
}
