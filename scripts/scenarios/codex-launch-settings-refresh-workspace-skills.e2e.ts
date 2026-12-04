import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const peer = `
import { createInterface } from "node:readline";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.156.1");
  process.exit(0);
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const name = process.env.DEMO_WORKSPACE_SKILL;
  const result = method === "initialize" ? {
    userAgent: "codex/0.156.1",
    codexHome: process.env.CODEX_HOME,
    platformFamily: "unix",
    platformOs: "linux",
  } : method === "account/read" ? {
    account: { type: "apiKey" }, requiresOpenaiAuth: false,
  } : method === "model/list" ? {
    data: [],
  } : method === "skills/list" ? {
    data: params.cwds.map((cwd) => ({
      cwd, errors: [],
      skills: cwd === process.env.DEMO_PROJECT ? [{
        name, description: "Demo project skill", enabled: true, scope: "repo",
        path: join(cwd, ".agents", "skills", name, "SKILL.md"),
      }] : [],
    })),
  } : undefined;
  console.log(JSON.stringify(result === undefined
    ? { id, error: { code: -32601, message: "Method not found" } }
    : { id, result }));
}
`;

test(
  "Changing Codex launch settings refreshes skills in an open composer",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const instanceId = ProviderInstanceId.make("codex-skill-demo");
    const binaryPath = await runPromise(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        return writeFakeCli({
          directory: path.join(T3_HOME, "bin"),
          name: "codex-skill-demo",
          source: peer,
        });
      }),
    );
    const configure = (name: string) =>
      runPromise(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: { defaultModelSelection: { instanceId, model: "demo-model" } },
            providerInstanceMutation: {
              operation: "upsert",
              instanceId,
              instance: {
                driver: ProviderDriverKind.make("codex"),
                displayName: "Demo Codex",
                enabled: true,
                config: {
                  setupMode: "existing",
                  binaryPath,
                  homePath: path.join(T3_HOME, "demo-codex-home"),
                  customModels: [{ slug: "demo-model", name: "Demo model" }],
                },
                environment: [
                  { name: "DEMO_PROJECT", value: project, sensitive: false },
                  { name: "DEMO_WORKSPACE_SKILL", value: name, sensitive: false },
                ],
              },
            },
          });
        }).pipe(Effect.scoped),
      );

    await configure("old-project-skill");
    try {
      await t3.open("/");
      await browser
        .locator("[data-chat-provider-model-picker-label]")
        .filter({ hasText: "Demo model" })
        .waitFor();
      await screen.getByRole("textbox").fill("$");
      await screen.getByRole("option", /old-project-skill/).waitFor();
      await configure("new-project-skill");
      try {
        await expect(screen.getByRole("option", /new-project-skill/)).toBeVisible();
        await expect(screen.getByRole("option", /old-project-skill/)).toHaveCount(0);
      } finally {
        await app.screenshot("workspace-skills-after-launch-settings-change");
      }
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {
              defaultModelSelection: {
                instanceId: ProviderInstanceId.make("devReplay"),
                model: "showcase",
              },
            },
            providerInstanceMutation: { operation: "remove", instanceId },
          });
        }).pipe(Effect.scoped),
      );
    }
  },
);
