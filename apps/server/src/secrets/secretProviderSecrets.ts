// The credentials a secret provider's own config holds, such as Bitwarden's access token: a field
// its kind's config schema declares a secret setting is kept in the secret store like any other.
import { secretSettingsFields, type ServerSettings } from "@t3tools/contracts";
import * as Bitwarden from "@t3tools/secret-provider-bitwarden/shared/definition";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure settings mapping.
import * as NodeCrypto from "node:crypto";

type SecretProviders = ServerSettings["secretProviders"];
type SecretSlotName = (field: string, serverHost: string | null) => string;
type SecretFieldsMapper = (
  fields: Readonly<Record<string, unknown>>,
  secretFields: ReadonlyArray<string>,
  name: SecretSlotName,
) => Record<string, unknown>;
type Rebind = <T extends object>(
  entry: T,
  previous: object | null | undefined,
  secret: string,
  url: string,
) => T;

const secretFieldsByKind = new Map(
  builtInSecretProviderDefinitions.definitions.flatMap((definition) => {
    const schema = definition.configSchema as Schema.Top & {
      readonly fields?: Readonly<Record<string, Schema.Top>>;
    };
    const fields =
      schema.fields === undefined ? [] : secretSettingsFields({ fields: schema.fields });
    return fields.length === 0 ? [] : [[definition.kind as string, fields] as const];
  }),
);

interface SecretDestination {
  readonly secret: string;
  readonly url: string;
}

/** Per kind, the config field holding a secret and the one naming where it is sent. */
const secretDestinations = new Map<string, SecretDestination>([
  [Bitwarden.definition.kind, { secret: "accessToken", url: "serverUrl" }],
]);

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

/** A URL in the form two spellings of one address share, as `withoutRedirectedSecrets` compares. */
function normalizedUrl(url: string): string {
  if (!URL.canParse(url)) return url;
  const parsed = new URL(url);
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href;
}

// The slot names the server too, so settings still naming the old one never read a token saved
// for a new one, even if a save stops between the store and the file. Hashed: a URL can outgrow
// a file name. An unset address is a destination of its own: the driver sends it to the cloud's
// own API and identity hosts, not to an address's /api and /identity, so "" stands for it.
function destinationKey(config: Readonly<Record<string, unknown>>, to: SecretDestination) {
  const url = config[to.url];
  return NodeCrypto.createHash("sha256")
    .update(typeof url === "string" ? normalizedUrl(url) : "")
    .digest("base64url");
}

/** `providers` with the secret fields of each config mapped; configs without any as they are. */
export function mapSecretProviderSecrets(
  providers: SecretProviders,
  mapFields: SecretFieldsMapper,
): SecretProviders {
  return Object.fromEntries(
    Object.entries(providers).map(([id, entry]) => {
      const fields = secretFieldsByKind.get(entry.kind);
      if (fields === undefined || !Predicate.isObject(entry.config)) return [id, entry];
      const current = entry.config as Readonly<Record<string, unknown>>;
      const to = secretDestinations.get(entry.kind);
      const config = mapFields(current, fields, (field, serverHost) => {
        const slot = `secret-provider-${encode(id)}-${encode(entry.kind)}-${encode(field)}`;
        if (serverHost !== null) return `${slot}-${encode(serverHost)}`;
        return to?.secret === field ? `${slot}-to-${destinationKey(current, to)}` : slot;
      });
      return [id, { ...entry, config }];
    }),
  ) as SecretProviders;
}

/** `next`'s providers with a kept secret cleared where the address it is sent to changed. */
export function withoutRedirectedSecretProviderSecrets(
  current: SecretProviders,
  next: SecretProviders,
  rebind: Rebind,
): SecretProviders {
  return Object.fromEntries(
    Object.entries(next).map(([id, entry]) => {
      const to = secretDestinations.get(entry.kind);
      const previous = Object.hasOwn(current, id)
        ? current[id as keyof SecretProviders]
        : undefined;
      // An unset address and one spelled out are different destinations, as destinationKey has them.
      return [
        id,
        to !== undefined &&
        previous?.kind === entry.kind &&
        Predicate.isObject(entry.config) &&
        Predicate.isObject(previous.config)
          ? { ...entry, config: rebind(entry.config, previous.config, to.secret, to.url) }
          : entry,
      ];
    }),
  ) as SecretProviders;
}
