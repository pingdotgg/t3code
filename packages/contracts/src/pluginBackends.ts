import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { EasDeviceHostConfig, SimlockDeviceHostConfig } from "./device.ts";
import { SecretProviderId, SecretReference } from "./secretReference.ts";

const BackendId = Schema.String.check(
  Schema.isMaxLength(48),
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
);
const BackendName = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const DeviceProtocol = Schema.Literals(["eas", "simlock"]);
const SecretProtocol = Schema.Literal("one_password");

const PluginDeviceHost = Schema.Struct({
  id: BackendId,
  name: BackendName,
  protocol: DeviceProtocol,
});
const PluginSecretProvider = Schema.Struct({
  id: BackendId,
  name: BackendName,
  protocol: SecretProtocol,
});
const uniqueIds = Schema.makeFilter(
  (entries: ReadonlyArray<{ readonly id: string }>) =>
    new Set(entries.map(({ id }) => id)).size === entries.length,
);

export const pluginBackendFields = {
  deviceHosts: Schema.optionalKey(
    Schema.Array(PluginDeviceHost).check(Schema.isMaxLength(8), uniqueIds),
  ),
  secretProviders: Schema.optionalKey(
    Schema.Array(PluginSecretProvider).check(Schema.isMaxLength(8), uniqueIds),
  ),
};

const Binding = {
  pluginId: Schema.String.check(Schema.isMaxLength(96), Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/)),
  contributionId: BackendId,
};

// These keys are accepted in the server's settings file only.
export const pluginBackendSettingsFields = {
  pluginDeviceHosts: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          ...Binding,
          host: EasDeviceHostConfig.mapFields(
            (fields) => ({ ...fields, accessToken: SecretReference }),
            { unsafePreserveChecks: true },
          ),
        }),
        Schema.Struct({
          ...Binding,
          host: Schema.Struct({
            ...SimlockDeviceHostConfig.fields,
            gatewayUrl: SimlockDeviceHostConfig.fields.gatewayUrl.check(
              Schema.makeFilter((value) => {
                if (!URL.canParse(value)) return false;
                const url = new URL(value);
                return url.pathname === "/" && !/[?#@]/.test(value);
              }),
            ),
            agentToken: SecretReference,
          }),
        }),
      ]),
    ).check(Schema.isMaxLength(64)),
  ),
  pluginSecretProviders: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...Binding,
        id: SecretProviderId,
        kind: SecretProtocol,
        label: BackendName,
        config: Schema.Struct({
          account: Schema.String.check(
            Schema.isMaxLength(253),
            Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
          ),
        }),
      }),
    ).check(Schema.isMaxLength(64), uniqueIds),
  ),
};
