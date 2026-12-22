import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const MAX_ENTRIES = 16;
const MAX_RETAINED_CHARS = 4 * 1024 * 1024;

interface StoredServerConfig {
  readonly environmentId: string;
  readonly config: ServerConfig;
}

/**
 * Remembers the config behind each environment's stored text, so launch and reconnects decode a
 * record once. Callers still read storage every time: another tab can replace the text, and only
 * an exact match reuses a config.
 */
export function makeStoredServerConfigMemo() {
  const entries = new Map<EnvironmentId, { readonly raw: string; readonly config: ServerConfig }>();
  let retainedChars = 0;

  const forget = (environmentId: EnvironmentId) => {
    retainedChars -= entries.get(environmentId)?.raw.length ?? 0;
    entries.delete(environmentId);
  };

  /** Call after a save only once the write succeeded. */
  const remember = (environmentId: EnvironmentId, raw: string, config: ServerConfig) => {
    forget(environmentId);
    if (config.environment.environmentId !== environmentId || raw.length > MAX_RETAINED_CHARS) {
      return;
    }
    entries.set(environmentId, { raw, config });
    retainedChars += raw.length;
    for (const oldest of entries.keys()) {
      if (entries.size <= MAX_ENTRIES && retainedChars <= MAX_RETAINED_CHARS) return;
      forget(oldest);
    }
  };

  const decode = <E, R>(
    environmentId: EnvironmentId,
    raw: string,
    decodeStored: (raw: string) => Effect.Effect<StoredServerConfig, E, R>,
  ) =>
    Effect.suspend(() => {
      const held = entries.get(environmentId);
      if (held?.raw === raw) {
        // Reinserting keeps eviction order least recently used.
        entries.delete(environmentId);
        entries.set(environmentId, held);
        return Effect.succeedSome(held.config);
      }
      forget(environmentId);
      return decodeStored(raw).pipe(
        Effect.map((stored) => {
          if (stored.environmentId !== environmentId) return Option.none<ServerConfig>();
          remember(environmentId, raw, stored.config);
          return Option.some(stored.config);
        }),
      );
    });

  return { decode, remember, forget };
}
