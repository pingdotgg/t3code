import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { DelegatedTaskRole } from "./delegatedTaskRole.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelection, ProviderOptionSelections } from "./model.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const AutoRouteExclusion = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Schema.NullOr(TrimmedNonEmptyString),
  reason: Schema.Literals(["usage_limited", "funding_unverified", "metered", "not_eligible"]),
  fundingSource: Schema.Literals(["workspace", "model", "snapshot", "none"]),
  fundingIssue: Schema.optionalKey(
    Schema.Literals(["missing_chatgpt_workspace", "claude_setup_token"]),
  ),
});
export type AutoRouteExclusion = typeof AutoRouteExclusion.Type;

export const QuotaProfileBinding = Schema.Struct({
  driver: ProviderDriverKind,
  proof: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  role: Schema.optional(DelegatedTaskRole),
});
export type QuotaProfileBinding = typeof QuotaProfileBinding.Type;

const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
  /** The destination resolves the account and profile for fresh Auto work. */
  quotaAwareAuto: Schema.optionalKey(Schema.Boolean),
  /** The linked parent has accepted this exact Auto profile; the destination must admit it again. */
  quotaBinding: Schema.optionalKey(QuotaProfileBinding).annotateKey({ readOnly: true }),
});

const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  options: Schema.optional(Schema.Unknown),
  autoAccount: Schema.optional(Schema.Boolean),
  quotaAwareAuto: Schema.optional(Schema.Unknown),
  quotaBinding: Schema.optionalKey(Schema.Unknown).annotateKey({ readOnly: true }),
});

/**
 * `legacyAuto` is what a selection saved by the retired Auto (`autoAccount: true`) becomes. It
 * always named the account and model that Auto chose, so it is that pinned selection, except
 * where the field holds the user's pick (`ModelPick`).
 */
const modelSelectionSchema = (legacyAuto: "pinned" | "auto") =>
  ModelSelectionSource.pipe(
    Schema.decodeTo(
      ModelSelectionWire,
      SchemaTransformation.transform({
        decode: (raw) => {
          const instanceIdSource =
            raw.instanceId !== undefined
              ? raw.instanceId
              : typeof raw.provider === "string"
                ? raw.provider
                : undefined;
          const base: Record<string, unknown> = {
            instanceId: instanceIdSource,
            model: raw.model,
          };
          const migratedLegacyAuto =
            legacyAuto === "auto" && raw.autoAccount === true && raw.quotaAwareAuto !== true;
          if (!migratedLegacyAuto && raw.options !== undefined && raw.options !== null)
            base.options = raw.options;
          if (migratedLegacyAuto) base.quotaAwareAuto = true;
          else if (raw.quotaAwareAuto !== undefined) base.quotaAwareAuto = raw.quotaAwareAuto;
          if (raw.quotaAwareAuto === true && raw.quotaBinding !== undefined)
            base.quotaBinding = raw.quotaBinding;
          return base as typeof ModelSelectionWire.Encoded;
        },
        encode: (value) => {
          const base: Record<string, unknown> = {
            instanceId: value.instanceId,
            model: value.model,
          };
          if (value.options !== undefined) base.options = value.options;
          if (value.quotaAwareAuto !== undefined) base.quotaAwareAuto = value.quotaAwareAuto;
          if (value.quotaAwareAuto === true && value.quotaBinding !== undefined)
            base.quotaBinding = value.quotaBinding;
          return base as typeof ModelSelectionSource.Encoded;
        },
      }),
    ),
  );

export const ModelSelection = modelSelectionSchema("pinned");
/** A model the user picked as a default (settings, delegated roles, scheduled tasks), where the retired Auto becomes Auto. */
export const ModelPick = modelSelectionSchema("auto");
export type ModelSelection = typeof ModelSelection.Type;

/**
 * Strict input shape for MCP tools. `ModelSelection` also decodes the legacy `provider` field and
 * option objects for stored data; advertising that would hide the identity every caller must send.
 */
const AdvertisedNonEmptyString = Schema.String.check(Schema.isMinLength(1)).pipe(
  Schema.decodeTo(TrimmedNonEmptyString),
);

export const CanonicalModelSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: AdvertisedNonEmptyString,
  options: Schema.optionalKey(Schema.Array(ProviderOptionSelection)),
  quotaAwareAuto: ModelSelectionWire.fields.quotaAwareAuto,
  quotaBinding: ModelSelectionWire.fields.quotaBinding,
});

const AUTO_CAPABILITY_TIERS = ["fast", "standard", "deep", "frontier"] as const;
export const AutoCapabilityTier = Schema.Literals(AUTO_CAPABILITY_TIERS);
export type AutoCapabilityTier = typeof AutoCapabilityTier.Type;

export const AutoRoutingDegradationReason = Schema.Literal("no-dissimilar-provider-available");
export type AutoRoutingDegradationReason = typeof AutoRoutingDegradationReason.Type;

export const AutoRoutingConstraints = Schema.Struct({
  capabilityTier: Schema.optional(AutoCapabilityTier).annotate({
    description:
      "Requested capability tier for Auto routing: 'fast', 'standard', 'deep', or 'frontier'.",
  }),
  minTier: Schema.optional(AutoCapabilityTier).annotate({
    description:
      "Minimum capability tier floor for Auto routing. Auto will not downgrade below this tier.",
  }),
  excludeVendorFamily: Schema.optional(
    Schema.Union([TrimmedNonEmptyString, Schema.Array(TrimmedNonEmptyString)]).annotate({
      description:
        "Vendor family or families to exclude when a dissimilar eligible Auto provider has quota (e.g. 'anthropic', 'openai', 'google', 'xai').",
    }),
  ),
});
export type AutoRoutingConstraints = typeof AutoRoutingConstraints.Type;

export const hasVendorExclusions = (constraints: AutoRoutingConstraints | null | undefined) =>
  Boolean(constraints?.excludeVendorFamily?.length);
