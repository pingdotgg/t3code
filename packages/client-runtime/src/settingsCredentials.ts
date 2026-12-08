import {
  CloudSpeechCredentials,
  EasDeviceHostConfig,
  isSecretReference,
  secretSettingsFields,
  SimlockDeviceHostConfig,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";

import { providerClients } from "./providerClients.ts";

const SECRET_REDACTED = "••••••";

const providerSecretFields = new Map(
  providerClients.definitions.map(
    (definition) =>
      [definition.driverKind, secretSettingsFields(definition.settingsSchema)] as const,
  ),
);
const sourceControlSecretFields = new Map(
  builtInSourceControlDefinitions.definitions.map(
    (definition) =>
      [
        definition.kind as string,
        definition.settings ? secretSettingsFields(definition.settings) : [],
      ] as const,
  ),
);
const usageLimitSecretFields = secretSettingsFields(UsageLimitSourceConfig);
const textGeneratorSecretFields = secretSettingsFields(TextGeneratorConfig);
const voiceSecretFields = secretSettingsFields(CloudSpeechCredentials);
const easDeviceHostSecretFields = secretSettingsFields(EasDeviceHostConfig);
const simlockDeviceHostSecretFields = secretSettingsFields(SimlockDeviceHostConfig);

const isPlaintext = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value !== SECRET_REDACTED;

// A field holds one value, a reference, or values keyed by server host.
const holdsPlaintext = (fields: unknown, secretFields: ReadonlyArray<string>) => {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) return false;
  const record = fields as Readonly<Record<string, unknown>>;
  return secretFields.some((field) => {
    const value = record[field];
    if (isSecretReference(value)) return false;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return Object.values(value).some(isPlaintext);
    }
    return isPlaintext(value);
  });
};

/**
 * Whether `settings` hold a plaintext credential: any secret field every provider and source
 * control host declares, or a sensitive provider environment variable. The server's
 * `mapSettingsSecrets` walks the same registries.
 */
export function settingsHoldCredential(settings: ServerSettings): boolean {
  return (
    holdsPlaintext(settings.cloudSpeechCredentials, voiceSecretFields) ||
    Object.values(settings.usageLimitSources).some((source) =>
      holdsPlaintext(source, usageLimitSecretFields),
    ) ||
    Object.values(settings.textGenerators).some((generator) =>
      holdsPlaintext(generator, textGeneratorSecretFields),
    ) ||
    settings.easDeviceHosts.some((host) => holdsPlaintext(host, easDeviceHostSecretFields)) ||
    settings.simlockDeviceHosts.some((host) =>
      holdsPlaintext(host, simlockDeviceHostSecretFields),
    ) ||
    Object.entries(settings.sourceControlHosts).some(([kind, fields]) =>
      holdsPlaintext(fields, sourceControlSecretFields.get(kind) ?? []),
    ) ||
    Object.values(settings.providerInstances).some(
      (instance) =>
        holdsPlaintext(instance.config, providerSecretFields.get(instance.driver) ?? []) ||
        (instance.environment ?? []).some(
          (variable) =>
            variable.sensitive &&
            variable.valueRedacted !== true &&
            typeof variable.value === "string" &&
            variable.value.length > 0,
        ),
    )
  );
}
