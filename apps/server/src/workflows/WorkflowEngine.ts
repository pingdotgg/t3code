// The workflow service on Effect's workflow engine. Loaded only when workflows are enabled: the
// engine's modules are not worth their load time on a server that registers none.
import * as Cause from "effect/Cause";
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine";
import * as EntityAddress from "effect/cluster/EntityAddress";
import * as EntityId from "effect/cluster/EntityId";
import * as EntityType from "effect/cluster/EntityType";
import * as MessageStorage from "effect/cluster/MessageStorage";
import * as Sharding from "effect/cluster/Sharding";
import * as Snowflake from "effect/cluster/Snowflake";
import * as SingleRunner from "effect/cluster/SingleRunner";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as DurableDeferred from "effect/workflow/DurableDeferred";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import type { PullRequestListCursors } from "@t3tools/contracts/pullRequest";
import { DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT } from "@t3tools/contracts/settings";
import {
  type WorkflowRunProgress,
  type WorkflowRunsUpdate,
  workflowQuestionKey,
} from "@t3tools/contracts/workflow";

import { checkOutput, rejectionText } from "../orchestration-v2/runOutput.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  makeSlotCorrections,
  nextScheduledRunAt,
  rezonedFixedTimeSlot,
} from "../scheduledTasks/Schedule.ts";
import { currentScheduleId } from "./triggers.ts";
import { constantTimeEquals } from "../scheduledTasks/webhookVerification.ts";
import {
  answerStamped,
  END_STEP,
  type EngineWorkflow,
  engineTag,
  engineWorkflow,
  layerDefinition,
  text,
  wakeOf,
  type Woke,
  type WorkflowDefinition,
} from "./workflow.ts";
import { issueReference, noteFor, stepReferences, subjectSet } from "./runReferences.ts";
import { forStep, KeyValues, layerKeyValues, EngineLink, layerEngineLink } from "./stepServices.ts";
import { AgentTurn, WorkflowAgents } from "./WorkflowAgents.ts";
import { answerProblem, settleTurn, TurnEnd, TurnWatch } from "./workflowAgent.ts";
import {
  answersPullRequestQuery,
  type Issue,
  isSettled,
  type PullRequest,
  type PullRequestAddress,
  type PullRequestPage,
  type PullRequestWatch,
  pullRequestReferenceOf,
  standingOf,
  plain,
  plainForge,
  unavailable,
  WorkflowForge,
} from "./WorkflowForge.ts";
import {
  hookId as hookIdOf,
  WorkflowHookBusyError,
  WorkflowInputError,
  WorkflowNotRegisteredError,
  WorkflowRunNotFoundError,
  Workflows,
} from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import { routineSpan, withoutRoutineSpans } from "@t3tools/shared/observability";

const SWEEP_EVERY = Duration.seconds(15);
const STOP_RETRY_EVERY = Duration.seconds(30);
// A remote peer may need time both to answer its probe and to start an MCP session.
const STOP_TIMEOUT = Duration.seconds(30);
// The activities of `workflowAgent.ts` that start a turn: `agent/<step>/<round>/start`, and
// `agent/<step>/<round>/correct/<correction>` for one that asks again for the result.
const AGENT_START = /^agent\/(.+)\/(\d+)\/(?:start|correct\/(\d+))$/s;
const decodeActivity = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));
const journaledSuccess = <S extends Schema.Top>(value: S) =>
  Schema.TaggedStruct("Success", { value });
const decodeStarted = Schema.decodeUnknownOption(
  Schema.TaggedStruct("WithExit", {
    exit: journaledSuccess(Schema.TaggedStruct("Complete", { exit: journaledSuccess(AgentTurn) })),
  }),
);
const STOP_CONCURRENCY = 4;
const LOOK_EVERY = Duration.minutes(1);
const LOOK_AT_MOST = 100;
const DEFAULT_SIGNAL_TTL = Duration.days(7);
const RESUME_LOOK_EVERY = Duration.millis(25);
const RESUME_LOOKS = 80;
const WATCH_SETTLE = Duration.millis(100);
// What a watcher was last sent, as text to compare against, by run and by question.
interface Sent {
  readonly runs: Map<string, string>;
  readonly questions: Map<string, { runId: string; name: string; text: string }>;
}
const END_TRIES = 5;
// How long a cancelled run's cleanup rests after each failed try before the sweep tries again.
const END_AFTER = ["5 minutes", "20 minutes", "80 minutes", "5 hours"] as const;
// An ended run's engine journal only answers replays that will not come; the run's own rows stay.
const PRUNE_AFTER = Duration.hours(1);
const PRUNE_BATCH = 100;
// Skipped runs deleted per sweep, small enough that the writer lock is never held for long.
const SKIPPED_PRUNE_BATCH = 500;
// Delivery ids that common senders put on a request and keep when they send it again.
const DELIVERY_HEADERS = [
  "x-github-delivery",
  "x-gitea-delivery",
  "x-gitlab-event-uuid",
  "linear-delivery",
  "webhook-id",
  "idempotency-key",
];
// The relay's limit for one hook, kept here too: a hook's URL can be called without the relay.
const HOOK_RUNS_PER_MINUTE = 60;
const CANCEL_WAITS = Duration.seconds(30);
const decodeTurnWatch = Schema.decodeUnknownEffect(Schema.toCodecJson(TurnWatch));
const encodeTurnEnd = Schema.encodeEffect(Schema.toCodecJson(TurnEnd));
// Times of day are the server's own, as they are for scheduled tasks.
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

const latestVersions = (definitions: ReadonlyArray<WorkflowDefinition>) => [
  ...new Map(
    definitions
      .toSorted((left, right) => left.version - right.version)
      .map((definition) => [definition.name, definition]),
  ).values(),
];

const make = Effect.fn("WorkflowEngine.make")(function* (
  registered: ReadonlyArray<readonly [WorkflowDefinition, EngineWorkflow]>,
  before: ReadonlyArray<WorkflowDefinition> | undefined,
) {
  const store = yield* WorkflowStore.WorkflowStore;
  const keyValues = yield* KeyValues;
  const link = yield* EngineLink;
  const forge = plainForge(
    Option.getOrElse(yield* Effect.serviceOption(WorkflowForge), () => unavailable),
  );
  const messages = yield* Effect.serviceOption(MessageStorage.MessageStorage);
  const sharding = yield* Effect.serviceOption(Sharding.Sharding);
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const scope = yield* Scope.Scope;
  const agents = yield* WorkflowAgents;
  const stopTurn = plain(agents.interrupt);
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const context = yield* Effect.context<WorkflowEngine.WorkflowEngine>();
  // The engine keeps 64-bit ids, which this SQLite client only reads when asked for BigInts.
  // Callers keep their own span annotations, so a user's start or cancel is not marked routine.
  const withEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
    Effect.flatMap(References.TracerSpanAnnotations, (annotations) =>
      effect.pipe(
        Effect.provideService(References.TracerSpanAnnotations, annotations),
        Effect.provideContext(context),
        Effect.provideService(SqlClient.SafeIntegers, true),
      ),
    );
  const byTag = new Map(registered.map(([, engine]) => [engine._tag, engine] as const));
  const definitionByTag = new Map(
    registered.map(([definition]) => [engineTag(definition), definition] as const),
  );
  // Only versions with an `onEnd` have anything to clean up once cancelled.
  const endTags = [...definitionByTag]
    .filter(([, definition]) => definition.onEnd !== undefined)
    .map(([tag]) => tag);
  const latest = (name: string) =>
    registered
      .filter(([definition]) => definition.name === name)
      .toSorted(([left], [right]) => right.version - left.version)[0];

  /** When the sweep resumes a paused run; undefined once it has used up its tries. */
  const resumesAt = (row: WorkflowStore.RunSummaryRow) => {
    if (row.status !== "paused" || Number(row.held) === 1) return undefined;
    const rest = definitionByTag.get(row.engine_tag)?.resumeAfter[Number(row.pauses) - 1];
    if (rest === undefined) return undefined;
    const due = DateTime.addDuration(DateTime.makeUnsafe(row.updated_at), rest);
    return Number.isNaN(DateTime.toDateUtc(due).getTime()) ? undefined : due;
  };
  const toRun = (row: WorkflowStore.RunSummaryRow): WorkflowStore.WorkflowRun => {
    const resumes = resumesAt(row);
    return toRunAt(row, resumes === undefined ? null : DateTime.formatIso(resumes));
  };
  const toRunAt = (
    row: WorkflowStore.RunSummaryRow,
    resumes: string | null,
  ): WorkflowStore.WorkflowRun => ({
    runId: row.run_id,
    workflow: row.workflow,
    version: Number(row.version),
    title: row.title,
    status: row.status,
    detail: row.detail,
    result: row.result_json === null ? null : WorkflowStore.jsonValue(row.result_json),
    pauses: Number(row.pauses),
    retired: row.ended_at === null && !byTag.has(row.engine_tag),
    resumesAt: resumes,
    parentRunId: row.parent_run_id,
    parentStep: row.parent_wait,
    // Left out of a run with none: most have none, and every run is in each whole list sent.
    ...(row.tags_json === "[]"
      ? {}
      : { tags: WorkflowStore.jsonValue(row.tags_json) as ReadonlyArray<string> }),
    ...(row.subject_json === null ? {} : { subject: WorkflowStore.subjectOf(row.subject_json) }),
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
  });
  const requireRun = Effect.fn("WorkflowEngine.requireRun")(function* (runId: string) {
    const row = yield* store.run(runId);
    if (row === undefined) return yield* new WorkflowRunNotFoundError({ runId });
    return row;
  });
  const send = (wait: WorkflowStore.WaitRow, value: typeof Woke.Type) =>
    withEngine(
      DurableDeferred.succeed(wakeOf(wait.name), {
        token: wait.token as DurableDeferred.Token,
        value,
      }),
    );
  // Runs being resumed now: ref-counted so overlapping resumes and pool handoffs
  // keep the sweep from taking a resuming run for paused.
  const resuming = new Map<string, number>();
  const holdResuming = (runId: string) => {
    resuming.set(runId, (resuming.get(runId) ?? 0) + 1);
  };
  const releaseResuming = (runId: string) => {
    const remaining = (resuming.get(runId) ?? 0) - 1;
    if (remaining <= 0) resuming.delete(runId);
    else resuming.set(runId, remaining);
  };
  // The engine would replay a paused run for the wake and run its failed step again unasked. The
  // claim keeps the value, and the resume sends it.
  const wake = Effect.fnUntraced(function* (wait: WorkflowStore.WaitRow, value: typeof Woke.Type) {
    if (resuming.has(wait.run_id)) return;
    const run = yield* store.run(wait.run_id);
    if (run?.status === "paused") return;
    // A retired run has no engine to wake, and trying would fail the whole sweep. The claim keeps
    // the value, and the sweep sends it once the run's version is restored.
    if (run !== undefined && !byTag.has(run.engine_tag)) return;
    // Resumed, but held back until it has its places again: the resume sends the wake.
    if (yield* store.placesReturning(wait.run_id)) return;
    yield* send(wait, value);
  });

  const wakeClaimed = Effect.fnUntraced(function* (runId: string) {
    for (const wait of yield* store.waitsClaimed(runId)) {
      yield* wake(wait, WorkflowStore.jsonValue(wait.woke_json ?? "null") as typeof Woke.Type);
    }
  });

  // Agent turns being watched now, by run and wait. The fibers live in the engine's scope, so a
  // reload stops them at once and the next engine picks the turns up from their open waits.
  const watchingTurns = new Set<string>();
  const seeTurn = Effect.fn("WorkflowEngine.seeTurn")(function* (wait: WorkflowStore.WaitRow) {
    const id = `${wait.run_id}/${wait.name}`;
    // Taken before the first yield: the wait's own step and the sweep can both ask at once.
    if (watchingTurns.has(id)) return;
    watchingTurns.add(id);
    const watch = yield* decodeTurnWatch(WorkflowStore.jsonValue(wait.watch_json ?? "null")).pipe(
      Effect.option,
    );
    if (Option.isNone(watch)) {
      watchingTurns.delete(id);
      return;
    }
    yield* settleTurn(watch.value).pipe(
      Effect.flatMap(encodeTurnEnd),
      Effect.catch((error) => encodeTurnEnd({ lost: text(error) })),
      Effect.flatMap(
        Effect.fnUntraced(function* (end) {
          const woke = { expired: false, value: end as Schema.Json };
          if (yield* store.waitSignalled(wait.run_id, wait.name, woke)) yield* wake(wait, woke);
        }),
      ),
      Effect.provideService(WorkflowAgents, agents),
      Effect.provideContext(stepReferences(store, wait.run_id, watch.value.agent.step)),
      Effect.provideService(SqlClient.SafeIntegers, false),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("A workflow could not see an agent's turn through", cause).pipe(
              Effect.annotateLogs({ wait: id }),
            ),
      ),
      Effect.ensuring(Effect.sync(() => watchingTurns.delete(id))),
      Effect.forkIn(scope),
    );
  });
  const watchTurn = Effect.fn("WorkflowEngine.watchTurn")(function* (runId: string, name: string) {
    const wait = yield* store.waitAt({ runId, wait: name });
    if (wait !== undefined) yield* seeTurn(wait);
  });

  // A start cut off between its row and the engine left a run nothing executes. Executing one
  // the engine has is a no-op.
  const dispatch = (row: WorkflowStore.RunRow) => {
    const engine = byTag.get(row.engine_tag);
    if (engine === undefined || row.input_json === null) return Effect.void;
    return withEngine(
      engine.execute(
        { idempotencyKey: row.idempotency_key, input: WorkflowStore.jsonValue(row.input_json) },
        { discard: true },
      ),
    );
  };
  const dispatched = new Set<string>();
  const handingOver = new Map<string, Deferred.Deferred<void>>();
  // A cancel's interrupt finds nothing the engine has not got yet, so a cancel waits for a
  // hand-off in flight, and a run being cancelled or ended since its row was read is not handed
  // over. Checked and marked with no yield between, as `cancelRun` marks and checks.
  const handOver = Effect.fn("WorkflowEngine.handOver")(function* <E, R>(
    runId: string,
    execute: Effect.Effect<unknown, E, R>,
  ) {
    return yield* Effect.uninterruptibleMask((restore) => {
      if (cancelling.has(runId) || handingOver.has(runId)) return Effect.succeed(false);
      const handedOver = Deferred.makeUnsafe<void>();
      handingOver.set(runId, handedOver);
      return restore(
        Effect.gen(function* () {
          const now = yield* store.run(runId);
          if (now === undefined || now.ended_at !== null) return false;
          yield* execute;
          return true;
        }),
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            handingOver.delete(runId);
            return Deferred.succeed(handedOver, undefined);
          }),
        ),
      );
    });
  });

  const start: Workflows["Service"]["start"] = Effect.fn("Workflows.start")(
    function* (name, input, options) {
      // A parent written against one version of a child must not get another one's payload.
      const found =
        options.version === undefined
          ? latest(name)
          : registered.find(
              ([candidate]) => candidate.name === name && candidate.version === options.version,
            );
      if (found === undefined) {
        return yield* new WorkflowNotRegisteredError({
          workflow: name,
          ...(options.version === undefined ? {} : { version: options.version }),
        });
      }
      const [definition, engine] = found;
      // A retry may be the first to reach the engine. Only the saved run says what to execute.
      const reuse = Effect.fnUntraced(function* (earlier: WorkflowStore.RunRow) {
        if (
          options.parent !== undefined &&
          (earlier.parent_run_id !== options.parent.runId ||
            earlier.parent_wait !== options.parent.wait)
        ) {
          return yield* new WorkflowInputError({
            problem: `Run ${earlier.run_id} of ${name} was started by something else under this key, so it cannot be invoked. Give the invoke a key of its own.`,
          });
        }
        // An ended run's journal may be pruned, so executing it again would start the work over.
        if (earlier.ended_at === null) yield* handOver(earlier.run_id, dispatch(earlier));
        return { runId: earlier.run_id };
      });
      const earlier = yield* store.runByKey(name, options.idempotencyKey);
      if (earlier !== undefined) return yield* reuse(earlier);
      // A pruned run has no row to answer with, and its work must not start again.
      const pruned = () =>
        new WorkflowInputError({
          problem: `The run of ${name} under this key was skipped and has since been deleted, so it is not started again. Give the start a key of its own.`,
        });
      if (yield* store.runPruned(name, options.idempotencyKey)) return yield* pruned();
      const payloadCodec = Schema.toCodecJson(definition.payload);
      const encode = Schema.encodeUnknownEffect(payloadCodec);
      const encoded = yield* encode(input).pipe(
        Effect.mapError(
          (error) =>
            new WorkflowInputError({
              problem: `The payload does not fit workflow ${name}: ${text(error)}`,
            }),
        ),
      );
      const payload = { idempotencyKey: options.idempotencyKey, input: encoded as Schema.Json };
      // The row is written first, with who waits for it: the run's own first step writes the same
      // row without that, and whichever write lands first is the one that stays.
      const runId = yield* engine.executionId(payload);
      const inserted = yield* store.runStarted({
        runId,
        workflow: definition.name,
        version: definition.version,
        engineTag: engineTag(definition),
        idempotencyKey: options.idempotencyKey,
        input: payload.input,
        parent: options.parent,
      });
      if (!inserted) {
        // Two starts of the same version and key have the same run id, even with different inputs.
        const holder = yield* store.runByKey(name, options.idempotencyKey);
        if (holder === undefined) return yield* pruned();
        return yield* reuse(holder);
      }
      if (options.subject !== undefined) yield* subjectSet(store, runId, options.subject);
      yield* handOver(runId, withEngine(engine.execute(payload, { discard: true })));
      return { runId };
    },
  );

  const latestDefinitions = [...new Set(registered.map(([definition]) => definition.name))].map(
    (name) => latest(name)![0],
  );
  // A daily schedule saved under an id that followed its spelling keeps that id, for its next
  // time and for the keys of its runs: a time it has started is then not started again.
  const savedIds = yield* store.triggerIds;
  const stateId = (
    definition: WorkflowDefinition,
    trigger: Exclude<WorkflowDefinition["triggers"][number], { readonly kind: "webhook" }>,
  ) => {
    const prefix = `${definition.name}/`;
    const id = `${prefix}${trigger.id}`;
    if (trigger.kind !== "schedule" || savedIds.includes(id)) return id;
    const earlier = savedIds
      .filter(
        (saved) =>
          saved.startsWith(prefix) && currentScheduleId(saved.slice(prefix.length)) === trigger.id,
      )
      .toSorted();
    return earlier[0] ?? id;
  };
  const stateIds = (definitions: ReadonlyArray<WorkflowDefinition>) =>
    definitions.flatMap((definition) =>
      definition.triggers.flatMap((trigger) =>
        trigger.kind === "webhook" ? [] : [stateId(definition, trigger)],
      ),
    );
  // A schedule taken out and put back is new again: its first run is one interval away. While a
  // file is missing, a saved trigger may be its own, so only what ran before is known to be out.
  if (before === undefined) {
    yield* store.triggersKeep(new Set(stateIds(latestDefinitions)));
  } else if (before.length > 0) {
    const out = new Set(stateIds(latestVersions(before)));
    for (const id of stateIds(latestDefinitions)) out.delete(id);
    if (out.size > 0) yield* store.triggersKeep(new Set(savedIds.filter((id) => !out.has(id))));
  }
  const unrepresentableSchedules = new Set<string>();
  const slotCorrections = makeSlotCorrections();
  let schedulesSweptAt: DateTime.DateTime | undefined;
  /** Start what each schedule is due for, once, however long ago that was. */
  const fireSchedules = Effect.gen(function* () {
    const now = yield* localNow;
    slotCorrections.observe(DateTime.toEpochMillis(now));
    for (const definition of latestDefinitions) {
      for (const trigger of definition.triggers) {
        if (trigger.kind !== "schedule") continue;
        const id = stateId(definition, trigger);
        const due = yield* store.triggerNext(id);
        let intervalDueAt: DateTime.DateTime | undefined;
        let nextAfter: DateTime.DateTime = now;
        if (due !== undefined) {
          const dueAt = DateTime.makeUnsafe(due);
          const corrected = slotCorrections.correct(
            id,
            trigger.schedule,
            dueAt,
            now,
            schedulesSweptAt,
          );
          if (corrected !== null) {
            yield* store.triggerSet(id, DateTime.formatIso(corrected));
            continue;
          }
          const rezoned = rezonedFixedTimeSlot(trigger.schedule, dueAt, now);
          if (rezoned !== null) {
            // A crash can leave a time saved whose run has started: its new time is that same run.
            if (!(yield* store.runSeen(definition.name, `trigger:${id}:${due}`))) {
              yield* store.triggerSet(id, DateTime.formatIso(rezoned));
              continue;
            }
            nextAfter = rezoned;
          }
          if (DateTime.isLessThan(now, dueAt)) continue;
          const missed = isMissedFixedTimeRun(trigger.schedule, dueAt, now);
          // A missed daily time does not skip a later one the server is back in time for.
          const slot = missed ? currentFixedTimeSlot(trigger.schedule, now) : dueAt;
          if (slot !== null) {
            const scheduledAt = missed ? DateTime.formatIso(slot) : due;
            // The key is the time it was due, so a crash before the next line starts no second run.
            const started = yield* start(
              definition.name,
              { scheduledAt },
              { idempotencyKey: `trigger:${id}:${scheduledAt}` },
            ).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.as(
                  Effect.logWarning("A scheduled workflow run did not start", {
                    trigger: id,
                    error,
                  }),
                  false,
                ),
              ),
            );
            // Not moved past a time it has not started: the next sweep tries that one again.
            if (!started) continue;
          }
          if (!missed) intervalDueAt = dueAt;
        }
        const next = nextScheduledRunAt(trigger.schedule, nextAfter, intervalDueAt);
        if (next === null) continue;
        const nextAt = DateTime.toDateUtc(next);
        if (Number.isNaN(nextAt.getTime())) {
          if (!unrepresentableSchedules.has(id)) {
            unrepresentableSchedules.add(id);
            yield* Effect.logWarning("A scheduled workflow's next run time is out of range", {
              trigger: id,
            });
          }
          continue;
        }
        yield* store.triggerSet(id, nextAt.toISOString());
      }
    }
    schedulesSweptAt = now;
  }).pipe(Effect.withSpan("Workflows.fireSchedules"));

  // Trackers and hosts count requests, and nothing here is in that much of a hurry.
  const lookedAt = new Map<string, number>();
  // Said once per engine: the same item is in every look until newer ones push it out.
  const turnedDown = new Set<string>();
  const millisOf = (at: string) =>
    Option.match(DateTime.make(at), { onNone: () => undefined, onSome: DateTime.toEpochMillis });
  const openedPoll = yield* Semaphore.make(1);
  /**
   * Pull request listings put the most recently updated first, so a new one can sit behind any
   * number of older ones updated since. One is never updated before it was created. A page merges
   * repositories each listed on its own, so read on until every repository on the page has a row
   * last updated before the mark, and every one opened since has been read.
   */
  const pullRequestsUpdatedSince = Effect.fnUntraced(function* (
    trigger: { readonly project: string; readonly query?: string | undefined },
    sinceMillis: number,
  ) {
    const read: Array<PullRequest> = [];
    const excludedByQuery = new Set<PullRequest>();
    let cursors: PullRequestListCursors | undefined;
    let incomplete = false;
    do {
      const page: PullRequestPage = yield* forge.pullRequests.listPage({
        project: trigger.project,
        state: "all",
        limit: LOOK_AT_MOST,
        query: trigger.query,
        cursors,
      });
      read.push(...page.entries);
      // Nonmatches still count for paging and for advancing the trigger's mark.
      const matches = answersPullRequestQuery(page.localSearchHosts, trigger.query);
      incomplete ||= page.incomplete;
      const oldestByRepository = new Map<string, number>();
      for (const entry of page.entries) {
        if (!matches(entry)) excludedByQuery.add(entry);
        const key = `${entry.host}\n${entry.repository}`;
        const updated = millisOf(entry.updatedAt) ?? Number.POSITIVE_INFINITY;
        oldestByRepository.set(key, Math.min(oldestByRepository.get(key) ?? updated, updated));
      }
      const readOn = [...oldestByRepository.values()].some((oldest) => oldest >= sinceMillis);
      cursors = readOn ? page.cursors : undefined;
    } while (cursors !== undefined);
    return { entries: read, incomplete, excludedByQuery };
  });

  /**
   * Start a run for each issue or pull request opened since the trigger last looked. The first
   * look only notes the time, so a workflow never starts on everything that was already there.
   */
  const fireOpened = Effect.gen(function* () {
    const now = yield* DateTime.now;
    for (const definition of latestDefinitions) {
      for (const trigger of definition.triggers) {
        if (trigger.kind !== "issues" && trigger.kind !== "pullRequests") continue;
        const id = stateId(definition, trigger);
        const since = yield* store.triggerNext(id);
        if (since === undefined) {
          yield* store.triggerSet(id, DateTime.formatIso(now));
          continue;
        }
        const last = lookedAt.get(id);
        const at = DateTime.toEpochMillis(now);
        if (last !== undefined && at - last < Duration.toMillis(LOOK_EVERY)) continue;
        lookedAt.set(id, at);
        const sinceMillis = millisOf(since) ?? at;
        const found =
          trigger.kind === "issues"
            ? forge.issues.listPage({
                project: trigger.project,
                // Closed ones too: an item can open and close between two looks.
                state: "all",
                sort: "created",
                limit: LOOK_AT_MOST,
                labels: trigger.labels,
                query: trigger.query,
              })
            : pullRequestsUpdatedSince(trigger, sinceMillis);
        yield* found.pipe(
          Effect.flatMap(
            Effect.fnUntraced(function* ({
              entries,
              incomplete,
              excludedByQuery,
            }: {
              entries: ReadonlyArray<Issue | PullRequest>;
              incomplete: boolean;
              excludedByQuery?: ReadonlySet<Issue | PullRequest>;
            }) {
              // From the mark on, not after it: two items can share a moment. As times, since a
              // host writes them in its own format and the mark is ours.
              const fresh = entries
                .flatMap((entry) => {
                  const created = millisOf(entry.createdAt);
                  return created === undefined || created < sinceMillis ? [] : [{ entry, created }];
                })
                .toSorted((a, b) => a.created - b.created);
              if (
                trigger.kind === "issues" &&
                entries.length >= LOOK_AT_MOST &&
                fresh.length === entries.length
              ) {
                yield* Effect.logWarning(
                  "More new items than one look reads; older ones among them start no run",
                  { trigger: id, read: entries.length },
                );
              }
              for (const { entry, created } of fresh) {
                // The key is the address, so an issue seen twice is still one run. One the
                // workflow turns down is passed over, so it does not hold back the ones after it.
                const key = `trigger:${id}:${entry.url}`;
                if (
                  !excludedByQuery?.has(entry) &&
                  !turnedDown.has(key) &&
                  !(yield* store.runSeen(definition.name, key))
                ) {
                  yield* start(definition.name, entry, { idempotencyKey: key }).pipe(
                    // What started the run is the first thing it touched.
                    Effect.flatMap(({ runId }) =>
                      noteFor(
                        store,
                        runId,
                        null,
                        "tracker" in entry
                          ? issueReference(entry, entry)
                          : pullRequestReferenceOf(entry, entry),
                      ),
                    ),
                    Effect.catchTags({
                      WorkflowInputError: (error) =>
                        Effect.andThen(
                          Effect.sync(() => turnedDown.add(key)),
                          Effect.logWarning("A workflow turned down an item it was started on", {
                            trigger: id,
                            item: entry.url,
                            error,
                          }),
                        ),
                    }),
                  );
                }
                // A failed repository or tracker scope read may hide an earlier opening until the next poll.
                if (!incomplete)
                  yield* store.triggerSet(id, DateTime.formatIso(DateTime.makeUnsafe(created)));
              }
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("A workflow could not look for new work", { trigger: id, error }),
          ),
        );
      }
    }
  }).pipe(openedPoll.withPermits(1), Effect.withSpan("Workflows.fireOpened"));

  const noChecksSince = new Map<string, number>();
  /** End each wait on a pull request that has got where the wait wanted it. */
  const fireWatches = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const wait of yield* store.watches) {
      const watched = WorkflowStore.jsonValue(wait.watch_json ?? "null");
      // An agent's turn is watched by a fiber of its own, started again here after a reload.
      if (typeof watched === "object" && watched !== null && "agent" in watched) {
        yield* seeTurn(wait);
        continue;
      }
      const id = `watch:${wait.run_id}/${wait.name}`;
      const last = lookedAt.get(id);
      if (last !== undefined && now - last < Duration.toMillis(LOOK_EVERY)) continue;
      lookedAt.set(id, now);
      const watch = watched as unknown as PullRequestWatch;
      yield* forge.pullRequests.read(watch.pullRequest as PullRequestAddress).pipe(
        // Each look keeps where the pull request stands on the wait's own step.
        Effect.provideContext(stepReferences(store, wait.run_id, wait.name)),
        Effect.flatMap(
          Effect.fnUntraced(function* (detail) {
            const standing = standingOf(detail);
            // How long the host has listed no checks, not how long the wait is open: a push can
            // clear the list for a moment in the middle of a long wait.
            if (standing.checks !== "none") noChecksSince.delete(id);
            else if (!noChecksSince.has(id)) noChecksSince.set(id, now);
            const without = now - (noChecksSince.get(id) ?? now);
            if (!isSettled(watch.until, standing, without)) return;
            const woke = { expired: false, value: standing };
            if (!(yield* store.waitSignalled(wait.run_id, wait.name, woke))) return;
            lookedAt.delete(id);
            noChecksSince.delete(id);
            yield* wake(wait, woke);
          }),
        ),
        // The wait's own timeout is what ends a wait on something that cannot be read.
        Effect.catch((error) =>
          Effect.logWarning("A workflow could not look at a pull request", { wait: id, error }),
        ),
      );
    }
  }).pipe(Effect.withSpan("Workflows.fireWatches"));

  const hooks = yield* Effect.forEach(
    latestDefinitions.flatMap((definition) =>
      definition.triggers.flatMap((trigger) =>
        trigger.kind === "webhook" ? [{ definition, trigger }] : [],
      ),
    ),
    Effect.fnUntraced(function* ({ definition, trigger }) {
      const hookId = hookIdOf(definition.name, trigger.name);
      const token = yield* store.hookToken(hookId, yield* random.uuidV4());
      return {
        hookId,
        token,
        trigger,
        workflow: definition.name,
        name: trigger.name,
        path: `/api/hooks/${encodeURIComponent(hookId)}/${token}`,
      };
    }),
  );
  const hookStarts = new Map<string, ReadonlyArray<number>>();
  const deliver: Workflows["Service"]["deliver"] = Effect.fn("Workflows.deliver")(
    function* (delivery) {
      const hook = hooks.find((candidate) => candidate.hookId === delivery.hookId);
      // A wrong token reads the same as an unknown hook, so the URL does not say which exist.
      const known =
        hook !== undefined &&
        (yield* constantTimeEquals(delivery.token, hook.token).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.orElseSucceed(() => false),
        ));
      if (!known) return Option.none();
      const authored = yield* Effect.try({
        try: () => hook.trigger.key?.(delivery.request),
        catch: (error) =>
          new WorkflowInputError({
            problem: `The key of hook ${hook.name} could not be read from the request: ${text(error)}`,
          }),
      });
      // A sender's own delivery id is kept on its retry, so the retry is the same run.
      const sent = DELIVERY_HEADERS.find((header) => delivery.request.headers[header]);
      const key =
        authored ??
        (sent === undefined ? undefined : `${sent}:${delivery.request.headers[sent]}`) ??
        delivery.deliveryId ??
        (yield* random.uuidV4());
      const idempotencyKey = `hook:${hook.hookId}:${key}`;
      // A retry of a run that exists starts nothing, so it takes none of the minute.
      if (!(yield* store.runSeen(hook.workflow, idempotencyKey))) {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const recent = (hookStarts.get(hook.hookId) ?? []).filter((at) => now - at < 60_000);
        if (recent.length >= HOOK_RUNS_PER_MINUTE) {
          return yield* new WorkflowHookBusyError({ hook: hook.name });
        }
        hookStarts.set(hook.hookId, [...recent, now]);
      }
      return Option.some(yield* start(hook.workflow, delivery.request, { idempotencyKey }));
    },
  );

  // A place given to a queued step wakes its wait. A place given back to a resumed run, once it
  // has all it gave up, resumes it, apart from whatever handed the place out.
  const placeWake = (runId: string, name: string) =>
    Effect.ignore(
      signalWait({ runId, wait: name }, null, { id: `place:${runId}/${name}` }, "grant"),
    );
  // Typed, as it and the resume it starts refer to each other.
  const placesTaken: (given: ReadonlyArray<WorkflowStore.PlaceRow>) => Effect.Effect<void> =
    Effect.fnUntraced(function* (given) {
      // Several of one run's places can come back at once; the run is resumed once.
      const resumed = new Set<string>();
      for (const place of given) {
        if (place.state === "queued") {
          yield* placeWake(place.run_id, place.name);
          continue;
        }
        if (resumed.has(place.run_id)) continue;
        if (yield* store.placesReturning(place.run_id)) continue;
        resumed.add(place.run_id);
        yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            holdResuming(place.run_id);
            yield* restore(store.runResumed(place.run_id));
            yield* Effect.forkIn(
              Effect.ignore(resumeRun(place.run_id)).pipe(
                Effect.ensuring(Effect.sync(() => releaseResuming(place.run_id))),
                // This hold outlived the resume's own read of claimed waits.
                Effect.andThen(Effect.ignore(wakeClaimed(place.run_id))),
              ),
              scope,
            );
          }).pipe(Effect.onError(() => Effect.sync(() => releaseResuming(place.run_id)))),
        );
      }
    });
  const placesFreed: Effect.Effect<void> = Effect.flatMap(store.placesGiven, (given) =>
    placesTaken(given),
  );

  /** With `pause`, the sweep's own resume, which only resumes that pause and not a later one. */
  const resumeRun = Effect.fn("WorkflowEngine.resumeRun")(function* (
    runId: string,
    pause?: WorkflowStore.RunRow,
  ) {
    const row = yield* requireRun(runId);
    const engine = byTag.get(row.engine_tag);
    if (engine === undefined) {
      return yield* new WorkflowNotRegisteredError({ workflow: row.engine_tag });
    }
    if (row.ended_at !== null) return;
    holdResuming(runId);
    const resumed = yield* Effect.gen(function* () {
      // Marked first: once the engine is resumed, the step may fail again and pause the run, and
      // that must be the last word. A crash in between leaves `running`, which the sweep corrects.
      if (row.status === "paused") {
        const unpaused = yield* store.runUnpaused(
          runId,
          pause === undefined
            ? undefined
            : { pauses: Number(pause.pauses), updatedAt: pause.updated_at },
        );
        if (!unpaused && pause !== undefined) return false;
      }
      // The places its pause gave up come back first, in its old turn.
      if (yield* store.placesBack(runId)) {
        yield* placesFreed;
        return "queued" as const;
      }
      if (yield* store.placesReturning(runId)) {
        yield* placesFreed;
        return "queued" as const;
      }
      // The step marks its run paused from inside the engine, a moment before the engine records
      // the failure. Resuming in that moment would do nothing, so the record is waited for.
      yield* withEngine(engine.poll(runId)).pipe(
        Effect.repeat({
          until: (result) => Option.isSome(result) && result.value._tag === "Suspended",
          schedule: Schedule.spaced(RESUME_LOOK_EVERY),
          times: RESUME_LOOKS,
        }),
      );
      yield* withEngine(engine.resume(runId));
      yield* store.runUnheld(runId);
      return true;
    }).pipe(Effect.ensuring(Effect.sync(() => releaseResuming(runId))));
    if (resumed === "queued" || !resumed) return;
    // Read once `resuming` is clear, so a wake held back meanwhile is among them.
    for (const wait of yield* store.waitsClaimed(runId)) {
      yield* send(wait, WorkflowStore.jsonValue(wait.woke_json ?? "null") as typeof Woke.Type);
    }
  });
  const resume: Workflows["Service"]["resume"] = (runId) => resumeRun(runId);

  /** A run the engine holds as failed while its row says it goes on: paused, after all. */
  const reconcile = Effect.fn("WorkflowEngine.reconcile")(function* (row: WorkflowStore.RunRow) {
    if (resuming.has(row.run_id)) return;
    const engine = byTag.get(row.engine_tag);
    if (engine === undefined) return;
    // Resumed already, and held back until it has its places again or its engine is resumed.
    if (yield* store.placesPending(row.run_id)) return;
    const result = yield* withEngine(engine.poll(row.run_id));
    if (resuming.has(row.run_id)) return;
    // No result may be a start cut off before the engine got it: once a process is enough,
    // but a dispatch that failed is tried again by the next sweep.
    if (Option.isNone(result) && !dispatched.has(row.run_id)) {
      if (yield* handOver(row.run_id, dispatch(row))) dispatched.add(row.run_id);
      return;
    }
    if (Option.isNone(result) || result.value._tag !== "Suspended") return;
    if (result.value.failed !== true) return;
    if (resuming.has(row.run_id) || (yield* store.placesPending(row.run_id))) return;
    const cause = result.value.cause;
    // Held as it was: a run that waited for a person still does.
    const paused = yield* store.runPaused(
      row.run_id,
      cause === undefined ? "A step failed." : text(Cause.squash(cause)),
      undefined,
      {
        pauses: Number(row.pauses),
        updatedAt: row.updated_at,
        held: Number(row.held),
        status: row.status,
      },
    );
    if (paused) yield* placesFreed;
  });

  // A cancelled run's body is gone, so its `onEnd` runs here, outside the engine. The sweep asks
  // again after a failure or a restart, and `ending` keeps the two from running it at once.
  const ending = new Set<string>();
  const endCancelled = Effect.fn("WorkflowEngine.endCancelled")(function* (
    row: WorkflowStore.RunRow,
    first = false,
  ) {
    const definition = definitionByTag.get(row.engine_tag);
    if (definition?.onEnd === undefined || ending.has(row.run_id)) return;
    const onEnd = definition.onEnd;
    ending.add(row.run_id);
    yield* Effect.gen(function* () {
      // A step still running would race the cleanup: a machine deleted before it is made.
      yield* link.inFlight.settled(row.run_id);
      // The body may have run its own `onEnd` just as the run was cancelled: once is enough.
      const steps = yield* store.steps(row.run_id);
      if (
        steps.some((step) => step.name === END_STEP && step.status === "completed") ||
        !(yield* store.cancelStopReady(row.run_id))
      ) {
        return;
      }
      // The cancel's own try counts as the first. Tries the body made at its `onEnd`, before it
      // paused or while the cancel waited, are not this cleanup's.
      if (first) yield* store.stepTriesReset(row.run_id, END_STEP);
      const payloadCodec = Schema.toCodecJson(definition.payload);
      const decode = Schema.decodeEffect(payloadCodec);
      const cleanup = decode(
        row.input_json === null ? null : WorkflowStore.jsonValue(row.input_json),
      ).pipe(
        Effect.flatMap((input) =>
          withoutRoutineSpans(
            onEnd(input as never, {
              id: row.run_id,
              outcome: "cancelled",
              reason: row.detail ?? undefined,
            }),
          ),
        ),
        Effect.provideContext(forStep(store, keyValues, link, forge, row.run_id, END_STEP)),
        // The sweep that runs it reads the engine's BigInts; the cleanup's own code must not.
        Effect.provideService(SqlClient.SafeIntegers, false),
        Effect.matchCauseEffect({
          onSuccess: () => store.stepEnded(row.run_id, END_STEP, "completed", null),
          onFailure: (cause) =>
            store.stepEnded(row.run_id, END_STEP, "failed", text(Cause.squash(cause))),
        }),
      );
      // A shutdown or a definitions reload cuts the cleanup off without a failure. That start is
      // given back, or a few restarts mid-cleanup would use up its tries and leave it running.
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.andThen(
          store.stepStarted(row.run_id, END_STEP, "step"),
          restore(cleanup).pipe(Effect.onInterrupt(() => store.stepCutOff(row.run_id, END_STEP))),
        ),
      );
    }).pipe(Effect.ensuring(Effect.sync(() => ending.delete(row.run_id))));
  });

  const journalAddress = (
    router: Sharding.Sharding["Service"],
    entityType: string,
    runId: string,
  ) => {
    const entityId = EntityId.make(runId);
    return EntityAddress.make({
      shardId: router.getShardId(entityId, "default"),
      entityType: EntityType.make(entityType),
      entityId,
    });
  };

  const prune = Effect.fn("WorkflowEngine.prune")(function* (at: DateTime.Utc) {
    if (Option.isNone(messages) || Option.isNone(sharding)) return;
    const before = DateTime.formatIso(DateTime.subtractDuration(at, PRUNE_AFTER));
    for (const row of yield* store.prunable(before, PRUNE_BATCH)) {
      // Its sleeps are entities of their own under the same id.
      yield* Effect.forEach(
        [`Workflow/${row.engine_tag}`, "Workflow/-/DurableClock"],
        (type) => messages.value.clearAddress(journalAddress(sharding.value, type, row.run_id)),
        { discard: true },
      ).pipe(
        Effect.andThen(store.enginePruned(row.run_id)),
        // Left unmarked, so the next sweep tries it again.
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not prune a workflow run's engine journal", cause),
        ),
      );
    }
    const kept = yield* Option.match(settings, {
      onNone: () => Effect.succeed(DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT),
      onSome: (service) =>
        service.getSettings.pipe(
          Effect.map((current) => current.workflowSkippedRunsKept),
          Effect.orElseSucceed(() => DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT),
        ),
    });
    yield* store.pruneSkipped(kept, SKIPPED_PRUNE_BATCH);
  });

  const sweep: Workflows["Service"]["sweep"] = Effect.gen(function* () {
    for (const wait of yield* store.waitsPastDeadline) {
      const woke = { expired: true, value: null };
      if (yield* store.waitSignalled(wait.run_id, wait.name, woke)) yield* wake(wait, woke);
    }
    // A claim whose wake a crash swallowed: the wake is made again. Waking twice is harmless.
    for (const wait of yield* store.waitsToWake) {
      if (wait.woke_json === null) continue;
      yield* wake(wait, WorkflowStore.jsonValue(wait.woke_json) as typeof Woke.Type);
    }
    // Places a pause or an end gave back, and places whose wake a crash swallowed.
    yield* placesFreed;
    // A run being resumed now has its places back already and is not resumed twice.
    const unwoken = yield* store.placesUnwoken;
    yield* placesTaken(unwoken.filter((place) => !resuming.has(place.run_id)));
    // A cancel that was cut short before it reached what the run had invoked.
    for (const child of yield* store.orphans) {
      yield* cancelRun(child, "the run that invoked it was cancelled", false);
    }
    // A run that ended without its parent hearing of it. Telling twice is harmless.
    for (const child of yield* store.untold) yield* ended(child.run_id);
    yield* store.mailExpire;
    yield* fireSchedules;
    yield* fireOpened;
    yield* fireWatches;
    const at = yield* DateTime.now;
    // A run with a step still going is ended by its cancel, which waits for that step.
    for (const row of yield* store.runsToEnd(END_STEP, END_TRIES, endTags)) {
      const rest = END_AFTER[Number(row.end_attempts ?? 0) - 1];
      if (row.end_ended_at !== null && rest !== undefined) {
        const due = DateTime.addDuration(
          DateTime.makeUnsafe(row.end_ended_at),
          Duration.fromInputUnsafe(rest),
        );
        if (DateTime.isLessThan(at, due)) continue;
      }
      if (!cancelling.has(row.run_id) && !link.inFlight.busy(row.run_id)) {
        // Forked: a cleanup can wait minutes, and the sweep delivers every other run's timeouts.
        yield* Effect.forkIn(
          endCancelled(row).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not clean up a cancelled workflow run", cause),
            ),
          ),
          scope,
        );
      }
    }
    const possiblyEnded = new Set(dispatched);
    for (const status of ["running", "waiting", "paused"] as const) {
      for (const row of yield* store.everyRun(status)) {
        possiblyEnded.delete(row.run_id);
        if (status !== "paused") {
          yield* reconcile(row);
          continue;
        }
        const due = resumesAt(row);
        if (due === undefined || DateTime.isLessThan(at, due)) continue;
        yield* Effect.ignore(resumeRun(row.run_id, row));
      }
    }
    // A run can move between statuses during these reads, so confirm it has ended.
    for (const runId of possiblyEnded) {
      const row = yield* store.run(runId);
      if (row === undefined || row.ended_at !== null) dispatched.delete(runId);
    }
    yield* prune(at);
  }).pipe(Effect.withSpan("Workflows.sweep"));

  const questionsOf = Effect.fnUntraced(function* (open: ReadonlyArray<WorkflowStore.WaitRow>) {
    const waits = open.filter((wait) => wait.request_json !== null);
    const threads = yield* store.latestThreads(waits.map((wait) => wait.run_id));
    return waits.map((wait) => {
      const request = WorkflowStore.jsonValue(wait.request_json ?? "null");
      const kind =
        request !== null && typeof request === "object" && !Array.isArray(request)
          ? (request as { readonly kind?: unknown }).kind
          : undefined;
      return {
        runId: wait.run_id,
        name: wait.name,
        request,
        ...(typeof kind === "string" ? { kind } : {}),
        askedAt: wait.opened_at,
        thread: threads.get(wait.run_id) ?? null,
      };
    });
  });
  const questions = Effect.flatMap(store.requests, questionsOf);
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const triggerText = (trigger: WorkflowDefinition["triggers"][number]) => {
    if (trigger.kind === "webhook") return `webhook ${trigger.name}`;
    if (trigger.kind !== "schedule") {
      return `new ${trigger.kind === "issues" ? "issues" : "pull requests"} in ${trigger.project}`;
    }
    if (trigger.schedule.type === "interval") {
      return `every ${Duration.format(Duration.millis(trigger.schedule.everyMs))}`;
    }
    // Read as the schedule does: repeats once, in order, and all seven are every day.
    const days = [...new Set(trigger.schedule.weekdays)].toSorted();
    return `daily at ${trigger.schedule.timeOfDay}${
      days.length > 0 && days.length < 7
        ? ` on ${days.map((day) => WEEKDAYS[day] ?? day).join(", ")}`
        : ""
    }`;
  };
  const summaries = [...new Set(registered.map(([definition]) => definition.name))].flatMap(
    (name) => {
      const found = latest(name);
      return found === undefined
        ? []
        : [
            {
              name,
              version: found[0].version,
              triggers: found[0].triggers.map(triggerText),
              ...(Object.keys(found[0].asks).length === 0
                ? {}
                : {
                    asks: Object.entries(found[0].asks).map(([kind, label]) => ({ kind, label })),
                  }),
            },
          ];
    },
  );
  const watch: Workflows["Service"]["watch"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the first look, so a change in between is not missed.
      const changes = yield* PubSub.subscribe(store.changes);
      const dirtyRuns = new Set<string>();
      let progressByRun = new Map<string, WorkflowRunProgress | undefined>();
      const snapshot = Effect.gen(function* () {
        // The runs this watcher was last sent.
        const sent = [...progressByRun.keys()];
        for (const runId of dirtyRuns) progressByRun.delete(runId);
        dirtyRuns.clear();
        const newest = yield* store.runs(undefined, "preview");
        const listed = new Set(newest.map((row) => row.run_id));
        // A run sent stays while it waits on a person, though newer ones push it past the limit:
        // leaving the list would tell its open questions as closed. Past the limit again, the
        // watcher starts over on a whole list, which a client takes in place of what it holds.
        const kept = yield* store.waitingAmong(sent.filter((runId) => !listed.has(runId)));
        const whole = kept.length > WorkflowStore.WAITING_LISTED;
        const rows = whole ? newest : [...newest, ...kept];
        const missing = rows
          .filter((row) => !progressByRun.has(row.run_id))
          .map((row) => row.run_id);
        const fetched = missing.length > 0 ? yield* store.progress(missing) : undefined;
        const next = new Map<string, WorkflowRunProgress | undefined>();
        const runs = rows.map((row) => {
          const run = toRun(row);
          const progress = progressByRun.get(row.run_id) ?? fetched?.get(row.run_id);
          next.set(row.run_id, progress);
          return progress === undefined ? run : { ...run, progress };
        });
        progressByRun = next;
        const open = yield* questionsOf(yield* store.requestsOf(rows.map((row) => row.run_id)));
        const waiting = yield* store.waitingOnPerson;
        const asked = new Set(open.map((question) => question.runId));
        const listedWaiting = rows.filter(
          (row) => row.status === "paused" || asked.has(row.run_id),
        ).length;
        // Counted apart from the list, so a run that changed in between can make this slightly off.
        const unlisted = {
          runs: Math.max(0, waiting.runs - listedWaiting),
          questions: Math.max(0, waiting.questions - open.length),
        };
        return {
          whole,
          list: {
            workflows: summaries,
            runs,
            questions: open,
            ...(unlisted.runs === 0 && unlisted.questions === 0 ? {} : { unlisted }),
          },
        };
      });
      return Stream.concat(
        Stream.fromEffect(snapshot),
        // A run writes several rows per step; one list answers a burst of them.
        Stream.fromSubscription(changes).pipe(
          // Debounce keeps one notification, so record every run before it drops the rest.
          Stream.tap((runId) => Effect.sync(() => dirtyRuns.add(runId))),
          Stream.debounce(WATCH_SETTLE),
          Stream.mapEffect(() => snapshot),
        ),
      ).pipe(
        // Each list is told as what differs from the one before, which this watcher already has.
        // A list with no difference is still sent: a client reads an open run's steps again on it.
        Stream.mapAccum(
          () => undefined as Sent | undefined,
          (sent, { whole, list: next }) => {
            const now: Sent = {
              runs: new Map(next.runs.map((run) => [run.runId, JSON.stringify(run)])),
              questions: new Map(
                next.questions.map((question) => [
                  workflowQuestionKey(question),
                  { runId: question.runId, name: question.name, text: JSON.stringify(question) },
                ]),
              ),
            };
            const update: WorkflowRunsUpdate =
              sent === undefined || whole
                ? next
                : {
                    _tag: "changed",
                    runs: next.runs.filter(
                      (run) => sent.runs.get(run.runId) !== now.runs.get(run.runId),
                    ),
                    removed: [...sent.runs.keys()].filter((runId) => !now.runs.has(runId)),
                    questions: next.questions.filter((question) => {
                      const key = workflowQuestionKey(question);
                      return sent.questions.get(key)?.text !== now.questions.get(key)?.text;
                    }),
                    closed: [...sent.questions]
                      .filter(([key]) => !now.questions.has(key))
                      .map(([, { runId, name }]) => ({ runId, name })),
                    ...(next.unlisted === undefined ? {} : { unlisted: next.unlisted }),
                  };
            return [now, [update]] as const;
          },
        ),
      );
    }),
  );

  const counts: Workflows["Service"]["counts"] = Stream.unwrap(
    Effect.gen(function* () {
      const changes = yield* PubSub.subscribe(store.changes);
      return Stream.concat(
        Stream.fromEffect(store.counts),
        Stream.fromSubscription(changes).pipe(
          Stream.debounce(WATCH_SETTLE),
          Stream.mapEffect(() => store.counts),
        ),
        // Most changes move no count, and a badge has no use for hearing of those.
      ).pipe(Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)));
    }),
  );

  /**
   * A signal to a question, as its wait receives it: with who sent it and when, which the sender
   * does not get to say. Undefined for a wait that is not a question, or one asked before answers
   * kept that, whose closed schema would refuse them.
   */
  const answerOf = Effect.fn("WorkflowEngine.answerOf")(function* (
    wait: { readonly request_json: string | null; readonly schema_json: string },
    value: Schema.Json,
    sender: WorkflowStore.SignalSender,
  ) {
    if (wait.request_json === null || typeof value !== "object" || value === null) return undefined;
    if (Array.isArray(value)) return undefined;
    const problem = answerProblem(WorkflowStore.jsonValue(wait.request_json), value);
    if (problem !== undefined) return yield* new WorkflowInputError({ problem });
    return stamped(wait, value, sender);
  });
  /** `answerOf` without the words for an answer that lacks its reason, which the schema refuses too. */
  const stamped = (
    wait: { readonly request_json: string | null; readonly schema_json: string },
    value: Schema.Json,
    sender: WorkflowStore.SignalSender,
  ) => {
    const answer = answerStamped(
      { request: wait.request_json !== null, schemaJson: wait.schema_json },
      value,
      sender,
    );
    return answer === undefined ? undefined : { expired: false, value: answer };
  };
  const notForQueue = (name: string) =>
    new WorkflowInputError({
      problem: `${name} waits for a place in a pool, and only the pool lets it in.`,
    });
  /**
   * With `grant`, the pool letting a queued step in; nothing else wakes one. Any `source` but
   * `signal` is the engine's own signal, under an id it made.
   */
  const signalWait = Effect.fn("WorkflowEngine.signalWait")(function* (
    address: Parameters<Workflows["Service"]["signal"]>[0],
    value: Parameters<Workflows["Service"]["signal"]>[1],
    options: Parameters<Workflows["Service"]["signal"]>[2],
    source: "signal" | "grant" | "ended" | { readonly questionToken: string } = "signal",
  ): Effect.fn.Return<"delivered" | "buffered" | "already_delivered", WorkflowInputError> {
    // A sender's retry of a signal that already woke a wait is not a second signal.
    if (yield* store.signalSeen(options.id)) return "already_delivered" as const;
    const valueJson = WorkflowStore.jsonText(value);
    const woke = { expired: false, value };
    // Who sent it and when it came, said once here and by no one else, however it is delivered.
    const sender: WorkflowStore.SignalSender = {
      answeredBy: options.answeredBy,
      answeredBySession: options.answeredBySession,
      answeredAt: DateTime.formatIso(yield* DateTime.now),
    };
    // A retry of a signal that is still kept is that signal: it goes where its first arrival
    // said, with the value and the sender that came then. An id the engine makes names its own
    // signal, though, whatever a sender kept under the same id.
    const keptCopy = source === "signal" ? store.mailKept(options.id) : Effect.undefined;
    let kept = yield* keptCopy;
    let own = false;
    while (true) {
      // One signal per wait: a wait another signal took first sends this one to the next.
      while (kept === undefined) {
        const wait = yield* store.waitAt(address);
        // An answer belongs to one asking. If it closed, never keep the answer for another.
        if (typeof source === "object" && wait?.token !== source.questionToken) {
          return "already_delivered" as const;
        }
        if (wait === undefined) break;
        // Looked at on the wait itself: a queue step is written before its wait opens, so one
        // that opened since the sender was checked is still seen here.
        if (source !== "grant" && (yield* store.queuesForPlace(wait.run_id, wait.name))) {
          return yield* notForQueue(wait.name);
        }
        const answered = yield* answerOf(wait, value, sender);
        const schema = WorkflowStore.jsonValue(wait.schema_json) as Record<string, Schema.Json>;
        const checked = yield* checkOutput(
          schema,
          answered === undefined ? valueJson : WorkflowStore.jsonText(answered.value),
        );
        if (Result.isFailure(checked)) {
          return yield* new WorkflowInputError({
            problem: `The value does not fit what ${wait.name} waits for. ${rejectionText(checked.failure)}`,
          });
        }
        const claim = { id: options.id, unlessKept: source === "signal" };
        if (yield* store.waitSignalled(wait.run_id, wait.name, answered ?? woke, claim)) {
          yield* wake(wait, answered ?? woke);
          return "delivered" as const;
        }
        // Refused for its id: the same signal, sent again at once, woke a wait.
        if (yield* store.signalSeen(options.id)) return "already_delivered" as const;
        // Or kept a copy, which is then the one to deliver.
        kept = yield* keptCopy;
      }
      if (kept === undefined) {
        const ttl = Duration.fromInputUnsafe(options.ttl ?? DEFAULT_SIGNAL_TTL);
        const now = yield* DateTime.now;
        // Expiries compare as ISO text; an infinite ttl keeps the signal until the end of year 9999.
        const expiresAt = Duration.isFinite(ttl)
          ? DateTime.formatIso(DateTime.addDuration(now, ttl))
          : Duration.isNegative(ttl)
            ? DateTime.formatIso(now)
            : "9999-12-31T23:59:59.999Z";
        if (yield* store.signalSeen(options.id)) return "already_delivered" as const;
        const mine = { signalId: options.id, address, valueJson, expiresAt, sender };
        // A copy the same signal kept first, while this one looked for a wait, is the one that stays.
        own = yield* store.mailPut(mine);
        kept = own ? mine : yield* keptCopy;
      }
      if (kept !== undefined) break;
      // The id is held by a copy that is not this signal, or that went in the meantime. Sent
      // again from the start, unless that would only find the id held again.
      if (source !== "signal" && (yield* store.waitAt(address)) === undefined) {
        return "buffered" as const;
      }
      if (yield* store.signalSeen(options.id)) return "already_delivered" as const;
    }
    // Only a copy an earlier send kept is read back: this call's own says what it was given.
    const keptValue = own ? value : WorkflowStore.jsonValue(kept.valueJson);
    // The wait may have opened and looked for mail between the look above and the write.
    while (true) {
      const late = yield* store.waitAt(kept.address);
      if (late === undefined) return "buffered" as const;
      // A queue that opened while this was being kept: the signal is dropped, not left for it.
      if (yield* store.queuesForPlace(late.run_id, late.name)) {
        yield* store.mailDelete(kept);
        return yield* notForQueue(late.name);
      }
      const schema = WorkflowStore.jsonValue(late.schema_json) as Record<string, Schema.Json>;
      // Kept for a wait it fits; this one, the oldest on the channel, is not it.
      const answered = stamped(late, keptValue, kept.sender ?? sender) ?? {
        expired: false,
        value: keptValue,
      };
      if (Result.isFailure(yield* checkOutput(schema, WorkflowStore.jsonText(answered.value)))) {
        return "buffered" as const;
      }
      const outcome = yield* store.mailDeliver(kept, late.run_id, late.name, answered);
      if (outcome === "delivered") {
        yield* wake(late, answered);
        return "delivered" as const;
      }
      if (outcome === "claimed") continue;
      // Not called a repeat: the opening wait may have taken this call's own kept copy.
      if (yield* store.signalSeen(options.id)) return "delivered" as const;
      return yield* new WorkflowInputError({ problem: "Buffered signal expired or was removed." });
    }
  });
  const signal: Workflows["Service"]["signal"] = Effect.fn("Workflows.signal")(
    function* (address, value, options) {
      // A step queued for a place goes in when the pool gives it one, never on a signal. Refused
      // here too, so a signal to a queue step that is done is not kept for nothing.
      if ("wait" in address && (yield* store.queuesForPlace(address.runId, address.wait))) {
        return yield* notForQueue(address.wait);
      }
      return yield* signalWait(address, value, options);
    },
  );
  const answer: Workflows["Service"]["answer"] = Effect.fn("Workflows.answer")(
    function* (runId, name, value, lookupAnsweredBy) {
      const answeredBy = lookupAnsweredBy === undefined ? undefined : yield* lookupAnsweredBy;
      const wait = yield* store.waitAt({ runId, wait: name });
      // Answered already, or never asked: kept, it would answer whatever asks there next.
      if (wait === undefined || wait.request_json === null) return;
      // Named by this asking of the question, so every answer to it is one signal.
      yield* signalWait(
        { runId, wait: name },
        value,
        {
          id: `answer:${wait.token}`,
          answeredBy: answeredBy?.label,
          answeredBySession: answeredBy?.sessionId,
        },
        { questionToken: wait.token },
      );
    },
  );
  const withdraw: Workflows["Service"]["withdraw"] = Effect.fn("Workflows.withdraw")(
    function* (runId, name, options) {
      yield* requireRun(runId);
      const wait = yield* store.waitAt({ runId, wait: name });
      // Only a question: a plain wait is something a run sleeps on, not something it asked.
      if (wait === undefined || wait.request_json === null) return "not_open" as const;
      const woke = {
        expired: true,
        value: null,
        withdrawn: { by: options.by, reason: options.reason ?? null },
      };
      if (!(yield* store.waitSignalled(runId, name, woke))) return "not_open" as const;
      yield* wake(wait, woke);
      return "withdrawn" as const;
    },
  );
  const signalAll = Effect.fn("WorkflowEngine.signalAll")(function* (
    address: { readonly channel: string; readonly workflow?: string | undefined },
    value: Schema.Json,
  ) {
    const valueJson = WorkflowStore.jsonText(value);
    let woken = 0;
    for (const wait of yield* store.waitsOn(address.channel, address.workflow)) {
      const schema = WorkflowStore.jsonValue(wait.schema_json) as Record<string, Schema.Json>;
      // A wait this value does not fit was not waiting for it; the others are still woken.
      if (Result.isFailure(yield* checkOutput(schema, valueJson))) continue;
      const woke = { expired: false, value };
      if (!(yield* store.waitSignalled(wait.run_id, wait.name, woke))) continue;
      yield* wake(wait, woke);
      woken++;
    }
    return woken;
  });
  /** Tell the run that invoked this one, if one did, how it ended. */
  const ended = Effect.fn("WorkflowEngine.ended")(function* (runId: string) {
    const row = yield* store.run(runId);
    if (row === undefined || row.parent_run_id === null || row.parent_wait === null) return;
    if (row.ended_at === null) return;
    yield* signalWait(
      { runId: row.parent_run_id, wait: row.parent_wait },
      {
        outcome: row.status,
        value: row.result_json === null ? null : WorkflowStore.jsonValue(row.result_json),
        ...(row.detail === null ? {} : { reason: row.detail }),
      },
      { id: `${runId}/ended` },
      "ended",
    ).pipe(Effect.ignore);
  });

  /**
   * Every turn the run's agent steps started, oldest first, from the engine's journal. A step's
   * row holds only its newest one, and what an earlier one delegated can still be at work.
   */
  const startedTurns = Effect.fn("WorkflowEngine.startedTurns")(function* (
    row: WorkflowStore.RunRow,
  ) {
    if (Option.isNone(messages) || Option.isNone(sharding)) return [];
    const requests = yield* messages.value.requestsForAddress({
      address: journalAddress(sharding.value, `Workflow/${row.engine_tag}`, row.run_id),
      tag: "activity",
    });
    const starts = requests.flatMap(({ requestId, payload }) => {
      const activity = decodeActivity(payload);
      const [, step, round, correction] = Option.isNone(activity)
        ? []
        : (AGENT_START.exec(activity.value.name) ?? []);
      return step === undefined
        ? []
        : [{ requestId, step, round: Number(round), correction: Number(correction ?? -1) }];
    });
    if (starts.length === 0) return [];
    const replies = yield* messages.value.repliesForUnfiltered(
      starts.map(({ requestId }) => Snowflake.Snowflake(requestId)),
    );
    const turns = new Map(
      replies.flatMap((reply) => {
        const started = decodeStarted(reply);
        return Option.isNone(started)
          ? []
          : [[String(reply.requestId), started.value.exit.value.exit.value] as const];
      }),
    );
    return starts
      .toSorted((a, b) => a.round - b.round || a.correction - b.correction)
      .flatMap(({ requestId, step }) => {
        const turn = turns.get(String(requestId));
        return turn === undefined || turn.failed !== undefined ? [] : [{ step, turn }];
      });
  });

  /** A step in flight cannot be interrupted, so the agent it waits on is stopped instead. */
  const stopSteps = Effect.fn("WorkflowEngine.stopSteps")(function* (row: WorkflowStore.RunRow) {
    const runId = row.run_id;
    // A launch already in flight can still record its turn after the run is cancelled.
    const idleBeforeStops = !link.inFlight.busy(runId);
    const threads = yield* store.runningThreads(runId);
    // Unread, the steps stay open and the next sweep tries again.
    const started =
      threads.length === 0
        ? Option.some([])
        : yield* startedTurns(row).pipe(
            Effect.asSome,
            Effect.catch((error) =>
              Effect.logWarning("Could not read the turns a workflow run started", {
                runId,
                error,
              }).pipe(Effect.as(Option.none())),
            ),
          );
    const stopOne = Effect.fnUntraced(function* (
      step: string,
      turn: Parameters<typeof stopTurn>[0],
    ) {
      const result = yield* stopTurn(turn, { once: true, delegatedTasks: true }).pipe(
        Effect.result,
        Effect.timeoutOption(STOP_TIMEOUT),
      );
      if (Option.isNone(result)) return false;
      if (Result.isSuccess(result.value)) return true;
      if (!result.value.failure.final) return false;
      yield* Effect.logWarning("Workflow agent stop refused", {
        runId,
        step,
        error: result.value.failure,
      });
      return true;
    });
    const stopped = yield* Effect.filter(
      threads,
      ({ name, turn }) => {
        const earlier = Option.getOrElse(started, () => []).flatMap((start) =>
          start.step === name && start.turn.turnId !== turn.turnId
            ? [
                {
                  threadId: start.turn.threadId,
                  turnId: start.turn.turnId,
                  ...(start.turn.environment === undefined
                    ? {}
                    : { environment: start.turn.environment }),
                },
              ]
            : [],
        );
        // One that cannot be stopped does not keep the step's other turns going.
        return Effect.map(
          Effect.forEach([...earlier, turn], (each) => stopOne(name, each)),
          (stops) => Option.isSome(started) && stops.every(Boolean),
        );
      },
      { concurrency: STOP_CONCURRENCY },
    );
    yield* store.stepsCancelled(
      runId,
      END_STEP,
      stopped,
      idleBeforeStops && !link.inFlight.busy(runId),
    );
  });

  // Initial cancellation and retry sweeps must not both stop the same turn.
  const cancelling = new Set<string>();
  const recovery = yield* Semaphore.make(1);
  const recoverCancels = recovery.withPermit(
    Effect.flatMap(store.cancelsCutShort(END_STEP), (rows) =>
      Effect.forEach(
        rows,
        (row) =>
          Effect.gen(function* () {
            if (row.ended_at === null || cancelling.has(row.run_id)) return;
            const engine = byTag.get(row.engine_tag);
            if (engine !== undefined) yield* withEngine(engine.interrupt(row.run_id));
            yield* stopSteps(row);
          }),
        { discard: true, concurrency: STOP_CONCURRENCY },
      ),
    ),
  );
  const cancelRun = Effect.fn("WorkflowEngine.cancelRun")(function* (
    row: WorkflowStore.RunRow,
    reason: string | undefined,
    stopNow: boolean,
  ) {
    const runId = row.run_id;
    if (row.ended_at !== null || cancelling.has(runId)) return;
    const engine = byTag.get(row.engine_tag);
    cancelling.add(runId);
    const cleanup = yield* Effect.gen(function* () {
      const handedOver = handingOver.get(runId);
      if (handedOver !== undefined) yield* Deferred.await(handedOver);
      // Ended first, so nothing the run still does can be recorded as its outcome. A run that
      // finished in the meantime keeps its own ending, and its cleanup is its own. Not cut off
      // midway: the engine would go on with a cancelled run, or its parent wait forever.
      const endedNow = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (!(yield* store.runEnded(runId, "cancelled", reason ?? null, null))) return false;
          if (engine !== undefined) yield* withEngine(engine.interrupt(runId));
          yield* ended(runId);
          yield* placesFreed;
          return true;
        }),
      );
      if (!endedNow || !stopNow) return undefined;
      yield* stopSteps(row);
      // What this run invoked was part of it.
      yield* Effect.forEach(
        yield* store.children(runId, "unfinished"),
        (child) => Effect.ignore(cancel(child.run_id, reason)),
        { discard: true },
      );
      // Started at once and while `cancelling` holds the sweep off, so this cleanup claims the
      // run and its first try is counted as the first.
      return yield* Effect.forkIn(endCancelled({ ...row, detail: reason ?? null }, true), scope, {
        startImmediately: true,
      });
    }).pipe(Effect.ensuring(Effect.sync(() => cancelling.delete(runId))));
    if (cleanup === undefined) return;
    // Waited for briefly, so the caller usually hears of a run that is cleaned up. A cleanup
    // can take minutes; it goes on by itself, and the sweep finishes one that is cut short.
    yield* Fiber.join(cleanup).pipe(Effect.timeoutOption(CANCEL_WAITS));
  });
  const cancel: Workflows["Service"]["cancel"] = Effect.fn("Workflows.cancel")(
    function* (runId, reason) {
      yield* cancelRun(yield* requireRun(runId), reason, true);
    },
  );

  const repeatSweep = (work: Effect.Effect<void>, interval: Duration.Duration) =>
    work.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Workflow sweep failed", cause)),
      Effect.andThen(Effect.sleep(interval)),
      Effect.forever,
      Effect.forkScoped,
    );
  // Definition-dependent work needs loaded workflows. Pending stops only need the store.
  if (registered.length > 0) yield* repeatSweep(sweep, SWEEP_EVERY);
  yield* repeatSweep(recoverCancels, STOP_RETRY_EVERY);

  // Steps were registered before this engine existed; now they can reach it.
  link.current = {
    // A retried step sends its numbered signals again; to its code they were delivered.
    signal: (address, value, options) =>
      Effect.map(signal(address, value, options), (delivery) =>
        delivery === "already_delivered" ? "delivered" : delivery,
      ),
    signalAll,
    start,
    ended,
    watchTurn,
    placeAsked: Effect.fn("WorkflowEngine.placeAsked")(function* (place) {
      const asked = yield* store.placeAsked(place);
      yield* placesTaken(asked.given);
      if (asked.held) yield* placeWake(place.runId, place.name);
      return asked.held;
    }),
    placeLeft: Effect.fn("WorkflowEngine.placeLeft")(function* (runId, name) {
      yield* store.placeLeft(runId, name);
      yield* placesFreed;
    }),
    placesFreed,
    cancel: (runId, reason) => cancel(runId, reason),
    withdraw,
    list: Effect.fn("WorkflowEngine.list")(function* (filter) {
      if (filter.before !== undefined && !(yield* store.runExists(filter.before))) {
        return yield* Effect.die(new Error(`runs' \`before\` names no run: ${filter.before}.`));
      }
      return (yield* store.runsWhere({ ...filter, omitResult: true })).map((row) => ({
        id: row.run_id,
        workflow: row.workflow,
        key: row.idempotency_key,
        title: row.title,
        status: row.status,
        detail: row.detail,
        tags: WorkflowStore.jsonValue(row.tags_json) as ReadonlyArray<string>,
        subject: row.subject_json === null ? null : WorkflowStore.subjectOf(row.subject_json),
        startedAt: row.started_at,
        endedAt: row.ended_at,
      }));
    }),
  };

  return Workflows.of({
    start,
    hooks: Effect.succeed(hooks.map(({ workflow, name, path }) => ({ workflow, name, path }))),
    // A cancelled run whose cleanup has not worked yet still needs its version to run it.
    unfinished: Effect.map(
      Effect.all([store.unfinished, store.runsToEnd(END_STEP, END_TRIES, endTags)]),
      ([open, ending]) => [
        ...open,
        ...ending.map((row) => ({ workflow: row.workflow, version: Number(row.version) })),
      ],
    ),
    deliver,
    signal,
    answer,
    resume,
    cancel,
    withdraw,
    get: Effect.fn("Workflows.get")(function* (runId) {
      const row = yield* requireRun(runId);
      const steps = yield* store.steps(runId);
      const children = yield* store.children(runId, "all", "preview");
      return {
        run: toRun(row),
        references: yield* store.references(runId),
        questions: yield* questionsOf(yield* store.requestsOf([runId])),
        ...(children.length === 0 ? {} : { children: children.map(toRun) }),
        steps: steps.map((step) => ({
          name: step.name,
          kind: step.kind,
          status: step.status,
          attempts: Number(step.attempts),
          detail: step.detail,
          threadId: step.thread_id,
          environmentId: step.environment_id,
          result: step.result_json === null ? null : WorkflowStore.jsonValue(step.result_json),
          said: step.said,
          ...(step.ahead === null ? {} : { ahead: Number(step.ahead) }),
          startedAt: step.started_at,
          endedAt: step.ended_at,
        })),
      };
    }),
    list: Effect.fn("Workflows.list")(function* (filter) {
      if (filter?.before !== undefined || filter?.limit !== undefined) {
        if (filter.before !== undefined && !(yield* store.runExists(filter.before))) {
          return yield* new WorkflowInputError({
            problem: `No run ${filter.before} to list after.`,
          });
        }
        // One ordered list, so a page ends where the next begins. As in `t3 workflow list`, a
        // skipped run no other run invoked is listed only when asked for by status.
        const rows = yield* store.runsWhere({
          status: filter.status,
          tag: filter.tag,
          subject: filter.subject,
          before: filter.before,
          limit: filter.limit,
          skippedTopLevel: filter.status === undefined ? false : undefined,
        });
        return rows.map(toRun);
      }
      if (filter?.tag === undefined && filter?.subject === undefined)
        return (yield* store.runs(filter?.status)).map(toRun);
      const where = { status: filter.status, tag: filter.tag, subject: filter.subject };
      if (filter.status !== undefined) return (yield* store.runsWhere(where)).map(toRun);
      // Skipped runs are counted apart, as in the unfiltered list, so they cannot push out the rest.
      const rows = [
        ...(yield* store.runsWhere({ ...where, skippedTopLevel: false })),
        ...(yield* store.runsWhere({ ...where, skippedTopLevel: true })),
      ];
      // The two reads are separate, so a run that turned skipped between them can be in both.
      return [...new Map(rows.map((row) => [row.run_id, row])).values()]
        .toSorted((a, b) => b.started_at.localeCompare(a.started_at))
        .map(toRun);
    }),
    about: Effect.fn("Workflows.about")(function* (item) {
      // Keyed as the subject was kept, so an item named without its address is found too.
      const identity =
        item.issue !== undefined
          ? issueReference(item.issue)
          : item.pullRequest !== undefined
            ? pullRequestReferenceOf(item.pullRequest, { url: item.subject })
            : undefined;
      // Each partition is capped on its own, as in `list`, so skipped runs cannot push out the rest.
      const newestFirst = (left: { started_at: string }, right: { started_at: string }) =>
        right.started_at.localeCompare(left.started_at);
      const found = [];
      for (const skippedTopLevel of [false, true]) {
        const rows = [
          ...(yield* store.runsWhere({ subject: item.subject, skippedTopLevel })),
          ...(identity === undefined
            ? []
            : yield* store.runsWhere({
                subject: { kind: identity.kind, key: identity.key },
                skippedTopLevel,
              })),
        ];
        found.push(
          ...[...new Map(rows.map((row) => [row.run_id, row])).values()]
            .toSorted(newestFirst)
            .slice(0, 500),
        );
      }
      // The two lookups are separate reads, so a run that turned skipped between them can be in both.
      const runs = [...new Map(found.map((row) => [row.run_id, row])).values()]
        .toSorted(newestFirst)
        .map(toRun);
      const about = new Set(runs.map((run) => run.runId));
      const open = yield* questions;
      return { runs, questions: open.filter((question) => about.has(question.runId)) };
    }),
    waitFor: Effect.fn("Workflows.waitFor")(function* (runId, done) {
      // Subscribed before the first look, so a change in between is not missed.
      const changes = yield* PubSub.subscribe(store.changes);
      while (true) {
        const row = yield* store.run(runId);
        if (row !== undefined && done(toRun(row))) return toRun(row);
        yield* Effect.repeat(PubSub.take(changes), { until: (changed) => changed === runId });
      }
    }, Effect.scoped),
    questions,
    counts,
    stored: Effect.fn("Workflows.stored")(function* (prefix) {
      return (yield* keyValues.list(prefix)).map((row) => ({
        key: row.key,
        value: WorkflowStore.jsonValue(row.valueJson),
      }));
    }),
    storeSet: Effect.fn("Workflows.storeSet")(function* (key, value) {
      yield* keyValues.set(key, WorkflowStore.jsonText(value));
    }),
    storeDelete: Effect.fn("Workflows.storeDelete")(function* (key) {
      yield* keyValues.delete(key);
    }),
    watch,
    sweep: Effect.all([sweep, recoverCancels], { concurrency: 2, discard: true }),
  });
});

/**
 * The workflow service with these definitions registered, on the SQLite database provided to it.
 * Only one process may run this layer against a database. `before` is given when a definitions
 * file could not be taken in: the definitions that ran last, whose triggers are the only ones
 * known to be taken out when they are missing here.
 */
export const layer = (
  definitions: ReadonlyArray<WorkflowDefinition>,
  store: typeof WorkflowStore.layer = WorkflowStore.layer,
  before?: ReadonlyArray<WorkflowDefinition>,
) => {
  const registered = definitions.map(
    (definition) => [definition, engineWorkflow(definition)] as const,
  );
  const layerDefinitions = Layer.mergeAll(
    Layer.empty,
    ...registered.map(([definition, engine]) => layerDefinition(definition, engine)),
  );
  return Layer.effect(Workflows, make(registered, before)).pipe(
    Layer.provide(layerDefinitions),
    Layer.provide(store),
    Layer.provide(Layer.merge(layerKeyValues, layerEngineLink)),
    Layer.provide(
      registered.length === 0
        ? WorkflowEngine.layerMemory
        : ClusterWorkflowEngine.layer.pipe(
            // Merged so the sweep can prune ended runs' journals from the same storage. Shard locks
            // stay in memory: the server ownership lock already keeps other processes off this
            // database, and a slow SQL lock refresh would otherwise interrupt every running step.
            Layer.provideMerge(SingleRunner.layer({ runnerStorage: "memory" })),
          ),
    ),
    Layer.provide(Layer.succeed(SqlClient.SafeIntegers, true)),
    // Engine fibers fork from this build, so polls, activities and their store calls are all marked.
    Layer.provide(Layer.succeed(References.TracerSpanAnnotations, routineSpan)),
  );
};
