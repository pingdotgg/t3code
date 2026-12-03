// @effect-diagnostics nodeBuiltinImport:off -- Seed a local recording for the dev Replay agent.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const recording = [
  { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
  {
    type: "emit_inbound",
    frame: {
      kind: "request",
      method: "elicitation/create",
      params: {
        sessionId: "demo-session",
        mode: "form",
        message: "Choose where to run the tests.",
        requestedSchema: {
          type: "object",
          properties: {
            targets: {
              type: "array",
              title: "Test targets",
              description: "Choose at least two targets.",
              items: { type: "string", enum: ["Web", "Desktop", "Mobile"] },
              minItems: 2,
            },
          },
          required: ["targets"],
        },
      },
    },
  },
  {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

test(
  "An ACP question requires the requested number of choices",
  WEB,
  async ({ t3, app, screen }) => {
    const replayAgent = await NodeFSP.readFile(
      new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
      "utf8",
    );
    const project = await t3.project("Test targets demo", {
      "replay/dev-replay-agent.ts": replayAgent,
      "replay/dev-replay/showcase_transcript.ndjson": recording,
    });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("devReplay"),
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Replay (dev)",
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [NodePath.join(project, "replay/dev-replay-agent.ts")],
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );
    const thread = await t3.thread({
      project,
      title: "Choose test targets",
      messages: ["Ask me where to run the tests."],
      model: "default",
    });
    await t3.open(thread);

    const web = screen.getByRole("button", { name: /^Web\b/ });
    const submit = screen.getByRole("button", { name: "Submit", exact: true });
    await web.tap();
    await expect(web).toHaveAttribute("aria-pressed", "true");
    await app.screenshot("one-of-two-required-targets");
    await expect(submit).toBeDisabled();
    await screen.getByRole("button", { name: /^Mobile\b/ }).tap();
    await expect(submit).toBeEnabled();
  },
);
