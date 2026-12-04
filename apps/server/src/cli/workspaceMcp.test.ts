import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import { cli } from "../binCli.ts";
import { serveFakeExecutor, type McpCall } from "../mcpApps/WorkspaceMcp.testkit.ts";

const TOKEN = "tok-cli-7d21";

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

const printed = TestConsole.logLines.pipe(
  Effect.map((lines) => lines.flatMap((line) => String(line).split("\n"))),
);

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    NetService.layer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_WORKSPACE_MCP_TOKEN: TOKEN } })),
  ),
)((it) => {
  it.effect("prints one PASS line per phase for an endpoint that serves its apps", () =>
    Effect.gen(function* () {
      const calls: Array<McpCall> = [];
      const url = yield* serveFakeExecutor(calls, {
        apps: {
          "plana-mallar": "<!doctype html><p>Mallar</p>",
          "plana-lagstiftning": "<!doctype html><p>Lagstiftning</p>",
        },
      });
      yield* runCli(["workspace-mcp", "check", "--url", url, "--expect", "plana-mallar"]);
      const lines = yield* printed;
      assert.deepEqual(
        lines.map((line) => line.split(" ").slice(0, 2).join(" ")),
        [
          "PASS configuration",
          "PASS connect",
          "PASS authorize",
          "PASS discover",
          "PASS render",
          "PASS tools",
        ],
      );
      assert.include(lines, "PASS discover 2 apps: plana-mallar, plana-lagstiftning");
      assert.include(lines, "PASS tools 3 tools, including call");
      assert.isTrue(calls.every((call) => call.authorization === `Bearer ${TOKEN}`));
      assert.notInclude(
        calls.map((call) => call.method),
        "tools/call",
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(TestConsole.layer))),
  );

  it.effect("prints FAIL with the phase and fails when the server refuses the token", () =>
    Effect.gen(function* () {
      const url = yield* serveFakeExecutor([], { status: 403 });
      const error = yield* runCli(["workspace-mcp", "check", "--url", url]).pipe(Effect.flip);
      assert.deepInclude(error, { _tag: "WorkspaceMcpCheckFailedError", phase: "authorize" });
      const lines = yield* printed;
      assert.lengthOf(lines, 1);
      assert.match(lines[0]!, /^FAIL authorize .* refused the token with HTTP 403\./);
      assert.include(lines[0]!, `Run again: t3 workspace-mcp check --url ${url}/`);
      assert.notInclude(lines[0]!, TOKEN);
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(TestConsole.layer))),
  );
});
