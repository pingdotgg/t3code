import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const MAX_RETAINED_CONFIGS = 8;

/**
 * App start and every connect load the same stored config, so its last decode is reused while the
 * stored text is unchanged. Storage stays authoritative: callers pass the text they just read.
 */
export function makeServerConfigReuse() {
  const retained = new Map<
    EnvironmentId,
    { readonly raw: string; readonly config: Option.Option<ServerConfig> }
  >();
  return {
    load: Effect.fnUntraced(function* <E, R>(
      environmentId: EnvironmentId,
      raw: string,
      decode: (raw: string) => Effect.Effect<Option.Option<ServerConfig>, E, R>,
    ) {
      const previous = retained.get(environmentId);
      const config = previous?.raw === raw ? previous.config : yield* decode(raw);
      // Reinserting keeps the map ordered from least to most recently used.
      retained.delete(environmentId);
      if (Option.isNone(config)) return config;
      retained.set(environmentId, { raw, config });
      if (retained.size > MAX_RETAINED_CONFIGS) {
        for (const leastRecent of retained.keys()) {
          retained.delete(leastRecent);
          break;
        }
      }
      return config;
    }),
    forget: (environmentId: EnvironmentId) => {
      retained.delete(environmentId);
    },
  };
}
