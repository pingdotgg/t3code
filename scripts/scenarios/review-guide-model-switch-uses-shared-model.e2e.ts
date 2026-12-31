import { ProviderDriverKind, ProviderInstanceId } from "@dume/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { DUME_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const setProviders = (home: string, origin: string, codexEnabled: boolean) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      for (const [instanceId, driver, enabled] of [
        [claude, "claudeAgent", true],
        [codex, "codex", codexEnabled],
      ] as const) {
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: { driver: ProviderDriverKind.make(driver), enabled },
          },
        });
      }
    }).pipe(Effect.scoped),
  );

/** Enabled providers that list models. */
const usableProviders = (home: string, origin: string) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const { providers } = yield* client["server.getConfig"]({});
      return providers
        .filter(({ instanceId }) => instanceId === claude || instanceId === codex)
        .filter((provider) => provider.enabled && provider.models.length > 0)
        .map((provider) => provider.instanceId)
        .toSorted();
    }).pipe(Effect.scoped),
  );

const reviewGuideProvider = (home: string, origin: string) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const settings = yield* client["server.getSettings"]({});
      return settings.reviewGuideModelSelection?.instanceId ?? null;
    }).pipe(Effect.scoped),
  );

// Needs the real `claude` and `codex` CLIs installed.
test(
  "The review guide model switch saves a model every selected environment has",
  WEB,
  async ({ dume, app, screen }) => {
    await dume.project("demo");
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host, token } = await server.ready;
      await setProviders(DUME_HOME, origin, true);
      await setProviders(SECOND_HOME, host, false);
      await expect
        .poll(() => usableProviders(DUME_HOME, origin), { timeout: 60_000 })
        .toEqual([claude, codex]);
      await expect
        .poll(() => usableProviders(SECOND_HOME, host), { timeout: 60_000 })
        .toEqual([claude]);

      await dume.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment", { exact: true });
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment", { exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });

      await dume.open("/settings/source-control");
      const guides = screen.getByRole("switch", "Review guides", { exact: true });
      await guides.waitFor({ timeout: 60_000 });
      await guides.tap();
      await expect(guides).toBeChecked();
      const modelSwitch = screen.getByRole("switch", "Use a separate review guide model");
      await expect(modelSwitch).toBeEnabled();
      await app.screenshot("before-switch");
      await modelSwitch.tap();
      await expect
        .poll(() => reviewGuideProvider(DUME_HOME, origin), { timeout: 15_000 })
        .not.toBe(null);
      await app.screenshot("after-switch");
      expect([
        await reviewGuideProvider(DUME_HOME, origin),
        await reviewGuideProvider(SECOND_HOME, host),
      ]).toEqual([claude, claude]);
      await expect(modelSwitch).toBeChecked();
    } finally {
      await server.stop();
    }
  },
);
