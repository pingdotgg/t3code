import {
  type DreamingStatus,
  DreamingUnavailableError,
  type DreamRun,
  DreamRunId,
  type DreamRunSummary,
  type LearningId,
  type LearningStoreError,
  type ModelSelection,
  type ProviderInstanceId,
  resolveTextGenerationSelectionEnabled,
  type ServerSettings as Settings,
  TextGenerationError,
  type ThreadId,
} from "@t3tools/contracts";
import type { LearningsGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { maskSecrets } from "@t3tools/shared/secretText";
import { withoutParentSpan } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { makeDreamLedger } from "./dreamLedger.ts";
import { buildDreamPrompt } from "./dreamPrompt.ts";
import { nextDreamAt, TRIES_PER_DAY } from "./dreamSchedule.ts";
import { listDreamThreads, readDreamItems } from "./dreamThreads.ts";
import { batchThreads, type RenderedThread, renderThread } from "./dreamTranscript.ts";
import { readKnownSecrets } from "./knownSecrets.ts";
import * as LearningStore from "./LearningStore.ts";

const RECENT_RUNS = 20;
/** Together about 40,000 tokens, which every model that generates text has room for. */
const MAX_TRANSCRIPT_CHARS = 100_000;
/** Holds all that one thread can be given, which is longer here than in its block. */
const MAX_LEARNINGS_CHARS = 60_000;
const RANKED_PER_THREAD = 40;
/** This many failures in a row mean the provider is down, not that it cannot read those threads. */
const MAX_FAILURES_IN_A_ROW = 3;
/** What is left out of a run's end, so an item saved just after it is not missed. */
const SETTLE_SECONDS = 5;
/** How long to wait when a failure could not even be saved, so no tick can repeat a paid run. */
const HOLD_MS = 10 * 60 * 1_000;

export class Dreaming extends Context.Service<
  Dreaming,
  {
    /** Returns once the run has started. While one is going, it joins that one. */
    readonly runNow: Effect.Effect<void, DreamingUnavailableError>;
    /** Emits now and after each change. */
    readonly status: Stream.Stream<DreamingStatus, LearningStoreError>;
  }
>()("t3/learning/Dreaming") {}

interface Schedule {
  readonly enabled: boolean;
  readonly timeOfDay: string;
  readonly changedAt: DateTime.Utc;
}

const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

const isTextGenerationError = Schema.is(TextGenerationError);

const providerIsOff = (instanceId: ProviderInstanceId) =>
  new TextGenerationError({
    operation: "generateLearnings",
    detail: `The provider chosen for Dreaming (${instanceId}) is off or no longer exists. Turn it on or choose another model in Settings.`,
  });

/** The ids stay here: a run can change hundreds, and each status update carries many runs. */
const summarize = (run: DreamRun): DreamRunSummary => {
  const changes = { created: 0, reinforced: 0, superseded: 0, recurred: 0, archived: 0 };
  for (const { change } of run.changes) changes[change] += 1;
  return { ...run, changes };
};

const make = Effect.gen(function* () {
  const store = yield* LearningStore.LearningStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduler = yield* Scheduler.Scheduler;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const resolver = yield* SecretResolver.SecretResolver;
  const config = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;

  const running = yield* SubscriptionRef.make(false);
  const schedule = yield* SubscriptionRef.make<Schedule | null>(null);
  const hint = DueHint.make();
  // Kept out of any project, so no project's instructions reach the model.
  const cwd = path.join(config.providerStatusCacheDir, "dreaming");

  /** Uses exactly the provider the user chose. TextGeneration would switch to another one. */
  const generate = Effect.fn("Dreaming.generate")(function* (input: LearningsGenerationInput) {
    const { instanceId } = input.modelSelection;
    const generator = yield* textGenerators.runner(instanceId);
    if (generator !== undefined) {
      return yield* TextGenerationOperations.fromRunner(
        "TextGenerator",
        generator,
      ).generateLearnings(input);
    }
    return yield* installationGate.execute(
      instanceId,
      Effect.gen(function* () {
        const instance = yield* registry.getInstance(instanceId);
        if (instance === undefined || !instance.enabled) {
          return yield* providerIsOff(instanceId);
        }
        return yield* instance.textGeneration.generateLearnings(input);
      }),
    );
  });

  const learningsGivenTo = Effect.fnUntraced(function* (threadId: ThreadId) {
    const delivery = yield* store.getDelivery(threadId);
    const learnings = yield* Effect.forEach(delivery?.learningIds ?? [], (id: LearningId) =>
      store.get(id).pipe(Effect.catchTags({ LearningNotFoundError: () => Effect.succeed(null) })),
    );
    return learnings.filter((learning) => learning !== null);
  });

  const run = Effect.fn("Dreaming.run")(function* (
    trigger: DreamRun["trigger"],
    current: Settings,
  ) {
    const now = yield* localNow;
    const coveredUntil = yield* store.coveredUntil;
    const lastRuns = yield* store.recentRuns(TRIES_PER_DAY);
    // Before the first success, the window stays where the first try started it.
    const windowStart =
      coveredUntil ?? lastRuns[0]?.windowStart ?? DateTime.formatIso(DateTime.startOf(now, "day"));
    // One thread the model always fails on would otherwise hold back every later one for good.
    const isolateFailures =
      lastRuns.length === TRIES_PER_DAY && lastRuns.every((last) => last.status === "failed");
    const settled = DateTime.formatIso(DateTime.subtract(now, { seconds: SETTLE_SECONDS }));
    const window = { start: windowStart, end: settled > windowStart ? settled : windowStart };
    const modelSelection = current.dreamingModelSelection;
    const started = {
      id: DreamRunId.make(`dream-run:${yield* random.uuidV4()}`),
      trigger,
      windowStart: window.start,
      windowEnd: window.end,
      startedAt: DateTime.formatIso(now),
    };
    // Filled in as the run goes, so a failed one still tells what it read and sent.
    const counts = {
      threadCount: 0,
      estimatedInputTokens: 0,
      rejectedCount: 0,
      clippedCount: 0,
      skippedThreadCount: 0,
    };
    let calledModel: ModelSelection | null = null;
    let knownSecrets: ReadonlyArray<string> = [];
    const facts = () => ({ ...started, ...counts, modelSelection: calledModel });

    const review = Effect.gen(function* () {
      const threads = yield* listDreamThreads(sql, window);
      if (threads.length > 0) {
        knownSecrets = yield* readKnownSecrets(current).pipe(
          Effect.provideService(SecretResolver.SecretResolver, resolver),
        );
      }
      const mask = (text: string) => maskSecrets(text, knownSecrets);
      const ledger = makeDreamLedger(knownSecrets);
      const usable = (projectId: (typeof threads)[number]["projectId"] | null) =>
        modelSelection === null ||
        resolveTextGenerationSelectionEnabled(current, projectId, modelSelection.instanceId);

      const reviewed: Array<RenderedThread> = [];
      const delivered = new Map<ThreadId, ReadonlyArray<string>>();
      for (const thread of threads) {
        const items = yield* readDreamItems(sql, thread.id, window);
        if (items.length === 0) continue;
        if (!usable(thread.projectId)) {
          counts.skippedThreadCount += 1;
          continue;
        }
        const rendered = renderThread({
          thread,
          items,
          mask,
          addSource: ledger.addSource,
        });
        if (rendered === null) continue;
        reviewed.push(rendered);
        const ids = (yield* learningsGivenTo(thread.id)).map(ledger.addLearning);
        for (const id of ids) ledger.markDelivered(id, thread.id);
        delivered.set(thread.id, ids);
        counts.threadCount += 1;
        counts.clippedCount += rendered.clippedCount;
      }

      if (
        modelSelection !== null &&
        reviewed.length === 0 &&
        counts.skippedThreadCount > 0 &&
        !usable(null)
      ) {
        return yield* providerIsOff(modelSelection.instanceId);
      }
      if (reviewed.length > 0) {
        if (modelSelection === null) {
          return yield* new DreamingUnavailableError({ reason: "no-model" });
        }
        calledModel = modelSelection;
        yield* fs.makeDirectory(cwd, { recursive: true });
        const { learnings: disabled } = yield* store.list({ status: "disabled" });
        const { learnings: archived } = yield* store.list({ status: "archived" });
        const batches = isolateFailures
          ? reviewed.flatMap((rendered) => batchThreads([rendered], MAX_TRANSCRIPT_CHARS))
          : batchThreads(reviewed, MAX_TRANSCRIPT_CHARS);
        const failed = new Set<ThreadId>();
        let answered = false;
        let failuresInARow = 0;
        for (const batch of batches) {
          // The rest of a thread that failed: it counts once, however long it is.
          if (batch.every(({ thread }) => failed.has(thread.id))) continue;
          const relevant = yield* Effect.forEach(batch, ({ thread, said }) =>
            store.rankForThread({
              projectId: thread.projectId,
              firstMessage: said,
              limit: RANKED_PER_THREAD,
            }),
          );
          // Most important first, as several threads' learnings can exceed the room. Without the
          // disabled ones in view, the model would make again what the user turned off.
          const ids = new Set([
            ...ledger.changedIds(),
            ...disabled.map(ledger.addLearning),
            ...batch.flatMap(({ thread }) => delivered.get(thread.id) ?? []),
            ...[...relevant, archived].flat().map(ledger.addLearning),
          ]);
          let room = MAX_LEARNINGS_CHARS;
          const learnings = [...ids].map(ledger.describeLearning).filter((line) => {
            room -= line.length + 1;
            return room >= 0;
          });
          const prompt = buildDreamPrompt({
            learnings,
            threads: batch.map(({ thread, lines, continued }) => ({
              title: mask(thread.title),
              project: ledger.projectId(thread.projectId),
              delivered: delivered.get(thread.id) ?? [],
              continued,
              lines,
            })),
          });
          counts.estimatedInputTokens += Math.ceil(prompt.length / 4);
          const reply = yield* Effect.result(generate({ cwd, prompt, modelSelection }));
          if (Result.isSuccess(reply)) {
            answered = true;
            failuresInARow = 0;
            ledger.review(reply.success.learnings);
            counts.rejectedCount = ledger.result().rejectedCount;
            continue;
          }
          failuresInARow += 1;
          const allFailed = !answered && failuresInARow === reviewed.length;
          if (!isolateFailures || allFailed || failuresInARow === MAX_FAILURES_IN_A_ROW) {
            return yield* reply.failure;
          }
          yield* Effect.logWarning("Dreaming skips a thread its model fails on", reply.failure);
          for (const { thread } of batch) failed.add(thread.id);
        }
        counts.threadCount -= failed.size;
        counts.skippedThreadCount += failed.size;
      }
      yield* store.applyRun({ ...facts(), operations: ledger.result().operations });
    });

    yield* review.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        const message =
          error === undefined
            ? "Dreaming stopped unexpectedly."
            : isTextGenerationError(error)
              ? error.detail
              : error.message;
        return Effect.logWarning("Dreaming run failed", error === undefined ? cause : message).pipe(
          Effect.andThen(
            store.recordFailedRun({
              ...facts(),
              error: maskSecrets(message, knownSecrets).slice(0, 500),
            }),
          ),
        );
      }),
    );
  });

  const start = Effect.fn("Dreaming.start")(function* (
    trigger: DreamRun["trigger"],
    current: Settings,
  ) {
    if (!(yield* SubscriptionRef.modify(running, (going) => [!going, true] as const))) return;
    const turnedOff = settings.subscribeChanges.pipe(
      Effect.flatMap((changes) =>
        changes.pipe(
          Stream.filter(({ dreamingEnabled }) => !dreamingEnabled),
          Stream.runHead,
        ),
      ),
      Effect.scoped,
    );
    yield* run(trigger, current).pipe(
      Effect.raceFirst(turnedOff),
      Effect.andThen(hint.invalidate),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return;
          yield* Effect.logWarning("Dreaming run could not be saved", cause);
          const nowMs = yield* Clock.currentTimeMillis;
          yield* hint.record(yield* hint.version, nowMs + HOLD_MS, nowMs);
        }),
      ),
      Effect.ensuring(SubscriptionRef.set(running, false)),
      withoutParentSpan,
      Effect.forkIn(scope),
    );
  }, Effect.uninterruptible);

  const runNow = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new DreamingUnavailableError({ reason: "internal", cause })),
    );
    if (!current.dreamingEnabled)
      return yield* new DreamingUnavailableError({ reason: "disabled" });
    if (current.dreamingModelSelection === null) {
      return yield* new DreamingUnavailableError({ reason: "no-model" });
    }
    yield* start("manual", current);
  }).pipe(Effect.withSpan("Dreaming.runNow"));

  const nextRunAt = Effect.fnUntraced(function* (
    { timeOfDay, changedAt }: Schedule,
    recentRuns: ReadonlyArray<DreamRun>,
  ) {
    return nextDreamAt({ now: yield* localNow, timeOfDay, changedAt, recentRuns });
  });

  // Every few seconds: check the settings before the store, which opens its file on first use.
  const runIfDue = Effect.gen(function* () {
    const planned = yield* SubscriptionRef.get(schedule);
    if (!planned?.enabled || (yield* SubscriptionRef.get(running))) return;
    const nowMs = yield* Clock.currentTimeMillis;
    if (yield* hint.isIdle(nowMs)) return;
    const version = yield* hint.version;
    const dueAtMs = yield* store.recentRuns(RECENT_RUNS).pipe(
      Effect.flatMap((recentRuns) => nextRunAt(planned, recentRuns)),
      Effect.map(DateTime.toEpochMillis),
      Effect.tapError(() => hint.record(version, nowMs + HOLD_MS, nowMs)),
    );
    if (dueAtMs > nowMs) return yield* hint.record(version, dueAtMs, nowMs);
    const current = yield* settings.getSettings;
    if (current.dreamingEnabled) yield* start("scheduled", current);
  });

  const status = Stream.zipLatestAll(
    SubscriptionRef.changes(running),
    store.revisions,
    SubscriptionRef.changes(schedule),
  ).pipe(
    Stream.mapEffect(
      Effect.fnUntraced(function* ([running, revision, planned]) {
        const recentRuns = yield* store.recentRuns(RECENT_RUNS);
        const next = planned?.enabled ? yield* nextRunAt(planned, recentRuns) : null;
        return {
          running,
          nextRunAt: next === null ? null : DateTime.formatIso(next),
          recentRuns: recentRuns.map(summarize),
          revision,
        };
      }),
    ),
  );

  const followSettings = Effect.fnUntraced(function* (next: Settings) {
    const planned = yield* SubscriptionRef.get(schedule);
    const { dreamingEnabled: enabled, dreamingTimeOfDay: timeOfDay } = next;
    if (planned?.enabled === enabled && planned.timeOfDay === timeOfDay) return;
    // Off, it must not even create the learnings database.
    const changedAt = enabled
      ? yield* store.scheduledSince(planned !== null).pipe(
          Effect.map(DateTime.makeUnsafe),
          Effect.catch((cause) =>
            Effect.logWarning("Dreaming could not save its schedule", cause).pipe(
              Effect.andThen(DateTime.now),
            ),
          ),
        )
      : yield* DateTime.now;
    yield* SubscriptionRef.set(schedule, { enabled, timeOfDay, changedAt });
    yield* hint.invalidate;
  });
  const changes = yield* settings.subscribeChanges;
  yield* settings.getSettings.pipe(
    Effect.flatMap(followSettings),
    Effect.catch((cause) => Effect.logWarning("Dreaming could not read its settings", cause)),
    Effect.andThen(Stream.runForEach(changes, followSettings)),
    Effect.forkScoped,
  );

  yield* scheduler.register("dreaming", runIfDue);
  return Dreaming.of({ runNow, status });
});

export const layer = Layer.effect(Dreaming, make);
