/**
 * Polling is the source of truth for what happened on Jira issues; a webhook only wakes it sooner.
 * Per agent account the poller searches for issues that changed, reads each one's change history
 * and comments past a stored cursor, and hands the resulting events to the session code through
 * `JiraAgentPollerHooks`. A webhook calls `wake`, which runs the same `processIssue` path.
 */
import type { IssueTrackerAccountId } from "@t3tools/contracts";
import {
  isUnauthorized,
  siteOrigin,
  type JiraAgentIssue,
} from "@t3tools/issue-tracker-jira/server/JiraApi";
import { JiraApi } from "@t3tools/issue-tracker-jira/server/JiraApi";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import { TokenBucket } from "../issueAgent/tokenBucket.ts";
import { detectEvents, type IssueEvent } from "./JiraAgentIngress.ts";
import * as JiraAgentStore from "./JiraAgentStore.ts";
import { accountKey, type AgentAccountRow } from "./JiraAgentStore.ts";

/** How far before the last pass a search and a first sighting reach back, for clock skew and lag. */
export const POLL_MARGIN_MS = 2 * 60_000;
export const POLL_INTERVAL_MS = 30_000;
/** The safety sweep that replaces the fast poll while webhooks arrive. */
export const SWEEP_INTERVAL_MS = 5 * 60_000;
export const WEBHOOK_RECENT_MS = 10 * 60_000;
export const SITE_RATE_PER_SECOND = 5;
export const SITE_BURST = 10;
const SEARCH_PAGE = 50;
const MAX_SEARCH_PAGES = 20;
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_FALLBACK_MS = 5_000;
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
 * The labels that name a pipeline, as written in Jira: no spaces, so `-` and `_` stand in for
 * them, and in lower and original case. Jira's `labels in` is exact.
 */
export function pipelineLabelVariants(names: ReadonlyArray<string>): ReadonlyArray<string> {
  const labels = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (name === "") continue;
    for (const joiner of ["-", "_"]) {
      const slug = name.split(/\s+/u).join(joiner);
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

const siteKey = (site: string): string => {
  const origin = siteOrigin(site);
  return (origin === null ? site : new URL(origin).host).toLowerCase();
};

const make = Effect.gen(function* () {
  const store = yield* JiraAgentStore.JiraAgentStore;
  const api = yield* JiraApi;
  const hooks = yield* JiraAgentPollerHooks;
  const wakes = yield* Queue.unbounded<Wake>();
  const buckets = new Map<string, TokenBucket>();
  const penalties = new Map<string, number>();
  const nextDue = new Map<string, number>();
  let lastPruneAt = 0;

  const asAccount = <A, E, R>(
    accountId: IssueTrackerAccountId | null,
    effect: Effect.Effect<A, E, R>,
  ) => effect.pipe(Effect.provideService(IssueTrackerAccount, accountId));

  const gate = Effect.fn("JiraAgentPoller.gate")(function* (site: string) {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      let bucket = buckets.get(site);
      if (bucket === undefined) {
        bucket = new TokenBucket(SITE_RATE_PER_SECOND, SITE_BURST, now);
        buckets.set(site, bucket);
      }
      const wait = Math.max(bucket.take(now), (penalties.get(site) ?? 0) - now);
      if (wait <= 0) return;
      yield* Effect.sleep(wait);
    }
  });

  /** One API call under the site's bucket; a 429 holds every call to the site until `retryAt`. */
  const call = <A, R>(
    site: string,
    operation: Effect.Effect<A, IssueTrackerError, R>,
    attempt = 0,
  ): Effect.Effect<A, IssueTrackerError, R> =>
    gate(site).pipe(
      Effect.andThen(operation),
      Effect.catchIf(
        (error: IssueTrackerError) =>
          error.reason === "rate-limited" && attempt < RATE_LIMIT_RETRIES,
        (error) =>
          Clock.currentTimeMillis.pipe(
            Effect.tap((now) =>
              Effect.sync(() => {
                penalties.set(site, error.retryAt ?? now + RATE_LIMIT_FALLBACK_MS);
              }),
            ),
            Effect.andThen(call(site, operation, attempt + 1)),
          ),
      ),
    );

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

  const processIssue: JiraAgentPoller["Service"]["processIssue"] = Effect.fn(
    "JiraAgentPoller.processIssue",
  )(function* (accountId, issueKey, options) {
    const account = yield* store.getAccount(accountId);
    if (account === null || account.status !== "connected") return { _tag: "skipped" } as const;
    const via = options?.via ?? "poll";
    const site = siteKey(account.site);
    const startedAt = yield* Clock.currentTimeMillis;
    const seedFrom = options?.seedFrom ?? startedAt - POLL_MARGIN_MS;

    const read = Effect.gen(function* () {
      const issue = yield* call(site, api.getAgentIssue(issueKey));
      const cursor = yield* store.getCursor(accountId, issue.key);
      const seededAt = cursor?.seededAt ?? seedFrom;
      const history = yield* call(
        site,
        api.changelogSince(
          cursor?.lastHistoryId != null
            ? { key: issue.key, afterId: cursor.lastHistoryId }
            : { key: issue.key, createdAfter: seededAt },
        ),
      );
      const comments = yield* call(
        site,
        api.commentsSince(
          cursor?.lastCommentId != null
            ? { key: issue.key, afterId: cursor.lastCommentId }
            : { key: issue.key, createdAfter: seededAt },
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
      yield* store.saveCursor(accountId, issue.key, detected.cursor);
      yield* store.markDeliveriesProcessed({
        accountId,
        issueKey: issueKey,
        upTo: startedAt,
        now: startedAt,
      });
      if (issue.key !== issueKey) {
        yield* store.markDeliveriesProcessed({
          accountId,
          issueKey: issue.key,
          upTo: startedAt,
          now: startedAt,
        });
      }
      return { _tag: "processed", events: detected.events.length } as const;
    });

    return yield* asAccount(accountId, read).pipe(Effect.catch(classify(accountId)));
  });

  const search = Effect.fn("JiraAgentPoller.search")(function* (
    account: AgentAccountRow,
    jql: string,
  ) {
    const keys = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
      const result = yield* call(
        siteKey(account.site),
        api.search({ jql, limit: SEARCH_PAGE, pageToken }),
      );
      for (const issue of result.issues) keys.add(issue.key);
      if (result.nextPageToken === null || result.issues.length === 0) break;
      pageToken = result.nextPageToken;
    }
    return [...keys];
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
      const jql = buildJql({
        sinceMs,
        projectKeys: routes.filter((route) => route.enabled).map((route) => route.projectKey),
        botOnly: account.botOnly,
        assignee: account.jiraUserId ?? account.jiraUserName,
        pipelineNames: allowed ? yield* hooks.pipelineNames : [],
        activeIssueKeys: yield* store.activeIssueKeys(accountId),
        triggers: allowed,
      });
      if (jql === null) {
        yield* store.setLastPolledAt(accountId, startedAt);
        return { issues: 0, events: 0, status: "ok" } as const;
      }
      const found = yield* asAccount(accountId, search(account, jql)).pipe(Effect.result);
      if (found._tag === "Failure") {
        const outcome = yield* classify(accountId)(found.failure);
        return {
          issues: 0,
          events: 0,
          status: outcome._tag === "unauthorized" ? "unauthorized" : "failed",
        } as const;
      }
      let events = 0;
      let failed = false;
      for (const key of found.success) {
        const outcome = yield* processIssue(accountId, key, { via: "poll", seedFrom: sinceMs });
        if (outcome._tag === "unauthorized") {
          return { issues: found.success.length, events, status: "unauthorized" } as const;
        }
        if (outcome._tag === "processed") events += outcome.events;
        if (outcome._tag === "failed") failed = true;
      }
      // A failed issue is searched for again: only a clean pass moves the search window on.
      if (!failed) yield* store.setLastPolledAt(accountId, startedAt);
      return { issues: found.success.length, events, status: failed ? "failed" : "ok" } as const;
    },
  );

  const wake: JiraAgentPoller["Service"]["wake"] = (input) =>
    Queue.offer(wakes, {
      accountId: input.accountId,
      issueKey: input.issueKey,
      receivedAt: input.receivedAt,
    }).pipe(Effect.asVoid);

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
    const allowed = yield* hooks.allowed;
    const seen = new Set<string>();
    for (const item of batch) {
      const id = `${accountKey(item.accountId)}\u0000${item.issueKey}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (!allowed) {
        const active = yield* store.activeIssueKeys(item.accountId);
        if (!active.includes(item.issueKey)) continue;
      }
      yield* processIssue(item.accountId, item.issueKey, {
        via: "webhook",
        ...(item.receivedAt === undefined ? {} : { seedFrom: item.receivedAt - POLL_MARGIN_MS }),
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
      const due = accounts.map((account) => nextDue.get(accountKey(account.accountId)) ?? after);
      const wait = Math.max(250, (due.length === 0 ? POLL_INTERVAL_MS : Math.min(...due)) - after);
      const first = yield* Queue.take(wakes).pipe(Effect.timeoutOption(wait));
      batch = Option.isSome(first) ? [first.value, ...(yield* Queue.clear(wakes))] : [];
    }
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Jira agent poller stopped", { cause })));

  return JiraAgentPoller.of({ pollOnce, processIssue, wake, shouldRun, run });
});

export const layer = Layer.effect(JiraAgentPoller, make);
