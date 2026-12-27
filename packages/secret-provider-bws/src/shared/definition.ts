import { BwsKeyName } from "@t3tools/contracts/bws";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Schema from "effect/Schema";

const PREFIX = "bws://";
const isKeyName = Schema.is(BwsKeyName);
const isReference = (reference: string) =>
  reference.startsWith(PREFIX) && isKeyName(reference.slice(PREFIX.length));

export function normalizeBwsSecretReference(input: string): string | undefined {
  const text = input.trim();
  if (isKeyName(text)) return PREFIX + text;
  return isReference(text) ? text : undefined;
}

const configShape = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  binaryPath: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[^\u0000-\u001f]+$/), Schema.isMaxLength(4096)),
  ),
});
const isConfigShape = Schema.is(configShape);
export const BwsSecretProviderConfig = Schema.declare(
  (value): value is typeof configShape.Type =>
    isConfigShape(value) &&
    Object.keys(value).every((key) => Object.hasOwn(configShape.fields, key)),
);
export type BwsSecretProviderConfig = typeof BwsSecretProviderConfig.Type;

export const definition = defineSecretProvider({
  kind: SecretProviderKind.make("bws"),
  label: "Bitwarden Secrets Manager (BWS)",
  configSchema: BwsSecretProviderConfig,
  isReference,
  normalizeReference: normalizeBwsSecretReference,
  referencePlaceholder: "bws://KEY_NAME",
  invalidReferenceMessage: "Use a Bitwarden key name like bws://KEY_NAME.",
});
