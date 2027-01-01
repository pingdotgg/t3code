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

import { makeJsonRowReader, memoizeRead, oncePerValue } from "./jsonRowReader.ts";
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
  StoredServerConfig.mapFields((fields) => ({ ...fields, config: Schema.Unknown })),
);
const StoredConfig = ServerConfig.mapFields((fields) => ({
  ...fields,
  providers: Schema.Array(Schema.Unknown),
}));
const decodeConfig = Schema.decodeUnknownEffect(StoredConfig);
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
const readModels = makeJsonRowReader(ServerProvider.fields.models);
/** Undefined for a provider that is not in the form this app stores. */
export const readStoredProvider = makeJsonRowReader(ServerProvider, {
  // Their default only fills in a missing key, which goes to the codec.
  slashCommands: makeJsonRowReader(Schema.Array(ServerProviderSlashCommand)),
  skills: makeJsonRowReader(Schema.Array(ServerProviderSkill)),
  // Machines with the same version of an agent have the same list.
  models: oncePerValue(readModels),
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

interface StructRead<A> {
  readonly value: A;
  /** `keptAll` for what was read. */
  readonly complete: boolean;
}
type ReadValue = (json: unknown) => StructRead<unknown> | undefined;

/**
 * Decodes a struct like its codec, but each distinct value of a field once. Machines of one user
 * share most settings and capabilities, and a launch reads the configs of all. Undefined when a
 * field does not decode, which the codec then explains.
 */
function makeStructReader<Fields extends Schema.Struct.Fields>(
  schema: Schema.Struct<Fields>,
  nested: { readonly [Name in keyof Fields]?: ReadValue } = {},
) {
  const makeFields = () =>
    Object.entries(schema.fields as Schema.Struct.Fields).map(([name, field]) => {
      // A struct of one field, since a field can be optional or have a default.
      const decode = Schema.decodeUnknownOption(
        Schema.Struct({ [name]: field }) as unknown as Schema.Codec<
          Readonly<Record<string, unknown>>,
          unknown
        >,
      );
      const read = oncePerValue(
        (value): StructRead<Readonly<Record<string, unknown>>> | undefined => {
          const encoded = value === undefined ? {} : { [name]: value };
          const decoded = Option.getOrUndefined(decode(encoded));
          return decoded && { value: decoded, complete: keptAll(encoded, decoded) };
        },
      );
      return { name, nested: nested[name], read };
    });
  let fields: ReturnType<typeof makeFields> | undefined;
  return (json: unknown): StructRead<Schema.Struct.Type<Fields>> | undefined => {
    if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
    const encoded = json as Record<string, unknown>;
    const value: Record<string, unknown> = {};
    let complete = Object.keys(encoded).every((name) => Object.hasOwn(schema.fields, name));
    // Built on first use, so startup does not pay for a config it does not read.
    for (const field of (fields ??= makeFields())) {
      const json = encoded[field.name];
      if (field.nested !== undefined && json !== undefined) {
        const read = field.nested(json);
        if (read === undefined) return undefined;
        value[field.name] = read.value;
        complete &&= read.complete;
        continue;
      }
      const read = field.read(json);
      if (read === undefined) return undefined;
      // Empty for an optional field that is missing.
      Object.assign(value, read.value);
      complete &&= read.complete;
    }
    return { value: value as Schema.Struct.Type<Fields>, complete };
  };
}

const readConfig = makeStructReader(StoredConfig, {
  environment: makeStructReader(ServerConfig.fields.environment),
  settings: makeStructReader(ServerConfig.fields.settings),
  // Compared as they are read, one by one.
  providers: (rows) => (Array.isArray(rows) ? { value: rows, complete: true } : undefined),
});

/** Decodes stored text exactly like `StoredServerConfig`; none when it is another environment's. */
export const decodeStoredServerConfig = Effect.fnUntraced(function* (
  raw: string,
  environmentId: EnvironmentId,
) {
  const json = yield* decodeJson(raw);
  const stored = yield* decodeEnvelope(json);
  const read = readConfig(stored.config);
  const envelope = read?.value ?? (yield* decodeConfig(stored.config));
  if (stored.environmentId !== environmentId) return Option.none<ServerConfig>();
  let complete = isServerConfigDigest(stored.digest) && read?.complete === true;
  const providers: Array<ServerProvider> = [];
  for (const row of envelope.providers) {
    const read = readStoredProvider(row);
    const provider = read ?? Option.getOrUndefined(decodeProvider(row));
    if (provider !== undefined) providers.push(provider);
    if (!complete) continue;
    complete =
      read === undefined
        ? keptAll(row, provider)
        : CODEC_FIELDS.every((key) => keptAll((row as Record<string, unknown>)[key], read[key]));
  }
  const config: ServerConfig = { ...envelope, providers };
  // Another app version can store what this one cannot read. The digest stands for all of it, so
  // with it the server would never send the missing part again.
  if (stored.digest !== undefined && complete) rememberServerConfigDigest(config, stored.digest);
  return Option.some(config);
});
