import { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderSettingsSchema } from "@t3tools/provider-core/client";
import * as Schema from "effect/Schema";

const Label = Schema.NonEmptyString.check(Schema.isTrimmed());
export const decodePreparationOptions = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      localId: Schema.NonEmptyString,
      label: Label,
      description: Schema.optionalKey(Schema.String),
      emptyDescription: Schema.optionalKey(Schema.String),
      environmentFields: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.NonEmptyString,
            label: Label,
            description: Schema.optionalKey(Schema.String),
            placeholder: Schema.optionalKey(Schema.String),
            sensitive: Schema.Literal(false),
          }),
        ),
      ),
    }),
  ),
);

const IconFill = Schema.Struct({ light: Schema.String, dark: Schema.String });
export const isProviderClientDefinition = Schema.is(
  Schema.Struct({
    driverKind: ProviderDriverKind,
    label: Schema.NonEmptyString,
    settingsSchema: Schema.declare<ProviderSettingsSchema>(
      (value): value is ProviderSettingsSchema =>
        Schema.isSchema(value) &&
        "fields" in value &&
        typeof value.fields === "object" &&
        value.fields !== null &&
        !Array.isArray(value.fields) &&
        Object.values(value.fields).every(Schema.isSchema),
    ),
    modelFamilies: Schema.optional(Schema.Array(Schema.String)),
    acpRegistryAgentIds: Schema.optional(Schema.Array(Schema.String)),
    hasDefaultInstance: Schema.optional(Schema.Boolean),
    featured: Schema.optional(Schema.Boolean),
    badgeLabel: Schema.optional(Schema.String),
    environmentFields: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          label: Schema.String,
          description: Schema.optional(Schema.String),
          placeholder: Schema.optional(Schema.String),
          sensitive: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    icon: Schema.optional(
      Schema.Struct({
        viewBox: Schema.String,
        fill: IconFill,
        paths: Schema.Array(
          Schema.Struct({
            d: Schema.String,
            fillRule: Schema.optional(Schema.Literals(["evenodd", "nonzero"])),
            fill: Schema.optional(IconFill),
            gradient: Schema.optional(
              Schema.Struct({
                x1: Schema.Number,
                y1: Schema.Number,
                x2: Schema.Number,
                y2: Schema.Number,
                stops: Schema.Array(Schema.Struct({ offset: Schema.Number, color: Schema.String })),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
);
