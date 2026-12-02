// @effect-diagnostics nodeBuiltinImport:off -- Exercise real stdin/stdout stream behavior.
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeReadline from "node:readline";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ComputerUseService } from "../computerUse/ComputerUseService.ts";
import * as LocalStdioTransport from "../computerUse/LocalStdioTransport.ts";
import { layerFakeHost, privateDirectory } from "../computerUse/transport.testkit.ts";
import { rejectsComputerUseArguments, runStdio, takePairingConfig } from "./computerUseMcp.ts";

it("takes and deletes the private environment input and rejects all business arguments", () => {
  const env = {
    Y3_COMPUTER_USE_PAIRING_CODE: "x".repeat(24),
    Y3_COMPUTER_USE_MCP_SOCKET: "/private/custom.sock",
  };
  expect(takePairingConfig(env)).toEqual({ code: "x".repeat(24), path: "/private/custom.sock" });
  expect(env).not.toHaveProperty("Y3_COMPUTER_USE_PAIRING_CODE");
  expect(takePairingConfig({ Y3_COMPUTER_USE_PAIRING_CODE: "invalid" })).toBeUndefined();
  expect(rejectsComputerUseArguments(["computer-use", "mcp", "x".repeat(24)])).toBe(true);
  expect(rejectsComputerUseArguments(["computer-use", "mcp", "--pairing-code=private"])).toBe(true);
  expect(rejectsComputerUseArguments(["computer-use", "mcp"])).toBe(false);
  expect(rejectsComputerUseArguments(["computer-use", "mcp", "--help"])).toBe(false);
});

it.effect(
  "bridges newline MCP without writing the code to stdout and tears down on stdin EOF",
  () =>
    Effect.gen(function* () {
      const dir = yield* privateDirectory;
      const service = yield* ComputerUseService;
      yield* service.onHostConnected({ supportsObserve: true, supportsControl: false });
      yield* service.setEnabled(true);
      yield* Layer.build(LocalStdioTransport.layer(dir));
      const code = (yield* service.mintExternalPairing()).code;
      const path = NodePath.join(dir, LocalStdioTransport.socketName);
      const input = new NodeStream.PassThrough();
      const output = new NodeStream.PassThrough();
      const lines = NodeReadline.createInterface({ input: output, terminal: false });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          lines.close();
          input.destroy();
          output.destroy();
        }),
      );
      const issuer = lines[Symbol.asyncIterator]();
      const cli = yield* Effect.promise((signal) =>
        runStdio({ code, path }, input, output, signal),
      ).pipe(Effect.forkChild);
      input.write('{"jsonrpc":"2.0","id":1,"method":"init');
      input.write(
        'ialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"Test CLI"},"capabilities":{}}}\n',
      );
      const response = yield* Effect.promise(() => issuer.next());
      expect(response.value).not.toContain(code);
      if (typeof response.value !== "string") throw new Error("Expected an MCP response");
      expect(JSON.parse(response.value)).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: "2025-06-18" },
      });
      expect((yield* service.getState()).externalPairing.activeConnections).toHaveLength(1);
      const revoked = yield* service.stateChanges.pipe(
        Stream.filter((state) => state.externalPairing.activeConnections.length === 0),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      input.end();
      expect(yield* Fiber.join(cli)).toBe(true);
      expect((yield* Fiber.join(revoked))[0]?.externalPairing.activeConnections).toEqual([]);
    }).pipe(Effect.provide(layerFakeHost())),
);
