import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  SourceControlProviderKind as SourceControlProviderKindSchema,
  type SourceControlProviderKind,
} from "@t3tools/contracts";

const FALLBACK_COOLDOWN = Duration.seconds(30);
const MAX_FALLBACK_COOLDOWN = Duration.minutes(15);

export const CredentialScope = Context.Reference<string>(
  "@t3tools/source-control-core/server/SourceControlRateLimit/CredentialScope",
  {
    defaultValue: () => "",
  },
);

/** Interactive requests may use reserved quota and bypass pauses caused by background reads. */
export const Interactive = Context.Reference<boolean>(
  "@t3tools/source-control-core/server/SourceControlRateLimit/Interactive",
  { defaultValue: () => false },
);

interface RateLimitKey {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
}

export interface Lease {
  readonly generation: number;
  readonly bypassedPause: boolean;
}

interface RateLimitRequest extends RateLimitKey {
  readonly lease: Lease;
}

interface RateLimitEntry {
  readonly attempt: number;
  readonly generation: number;
  readonly retryAt: number;
}

export function retryHint(retryAt: number): string {
  const time = DateTime.make(retryAt);
  return Option.isSome(time) ? `Retry at ${DateTime.formatIso(time.value)}.` : "Retry later.";
}

export class SourceControlRateLimitPausedError extends Schema.TaggedError<SourceControlRateLimitPausedError>()(
  "SourceControlRateLimitPausedError",
  {
    provider: SourceControlProviderKindSchema,
    host: Schema.String,
    retryAt: Schema.Number,
    resource: Schema.optionalKey(Schema.String),
  },
) {
  get detail(): string {
    return `${this.provider} requests to ${this.host} are paused due to a rate limit. ${retryHint(this.retryAt)}`;
  }

  override get message(): string {
    return this.detail;
  }
}

export class SourceControlRateLimit extends Context.Service<
  SourceControlRateLimit,
  {
    readonly check: (
      key: RateLimitKey,
      options?: { readonly allowPaused: boolean },
    ) => Effect.Effect<Lease, SourceControlRateLimitPausedError>;
    readonly recordRateLimit: (
      input: RateLimitRequest & { readonly retryAt?: number | undefined },
    ) => Effect.Effect<void>;
    readonly recordSuccess: (input: RateLimitRequest) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-core/server/SourceControlRateLimit") {}

function normalizedKey(key: RateLimitKey, scope: string): string {
  return `${key.provider}\0${key.host.trim().toLowerCase()}\0${scope}`;
}

function fallbackCooldownMs(attempt: number): number {
  return Math.min(
    Duration.toMillis(FALLBACK_COOLDOWN) * 2 ** Math.max(0, attempt - 1),
    Duration.toMillis(MAX_FALLBACK_COOLDOWN),
  );
}

export function retryAtFromHeader(value: string | undefined, now: number): number | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (/^\d+$/u.test(normalized)) {
    const seconds = Number(normalized);
    const retryAt = now + seconds * 1_000;
    return Number.isSafeInteger(retryAt) ? retryAt : undefined;
  }
  const retryAt = Date.parse(normalized);
  return Number.isFinite(retryAt) && retryAt > now ? retryAt : undefined;
}

/** @public */
export const make = Effect.gen(function* () {
  const entries = yield* Ref.make<ReadonlyMap<string, RateLimitEntry>>(new Map());

  const check: SourceControlRateLimit["Service"]["check"] = Effect.fn(
    "SourceControlRateLimit.check",
  )(function* (input, options) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    const entry = (yield* Ref.get(entries)).get(key);
    const paused = entry !== undefined && entry.retryAt > now;
    if (paused && options?.allowPaused !== true) {
      return yield* new SourceControlRateLimitPausedError({
        provider: input.provider,
        host: input.host.trim().toLowerCase(),
        retryAt: entry.retryAt,
      });
    }
    return { generation: entry?.generation ?? 0, bypassedPause: paused };
  });

  const recordRateLimit: SourceControlRateLimit["Service"]["recordRateLimit"] = Effect.fn(
    "SourceControlRateLimit.recordRateLimit",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    yield* Ref.update(entries, (current) => {
      const previous = current.get(key);
      const reset = input.retryAt !== undefined && input.retryAt > now ? input.retryAt : undefined;
      if (previous !== undefined && previous.generation > input.lease.generation) {
        if (reset === undefined || reset <= previous.retryAt) return current;
        const next = new Map(current);
        next.set(key, { ...previous, retryAt: reset });
        return next;
      }

      // An interactive read that bypassed a pause can finish after it expired. Only a new
      // deadline from the host should delay the background retry in that case.
      const paused = previous !== undefined && previous.retryAt > now;
      if (input.lease.bypassedPause && !paused && reset === undefined) return current;
      const attempt = (previous?.attempt ?? 0) + (paused || input.lease.bypassedPause ? 0 : 1);
      const retryAt = paused
        ? Math.max(previous.retryAt, reset ?? previous.retryAt)
        : (reset ?? now + fallbackCooldownMs(attempt));
      const next = new Map(current);
      next.set(key, {
        attempt,
        generation: input.lease.generation + 1,
        retryAt,
      });
      return next;
    });
  });

  const recordSuccess: SourceControlRateLimit["Service"]["recordSuccess"] = Effect.fn(
    "SourceControlRateLimit.recordSuccess",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    yield* Ref.update(entries, (current) => {
      const previous = current.get(key);
      if (
        previous === undefined ||
        previous.generation !== input.lease.generation ||
        previous.retryAt > now
      ) {
        return current;
      }
      const next = new Map(current);
      next.set(key, { attempt: 0, generation: previous.generation, retryAt: 0 });
      return next;
    });
  });

  return SourceControlRateLimit.of({ check, recordRateLimit, recordSuccess });
});

export const layer = Layer.effect(SourceControlRateLimit, make);
