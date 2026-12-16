/**
 * Polling is the source of truth for what happened on Jira issues; a webhook only wakes it sooner.
 * Per agent account the poller searches for issues that changed, reads each one's change history
 * and comments past a stored cursor, and hands the resulting events to the session code through
 * `JiraAgentPollerHooks`. A webhook calls `wake`, which runs the same `processIssue` path.
 */
import type { IssueTrackerAccountId } from "@t3tools/contracts";
import { isUnauthorized, type JiraAgentIssue } from "@t3tools/issue-tracker-jira/server/JiraApi";
import { JiraApi } from "@t3tools/issue-tracker-jira/server/JiraApi";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import { detectEvents, type IssueEvent } from "./JiraAgentIngress.ts";
import * as JiraAgentSiteLimiter from "./JiraAgentSiteLimiter.ts";
import { siteKey } from "./JiraAgentSiteLimiter.ts";
import * as JiraAgentStore from "./JiraAgentStore.ts";
import { accountKey, ACTIVE_STATES, type AgentAccountRow } from "./JiraAgentStore.ts";

/** How far before the last pass a search and a first sighting reach back, for clock skew and lag. */
export const POLL_MARGIN_MS = 2 * 60_000;
const POLL_INTERVAL_MS = 30_000;
/** The safety sweep that replaces the fast poll while webhooks arrive. */
const SWEEP_INTERVAL_MS = 5 * 60_000;
const WEBHOOK_RECENT_MS = 10 * 60_000;
const SEARCH_PAGE = 50;
const MAX_SEARCH_PAGES = 20;
/** First delay before a failed webhook wake is tried again; it doubles up to the max. */
const WAKE_RETRY_MS = 30_000;
const WAKE_RETRY_MAX_MS = 15 * 60_000;
const DELIVERY_TTL_MS = 7 * 24 * 60 * 60_000;
const OUTBOX_TTL_MS = 7 * 24 * 60 * 60_000;
const MIRROR_TTL_MS = 30 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;

/** 30 s, or the 5 minute sweep when a webhook arrived within the last 10 minutes. */
export const pollInterval = (input: {
  readonly lastDeliveryAt: number | null;
  readonly now: number;
}): number =>
  input.lastDeliveryAt !== null && input.now - input.lastDeliveryAt <= WEBHOOK_RECENT_MS
    ? SWEEP_INTERVAL_MS
    : POLL_INTERVAL_MS;

/** A JQL string literal. */
export const escapeJql = (value: string): string =>
  `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/\r?\n/gu, " ")}"`;

/**
 * The labels that name a pipeline, as written in Jira: no spaces, so `-` or `_` stands in for each
 * run of spaces, `-` and `_`, in lower and original case. Jira's `labels in` is exact.
 */
function pipelineLabelVariants(names: ReadonlyArray<string>): ReadonlyArray<string> {
  const labels = new Set<string>();
  for (const raw of names) {
    const words = raw.split(/[\s_-]+/u).filter((word) => word !== "");
    if (words.length === 0) continue;
    for (const joiner of ["-", "_"]) {
      const slug = words.join(joiner);
      labels.add(`j4:pipeline/${slug}`);
      labels.add(`j4:pipeline/${slug.toLowerCase()}`);
    }
  }
  return [...labels];
}

/**
 * The search for issues that may hold new work for the agent. Changed since `sinceMs`, and either
 * (in a routed project: assigned to the agent when it is a bot, or labelled for J4) or one of the
 * issues with active sessions (which can be stopped or answered with a plain comment). `sinceMs` is
 * epoch milliseconds, which JQL reads without a time zone. Null when there is nothing to look for.
 */
export function buildJql(input: {
  readonly sinceMs: number;
  readonly projectKeys: ReadonlyArray<string>;
  readonly botOnly: boolean;
  /** The Jira user to match `assignee` against. */
  readonly assignee: string | null;
  readonly pipelineNames: ReadonlyArray<string>;
  readonly activeIssueKeys: ReadonlyArray<string>;
  /** False when the agent is off: only the issues with active sessions are read. */
  readonly triggers: boolean;
}): string | null {
  const clauses: Array<string> = [];
  if (input.triggers && input.projectKeys.length > 0) {
    const triggers: Array<string> = [];
    if (input.botOnly && input.assignee !== null && input.assignee !== "") {
      triggers.push(`assignee = ${escapeJql(input.assignee)}`);
    }
    const labels = ["j4", "j4:chat", ...pipelineLabelVariants(input.pipelineNames)];
    triggers.push(`labels in (${labels.map(escapeJql).join(", ")})`);
    clauses.push(
      `(project in (${input.projectKeys.map(escapeJql).join(", ")}) AND (${triggers.join(" OR ")}))`,
    );
  }
  if (input.activeIssueKeys.length > 0) {
    clauses.push(`key in (${input.activeIssueKeys.map(escapeJql).join(", ")})`);
  }
  if (clauses.length === 0) return null;
  const since = Math.max(0, Math.floor(input.sinceMs));
  return `updated >= ${since} AND (${clauses.join(" OR ")}) ORDER BY updated ASC`;
}

export interface IssueEvents {
  readonly account: AgentAccountRow;
  readonly issue: JiraAgentIssue;
  readonly events: ReadonlyArray<IssueEvent>;
  readonly via: "webhook" | "poll";
}

/** What the poller needs from the session code and the settings. Provided by the runtime. */
export class JiraAgentPollerHooks extends Context.Service<
  JiraAgentPollerHooks,
  {
    /**
     * Receives each issue's new events, oldest first, and returns once they are handled. A
     * failure leaves the issue's cursor where it was, so the events come again.
     */
    readonly onEvents: (input: IssueEvents) => Effect.Effect<void>;
    /** Names of the pipelines a `j4:pipeline/<name>` label may select. */
    readonly pipelineNames: Effect.Effect<ReadonlyArray<string>>;
    /** The master switch is on and the managed policy allows the agent. */
    readonly allowed: Effect.Effect<boolean>;
    /** Stops a session whose issue is gone or hidden from the account, without a comment. */
    readonly issueGone: (sessionId: string) => Effect.Effect<void>;
  }
>()("t3/jiraAgent/JiraAgentPoller/JiraAgentPollerHooks") {}

export type IssueOutcome =
  | { readonly _tag: "processed"; readonly events: number }
  /** Account missing or needing reconnect. */
  | { readonly _tag: "skipped" }
  | { readonly _tag: "not-found" }
  | { readonly _tag: "unauthorized" }
  | { readonly _tag: "failed" };

export interface PollSummary {
  readonly issues: number;
  readonly events: number;
  readonly status: "ok" | "skipped" | "unauthorized" | "failed";
}

export class JiraAgentPoller extends Context.Service<
  JiraAgentPoller,
  {
    /** One search-and-compare pass for the account. */
    readonly pollOnce: (accountId: IssueTrackerAccountId | null) => Effect.Effect<PollSummary>;
    /**
     * Reads one issue and compares it with its cursors, the code path of polls and webhooks alike.
     * `seedFrom` (epoch ms) is where a first sighting starts reading; default now minus the margin.
     */
    readonly processIssue: (
      accountId: IssueTrackerAccountId | null,
      issueKey: string,
      options?: { readonly via?: "webhook" | "poll"; readonly seedFrom?: number },
    ) => Effect.Effect<IssueOutcome>;
    /** A webhook arrived for this issue: process it now instead of at the next poll. */
    readonly wake: (input: {
      readonly accountId: IssueTrackerAccountId | null;
      readonly issueKey: string;
      readonly receivedAt?: number;
    }) => Effect.Effect<void>;
    /**
     * Whether the loop has work: the agent is allowed and an account is connected, or a session is
     * active, or the outbox holds comments. A runtime starts `run` only while this is true.
     */
    readonly shouldRun: Effect.Effect<boolean>;
    /** Loops until `shouldRun` turns false, then returns. Restart it when stored state changes. */
    readonly run: Effect.Effect<void>;
  }
>()("t3/jiraAgent/JiraAgentPoller") {}

interface Wake {
  readonly accountId: IssueTrackerAccountId | null;
  readonly issueKey: string;
  readonly receivedAt: number | undefined;
}

interface SearchHit {
  readonly key: string;
  readonly updated: string;
}

const issueId = (accountId: IssueTrackerAccountId | null, issueKey: string) =>
  `${accountKey(accountId)}\u0000${issueKey}`;

/** Jira writes `+0200`; some runtimes only read `+02:00`. */
const millis = (at: string) => Date.parse(at.replace(/([+-]\d{2})(\d{2})$/u, "$1:$2"));

const make = Effect.gen(function* () {
  const store = yield* JiraAgentStore.JiraAgentStore;
  const api = yield* JiraApi;
  const hooks = yield* JiraAgentPollerHooks;
  const wakes = yield* Queue.unbounded<Wake>();
  /** Issues with a wake in `wakes`, so a burst of deliveries queues each issue once. */
  const queued = new Set<string>();
  /** Failed webhook wakes, tried again once due. */
  const wakeRetries = new Map<string, { wake: Wake; attempts: number; dueAt: number }>();
  /** Per account, issues whose last read failed, with where a first sighting starts reading. */
  const pollRetries = new Map<string, Map<string, number>>();
  const issueLocks = yield* KeyedLock.make<string>();
  const nextDue = new Map<string, number>();
  let lastPruneAt = 0;

  const asAccount = <A, E, R>(
    accountId: IssueTrackerAccountId | null,
    effect: Effect.Effect<A, E, R>,
  ) => effect.pipe(Effect.provideService(IssueTrackerAccount, accountId));

  const { call, callEach } = yield* JiraAgentSiteLimiter.JiraAgentSiteLimiter;

  const markNeedsReconnect = Effect.fn("JiraAgentPoller.markNeedsReconnect")(function* (
    accountId: IssueTrackerAccountId | null,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* store.patchAccount(accountId, { status: "needs-reconnect" }, now);
    yield* Effect.logWarning("Jira agent account needs reconnect", {
      account: accountKey(accountId),
    });
  });

  const classify = (accountId: IssueTrackerAccountId | null) => (error: IssueTrackerError) =>
    isUnauthorized(error)
      ? markNeedsReconnect(accountId).pipe(Effect.as<IssueOutcome>({ _tag: "unauthorized" }))
      : error.reason === "not-found"
        ? Effect.succeed<IssueOutcome>({ _tag: "not-found" })
        : Effect.logWarning("Jira agent issue read failed", {
            account: accountKey(accountId),
            reason: error.reason,
            operation: error.operation,
          }).pipe(Effect.as<IssueOutcome>({ _tag: "failed" }));

  /**
   * The issue is gone or hidden from the account: its active session stops without a comment, and
   * its deliveries are done, so it leaves the search and is not woken again.
   */
  const forgetIssue = Effect.fn("JiraAgentPoller.forgetIssue")(function* (
    accountId: IssueTrackerAccountId | null,
    issueKey: string,
    now: number,
  ) {
    const session = yield* store.latestForIssue(accountId, issueKey);
    if (session !== null && ACTIVE_STATES.includes(session.state)) {
      yield* hooks.issueGone(session.sessionId);
    }
    yield* store.markDeliveriesProcessed({ accountId, issueKey, upTo: now, now });
  });

  const processIssue: JiraAgentPoller["Service"]["processIssue"] = Effect.fn(
    "JiraAgentPoller.processIssue",
  )(function* (accountId, issueKey, options) {
    const account = yield* store.getAccount(accountId);
    if (account === null || account.status !== "connected") return { _tag: "skipped" } as const;
    const via = options?.via ?? "poll";
    const site = siteKey(account.site);
    const startedAt = yield* Clock.currentTimeMillis;
    const seedFrom = options?.seedFrom ?? startedAt - POLL_MARGIN_MS;

    const compare = Effect.fn("JiraAgentPoller.compareIssue")(function* (issue: JiraAgentIssue) {
      const cursor = yield* store.getCursor(accountId, issue.key);
      const seededAt = cursor?.seededAt ?? seedFrom;
      const history = yield* callEach(site, (gate) =>
        api.changelogSince(
          cursor?.lastHistoryId != null
            ? { key: issue.key, afterId: cursor.lastHistoryId, gate }
            : { key: issue.key, createdAfter: seededAt, gate },
        ),
      );
      const comments = yield* callEach(site, (gate) =>
        api.commentsSince(
          cursor?.lastCommentId != null
            ? { key: issue.key, afterId: cursor.lastCommentId, gate }
            : { key: issue.key, createdAfter: seededAt, gate },
        ),
      );
      if (history.truncated || comments.truncated) {
        yield* Effect.logWarning("Jira agent read only part of an issue's history", {
          issue: issue.key,
          history: history.truncated,
          comments: comments.truncated,
        });
      }
      const ownCommentIds = yield* store.ownCommentIds(
        accountId,
        comments.comments.map((comment) => comment.id),
      );
      const session = yield* store.latestForIssue(accountId, issue.key);
      const detected = detectEvents({
        account: {
          botOnly: account.botOnly,
          jiraUser: {
            ...(account.jiraUserId === null ? {} : { accountId: account.jiraUserId }),
            ...(account.jiraUserName === null ? {} : { name: account.jiraUserName }),
            ...(account.jiraUserKey === null ? {} : { key: account.jiraUserKey }),
          },
        },
        issue,
        histories: history.histories,
        latestHistoryId: history.latestId,
        comments: comments.comments,
        ownCommentIds,
        cursor,
        seededAt,
        session: session === null ? null : { state: session.state, startedBy: session.startedBy },
      });
      if (detected.events.length > 0) {
        const handled = yield* hooks
          .onEvents({ account, issue, events: detected.events, via })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("Jira agent events failed", {
                issue: issue.key,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        if (!handled) return { _tag: "failed" } as const;
      }
      yield* store.saveCursor(accountId, issue.key, {
        ...detected.cursor,
        issueUpdated: issue.updated,
      });
      for (const key of new Set([issueKey, issue.key])) {
        yield* store.markDeliveriesProcessed({
          accountId,
          issueKey: key,
          upTo: startedAt,
          now: startedAt,
        });
      }
      return { _tag: "processed", events: detected.events.length } as const;
    });

    // Polls, webhooks and the setup test may read one issue at once; one at a time, the second
    // reads the cursor the first saved instead of replaying the same events.
    const read = call(site, api.getAgentIssue(issueKey)).pipe(
      Effect.flatMap((issue) => issueLocks.withLock(issueId(accountId, issue.key), compare(issue))),
    );

    const outcome = yield* asAccount(accountId, read).pipe(Effect.catch(classify(accountId)));
    if (outcome._tag === "not-found") yield* forgetIssue(accountId, issueKey, startedAt);
    return outcome;
  });

  const search = Effect.fn("JiraAgentPoller.search")(function* (
    account: AgentAccountRow,
    jql: string | null,
  ) {
    const hits = new Map<string, string>();
    const done = (truncated: boolean) => ({
      hits: [...hits].map(([key, updated]): SearchHit => ({ key, updated })),
      truncated,
    });
    if (jql === null) return done(false);
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
      const result = yield* call(
        siteKey(account.site),
        api.search({ jql, limit: SEARCH_PAGE, pageToken }),
      );
      for (const issue of result.issues) hits.set(issue.key, issue.fields.updated);
      if (result.nextPageToken === null || result.issues.length === 0) return done(false);
      pageToken = result.nextPageToken;
    }
    return done(true);
  });

  /**
   * Searches with the active sessions' keys. Jira refuses the whole query when one of those issues
   * is gone, so on a refusal it searches without them and lists them to read one by one.
   */
  const find = Effect.fn("JiraAgentPoller.find")(function* (
    account: AgentAccountRow,
    query: Omit<Parameters<typeof buildJql>[0], "activeIssueKeys">,
  ) {
    const activeKeys = yield* store.activeIssueKeys(account.accountId);
    const run = (activeIssueKeys: ReadonlyArray<string>) =>
      asAccount(account.accountId, search(account, buildJql({ ...query, activeIssueKeys })));
    return yield* run(activeKeys).pipe(
      Effect.map((found) => ({ ...found, direct: [] as ReadonlyArray<string> })),
      Effect.catchIf(
        (error) => !isUnauthorized(error) && activeKeys.length > 0,
        () => run([]).pipe(Effect.map((found) => ({ ...found, direct: activeKeys }))),
      ),
    );
  });

  const pollOnce: JiraAgentPoller["Service"]["pollOnce"] = Effect.fn("JiraAgentPoller.pollOnce")(
    function* (accountId) {
      const account = yield* store.getAccount(accountId);
      if (account === null || account.status !== "connected") {
        return { issues: 0, events: 0, status: "skipped" } as const;
      }
      const startedAt = yield* Clock.currentTimeMillis;
      const sinceMs = (account.lastPolledAt ?? startedAt) - POLL_MARGIN_MS;
      const allowed = yield* hooks.allowed;
      const routes = allowed ? yield* store.listRoutes(accountId) : [];
      const found = yield* find(account, {
        sinceMs,
        projectKeys: routes.filter((route) => route.enabled).map((route) => route.projectKey),
        botOnly: account.botOnly,
        assignee: account.jiraUserId ?? account.jiraUserName,
        pipelineNames: allowed ? yield* hooks.pipelineNames : [],
        triggers: allowed,
      }).pipe(Effect.result);
      if (found._tag === "Failure") {
        const outcome = yield* classify(accountId)(found.failure);
        return {
          issues: 0,
          events: 0,
          status: outcome._tag === "unauthorized" ? "unauthorized" : "failed",
        } as const;
      }
      const { hits, truncated, direct } = found.success;
      const retryKey = accountKey(accountId);
      const retries = pollRetries.get(retryKey) ?? new Map<string, number>();
      const failed = new Map<string, number>();
      const seen = new Set<string>();
      let events = 0;

      // Failed issues first, read directly; then active sessions the search could not name; then
      // the hits whose `updated` moved since they were last read.
      const work: Array<{
        readonly key: string;
        readonly seedFrom: number;
        readonly updated?: string;
      }> = [
        ...[...retries].map(([key, seedFrom]) => ({ key, seedFrom })),
        ...direct.map((key) => ({ key, seedFrom: sinceMs })),
        ...hits.map((hit) => ({ key: hit.key, seedFrom: sinceMs, updated: hit.updated })),
      ];
      for (const item of work) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        if (item.updated !== undefined) {
          const cursor = yield* store.getCursor(accountId, item.key);
          if (cursor?.issueUpdated === item.updated) continue;
        }
        const outcome = yield* processIssue(accountId, item.key, {
          via: "poll",
          seedFrom: item.seedFrom,
        });
        if (outcome._tag === "unauthorized") {
          return { issues: hits.length, events, status: "unauthorized" } as const;
        }
        if (outcome._tag === "processed") events += outcome.events;
        if (outcome._tag === "failed") {
          failed.set(item.key, item.seedFrom);
          // Stored like a delivery, so the retry survives a restart once the window has moved on.
          yield* store.insertDelivery({
            deliveryId: `poll-retry:${issueId(accountId, item.key)}:${item.seedFrom}`,
            accountId,
            issueKey: item.key,
            receivedAt: item.seedFrom + POLL_MARGIN_MS,
          });
        }
      }
      if (failed.size > 0) pollRetries.set(retryKey, failed);
      else pollRetries.delete(retryKey);

      // A search cut short at the page cap moves on only as far as it read (oldest change first).
      // The next search starts at the newest hit read (its margin is spent), so a burst larger than
      // the page cap inside one margin still moves on.
      const newest = truncated ? millis(hits.at(-1)?.updated ?? "") + POLL_MARGIN_MS : startedAt;
      if (!Number.isNaN(newest)) {
        const next = Math.max(account.lastPolledAt ?? 0, Math.min(newest, startedAt));
        yield* store.setLastPolledAt(accountId, next);
      }
      return {
        issues: hits.length,
        events,
        status: failed.size > 0 ? "failed" : "ok",
      } as const;
    },
  );

  const wake: JiraAgentPoller["Service"]["wake"] = (input) =>
    Effect.suspend(() => {
      const id = issueId(input.accountId, input.issueKey);
      if (queued.has(id)) return Effect.void;
      queued.add(id);
      return Queue.offer(wakes, {
        accountId: input.accountId,
        issueKey: input.issueKey,
        receivedAt: input.receivedAt,
      }).pipe(Effect.asVoid);
    });

  const connectedAccounts = store.listAccounts.pipe(
    Effect.map((accounts) => accounts.filter((account) => account.status === "connected")),
  );
  const shouldRun = Effect.gen(function* () {
    const [enabled, allowed, accounts, sessions, outbox] = yield* Effect.all([
      store.isEnabled,
      hooks.allowed,
      connectedAccounts,
      store.hasActiveSessions,
      store.hasPendingOutbox,
    ]);
    return (enabled && allowed && accounts.length > 0) || sessions || outbox;
  });

  const prune = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - lastPruneAt < PRUNE_EVERY_MS) return;
    lastPruneAt = now;
    yield* store.pruneDeliveries(now - DELIVERY_TTL_MS);
    yield* store.pruneFinished({
      outboxBefore: now - OUTBOX_TTL_MS,
      sessionsBefore: DateTime.formatIso(DateTime.makeUnsafe(now - MIRROR_TTL_MS)),
    });
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Jira agent prune failed", { cause })));

  const processWakes = Effect.fn("JiraAgentPoller.processWakes")(function* (
    batch: ReadonlyArray<Wake>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const due = [...wakeRetries.values()].filter((retry) => retry.dueAt <= now);
    const items = new Map<string, Wake>();
    for (const item of [...due.map((retry) => retry.wake), ...batch]) {
      const id = issueId(item.accountId, item.issueKey);
      if (!items.has(id)) items.set(id, item);
    }
    if (items.size === 0) return;
    const allowed = yield* hooks.allowed;
    for (const [id, item] of items) {
      if (!allowed) {
        const active = yield* store.activeIssueKeys(item.accountId);
        if (!active.includes(item.issueKey)) {
          wakeRetries.delete(id);
          yield* store.markDeliveriesProcessed({
            accountId: item.accountId,
            issueKey: item.issueKey,
            upTo: now,
            now,
          });
          continue;
        }
      }
      const outcome = yield* processIssue(item.accountId, item.issueKey, {
        via: "webhook",
        ...(item.receivedAt === undefined ? {} : { seedFrom: item.receivedAt - POLL_MARGIN_MS }),
      });
      if (outcome._tag !== "failed") {
        wakeRetries.delete(id);
        continue;
      }
      // Deliveries are durable, but only a restart reads them back: a comment trigger that only
      // a webhook can name is tried again here.
      const attempts = (wakeRetries.get(id)?.attempts ?? 0) + 1;
      const finished = yield* Clock.currentTimeMillis;
      wakeRetries.set(id, {
        wake: item,
        attempts,
        dueAt: finished + Math.min(WAKE_RETRY_MS * 2 ** (attempts - 1), WAKE_RETRY_MAX_MS),
      });
    }
  });

  const run: JiraAgentPoller["Service"]["run"] = Effect.gen(function* () {
    // Deliveries stored before a restart but not yet processed are woken again.
    const started = yield* Clock.currentTimeMillis;
    for (const row of yield* store.unprocessedDeliveries(started - DELIVERY_TTL_MS)) {
      yield* wake({ accountId: row.accountId, issueKey: row.issueKey, receivedAt: row.receivedAt });
    }
    let batch: ReadonlyArray<Wake> = [];
    while (yield* shouldRun) {
      yield* processWakes(batch);
      const now = yield* Clock.currentTimeMillis;
      const accounts = yield* connectedAccounts;
      for (const account of accounts) {
        const key = accountKey(account.accountId);
        if ((nextDue.get(key) ?? 0) > now) continue;
        yield* pollOnce(account.accountId);
        const finished = yield* Clock.currentTimeMillis;
        const fresh = yield* store.getAccount(account.accountId);
        nextDue.set(
          key,
          finished + pollInterval({ lastDeliveryAt: fresh?.lastDeliveryAt ?? null, now: finished }),
        );
      }
      yield* prune;
      const after = yield* Clock.currentTimeMillis;
      const due = [
        ...accounts.map((account) => nextDue.get(accountKey(account.accountId)) ?? after),
        ...[...wakeRetries.values()].map((retry) => retry.dueAt),
      ];
      const wait = Math.max(250, (due.length === 0 ? POLL_INTERVAL_MS : Math.min(...due)) - after);
      const first = yield* Queue.take(wakes).pipe(Effect.timeoutOption(wait));
      batch = Option.isSome(first) ? [first.value, ...(yield* Queue.clear(wakes))] : [];
      for (const item of batch) queued.delete(issueId(item.accountId, item.issueKey));
    }
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Jira agent poller stopped", { cause })));

  return JiraAgentPoller.of({ pollOnce, processIssue, wake, shouldRun, run });
});

export const layer = Layer.effect(JiraAgentPoller, make);
