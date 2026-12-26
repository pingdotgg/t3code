import {
  DEFAULT_MANAGED_TUNNEL_LIMIT,
  type RelayClientEnvironmentRecord,
  type RelayT3ChatLinkResponse,
  T3CHAT_PLAN_TUNNEL_LIMITS,
} from "@t3tools/contracts/relay";
import * as Option from "effect/Option";
import { type M, msg } from "gt-i18n";

import type { ConnectionRoute } from "../connection/catalog.ts";
import type { PreparedConnection } from "../connection/model.ts";
import type { RelayEnvironmentDiscoveryState } from "./discovery.ts";

/**
 * How signed-in devices reach a machine on the account: through its tunnel or directly, only
 * directly over LAN or Tailscale, or not at all because it only publishes agent activity.
 */
export type ConnectMachineAccess = "tunnel" | "direct" | "none";

export function connectMachineAccess(
  machine: Pick<RelayClientEnvironmentRecord, "endpoint" | "directAccess">,
): ConnectMachineAccess {
  if (machine.endpoint.providerKind === "cloudflare_tunnel") return "tunnel";
  return machine.directAccess ? "direct" : "none";
}

/** Whether `route` is a T3 Connect route to a machine without a tunnel, so nothing connects over it. */
export function isRouteWithoutTunnel(
  discovery: RelayEnvironmentDiscoveryState,
  route: ConnectionRoute,
): boolean {
  if (route.target._tag !== "RelayConnectionTarget") return false;
  const machine = discovery.environments.get(route.target.environmentId)?.environment;
  return machine !== undefined && connectMachineAccess(machine) === "direct";
}

/** What turning a machine's tunnel off costs, and more when `connection`, this device's own, uses it. */
export function tunnelOffMessage(
  connection: Option.Option<Pick<PreparedConnection, "target">>,
  resolve: M,
): string {
  const throughTunnel =
    Option.isSome(connection) && connection.value.target._tag === "RelayConnectionTarget";
  return [
    resolve(
      msg(
        "Your devices reach it over LAN or Tailscale only. Its webhooks, guest links and cloud MCP apps stop working until you turn the tunnel on again.",
      ),
    ),
    ...(throughTunnel
      ? [
          resolve(
            msg(
              "This device is connected through the tunnel, so it loses its connection unless it can reach the machine directly.",
            ),
          ),
        ]
      : []),
  ].join(" ");
}

/** "LAN, Tailscale": how devices reach the machine besides its tunnel, or null when unknown. */
export function connectMachineSummary(
  machine: Pick<RelayClientEnvironmentRecord, "endpoint" | "directAccess" | "routes">,
  resolve: M,
): string | null {
  if (connectMachineAccess(machine) === "none") return resolve(msg("Activity publishing only"));
  const kinds = new Set(machine.routes.map((route) => route.kind));
  const networks = [
    ...(kinds.has("lan") ? ["LAN"] : []),
    ...(kinds.has("tailnet") ? ["Tailscale"] : []),
  ];
  return networks.length === 0 ? null : networks.join(", ");
}

/** How this account can raise its tunnel cap: link T3 Chat, or upgrade the linked plan. */
export type ManagedTunnelUpgrade = "link" | "pro" | "premier" | null;

export interface ConnectTunnelCap {
  readonly limit: number;
  readonly upgrade: ManagedTunnelUpgrade;
}

// Mirrors the relay's cap: a manual override is exact, otherwise the T3 Chat plan raises the default.
export function connectTunnelCap(t3Chat: RelayT3ChatLinkResponse): ConnectTunnelCap {
  if (t3Chat.maxTunnelsOverride !== undefined) {
    return { limit: t3Chat.maxTunnelsOverride, upgrade: null };
  }
  if (!t3Chat.available) return { limit: DEFAULT_MANAGED_TUNNEL_LIMIT, upgrade: null };
  switch (t3Chat.link?.plan) {
    case "premier":
      return { limit: T3CHAT_PLAN_TUNNEL_LIMITS.premier, upgrade: null };
    case "pro":
      return { limit: T3CHAT_PLAN_TUNNEL_LIMITS.pro, upgrade: "premier" };
    case "free":
      return { limit: DEFAULT_MANAGED_TUNNEL_LIMIT, upgrade: "pro" };
    case undefined:
      return { limit: DEFAULT_MANAGED_TUNNEL_LIMIT, upgrade: "link" };
  }
}

/**
 * The machines whose tunnel can be turned off to make room for another. A tunnel that is on but
 * released while its machine is offline holds no slot, and an older host would become unreachable.
 */
export function tunnelsToFree(
  machines: ReadonlyArray<RelayClientEnvironmentRecord>,
  forMachine: string,
): ReadonlyArray<RelayClientEnvironmentRecord> {
  return machines.filter(
    (machine) =>
      machine.tunnelActive && machine.directAccess && machine.environmentId !== forMachine,
  );
}
