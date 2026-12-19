import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ServerSettings from "../../serverSettings.ts";
import { persistClaudeConnectionAfterAuth } from "./ClaudeDriver.ts";

const config = {
  enabled: true,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: "",
  idleCompaction: "default",
} as const;

it.effect("persists authenticated default Claude sign-in for update eligibility", () =>
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const instanceId = ProviderInstanceId.make("claudeAgent");

    yield* persistClaudeConnectionAfterAuth({
      instanceId,
      enabled: true,
      config,
      refresh: Effect.succeed({ auth: { status: "authenticated" } }),
      serverSettings,
    });

    const settings = yield* serverSettings.getSettings;
    const provider = { enabled: true, auth: { status: "authenticated" } };
    expect(settings.providerInstances[instanceId]).toMatchObject({
      driver: "claudeAgent",
      enabled: true,
      config: {
        binaryPath: config.binaryPath,
        homePath: config.homePath,
        customModels: config.customModels,
      },
    });
    expect(
      settings.providerInstances[instanceId] !== undefined &&
        provider.enabled &&
        provider.auth.status === "authenticated",
    ).toBe(true);
  }).pipe(Effect.provide(ServerSettings.layerTest())),
);

it.effect("does not persist a Claude instance when sign-in remains unauthenticated", () =>
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const instanceId = ProviderInstanceId.make("claudeAgent");

    yield* persistClaudeConnectionAfterAuth({
      instanceId,
      enabled: true,
      config,
      refresh: Effect.succeed({ auth: { status: "unauthenticated" } }),
      serverSettings,
    });

    expect((yield* serverSettings.getSettings).providerInstances[instanceId]).toBeUndefined();
  }).pipe(Effect.provide(ServerSettings.layerTest())),
);
