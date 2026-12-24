import { type KeybindingRule, KeybindingsConfigError } from "@t3tools/contracts/keybindings";
import { type ProviderRuntimeModeLimitsResult } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
  upsertedKeybindingEntries,
} from "@t3tools/shared/keybindings";
import {
  applyProviderInstanceMutation,
  applyServerSettingsPatch,
} from "@t3tools/shared/serverSettings";

import type { ServerContext } from "./Context.ts";

/**
 * The server's own settings. What it holds at the start is its `serverConfig` (settings and
 * providers); these are the parts that are not.
 */
export interface SettingsOptions {
  /** The modes a managed policy or the user's settings take away from providers; none unless set. */
  readonly runtimeModeLimits?: ProviderRuntimeModeLimitsResult["limits"];
}

/**
 * The server's settings and providers as it saves them: a write merges as the server merges it
 * and streams the new settings to every connection, as the server's config stream does.
 */
export const install = (ctx: ServerContext, options: SettingsOptions = {}) => {
  const { host } = ctx;
  // Writes held from `holdWrites` on, each until its own release.
  const held: Array<Deferred.Deferred<void>> = [];
  let holding = false;
  const settingsWrites = answer(host, WS_METHODS.serverUpdateSettings, (input) => {
    const save = Effect.sync(() => {
      const patched = applyServerSettingsPatch(host.serverConfig.settings, input.patch);
      const settings =
        input.providerInstanceMutation === undefined
          ? patched
          : applyProviderInstanceMutation(patched, input.providerInstanceMutation);
      host.serverConfig = { ...host.serverConfig, settings };
      host.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings } });
      return settings;
    });
    if (!holding) return save;
    const gate = Deferred.makeUnsafe<void>();
    held.push(gate);
    return Effect.andThen(Deferred.await(gate), save);
  });
  const providerRefreshes = answer(host, WS_METHODS.serverRefreshProviders, () => ({
    providers: host.serverConfig.providers,
  }));
  // An update installs the version the provider's advisory names, as the server's updater does.
  const providerUpdates = answer(host, WS_METHODS.serverUpdateProvider, ({ instanceId }) => {
    const providers = host.serverConfig.providers.map((provider) => {
      const latest = provider.versionAdvisory?.latestVersion ?? null;
      return provider.instanceId !== instanceId || latest === null || !provider.versionAdvisory
        ? provider
        : {
            ...provider,
            version: latest,
            versionAdvisory: {
              ...provider.versionAdvisory,
              status: "current" as const,
              currentVersion: latest,
            },
          };
    });
    host.serverConfig = { ...host.serverConfig, providers };
    host.pushServerConfig({ version: 1, type: "providerStatuses", payload: { providers } });
    return { providers };
  });
  const runtimeModeLimitReads = answer(host, WS_METHODS.serverGetProviderRuntimeModeLimits, () => ({
    limits: options.runtimeModeLimits ?? [],
  }));
  // The keybindings file, empty at the start: every shortcut is a default.
  let savedKeybindings: ReadonlyArray<{
    readonly value: KeybindingRule;
    readonly rule: KeybindingRule;
  }> = [];
  const keybindingWrites = answer(host, WS_METHODS.serverUpsertKeybinding, (input) => {
    const next = upsertedKeybindingEntries(savedKeybindings, input);
    if (next === null) {
      return Effect.fail(
        new KeybindingsConfigError({
          configPath: "keybindings.json",
          detail: "Not enough room to save this shortcut and its inherited shortcuts.",
        }),
      );
    }
    savedKeybindings = next.values.map((rule) => ({ value: rule, rule }));
    const keybindings = mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(next.values));
    host.serverConfig = { ...host.serverConfig, keybindings };
    host.pushServerConfig({
      version: 1,
      type: "keybindingsUpdated",
      payload: { keybindings, issues: [] },
    });
    return Effect.succeed({ keybindings, issues: [] });
  });
  return {
    settingsWrites,
    providerRefreshes,
    providerUpdates,
    runtimeModeLimitReads,
    keybindingWrites,
    /** Later settings writes wait, each until `releaseWrite` lets the oldest one through. */
    holdWrites: () => {
      holding = true;
    },
    releaseWrite: Effect.suspend(() => {
      const gate = held.shift();
      return gate === undefined
        ? Effect.die(new Error("no settings write is held"))
        : Deferred.succeed(gate, undefined);
    }),
  };
};

export type FakeSettings = ReturnType<typeof install>;
