// oxlint-disable effecttsgo/node-builtin-import -- Drives the real Perl pipe against a stub MCP endpoint.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { relayEndpoint, startRelay } from "./AcpMcpRelay.ts";

const hasPerl =
  HostProcess.Platform.defaultValue() !== "win32" &&
  NodeChildProcess.spawnSync("perl", ["-e", "1"], { stdio: "ignore" }).status === 0;

const firstLine = (stream: NodeJS.ReadableStream) =>
  new Promise<string>((resolve) => {
    let buffered = "";
    stream.on("data", (chunk) => {
      buffered += String(chunk);
      const newline = buffered.indexOf("\n");
      if (newline >= 0) resolve(buffered.slice(0, newline));
    });
  });

describe("AcpMcpRelay", () => {
  const base = "http://127.0.0.1:3773/mcp";

  it("relays only to this server's own MCP routes", () => {
    expect(relayEndpoint(base, base)).toBe(base);
    expect(relayEndpoint(base, `${base}/up/linear`)).toBe(`${base}/up/linear`);
    for (const requested of [
      "http://127.0.0.1:3773/api/orchestration",
      "http://127.0.0.1:3773/mcp/up/../../api",
      "http://127.0.0.1:3774/mcp",
      "http://169.254.169.254/mcp",
      `${base}x`,
      "not a url",
    ]) {
      expect(relayEndpoint(base, requested)).toBeUndefined();
    }
  });

  it.live.skipIf(!hasPerl)("relays an agent's calls and abandons them when its pipe dies", () =>
    Effect.gen(function* () {
      let callStarted!: () => void;
      let callAbandoned!: () => void;
      const started = new Promise<void>((resolve) => (callStarted = resolve));
      const abandoned = new Promise<void>((resolve) => (callAbandoned = resolve));
      const stub = NodeHttp.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += String(chunk)));
        request.on("end", () => {
          const message = JSON.parse(body) as { id: number; method: string };
          if (message.method === "tools/call") {
            response.on("close", callAbandoned);
            callStarted();
            return;
          }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { authorization: request.headers.authorization },
            }),
          );
        });
      });
      const port = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<number>((resolve) =>
              stub.listen(0, "127.0.0.1", () =>
                resolve((stub.address() as NodeNet.AddressInfo).port),
              ),
            ),
        ),
        () => Effect.sync(() => stub.close()),
      );
      const endpoint = `http://127.0.0.1:${port}/mcp`;
      const bridge = yield* startRelay("perl", endpoint);
      const agent = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(bridge.command, [...bridge.args], {
            env: {
              ...process.env,
              T3_ACP_MCP_ENDPOINT: endpoint,
              T3_ACP_MCP_AUTHORIZATION: "Bearer agent",
            },
          }),
        ),
        (child) => Effect.sync(() => child.kill("SIGKILL")),
      );
      const answer = firstLine(agent.stdout);
      agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      expect(JSON.parse(yield* Effect.promise(() => answer))).toMatchObject({
        id: 1,
        result: { authorization: "Bearer agent" },
      });

      agent.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} })}\n`,
      );
      yield* Effect.promise(() => started);
      agent.kill("SIGKILL");
      yield* Effect.promise(() => abandoned);
    }).pipe(Effect.scoped),
  );
});
