import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthKinChatScope, EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, PositiveInt } from "./baseSchemas.ts";
import { KinChatError } from "./kinChat.ts";

export const KinAppRequirementInput = Schema.Struct({});
export type KinAppRequirementInput = typeof KinAppRequirementInput.Type;

/** The phone app level this host needs, and where the caller's phone gets a newer build. */
export const KinAppRequirement = Schema.Struct({
  minimumLevel: Schema.NullOr(PositiveInt),
  /** The update link for the caller's own phone OS, when the host has one. */
  link: Schema.NullOr(Schema.String),
  hostVersion: Schema.String,
});
export type KinAppRequirement = typeof KinAppRequirement.Type;

export const KinAppBuildsInput = Schema.Struct({});
export type KinAppBuildsInput = typeof KinAppBuildsInput.Type;

export const KinAppPhone = Schema.Struct({
  person: Schema.NullOr(Schema.String),
  os: Schema.NullOr(Schema.String),
  version: Schema.String,
  /** Null for a build from before levels, which counts as below any minimum. */
  level: Schema.NullOr(PositiveInt),
  lastSeenAt: IsoDateTime,
  below: Schema.Boolean,
});
export type KinAppPhone = typeof KinAppPhone.Type;

/** The phones seen in the last 30 days, so the owner can tell when raising the minimum is safe. */
export const KinAppBuilds = Schema.Struct({
  minimumLevel: Schema.NullOr(PositiveInt),
  links: Schema.Struct({ ios: Schema.Boolean, android: Schema.Boolean }),
  phones: Schema.Array(KinAppPhone),
});
export type KinAppBuilds = typeof KinAppBuilds.Type;

const KIN_APP_WS_METHODS = {
  requirement: "kin.app.requirement",
  builds: "kin.app.builds",
} as const;

const error = Schema.Union([KinChatError, EnvironmentAuthorizationError]);

export const KinAppRpcs = [
  Rpc.make(KIN_APP_WS_METHODS.requirement, {
    payload: KinAppRequirementInput,
    success: KinAppRequirement,
    error,
  }),
  Rpc.make(KIN_APP_WS_METHODS.builds, {
    payload: KinAppBuildsInput,
    success: KinAppBuilds,
    error,
  }),
] as const;

export const KIN_APP_RPC_SCOPES = {
  [KIN_APP_WS_METHODS.requirement]: AuthKinChatScope,
  [KIN_APP_WS_METHODS.builds]: AuthKinChatScope,
} as const;
