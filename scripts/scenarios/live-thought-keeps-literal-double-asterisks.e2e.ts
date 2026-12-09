// oxlint-disable effecttsgo/node-builtin-import -- Seed a local recording for the dev Replay agent.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T2_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t2.ts";

const recording = [
  { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
  {
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId: "<session-id>",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: {
            type: "text",
            text: "Compare **/*.ts, **/foo/**, and dist/**, then verify **bold**/path and (a+b)**2 = 4.",
          },
        },
      },
    },
  },
  // An unanswered question keeps the turn, and so the live thought, on screen.
  {
    type: "emit_inbound",
    frame: {
      kind: "request",
      method: "elicitation/create",
      params: {
        sessionId: "demo-session",
        mode: "form",
        message: "Which glob should I use?",
        requestedSchema: {
          type: "object",
          properties: {
            glob: { type: "string", title: "Glob", enum: ["First", "Second"] },
          },
          required: ["glob"],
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
  "A live thought keeps the double asterisks of globs and exponents",
  WEB,
  async ({ t2, app, browser, screen }) => {
    await browser.addInitScript(() => {
      localStorage.setItem(
        "t2code:client-settings:v1",
        JSON.stringify({ toolCallVisibility: "zen" }),
      );
    });
    const replayAgent = await NodeFSP.readFile(
      new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
      "utf8",
    );
    const project = await t2.project("stars", {
      "replay/dev-replay-agent.ts": replayAgent,
      "replay/dev-replay/showcase_transcript.ndjson": recording,
    });
    const instanceId = ProviderInstanceId.make("scenario-stars-agent");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T2_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Stars fixture",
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
    const { cli } = makeState(T2_HOME);
    const started = await runPromise(
      cli(
        [
          "thread",
          "start",
          project,
          "Compare the globs.",
          "--title",
          "Compare globs",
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
    await t2.open({ threadId });

    await screen.getByText("Which glob should I use?").waitFor();
    await app.screenshot("live-thought");
    // The working shimmer draws the line a second time over itself.
    await expect(
      screen
        .getByText(
          "Compare **/*.ts, **/foo/**, and dist/**, then verify bold/path and (a+b)**2 = 4.",
          { exact: true },
        )
        .first(),
    ).toBeVisible();
  },
);
