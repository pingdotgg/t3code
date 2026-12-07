import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderUsageLimits } from "./providerUsageLimits.ts";
import { ServerProviderAuthStatus, ServerProviderState } from "./server.ts";

/** One provider instance's account and limits, as `t3 providers` prints them for other programs. */
export const ProviderReadout = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  enabled: Schema.Boolean,
  status: ServerProviderState,
  auth: Schema.Struct({
    status: ServerProviderAuthStatus,
    email: Schema.NullOr(TrimmedNonEmptyString),
    /** Why `email` is null, in the provider's terms; absent when the email is simply not read yet. */
    emailUnavailable: Schema.optional(TrimmedNonEmptyString),
  }),
  /** Null until the provider has reported limits or said it has none. */
  usageLimits: Schema.NullOr(ServerProviderUsageLimits),
});
export type ProviderReadout = typeof ProviderReadout.Type;

export const ProvidersReadout = Schema.Struct({
  /** Changes exactly when `providers` changes; pass it back as `after` to wait for the next change. */
  revision: TrimmedNonEmptyString,
  providers: Schema.Array(ProviderReadout),
});
export type ProvidersReadout = typeof ProvidersReadout.Type;

export const ProvidersReadoutQuery = Schema.Struct({
  /** A revision already seen: the request returns once the readout differs, or after a wait. */
  after: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProvidersReadoutQuery = typeof ProvidersReadoutQuery.Type;
