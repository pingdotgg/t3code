// oxlint-disable effecttsgo/node-builtin-import -- The scenario stages local ACP executables.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { DUME_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./dume.ts";

const PARENT_TOKEN = "PARENT_DECISION_ALPHA";
const SIDE_TOKEN = "SIDE_ANSWER_BETA";

// Local ACP agent that supports native session/fork. A forked session replies with SIDE_TOKEN,
// proving the side chat took the native fork path instead of portable fallback.
const FORK_ACP = `
import { createInterface } from "node:readline";

let nextSession = 0;
let nextFork = 0;
const modelOption = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "model-fork",
  options: [{ value: "model-fork", name: "Fork Model" }],
};
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const respond = (id, result) => send({ id, result });
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: 1,
      agentInfo: { name: "fork-agent", version: "1.0.0" },
      agentCapabilities: { sessionCapabilities: { fork: {} } },
      authMethods: [],
    });
  } else if (method === "session/new") {
    const sessionId = "parent-" + (++nextSession);
    respond(id, { sessionId, configOptions: [modelOption] });
  } else if (method === "session/fork") {
    const sessionId = "fork-" + (++nextFork);
    respond(id, { sessionId, configOptions: [modelOption] });
  } else if (method === "session/set_config_option") {
    respond(id, { configOptions: [modelOption] });
  } else if (method === "session/prompt") {
    const sessionId = params?.sessionId ?? "parent-1";
    const reply = sessionId.startsWith("fork-") ? ${JSON.stringify(SIDE_TOKEN)} : ${JSON.stringify(PARENT_TOKEN)};
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: reply },
    });
    respond(id, { stopReason: "end_turn" });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

// Second local ACP agent that reports whether the switched prompt contains the inherited parent
// reply, the side chat reply, and the side-chat framing note. Its session IDs collide with the
// fork agent's, as two independent agents' IDs may.
const TARGET_ACP = `
import { createInterface } from "node:readline";

let nextSession = 0;
const modelOption = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "model-target",
  options: [{ value: "model-target", name: "Target Model" }],
};
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const respond = (id, result) => send({ id, result });
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: 1,
      agentInfo: { name: "target-agent", version: "1.0.0" },
      agentCapabilities: {},
      authMethods: [],
    });
  } else if (method === "session/new") {
    const sessionId = "fork-" + (++nextSession);
    respond(id, { sessionId, configOptions: [modelOption] });
  } else if (method === "session/set_config_option") {
    respond(id, { configOptions: [modelOption] });
  } else if (method === "session/prompt") {
    const sessionId = params?.sessionId ?? "fork-1";
    const text = (params?.prompt ?? [])
      .map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join("\\n");
    const hasParent = text.includes(${JSON.stringify(PARENT_TOKEN)});
    const hasSide = text.includes(${JSON.stringify(SIDE_TOKEN)});
    const hasFraming = text.includes("You are in a side chat beside the main thread.");
    const reply =
      "HANDOFF_RESULT parent=" +
      (hasParent ? "yes" : "no") +
      " side=" +
      (hasSide ? "yes" : "no") +
      " framing=" +
      (hasFraming ? "yes" : "no");
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: reply },
    });
    respond(id, { stopReason: "end_turn" });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "Switching a natively forked side chat to another provider keeps parent history and side-chat framing",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo");
    const forkScript = NodePath.join(project, "fork-acp.mjs");
    const targetScript = NodePath.join(project, "target-acp.mjs");
    const settingsPath = NodePath.join(DUME_HOME, "userdata/settings.json");
    const originalSettings = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(originalSettings);
    await NodeFSP.writeFile(forkScript, FORK_ACP);
    await NodeFSP.writeFile(targetScript, TARGET_ACP);
    settings.providerInstances["fork-agent"] = {
      driver: "acpRegistry",
      displayName: "Fork Agent",
      enabled: true,
      config: { source: "local", commandPath: process.execPath, commandArgs: [forkScript] },
    };
    settings.providerInstances["target-agent"] = {
      driver: "acpRegistry",
      displayName: "Target Agent",
      enabled: true,
      config: { source: "local", commandPath: process.execPath, commandArgs: [targetScript] },
    };
    try {
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) => {
              const providers =
                event.type === "snapshot"
                  ? event.config.providers
                  : event.type === "providerStatuses"
                    ? event.payload.providers
                    : [];
              const forkReady = providers.some(
                (provider) =>
                  provider.instanceId === "fork-agent" &&
                  provider.models.some((model) => model.slug === "model-fork"),
              );
              const targetReady = providers.some(
                (provider) =>
                  provider.instanceId === "target-agent" &&
                  provider.models.some((model) => model.slug === "model-target"),
              );
              return forkReady && targetReady;
            }),
            Stream.runHead,
          );
        }).pipe(Effect.scoped),
      );

      const { cli } = makeState(DUME_HOME);
      const started = await runPromise(
        cli(
          [
            "thread",
            "start",
            project,
            "Record parent decision",
            "--title",
            "Main work",
            "--provider",
            "fork-agent",
            "--model",
            "model-fork",
            "--wait",
            "--json",
          ],
          [0, 1],
        ),
      );
      const parent = JSON.parse(started.stdout) as {
        threadId: string;
        status: string;
        reply: string | null;
      };
      if (parent.status !== "completed" || !parent.reply?.includes(PARENT_TOKEN)) {
        throw new Error(`Parent turn did not complete: ${started.stdout} ${started.stderr}`);
      }

      await dume.open({ threadId: parent.threadId });
      await screen.getByText(PARENT_TOKEN, { exact: true }).waitFor({ timeout: 30_000 });

      const composer = screen.getByRole("textbox", "Message Main work");
      await composer.fill("/side check side detail");
      await composer.press("Enter");

      const sidePane = browser.locator("[data-side-chat-pane]");
      await sidePane.getByText(SIDE_TOKEN, { exact: true }).waitFor({ timeout: 30_000 });

      await browser.locator("[data-side-chat-pane] [data-chat-provider-model-picker]").tap();
      await screen.getByPlaceholder("Search models...").fill("Target Model");
      await screen.getByRole("option", /Target Model/).tap();

      const sideComposer = sidePane.getByRole("textbox");
      await sideComposer.fill("follow up on target provider");
      await sideComposer.press("Enter");

      const handoffReply = sidePane.getByText("HANDOFF_RESULT", { exact: false });
      try {
        await handoffReply.waitFor({ timeout: 30_000 });
        await expect(handoffReply).toHaveText("HANDOFF_RESULT parent=yes side=yes framing=yes");
      } finally {
        await app.screenshot("side-chat-after-provider-switch");
      }
    } finally {
      await NodeFSP.writeFile(settingsPath, originalSettings);
    }
  },
);
