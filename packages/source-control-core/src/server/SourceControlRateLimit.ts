import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  SourceControlProviderKind as SourceControlProviderKindSchema,
  type SourceControlProviderKind,
  type VcsRateLimitResponse,
} from "@t3tools/contracts";

const FALLBACK_COOLDOWN = Duration.seconds(30);
const MAX_FALLBACK_COOLDOWN = Duration.minutes(15);
/** A paused host logs its first refused request, then a count at most this often. */
const SUPPRESSED_LOG_INTERVAL = Duration.minutes(1);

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

interface RateLimitLease extends RateLimitKey {
  readonly lease: number;
}

interface RateLimitEntry {
  readonly attempt: number;
  readonly generation: number;
  readonly retryAt: number;
}

interface SuppressedLog {
  readonly retryAt: number;
  readonly loggedAt: number;
  readonly unlogged: number;
}

type CooldownOutcome = "started" | "extended" | "unchanged" | "stale";

export class SourceControlRateLimitPausedError extends Schema.TaggedError<SourceControlRateLimitPausedError>()(
  "SourceControlRateLimitPausedError",
  {
    provider: SourceControlProviderKindSchema,
    host: Schema.String,
    retryAt: Schema.Number,
  },
) {
  get detail(): string {
    return `${this.provider} requests to ${this.host} are paused until the rate limit resets.`;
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
      options?: { readonly allowPaused?: boolean; readonly operation?: string },
    ) => Effect.Effect<number, SourceControlRateLimitPausedError>;
    readonly recordRateLimit: (
      input: RateLimitLease & {
        readonly retryAt?: number | undefined;
        readonly operation?: string;
      },
    ) => Effect.Effect<void>;
    readonly recordSuccess: (input: RateLimitLease) => Effect.Effect<void>;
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

const RATE_LIMIT_HEADER = /^(?:retry-after|(?:x-)?ratelimit-[a-z-]+)$/u;
const SAFE_HEADER_VALUE = /^[\w .:,;=+/-]{1,64}$/u;
const API_ROUTE_WORDS = new Set([
  "api",
  "graphql",
  "projects",
  "groups",
  "namespaces",
  "user",
  "users",
  "merge_requests",
  "issues",
  "notes",
  "discussions",
  "draft_notes",
  "approvals",
  "approval_state",
  "approve",
  "unapprove",
  "merge",
  "rebase",
  "pipelines",
  "jobs",
  "statuses",
  "repository",
  "branches",
  "commits",
  "compare",
  "changes",
  "diffs",
  "versions",
  "labels",
  "members",
  "award_emoji",
  "protected_branches",
  "pulls",
  "repos",
  "reviews",
  "comments",
]);

/** Keeps API nouns and replaces every other path segment, so no name, id or query is logged. */
export function rateLimitRouteTemplate(path: string): string {
  const pathname = path.split(/[?#]/u, 1)[0] ?? "";
  return pathname
    .split("/")
    .map((segment) =>
      segment === "" || API_ROUTE_WORDS.has(segment) || /^v\d+$/u.test(segment)
        ? segment
        : ":param",
    )
    .join("/");
}

/**
 * Reads a rate-limited CLI's output for its HTTP status, request route and rate-limit headers.
 * Bodies, query strings, credentials and every other header are left out.
 */
export function describeRateLimitResponse(fullOutput: string): VcsRateLimitResponse {
  const output = fullOutput.slice(0, 32_768);
  const headers: Record<string, string> = {};
  for (const line of output.split(/\r?\n/u).slice(0, 200)) {
    const header = /^([A-Za-z][\w-]*):\s*(.*?)\s*$/u.exec(line);
    if (header === null) continue;
    const name = header[1]!.toLowerCase();
    const value = header[2]!;
    if (RATE_LIMIT_HEADER.test(name) && SAFE_HEADER_VALUE.test(value)) headers[name] = value;
  }
  const status =
    /\bHTTP\/[\d.]+\s+(\d{3})\b/iu.exec(output)?.[1] ??
    /\(HTTP (\d{3})\)/iu.exec(output)?.[1] ??
    /\bhttps?:\/\/\S+:\s+(\d{3})\b/iu.exec(output)?.[1] ??
    /\b(429)\b/u.exec(output)?.[1];
  const request = /\b(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(https?:\/\/[^\s:]+(?::\d+)?[^\s:]*)/u.exec(
    output,
  );
  const url = request?.[2] ?? /\bhttps?:\/\/[^\s"']+/u.exec(output)?.[0];
  let route: string | undefined;
  if (url !== undefined) {
    try {
      route = rateLimitRouteTemplate(new URL(url).pathname);
    } catch {
      route = undefined;
    }
  }
  return {
    ...(status === undefined ? {} : { status: Number(status) }),
    ...(request?.[1] === undefined ? {} : { method: request[1] }),
    ...(route === undefined ? {} : { route }),
    headers,
  };
}

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

/** @public */
export const make = Effect.gen(function* () {
  const entries = yield* Ref.make<ReadonlyMap<string, RateLimitEntry>>(new Map());
  const suppressedLogs = yield* Ref.make<ReadonlyMap<string, SuppressedLog>>(new Map());

  /** The count of refusals the log has not mentioned yet, or `null` to stay quiet. */
  const suppressedToLog = (key: string, retryAt: number, now: number) =>
    Ref.modify(
      suppressedLogs,
      (current): readonly [number | null, ReadonlyMap<string, SuppressedLog>] => {
        const previous = current.get(key);
        const next = new Map(current);
        if (
          previous === undefined ||
          previous.retryAt !== retryAt ||
          now - previous.loggedAt >= Duration.toMillis(SUPPRESSED_LOG_INTERVAL)
        ) {
          const count = previous?.retryAt === retryAt ? previous.unlogged + 1 : 1;
          next.set(key, { retryAt, loggedAt: now, unlogged: 0 });
          return [count, next];
        }
        next.set(key, { ...previous, unlogged: previous.unlogged + 1 });
        return [null, next];
      },
    );

  const check: SourceControlRateLimit["Service"]["check"] = Effect.fn(
    "SourceControlRateLimit.check",
  )(function* (input, options) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    const entry = (yield* Ref.get(entries)).get(key);
    if (entry !== undefined && entry.retryAt > now && options?.allowPaused !== true) {
      const host = input.host.trim().toLowerCase();
      const suppressed = yield* suppressedToLog(key, entry.retryAt, now);
      if (suppressed !== null) {
        yield* Effect.logInfo("source-control.rate-limit.suppressed", {
          provider: input.provider,
          host,
          operation: options?.operation ?? null,
          reason: "cooldown-active",
          retryAt: iso(entry.retryAt),
          remainingMs: entry.retryAt - now,
          suppressedSinceLastLog: suppressed,
        });
      }
      return yield* new SourceControlRateLimitPausedError({
        provider: input.provider,
        host,
        retryAt: entry.retryAt,
      });
    }
    return entry?.generation ?? 0;
  });

  const recordRateLimit: SourceControlRateLimit["Service"]["recordRateLimit"] = Effect.fn(
    "SourceControlRateLimit.recordRateLimit",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    const decision = yield* Ref.modify(
      entries,
      (
        current,
      ): readonly [
        {
          readonly outcome: CooldownOutcome;
          readonly entry: RateLimitEntry | undefined;
          readonly previousRetryAt: number | undefined;
        },
        ReadonlyMap<string, RateLimitEntry>,
      ] => {
        const previous = current.get(key);
        const previousRetryAt =
          previous !== undefined && previous.retryAt > now ? previous.retryAt : undefined;
        if (previous !== undefined && previous.generation > input.lease) {
          if (previous.retryAt <= now && (input.retryAt === undefined || input.retryAt <= now)) {
            return [{ outcome: "stale", entry: previous, previousRetryAt }, current];
          }
          const retryAt =
            input.retryAt !== undefined && input.retryAt > previous.retryAt
              ? input.retryAt
              : previous.retryAt;
          if (retryAt === previous.retryAt) {
            return [{ outcome: "unchanged", entry: previous, previousRetryAt }, current];
          }
          const entry = { ...previous, retryAt };
          const next = new Map(current);
          next.set(key, entry);
          return [{ outcome: "extended", entry, previousRetryAt }, next];
        }

        const attempt = (previous?.attempt ?? 0) + 1;
        const proposedRetryAt =
          input.retryAt !== undefined && input.retryAt > now
            ? input.retryAt
            : now + fallbackCooldownMs(attempt);
        const retryAt =
          previousRetryAt === undefined
            ? proposedRetryAt
            : Math.max(previousRetryAt, proposedRetryAt);
        const entry = {
          attempt,
          generation: Math.max(previous?.generation ?? 0, input.lease) + 1,
          retryAt,
        };
        const next = new Map(current);
        next.set(key, entry);
        return [
          {
            outcome:
              previousRetryAt === undefined
                ? "started"
                : retryAt > previousRetryAt
                  ? "extended"
                  : "unchanged",
            entry,
            previousRetryAt,
          },
          next,
        ];
      },
    );
    const fields = {
      provider: input.provider,
      host: input.host.trim().toLowerCase(),
      operation: input.operation ?? null,
      outcome: decision.outcome,
      source:
        input.retryAt !== undefined && input.retryAt > now
          ? "response-headers"
          : "fallback-backoff",
      retryAt: decision.entry === undefined ? null : iso(decision.entry.retryAt),
      durationMs: decision.entry === undefined ? null : Math.max(0, decision.entry.retryAt - now),
      previousRetryAt:
        decision.previousRetryAt === undefined ? null : iso(decision.previousRetryAt),
      attempt: decision.entry?.attempt ?? null,
    };
    yield* decision.outcome === "started" || decision.outcome === "extended"
      ? Effect.logWarning("source-control.rate-limit.cooldown", fields)
      : Effect.logDebug("source-control.rate-limit.cooldown", fields);
  });

  const recordSuccess: SourceControlRateLimit["Service"]["recordSuccess"] = Effect.fn(
    "SourceControlRateLimit.recordSuccess",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const key = normalizedKey(input, yield* CredentialScope);
    yield* Ref.update(entries, (current) => {
      const previous = current.get(key);
      if (previous === undefined || previous.generation !== input.lease || previous.retryAt > now) {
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
