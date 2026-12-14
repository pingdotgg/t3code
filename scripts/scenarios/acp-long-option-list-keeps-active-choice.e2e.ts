// oxlint-disable effecttsgo/node-builtin-import -- The scenario stages a local ACP replay.
import * as NodePath from "node:path";

import { ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

// An agent whose active profile and mode come after the first 64 advertised choices.
const replay = `
import { createInterface } from "node:readline";

const sessionId = "long-lists";
const ids = Array.from({ length: 80 }, (_, index) => String(index));
const configOptions = [{
  id: "profile", name: "Profile", type: "select", currentValue: "79",
  options: ids.map((id) => ({ value: id, name: "Profile " + id })),
}];
const modes = {
  currentModeId: "79",
  availableModes: ids.map((id) => ({ id, name: "Mode " + id })),
};
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const respond = (id, result) => send({ id, result });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    respond(id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
  } else if (method === "session/new") {
    respond(id, {
      sessionId, configOptions, modes,
      models: { currentModelId: "test", availableModels: [{ modelId: "test", name: "Test Model" }] },
    });
  } else if (method === "session/prompt") {
    send({ method: "session/update", params: { sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ready." },
    } } });
    respond(id, { stopReason: "end_turn" });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "The ACP picker keeps an active profile and mode advertised after the 64th choice",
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
        title: "Long lists",
        messages: ["Hello."],
        model: "test",
      });
      const picker = browser.locator("[data-chat-provider-model-picker]").first();
      const selected = browser.locator('[data-model-picker-option-menu] [aria-checked="true"]');
      const checked: Array<string | null> = [];
      const readChecked = async (surface: string) => {
        for (const [name, label] of [
          ["profile", /^Profile:/],
          ["mode", /^Mode:/],
        ] as const) {
          await picker.tap();
          await screen.getByRole("button", label).tap();
          await selected
            .first()
            .waitFor({ timeout: 5_000 })
            .catch(() => undefined);
          await app.screenshot(`${surface}-${name}`);
          checked.push((await selected.count()) === 1 ? await selected.textContent() : null);
          await browser.keyboard.press("Escape");
          await browser.keyboard.press("Escape");
        }
      };
      await t3.open(thread);
      await readChecked("thread");
      // A new draft reads the options the provider snapshot carries, with no session behind it.
      await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
      await picker.tap();
      await screen.getByPlaceholder("Search models...").fill("Test Model");
      await screen.getByRole("option", /^Test Model/).tap();
      await browser.keyboard.press("Escape");
      await readChecked("draft");
      expect(checked).toEqual(["Profile 79", "Mode 79", "Profile 79", "Mode 79"]);
    } finally {
      await setReplay(original);
    }
  },
);
