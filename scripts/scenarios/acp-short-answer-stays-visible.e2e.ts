// @effect-diagnostics nodeBuiltinImport:off -- Stage a local recording for the Replay provider.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const answer = "Let me be clear: no files were changed, and the original data is intact.";
const followUp =
  "I also checked the backup schedule. It runs each night after the reporting job finishes, and the dashboard lists the last seven successful runs. The latest backup finished this morning. If you need older copies, they are listed separately in the archive.";

const textUpdate = (sessionUpdate: string, text: string) => ({
  type: "emit_inbound",
  frame: {
    kind: "notification",
    method: "session/update",
    params: {
      sessionId: "<session-id>",
      update: { sessionUpdate, content: { type: "text", text } },
    },
  },
});

const transcript = [
  { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
  textUpdate("agent_message_chunk", answer),
  textUpdate("agent_thought_chunk", "Add the requested details on the backup schedule."),
  textUpdate("agent_message_chunk", followUp),
  {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

test(
  "An ACP answer still shows after the agent continues and the turn collapses",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const replayDir = NodePath.join(T3_HOME, "acp-answer-replay");
    const replayScript = NodePath.join(replayDir, "dev-replay-agent.ts");
    const settingsPath = NodePath.join(T3_HOME, "userdata/settings.json");
    const originalSettings = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(originalSettings);
    const displayName = "Replay (dev) · answer before continuation";

    await NodeFSP.mkdir(NodePath.join(replayDir, "dev-replay"), { recursive: true });
    await NodeFSP.copyFile(
      NodePath.join(APP_DIR, "apps/server/scripts/dev-replay-agent.ts"),
      replayScript,
    );
    await NodeFSP.writeFile(
      NodePath.join(replayDir, "dev-replay/showcase_transcript.ndjson"),
      transcript,
    );
    const replay = settings.providerInstances.devReplay;
    replay.displayName = displayName;
    replay.config.commandArgs = [replayScript];

    try {
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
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
                  provider.instanceId === "devReplay" &&
                  provider.displayName === displayName &&
                  provider.models.some((model) => model.slug === "showcase"),
              ),
            ),
            Stream.runHead,
          );
        }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
      );
      const thread = await t3.thread({
        project,
        title: "File integrity and backups",
        messages: ["Were any files changed? Also check the backup schedule."],
        model: "showcase",
      });
      await t3.open(thread);
      await screen.getByText(followUp, { exact: true }).waitFor();
      const fold = screen.getByRole("button", /^Worked/);
      await fold.tap();
      const firstAnswer = screen.getByText(answer, { exact: true });
      await firstAnswer.waitFor();
      await fold.tap();
      await expect(fold).toHaveAttribute("aria-expanded", "false");

      await app.screenshot("collapsed-turn");
      await expect(firstAnswer).toBeVisible();
    } finally {
      await NodeFSP.writeFile(settingsPath, originalSettings);
    }
  },
);
