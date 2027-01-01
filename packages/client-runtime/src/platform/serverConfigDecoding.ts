import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ServerConfig,
  ServerProvider,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { makeJsonRowReader, memoizeRead } from "./jsonRowReader.ts";
import {
  carryServerConfigDigest,
  rememberServerConfigDigest,
  serverConfigDigest,
} from "./serverConfigDigest.ts";

export const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  config: ServerConfig,
  /** `serverConfigDigest` of `config`, so a launch does not compute it. Older rows lack it. */
  digest: Schema.optionalKey(Schema.String),
});

/** `previous` is a config of this environment whose digest `config` can still have. */
export const storedServerConfig = (
  environmentId: EnvironmentId,
  config: ServerConfig,
  previous?: ServerConfig,
): typeof StoredServerConfig.Type => {
  if (previous !== undefined) carryServerConfigDigest(previous, config);
  const digest = serverConfigDigest(config);
  rememberServerConfigDigest(config, digest);
  return { schemaVersion: 1, environmentId, config, digest };
};

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEnvelope = Schema.decodeUnknownEffect(
  StoredServerConfig.mapFields((fields) => ({
    ...fields,
    config: fields.config.mapFields((config) => ({
      ...config,
      providers: Schema.Array(Schema.Unknown),
    })),
  })),
);
// Like `ServerProviders`, drops a provider this app cannot read.
const decodeProvider = Schema.decodeUnknownOption(ServerProvider);

const { setup, supportedRuntimeModes, usageLimits, versionAdvisory } = ServerProvider.fields;
const decodeUsageLimits = Schema.decodeUnknownOption(usageLimits);
const decodeVersionAdvisory = Schema.decodeUnknownOption(versionAdvisory);
/** Undefined for a provider that is not in the form this app stores. */
export const readStoredProvider = makeJsonRowReader(ServerProvider, {
  // Their default only fills in a missing key, which goes to the codec.
  slashCommands: makeJsonRowReader(Schema.Array(ServerProviderSlashCommand)),
  skills: makeJsonRowReader(Schema.Array(ServerProviderSkill)),
  // Small fields that only their own codec can read.
  setup: memoizeRead(Schema.decodeUnknownOption(setup)),
  supportedRuntimeModes: memoizeRead(Schema.decodeUnknownOption(supportedRuntimeModes)),
  usageLimits: (value) => Option.getOrUndefined(decodeUsageLimits(value)),
  versionAdvisory: (value) => Option.getOrUndefined(decodeVersionAdvisory(value)),
});

/** Whether decoding kept every key of a JSON object that this read as valid. */
const keptKeys = (json: unknown, decoded: object) =>
  Object.keys(json as object).every((key) => key in decoded);

/** Decodes stored text exactly like `StoredServerConfig`; none when it is another environment's. */
export const decodeStoredServerConfig = Effect.fnUntraced(function* (
  raw: string,
  environmentId: EnvironmentId,
) {
  const json = yield* decodeJson(raw);
  const stored = yield* decodeEnvelope(json);
  if (stored.environmentId !== environmentId) return Option.none<ServerConfig>();
  const rawConfig = (json as { readonly config: { readonly settings: unknown } }).config;
  let complete =
    keptKeys(rawConfig, stored.config) && keptKeys(rawConfig.settings, stored.config.settings);
  const providers: Array<ServerProvider> = [];
  for (const row of stored.config.providers) {
    const read = readStoredProvider(row);
    const provider = read ?? Option.getOrUndefined(decodeProvider(row));
    if (provider !== undefined) providers.push(provider);
    if (read === undefined) complete &&= provider !== undefined && keptKeys(row, provider);
  }
  const config: ServerConfig = { ...stored.config, providers };
  // Another app version can store what this one cannot read. The digest stands for all of it, so
  // with it the server would never send the missing part again.
  if (stored.digest !== undefined && complete) rememberServerConfigDigest(config, stored.digest);
  return Option.some(config);
});
