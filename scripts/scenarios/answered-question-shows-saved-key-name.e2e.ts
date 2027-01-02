// oxlint-disable effecttsgo/node-builtin-import -- Seed a local recording for the dev Replay agent.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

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
        message: "Which staging API key should the smoke test use?",
        requestedSchema: {
          type: "object",
          properties: {
            key: { type: "string", title: "Which staging API key should the smoke test use?" },
          },
          required: ["key"],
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

test("An answered question shows a saved key by its name", WEB, async ({ t3, app, screen }) => {
  const replayAgent = await NodeFSP.readFile(
    new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
    "utf8",
  );
  const project = await t3.project("Smoke test demo", {
    "replay/dev-replay-agent.ts": replayAgent,
    "replay/dev-replay/showcase_transcript.ndjson": recording,
  });
  const instanceId = ProviderInstanceId.make("scenario-saved-key-agent");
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
            displayName: "Saved key fixture",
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
  const { cli } = makeState(T3_HOME);
  const started = await runPromise(
    cli(
      [
        "thread",
        "start",
        project,
        "Run the staging smoke test.",
        "--title",
        "Staging smoke test",
        "--provider",
        instanceId,
        "--model",
        "default",
        "--wait",
        "--json",
      ],
      [2],
    ),
  );
  const { threadId } = JSON.parse(started.stdout) as { threadId: string };
  await t3.open({ threadId });

  const composer = screen.getByRole("textbox");
  await composer.fill("A new one, here it is /secret");
  await composer.press("Enter");
  const dialog = screen.getByRole("dialog");
  await dialog.getByPlaceholder("Paste the secret").fill("made-up-staging-value");
  await dialog.getByLabel("Name", { exact: true }).fill("STAGING_KEY");
  await dialog.getByRole("button", { name: "Add to message" }).tap();
  await screen.getByRole("button", { name: "Submit", exact: true }).tap();

  const row = screen.getByRole("button", /A new one, here it is/);
  await row.waitFor();
  await row.tap();
  await app.screenshot("answered-question");
  await expect(screen.getByText(/read it inside commands/)).toHaveCount(0);
});
