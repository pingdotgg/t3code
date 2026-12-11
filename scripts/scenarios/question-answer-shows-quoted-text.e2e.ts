// oxlint-disable effecttsgo/node-builtin-import -- Seed a local recording for the dev Replay agent.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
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
        message: "Which tests matter most?",
        requestedSchema: {
          type: "object",
          properties: { answer: { type: "string", title: "Testing priority" } },
          required: ["answer"],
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

const quote = "Tests catch regressions before users encounter them.";
const answer = `${serializeAssistantCitation({
  version: 1,
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
  text: quote,
  start: 0,
  end: quote.length,
  prefix: "",
  suffix: "",
  comment: "This is the key point for me",
})} Prioritize unit tests first.`;

test("An answer that quotes a response shows the quote", WEB, async ({ t3, app, screen }) => {
  const replayAgent = await NodeFSP.readFile(
    new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
    "utf8",
  );
  const project = await t3.project("Testing demo", {
    "replay/dev-replay-agent.ts": replayAgent,
    "replay/dev-replay/showcase_transcript.ndjson": recording,
  });
  const instanceId = ProviderInstanceId.make("scenario-question-agent");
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
            displayName: "Question fixture",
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
        "Ask me which tests matter.",
        "--title",
        "Testing priority",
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
  await runPromise(cli(["thread", "send", threadId, answer]));
  await t3.open({ threadId });

  const preview = screen.getByText(/Prioritize unit tests first/).first();
  await preview.waitFor({ timeout: 60_000 });
  await app.screenshot("collapsed-answer");
  await expect(screen.getByText(/Assistant quote\]\(t3-citation/)).toHaveCount(0);
  await preview.tap();
  await screen.getByText("This is the key point for me").first().waitFor();
  await app.screenshot("expanded-answer");
  await expect(screen.getByText(/t3-citation:/)).toHaveCount(0);
});
