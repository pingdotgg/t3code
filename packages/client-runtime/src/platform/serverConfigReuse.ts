import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * App start and every connect load the same stored config, so its last decode is reused while the
 * stored text is unchanged. Storage stays authoritative: callers pass the text they just read.
 * Every machine keeps one: launch reads them all before any connects, so a cap below the number of
 * saved machines reuses none.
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
      if (Option.isSome(config)) retained.set(environmentId, { raw, config });
      else retained.delete(environmentId);
      return config;
    }),
    forget: (environmentId: EnvironmentId) => {
      retained.delete(environmentId);
    },
  };
}
