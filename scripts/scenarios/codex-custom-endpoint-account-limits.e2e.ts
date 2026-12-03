import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { ScenarioError } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const CONFIG_FAILURE_MARKER = "config-read-fails";
const CODEX = `#!/usr/bin/env node
const { existsSync } = require("node:fs");
const { createInterface } = require("node:readline");
const { dirname, join } = require("node:path");
const responses = {
  initialize: {
    userAgent: "codex-cli/0.172.0",
    codexHome: dirname(__filename),
    platformFamily: "unix",
    platformOs: "macos",
  },
  "account/read": {
    account: { type: "chatgpt", planType: "pro", email: "codex@example.invalid" },
    requiresOpenaiAuth: true,
  },
  "config/read": {
    config: { openai_base_url: "http://127.0.0.1:8317/v1" },
    origins: {},
  },
  "skills/list": { data: [] },
  "model/list": { data: [] },
  "account/rateLimits/read": {
    rateLimits: {
      limitId: "codex",
      planType: "pro",
      primary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: 2000000000 },
    },
  },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const response = method === "config/read" && existsSync(join(__dirname, "${CONFIG_FAILURE_MARKER}"))
    ? { id, error: { code: -32603, message: "Unable to read config" } }
    : { id, result: responses[method] };
  process.stdout.write(JSON.stringify(response) + "\\n");
});
`;

const configureCodex = Effect.fn("scenario.configureCodex")(function* (origin: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(T3_HOME, "bin");
  const binaryPath = path.join(dir, "codex.cjs");
  yield* fs.writeFileString(binaryPath, CODEX);
  yield* fs.chmod(binaryPath, 0o755);
  yield* fs.writeFileString(
    path.join(dir, "models_cache.json"),
    '{"fetched_at":"2033-05-18T03:33:20.000Z"}',
  );

  const client = yield* rpcClient(T3_HOME, origin);
  const instanceId = ProviderInstanceId.make("codex");
  yield* client["server.updateSettings"]({
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId,
      instance: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { binaryPath, homePath: dir },
      },
    },
  });
  const { providers } = yield* client["server.refreshProviders"]({ instanceId });
  const codex = providers.find((provider) => provider.instanceId === instanceId);
  if (codex?.auth.endpoint !== "http://127.0.0.1:8317") {
    return yield* new ScenarioError({
      message: codex?.message ?? "The Codex fixture did not report its custom endpoint.",
    });
  }
});

test(
  "Codex Usage shows the account quota for a custom endpoint and a reason if config is unreadable",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("demo");
    await runPromise(configureCodex(app.baseUrl ?? "").pipe(Effect.scoped));
    await t3.open();
    await screen.getByRole("button", "Usage", { exact: true }).tap({ timeout: 60_000 });
    await screen.getByRole("button", "Refresh limits").waitFor();

    await app.screenshot("codex-account-limits");
    await expect(screen.getByText("ChatGPT account limits (reference)")).toBeVisible();
    await expect(screen.getByText("59% left", { exact: true })).toBeVisible();
    await expect(screen.getByText(/^Resets /)).toBeVisible();
    await expect(
      screen.getByText("No usage limits are available for this custom endpoint."),
    ).toBeVisible();

    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(T3_HOME, "bin", CONFIG_FAILURE_MARKER), "");
      }),
    );
    await screen.getByRole("button", "Refresh limits").tap();
    await expect(screen.getByText("ChatGPT account limits (reference)")).not.toBeVisible();
    await app.screenshot("codex-config-unavailable");
    await expect(
      screen.getByText("Codex: Could not read the Codex configuration.", { exact: true }),
    ).toBeVisible();
  },
);
