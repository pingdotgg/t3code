import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Query from "effect/ui/Query";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { M } from "gt-i18n";

import * as T3Connect from "../../../services/T3Connect.ts";
import type { EnvironmentEntry } from "../../../services/Environments.ts";
import { CloudLinkTag } from "../../cloud/t3ConnectCommands.ts";
import { LinkMachine } from "../../cloud/cloudConnectionCommands.ts";
import type { SessionGrantsResult } from "./connectionsData.ts";
import {
  buildFleetGraph,
  type FleetConnectMachineInput,
  type FleetEnvironmentInput,
  type FleetGraph,
  type FleetOutgoingLinks,
} from "@t3tools/client-runtime/environments-map";

/** The machines this app and the T3 Connect account know, with the addresses a link can use. */
export class GetFleetMachines extends Query.Service<GetFleetMachines>()(
  "settings/connections/GetFleetMachines",
  { success: Schema.Array(LinkMachine), staleTime: "30 seconds", tags: [CloudLinkTag] },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () =>
        connect.linkableMachines.pipe(
          Effect.map((machines) =>
            machines.map(({ environmentId, label, machine, connected, connectOnly, urls }) => ({
              environmentId,
              label,
              machine,
              connected,
              connectOnly,
              urls: [...urls],
            })),
          ),
        );
    }),
  );
}

/** What the map knows of one environment besides its catalog entry. */
export interface FleetFacts {
  readonly config: ServerConfig | null;
  readonly grants: SessionGrantsResult | null;
  /** The links it holds, as its host reports them; undefined when not asked. */
  readonly links:
    | { readonly _tag: "loading" }
    | { readonly _tag: "loaded"; readonly links: ReadonlyArray<PeerLinkSummary> }
    | { readonly _tag: "error"; readonly message: string }
    | undefined;
}

/** client-runtime's presented phase, else the supervisor's for an entry that has none. */
export const phaseOf = (entry: EnvironmentEntry) =>
  entry.connectionPhase ?? (entry.phase === "connected" ? "connected" : "available");

/** The environments that hold links this app can ask about: connected, with links switched on. */
export const linkHosts = (
  environments: ReadonlyArray<EnvironmentEntry>,
  configOf: (environmentId: EnvironmentId) => ServerConfig | null,
) =>
  environments.filter(
    (entry) =>
      phaseOf(entry) === "connected" && offersLinkedEnvironments(configOf(entry.environmentId)),
  );

/** apps/web's useFleetGraph inputs, from what web-effect reads. */
export function fleetGraphOf(input: {
  readonly clientLabel: string;
  readonly environments: ReadonlyArray<EnvironmentEntry>;
  readonly machines: ReadonlyArray<LinkMachine>;
  /** The machine kind each environment's own config names, when known. */
  readonly machineOf: (environmentId: EnvironmentId) => EnvironmentMachineKind | null;
  readonly factsOf: (environmentId: EnvironmentId) => FleetFacts;
  readonly connectMachines: ReadonlyArray<FleetConnectMachineInput>;
  readonly now: number;
  readonly m: M;
}): FleetGraph {
  const machineById = new Map(input.machines.map((machine) => [machine.environmentId, machine]));
  const environments = input.environments.map((entry): FleetEnvironmentInput => {
    const facts = input.factsOf(entry.environmentId);
    const connected = phaseOf(entry) === "connected";
    const offersLinks = offersLinkedEnvironments(facts.config);
    const routes = entry.routes ?? [];
    const outgoing: FleetOutgoingLinks =
      facts.links === undefined
        ? { state: connected && !offersLinks ? "off" : "unknown" }
        : facts.links._tag === "loaded"
          ? { state: "loaded", links: facts.links.links }
          : facts.links._tag === "error"
            ? { state: "error", message: facts.links.message }
            : { state: "loading" };
    return {
      environmentId: entry.environmentId,
      label: entry.label,
      machine:
        input.machineOf(entry.environmentId) ??
        machineById.get(entry.environmentId)?.machine ??
        null,
      phase: phaseOf(entry),
      enabled: entry.enabled !== false,
      routes: routes.map((route) => ({
        id: route.routeId,
        kind: route.kind ?? "public",
        ...(route.tailnetHttps === true ? { label: input.m(route.label) } : {}),
      })),
      activeRouteId: connected ? (routes.find((route) => route.inUse)?.routeId ?? null) : null,
      refusedRouteIds: routes.filter((route) => route.refused).map((route) => route.routeId),
      offersLinks,
      canWriteAccess:
        facts.grants !== null &&
        facts.grants.authenticated &&
        facts.grants.scopes.includes("access:write"),
      hasLinkAddress: (machineById.get(entry.environmentId)?.urls.length ?? 0) > 0,
      outgoing,
    };
  });
  return buildFleetGraph({
    clientLabel: input.clientLabel,
    environments,
    connectMachines: input.connectMachines,
    now: DateTime.makeUnsafe(input.now),
  });
}
