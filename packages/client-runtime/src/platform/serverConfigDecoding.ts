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

const decodeEnvelope = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    StoredServerConfig.mapFields((fields) => ({
      ...fields,
      config: fields.config.mapFields((config) => ({
        ...config,
        providers: Schema.Array(Schema.Unknown),
      })),
    })),
  ),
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

/** Decodes stored text exactly like `StoredServerConfig`; none when it is another environment's. */
export const decodeStoredServerConfig = (raw: string, environmentId: EnvironmentId) =>
  decodeEnvelope(raw).pipe(
    Effect.map((stored): Option.Option<ServerConfig> => {
      if (stored.environmentId !== environmentId) return Option.none();
      const providers: Array<ServerProvider> = [];
      for (const row of stored.config.providers) {
        const provider = readStoredProvider(row) ?? Option.getOrUndefined(decodeProvider(row));
        if (provider !== undefined) providers.push(provider);
      }
      const config: ServerConfig = { ...stored.config, providers };
      if (stored.digest !== undefined) rememberServerConfigDigest(config, stored.digest);
      return Option.some(config);
    }),
  );
