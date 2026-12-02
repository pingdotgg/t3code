// Invoked by the server's provider MCP watch test, using only its loopback fixtures.
import * as NodeAssert from "node:assert/strict";
import { type ModelRequest, type Step, withCodeyMcpFixture } from "./codey-mcp-fixture.ts";

const [binary, url] = process.argv.slice(2);
const { T3_TEST_MCP_ENDPOINT: endpoint, T3_TEST_MCP_AUTH: authorizationHeader } = process.env;
NodeAssert.ok(
  binary && url && endpoint && authorizationHeader,
  "Expected a Codey binary path and native MCP fixture config",
);

const link = "link_pull_request";
const watch = "watch_pull_request";
const toolId = (name: string) => `mcp__t3-code__${name}`;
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

await withCodeyMcpFixture({ binary, endpoint, authorizationHeader }, async (run) => {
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
});
