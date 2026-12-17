import {
  applyServerProviderCheckStamps,
  applyServerProviderDeltas,
  applyServerSettingsWirePatch,
  applyUsageLimitSourceCheckStamps,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  worstHostPressureLevel,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { mergeWithDefaultKeybindings } from "@t3tools/shared/keybindings";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";

export interface ServerConfigProjection {
  readonly config: ServerConfig;
  readonly latestEvent: ServerConfigStreamEvent;
  readonly source: "cache" | "live";
}

/**
 * Published themes, runtime plugins, usage-limit sources and host pressure are current
 * machine state, so a cache could restore a set the machine no longer reports.
 */
export function withoutEnvironmentThemes(config: ServerConfig): ServerConfig {
  if (
    config.environmentThemes === undefined &&
    config.plugins === undefined &&
    config.pluginEditors === undefined &&
    config.pluginDiagnostics === undefined &&
    config.pluginsDirectoryPath === undefined &&
    config.usageLimitSources === undefined &&
    config.hostPressure === undefined
  ) {
    return config;
  }
  const {
    environmentThemes: _themes,
    plugins: _plugins,
    pluginEditors: _pluginEditors,
    pluginDiagnostics: _pluginDiagnostics,
    pluginsDirectoryPath: _pluginsDirectoryPath,
    usageLimitSources: _sources,
    hostPressure: _pressure,
    ...rest
  } = config;
  return rest;
}

/**
 * Provider pushes, reconnects, and settings writes resend unchanged data.
 * Reuse deep-equal objects so memoized UI can skip unchanged providers, models, and skills.
 */
export function reuseUnchanged<T>(previous: unknown, next: T): T {
  if (Object.is(previous, next)) return next;
  if (
    typeof previous !== "object" ||
    typeof next !== "object" ||
    previous === null ||
    next === null ||
    Array.isArray(previous) !== Array.isArray(next)
  ) {
    return next;
  }
  if (Array.isArray(next)) {
    const before = previous as ReadonlyArray<unknown>;
    let same = before.length === next.length;
    const merged = next.map((item, index) => {
      const reused = reuseUnchanged(before[index], item);
      if (reused !== before[index]) same = false;
      return reused;
    });
    return (same ? previous : merged) as T;
  }
  // Decoded settings carry Durations, which are fresh instances on every push.
  if (Equal.isEqual(next)) return (Equal.equals(previous, next) ? previous : next) as T;
  if (Object.getPrototypeOf(next) !== Object.prototype) return next;
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  let same = keys.length === Object.keys(before).length;
  const merged: Record<string, unknown> = {};
  for (const key of keys) {
    const reused = reuseUnchanged(before[key], after[key]);
    if (reused !== before[key] || !(key in before)) same = false;
    merged[key] = reused;
  }
  return (same ? previous : merged) as T;
}

type ServerProviders = ServerConfig["providers"];

/**
 * A provider sent with a catalog digest comes without its slash commands and skills. Keep the
 * lists this client holds, stale ones too, until it loads the lists the digest stands for.
 */
function withHeldProviderCatalogs(
  previous: ServerProviders | undefined,
  next: ServerProviders,
): ServerProviders {
  if (previous === undefined) return next;
  return next.map((provider) => {
    if (provider.catalogDigest === undefined || provider.loadedCatalogDigest !== undefined) {
      return provider;
    }
    const held = previous.find((candidate) => candidate.instanceId === provider.instanceId);
    if (held === undefined) return provider;
    return {
      ...provider,
      slashCommands: held.slashCommands,
      skills: held.skills,
      ...(held.loadedCatalogDigest === undefined
        ? {}
        : { loadedCatalogDigest: held.loadedCatalogDigest }),
    };
  });
}

/** Expands compact snapshots, keybinding overrides, capability profiles, and settings patches. */
export function expandServerConfigStreamEvent(
  event: ServerConfigStreamEvent,
  currentConfig?: Pick<ServerConfig, "settings">,
): ServerConfigStreamEvent {
  switch (event.type) {
    case "compactSnapshot": {
      const expanded = expandCompactServerConfig(event.config);
      return {
        version: 1,
        type: "snapshot",
        config:
          event.config.keybindingsOverridesOnly === true
            ? { ...expanded, keybindings: mergeWithDefaultKeybindings(expanded.keybindings) }
            : expanded,
      };
    }
    case "keybindingsUpdated":
      return event.payload.overridesOnly === true
        ? {
            version: 1,
            type: "keybindingsUpdated",
            payload: {
              keybindings: mergeWithDefaultKeybindings(event.payload.keybindings),
              issues: event.payload.issues,
            },
          }
        : event;
    case "providerStatuses": {
      const { providers, modelCapabilityProfiles: profiles } = event.payload;
      return profiles === undefined
        ? event
        : {
            ...event,
            payload: { providers: expandProviderModelCapabilities(providers, profiles) },
          };
    }
    case "providerStatusDeltas": {
      const { providers, modelCapabilityProfiles: profiles } = event.payload;
      return profiles === undefined
        ? event
        : {
            ...event,
            payload: { providers: expandProviderModelCapabilities(providers, profiles) },
          };
    }
    case "settingsPatched":
      return currentConfig === undefined
        ? event
        : {
            version: 1,
            type: "settingsUpdated",
            payload: {
              settings: applyServerSettingsWirePatch(currentConfig.settings, event.payload),
            },
          };
    default:
      return event;
  }
}

export function applyServerConfigProjection(
  current: Option.Option<ServerConfigProjection>,
  rawEvent: ServerConfigStreamEvent,
): Option.Option<ServerConfigProjection> {
  const event = expandServerConfigStreamEvent(rawEvent, Option.getOrUndefined(current)?.config);
  switch (event.type) {
    case "snapshot": {
      // Wire snapshots never contain published themes. Keep the previous set
      // until the server sends its authoritative theme event.
      const carriedThemes = Option.isSome(current)
        ? current.value.config.environmentThemes
        : undefined;
      const carriedPlugins = Option.isSome(current) ? current.value.config.plugins : undefined;
      const carriedPluginEditors = Option.isSome(current)
        ? current.value.config.pluginEditors
        : undefined;
      const carriedPluginDiagnostics = Option.isSome(current)
        ? current.value.config.pluginDiagnostics
        : undefined;
      const carriedPluginsDirectoryPath = Option.isSome(current)
        ? current.value.config.pluginsDirectoryPath
        : undefined;
      const carriedSources = Option.isSome(current)
        ? current.value.config.usageLimitSources
        : undefined;
      // A server without the event would never clear carried pressure.
      const heldPressure = Option.isSome(current) ? current.value.config.hostPressure : undefined;
      const carriedPressure =
        heldPressure !== undefined && event.config.environment.capabilities.hostPressure === true
          ? heldPressure
          : undefined;
      const config: ServerConfig = {
        ...event.config,
        providers: withHeldProviderCatalogs(
          Option.getOrUndefined(current)?.config.providers,
          event.config.providers,
        ),
        ...(carriedThemes === undefined ? {} : { environmentThemes: carriedThemes }),
        ...(carriedPlugins === undefined ? {} : { plugins: carriedPlugins }),
        ...(carriedPluginEditors === undefined ? {} : { pluginEditors: carriedPluginEditors }),
        ...(carriedPluginDiagnostics === undefined
          ? {}
          : { pluginDiagnostics: carriedPluginDiagnostics }),
        ...(carriedPluginsDirectoryPath === undefined
          ? {}
          : { pluginsDirectoryPath: carriedPluginsDirectoryPath }),
        ...(carriedSources === undefined ? {} : { usageLimitSources: carriedSources }),
        ...(carriedPressure === undefined ? {} : { hostPressure: carriedPressure }),
      };
      return Option.some({
        // Every reconnect re-sends the whole config, usually unchanged apart from timestamps.
        config: Option.isSome(current) ? reuseUnchanged(current.value.config, config) : config,
        latestEvent: event,
        source: "live" as const,
      });
    }
    case "keybindingsUpdated":
      return Option.map(current, (projection) => ({
        config: {
          ...projection.config,
          keybindings: reuseUnchanged(projection.config.keybindings, event.payload.keybindings),
          issues: event.payload.issues,
        },
        latestEvent: event,
        source: "live",
      }));
    case "providerStatuses":
    case "providerStatusDeltas":
      return Option.map(current, (projection) => {
        const previous = projection.config.providers;
        const providers =
          event.type === "providerStatuses"
            ? event.payload.providers
            : applyServerProviderDeltas(previous, event.payload.providers);
        return {
          config: {
            ...projection.config,
            providers: reuseUnchanged(previous, withHeldProviderCatalogs(previous, providers)),
          },
          latestEvent: event,
          source: "live",
        };
      });
    case "settingsUpdated":
      return Option.map(current, (projection) => {
        const settings = reuseUnchanged(projection.config.settings, event.payload.settings);
        return {
          config:
            settings === projection.config.settings
              ? projection.config
              : { ...projection.config, settings },
          latestEvent: event,
          source: "live",
        };
      });
    case "environmentThemesUpdated":
      return Option.map(current, (projection) => ({
        config: {
          ...projection.config,
          // Kept when empty: undefined means the theme event has not arrived yet.
          environmentThemes: event.payload.themes,
        },
        latestEvent: event,
        source: "live",
      }));
    case "pluginsUpdated":
      return Option.map(current, (projection) => {
        const plugins = reuseUnchanged(projection.config.plugins, event.payload.plugins);
        const pluginEditors = reuseUnchanged(
          projection.config.pluginEditors,
          event.payload.pluginEditors,
        );
        const pluginDiagnostics = reuseUnchanged(
          projection.config.pluginDiagnostics,
          event.payload.diagnostics,
        );
        const { pluginsDirectoryPath: _previousDir, ...rest } = projection.config;
        const nextConfig: ServerConfig = {
          ...rest,
          plugins,
          pluginEditors,
          pluginDiagnostics,
          ...(event.payload.pluginsDirectoryPath === undefined
            ? {}
            : { pluginsDirectoryPath: event.payload.pluginsDirectoryPath }),
        };
        return {
          config: reuseUnchanged(projection.config, nextConfig),
          latestEvent: event,
          source: "live",
        };
      });
    case "hostPressureUpdated":
      return Option.flatMap(current, (projection) => {
        // The same projection, so screens do not re-render, but still Some so the
        // session records this `none` and replays it to subscribers holding a warning.
        const calm = worstHostPressureLevel(event.payload) === "none";
        if (calm && projection.config.hostPressure === undefined) return current;
        const { hostPressure: _previous, ...config } = projection.config;
        return Option.some({
          config: calm
            ? config
            : {
                ...config,
                hostPressure: reuseUnchanged(projection.config.hostPressure, event.payload),
              },
          latestEvent: event,
          source: "live",
        });
      });
    case "usageLimitSourcesUpdated":
      return Option.map(current, (projection) => ({
        config: {
          ...projection.config,
          usageLimitSources: event.payload.sources.length > 0 ? event.payload.sources : undefined,
        },
        latestEvent: event,
        source: "live",
      }));
    // Callers expand compact wire events first.
    case "compactSnapshot":
    case "settingsPatched":
      return current;
    case "discoveryUpdated":
      return Option.map(current, (projection) => {
        const { payload } = event;
        let next = projection.config;
        if (payload.availableEditors !== undefined) {
          const {
            availableEditors: _editors,
            shellRevealInFileManager: _reveal,
            shellRevealInFileManagerKind: _revealKind,
            ...rest
          } = next;
          next = {
            ...rest,
            availableEditors: reuseUnchanged(
              projection.config.availableEditors,
              payload.availableEditors,
            ),
            ...(payload.shellRevealInFileManager === undefined
              ? {}
              : { shellRevealInFileManager: payload.shellRevealInFileManager }),
            ...(payload.shellRevealInFileManagerKind === undefined
              ? {}
              : { shellRevealInFileManagerKind: payload.shellRevealInFileManagerKind }),
          };
        }
        if (payload.remoteOpenTargets !== undefined) {
          next = {
            ...next,
            remoteOpenTargets: reuseUnchanged(
              projection.config.remoteOpenTargets,
              payload.remoteOpenTargets,
            ),
          };
        }
        if (payload.directEndpoints !== undefined) {
          next = {
            ...next,
            directEndpoints: reuseUnchanged(
              projection.config.directEndpoints,
              payload.directEndpoints,
            ),
          };
        }
        return {
          config: reuseUnchanged(projection.config, next),
          latestEvent: event,
          source: "live",
        };
      });
    case "checkStampsUpdated":
      return Option.map(current, (projection) => {
        const { payload } = event;
        let next = projection.config;
        if (payload.providers !== undefined && payload.providers.length > 0) {
          const providers = applyServerProviderCheckStamps(next.providers, payload.providers);
          if (providers !== next.providers) {
            next = { ...next, providers };
          }
        }
        if (
          payload.usageLimitSources !== undefined &&
          payload.usageLimitSources.length > 0 &&
          next.usageLimitSources !== undefined
        ) {
          const usageLimitSources = applyUsageLimitSourceCheckStamps(
            next.usageLimitSources,
            payload.usageLimitSources,
          );
          if (usageLimitSources !== next.usageLimitSources) {
            next = { ...next, usageLimitSources };
          }
        }
        return {
          config: next,
          latestEvent: event,
          source: "live",
        };
      });
  }
}
