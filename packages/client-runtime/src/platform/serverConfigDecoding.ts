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
  isServerConfigDigest,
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
/** Small fields that only their own codec can read. Unlike the fast reader, it can drop a part. */
const codecFields = {
  setup: memoizeRead(Schema.decodeUnknownOption(setup)),
  supportedRuntimeModes: memoizeRead(Schema.decodeUnknownOption(supportedRuntimeModes)),
  usageLimits: (value: unknown) => Option.getOrUndefined(decodeUsageLimits(value)),
  versionAdvisory: (value: unknown) => Option.getOrUndefined(decodeVersionAdvisory(value)),
};
const CODEC_FIELDS = Object.keys(codecFields) as ReadonlyArray<keyof typeof codecFields>;
/** Undefined for a provider that is not in the form this app stores. */
export const readStoredProvider = makeJsonRowReader(ServerProvider, {
  // Their default only fills in a missing key, which goes to the codec.
  slashCommands: makeJsonRowReader(Schema.Array(ServerProviderSlashCommand)),
  skills: makeJsonRowReader(Schema.Array(ServerProviderSkill)),
  ...codecFields,
});

/**
 * Whether `decoded` still holds all of `json`, at every depth. Lenient fields drop an entry or fall
 * back to a default without an error. Values that decoding adds do not count against it.
 */
function keptAll(json: unknown, decoded: unknown): boolean {
  if (json === decoded) return true;
  if (typeof decoded !== "object" || decoded === null) return false;
  if (Array.isArray(json)) {
    return Array.isArray(decoded) && json.every((item, index) => keptAll(item, decoded[index]));
  }
  // A scalar that became an object is a value such as a `Duration`, which its codec reads strictly.
  if (typeof json !== "object" || json === null) {
    return Object.getPrototypeOf(decoded) !== Object.prototype && !Array.isArray(decoded);
  }
  const before = json as Record<string, unknown>;
  const after = decoded as Record<string, unknown>;
  for (const key in before) if (!keptAll(before[key], after[key])) return false;
  return true;
}

/** Decodes stored text exactly like `StoredServerConfig`; none when it is another environment's. */
export const decodeStoredServerConfig = Effect.fnUntraced(function* (
  raw: string,
  environmentId: EnvironmentId,
) {
  const json = yield* decodeJson(raw);
  const stored = yield* decodeEnvelope(json);
  if (stored.environmentId !== environmentId) return Option.none<ServerConfig>();
  // The providers, most of the config, are the raw rows here and compared as they are read.
  let complete =
    isServerConfigDigest(stored.digest) &&
    keptAll((json as typeof StoredServerConfig.Encoded).config, stored.config);
  const providers: Array<ServerProvider> = [];
  for (const row of stored.config.providers) {
    const read = readStoredProvider(row);
    const provider = read ?? Option.getOrUndefined(decodeProvider(row));
    if (provider !== undefined) providers.push(provider);
    if (!complete) continue;
    complete =
      read === undefined
        ? keptAll(row, provider)
        : CODEC_FIELDS.every((key) => keptAll((row as Record<string, unknown>)[key], read[key]));
  }
  const config: ServerConfig = { ...stored.config, providers };
  // Another app version can store what this one cannot read. The digest stands for all of it, so
  // with it the server would never send the missing part again.
  if (stored.digest !== undefined && complete) rememberServerConfigDigest(config, stored.digest);
  return Option.some(config);
});
