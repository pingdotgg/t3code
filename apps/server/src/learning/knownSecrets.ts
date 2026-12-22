import {
  isSecretReference,
  type ServerSettings,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { mapSettingsSecretValues } from "../settingsSecrets.ts";

const SECRET_VARIABLE =
  /PASSWORD|PASSWD|(?:^|_)PASS$|SECRET|TOKEN|CREDENTIAL|API_?KEY|ACCESS_KEY|PRIVATE_KEY/iu;
/** Shorter values, such as `true`, would mask ordinary words. */
const MIN_VARIABLE_CHARS = 8;

/** Reviewing without these values could send one of them to the model. */
class SecretsUnavailableError extends Schema.TaggedError<SecretsUnavailableError>()(
  "SecretsUnavailableError",
  {},
) {
  override get message(): string {
    return "A secret provider in Settings did not answer, so its secrets could not be masked and nothing was sent. If it is locked, unlock it and run Dreaming again.";
  }
}

/** Every secret value this server holds: in its settings, in stores they name, and in its environment. */
export const readKnownSecrets = Effect.fn("KnownSecrets.read")(function* (
  settings: ServerSettings,
) {
  const resolver = yield* SecretResolver.SecretResolver;
  const environment = yield* HostProcess.Environment;
  const values: Array<SettingsSecretValue> = [];
  mapSettingsSecretValues(settings, (value) => {
    values.push(value);
    return value;
  });
  for (const instance of Object.values(settings.providerInstances)) {
    for (const { value, sensitive } of instance.environment ?? []) {
      if (sensitive || isSecretReference(value)) values.push(value);
    }
  }
  const mcpServers = [
    settings.mcpServers,
    ...Object.values(settings.projectSettingsOverrides).map((project) => project.mcpServers ?? {}),
  ].flatMap((servers) => Object.values(servers));
  for (const { transport } of mcpServers) {
    if (transport === undefined) continue;
    const variables =
      transport.type === "stdio"
        ? transport.env
        : [
            ...transport.headers,
            ...(transport.oauth?.clientSecret ? [transport.oauth.clientSecret] : []),
          ];
    values.push(...variables.filter(({ sensitive }) => sensitive).map(({ value }) => value));
  }
  const references = values.filter(isSecretReference);
  const resolved =
    references.length === 0
      ? []
      : yield* resolver.read(references).pipe(
          // A locked store can wait for the user, who may be asleep.
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.fail(new SecretsUnavailableError()),
          }),
        );
  return [
    ...values.filter((value) => typeof value === "string"),
    ...resolved.filter((value) => value !== undefined),
    ...Object.entries(environment).flatMap(([name, value]) =>
      SECRET_VARIABLE.test(name) && (value?.length ?? 0) >= MIN_VARIABLE_CHARS ? [value ?? ""] : [],
    ),
  ];
});
