import { KeybindingRule, KeybindingsConfigError } from "@t3tools/contracts/keybindings";
import {
  type ProviderRuntimeModeLimitsResult,
  TelemetryLockedError,
} from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import {
  compileResolvedKeybindingsConfig,
  isSameKeybindingRule,
  mergeWithDefaultKeybindings,
  upsertedKeybindingEntries,
} from "@t3tools/shared/keybindings";
import {
  applyProviderInstanceMutation,
  applyServerSettingsPatch,
} from "@t3tools/shared/serverSettings";
import { telemetryTierWrite } from "@t3tools/shared/telemetryTierWrite";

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
const isKeybindingRule = Schema.is(KeybindingRule);

export const install = (ctx: ServerContext, options: SettingsOptions = {}) => {
  const { host } = ctx;
  // Writes held from `holdWrites` on, each until its own release.
  const held: Array<Deferred.Deferred<void>> = [];
  let holding = false;
  let failing = 0;
  const settingsWrites = answer(host, WS_METHODS.serverUpdateSettings, (input) => {
    if (failing > 0) {
      failing -= 1;
      return Effect.fail(
        new ServerSettingsError({ settingsPath: "settings.json", operation: "write-file" }),
      );
    }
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
  // A tier write saves as the server's AnalyticsService saves it, and pushes the new status.
  const telemetryWrites = answer(host, WS_METHODS.serverSetTelemetryTier, (input) =>
    Effect.gen(function* () {
      const before = host.serverConfig.observability.telemetry ?? {
        effectiveTier: host.serverConfig.settings.telemetryTier,
        configuredTier: host.serverConfig.settings.telemetryTier,
      };
      if (before.lockedBy !== undefined) {
        return yield* new TelemetryLockedError({
          lockedBy: before.lockedBy,
          ...(before.lockDetail === undefined ? {} : { lockDetail: before.lockDetail }),
          effectiveTier: before.effectiveTier,
        });
      }
      const write = telemetryTierWrite(
        input,
        {
          tier: host.serverConfig.settings.telemetryTier,
          updatedAt: host.serverConfig.settings.telemetryTierUpdatedAt,
        },
        DateTime.formatIso(yield* DateTime.now),
      );
      if (write === undefined) return before;
      const settings = {
        ...host.serverConfig.settings,
        telemetryTier: write.tier,
        telemetryTierUpdatedAt: write.updatedAt,
      };
      const telemetry = { ...before, effectiveTier: write.tier, configuredTier: write.tier };
      host.serverConfig = {
        ...host.serverConfig,
        settings,
        observability: { ...host.serverConfig.observability, telemetry },
      };
      host.pushServerConfig({
        version: 1,
        type: "settingsUpdated",
        payload: { settings, telemetry },
      });
      return telemetry;
    }),
  );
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
    return Effect.succeed(reloadKeybindings());
  });
  // The server reloads the file after a write and reports what it still rejects.
  const reloadKeybindings = () => {
    const keybindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig(savedKeybindings.map(({ rule }) => rule)),
    );
    const issues = host.serverConfig.issues;
    host.serverConfig = { ...host.serverConfig, keybindings };
    host.pushServerConfig({
      version: 1,
      type: "keybindingsUpdated",
      payload: { keybindings, issues },
    });
    return { keybindings, issues };
  };
  // A rejected entry, which the config's `issues` stand for, goes by the fields written for it.
  const keybindingRemovals = answer(host, WS_METHODS.serverRemoveKeybinding, (input) => {
    const target = { key: input.key, command: input.command, when: input.when };
    if (isKeybindingRule(target)) {
      savedKeybindings = savedKeybindings.filter(({ rule }) => !isSameKeybindingRule(rule, target));
    }
    const issues = host.serverConfig.issues.filter(
      (issue) =>
        issue.kind !== "keybindings.invalid-entry" ||
        issue.entry?.key !== input.key ||
        issue.entry.command !== input.command ||
        issue.entry.when !== input.when,
    );
    host.serverConfig = { ...host.serverConfig, issues };
    return Effect.succeed(reloadKeybindings());
  });
  // A text generator's API answers with one model, as a reachable OpenAI-compatible server does.
  const textGeneratorChecks = answer(host, WS_METHODS.serverListTextGeneratorModels, () =>
    Effect.succeed({ models: [{ id: "gpt-4o-mini", name: "GPT-4o mini" }] }),
  );
  return {
    settingsWrites,
    textGeneratorChecks,
    telemetryWrites,
    providerRefreshes,
    providerUpdates,
    runtimeModeLimitReads,
    keybindingWrites,
    keybindingRemovals,
    /** The next `count` settings writes fail, as a server that can't write its settings file. */
    failWrites: (count: number) => {
      failing = count;
    },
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
