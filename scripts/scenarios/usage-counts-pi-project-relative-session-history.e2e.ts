import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Usage counts Pi history in a session directory relative to the project",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const path = await runPromise(Effect.service(Path.Path));
    const sessionDir = path.join(project, ".pi-history ");
    const controlDir = path.join(T3_HOME, "pi-terminal-history");
    const mutatePi = (providerInstanceMutation: ProviderInstanceMutation) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({ patch: {}, providerInstanceMutation });
        }).pipe(Effect.scoped),
      );
    let configured = false;
    try {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const timestamp = DateTime.formatIso(yield* DateTime.now);
          for (const [dir, model] of [
            [sessionDir, "claude-sonnet-4-5"],
            [controlDir, "claude-opus-4-5"],
          ] as const) {
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(
              path.join(dir, "session.jsonl"),
              [
                { type: "session", version: 3, id: model, timestamp, cwd: project },
                {
                  type: "message",
                  id: model,
                  parentId: null,
                  timestamp,
                  message: {
                    role: "assistant",
                    provider: "anthropic",
                    model,
                    usage: { input: 42, cost: { total: 0.01 } },
                  },
                },
              ]
                .map((entry) => JSON.stringify(entry))
                .join("\n") + "\n",
            );
          }
        }),
      );
      configured = true;
      await mutatePi({
        operation: "upsert",
        instanceId: ProviderInstanceId.make("pi"),
        instance: {
          driver: ProviderDriverKind.make("pi"),
          enabled: true,
          usageAccess: "allowed",
          config: {
            binaryPath: path.join(T3_HOME, "bin", "no-model"),
            launchArgs: "--session-dir '.pi-history '",
          },
          environment: [
            { name: "PI_CODING_AGENT_SESSION_DIR", value: controlDir, sensitive: false },
          ],
        },
      });

      await t3.open("/");
      await screen.getByRole("button", "Usage", { exact: true }).tap();
      const usage = screen.getByRole("dialog", "Usage");
      await usage.getByRole("button", "Tokens", { exact: true }).tap();
      await usage.getByRole("button", "anthropic/claude-opus-4-5").waitFor();
      await app.screenshot("pi-usage");
      await expect(usage.getByRole("button", "anthropic/claude-sonnet-4-5")).toBeVisible();
    } finally {
      if (configured) {
        await mutatePi({ operation: "remove", instanceId: ProviderInstanceId.make("pi") });
      }
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          for (const dir of [sessionDir, controlDir]) {
            yield* fs.remove(dir, { recursive: true, force: true });
          }
        }),
      );
    }
  },
);
