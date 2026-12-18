/**
 * Mirrors J4 thread and pipeline state to the Linear sessions that started them. Domain events
 * and pipeline run changes mark a session dirty, a one-second tick reconciles the dirty ones, and
 * a 30 second sweep (and a pass at startup) catches whatever an event missed. Every write carries
 * a mirror key, so a restart that replays old state writes nothing twice.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { PipelineRun } from "@t3tools/contracts";

import {
  ESCALATION_OPTIONS,
  GATE_OPTIONS,
  pipelineSummary,
  planFromPipelineRun,
  response,
  selectActivity,
  stepHeader,
  thought,
} from "./activityMapping.ts";
import * as LinearAgentHost from "./LinearAgentHost.ts";
import * as LinearAgentOutbox from "./LinearAgentOutbox.ts";
import * as LinearAgentRemoteHost from "./LinearAgentRemoteHost.ts";
import * as LinearAgentSessions from "./LinearAgentSessions.ts";
import { LinearAgentStore, type PendingElicitation, type SessionRow } from "./LinearAgentStore.ts";
import {
  computeThreadMirror,
  finishedRunKeys,
  runNeedsItems,
  type MirrorOp,
} from "./threadMirror.ts";

/** Silence on an active run longer than this earns a "still working" note. */
const STALE_AFTER_MS = 20 * 60_000;
/** A machine that stays unreachable is mentioned in Linear no more often than this. */
const OFFLINE_NOTE_EVERY_MS = 10 * 60_000;
/** A chat on another machine is read at most this often while its events stream in. */
const REMOTE_READ_WINDOW = "3 seconds";
const REMOTE_EVENTS_PER_READ = 10_000;
const SWEEP_EVERY = "30 seconds";
const TICK_EVERY = "1 second";

export class LinearAgentMirror extends Context.Service<
  LinearAgentMirror,
  {
    /** Brings one session up to date with its work. */
    readonly reconcileSession: (sessionId: string) => Effect.Effect<void>;
    readonly reconcileAll: Effect.Effect<void>;
    /** What the event consumer does with one thread event. */
    readonly handleEvent: (event: LinearAgentHost.HostEvent) => Effect.Effect<void>;
    /** Forks the event consumer, the tick and the sweep into the scope. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/linearAgent/LinearAgentMirror") {}

const isoNow = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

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

const make = Effect.gen(function* () {
  const store = yield* LinearAgentStore;
  const outbox = yield* LinearAgentOutbox.LinearAgentOutbox;
  const host = yield* LinearAgentHost.LinearAgentHost;
  const remote = yield* LinearAgentRemoteHost.LinearAgentRemoteHost;
  const sessions = yield* LinearAgentSessions.LinearAgentSessions;
  /** One subscription per active pipeline session, keyed by session id. */
  const runWatchers = yield* FiberMap.make<string>();
  /** One relay subscription per active chat on another machine, keyed by session id. */
  const remoteWatchers = yield* FiberMap.make<string>();

  /** Mirror keys of active sessions, loaded once per process; the store stays the authority. */
  const known = new Map<string, Set<string>>();
  /** Thread id to its active sessions: one thread can be mirrored to several issues. */
  const watched = new Map<string, Set<string>>();
  const dirtyThreads = new Set<string>();
  const dirtySessions = new Set<string>();
  let seenRevision = 0;

  const keysOf = Effect.fn("LinearAgentMirror.keysOf")(function* (sessionId: string) {
    const existing = known.get(sessionId);
    if (existing !== undefined) return existing;
    const keys = new Set(yield* store.listMirroredKeys(sessionId));
    known.set(sessionId, keys);
    return keys;
  });

  /** True when the session was not watched on this thread before. */
  const watch = (threadId: string, sessionId: string) => {
    const owners = watched.get(threadId) ?? new Set<string>();
    watched.set(threadId, owners);
    if (owners.has(sessionId)) return false;
    owners.add(sessionId);
    return true;
  };

  const forget = Effect.fn("LinearAgentMirror.forget")(function* (sessionId: string) {
    known.delete(sessionId);
    for (const [threadId, owners] of watched) {
      owners.delete(sessionId);
      if (owners.size === 0) watched.delete(threadId);
    }
    yield* FiberMap.remove(runWatchers, sessionId);
    yield* FiberMap.remove(remoteWatchers, sessionId);
  });

  /** The session's own machine: a chat stays where it started. */
  const hostFor = (session: SessionRow): LinearAgentRemoteHost.SessionHost =>
    session.environmentId === null ? host : remote.forEnvironment(session.environmentId);

  // The live events of a chat on another machine. Local ones come from the one shared stream.
  // Each read there fetches the whole snapshot, so a streaming run is read once per window.
  const watchRemote = (session: SessionRow) =>
    session.environmentId === null || session.threadId === null
      ? Effect.void
      : FiberMap.run(
          remoteWatchers,
          session.sessionId,
          remote.watch(session.environmentId, session.threadId).pipe(
            Stream.groupedWithin(REMOTE_EVENTS_PER_READ, REMOTE_READ_WINDOW),
            Stream.runForEach(() =>
              Effect.sync(() => {
                dirtySessions.add(session.sessionId);
              }),
            ),
          ),
          { onlyIfMissing: true },
        ).pipe(Effect.asVoid);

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

  const patch = Effect.fn("LinearAgentMirror.patch")(function* (
    sessionId: string,
    change: Parameters<LinearAgentStore["Service"]["updateSession"]>[1],
  ) {
    yield* store.updateSession(sessionId, change, isoNow(yield* Clock.currentTimeMillis));
  });

  /** Writes what is new, and applies a fresh op's effect on the session's own state. */
  const apply = Effect.fn("LinearAgentMirror.apply")(function* (
    sessionId: string,
    ops: ReadonlyArray<MirrorOp>,
  ) {
    const keys = yield* keysOf(sessionId);
    for (const op of ops) {
      const written =
        op.activity !== undefined
          ? yield* outbox.activity(sessionId, op.activity, op.key)
          : op.plan !== undefined
            ? yield* outbox.plan(sessionId, op.plan, op.key)
            : yield* store.markMirrored(sessionId, op.key);
      keys.add(op.key);
      if (!written) continue;
      const session = yield* store.getSession(sessionId);
      if (session === null) return;
      let pending = session.pending;
      const added = op.pending;
      if (added !== undefined) {
        pending = [...pending.filter((entry) => entry.requestId !== added.requestId), added];
      }
      if (op.clearPending !== undefined) {
        pending = pending.filter((entry) => entry.requestId !== op.clearPending);
      }
      yield* patch(sessionId, {
        pending,
        ...(op.state === undefined ? {} : { state: op.state }),
      });
    }
  });

  const syncPullRequests = Effect.fn("LinearAgentMirror.syncPullRequests")(function* (
    sessionId: string,
    urls: ReadonlyArray<string>,
  ) {
    for (const url of urls) {
      const session = yield* store.getSession(sessionId);
      if (session === null || session.prUrls.includes(url)) continue;
      const written = yield* outbox.externalUrls(
        sessionId,
        { added: [{ label: "Pull request", url }] },
        `pr:${url}`,
      );
      if (written) yield* patch(sessionId, { prUrls: [...session.prUrls, url] });
    }
  });

  const staleNote = Effect.fn("LinearAgentMirror.staleNote")(function* (
    session: SessionRow,
    work: string | null,
  ) {
    if (session.state !== "working") return;
    const now = yield* Clock.currentTimeMillis;
    if (now - Date.parse(session.lastActivityAt) < STALE_AFTER_MS) return;
    yield* outbox.activity(
      session.sessionId,
      thought(`Still working: ${work ?? "waiting for the agent"}`, true),
      `stale:${session.lastActivityAt}`,
    );
  });

  /** Unlinking the issue in J4 ends the session: one final response, then no more mirroring. */
  const endIfUnlinked = Effect.fn("LinearAgentMirror.endIfUnlinked")(function* (
    session: SessionRow,
    issueLinked: boolean,
  ) {
    if (issueLinked) return false;
    // Pruned keys took the marker along; an attached session was linked from its start.
    const wasLinked =
      (yield* store.isMirrored(session.sessionId, "linked")) ||
      (session.origin === "attached" &&
        !(yield* store.isMirrored(session.sessionId, LinearAgentSessions.OPENING_KEY)));
    if (!wasLinked) return false;
    yield* outbox.activity(session.sessionId, response("Unlinked in J4 Code"), "unlinked");
    yield* patch(session.sessionId, { state: "ended", pending: [] });
    return true;
  });

  const noteOffline = Effect.fn("LinearAgentMirror.noteOffline")(function* (
    session: SessionRow,
    message: string,
  ) {
    const bucket = Math.floor((yield* Clock.currentTimeMillis) / OFFLINE_NOTE_EVERY_MS);
    yield* outbox.activity(session.sessionId, thought(message, true), `offline:${bucket}`);
  });

  const mirrorChat = Effect.fn("LinearAgentMirror.mirrorChat")(function* (session: SessionRow) {
    if (session.threadId === null) return;
    const keys = yield* keysOf(session.sessionId);
    const read = yield* hostFor(session)
      .readThread(session.threadId, session.issueIdentifier, (run) =>
        runNeedsItems(run, (key) => keys.has(key)),
      )
      .pipe(Effect.result);
    if (read._tag === "Failure") {
      // A machine that is down keeps its session; the next sweep reads again.
      if (session.environmentId === null) return yield* read.failure;
      return yield* noteOffline(session, read.failure.message);
    }
    const snapshot = read.success;
    if (snapshot === null) return;
    if (yield* endIfUnlinked(session, snapshot.issueLinked)) return;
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
    yield* apply(session.sessionId, mirror.ops);
    yield* syncPullRequests(session.sessionId, snapshot.pullRequestUrls);
    const fresh = yield* store.getSession(session.sessionId);
    if (fresh !== null && mirror.activeRun) yield* staleNote(fresh, mirror.currentWork);
  });

  const mirrorPipeline = Effect.fn("LinearAgentMirror.mirrorPipeline")(function* (
    session: SessionRow,
  ) {
    if (session.pipelineRunId === null) return;
    const run = yield* host.readRun(session.pipelineRunId);
    const sessionId = session.sessionId;
    // Only the parent's links and pull requests matter; its items are the run's own business.
    const parent =
      session.threadId === null
        ? null
        : yield* host.readThread(session.threadId, session.issueIdentifier, () => false);
    if (parent !== null && (yield* endIfUnlinked(session, parent.issueLinked))) return;
    const keys = yield* keysOf(sessionId);
    const total = run.steps.length;
    const fingerprint = run.steps.map((step) => step.status).join(",");
    const ops: MirrorOp[] = [
      { key: `plan:${run.id}:${fingerprint}`, plan: planFromPipelineRun(run) },
    ];
    let currentWork: string | null = null;
    let activeThread = false;
    const prUrls: string[] = [];
    const threadIds: string[] = [];

    for (const step of run.steps) {
      const name = run.definition.steps[step.index]?.name ?? step.stepId;
      if (step.attempt > 0) {
        ops.push({
          key: `step:${run.id}:${step.index}:${step.attempt}`,
          activity: thought(stepHeader(step.index, total, name)),
        });
      }
      if (step.status === "running") currentWork = `step ${step.index + 1}/${total}: ${name}`;
      if (step.childThreadId === null) continue;
      threadIds.push(step.childThreadId);
      watch(step.childThreadId, sessionId);
      const snapshot = yield* host.readThread(
        step.childThreadId,
        session.issueIdentifier,
        (child) => runNeedsItems(child, (key) => keys.has(key)),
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
      ops.push(...mirror.ops);
      if (mirror.activeRun) activeThread = true;
      if (mirror.currentWork !== null) currentWork = mirror.currentWork;
    }

    if (run.status === "paused" && run.pauseReason !== null) {
      const index = run.currentStepIndex;
      const attempt = run.steps[index]?.attempt ?? 0;
      const gate = run.pauseReason === "awaiting_continue";
      const options = gate ? GATE_OPTIONS : ESCALATION_OPTIONS;
      const pending: PendingElicitation = {
        kind: gate ? "gate" : "escalation",
        runId: run.id,
        stepIndex: index,
        options: options.map((option) => ({ ...option })),
      };
      ops.push({
        key: `${pending.kind}:${run.id}:${index}:${attempt}:${run.pauseReason}`,
        activity: selectActivity(
          gate ? gateBody(run, index) : escalationBody(run, index),
          pending.options,
        ),
        pending,
        state: "awaiting-input",
      });
    }
    // Answered in J4 first: the run moved on while Linear still waits on the old question.
    const stillWaiting = (waiting: PendingElicitation) =>
      run.status === "paused" &&
      run.currentStepIndex === waiting.stepIndex &&
      (run.pauseReason === "awaiting_continue") === (waiting.kind === "gate");
    const isRunQuestion = (waiting: PendingElicitation) =>
      waiting.kind === "gate" || waiting.kind === "escalation";
    for (const waiting of session.pending) {
      if (!isRunQuestion(waiting) || stillWaiting(waiting)) continue;
      const attempt = run.steps[waiting.stepIndex ?? 0]?.attempt ?? 0;
      ops.push({
        key: `answered:${waiting.kind}:${run.id}:${waiting.stepIndex}:${attempt}`,
        activity: thought("Answered in J4 Code"),
      });
    }

    if (parent !== null) prUrls.unshift(...parent.pullRequestUrls);

    yield* apply(sessionId, ops);
    const afterAnswer = yield* store.getSession(sessionId);
    if (afterAnswer !== null) {
      const live = afterAnswer.pending.filter(
        (waiting) => !isRunQuestion(waiting) || stillWaiting(waiting),
      );
      if (live.length !== afterAnswer.pending.length) {
        yield* patch(sessionId, {
          pending: live,
          ...(afterAnswer.state === "awaiting-input" && live.length === 0
            ? { state: "working" as const }
            : {}),
        });
      }
    }

    if (run.status === "completed") {
      yield* syncPullRequests(sessionId, prUrls);
      const fresh = yield* store.getSession(sessionId);
      const urls = fresh?.prUrls ?? [];
      const written = yield* outbox.activity(
        sessionId,
        response(pipelineSummary(run, urls)),
        `done:${run.id}`,
      );
      keys.add(`done:${run.id}`);
      if (written) yield* patch(sessionId, { state: "done", pending: [] });
    } else if (run.status === "cancelled") {
      const key = `stopped:run:${run.id}`;
      const written = yield* outbox.activity(sessionId, response("Stopped from J4 Code"), key);
      keys.add(key);
      if (written) yield* patch(sessionId, { state: "stopped", pending: [] });
    } else {
      yield* syncPullRequests(sessionId, prUrls);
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
              identifier: session.issueIdentifier,
              url: session.issueUrl,
              title: session.issueIdentifier,
              teamKey: session.issueIdentifier.split("-")[0] ?? session.issueIdentifier,
            },
          })
          .pipe(Effect.result);
        if (linked._tag === "Success") {
          yield* store.markMirrored(sessionId, linkKey);
          keys.add(linkKey);
        }
      }
      const fresh = yield* store.getSession(sessionId);
      if (fresh !== null && (run.status === "running" || activeThread)) {
        yield* staleNote(fresh, currentWork);
      }
    }
  });

  /**
   * Points "Open in J4 Code" at the current address. Set at launch it can be missing (no address
   * yet) or dead (the address changed), so each address is sent once while the session is active.
   */
  const syncOpenUrl = Effect.fn("LinearAgentMirror.syncOpenUrl")(function* (session: SessionRow) {
    if (session.threadId === null) return;
    const url = yield* hostFor(session).openUrl(session.threadId);
    if (url === null) return;
    const keys = yield* keysOf(session.sessionId);
    // Numbered, so a URL that comes back after another one is sent again.
    const sent = [...keys].flatMap((entry) => {
      const match = /^open:(\d+):(.*)$/.exec(entry);
      return match === null ? [] : [{ seq: Number(match[1]), url: match[2] }];
    });
    const latest = sent.reduce<{ seq: number; url: string | undefined }>(
      (best, entry) => (entry.seq > best.seq ? entry : best),
      { seq: 0, url: undefined },
    );
    if (latest.url === url) return;
    const key = `open:${latest.seq + 1}:${url}`;
    // `set` replaces the whole list, so the pull requests already added go with it.
    const set = [
      { label: "Open in J4 Code", url },
      ...session.prUrls.map((pr) => ({ label: "Pull request", url: pr })),
    ];
    yield* outbox.externalUrls(session.sessionId, { set }, key);
    keys.add(key);
  });

  // The session lock: the webhook handler rewrites the same row's `pending` from its own fiber.
  const reconcileSession: LinearAgentMirror["Service"]["reconcileSession"] = (sessionId) =>
    sessions
      .withSessionLock(
        sessionId,
        Effect.gen(function* () {
          const session = yield* store.getSession(sessionId);
          if (
            session === null ||
            (session.state !== "working" && session.state !== "awaiting-input")
          ) {
            return yield* forget(sessionId);
          }
          if (session.threadId !== null) watch(session.threadId, sessionId);
          if (session.kind === "pipeline" && session.pipelineRunId !== null) {
            yield* watchRun(sessionId, session.pipelineRunId);
          }
          yield* watchRemote(session);
          yield* syncOpenUrl(session);
          yield* session.kind === "pipeline" ? mirrorPipeline(session) : mirrorChat(session);
          // Finished by this very pass: the relay subscription goes with the work.
          if (session.environmentId !== null) {
            const after = yield* store.getSession(sessionId);
            if (after === null || (after.state !== "working" && after.state !== "awaiting-input")) {
              yield* FiberMap.remove(remoteWatchers, sessionId);
            }
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Linear agent mirror failed", { sessionId, cause }),
        ),
      );

  /** Rebuilds what is watched from the active sessions; returns the sessions new to it. */
  const refreshWatched = Effect.gen(function* () {
    const active = yield* store.listSessions({ activeOnly: true });
    const ids = new Set(active.map((session) => session.sessionId));
    const tracked = new Set([...known.keys(), ...[...watched.values()].flatMap((o) => [...o])]);
    for (const sessionId of tracked) {
      if (!ids.has(sessionId)) yield* forget(sessionId);
    }
    const added: string[] = [];
    for (const session of active) {
      if (session.threadId !== null && watch(session.threadId, session.sessionId)) {
        added.push(session.sessionId);
      }
    }
    return { active, added };
  });

  const reconcileAll: LinearAgentMirror["Service"]["reconcileAll"] = Effect.gen(function* () {
    const { active } = yield* refreshWatched;
    yield* Effect.forEach(active, (session) => reconcileSession(session.sessionId), {
      concurrency: 4,
      discard: true,
    });
  });

  /** One failed pass (the store dies on a database error) must not end the loop that repeats it. */
  const survive = (what: string) => (effect: Effect.Effect<void>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(`Linear agent mirror ${what} failed`, { cause }),
      ),
    );

  // Nothing dirty and no new work started means no database work at all.
  const tick = Effect.gen(function* () {
    const revision = yield* sessions.revision;
    if (revision !== seenRevision) {
      seenRevision = revision;
      const { added } = yield* refreshWatched;
      for (const sessionId of added) dirtySessions.add(sessionId);
    }
    if (dirtyThreads.size === 0 && dirtySessions.size === 0) return;
    const sessionIds = new Set(dirtySessions);
    dirtySessions.clear();
    for (const threadId of dirtyThreads) {
      for (const sessionId of watched.get(threadId) ?? []) sessionIds.add(sessionId);
    }
    dirtyThreads.clear();
    yield* Effect.forEach(sessionIds, reconcileSession, { concurrency: 4, discard: true });
  });

  const isFinished = (session: SessionRow) =>
    session.state === "done" || session.state === "error" || session.state === "stopped";

  /**
   * A run that starts in a thread whose chat session finished (done, failed, stopped) makes the
   * session active again. Sessions that ended never come back. Active sessions are listed too:
   * a reconcile holding the lock may be about to finish one on a snapshot without this run.
   */
  const reopenFor = Effect.fn("LinearAgentMirror.reopenFor")(function* (
    threadId: string,
    ordinal: number,
  ) {
    for (const candidate of yield* store.listChatSessions(threadId)) {
      yield* sessions
        .withSessionLock(
          candidate.sessionId,
          Effect.gen(function* () {
            const session = yield* store.getSession(candidate.sessionId);
            if (session === null || !isFinished(session)) return;
            if (!(yield* sessions.mayMirror(session))) return;
            // Pruned keys would post every earlier run again: count them as mirrored, by their
            // own keys, before the new run is read.
            if (!(yield* store.isMirrored(session.sessionId, LinearAgentSessions.OPENING_KEY))) {
              const snapshot = yield* host.readThread(
                threadId,
                session.issueIdentifier,
                () => false,
              );
              if (snapshot === null) return;
              // Unlinked meanwhile: an attached session ends; any other stays as it is rather
              // than post into an issue the thread may no longer belong to.
              if (!snapshot.issueLinked) {
                yield* endIfUnlinked(session, false);
                return;
              }
              for (const run of snapshot.runs) {
                if (run.ordinal >= ordinal) continue;
                for (const key of finishedRunKeys(run.id)) {
                  yield* store.markMirrored(session.sessionId, key);
                }
              }
              yield* store.markMirrored(session.sessionId, LinearAgentSessions.OPENING_KEY);
              yield* store.markMirrored(session.sessionId, "linked");
              known.delete(session.sessionId);
            }
            yield* sessions.activate(session.sessionId);
            dirtySessions.add(session.sessionId);
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Linear agent could not reopen a session", {
              sessionId: candidate.sessionId,
              cause,
            }),
          ),
        );
    }
  });

  /** An idle session is not watched, so its unlink is noticed on the link change itself. */
  const endUnlinkedIdle = Effect.fn("LinearAgentMirror.endUnlinkedIdle")(function* (
    threadId: string,
    links: ReadonlyArray<LinearAgentHost.HostIssueLink>,
  ) {
    for (const candidate of yield* store.listChatSessions(threadId)) {
      if (!isFinished(candidate)) continue;
      const issueLinked = links.some(
        (link) => link.tracker === "linear" && link.key === candidate.issueIdentifier,
      );
      if (issueLinked) continue;
      yield* sessions.withSessionLock(
        candidate.sessionId,
        Effect.gen(function* () {
          const session = yield* store.getSession(candidate.sessionId);
          if (session === null || !isFinished(session)) return;
          yield* endIfUnlinked(session, false);
        }),
      );
    }
  });

  const onEvent = Effect.fn("LinearAgentMirror.onEvent")(function* (
    event: LinearAgentHost.HostEvent,
  ) {
    if (event.kind === "run-created") yield* reopenFor(event.threadId, event.ordinal);
    if (event.kind === "issue-synced") yield* endUnlinkedIdle(event.threadId, event.links);
    if (watched.has(event.threadId)) dirtyThreads.add(event.threadId);
  });

  const start: LinearAgentMirror["Service"]["start"] = Effect.gen(function* () {
    yield* Stream.runForEach(host.events, handleEvent).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Linear agent mirror events ended", { cause }),
      ),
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

  const handleEvent: LinearAgentMirror["Service"]["handleEvent"] = (event) =>
    onEvent(event).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Linear agent mirror could not read an event", { cause }),
      ),
    );

  return LinearAgentMirror.of({ reconcileSession, reconcileAll, handleEvent, start });
});

/** Needs LinearAgentStore, LinearAgentOutbox, LinearAgentHost and LinearAgentSessions. */
export const layer = Layer.effect(LinearAgentMirror, make);
