// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local ACP executable.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const CHILD_REPLY = "Found the regression.";
// An ACP v2 agent that is not named claude-agent-acp and starts one subagent with the standard
// subagent_update and session_message updates.
const ACP = `
import { createInterface } from "node:readline";

const root = "root-session";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 2, info: { name: "local-agent", version: "1.0.0" }, capabilities: { session: {} }, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: root } });
  } else if (method === "session/prompt") {
    update(root, { sessionUpdate: "user_message", messageId: "user-1", content: [{ type: "text", text: "Please look over the repo" }] });
    send({ id, result: { messageId: "user-1" } });
    update(root, { sessionUpdate: "state_update", state: "running" });
    update(root, { sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "running" } });
    update("child-1", { sessionUpdate: "session_message", messageId: "delegation-1", senderSessionId: root, recipientSessionId: "child-1", content: [{ type: "text", text: "Review the code" }] });
    update("child-1", { sessionUpdate: "agent_message_chunk", messageId: "child-reply", content: { type: "text", text: ${JSON.stringify(CHILD_REPLY)} } });
    update(root, { sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "idle", stopReason: "end_turn" } });
    update(root, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "A local ACP v2 agent's standard subagent opens as a subagent",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const script = NodePath.join(project, "..", "local-acp-agent.mjs");
    await NodeFSP.writeFile(script, ACP);
    const instanceId = ProviderInstanceId.make("local-acp-v2");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Local ACP agent",
              enabled: true,
              config: { source: "local", commandPath: process.execPath, commandArgs: [script] },
            },
          },
        });
      }).pipe(Effect.scoped),
    );
    const { cli } = makeState(T3_HOME);
    const started = await runPromise(
      cli([
        "thread",
        "start",
        project,
        "Please look over the repo",
        "--title",
        "Local subagent",
        "--provider",
        instanceId,
        "--model",
        "default",
        "--wait",
        "--json",
      ]),
    );
    const { threadId } = JSON.parse(started.stdout) as { threadId: string };

    await t3.open({ threadId });
    await screen
      .getByText(/Worked for/)
      .first()
      .click();
    await expect(screen.getByText(/Unsupported ACP update/)).toHaveCount(0);
    const openSubagent = screen.getByRole("button", { name: /Open subagent/i }).first();
    try {
      await expect(openSubagent).toBeVisible();
    } finally {
      await app.screenshot("parent-thread");
    }
    await openSubagent.click();
    await expect(screen.getByText(CHILD_REPLY, { exact: true }).last()).toBeVisible();
    await app.screenshot("subagent-thread");
  },
);
