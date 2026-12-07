// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local ACP executable.
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { MOBILE, MOBILE_T3_HOME } from "../e2e.config.ts";
import { environmentId, makeState, rpcClient, runPromise } from "./t3.ts";
import { IOS, test } from "./t3-mobile.ts";

const AGENT = "untitled-delegate-agent";
// The flag's two regional indicators straddle unit 77, where a prompt-derived title is cut.
const TASK = `${"x".repeat(75)}🇺🇸 then report back`;
// The parent delegates through T3's real delegate_task tool, with no title. Neither turn ends,
// so the subagent stays running and offers its Stop button.
const ACP = `
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let sessions = 0;
let bridge;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentInfo: { name: "${AGENT}", version: "1.0.0" }, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    bridge = params.mcpServers.find((server) => server.name === "t3-code");
    send({ id, result: { sessionId: "session-" + ++sessions } });
  } else if (method === "session/prompt") {
    // T3 puts its runtime notes ahead of the first message; the child's prompt never matches.
    if (!params.prompt.some((part) => part.text?.includes("Delegate the task."))) continue;
    const input = { task: ${JSON.stringify(TASK)}, target: { providerInstanceId: "${AGENT}", model: "default" } };
    const args = bridge.args.map((arg) => (arg === "acp-mcp-bridge" ? "acp-mcp-call" : arg));
    const env = { ...process.env, ...Object.fromEntries(bridge.env.map((entry) => [entry.name, entry.value])) };
    spawn(bridge.command, [...args, "delegate_task", JSON.stringify(input)], { env, stdio: ["ignore", "ignore", "inherit"] });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "An untitled subagent's Stop button keeps a whole flag",
  IOS,
  async ({ t3, app, screen, device }) => {
    const project = await t3.project("demo", { "untitled-delegate-acp.mjs": ACP });
    const origin = `http://${MOBILE.host}:${MOBILE.serverPort}`;
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(MOBILE_T3_HOME, origin);
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make(AGENT),
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [NodePath.join(project, "untitled-delegate-acp.mjs")],
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );
    const { cli } = makeState(MOBILE_T3_HOME, { T3CODE_PORT: String(MOBILE.serverPort) });
    const started = await runPromise(
      cli([
        "thread",
        "start",
        project,
        "Delegate the task.",
        "--title",
        "Untitled subagent",
        "--provider",
        AGENT,
        "--model",
        "default",
        "--json",
      ]),
    );
    const { threadId } = JSON.parse(started.stdout) as { threadId: string };

    await t3.open();
    // A working thread is listed behind this button, not as a row.
    await screen.getByRole("button", "1 working thread").waitFor({ timeout: 120_000 });
    const environment = await runPromise(environmentId(origin));
    await device.openLink(`t3code-dev://threads/${environment}/${threadId}`, {
      app: "com.t3tools.t3code.dev",
    });
    await device.alert("accept").catch(() => {});

    await screen.getByRole("button", /^Open agents/).tap({ timeout: 60_000 });
    const stop = screen.getByRole("button", /^Stop agent x{75}/);
    await stop.waitFor({ timeout: 30_000 });
    try {
      await expect(stop).toHaveAccessibleName(`Stop agent ${"x".repeat(75)}...`);
    } finally {
      await stop.tap();
      await app.screenshot("stop-dialog");
      await device.alert("dismiss").catch(() => {});
    }
  },
);
