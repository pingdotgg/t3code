import * as Query from "effect/ui/Query";
import {
  EasDeviceHostConfig,
  SimlockDeviceHostConfig,
  SshDeviceHostConfig,
} from "@t3tools/contracts/device";
import * as Schema from "effect/Schema";

export const AgentsDeviceHostsTag = Query.Tag("settings-agents/device-hosts");

/** The device hosts saved in server settings, with what this server can run. */
export const AgentsDeviceHosts = Schema.Struct({
  ssh: Schema.Array(SshDeviceHostConfig),
  eas: Schema.Array(EasDeviceHostConfig),
  simlock: Schema.Array(SimlockDeviceHostConfig),
  supportsEas: Schema.Boolean,
  supportsSimlock: Schema.Boolean,
  supportsHostRetry: Schema.Boolean,
  /** A managed policy keeps the Simlock pools as they are, so the environment refuses any save. */
  simlockLocked: Schema.Boolean,
});
export type AgentsDeviceHosts = typeof AgentsDeviceHosts.Type;

export const AgentsDeviceHostsPatch = Schema.Struct({
  deviceHosts: Schema.optionalKey(Schema.Array(SshDeviceHostConfig)),
  easDeviceHosts: Schema.optionalKey(Schema.Array(EasDeviceHostConfig)),
  simlockDeviceHosts: Schema.optionalKey(Schema.Array(SimlockDeviceHostConfig)),
});
export type AgentsDeviceHostsPatch = typeof AgentsDeviceHostsPatch.Type;

export const AgentsEasAccount = Schema.Struct({
  signedInAs: Schema.String,
  credentialSource: Schema.String,
  apps: Schema.Array(Schema.Struct({ id: Schema.String, fullName: Schema.String })),
});
export type AgentsEasAccount = typeof AgentsEasAccount.Type;

export const AgentsSimlockIdentity = Schema.Struct({
  /** The gateway checked: the one asked about, or the machine's own when none was given. */
  gatewayUrl: Schema.optional(Schema.String),
  signedInAs: Schema.String,
  tokenSource: Schema.String,
});
export type AgentsSimlockIdentity = typeof AgentsSimlockIdentity.Type;
