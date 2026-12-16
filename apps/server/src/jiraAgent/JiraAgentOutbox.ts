/**
 * Ordered, durable delivery of the agent's comments to Jira. A created comment carries its row's
 * marker (a comment property on Cloud, a line of text on Data Center), so a POST whose answer was
 * lost is found again before the row is retried, and its id is stored as the agent's own.
 */
import type { IssueTrackerAccountId } from "@t3tools/contracts";
import { isUnauthorized, JiraApi, type JiraUser } from "@t3tools/issue-tracker-jira/server/JiraApi";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";

import { OUTBOX_PROPERTY, renderComment, textMarker } from "./JiraAgentComments.ts";
import { JiraAgentSiteLimiter, siteKey } from "./JiraAgentSiteLimiter.ts";
import * as JiraAgentStore from "./JiraAgentStore.ts";
import type { CommentSpec } from "./mirrorPlan.ts";
import { patchTestProgress } from "./testProgress.ts";

const MAX_ATTEMPTS = 12;
const PARKED_MS = 60_000;
const RECONNECT_RETRY_MS = 300_000;
/** The recovery scan reads this many of the issue's newest comments. */
const RECOVERY_WINDOW = 50;
/** A head that is due but was not delivered (a defect) is not retried in a busy loop. */
const MIN_IDLE_MS = 1_000;

const isoNow = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export class JiraAgentOutbox extends Context.Service<
  JiraAgentOutbox,
  {
    /** Queues a new comment. False when `mirrorKey` was already mirrored, so nothing was written. */
    readonly comment: (
      sessionId: string,
      spec: CommentSpec,
      mirrorKey?: string,
    ) => Effect.Effect<boolean>;
    /** Queues an edit of the comment `mirrorKey` names; the comment itself is queued before it. */
    readonly edit: (
      sessionId: string,
      mirrorKey: string,
      spec: CommentSpec,
    ) => Effect.Effect<boolean>;
    /**
     * Finds the comments of the issue's sessions that Jira accepted but whose row was never
     * marked sent, and stores them as the agent's own. The poller calls this before it treats a
     * comment as a person's; it waits for a delivery in flight.
     */
    readonly settle: (
      accountId: IssueTrackerAccountId | null,
      issueKey: string,
    ) => Effect.Effect<void>;
    /** Delivers what is due now, once. */
    readonly drain: Effect.Effect<void>;
    /** Starts the delivery worker if it is not running and has it look at the queue. */
    readonly start: Effect.Effect<void>;
  }
>()("t3/jiraAgent/JiraAgentOutbox") {}

const make = Effect.gen(function* () {
  const store = yield* JiraAgentStore.JiraAgentStore;
  const api = yield* JiraApi;
  const limiter = yield* JiraAgentSiteLimiter;
  const scope = yield* Effect.scope;
  // Held while a row is delivered and while a comment is looked up by its marker: whoever holds
  // it sees every comment this process posted as already stored.
  const drainLock = yield* Semaphore.make(1);

  const asAccount = <A, E, R>(
    accountId: IssueTrackerAccountId | null,
    effect: Effect.Effect<A, E, R>,
  ) => effect.pipe(Effect.provideService(IssueTrackerAccount, accountId));

  const specOf = (row: JiraAgentStore.OutboxRow) => row.payload["spec"] as CommentSpec;

  /** Only a comment the agent's own Jira user wrote can be the one a lost POST created. */
  const byAgent = (author: JiraUser | null, account: JiraAgentStore.AgentAccountRow) => {
    if (author === null) return false;
    if (account.jiraUserId !== null && author.accountId === account.jiraUserId) return true;
    const same = (a: string | undefined, b: string | null) =>
      a !== undefined && b !== null && a.toLowerCase() === b.toLowerCase();
    return same(author.name, account.jiraUserName) || same(author.key, account.jiraUserKey);
  };

  /** The comment carrying this row's marker, when Jira kept a POST whose answer was lost. */
  const findPosted = Effect.fn("JiraAgentOutbox.findPosted")(function* (
    row: JiraAgentStore.OutboxRow,
    session: JiraAgentStore.SessionRow,
    account: JiraAgentStore.AgentAccountRow,
  ) {
    const recent = yield* limiter.call(
      siteKey(account.site),
      api.getRecentComments(session.issueKey, RECOVERY_WINDOW),
    );
    const marker = textMarker(row.markerId);
    return (
      recent.find((comment) => {
        if (!byAgent(comment.author, account)) return false;
        if (comment.properties[OUTBOX_PROPERTY] === row.markerId) return true;
        return (
          typeof comment.body === "string" &&
          comment.body.split("\n").some((line) => line.trim() === marker)
        );
      })?.id ?? null
    );
  });

  const recover = Effect.fn("JiraAgentOutbox.recover")(function* (
    row: JiraAgentStore.OutboxRow,
    session: JiraAgentStore.SessionRow,
    account: JiraAgentStore.AgentAccountRow,
  ) {
    const found = yield* asAccount(session.accountId, findPosted(row, session, account));
    if (found === null) return false;
    yield* store.markOutboxSent(row.sessionId, row.seq, found);
    return true;
  });

  const deliver = Effect.fn("JiraAgentOutbox.deliver")(function* (
    row: JiraAgentStore.OutboxRow,
    session: JiraAgentStore.SessionRow,
    site: string,
  ) {
    const isCreate = row.kind === "comment";
    const spec = specOf(row);
    const dataCenter = yield* api.dataCenter;
    const mention =
      session.triggerPersonId === null
        ? null
        : { id: session.triggerPersonId, name: session.triggerPersonName };
    const body = renderComment(spec, {
      dataCenter,
      mention,
      markerId: isCreate && dataCenter ? row.markerId : undefined,
    });
    const audience = session.meta["serviceDesk"] === true ? ("internal" as const) : undefined;
    if (isCreate) {
      const created = yield* limiter.call(
        site,
        api.addComment(
          session.issueKey,
          body,
          audience,
          dataCenter ? undefined : { properties: [{ key: OUTBOX_PROPERTY, value: row.markerId }] },
        ),
      );
      yield* store.markOutboxSent(row.sessionId, row.seq, created.id);
      return;
    }
    const mirrorKey = row.payload["mirrorKey"];
    const target =
      typeof mirrorKey === "string" ? yield* store.getMirrored(row.sessionId, mirrorKey) : null;
    if (target?.jiraCommentId == null) {
      // The comment it would edit was never posted (it was dropped): nothing to change.
      yield* store.markOutboxSent(row.sessionId, row.seq, null);
      return;
    }
    yield* limiter.call(
      site,
      api.editComment(session.issueKey, target.jiraCommentId, body, audience),
    );
    yield* store.markOutboxSent(row.sessionId, row.seq, null);
  });

  const deliverRow = Effect.fn("JiraAgentOutbox.deliverRow")(function* (
    row: JiraAgentStore.OutboxRow,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const session = yield* store.getSession(row.sessionId);
    if (session === null) {
      yield* store.markOutboxFailed(row.sessionId, row.seq);
      return;
    }
    const account = yield* store.getAccount(session.accountId);
    if (account === null) {
      yield* store.markOutboxFailed(row.sessionId, row.seq);
      return;
    }
    if (account.status !== "connected") {
      // Parked, not lost: a reconnect resumes the queue.
      yield* store.rescheduleOutbox(row.sessionId, row.seq, row.attempts, now + PARKED_MS);
      return;
    }
    const site = siteKey(account.site);
    const isCreate = row.kind === "comment";

    const attempt = Effect.gen(function* () {
      // A row that may already have been posted (an earlier try, or a crash) is looked up first.
      if (isCreate && row.attempts > 0 && (yield* recover(row, session, account))) {
        return "recovered";
      }
      // Written before the POST: from here on the comment may exist without us knowing.
      if (isCreate) {
        yield* store.rescheduleOutbox(row.sessionId, row.seq, row.attempts + 1, now);
      }
      yield* asAccount(session.accountId, deliver(row, session, site));
      return "sent";
    });

    const result = yield* attempt.pipe(Effect.result);
    const after = yield* Clock.currentTimeMillis;
    if (result._tag === "Success") {
      yield* store.updateSession(row.sessionId, { lastActivityAt: isoNow(after) }, isoNow(after));
      yield* patchTestProgress(store, row.sessionId, { commentPosted: true });
      return;
    }
    const error = result.failure;
    // The pre-incremented attempt of a create stays counted, so recovery runs before the retry.
    const kept = isCreate ? row.attempts + 1 : row.attempts;
    if (isUnauthorized(error)) {
      yield* store.patchAccount(session.accountId, { status: "needs-reconnect" }, isoNow(after));
      yield* store.rescheduleOutbox(row.sessionId, row.seq, kept, after + RECONNECT_RETRY_MS);
      return;
    }
    if (error.reason === "rate-limited") {
      const retryAt = error.retryAt ?? after + Math.min(60_000, 2 ** (row.attempts + 1) * 1000);
      yield* limiter.hold(site, retryAt);
      yield* store.rescheduleOutbox(row.sessionId, row.seq, kept, retryAt);
      return;
    }
    if (error.reason === "not-found") {
      // The issue or the comment is gone; there is nobody to tell.
      yield* Effect.logWarning("Dropping a Jira agent comment: the issue or comment is gone", {
        sessionId: row.sessionId,
        kind: row.kind,
      });
      yield* store.markOutboxFailed(row.sessionId, row.seq);
      return;
    }
    const attempts = row.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      yield* Effect.logWarning("Dropping a Jira agent comment after repeated failures", {
        sessionId: row.sessionId,
        kind: row.kind,
        reason: error.reason,
        operation: error.operation,
      });
      yield* store.markOutboxFailed(row.sessionId, row.seq);
      return;
    }
    yield* store.rescheduleOutbox(
      row.sessionId,
      row.seq,
      attempts,
      after + Math.min(300_000, 2 ** attempts * 1000),
    );
  });

  const drainSession = Effect.fn("JiraAgentOutbox.drainSession")(function* (sessionId: string) {
    // FIFO: only the head runs, and only once it is due.
    for (;;) {
      const head = yield* store.headOfOutbox(sessionId);
      if (head === null) return;
      const now = yield* Clock.currentTimeMillis;
      if (head.nextAttemptAt > now) return;
      yield* deliverRow(head);
      const next = yield* store.headOfOutbox(sessionId);
      if (next === null || next.seq === head.seq) return;
    }
  });

  const drain: JiraAgentOutbox["Service"]["drain"] = drainLock.withPermits(1)(
    Effect.gen(function* () {
      const sessions = yield* store.sessionsWithPending;
      yield* Effect.forEach(
        sessions,
        (sessionId) =>
          drainSession(sessionId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Jira agent outbox delivery failed", { sessionId, cause }),
            ),
          ),
        { concurrency: 4, discard: true },
      );
    }),
  );

  const settle: JiraAgentOutbox["Service"]["settle"] = (accountId, issueKey) =>
    drainLock
      .withPermits(1)(
        Effect.gen(function* () {
          const account = yield* store.getAccount(accountId);
          if (account === null || account.status !== "connected") return;
          const sessions = (yield* store.listSessions({ accountId, limit: 20 })).filter(
            (session) => session.issueKey === issueKey,
          );
          for (const session of sessions) {
            const head = yield* store.headOfOutbox(session.sessionId);
            if (head === null || head.kind !== "comment" || head.attempts === 0) continue;
            yield* recover(head, session, account).pipe(Effect.orElseSucceed(() => false));
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Jira agent comment lookup failed", { issueKey, cause }),
        ),
      );

  // One worker, woken by enqueues (coalesced in a one-slot queue) or by a timer set to the
  // earliest due head. It starts with the first enqueue, so an unused agent runs nothing.
  const wake = yield* Queue.sliding<void>(1);
  let running = false;

  const waitForWork = Effect.gen(function* () {
    const dueAt = yield* store.nextOutboxAttemptAt;
    if (dueAt === null) return yield* Queue.take(wake);
    const now = yield* Clock.currentTimeMillis;
    yield* Queue.take(wake).pipe(
      Effect.timeoutOption(Duration.millis(Math.max(dueAt - now, MIN_IDLE_MS))),
    );
  });

  const worker = Effect.forever(
    drain.pipe(
      Effect.andThen(waitForWork),
      Effect.catchDefect((defect) =>
        Effect.logWarning("Jira agent outbox worker failed", { defect }),
      ),
    ),
  );

  const start: JiraAgentOutbox["Service"]["start"] = Effect.gen(function* () {
    yield* Queue.offer(wake, undefined);
    if (running) return;
    running = true;
    yield* Effect.forkIn(worker, scope);
  });

  const enqueue = Effect.fn("JiraAgentOutbox.enqueue")(function* (input: {
    readonly sessionId: string;
    readonly kind: "comment" | "edit";
    readonly payload: Readonly<Record<string, unknown>>;
    readonly mirrorKey: string | undefined;
  }) {
    const seq = yield* store.enqueue(input);
    if (seq !== null) yield* start;
    return seq !== null;
  });

  const comment: JiraAgentOutbox["Service"]["comment"] = (sessionId, spec, mirrorKey) =>
    enqueue({ sessionId, kind: "comment", payload: { spec }, mirrorKey });
  const edit: JiraAgentOutbox["Service"]["edit"] = (sessionId, mirrorKey, spec) =>
    enqueue({ sessionId, kind: "edit", payload: { spec, mirrorKey }, mirrorKey: undefined });

  return JiraAgentOutbox.of({ comment, edit, settle, drain, start });
});

/** Needs JiraAgentStore, JiraApi and JiraAgentSiteLimiter. */
export const layer = Layer.effect(JiraAgentOutbox, make);
