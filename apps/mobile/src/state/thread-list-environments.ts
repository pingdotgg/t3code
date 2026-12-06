import {
  collectEnvironmentBots,
  type EnvironmentBot,
  type EnvironmentBotFolder,
} from "@t3tools/client-runtime/state/bots";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

export type ThreadListProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "enabled" | "displayName" | "accentColor" | "iconUrl"
>;

function selectEnvironment(config: ServerConfig, isConnected: boolean) {
  return {
    isConnected,
    providers: config.providers.map(
      ({ instanceId, driver, enabled, displayName, accentColor, iconUrl }) => ({
        instanceId,
        driver,
        enabled,
        displayName,
        accentColor,
        iconUrl,
      }),
    ),
    machineKind: resolveEnvironmentMachineKind(config),
    bots: config.settings.bots,
    botFolders: config.settings.botFolders,
  };
}

type ListEnvironment = ReturnType<typeof selectEnvironment>;

function sameProviders(
  left: ReadonlyArray<ThreadListProvider>,
  right: ReadonlyArray<ThreadListProvider>,
) {
  return (
    left.length === right.length &&
    left.every((provider, index) => {
      const other = right[index]!;
      return (
        provider.instanceId === other.instanceId &&
        provider.driver === other.driver &&
        provider.enabled === other.enabled &&
        provider.displayName === other.displayName &&
        provider.accentColor === other.accentColor &&
        provider.iconUrl === other.iconUrl
      );
    })
  );
}

// Rows and chat headers select the bot list, so it keeps its identity while no bot changed.
function sameBots(left: readonly EnvironmentBot[], right: readonly EnvironmentBot[]) {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index]!;
      return (
        entry.key === other.key && entry.bot === other.bot && entry.projectId === other.projectId
      );
    })
  );
}

function sameBotFolders(
  left: readonly EnvironmentBotFolder[],
  right: readonly EnvironmentBotFolder[],
) {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) => entry.key === right[index]!.key && entry.folder === right[index]!.folder,
    )
  );
}

function collectEnvironments(
  environments: ReadonlyMap<EnvironmentId, ListEnvironment>,
  previous: {
    readonly bots: readonly EnvironmentBot[];
    readonly botFolders: readonly EnvironmentBotFolder[];
  },
) {
  const providersByEnvironmentId = new Map<EnvironmentId, ReadonlyArray<ThreadListProvider>>();
  const machineByEnvironmentId = new Map<EnvironmentId, EnvironmentMachineKind>();
  // Every protocol-2 server supports these thread actions; they only wait for its config.
  const loadedEnvironmentIds = new Set<EnvironmentId>();
  const reorderableEnvironmentIds = new Set<EnvironmentId>();
  const bots: EnvironmentBot[] = [];
  const botFolders: EnvironmentBotFolder[] = [];
  for (const [id, environment] of environments) {
    providersByEnvironmentId.set(id, environment.providers);
    machineByEnvironmentId.set(id, environment.machineKind);
    const collected = collectEnvironmentBots(id, {
      bots: environment.bots,
      botFolders: environment.botFolders,
    });
    bots.push(...collected.bots);
    botFolders.push(...collected.folders);
    loadedEnvironmentIds.add(id);
    if (environment.isConnected) reorderableEnvironmentIds.add(id);
  }
  return {
    providersByEnvironmentId,
    machineByEnvironmentId,
    pinningEnvironmentIds: loadedEnvironmentIds,
    pinReorderEnvironmentIds: reorderableEnvironmentIds,
    titleRegenerationEnvironmentIds: loadedEnvironmentIds,
    /** Every environment's bots: environments in config order, each in settings order. */
    bots: sameBots(previous.bots, bots) ? previous.bots : bots,
    /** Every environment's bot folders, ordered like `bots`. */
    botFolders: sameBotFolders(previous.botFolders, botFolders) ? previous.botFolders : botFolders,
  };
}

export function createThreadListEnvironmentsAtom(
  configsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
  connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>,
) {
  let previous = new Map<EnvironmentId, ListEnvironment>();
  let result = collectEnvironments(previous, { bots: [], botFolders: [] });
  return Atom.make((get) => {
    const configs = get(configsAtom);
    const connectedEnvironmentIds = new Set(get(connectedEnvironmentIdsAtom));
    const next = new Map<EnvironmentId, ListEnvironment>();
    let changed = configs.size !== previous.size;
    for (const [id, config] of configs) {
      const selected = selectEnvironment(config, connectedEnvironmentIds.has(id));
      const prior = previous.get(id);
      if (prior && sameProviders(prior.providers, selected.providers)) {
        selected.providers = prior.providers;
      }
      if (prior && JSON.stringify(prior.bots) === JSON.stringify(selected.bots)) {
        selected.bots = prior.bots;
      }
      if (prior && JSON.stringify(prior.botFolders) === JSON.stringify(selected.botFolders)) {
        selected.botFolders = prior.botFolders;
      }
      const unchanged =
        prior &&
        prior.providers === selected.providers &&
        prior.machineKind === selected.machineKind &&
        prior.isConnected === selected.isConnected &&
        prior.bots === selected.bots &&
        prior.botFolders === selected.botFolders;
      next.set(id, unchanged ? prior : selected);
      if (!unchanged) changed = true;
    }
    if (changed) {
      previous = next;
      result = collectEnvironments(next, result);
    }
    return result;
  }).pipe(Atom.withLabel("thread-list-environments"));
}
