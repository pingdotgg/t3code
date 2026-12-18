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
  const until = new Map<number, number>();
  return {
    get active() {
      const now = clock.currentTimeMillisUnsafe();
      for (const [key, expires] of until) if (expires <= now) until.delete(key);
      return until.size > 0;
    },
    failed(key: number | undefined) {
      if (key !== undefined && !this.has(key))
        until.set(key, clock.currentTimeMillisUnsafe() + 15 * 60_000);
    },
    ready(key: number | undefined) {
      if (key !== undefined) until.delete(key);
    },
    has(key: number | undefined) {
      return key !== undefined && (until.get(key) ?? 0) > clock.currentTimeMillisUnsafe();
    },
  };
});
