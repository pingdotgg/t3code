import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const MODEL_TIER_NAME_MAX_LENGTH = 40;
export const MODEL_TIER_DESCRIPTION_MAX_LENGTH = 300;
export const MODEL_TIERS_MAX_COUNT = 12;

/** A named subagent target. `modelSelection: null` keeps the text but is not offered to agents. */
export const ModelTier = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  modelSelection: Schema.NullOr(ModelSelection),
});
export type ModelTier = typeof ModelTier.Type;

export const ModelRouter = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  tiers: Schema.Array(ModelTier).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
export type ModelRouter = typeof ModelRouter.Type;

/** Tier names match ignoring case and surrounding space. */
export const modelTierKey = (name: string): string => name.trim().toLowerCase();

export const findModelTier = (
  tiers: ReadonlyArray<ModelTier>,
  name: string,
): ModelTier | undefined => tiers.find((tier) => modelTierKey(tier.name) === modelTierKey(name));

/**
 * Limits live on writes only, so a later limit never makes a stored router unreadable. Takes the
 * selection codec because MCP tools advertise their own form of it.
 */
export const modelRouterPatchOf = <Selection extends Schema.Top>(modelSelection: Selection) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    tiers: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          name: TrimmedNonEmptyString.check(Schema.isMaxLength(MODEL_TIER_NAME_MAX_LENGTH)),
          description: TrimmedNonEmptyString.check(
            Schema.isMaxLength(MODEL_TIER_DESCRIPTION_MAX_LENGTH),
          ),
          modelSelection: Schema.NullOr(modelSelection),
        }),
      ).check(
        Schema.isMaxLength(MODEL_TIERS_MAX_COUNT),
        Schema.makeFilter((tiers) =>
          new Set(tiers.map((tier) => modelTierKey(tier.name))).size === tiers.length
            ? true
            : "Tier names must be unique, ignoring case.",
        ),
      ),
    ),
  });

export const ModelRouterPatch = modelRouterPatchOf(ModelSelection);
export type ModelRouterPatch = typeof ModelRouterPatch.Type;

/** Whether agents have a tier to pick. */
export const modelRouterOffersTiers = (router: ModelRouter): boolean =>
  router.enabled && router.tiers.some((tier) => tier.modelSelection !== null);
