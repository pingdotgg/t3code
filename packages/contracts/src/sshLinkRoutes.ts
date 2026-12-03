import * as Schema from "effect/Schema";

import { DesktopSshEnvironmentTargetSchema } from "./ipc.ts";

export const SshLinkRouteReason = Schema.Literals([
  "auth",
  "forward-failed",
  "exited",
  "no-local-server",
  "disabled",
  "exposed",
  "unverified",
]);
export type SshLinkRouteReason = typeof SshLinkRouteReason.Type;

const sharedFields = {
  key: Schema.String,
  target: DesktopSshEnvironmentTargetSchema,
  localPort: Schema.Int,
  remotePort: Schema.Int,
  previousLocalPorts: Schema.Array(Schema.Int),
  previousRemotePorts: Schema.Array(Schema.Int),
};

// Decoding drops unknown keys by default, so `reason` is declared as `never` on the
// members that must not carry one; otherwise a stray reason would be silently stripped.
export const SshLinkRoute = Schema.Union([
  Schema.Struct({
    ...sharedFields,
    status: Schema.Literal("starting"),
    reason: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...sharedFields,
    status: Schema.Literal("ready"),
    reason: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...sharedFields,
    status: Schema.Literal("unavailable"),
    reason: SshLinkRouteReason,
  }),
]);
export type SshLinkRoute = typeof SshLinkRoute.Type;
export type SshLinkRouteStatus = SshLinkRoute["status"];

export const SshLinkRoutesState = Schema.Struct({
  enabled: Schema.Boolean,
  routes: Schema.Array(SshLinkRoute),
});
export type SshLinkRoutesState = typeof SshLinkRoutesState.Type;

export interface SshLinkRoutesBridge {
  getState: () => Promise<SshLinkRoutesState>;
  setEnabled: (enabled: boolean) => Promise<SshLinkRoutesState>;
  /** Pushes arrive unvalidated; the sandboxed preload cannot load the schema. */
  onState: (listener: (state: unknown) => void) => () => void;
}
