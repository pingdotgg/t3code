import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const MAX_RETAINED_CONFIGS = 8;
const MAX_RETAINED_CHARS = 4 * 1024 * 1024;

/**
 * App start and every connect load the same stored config, so its last decode or save is reused
 * while the stored text is unchanged. Storage stays authoritative: callers pass the text they
 * just read.
 */
export function makeServerConfigReuse() {
  const retained = new Map<
    EnvironmentId,
    { readonly raw: string; readonly config: ServerConfig }
  >();
  let retainedChars = 0;

  const forget = (environmentId: EnvironmentId) => {
    retainedChars -= retained.get(environmentId)?.raw.length ?? 0;
    retained.delete(environmentId);
  };

  /** After a save, call only once the write succeeded. */
  const remember = (environmentId: EnvironmentId, raw: string, config: ServerConfig) => {
    // Reinserting keeps the map ordered from least to most recently used.
    forget(environmentId);
    if (raw.length > MAX_RETAINED_CHARS) return;
    retained.set(environmentId, { raw, config });
    retainedChars += raw.length;
    for (const leastRecent of retained.keys()) {
      if (retained.size <= MAX_RETAINED_CONFIGS && retainedChars <= MAX_RETAINED_CHARS) break;
      forget(leastRecent);
    }
  };

  return {
    load: Effect.fnUntraced(function* <E, R>(
      environmentId: EnvironmentId,
      raw: string,
      decode: (raw: string) => Effect.Effect<Option.Option<ServerConfig>, E, R>,
    ) {
      const previous = retained.get(environmentId);
      const config = previous?.raw === raw ? Option.some(previous.config) : yield* decode(raw);
      if (Option.isSome(config)) remember(environmentId, raw, config.value);
      else forget(environmentId);
      return config;
    }),
    remember,
    forget,
  };
}
