import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Commands and URLs can contain secrets. Never retain them in the failure history.
export function mcpStartupKey(name: string, config: unknown) {
  if (!config || typeof config !== "object") return undefined;
  const command = Reflect.get(config, "command");
  const url = Reflect.get(config, "url");
  if (typeof command === "string")
    return Hash.string(encode([name, command, Reflect.get(config, "args") ?? []]));
  if (typeof url === "string") return Hash.string(encode([name, url]));
  return undefined;
}

// As with Claude Code's plugin cooldown, retry with the full budget after 15 minutes.
// A short retry must not extend the cooldown indefinitely.
export const makeMcpStartupHistory = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  // Codex also remembers successful startup times. A null duration means a
  // stall, while an unknown server gets the full wait on its first start.
  const entries = new Map<number, { expires: number; duration: number | null }>();
  const remember = (key: number, duration: number | null) => {
    entries.set(key, { expires: clock.currentTimeMillisUnsafe() + 15 * 60_000, duration });
  };
  return {
    get active() {
      const now = clock.currentTimeMillisUnsafe();
      for (const [key, { expires }] of entries) if (expires <= now) entries.delete(key);
      return entries.size > 0;
    },
    failed(key: number | undefined) {
      if (key !== undefined && !this.has(key)) remember(key, null);
    },
    ready(key: number | undefined, duration?: number) {
      if (key === undefined) return;
      if (duration !== undefined) remember(key, duration);
      else entries.delete(key);
    },
    duration(key: number) {
      const entry = entries.get(key);
      return entry && entry.expires > clock.currentTimeMillisUnsafe() ? entry.duration : undefined;
    },
    has(key: number | undefined) {
      return key !== undefined && this.duration(key) === null;
    },
  };
});
