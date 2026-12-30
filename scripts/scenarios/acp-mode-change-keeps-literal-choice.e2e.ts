// oxlint-disable effecttsgo/node-builtin-import -- The scenario stages a local ACP replay.
import * as NodePath from "node:path";

import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

// Replay a v1 mode update, where the agent changes modes without re-advertising its options.
const replay = `
import { createInterface } from "node:readline";

const sessionId = "mode-demo";
let mode = "";
const choices = [
  { value: "", name: "Empty mode" },
  { value: "ask", name: "Ask mode" },
  { value: "_dume/empty", name: "Literal mode" },
];
const configOptions = () => [{
  id: "mode", category: "mode", name: "Demo mode",
  type: "select", currentValue: mode, options: choices,
}];
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const respond = (id, result) => send({ id, result });
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    respond(id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
  } else if (method === "session/new") {
    respond(id, {
      sessionId, configOptions: configOptions(),
      models: {
        currentModelId: "literal-mode-demo",
        availableModels: [{ modelId: "literal-mode-demo", name: "Literal mode demo" }],
      },
    });
  } else if (method === "session/set_config_option" && params.configId === "mode") {
    mode = params.value;
    respond(id, { configOptions: configOptions() });
  } else if (method === "session/prompt") {
    if (mode === "ask" && params.prompt.some((part) => part.text?.includes("Switch modes."))) {
      mode = "_dume/empty";
      update({ sessionUpdate: "current_mode_update", currentModeId: mode });
    }
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Agent mode: " + choices.find((choice) => choice.value === mode).name },
    });
    respond(id, { stopReason: "end_turn" });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "The mode picker follows an ACP agent that switches to the literal sentinel value",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo", { "replay.mjs": replay });
    const instanceId = ProviderInstanceId.make("devReplay");
    const original = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        const settings = yield* client["server.getSettings"]({});
        const instance = settings.providerInstances[instanceId];
        if (instance === undefined) throw new Error("Replay provider is missing");
        return instance;
      }).pipe(Effect.scoped),
    );
    const setReplay = (instance: typeof original) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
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
      const thread = await dume.thread({
        project,
        title: "Mode demo",
        messages: ["Show the starting mode."],
        model: "literal-mode-demo",
      });
      await dume.open(thread);
      const picker = browser.locator("[data-chat-provider-model-picker]").first();
      await picker.tap();
      await screen.getByRole("button", /^Demo mode:/).tap();
      await screen.getByRole("menuitemradio", "Ask mode").tap();
      await browser.keyboard.press("Escape");

      const composer = screen.getByRole("textbox");
      await composer.fill("Switch modes.");
      await composer.press("Enter");
      await screen.getByText("Agent mode: Literal mode", { exact: true }).waitFor();
      await browser
        .locator('[data-chat-composer-form="true"]')
        .getByRole("button", "Stop generation")
        .waitFor({ state: "hidden" });

      await picker.tap();
      await screen.getByRole("button", /^Demo mode:/).tap();
      const selected = browser.locator('[data-model-picker-option-menu] [aria-checked="true"]');
      await selected.waitFor();
      await app.screenshot("reported-mode");
      expect(await selected.textContent()).toBe("Literal mode");
    } finally {
      await setReplay(original);
    }
  },
);
