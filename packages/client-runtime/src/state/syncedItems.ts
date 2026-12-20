import {
  type AuthEnvironmentScope,
  type EnvironmentId,
  isManagedSettingPath,
  type ManagedPolicySummary,
  parseSyncedItemEntryKey,
  requiredScopesForServerSettingsPatch,
  type ServerSettings,
  type ServerSettingsPatch,
  type SyncedItemCollection,
  syncedItemEntryKey,
} from "@t3tools/contracts";
import { getSyncedItemState } from "@t3tools/shared/settingsSync";
import type { AtomRegistry } from "effect/reactivity";
import { type M, msg } from "gt-i18n";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import { settingsSyncEnabled } from "./sharedSettings.ts";

interface ItemConfig {
  readonly environment: {
    readonly capabilities: {
      readonly settingsSync?: boolean;
      readonly settingsSyncItems?: boolean;
    };
  };
  readonly settings: ServerSettings;
  readonly managedPolicy?: ManagedPolicySummary;
}

function itemsEnabled(config: ItemConfig | null | undefined): config is ItemConfig {
  return (
    config?.environment.capabilities.settingsSyncItems === true &&
    settingsSyncEnabled(config) === true
  );
}

export function itemSyncHostCount(hosts: Iterable<{ readonly serverConfig: ItemConfig | null }>) {
  let count = 0;
  for (const host of hosts) {
    if (itemsEnabled(host.serverConfig)) count++;
  }
  return count;
}

const actions = {
  share: msg({ context: "verb, share one settings item" })`Share`,
  keepLocal: msg("Keep different on this machine"),
  rejoin: msg("Use shared version"),
  stop: msg("Stop sharing across environments"),
};

export type SyncedItemAction = keyof typeof actions;

export const ITEM_SHARING_WARNING = msg(
  "Templates can include commands, arguments, and URL paths. Remove any secrets from them before sharing. Credential fields and on/off settings stay local.",
);

function itemAction(key: string, action: SyncedItemAction) {
  const patch: ServerSettingsPatch =
    action === "share" || action === "stop"
      ? { settingsSyncSharedItems: { [key]: action === "share" } }
      : { settingsSyncLocalOverrides: { [key]: action === "keepLocal" } };
  return { action, patch, label: actions[action] };
}

function itemControl(
  environmentId: EnvironmentId,
  config: ItemConfig,
  environmentCount: number,
  collection: SyncedItemCollection,
  itemId: string,
  exists: boolean,
) {
  const { settings, managedPolicy } = config;
  const { shared, localOverride } = getSyncedItemState(settings, environmentId, collection, itemId);
  if (!shared && (!exists || environmentCount <= 1)) return null;
  const key = syncedItemEntryKey(collection, itemId);
  const path = collection === "defaultProjectScripts" ? collection : `${collection}.${itemId}`;
  return {
    environmentId,
    collection,
    itemId,
    key,
    shared,
    localOverride,
    managedBy: isManagedSettingPath(managedPolicy, path) ? managedPolicy?.organization : undefined,
    actions: shared
      ? ([
          itemAction(key, localOverride ? "rejoin" : "keepLocal"),
          itemAction(key, "stop"),
        ] as const)
      : ([itemAction(key, "share")] as const),
  };
}

export function syncedItemControl(
  environmentId: EnvironmentId,
  config: ItemConfig | null | undefined,
  environmentCount: number,
  collection: SyncedItemCollection,
  itemId: string,
) {
  if (!itemsEnabled(config)) return null;
  const exists =
    collection === "defaultProjectScripts"
      ? config.settings.defaultProjectScripts.some((script) => script.id === itemId)
      : Object.hasOwn(config.settings[collection], itemId);
  return itemControl(environmentId, config, environmentCount, collection, itemId, exists);
}

type ItemControl = NonNullable<ReturnType<typeof syncedItemControl>>;

export function syncedItemWrite(
  item: ItemControl,
  action: SyncedItemAction,
  hasScope: (environmentId: EnvironmentId, scope: AuthEnvironmentScope) => boolean,
) {
  const { environmentId } = item;
  const patch = item.actions.find((choice) => choice.action === action)?.patch;
  if (
    item.managedBy !== undefined ||
    !patch ||
    !requiredScopesForServerSettingsPatch(patch).every((scope) => hasScope(environmentId, scope))
  )
    return null;
  return { environmentId, input: { patch } };
}

export function syncedItemDisabledReason(item: ItemControl, permitted: boolean, m: M) {
  if (item.managedBy !== undefined) return m(msg`Managed by ${{ organization: item.managedBy }}.`);
  return permitted
    ? undefined
    : m(msg("This connection lacks permission to change these settings."));
}

export type SyncedItemRow = ItemControl & { readonly label: string };

export function syncedItemRows(
  environmentId: EnvironmentId,
  config: ItemConfig,
  environmentCount: number,
) {
  if (!itemsEnabled(config)) return [];
  const rows = new Map<string, SyncedItemRow>();
  const add = (collection: SyncedItemCollection, id: string, label?: string) => {
    const item = itemControl(environmentId, config, environmentCount, collection, id, true);
    if (item) rows.set(item.key, { ...item, label: label?.trim() || id });
  };
  const { settings } = config;
  for (const id of Object.keys(settings.mcpServers)) add("mcpServers", id);
  for (const [id, instance] of Object.entries(settings.providerInstances))
    add("providerInstances", id, instance.displayName);
  for (const [id, source] of Object.entries(settings.usageLimitSources))
    add("usageLimitSources", id, source.label);
  for (const script of settings.defaultProjectScripts)
    add("defaultProjectScripts", script.id, script.name);
  // A machine can remove its own copy while pinned. Keep a way back without reading the template.
  for (const [key, entry] of Object.entries(settings.syncedSettings)) {
    if (entry.cleared || rows.has(key)) continue;
    const item = parseSyncedItemEntryKey(key);
    if (item) add(item.collection, item.itemId);
  }
  return [...rows.values()];
}

export function syncedItemSection(
  environmentId: EnvironmentId,
  environments: ReadonlyMap<EnvironmentId, EnvironmentPresentation>,
) {
  const host = environments.get(environmentId);
  if (host?.connection.phase !== "connected" || !host.serverConfig) return null;
  const rows = syncedItemRows(
    environmentId,
    host.serverConfig,
    itemSyncHostCount(environments.values()),
  );
  if (rows.length === 0) return null;
  return { title: msg`Item sharing · ${{ environment: host.entry.target.label }}`, rows };
}

const itemTypes = {
  mcpServers: msg("MCP server"),
  providerInstances: msg("Provider"),
  usageLimitSources: msg("Usage source"),
  defaultProjectScripts: msg("Default action"),
};

export function syncedItemDescription(item: SyncedItemRow, m: M) {
  const state = item.localOverride
    ? msg("Kept local")
    : item.shared
      ? msg("Shared")
      : msg("Not shared");
  return `${m(itemTypes[item.collection])} · ${m(state)}`;
}

export function syncedItemApplied(
  item: ItemControl,
  action: SyncedItemAction,
  settings: ServerSettings,
) {
  if (!settings.syncSettingsEnabled) return false;
  const state = getSyncedItemState(settings, item.environmentId, item.collection, item.itemId);
  if (action === "stop") return !state.shared;
  return state.shared && state.localOverride === (action === "keepLocal");
}

export async function saveSyncedItem<E>(
  item: SyncedItemRow,
  action: SyncedItemAction,
  registry: AtomRegistry.AtomRegistry,
  updateSettings: AtomCommand<NonNullable<ReturnType<typeof syncedItemWrite>>, ServerSettings, E>,
  hasScope: (environmentId: EnvironmentId, scope: AuthEnvironmentScope) => boolean,
) {
  const write = syncedItemWrite(item, action, hasScope);
  if (!write) return false;
  const result = await runAtomCommand(registry, updateSettings, write, { reportFailure: false });
  return result._tag === "Success" && syncedItemApplied(item, action, result.value);
}
