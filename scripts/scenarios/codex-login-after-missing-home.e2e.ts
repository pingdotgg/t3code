import { ProviderDriverKind, ProviderInstanceId } from "@dume/contracts/providerInstance";
import { writeFakeCli } from "@dume/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

const peer = `
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.CODEX_HOME;
const auth = join(home, "auth.json");
if (process.argv[2] === "login") {
  mkdirSync(home, { recursive: true });
  writeFileSync(auth, "{}");
  process.exit(0);
}
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.156.1");
  process.exit(0);
}
if (!existsSync(home)) {
  process.stderr.write("CODEX_HOME does not exist");
  process.exit(1);
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const signedIn = existsSync(auth);
  const result = method === "initialize" ? {
    userAgent: "codex/0.156.1", codexHome: home, platformFamily: "unix", platformOs: "linux",
  } : method === "account/read" ? {
    account: signedIn ? { type: "apiKey" } : null,
    requiresOpenaiAuth: true,
  } : method === "model/list" || method === "skills/list" ? { data: [] } : undefined;
  console.log(JSON.stringify(result === undefined
    ? { id, error: { code: -32601, message: "Method not found" } }
    : { id, result }));
}
`;

test(
  "Provider settings show a Codex CLI login after its home is created",
  WEB,
  async ({ dume, app, screen }) => {
    await dume.project("demo");
    const instanceId = ProviderInstanceId.make("codex-login-demo");
    const binaryPath = await runPromise(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = path.join(DUME_HOME, "fresh-codex-home");
        const binaryPath = writeFakeCli({
          directory: path.join(DUME_HOME, "bin"),
          name: "codex-login-demo",
          source: peer,
          env: { CODEX_HOME: homePath },
        });
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {
            backgroundActivity: {
              profile: "custom",
              baseProfile: "balanced",
              overrides: { providerHealthRefreshInterval: Duration.zero },
            },
          },
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              displayName: "Demo Codex",
              enabled: true,
              config: { setupMode: "existing", binaryPath, homePath },
            },
          },
        });
        return binaryPath;
      }).pipe(Effect.scoped),
    );

    try {
      await dume.open(`/settings/providers?instanceId=${instanceId}`);
      await screen.getByText("Unavailable", { exact: true }).first().waitFor();
      await runPromise(run(binaryPath, ["login"]));
      try {
        await expect(
          screen.getByText("Authenticated · OpenAI API Key", { exact: true }).first(),
        ).toBeVisible();
      } finally {
        await app.screenshot("codex-provider-status-after-terminal-login");
      }

      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = path.join(DUME_HOME, "fresh-codex-home");
          yield* fs.rename(home, path.join(DUME_HOME, "previous-codex-home"));
          yield* fs.makeDirectory(home);
        }),
      );
      const status = screen
        .getByText(/^(?:Authenticated · OpenAI API Key|Not authenticated)$/)
        .first();
      try {
        await expect.soft(status).toHaveText("Not authenticated");
      } finally {
        await app.screenshot("codex-provider-status-after-home-replacement");
      }
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: { backgroundActivity: { profile: "balanced", overrides: {} } },
            providerInstanceMutation: { operation: "remove", instanceId },
          });
        }).pipe(Effect.scoped),
      );
    }
  },
);
