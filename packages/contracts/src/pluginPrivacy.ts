import * as Schema from "effect/Schema";

export const pluginPrivacyFields = {
  encryptedTransport: Schema.optionalKey(Schema.Literal("pinned-ssh")),
  telemetry: Schema.optionalKey(Schema.Literal("disable-product-telemetry")),
};
