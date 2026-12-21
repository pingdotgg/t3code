import {
  type KeybindingRule,
  type ProviderRuntimeModeLimitsResult,
  WS_METHODS,
} from "@t3tools/contracts";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

import type { ServerContext } from "./Context.ts";

/**
 * The server's own settings. What it holds at the start is its `serverConfig` (settings, providers,
 * keybindings); these are the parts that are not.
 */
export interface SettingsOptions {
  /** The modes a managed policy or the user's settings take away from providers; none unless set. */
  readonly runtimeModeLimits?: ProviderRuntimeModeLimitsResult["limits"];
}

const sameRule = (rule: KeybindingRule, target: Pick<KeybindingRule, "key" | "command" | "when">) =>
  rule.key === target.key && rule.command === target.command && rule.when === target.when;

/**
 * The server's settings, keybindings and providers as it saves them: each write updates its
 * config and streams the change to every connection, as the server's config stream does.
 */
export const install = (ctx: ServerContext, options: SettingsOptions = {}) => {
  const { host } = ctx;
  const settingsWrites = answer(host, WS_METHODS.serverUpdateSettings, ({ patch }) => {
    const settings = applyServerSettingsPatch(host.serverConfig.settings, patch);
    host.serverConfig = { ...host.serverConfig, settings };
    host.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings } });
    return settings;
  });

  let rules: ReadonlyArray<KeybindingRule> = DEFAULT_KEYBINDINGS;
  const saveRules = (next: ReadonlyArray<KeybindingRule>) => {
    rules = next;
    const keybindings = compileResolvedKeybindingsConfig(rules);
    host.serverConfig = { ...host.serverConfig, keybindings };
    host.pushServerConfig({
      version: 1,
      type: "keybindingsUpdated",
      payload: { keybindings, issues: [] },
    });
    return { keybindings, issues: [] };
  };
  const keybindingWrites = answer(host, WS_METHODS.serverUpsertKeybinding, (input) =>
    saveRules([
      ...rules.filter(
        (rule) =>
          !sameRule(rule, input) && (input.replace === undefined || !sameRule(rule, input.replace)),
      ),
      {
        key: input.key,
        command: input.command,
        ...(input.when === undefined ? {} : { when: input.when }),
      },
    ]),
  );
  const keybindingRemovals = answer(host, WS_METHODS.serverRemoveKeybinding, (target) =>
    saveRules(rules.filter((rule) => !sameRule(rule, target))),
  );

  const providerRefreshes = answer(host, WS_METHODS.serverRefreshProviders, () => ({
    providers: host.serverConfig.providers,
  }));
  const runtimeModeLimitReads = answer(host, WS_METHODS.serverGetProviderRuntimeModeLimits, () => ({
    limits: options.runtimeModeLimits ?? [],
  }));

  return {
    settingsWrites,
    keybindingWrites,
    keybindingRemovals,
    providerRefreshes,
    runtimeModeLimitReads,
  };
};

export type FakeSettings = ReturnType<typeof install>;
