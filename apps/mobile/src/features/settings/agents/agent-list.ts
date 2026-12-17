import { mSource, msg } from "gt-react-native";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import {
  defaultInstanceIdForDriver,
  isManagedDriverAllowed,
  isManagedSettingPath,
  ProviderDriverKind,
  ProviderInstanceId,
  providerInstanceConfigEnabledFlag,
  resolveOfficialAcpRegistryIconUrl,
  resolveProviderInstanceEnabled,
  withProviderUsageAccess,
  type AcpRegistrySearchAgent,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

import type { MessageResolver } from "../../../i18n/messages";

// The agents a server runs, as the web's agent settings list them (ProviderSettingsPanel), and
// the settings writes that add, switch and remove them.

export const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
/** Codex's and Claude's default slots run before anyone configures them, so their ids are never free. */
const ALWAYS_TAKEN_IDS = [
  defaultInstanceIdForDriver(CODEX_DRIVER),
  defaultInstanceIdForDriver(CLAUDE_DRIVER),
];

type ProviderInstances = ServerSettings["providerInstances"];

export interface AgentRow {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  /** What settings hold for it; undefined for a default slot nobody configured. */
  readonly instance: ProviderInstanceConfig | undefined;
  /** The driver's own slot, whose id is the driver's: it is reset, not removed. */
  readonly isDefault: boolean;
  /** What the server last reported; undefined until it does. */
  readonly provider: ServerProvider | undefined;
}

export function agentRows(input: {
  readonly providerInstances: ProviderInstances;
  readonly providers: ReadonlyArray<ServerProvider>;
}): AgentRow[] {
  const live = (instanceId: ProviderInstanceId) =>
    input.providers.find((provider) => provider.instanceId === instanceId);
  // Cursor's default slot exists only on servers that report it.
  const definitions = providerClients.definitions.filter(
    (definition) =>
      definition.driverKind !== CURSOR_DRIVER ||
      input.providers.some(
        (provider) => provider.instanceId === defaultInstanceIdForDriver(CURSOR_DRIVER),
      ),
  );
  const byDriver = new Map<
    ProviderDriverKind,
    Array<[ProviderInstanceId, ProviderInstanceConfig]>
  >();
  for (const [instanceId, instance] of Object.entries(input.providerInstances)) {
    const list = byDriver.get(instance.driver) ?? [];
    list.push([ProviderInstanceId.make(instanceId), instance]);
    byDriver.set(instance.driver, list);
  }
  const defaultIds = new Set<string>(
    definitions.map((definition) => defaultInstanceIdForDriver(definition.driverKind)),
  );
  const rows: AgentRow[] = [];
  for (const definition of definitions) {
    const driver = definition.driverKind;
    const defaultId = defaultInstanceIdForDriver(driver);
    const explicit = Object.hasOwn(input.providerInstances, defaultId)
      ? input.providerInstances[defaultId]
      : undefined;
    const hasDefaultSlot = definition.hasDefaultInstance !== false || explicit !== undefined;
    if (
      hasDefaultSlot &&
      (driver === CODEX_DRIVER ||
        driver === CLAUDE_DRIVER ||
        explicit !== undefined ||
        resolveProviderInstanceEnabled({ driver }))
    ) {
      rows.push({
        instanceId: defaultId,
        driver,
        instance: explicit,
        isDefault: true,
        provider: live(defaultId),
      });
    }
    for (const [instanceId, instance] of byDriver.get(driver) ?? []) {
      if (instanceId === defaultId) continue;
      rows.push({ instanceId, driver, instance, isDefault: false, provider: live(instanceId) });
    }
  }
  // Drivers this app doesn't know, such as another build's, are listed as they are.
  const known = new Set<string>(definitions.map((definition) => definition.driverKind));
  for (const [driver, list] of byDriver) {
    if (known.has(driver)) continue;
    for (const [instanceId, instance] of list) {
      rows.push({
        instanceId,
        driver,
        instance,
        isDefault: defaultIds.has(instanceId),
        provider: live(instanceId),
      });
    }
  }
  return rows;
}

export function agentName(row: Pick<AgentRow, "driver" | "instance" | "provider">): string {
  return (
    row.instance?.displayName?.trim() ||
    row.provider?.displayName?.trim() ||
    providerClients.get(row.driver)?.label ||
    String(row.driver)
  );
}

/** On as settings say, which is what the next thread gets; the server's report can lag it. */
export function agentEnabled(row: Pick<AgentRow, "driver" | "instance">): boolean {
  return resolveProviderInstanceEnabled(row.instance ?? { driver: row.driver });
}

/** The installed CLI's version (null: unknown); a legacy report without that key has only `version`. */
export function agentVersion(
  provider: Pick<ServerProvider, "installed" | "version" | "installedVersion"> | undefined,
): string | null {
  if (!provider?.installed) return null;
  return provider.installedVersion === undefined ? provider.version : provider.installedVersion;
}

/** One line on where the agent stands; `ready` lights its dot. Components pass `useMessages()`. */
export function agentStatus(
  row: Pick<AgentRow, "driver" | "instance" | "provider">,
  resolve: MessageResolver = mSource,
): {
  readonly headline: string;
  readonly ready: boolean;
} {
  const provider = row.provider;
  const status = (headline: string, ready = false) => ({ headline, ready });
  if (!agentEnabled(row)) return status(resolve(msg("Turned off")));
  if (!provider) return status(resolve(msg("Checking…")));
  if (!provider.installed) return status(resolve(msg("Not installed")));
  if (provider.auth.status === "unauthenticated") return status(resolve(msg("Not signed in")));
  if (provider.status === "warning") return status(resolve(msg("Needs attention")));
  if (provider.status === "error") {
    return status(resolve(msg({ context: "agent status" })`Unavailable`));
  }
  if (provider.auth.status === "authenticated") return status(resolve(msg("Signed in")), true);
  return status(resolve(msg({ context: "agent status" })`Ready`), true);
}

/**
 * The upsert rewrites the whole instance, so it starts from `providerInstances` read at the tap.
 * A saved config's own `enabled: false` also keeps it off; on clears it as the server's hydration does.
 */
export function planAgentToggle(
  agent: Pick<AgentRow, "instanceId" | "driver">,
  providerInstances: ProviderInstances,
  enabled: boolean,
): ProviderInstanceMutation {
  const instance = (Object.hasOwn(providerInstances, agent.instanceId)
    ? providerInstances[agent.instanceId]
    : undefined) ?? { driver: agent.driver };
  const config = instance.config;
  return {
    operation: "upsert",
    instanceId: agent.instanceId,
    instance: {
      ...instance,
      enabled,
      ...(enabled && providerInstanceConfigEnabledFlag(config) === false
        ? { config: { ...(config as Record<string, unknown>), enabled: true } }
        : {}),
    },
  };
}

/** Saves whether this server may read usage data for this agent, keeping its other saved fields intact. */
export function planAgentUsageAccess(
  agent: Pick<AgentRow, "instanceId" | "driver">,
  providerInstances: ProviderInstances,
  allowed: boolean,
): ProviderInstanceMutation {
  const existing = Object.hasOwn(providerInstances, agent.instanceId)
    ? providerInstances[agent.instanceId]
    : undefined;
  return {
    operation: "upsert",
    instanceId: agent.instanceId,
    instance: withProviderUsageAccess(existing, agent.driver, allowed ? "allowed" : "denied"),
  };
}

/**
 * What a person may change on this server: nothing the policy manages, and a driver it refuses
 * may be turned off but not on. An added agent is removed; a configured default slot is reset.
 */
export function agentControls(
  row: Pick<AgentRow, "instanceId" | "driver" | "instance" | "isDefault">,
  policy: ManagedPolicySummary | undefined,
): {
  readonly canToggle: boolean;
  readonly removal: "remove" | "reset" | null;
  readonly lockedBy?: string;
} {
  if (policy && isManagedSettingPath(policy, `providerInstances.${row.instanceId}`)) {
    return { canToggle: false, removal: null, lockedBy: policy.organization };
  }
  return {
    canToggle: agentEnabled(row) || isManagedDriverAllowed(policy, row.driver),
    removal: !row.isDefault ? "remove" : row.instance !== undefined ? "reset" : null,
  };
}

function configString(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** A registry agent's downloaded files go once no agent uses them; the server decides that. */
export function planAgentRemoval(row: {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig | undefined;
}): { readonly mutation: ProviderInstanceMutation; readonly uninstallAgentId: string | null } {
  const config = row.instance?.config;
  return {
    mutation: { operation: "remove", instanceId: row.instanceId },
    uninstallAgentId:
      row.instance?.driver === ACP_REGISTRY_DRIVER && configString(config, "source") !== "local"
        ? configString(config, "agentId")
        : null,
  };
}

/**
 * A removal goes by id, so it is sent only while the saved agent is the one its confirmation named:
 * same driver and name, and for a registry agent the same source and registry agent. Gone is not.
 */
export function isSameSavedAgent(
  shown: ProviderInstanceConfig,
  saved: ProviderInstanceConfig | undefined,
): boolean {
  if (saved === undefined || saved.driver !== shown.driver) return false;
  if ((saved.displayName?.trim() ?? "") !== (shown.displayName?.trim() ?? "")) return false;
  if (shown.driver !== ACP_REGISTRY_DRIVER) return true;
  return (
    configString(saved.config, "agentId") === configString(shown.config, "agentId") &&
    configString(saved.config, "source") === configString(shown.config, "source")
  );
}

/** Built-in agents the policy allows, the featured first; the registry is searched apart. */
export function addableAgentKinds(policy: ManagedPolicySummary | undefined) {
  const allowed = providerClients.definitions.filter(
    (definition) =>
      definition.driverKind !== ACP_REGISTRY_DRIVER &&
      isManagedDriverAllowed(policy, definition.driverKind),
  );
  return [
    ...allowed.filter((definition) => definition.featured !== false),
    ...allowed.filter((definition) => definition.featured === false),
  ];
}

const BUILT_IN_REGISTRY_AGENT_IDS = new Set(
  providerClients.definitions.flatMap((definition) => definition.acpRegistryAgentIds ?? []),
);

function isAddedRegistryAgent(providerInstances: ProviderInstances, agentId: string) {
  return Object.values(providerInstances).some(
    (instance) =>
      instance.driver === ACP_REGISTRY_DRIVER &&
      configString(instance.config, "source") !== "local" &&
      configString(instance.config, "agentId") === agentId,
  );
}

/** Registry results less the agents built in here, each marked if this server has it already. */
export function registryAgentChoices(
  agents: ReadonlyArray<AcpRegistrySearchAgent>,
  providerInstances: ProviderInstances,
) {
  return agents
    .filter((agent) => !BUILT_IN_REGISTRY_AGENT_IDS.has(agent.id))
    .map((agent) => ({ agent, added: isAddedRegistryAgent(providerInstances, agent.id) }));
}

export type AgentKind =
  | { readonly type: "driver"; readonly driver: ProviderDriverKind }
  | { readonly type: "registry"; readonly agent: AcpRegistrySearchAgent };

/**
 * A new agent, on, under a free id made from its name, as the web's Add agent makes it. At the tap
 * it also refuses what the create would (before a registry agent is prepared): a driver the policy
 * refuses, or `shownInstanceId`, the id the screen showed, taken since in the saved agents passed.
 */
export function planAgentCreate(
  input: {
    readonly providerInstances: ProviderInstances;
    readonly policy: ManagedPolicySummary | undefined;
    readonly kind: AgentKind;
    readonly name: string;
    readonly shownInstanceId?: ProviderInstanceId;
  },
  resolve: MessageResolver = mSource,
): { readonly mutation: ProviderInstanceMutation } | { readonly error: string } {
  const name = input.name.trim();
  if (name.length === 0) return { error: resolve(msg("Enter a name for this agent.")) };
  const driver = input.kind.type === "driver" ? input.kind.driver : ACP_REGISTRY_DRIVER;
  const driverLabel = providerClients.get(driver)?.label;
  if (input.policy && !isManagedDriverAllowed(input.policy, driver)) {
    return {
      error: resolve(
        msg`${{ organization: input.policy.organization }}'s policy doesn't allow ${{ agent: driverLabel ?? driver }} agents.`,
      ),
    };
  }
  const fallback = input.kind.type === "driver" ? driver : `${driver}_custom`;
  const taken = new Set<string>([...ALWAYS_TAKEN_IDS, ...Object.keys(input.providerInstances)]);
  const free = ProviderInstanceId.make(
    deriveAvailableInstanceId(
      (label) =>
        input.kind.type === "driver" && label === driverLabel
          ? driver
          : deriveInstanceId(driver, label) || fallback,
      name,
      taken,
    ),
  );
  // The shown id is kept while it is free; once another agent has it, the person sees the next one.
  if (input.shownInstanceId !== undefined && taken.has(input.shownInstanceId)) {
    return {
      error: resolve(
        msg`${{ id: input.shownInstanceId }} is already taken on this server. Press Add again to save it as ${{ next: free }}.`,
      ),
    };
  }
  const instanceId = input.shownInstanceId ?? free;
  if (input.policy && isManagedSettingPath(input.policy, `providerInstances.${instanceId}`)) {
    return { error: resolve(msg`Managed by ${{ organization: input.policy.organization }}.`) };
  }
  let config: Record<string, unknown> | undefined;
  if (input.kind.type === "registry") {
    const iconUrl = resolveOfficialAcpRegistryIconUrl(input.kind.agent.icon);
    config = {
      agentId: input.kind.agent.id,
      distribution: "auto",
      ...(iconUrl ? { registryIconUrl: iconUrl } : {}),
    };
  } else if (driver === CODEX_DRIVER) {
    // Codex signs in with what its CLI already has on the server, as the web's manual setup does.
    config = { setupMode: "existing" };
  }
  return {
    mutation: {
      operation: "create",
      instanceId,
      instance: { driver, enabled: true, displayName: name, ...(config ? { config } : {}) },
    },
  };
}

/**
 * Whether the agent's page offers Check for updates (an installed agent that can update, or names
 * its update command), and what a finished check found.
 */
export function agentUpdateCheck(provider: ServerProvider | undefined): {
  readonly offered: boolean;
  readonly found: "current" | "newer" | "nothing";
} {
  const advisory = provider?.versionAdvisory;
  return {
    offered:
      provider !== undefined &&
      provider.installed &&
      advisory !== undefined &&
      (advisory.canUpdate || advisory.updateCommand !== null),
    found:
      advisory?.status === "current" ? "current" : advisory?.latestVersion ? "newer" : "nothing",
  };
}

// The web's `forkProviderLoginCommands.ts`, for the agents that sign in only on their own machine.
const SIGN_IN: Readonly<Record<string, { readonly binary: string; readonly args: string }>> = {
  muse: { binary: "muse", args: " login" },
  kiro: { binary: "kiro-cli", args: " login" },
  fx: { binary: "fx", args: " login" },
  pi: { binary: "pi", args: "" },
};

/** The command an agent signs in with on its own machine, quoted for that machine's shell. */
export function agentSignInCommand(driver: string, config: unknown, os: string): string | null {
  const signIn = SIGN_IN[driver];
  if (signIn === undefined) return null;
  const configured =
    typeof config === "object" && config !== null && "binaryPath" in config
      ? config.binaryPath
      : undefined;
  const binary =
    typeof configured === "string" && configured.trim() ? configured.trim() : signIn.binary;
  const quoted =
    /^[A-Za-z0-9_./:\\-]+$/.test(binary) && (os === "windows" || !binary.includes("\\"))
      ? binary
      : os === "windows"
        ? `& '${binary.replaceAll("'", "''")}'`
        : `'${binary.replaceAll("'", `'"'"'`)}'`;
  return `${quoted}${signIn.args}`;
}
