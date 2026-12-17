/**
 * Mirrors J4 thread and pipeline state to the Jira issues of the sessions that started them. Domain
 * events and run changes mark a session dirty, a one-second tick reconciles the dirty ones, and a
 * 30 second sweep (and a pass at startup) catches whatever an event missed. What a pass owes is
 * decided by `mirrorPlan`; every comment carries a mirror key, so a restart writes nothing twice.
 */
import type { JiraAgentSessionState, PipelineRun } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  ESCALATION_OPTIONS,
  GATE_OPTIONS,
  planFromPipelineRun,
} from "../linearAgent/activityMapping.ts";
import { computeThreadMirror, runNeedsItems, type MirrorOp } from "../linearAgent/threadMirror.ts";
import * as JiraAgentHost from "./JiraAgentHost.ts";
import * as JiraAgentOutbox from "./JiraAgentOutbox.ts";
import * as JiraAgentSessions from "./JiraAgentSessions.ts";
import {
  ACTIVE_STATES,
  JiraAgentStore,
  type PendingQuestion,
  type SessionRow,
} from "./JiraAgentStore.ts";
import {
  adaptOps,
  hashSpec,
  infoSpec,
  planMirror,
  planStatus,
  questionSpec,
  stoppedSpec,
  statusSpec,
  summarySpec,
  type AdaptedOp,
  type PlanItem,
} from "./mirrorPlan.ts";

const SWEEP_EVERY = "30 seconds";
const TICK_EVERY = "1 second";

export class JiraAgentMirror extends Context.Service<
  JiraAgentMirror,
  {
    /** Brings one session up to date with its work. */
    readonly reconcileSession: (sessionId: string) => Effect.Effect<void>;
    readonly reconcileAll: Effect.Effect<void>;
    /** Forks the event consumer, the tick and the sweep into the scope. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/jiraAgent/JiraAgentMirror") {}

const isoNow = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const isActive = (state: JiraAgentSessionState) => ACTIVE_STATES.includes(state);
const ENDING = new Set<JiraAgentSessionState>(["done", "error", "stopped", "ended"]);

const gateBody = (run: PipelineRun, stepIndex: number) =>
  `Step ${stepIndex + 1}/${run.steps.length} "${run.definition.steps[stepIndex]?.name ?? "step"}" is ready to continue.`;

const escalationBody = (run: PipelineRun, stepIndex: number) => {
  const step = run.steps[stepIndex];
  const name = run.definition.steps[stepIndex]?.name ?? "step";
  const detail = step?.error?.trim();
  const reason =
    run.pauseReason === "awaiting_handoff"
      ? "finished without handing off a result"
      : run.pauseReason === "step_stopped"
        ? "was stopped"
        : "failed";
  return `Step ${stepIndex + 1}/${run.steps.length} "${name}" ${reason}.${detail ? `\n\n${detail}` : ""}`;
};

const planOf = (meta: Readonly<Record<string, unknown>>): ReadonlyArray<PlanItem> =>
  Array.isArray(meta["plan"]) ? (meta["plan"] as ReadonlyArray<PlanItem>) : [];

const prUrlsOf = (meta: Readonly<Record<string, unknown>>): ReadonlyArray<string> =>
  Array.isArray(meta["prUrls"]) ? (meta["prUrls"] as ReadonlyArray<string>) : [];

const statusKeyOf = (session: SessionRow) =>
  `status:${typeof session.meta["epoch"] === "number" ? session.meta["epoch"] : 0}`;

/** What one reading of a session's work owes the issue. */
interface Collected {
  readonly items: ReadonlyArray<AdaptedOp>;
  readonly plan: ReadonlyArray<PlanItem> | null;
  readonly prUrls: ReadonlyArray<string>;
  readonly ended: boolean;
}

const make = Effect.gen(function* () {
  const store = yield* JiraAgentStore;
  const outbox = yield* JiraAgentOutbox.JiraAgentOutbox;
  const host = yield* JiraAgentHost.JiraAgentHost;
  const sessions = yield* JiraAgentSessions.JiraAgentSessions;
  /** One subscription per active pipeline session, keyed by session id. */
  const runWatchers = yield* FiberMap.make<string>();

  /** Mirror keys of active sessions, loaded once per process; the store stays the authority. */
  const known = new Map<string, Set<string>>();
  /** Thread id to the session it belongs to, for active sessions only. */
  const watched = new Map<string, string>();
  /** A throttled status edit: the session is looked at again once it is due. */
  const retryAt = new Map<string, number>();
  const dirtyThreads = new Set<string>();
  const dirtySessions = new Set<string>();
  let seenRevision = 0;

  const keysOf = Effect.fn("JiraAgentMirror.keysOf")(function* (sessionId: string) {
    const existing = known.get(sessionId);
    if (existing !== undefined) return existing;
    const keys = new Set((yield* store.listMirrored(sessionId)).map((row) => row.mirrorKey));
    known.set(sessionId, keys);
    return keys;
  });

  const forget = Effect.fn("JiraAgentMirror.forget")(function* (sessionId: string) {
    known.delete(sessionId);
    retryAt.delete(sessionId);
    for (const [threadId, owner] of watched) {
      if (owner === sessionId) watched.delete(threadId);
    }
    yield* FiberMap.remove(runWatchers, sessionId);
  });

  const watchRun = (sessionId: string, runId: string) =>
    FiberMap.run(
      runWatchers,
      sessionId,
      Stream.runForEach(host.runChanges(runId), () =>
        Effect.sync(() => {
          dirtySessions.add(sessionId);
        }),
      ),
      { onlyIfMissing: true },
    );

  const patch = Effect.fn("JiraAgentMirror.patch")(function* (
    sessionId: string,
    change: Parameters<JiraAgentStore["Service"]["updateSession"]>[1],
  ) {
    yield* store.updateSession(sessionId, change, isoNow(yield* Clock.currentTimeMillis));
  });

  const patchMeta = Effect.fn("JiraAgentMirror.patchMeta")(function* (
    sessionId: string,
    change: Readonly<Record<string, unknown>>,
  ) {
    const row = yield* store.getSession(sessionId);
    if (row !== null) yield* patch(sessionId, { meta: { ...row.meta, ...change } });
  });

  /** Writes what is new, and applies a fresh op's effect on the session's own state. */
  const apply = Effect.fn("JiraAgentMirror.apply")(function* (
    sessionId: string,
    items: ReadonlyArray<AdaptedOp>,
    planned: ReadonlySet<string>,
  ) {
    const keys = yield* keysOf(sessionId);
    for (const { key, spec, op } of items) {
      if (keys.has(key)) continue;
      const written =
        spec !== null
          ? planned.has(key) && (yield* outbox.comment(sessionId, spec, key))
          : yield* store.markMirrored(sessionId, key);
      keys.add(key);
      if (!written) continue;
      const session = yield* store.getSession(sessionId);
      if (session === null) return;
      let pending: ReadonlyArray<PendingQuestion> = session.pending;
      if (op.pending !== undefined) {
        const added = op.pending;
        pending = [...pending.filter((entry) => entry.requestId !== added.requestId), added];
      }
      if (op.clearPending !== undefined) {
        pending = pending.filter((entry) => entry.requestId !== op.clearPending);
      }
      if (op.plan !== undefined) {
        yield* patchMeta(sessionId, { plan: op.plan });
      }
      const state = op.state as JiraAgentSessionState | undefined;
      yield* patch(sessionId, {
        pending: state !== undefined && ENDING.has(state) ? [] : pending,
        ...(state === undefined ? {} : { state }),
      });
    }
  });

  const syncPullRequests = Effect.fn("JiraAgentMirror.syncPullRequests")(function* (
    sessionId: string,
    urls: ReadonlyArray<string>,
  ) {
    const session = yield* store.getSession(sessionId);
    if (session === null) return;
    const have = prUrlsOf(session.meta);
    const fresh = urls.filter((url, index) => !have.includes(url) && urls.indexOf(url) === index);
    if (fresh.length > 0) yield* patchMeta(sessionId, { prUrls: [...have, ...fresh] });
  });

  /** Unlinking the issue in J4 ends the session: one last comment, then no more mirroring. */
  const endIfUnlinked = Effect.fn("JiraAgentMirror.endIfUnlinked")(function* (
    sessionId: string,
    issueLinked: boolean,
  ) {
    if (issueLinked || !(yield* store.isMirrored(sessionId, "linked"))) return false;
    yield* outbox.comment(sessionId, infoSpec("Unlinked in J4 Code."), "unlinked");
    yield* patch(sessionId, { state: "ended", pending: [] });
    return true;
  });

  const collectChat = Effect.fn("JiraAgentMirror.collectChat")(function* (
    session: SessionRow,
    openUrl: string | null,
  ) {
    if (session.threadId === null) return null;
    const keys = yield* keysOf(session.sessionId);
    const snapshot = yield* host.readThread(session.threadId, session.issueKey, (run) =>
      runNeedsItems(run, (key) => keys.has(key)),
    );
    if (snapshot === null) return null;
    if (yield* endIfUnlinked(session.sessionId, snapshot.issueLinked)) {
      return { items: [], plan: null, prUrls: [], ended: true } satisfies Collected;
    }
    const mirror = computeThreadMirror(
      {
        threadId: session.threadId,
        mode: "chat",
        runs: snapshot.runs,
        items: snapshot.items,
        requests: snapshot.requests,
        pending: session.pending,
      },
      (key) => keys.has(key),
    );
    const adapted = adaptOps(mirror.ops, openUrl);
    return {
      items: adapted.items,
      plan: adapted.plan,
      prUrls: snapshot.pullRequestUrls,
      ended: false,
    } satisfies Collected;
  });

  const collectPipeline = Effect.fn("JiraAgentMirror.collectPipeline")(function* (
    session: SessionRow,
    openUrl: string | null,
  ) {
    if (session.pipelineRunId === null) return null;
    const run = yield* host.readRun(session.pipelineRunId);
    const sessionId = session.sessionId;
    // Only the parent's links and pull requests matter; its items are the run's own business.
    const parent =
      session.threadId === null
        ? null
        : yield* host.readThread(session.threadId, session.issueKey, () => false);
    if (parent !== null && (yield* endIfUnlinked(sessionId, parent.issueLinked))) {
      return { items: [], plan: null, prUrls: [], ended: true } satisfies Collected;
    }
    const keys = yield* keysOf(sessionId);
    const items: Array<AdaptedOp> = [];
    const prUrls: Array<string> = [...(parent?.pullRequestUrls ?? [])];
    const threadIds: Array<string> = [];

    for (const step of run.steps) {
      if (step.childThreadId === null) continue;
      threadIds.push(step.childThreadId);
      watched.set(step.childThreadId, sessionId);
      const snapshot = yield* host.readThread(step.childThreadId, session.issueKey, (child) =>
        runNeedsItems(child, (key) => keys.has(key)),
      );
      if (snapshot === null) continue;
      prUrls.push(...snapshot.pullRequestUrls);
      const mirror = computeThreadMirror(
        {
          threadId: step.childThreadId,
          mode: "step",
          runs: snapshot.runs,
          items: snapshot.items,
          requests: snapshot.requests,
          pending: session.pending,
        },
        (key) => keys.has(key),
      );
      items.push(...adaptOps(mirror.ops, openUrl).items);
    }

    if (run.status === "paused" && run.pauseReason !== null) {
      const index = run.currentStepIndex;
      const attempt = run.steps[index]?.attempt ?? 0;
      const gate = run.pauseReason === "awaiting_continue";
      const options = (gate ? GATE_OPTIONS : ESCALATION_OPTIONS).map((option) => ({ ...option }));
      const pending: PendingQuestion = {
        kind: gate ? "gate" : "escalation",
        runId: run.id,
        stepIndex: index,
        options,
      };
      const key = `${pending.kind}:${run.id}:${index}:${attempt}:${run.pauseReason}`;
      items.push({
        key,
        spec: questionSpec({
          body: gate ? gateBody(run, index) : escalationBody(run, index),
          options,
          openUrl,
        }),
        op: { key, pending, state: "awaiting-input" } satisfies MirrorOp,
      });
    }
    // Answered in J4 first: the run moved on while Jira still waits on the old question.
    const stillWaiting = (waiting: PendingQuestion) =>
      run.status === "paused" &&
      run.currentStepIndex === waiting.stepIndex &&
      (run.pauseReason === "awaiting_continue") === (waiting.kind === "gate");
    const isRunQuestion = (waiting: PendingQuestion) =>
      waiting.kind === "gate" || waiting.kind === "escalation";
    const live = session.pending.filter(
      (waiting) => !isRunQuestion(waiting) || stillWaiting(waiting),
    );
    if (live.length !== session.pending.length) {
      yield* patch(sessionId, {
        pending: live,
        ...(session.state === "awaiting-input" && live.length === 0
          ? { state: "working" as const }
          : {}),
      });
    }

    const ended = run.status === "completed" || run.status === "cancelled";
    if (run.status === "completed") {
      yield* syncPullRequests(sessionId, prUrls);
      const fresh = yield* store.getSession(sessionId);
      const key = `done:${run.id}`;
      items.push({
        key,
        spec: summarySpec(run, prUrlsOf(fresh?.meta ?? {}), openUrl),
        op: { key, state: "done" } satisfies MirrorOp,
      });
    } else if (run.status === "cancelled") {
      const key = `stopped:run:${run.id}`;
      items.push({
        key,
        spec: stoppedSpec("Stopped from J4 Code."),
        op: { key, state: "stopped" } satisfies MirrorOp,
      });
    } else {
      for (const threadId of threadIds) {
        const linkKey = `linked:${threadId}`;
        if (keys.has(linkKey) || (yield* store.isMirrored(sessionId, linkKey))) {
          keys.add(linkKey);
          continue;
        }
        const linked = yield* host
          .linkThread({
            threadId,
            issue: {
              identifier: session.issueKey,
              url: String(session.meta["issueUrl"] ?? ""),
              title: String(session.meta["issueTitle"] ?? session.issueKey),
              teamKey: session.projectKey,
              ...(typeof session.meta["issueHost"] === "string"
                ? { host: session.meta["issueHost"] }
                : {}),
            },
          })
          .pipe(Effect.result);
        if (linked._tag === "Success") {
          yield* store.markMirrored(sessionId, linkKey);
          keys.add(linkKey);
        }
      }
    }
    return { items, plan: planFromPipelineRun(run), prUrls, ended } satisfies Collected;
  });

  const statusFor = (session: SessionRow, plan: ReadonlyArray<PlanItem>, openUrl: string | null) =>
    statusSpec({
      issueKey: session.issueKey,
      state: session.state,
      kind: session.kind,
      openUrl,
      plan,
      prUrls: prUrlsOf(session.meta),
    });

  /** Creates the status comment when there is none; later changes go through `settleStatus`. */
  const ensureStatus = Effect.fn("JiraAgentMirror.ensureStatus")(function* (
    session: SessionRow,
    plan: ReadonlyArray<PlanItem>,
    openUrl: string | null,
  ) {
    const key = statusKeyOf(session);
    if ((yield* store.getMirrored(session.sessionId, key)) !== null) return;
    const spec = statusFor(session, plan, openUrl);
    const now = yield* Clock.currentTimeMillis;
    if (yield* outbox.comment(session.sessionId, spec, key)) {
      yield* store.recordMirrorEdit(session.sessionId, key, {
        editedAt: now,
        bodyHash: hashSpec(spec),
      });
    }
  });

  /** Edits the status comment to the session's current state, at most every 30 s unless final. */
  const settleStatus = Effect.fn("JiraAgentMirror.settleStatus")(function* (
    session: SessionRow,
    plan: ReadonlyArray<PlanItem>,
    openUrl: string | null,
    final: boolean,
  ) {
    const key = statusKeyOf(session);
    const row = yield* store.getMirrored(session.sessionId, key);
    // Nothing was ever posted to edit (a session that failed before it started).
    if (row === null) return;
    const now = yield* Clock.currentTimeMillis;
    const op = planStatus({
      key,
      spec: statusFor(session, plan, openUrl),
      row,
      now,
      final,
    });
    if (op.op === "skip") {
      if (op.retryAt !== null) retryAt.set(session.sessionId, op.retryAt);
      return;
    }
    if (op.op !== "edit") return;
    retryAt.delete(session.sessionId);
    if (yield* outbox.edit(session.sessionId, key, op.spec)) {
      yield* store.recordMirrorEdit(session.sessionId, key, { editedAt: now, bodyHash: op.hash });
    }
  });

  const openUrlOf = (session: SessionRow) =>
    session.threadId === null ? Effect.succeed(null) : host.openUrl(session.threadId);

  /** A session that was stopped or failed from the handler: its status comment says so once. */
  const flushEnded = Effect.fn("JiraAgentMirror.flushEnded")(function* (session: SessionRow) {
    const run =
      session.kind === "pipeline" && session.pipelineRunId !== null
        ? yield* host.readRun(session.pipelineRunId).pipe(Effect.option)
        : null;
    const plan =
      run !== null && run._tag === "Some" ? planFromPipelineRun(run.value) : planOf(session.meta);
    yield* settleStatus(session, plan, yield* openUrlOf(session), true);
    yield* patchMeta(session.sessionId, { flush: false });
  });

  const reconcileLocked = Effect.fn("JiraAgentMirror.reconcileLocked")(function* (
    sessionId: string,
  ) {
    const session = yield* store.getSession(sessionId);
    if (session === null) return yield* forget(sessionId);
    if (!isActive(session.state)) {
      if (session.meta["flush"] === true) yield* flushEnded(session);
      return yield* forget(sessionId);
    }
    if (session.threadId !== null) watched.set(session.threadId, sessionId);
    if (session.kind === "pipeline" && session.pipelineRunId !== null) {
      yield* watchRun(sessionId, session.pipelineRunId);
    }
    const openUrl = yield* openUrlOf(session);
    const collected =
      session.kind === "pipeline"
        ? yield* collectPipeline(session, openUrl)
        : yield* collectChat(session, openUrl);
    if (collected === null) return;
    const plan = collected.plan ?? planOf(session.meta);

    // The status comment goes first; its later edits wait for what this pass applies.
    yield* ensureStatus(session, plan, openUrl);
    const planned = new Set(
      planMirror({
        now: yield* Clock.currentTimeMillis,
        final: false,
        statusKey: statusKeyOf(session),
        status: statusFor(session, plan, openUrl),
        statusRow: yield* store.getMirrored(sessionId, statusKeyOf(session)),
        items: collected.items.flatMap((item) =>
          item.spec === null ? [] : [{ key: item.key, spec: item.spec }],
        ),
        mirrored: (key) => known.get(sessionId)?.has(key) === true,
      }).flatMap((op) => (op.op === "create" ? [op.key] : [])),
    );
    yield* apply(sessionId, collected.items, planned);
    yield* syncPullRequests(sessionId, collected.prUrls);

    const after = yield* store.getSession(sessionId);
    if (after === null) return;
    const final = !isActive(after.state);
    yield* settleStatus(after, plan, openUrl, final);
    if (final) {
      yield* patchMeta(sessionId, { flush: false });
      yield* forget(sessionId);
    }
  });

  // The session lock: the poller's handler rewrites the same row's `pending` from its own fiber.
  const reconcileSession: JiraAgentMirror["Service"]["reconcileSession"] = Effect.fn(
    "JiraAgentMirror.reconcileSession",
  )(function* (sessionId) {
    const row = yield* store.getSession(sessionId);
    if (row === null) return yield* forget(sessionId);
    yield* sessions
      .withSessionLock(row, reconcileLocked(sessionId))
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Jira agent mirror failed", { sessionId, cause }),
        ),
      );
  });

  /** Rebuilds what is watched from the active sessions; returns the sessions new to it. */
  const refreshWatched = Effect.gen(function* () {
    const rows = yield* store.listSessions({ limit: 200 });
    const active = rows.filter((session) => isActive(session.state));
    const flushing = rows.filter(
      (session) => !isActive(session.state) && session.meta["flush"] === true,
    );
    const ids = new Set(active.map((session) => session.sessionId));
    const tracked = new Set([...known.keys(), ...watched.values()]);
    for (const sessionId of tracked) {
      if (!ids.has(sessionId)) yield* forget(sessionId);
    }
    const added: Array<string> = [];
    for (const session of active) {
      if (session.threadId === null || watched.has(session.threadId)) continue;
      watched.set(session.threadId, session.sessionId);
      added.push(session.sessionId);
    }
    return { active, flushing, added };
  });

  const reconcileAll: JiraAgentMirror["Service"]["reconcileAll"] = Effect.gen(function* () {
    const { active, flushing } = yield* refreshWatched;
    yield* Effect.forEach(
      [...active, ...flushing],
      (session) => reconcileSession(session.sessionId),
      {
        concurrency: 4,
        discard: true,
      },
    );
  });

  /** One failed pass (the store dies on a database error) must not end the loop that repeats it. */
  const survive = (what: string) => (effect: Effect.Effect<void>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(`Jira agent mirror ${what} failed`, { cause }),
      ),
    );

  // Nothing dirty and no new work started means no database work at all.
  const tick = Effect.gen(function* () {
    const revision = yield* sessions.revision;
    if (revision !== seenRevision) {
      seenRevision = revision;
      const { added, flushing } = yield* refreshWatched;
      for (const sessionId of added) dirtySessions.add(sessionId);
      for (const session of flushing) dirtySessions.add(session.sessionId);
    }
    const now = yield* Clock.currentTimeMillis;
    for (const [sessionId, due] of retryAt) {
      if (due <= now) {
        retryAt.delete(sessionId);
        dirtySessions.add(sessionId);
      }
    }
    if (dirtyThreads.size === 0 && dirtySessions.size === 0) return;
    const sessionIds = new Set(dirtySessions);
    dirtySessions.clear();
    for (const threadId of dirtyThreads) {
      const sessionId = watched.get(threadId);
      if (sessionId !== undefined) sessionIds.add(sessionId);
    }
    dirtyThreads.clear();
    yield* Effect.forEach(sessionIds, reconcileSession, { concurrency: 4, discard: true });
  });

  const onEvent = (event: JiraAgentHost.HostEvent) =>
    Effect.sync(() => {
      if (watched.has(event.threadId)) dirtyThreads.add(event.threadId);
    });

  const start: JiraAgentMirror["Service"]["start"] = Effect.gen(function* () {
    yield* Stream.runForEach(host.events, onEvent).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Jira agent mirror events ended", { cause })),
      Effect.forkScoped,
    );
    yield* survive("sweep")(reconcileAll).pipe(
      Effect.andThen(Effect.repeat(survive("tick")(tick), Schedule.spaced(TICK_EVERY))),
      Effect.forkScoped,
    );
    yield* Effect.repeat(survive("sweep")(reconcileAll), Schedule.spaced(SWEEP_EVERY)).pipe(
      Effect.delay(SWEEP_EVERY),
      Effect.forkScoped,
    );
  });

  return JiraAgentMirror.of({ reconcileSession, reconcileAll, start });
});

/** Needs JiraAgentStore, JiraAgentOutbox, JiraAgentHost and JiraAgentSessions. */
export const layer = Layer.effect(JiraAgentMirror, make);
