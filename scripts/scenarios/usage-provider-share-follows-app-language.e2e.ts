import { ProviderDriverKind, ProviderInstanceId } from "@dume/contracts/providerInstance";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "A provider's token share follows the Usage page language",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("usage-demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const piSessions = path.join(DUME_HOME, "pi-history");
        const codexHome = path.join(DUME_HOME, "usage-codex");
        const codexSessions = path.join(codexHome, "sessions");
        const jsonLines = (entries: readonly unknown[]) =>
          entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
        yield* fs.makeDirectory(piSessions, { recursive: true });
        yield* fs.makeDirectory(codexSessions, { recursive: true });
        yield* fs.writeFileString(
          path.join(piSessions, "session.jsonl"),
          jsonLines([
            { type: "session", version: 3, id: "demo", timestamp, cwd: project },
            {
              type: "message",
              id: "reply",
              parentId: null,
              timestamp,
              message: {
                role: "assistant",
                provider: "anthropic",
                model: "fixture-model",
                usage: { input: 100, cost: { total: 0.02 } },
              },
            },
          ]),
        );
        yield* fs.writeFileString(
          path.join(codexSessions, "rollout.jsonl"),
          jsonLines([
            { type: "session_meta", timestamp, payload: { id: "demo" } },
            { type: "turn_context", timestamp, payload: { model: "gpt-6.2-sol" } },
            {
              type: "event_msg",
              timestamp,
              payload: {
                type: "token_count",
                info: { last_token_usage: { input_tokens: 700, output_tokens: 0 } },
              },
            },
          ]),
        );
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        const binaryPath = path.join(DUME_HOME, "bin", "no-model");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("pi"),
            instance: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              usageAccess: "allowed",
              config: { binaryPath },
              environment: [
                { name: "PI_CODING_AGENT_SESSION_DIR", value: piSessions, sensitive: false },
              ],
            },
          },
        });
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("usage-codex"),
            instance: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              config: { setupMode: "existing", binaryPath, homePath: codexHome },
            },
          },
        });
      }).pipe(Effect.scoped),
    );
    await dume.open("/settings/general");
    await screen.getByLabel("Language", { exact: true }).tap();
    await screen.getByText("Français", { exact: true }).tap();
    await screen.getByLabel("Langue", { exact: true }).waitFor();
    await dume.open("/usage");
    const usage = screen.getByRole("dialog", "Utilisation");
    await usage.getByRole("button", "Tokens", { exact: true }).tap();
    const share = usage.getByText(/^12[.,]5\s?% des tokens · 0,02\s?\$/);
    await share.waitFor();
    await app.screenshot("provider-token-share-in-french");
    await expect(share).toHaveText(/^12,5\s% des tokens · 0,02\s?\$/);
  },
);
