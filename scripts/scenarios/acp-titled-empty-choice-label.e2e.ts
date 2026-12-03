// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local Replay recording.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const prompt = { kind: "request", method: "session/prompt" };
const fixture = [
  { type: "expect_outbound", frame: prompt },
  {
    type: "emit_inbound",
    frame: {
      kind: "request",
      method: "elicitation/create",
      params: {
        sessionId: "demo",
        mode: "form",
        message: "Which value should the demo save?",
        requestedSchema: {
          type: "object",
          properties: {
            value: {
              type: "string",
              title: "Value",
              oneOf: [
                { const: "", title: "" },
                { const: '""', title: '""' },
              ],
            },
          },
          required: ["value"],
        },
      },
    },
  },
  {
    type: "emit_inbound",
    frame: { kind: "response", method: prompt.method, result: { stopReason: "end_turn" } },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

test(
  "An ACP form distinguishes an empty choice from a pair of quotes",
  WEB,
  async ({ t3, app, browser }) => {
    const showcase = '{ id: "showcase", name: "Showcase",';
    const agent = await NodeFSP.readFile(
      NodePath.join(APP_DIR, "apps/server/scripts/dev-replay-agent.ts"),
      "utf8",
    );
    if (!agent.includes(showcase)) throw new Error("Replay showcase model is missing");
    const project = await t3.project("demo", {
      "replay.ts": agent.replace(showcase, '{ id: "choice-labels", name: "Choice labels",'),
      "dev-replay/showcase_transcript.ndjson": fixture,
    });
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
          commandArgs: [NodePath.join(project, "replay.ts")],
        },
      });
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) =>
              (event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : []
              ).some(
                (provider) =>
                  provider.instanceId === instanceId &&
                  provider.models.some((model) => model.slug === "choice-labels"),
              ),
            ),
            Stream.runHead,
          );
        }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
      );
      const thread = await t3.thread({
        project,
        title: "Choose a value",
        messages: ["Ask which value to save."],
        model: "choice-labels",
      });
      await t3.open(thread);
      const labels = browser.locator(
        '[data-chat-composer-form="true"] button[aria-pressed] span.text-sm.font-medium',
      );
      await labels.nth(1).waitFor();
      await app.screenshot("choice-labels");
      expect(await labels.nth(0).textContent()).not.toBe(await labels.nth(1).textContent());
    } finally {
      await setReplay(original);
    }
  },
);
