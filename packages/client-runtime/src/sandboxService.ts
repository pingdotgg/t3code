import type { BrokerSandboxList } from "@t3tools/contracts/brokerSandbox";
import type {
  SandboxBrokerSummary,
  SandboxInventorySummary,
  SandboxProfileStatus,
  SandboxServiceStatus,
} from "@t3tools/contracts/sandboxService";
import type { ServerSandboxInventory } from "@t3tools/contracts/server";
import { mSource, msg, type M } from "gt-i18n";

export interface SandboxProfilePresentation {
  readonly profile: string;
  readonly providerLabel: string;
  readonly connectionLabel: string;
  readonly heartbeatLabel: string;
  readonly tone: "ok" | "neutral" | "warning";
  readonly checkedAt: string;
  readonly issues: ReadonlyArray<string>;
}

export interface SandboxServicePresentation {
  readonly name: string;
  readonly description: string;
  readonly statusLabel: string;
  readonly tone: "neutral" | "warning";
  readonly summary: string;
  readonly issues: ReadonlyArray<string>;
  readonly details: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly profiles: ReadonlyArray<SandboxProfilePresentation>;
  readonly configurationAvailable: boolean;
}

export function keyedSandboxProfiles(profiles: ReadonlyArray<SandboxProfilePresentation>) {
  const occurrences = new Map<string, number>();
  return profiles.map((profile) => {
    const identity = JSON.stringify([profile.providerLabel, profile.profile]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return { key: `${identity}:${occurrence}`, profile };
  });
}

function summarizeBroker({ resources, ...configuration }: BrokerSandboxList): SandboxBrokerSummary {
  return { ...configuration, recordedResourceCount: resources.length };
}

function summarizeInventory(inventory: ServerSandboxInventory): SandboxInventorySummary {
  const pools = new Map<string, number>();
  for (const project of inventory.projects) {
    pools.set(project.poolRoot, Math.max(pools.get(project.poolRoot) ?? 0, project.slotCount));
  }
  return {
    configured: inventory.configured,
    configurationStatus: inventory.configurationStatus,
    configuredPoolCount: pools.size,
    configuredSlotCount: [...pools.values()].reduce((total, slots) => total + slots, 0),
    executionModes: [...new Set(inventory.projects.map((project) => project.execution))],
    profiles: [
      ...new Set(
        inventory.projects.flatMap(({ profile }) =>
          profile !== null && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(profile) ? [profile] : [],
        ),
      ),
    ],
    recordedReservationCount: inventory.workspaces.length,
    recordedHostReservationCount: inventory.workspaces.filter(
      (workspace) => workspace.execution === "host",
    ).length,
    recordedVmReservationCount: inventory.workspaces.filter(
      (workspace) => workspace.execution === "darwin_vm",
    ).length,
    expiredReservationCount: inventory.workspaces.filter((workspace) => workspace.expired).length,
  };
}

function presentProfile(profile: SandboxProfileStatus, resolve: M): SandboxProfilePresentation {
  const { connection } = profile;
  const heartbeat = connection === "connected" ? profile.workerHeartbeat : "unknown";
  const issues: string[] = [];
  if (connection === "configuration-error") {
    issues.push(resolve(msg("Check this profile's sandbox connection configuration.")));
  } else if (connection === "unreachable") {
    issues.push(resolve(msg("The gateway could not be reached or authenticated.")));
  } else if (connection === "unsupported") {
    issues.push(
      resolve(msg("Update the Trogon CLI on this server to enable sandbox connection checks.")),
    );
  } else if (heartbeat === "missing") {
    issues.push(resolve(msg("The gateway answered, but no recent worker heartbeat was reported.")));
  } else if (heartbeat === "unknown") {
    issues.push(resolve(msg("The gateway answered without worker heartbeat information.")));
  }
  return {
    profile: profile.profile,
    providerLabel: profile.provider === "e2b" ? "E2B" : resolve(msg("macOS VM")),
    connectionLabel:
      connection === "connected"
        ? resolve(msg("Authenticated"))
        : connection === "configuration-error"
          ? resolve(msg("Configuration issue"))
          : connection === "unsupported"
            ? resolve(msg("CLI update required"))
            : resolve(msg("Unreachable")),
    heartbeatLabel:
      heartbeat === "seen"
        ? resolve(msg("Recent heartbeat at check"))
        : heartbeat === "missing"
          ? resolve(msg("No recent heartbeat at check"))
          : resolve(msg("Heartbeat not verified")),
    tone: connection === "connected" && heartbeat === "seen" ? "ok" : "warning",
    checkedAt: profile.checkedAt,
    issues,
  };
}

export function presentSandboxService(
  {
    broker: legacyBroker,
    inventory: legacyInventory,
    status,
  }: {
    readonly broker: BrokerSandboxList | null;
    readonly inventory: ServerSandboxInventory | null;
    readonly status?: SandboxServiceStatus | null;
  },
  resolve: M = mSource,
): SandboxServicePresentation {
  const broker =
    status != null ? status.broker : legacyBroker === null ? null : summarizeBroker(legacyBroker);
  const inventory =
    status != null
      ? status.inventory
      : legacyInventory === null
        ? null
        : summarizeInventory(legacyInventory);
  const brokerStatus = broker?.configurationStatus ?? (broker?.configured ? "ready" : "unknown");
  const managedStatus = inventory?.configurationStatus ?? "unknown";
  const statusLabel = (value: typeof brokerStatus | typeof managedStatus) => {
    switch (value) {
      case "ready":
        return resolve(msg("Configured"));
      case "not-configured":
        return resolve(msg("Not configured"));
      case "error":
        return resolve(msg("Configuration issue"));
      case "unsupported":
        return resolve(msg("Not supported on this platform"));
      case "unknown":
        return resolve(msg("Status unavailable"));
    }
  };
  const details = [
    { label: resolve(msg("Sandbox broker")), value: statusLabel(brokerStatus) },
    { label: resolve(msg("Managed workspaces")), value: statusLabel(managedStatus) },
  ];
  const issues: string[] = [];
  if (brokerStatus === "error")
    issues.push(resolve(msg("The sandbox broker configuration is invalid or unavailable.")));
  if (managedStatus === "error")
    issues.push(resolve(msg("The managed workspace configuration is invalid or unavailable.")));
  for (const issue of status?.issues ?? []) {
    if (issue === "broker-inventory")
      issues.push(resolve(msg("The sandbox broker configuration could not be read.")));
    else if (issue === "workspace-inventory")
      issues.push(resolve(msg("The managed workspace configuration could not be read.")));
    else
      issues.push(
        resolve(
          msg(
            "Some configured profiles were not checked. Reduce the number of profiles to check them all.",
          ),
        ),
      );
  }
  if (broker !== null && (broker.configured || broker.recordedResourceCount > 0)) {
    details.push(
      {
        label: resolve(msg("Recorded broker resources")),
        value: String(broker.recordedResourceCount),
      },
      {
        label: resolve(msg("Sandbox conversations")),
        value:
          broker.conversationConfigured === undefined
            ? resolve(msg("Not reported"))
            : statusLabel(broker.conversationConfigured ? "ready" : "not-configured"),
      },
    );
    if (broker.configuration !== undefined) {
      details.push(
        { label: resolve(msg("Broker provider")), value: "E2B" },
        { label: resolve(msg("Broker profile")), value: broker.configuration.profile },
      );
    }
  }
  if (inventory !== null) {
    if (inventory.configured || inventory.recordedReservationCount > 0) {
      details.push({
        label: resolve(msg("Recorded workspace reservations")),
        value: String(inventory.recordedReservationCount),
      });
    }
    if (inventory.recordedHostReservationCount > 0)
      details.push({
        label: resolve(msg("Recorded host reservations")),
        value: String(inventory.recordedHostReservationCount),
      });
    if (inventory.recordedVmReservationCount > 0)
      details.push({
        label: resolve(msg("Recorded VM reservations")),
        value: String(inventory.recordedVmReservationCount),
      });
    if (inventory.expiredReservationCount > 0)
      details.push({
        label: resolve(msg("Expired workspace reservations")),
        value: String(inventory.expiredReservationCount),
      });
    if (managedStatus === "ready" && inventory.configured) {
      const host = inventory.executionModes.includes("host");
      const vm = inventory.executionModes.includes("darwin_vm");
      details.push(
        {
          label: resolve(msg("Configured workspace pools")),
          value: String(inventory.configuredPoolCount),
        },
        {
          label: resolve(msg("Configured workspace slots")),
          value: String(inventory.configuredSlotCount),
        },
        {
          label: resolve(msg("Configured execution")),
          value:
            host && vm
              ? resolve(msg("Host and macOS VM"))
              : host
                ? resolve(msg("Host"))
                : vm
                  ? resolve(msg("macOS VM"))
                  : resolve(msg("None configured")),
        },
      );
      if (inventory.profiles.length > 0)
        details.push({
          label: resolve(msg("Workspace profiles")),
          value: inventory.profiles.join(", "),
        });
    }
  }
  const profiles = status?.profiles.map((profile) => presentProfile(profile, resolve)) ?? [];
  const configured = brokerStatus === "ready" || managedStatus === "ready";
  const unconfigured =
    brokerStatus === "not-configured" &&
    (managedStatus === "not-configured" || managedStatus === "unsupported");
  const warning = issues.length > 0 || profiles.some((profile) => profile.tone === "warning");
  const hostOnly =
    inventory?.configured === true &&
    inventory.executionModes.length === 1 &&
    inventory.executionModes[0] === "host" &&
    brokerStatus === "not-configured" &&
    profiles.length === 0;
  return {
    name: resolve(msg("Sandboxing")),
    description: resolve(msg("Sandbox broker resources and managed workspace configuration.")),
    statusLabel: warning
      ? resolve(status != null ? msg("Needs attention") : msg("Configuration issue"))
      : profiles.length > 0
        ? resolve(msg("Checks passed"))
        : configured
          ? resolve(msg("Configured"))
          : unconfigured
            ? resolve(msg("Not configured"))
            : resolve(msg("Status unavailable")),
    tone: warning ? "warning" : "neutral",
    summary:
      status == null
        ? resolve(
            msg(
              "Worker health is not reported. Counts reflect configured pools and recorded or last observed resources.",
            ),
          )
        : hostOnly
          ? resolve(
              msg(
                "Host-only workspaces run on this server and do not require a remote gateway check. Counts reflect configured pools and recorded resources.",
              ),
            )
          : resolve(
              msg(
                "Gateway and worker heartbeats reflect the shown check times. A heartbeat does not guarantee a sandbox can start. Counts reflect configured pools and recorded resources.",
              ),
            ),
    issues,
    details,
    profiles,
    configurationAvailable: broker?.configurationStatus !== undefined || inventory !== null,
  };
}
