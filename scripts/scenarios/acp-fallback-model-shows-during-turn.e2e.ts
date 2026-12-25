// oxlint-disable effecttsgo/node-builtin-import -- The scenario stages a local ACP replay.
import * as NodePath from "node:path";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

// The agent falls back to another model during a turn, as Factory Droid does at a usage limit,
// and keeps that turn open until it is cancelled.
const replay = `
import { createInterface } from "node:readline";

const sessionId = "fallback-demo";
let model = "primary";
let openPrompt;
const configOptions = () => [{
  id: "model", category: "model", name: "Model", type: "select", currentValue: model,
  options: [{ value: "primary", name: "Primary model" }, { value: "fallback", name: "Fallback model" }],
}];
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const respond = (id, result) => send({ id, result });
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "session/cancel" && openPrompt !== undefined) {
    respond(openPrompt, { stopReason: "cancelled" });
    openPrompt = undefined;
  }
  if (id === undefined) continue;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: 1, agentCapabilities: {}, authMethods: [],
      agentInfo: { name: "demo-agent", title: "Demo agent", version: "1.0.0" },
    });
  } else if (method === "session/new") {
    respond(id, { sessionId, configOptions: configOptions() });
  } else if (method === "session/set_config_option") {
    if (params.configId === "model") model = params.value;
    respond(id, { configOptions: configOptions() });
  } else if (method === "session/prompt") {
    if (params.prompt.some((part) => part.text?.includes("Reach the limit."))) {
      openPrompt = id;
      model = "fallback";
      update({ sessionUpdate: "config_option_update", configOptions: configOptions() });
      say("Still working on the same request.");
    } else {
      say("Running on Primary model.");
      respond(id, { stopReason: "end_turn" });
    }
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "The picker and chat show an ACP agent's fallback model while the turn is still running",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { "replay.mjs": replay });
    const instanceId = ProviderInstanceId.make("devReplay");
    const original = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const settings = yield* client["server.getSettings"]({});
        const instance = settings.providerInstances[instanceId];
        if (instance === undefined) throw new Error("Replay provider is missing");
        return instance;
      }).pipe(Effect.scoped),
    );
    const setReplay = (instance: typeof original) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: { operation: "upsert", instanceId, instance },
          });
        }).pipe(Effect.scoped),
      );

    try {
      await setReplay({
        ...original,
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [NodePath.join(project, "replay.mjs")],
        },
      });
      const thread = await t3.thread({
        project,
        title: "Fallback demo",
        messages: ["Say which model is running."],
        model: "primary",
      });
      await t3.open(thread);
      const composer = screen.getByRole("textbox");
      await composer.waitFor({ timeout: 60_000 });
      await composer.fill("Reach the limit.");
      await composer.press("Enter");
      await screen.getByText("Still working on the same request.", { exact: true }).waitFor();
      const stop = browser
        .locator('[data-chat-composer-form="true"]')
        .getByRole("button", "Stop generation");
      await stop.waitFor();
      try {
        await expect(browser.locator("[data-chat-provider-model-picker-label]").first()).toHaveText(
          "Fallback model",
        );
        await expect(
          screen.getByText("Demo agent is now using Fallback model instead of Primary model."),
        ).toBeVisible();
      } finally {
        await app.screenshot("picker-during-turn");
      }
      await stop.tap();
    } finally {
      await setReplay(original);
    }
  },
);
