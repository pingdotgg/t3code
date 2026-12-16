import * as Schema from "effect/Schema";

import { EnvironmentId, ForwardCompatibleOptional, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ExecutionEnvironmentPlatform } from "./environment.ts";
import { PeerLinkStatus } from "./peerLink.ts";
import { ServerBuild } from "./serverBuild.ts";

/** How this server reaches a linked machine at one address. */
export const MachineRouteKind = Schema.Literals(["tailnet", "lan", "loopback", "public"]);
export type MachineRouteKind = typeof MachineRouteKind.Type;

export const MachineRoute = Schema.Struct({
  url: TrimmedNonEmptyString,
  kind: MachineRouteKind,
});
export type MachineRoute = typeof MachineRoute.Type;

/**
 * One machine this server links to, as "Your machines" shows it: the link's own record joined
 * with what the machine says of itself when it answers. The details are null while it doesn't.
 */
export const YourMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  health: PeerLinkStatus,
  /** The link's addresses, tailnet first. */
  routes: Schema.Array(MachineRoute),
  /** The address that answered this time; null when none did. */
  route: Schema.NullOr(MachineRoute),
  platform: Schema.NullOr(ExecutionEnvironmentPlatform),
  serverVersion: Schema.NullOr(Schema.String),
  /** The build it says it runs; absent when it didn't answer or doesn't say, as older servers don't. */
  build: ForwardCompatibleOptional(ServerBuild),
  /** Null when the machine hasn't said, as older servers and new ones under two days don't. */
  alwaysOn: Schema.NullOr(Schema.Boolean),
  /** Capabilities this server has that the machine lacks, by name; null when it didn't answer. */
  missingCapabilities: Schema.NullOr(Schema.Array(Schema.String)),
  /** When the machine last answered: now when it did, else the last call that reached it. */
  lastSeenAt: Schema.NullOr(Schema.DateTimeUtc),
  lastError: Schema.NullOr(Schema.String),
});
export type YourMachine = typeof YourMachine.Type;

export const YourMachinesListResult = Schema.Struct({
  /** Whether linked environments (Settings → Labs) is on here. While it's off, nothing lists. */
  enabled: Schema.Boolean,
  machines: Schema.Array(YourMachine),
});
export type YourMachinesListResult = typeof YourMachinesListResult.Type;
