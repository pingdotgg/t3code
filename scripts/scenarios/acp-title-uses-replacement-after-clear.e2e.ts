// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local ACP executable.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const DRAFT = "Fix login";
const CORRECTED = "Fix logout";
// argv[2] names the message the replacement streams under; the draft is always cleared.
const ACP = `
import { createInterface } from "node:readline";

const sessionId = "title-session";
const draftId = "title-reply";
const correctedId = process.argv[2];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const respond = (id, result) => send({ id, result });
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
const title = (messageId, title) => update({
  sessionUpdate: "agent_message_chunk",
  messageId,
  content: { type: "text", text: JSON.stringify({ title }) },
});
const clearDraft = () => update({ sessionUpdate: "agent_message", messageId: draftId, content: null });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    respond(id, { protocolVersion: 2, info: { name: "local-title-agent", version: "1.0.0" } });
  } else if (method === "session/new") {
    respond(id, { sessionId });
  } else if (method === "session/prompt") {
    title(draftId, ${JSON.stringify(DRAFT)});
    if (correctedId === draftId) clearDraft();
    title(correctedId, ${JSON.stringify(CORRECTED)});
    if (correctedId !== draftId) clearDraft();
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    respond(id, {});
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

for (const { name, correctedId } of [
  { name: "clears its draft", correctedId: "title-reply" },
  { name: "clears its draft after replacing it in another message", correctedId: "second-reply" },
]) {
  test(
    `Regenerating a thread title uses the replacement after an ACP agent ${name}`,
    WEB,
    async ({ t3, app, screen }) => {
      const project = await t3.project("demo", { "title-agent.mjs": ACP });
      const instanceId = ProviderInstanceId.make("scenario-title-agent");
      const settingsPath = NodePath.join(T3_HOME, "userdata/settings.json");
      const originalSettings = await NodeFSP.readFile(settingsPath, "utf8");
      try {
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
                  displayName: "Local Title Agent",
                  enabled: true,
                  config: {
                    source: "local",
                    commandPath: process.execPath,
                    commandArgs: [NodePath.join(project, "title-agent.mjs"), correctedId],
                  },
                },
              },
            });
            yield* client["server.updateSettings"]({
              patch: { textGenerationModelSelection: { instanceId, model: "default" } },
            });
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
                    provider.models.some((model) => model.slug === "multi-turn"),
                ),
              ),
              Stream.runHead,
            );
          }).pipe(Effect.scoped),
        );

        const thread = await t3.thread({
          project,
          title: "Earlier work",
          messages: ["Fix the bug that happens when signing out."],
        });
        await t3.open(thread);
        await screen.getByRole("button", "Thread actions for Earlier work").tap();
        await screen.getByRole("menuitem", "Regenerate title").tap();
        await screen.getByRole("button", /^Thread actions for Fix (?:login|logout)$/).waitFor();

        const corrected = screen.getByRole("button", `Thread actions for ${CORRECTED}`, {
          exact: true,
        });
        await app.screenshot("regenerated-acp-title");
        expect(await corrected.isVisible()).toBe(true);
      } finally {
        // The server is shared across scenarios; drop the title agent and its selection.
        await NodeFSP.writeFile(settingsPath, originalSettings);
      }
    },
  );
}
