import {
  type KeybindingRule,
  KeybindingsConfigError,
  type ProviderRuntimeModeLimitsResult,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
  upsertedKeybindingEntries,
} from "@t3tools/shared/keybindings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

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
  const settingsWrites = answer(host, WS_METHODS.serverUpdateSettings, ({ patch }) => {
    const settings = applyServerSettingsPatch(host.serverConfig.settings, patch);
    host.serverConfig = { ...host.serverConfig, settings };
    host.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings } });
    return settings;
  });
  const providerRefreshes = answer(host, WS_METHODS.serverRefreshProviders, () => ({
    providers: host.serverConfig.providers,
  }));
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
  return { settingsWrites, providerRefreshes, runtimeModeLimitReads, keybindingWrites };
};

export type FakeSettings = ReturnType<typeof install>;
