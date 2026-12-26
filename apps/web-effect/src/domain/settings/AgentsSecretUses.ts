import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { CLOUD_SPEECH_LABELS, CloudSpeechProvider } from "@t3tools/contracts/speech";
import { EasDeviceHostConfig, SimlockDeviceHostConfig } from "@t3tools/contracts/device";
import {
  isSecretReference,
  secretReferencesInSettings,
} from "@t3tools/contracts/settingsSecretValue";
import {
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { type SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export interface AgentsSecretUse {
  readonly id: string;
  readonly label: string;
}

type SettingsSchema = Schema.Top & { readonly fields?: Readonly<Record<string, Schema.Top>> };

function titleize(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (char) => char.toUpperCase());
}

function fieldLabel(schema: SettingsSchema, field: string): string {
  const fieldSchema = schema.fields?.[field];
  const annotations =
    fieldSchema === undefined
      ? undefined
      : ((Schema.resolveAnnotationsKey(fieldSchema) ?? Schema.resolveAnnotations(fieldSchema)) as
          | Readonly<Record<string, unknown>>
          | undefined);
  const title = annotations?.["title"];
  return typeof title === "string" ? title : titleize(field);
}

/** What reads from secret provider `providerId`, one readable name per field, in settings order. */
export function secretProviderUses(
  settings: ServerSettings,
  providerId: SecretProviderId,
  resolve: M = mSource,
): ReadonlyArray<AgentsSecretUse> {
  const uses = (
    schema: SettingsSchema,
    ownerId: string,
    owner: string,
    value: unknown,
  ): ReadonlyArray<AgentsSecretUse> =>
    secretReferencesInSettings(schema, value).flatMap(({ field, key, reference }) =>
      reference.provider === providerId
        ? [
            {
              id: `${ownerId}:${field}:${key ?? ""}`,
              label: `${owner} · ${key ?? fieldLabel(schema, field)}`,
            },
          ]
        : [],
    );

  return [
    ...Object.entries(settings.providerInstances).flatMap(([instanceId, instance]) => {
      const client = getProviderClient(instance.driver);
      const owner = instance.displayName ?? client?.label ?? instanceId;
      return [
        ...(client
          ? uses(client.settingsSchema, `provider:${instanceId}`, owner, instance.config)
          : []),
        ...(instance.environment ?? []).flatMap((variable) =>
          isSecretReference(variable.value) && variable.value.provider === providerId
            ? [
                {
                  id: `provider:${instanceId}:env:${variable.name}`,
                  label: `${owner} · ${variable.name}`,
                },
              ]
            : [],
        ),
      ];
    }),
    ...sourceControlClients.definitions.flatMap((definition) =>
      definition.settings
        ? uses(
            definition.settings,
            `source-control:${definition.kind}`,
            definition.label,
            settings.sourceControlHosts[definition.kind],
          )
        : [],
    ),
    ...Object.entries(settings.usageLimitSources).flatMap(([id, source]) =>
      uses(UsageLimitSourceConfig, `usage-limit:${id}`, source.label ?? source.url, source),
    ),
    ...Object.entries(settings.textGenerators).flatMap(([id, generator]) =>
      uses(
        TextGeneratorConfig,
        `text-generator:${id}`,
        generator.label ?? generator.baseUrl,
        generator,
      ),
    ),
    ...settings.easDeviceHosts.flatMap((host) =>
      uses(EasDeviceHostConfig, `eas:${host.id}`, host.label, host),
    ),
    ...settings.simlockDeviceHosts.flatMap((host) =>
      uses(SimlockDeviceHostConfig, `simlock:${host.id}`, host.label, host),
    ),
    ...CloudSpeechProvider.literals.flatMap((provider) => {
      const credential = settings.cloudSpeechCredentials[provider];
      return isSecretReference(credential) && credential.provider === providerId
        ? [
            {
              id: `voice:${provider}`,
              label: resolve(msg`Voice · ${{ provider: CLOUD_SPEECH_LABELS[provider] }}`),
            },
          ]
        : [];
    }),
  ];
}
