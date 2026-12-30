import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  config: ServerConfig,
});

// ServerProviders also drops unreadable providers, but validates every readable one a second time.
const decodeStored = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    StoredServerConfig.mapFields((fields) => ({
      ...fields,
      config: fields.config.mapFields((config) => ({
        ...config,
        providers: Schema.Array(
          Schema.NullOr(ServerProvider).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
        ),
      })),
    })),
  ),
);

/** Decodes stored text exactly like `StoredServerConfig`; none when it is another environment's. */
export const decodeStoredServerConfig = (raw: string, environmentId: EnvironmentId) =>
  decodeStored(raw).pipe(
    Effect.map((stored): Option.Option<ServerConfig> =>
      stored.environmentId === environmentId
        ? Option.some({
            ...stored.config,
            providers: stored.config.providers.filter((provider) => provider !== null),
          })
        : Option.none(),
    ),
  );
