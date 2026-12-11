import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";

export const USAGE_LIMIT_SAMPLES_FILE = "usage-limit-samples.ndjson";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const WINDOW_IDS: ReadonlySet<string> = new Set(["five_hour", "seven_day"]);
const REFRESH_INTERVAL = Duration.minutes(5);
const SAME_READING_MAX_AGE_MS = Duration.toMillis(REFRESH_INTERVAL);
// A week of readings for the weekly window, plus a day of slack.
const RETENTION_MS = Duration.toMillis(Duration.days(8));
const PRUNE_INTERVAL = Duration.hours(24);

export interface UsageLimitSample {
  readonly at: string;
  readonly instanceId: ProviderInstanceId;
  readonly account: string;
  readonly windows: ReadonlyArray<{
    readonly id: string;
    readonly usedPercent: number;
    readonly resetsAt?: string;
  }>;
}

const SampleLine = Schema.Struct({
  v: Schema.Literal(1),
  at: Schema.String,
  instanceId: ProviderInstanceId,
  account: Schema.String,
  windows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      usedPercent: Schema.Finite,
      resetsAt: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(SampleLine));

const windowsKey = (windows: UsageLimitSample["windows"]) =>
  windows.map((window) => `${window.id}|${window.usedPercent}|${window.resetsAt ?? ""}`).join(";");

const parseLines = (text: string) => {
  const entries: Array<{ readonly raw: string; readonly sample: UsageLimitSample }> = [];
  let skipped = 0;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    const decoded = decodeLine(raw);
    if (Option.isNone(decoded) || !Number.isFinite(Date.parse(decoded.value.at))) {
      skipped += 1;
      continue;
    }
    const { at, instanceId, account, windows } = decoded.value;
    entries.push({ raw, sample: { at, instanceId, account, windows } });
  }
  return { entries, skipped };
};

const readSampleText = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.readFileString(filePath).pipe(
    Effect.map((text): string | null => text),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );

/** Readings at or after `since`, oldest first. Lines that do not decode are skipped. */
export const readUsageLimitSamples = Effect.fn("UsageLimitHistory.readUsageLimitSamples")(
  function* (stateDir: string, since: Date) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* readSampleText(
      fileSystem,
      path.join(stateDir, USAGE_LIMIT_SAMPLES_FILE),
    ).pipe(Effect.orElseSucceed(() => null));
    if (text === null) return [];
    const sinceMs = since.getTime();
    return parseLines(text)
      .entries.map((entry) => entry.sample)
      .filter((sample) => Date.parse(sample.at) >= sinceMs);
  },
);

export class UsageLimitHistory extends Context.Service<
  UsageLimitHistory,
  {
    readonly record: (providers: ReadonlyArray<ServerProvider>) => Effect.Effect<void>;
  }
>()("t3/usage/UsageLimitHistory") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(config.stateDir, USAGE_LIMIT_SAMPLES_FILE);
  const writes = yield* Semaphore.make(1);
  const lastWritten = new Map<
    ProviderInstanceId,
    { readonly atMs: number; readonly key: string }
  >();

  const record = Effect.fn("UsageLimitHistory.record")(
    function* (providers: ReadonlyArray<ServerProvider>) {
      const nowMs = yield* Clock.currentTimeMillis;
      const at = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      yield* Effect.gen(function* () {
        const fresh: Array<{ readonly sample: UsageLimitSample; readonly key: string }> = [];
        for (const provider of providers) {
          const limits = provider.usageLimits;
          if (provider.driver !== CLAUDE_DRIVER || !limits || limits.unavailable) continue;
          const windows = limits.windows
            .filter((window) => WINDOW_IDS.has(window.id))
            .map((window) => ({
              id: window.id,
              usedPercent: window.usedPercent,
              ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
            }));
          if (windows.length === 0) continue;
          const key = windowsKey(windows);
          const last = lastWritten.get(provider.instanceId);
          if (last && last.key === key && nowMs - last.atMs < SAME_READING_MAX_AGE_MS) continue;
          fresh.push({
            sample: {
              at,
              instanceId: provider.instanceId,
              account: provider.auth.email ?? provider.instanceId,
              windows,
            },
            key,
          });
        }
        if (fresh.length === 0) return;
        yield* fileSystem.writeFileString(
          filePath,
          fresh.map(({ sample }) => `${JSON.stringify({ v: 1, ...sample })}\n`).join(""),
          { flag: "a" },
        );
        for (const { sample, key } of fresh) {
          lastWritten.set(sample.instanceId, { atMs: nowMs, key });
        }
      }).pipe(writes.withPermits(1));
    },
    Effect.catch((cause) => Effect.logWarning("Could not record usage limit readings", { cause })),
  );

  // Rewriting also removes a line torn by a crash, so the next append starts on a fresh line.
  const prune = Effect.fn("UsageLimitHistory.prune")(
    function* () {
      const cutoffMs = (yield* Clock.currentTimeMillis) - RETENTION_MS;
      yield* Effect.gen(function* () {
        const text = yield* readSampleText(fileSystem, filePath);
        if (text === null) return;
        const { entries, skipped } = parseLines(text);
        const kept = entries.filter((entry) => Date.parse(entry.sample.at) >= cutoffMs);
        if (skipped > 0 || kept.length < entries.length) {
          yield* writeFileStringAtomically({
            filePath,
            contents: kept.map((entry) => `${entry.raw}\n`),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
        }
        for (const { sample } of kept) {
          lastWritten.set(sample.instanceId, {
            atMs: Date.parse(sample.at),
            key: windowsKey(sample.windows),
          });
        }
      }).pipe(writes.withPermits(1));
    },
    Effect.catch((cause) => Effect.logWarning("Could not prune usage limit readings", { cause })),
  );

  const refreshClaudeInstances = Effect.fn("UsageLimitHistory.refreshClaudeInstances")(
    function* () {
      const providers = yield* registry.getProviders;
      yield* Effect.forEach(
        providers.filter((provider) => provider.driver === CLAUDE_DRIVER && provider.enabled),
        (provider) =>
          registry.refreshUsageLimits(provider.instanceId).pipe(
            Effect.catchCause((cause) =>
              Effect.logDebug("Claude usage refresh failed", {
                instanceId: provider.instanceId,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
    },
  );

  yield* prune();
  yield* registry.streamChanges.pipe(Stream.runForEach(record), forkParked);
  yield* refreshClaudeInstances().pipe(
    Effect.schedule(Schedule.spaced(REFRESH_INTERVAL)),
    forkParked,
  );
  yield* prune().pipe(Effect.schedule(Schedule.spaced(PRUNE_INTERVAL)), forkParked);

  return UsageLimitHistory.of({ record });
});

export const layer = Layer.effect(UsageLimitHistory, make);
