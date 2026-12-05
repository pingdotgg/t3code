import * as Schema from "effect/Schema";
import { ForwardCompatibleArray, IsoDateTime } from "../../baseSchemas.ts";

const HubWindow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  usedPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  resetsAt: Schema.optional(IsoDateTime),
});

export const UsageHubAccountState = Schema.Struct({
  id: Schema.String,
  driver: Schema.Literals(["claudeAgent", "codex"]),
  email: Schema.optional(Schema.String),
  workspaceId: Schema.optional(Schema.String),
  plan: Schema.optional(Schema.String),
  disabled: Schema.Boolean,
  priority: Schema.Number,
  success: Schema.optional(Schema.Number),
  failed: Schema.optional(Schema.Number),
  status: Schema.optional(Schema.String),
  statusMessage: Schema.optional(Schema.String),
  unavailable: Schema.Boolean,
  errorText: Schema.optional(Schema.String),
  cooldownUntil: Schema.optional(IsoDateTime),
  observedAt: Schema.optional(IsoDateTime),
  creditBalance: Schema.optional(Schema.String),
  windows: ForwardCompatibleArray(HubWindow),
});
export type UsageHubAccountState = typeof UsageHubAccountState.Type;

export const MTALK_USAGE_WS_METHODS = {
  mtalkUsageDetect: "mtalk.usage.detect",
  mtalkUsageAddDetected: "mtalk.usage.addDetected",
} as const;
export const UsageHubPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
export const UsageHubDetectInput = Schema.Struct({ port: Schema.optionalKey(UsageHubPort) });
export const UsageHubAddInput = Schema.Struct({ port: UsageHubPort });
export const UsageHubDetection = Schema.Struct({
  hubs: Schema.Array(
    Schema.Struct({
      port: UsageHubPort,
      url: Schema.String,
      label: Schema.String,
      added: Schema.Boolean,
    }),
  ),
  ownAgyAvailable: Schema.Boolean,
  scannedPorts: Schema.optional(Schema.Array(UsageHubPort)),
  ownershipUnverifiedPorts: Schema.optional(Schema.Array(UsageHubPort)),
});
export type UsageHubDetection = typeof UsageHubDetection.Type;
export class UsageHubDetectionError extends Schema.TaggedError<UsageHubDetectionError>()(
  "UsageHubDetectionError",
  {
    message: Schema.String,
    reason: Schema.optional(Schema.Literal("ownership-unverified")),
    port: Schema.optional(UsageHubPort),
  },
) {}
