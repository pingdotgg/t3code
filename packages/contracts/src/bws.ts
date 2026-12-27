import * as Schema from "effect/Schema";

import { SecretProviderId } from "./secretReference.ts";

export const BwsKeyName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/),
);

export const BwsKeysQuery = Schema.Struct({
  q: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  provider: Schema.optionalKey(SecretProviderId),
});

export const BwsVerifyInput = Schema.Struct({
  key: BwsKeyName,
  provider: Schema.optionalKey(SecretProviderId),
});

export const BwsKeysResult = Schema.Struct({
  configured: Schema.Boolean,
  keys: Schema.Array(
    Schema.Struct({
      key: BwsKeyName,
      note: Schema.String,
      reference: Schema.String,
      projectId: Schema.optionalKey(Schema.String),
    }),
  ),
  error: Schema.optionalKey(Schema.String),
});

export const BwsVerifyResult = Schema.Struct({
  exists: Schema.Boolean,
  key: BwsKeyName,
  reference: Schema.String,
  note: Schema.optionalKey(Schema.String),
  guidance: Schema.optionalKey(Schema.String),
});
