import * as Schema from "effect/Schema";

export const PrTrackingLabelOverride = Schema.Struct({
  action: Schema.optionalKey(Schema.Literals(["wake", "status", "ignore"])),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});

export const PrTrackingLabelRule = Schema.Struct({
  action: Schema.Literals(["wake", "status", "ignore"]),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});

export const PrTrackingRules = Schema.Struct({
  followUpDays: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 })),
  ),
  labels: Schema.optionalKey(Schema.Record(Schema.String, PrTrackingLabelRule)),
});

export const PersonalPrTrackingRules = Schema.Struct({
  ...PrTrackingRules.fields,
  labels: Schema.optionalKey(Schema.Record(Schema.String, PrTrackingLabelOverride)),
  autoTrack: Schema.optionalKey(Schema.Boolean),
});
