import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BrokerSandboxList } from "./brokerSandbox.ts";

export const SandboxBrokerSummary = Schema.Struct({
  configured: BrokerSandboxList.fields.configured,
  conversationConfigured: BrokerSandboxList.fields.conversationConfigured,
  configurationStatus: BrokerSandboxList.fields.configurationStatus,
  configuration: BrokerSandboxList.fields.configuration,
  recordedResourceCount: NonNegativeInt,
});
export type SandboxBrokerSummary = typeof SandboxBrokerSummary.Type;

export const SandboxInventorySummary = Schema.Struct({
  configured: Schema.Boolean,
  configurationStatus: Schema.Literals(["not-configured", "ready", "error", "unsupported"]),
  configuredPoolCount: NonNegativeInt,
  configuredSlotCount: NonNegativeInt,
  executionModes: Schema.Array(Schema.Literals(["host", "darwin_vm"])).check(Schema.isMaxLength(2)),
  profiles: Schema.Array(
    TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/)),
  ).check(Schema.isMaxLength(64)),
  recordedReservationCount: NonNegativeInt,
  recordedHostReservationCount: NonNegativeInt,
  recordedVmReservationCount: NonNegativeInt,
  expiredReservationCount: NonNegativeInt,
});
export type SandboxInventorySummary = typeof SandboxInventorySummary.Type;

export const SandboxProfileStatus = Schema.Struct({
  profile: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/)),
  provider: Schema.Literals(["e2b", "darwin_vm"]),
  connection: Schema.Literals(["connected", "configuration-error", "unreachable", "unsupported"]),
  workerHeartbeat: Schema.Literals(["seen", "missing", "unknown"]),
  checkedAt: IsoDateTime,
});
export type SandboxProfileStatus = typeof SandboxProfileStatus.Type;

export const SandboxServiceStatus = Schema.Struct({
  broker: Schema.NullOr(SandboxBrokerSummary),
  inventory: Schema.NullOr(SandboxInventorySummary),
  profiles: Schema.Array(SandboxProfileStatus).check(Schema.isMaxLength(8)),
  issues: Schema.Array(
    Schema.Literals(["broker-inventory", "workspace-inventory", "profile-limit"]),
  ).check(Schema.isMaxLength(3)),
});
export type SandboxServiceStatus = typeof SandboxServiceStatus.Type;
