/** The Jira agent fork tables from `persistence/JiraAgentSchema.ts`. */
import type {
  IssueTrackerAccountId,
  JiraAgentAccountStatus,
  JiraAgentPerson,
  JiraAgentProjectRoute,
  JiraAgentSessionState,
  JiraAgentStartedBy,
  JiraAgentWebhookMode,
  RuntimeMode,
} from "@t3tools/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Outbox markers must be unguessable.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

/** The table key of an agent account: its tracker account id, "" for the tracker's first account. */
export const accountKey = (ref: IssueTrackerAccountId | null): string => ref ?? "";
const accountRef = (key: string): IssueTrackerAccountId | null =>
  key === "" ? null : (key as IssueTrackerAccountId);

export interface AgentAccountRow {
  readonly accountId: IssueTrackerAccountId | null;
  readonly displayName: string;
  /** Cloud account id of the Jira user, used for assignment filters and ADF mentions. */
  readonly jiraUserId: string | null;
  /** Data Center username (also matches `[~name]` mentions). */
  readonly jiraUserName: string | null;
  /** Data Center user key (`JIRAUSER10100`), which assignee change history names the user by. */
  readonly jiraUserKey: string | null;
  readonly site: string;
  readonly siteUrl: string | null;
  readonly botOnly: boolean;
  readonly status: JiraAgentAccountStatus;
  readonly webhookMode: JiraAgentWebhookMode;
  /** Secret path token of this account's webhook URL; null until minted. */
  readonly hookToken: string | null;
  /** HMAC secret; null means deliveries are not signed. */
  readonly webhookSecret: string | null;
  /** Jira's id of the webhook J4 registered. */
  readonly webhookId: string | null;
  readonly webhookRegistered: boolean;
  /** The public URL the webhook was last set up with, to notice a change. */
  readonly lastPublicUrl: string | null;
  /** Epoch ms of the newest webhook delivery. */
  readonly lastDeliveryAt: number | null;
  /** Epoch ms the poller last started a complete pass. */
  readonly lastPolledAt: number | null;
  readonly addedAt: string;
  readonly updatedAt: string;
}

export interface PendingQuestion {
  readonly kind: "approval" | "input" | "gate" | "escalation" | "project" | "pipeline" | "disabled";
  /** The J4 runtime request, for approvals and agent questions. */
  readonly requestId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly runId?: string | undefined;
  readonly stepIndex?: number | undefined;
  readonly questionId?: string | undefined;
  /** The Jira comment that asked, once posted. */
  readonly commentId?: string | undefined;
  /** What each option does when picked; `value` is what a reply is matched to. */
  readonly options: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly projectIds?: ReadonlyArray<string> | undefined;
  readonly pipelineIds?: ReadonlyArray<string> | undefined;
}

export interface SessionRow {
  readonly sessionId: string;
  readonly accountId: IssueTrackerAccountId | null;
  readonly issueKey: string;
  readonly issueId: string;
  readonly projectKey: string;
  readonly kind: "thread" | "pipeline";
  readonly threadId: string | null;
  readonly pipelineRunId: string | null;
  readonly state: JiraAgentSessionState;
  readonly startedBy: JiraAgentStartedBy;
  readonly triggerPersonId: string | null;
  readonly triggerPersonName: string | null;
  readonly pending: ReadonlyArray<PendingQuestion>;
  /** Free-form per-session facts owned by the session code (PR urls, transition done, ...). */
  readonly meta: Readonly<Record<string, unknown>>;
  readonly lastActivityAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IssueCursor {
  readonly lastHistoryId: string | null;
  readonly lastCommentId: string | null;
  readonly lastCommentCreated: string | null;
  /**
   * Epoch ms the cursor was seeded from ("now minus margin" on first sighting). History and
   * comments before it are never replayed; it is the fallback while an id cursor is still null.
   */
  readonly seededAt: number;
  /** The issue's `updated` when it was last processed; a search hit that matches it is skipped. */
  readonly issueUpdated?: string | null | undefined;
}

export interface OutboxRow {
  readonly sessionId: string;
  readonly seq: number;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** Invisible marker the comment is tagged with; recovery looks for it before a retry. */
  readonly markerId: string;
  readonly mirrorKey: string | null;
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

export interface MirroredRow {
  readonly sessionId: string;
  readonly mirrorKey: string;
  readonly jiraCommentId: string | null;
  readonly lastEditedAt: number | null;
  readonly lastBodyHash: string | null;
}

export interface DeliveryRow {
  readonly deliveryId: string;
  readonly accountId: IssueTrackerAccountId | null;
  readonly issueKey: string;
  readonly receivedAt: number;
}

export const stringify = (value: unknown): string => JSON.stringify(value);

export const parseJson = <A>(text: string | null, fallback: A): A => {
  if (text === null || text === "") return fallback;
  try {
    return JSON.parse(text) as A;
  } catch {
    return fallback;
  }
};

const flag = (value: boolean) => (value ? 1 : 0);

interface AccountSqlRow {
  readonly account_key: string;
  readonly display_name: string;
  readonly jira_user_id: string | null;
  readonly jira_user_name: string | null;
  readonly jira_user_key: string | null;
  readonly site: string;
  readonly site_url: string | null;
  readonly bot_only: number;
  readonly status: string;
  readonly webhook_mode: string;
  readonly hook_token: string | null;
  readonly webhook_secret: string | null;
  readonly webhook_id: string | null;
  readonly webhook_registered: number;
  readonly last_public_url: string | null;
  readonly last_delivery_at: number | null;
  readonly last_polled_at: number | null;
  readonly added_at: string;
  readonly updated_at: string;
}

const toAccount = (row: AccountSqlRow): AgentAccountRow => ({
  accountId: accountRef(row.account_key),
  displayName: row.display_name,
  jiraUserId: row.jira_user_id,
  jiraUserName: row.jira_user_name,
  jiraUserKey: row.jira_user_key,
  site: row.site,
  siteUrl: row.site_url,
  botOnly: row.bot_only === 1,
  status: row.status as JiraAgentAccountStatus,
  webhookMode: row.webhook_mode as JiraAgentWebhookMode,
  hookToken: row.hook_token,
  webhookSecret: row.webhook_secret,
  webhookId: row.webhook_id,
  webhookRegistered: row.webhook_registered === 1,
  lastPublicUrl: row.last_public_url,
  lastDeliveryAt: row.last_delivery_at,
  lastPolledAt: row.last_polled_at,
  addedAt: row.added_at,
  updatedAt: row.updated_at,
});

interface RouteSqlRow {
  readonly account_key: string;
  readonly project_key: string;
  readonly project_name: string;
  readonly project_id: string | null;
  readonly default_pipeline_id: string | null;
  readonly runtime_mode: string | null;
  readonly enabled: number;
  readonly allowed_people_json: string;
}

const toRoute = (row: RouteSqlRow): JiraAgentProjectRoute =>
  ({
    accountId: accountRef(row.account_key),
    projectKey: row.project_key,
    projectName: row.project_name,
    enabled: row.enabled === 1,
    projectId: row.project_id,
    defaultPipelineId: row.default_pipeline_id,
    runtimeMode: row.runtime_mode as RuntimeMode | null,
    allowedPeople: parseJson<ReadonlyArray<JiraAgentPerson>>(row.allowed_people_json, []),
  }) as JiraAgentProjectRoute;

interface SessionSqlRow {
  readonly session_id: string;
  readonly account_key: string;
  readonly issue_key: string;
  readonly issue_id: string;
  readonly project_key: string;
  readonly kind: string;
  readonly thread_id: string | null;
  readonly pipeline_run_id: string | null;
  readonly state: string;
  readonly started_by: string;
  readonly trigger_person_id: string | null;
  readonly trigger_person_name: string | null;
  readonly pending_json: string | null;
  readonly meta_json: string | null;
  readonly last_activity_at: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const toSession = (row: SessionSqlRow): SessionRow => ({
  sessionId: row.session_id,
  accountId: accountRef(row.account_key),
  issueKey: row.issue_key,
  issueId: row.issue_id,
  projectKey: row.project_key,
  kind: row.kind === "pipeline" ? "pipeline" : "thread",
  threadId: row.thread_id,
  pipelineRunId: row.pipeline_run_id,
  state: row.state as JiraAgentSessionState,
  startedBy: row.started_by as JiraAgentStartedBy,
  triggerPersonId: row.trigger_person_id,
  triggerPersonName: row.trigger_person_name,
  pending: parseJson<ReadonlyArray<PendingQuestion>>(row.pending_json, []),
  meta: parseJson<Record<string, unknown>>(row.meta_json, {}),
  lastActivityAt: row.last_activity_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

interface OutboxSqlRow {
  readonly session_id: string;
  readonly seq: number;
  readonly kind: string;
  readonly payload_json: string;
  readonly marker_id: string;
  readonly mirror_key: string | null;
  readonly attempts: number;
  readonly next_attempt_at: number;
}

const toOutbox = (row: OutboxSqlRow): OutboxRow => ({
  sessionId: row.session_id,
  seq: row.seq,
  kind: row.kind,
  payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
  markerId: row.marker_id,
  mirrorKey: row.mirror_key,
  attempts: row.attempts,
  nextAttemptAt: row.next_attempt_at,
});

interface MirroredSqlRow {
  readonly session_id: string;
  readonly mirror_key: string;
  readonly jira_comment_id: string | null;
  readonly last_edited_at: number | null;
  readonly last_body_hash: string | null;
}

const toMirrored = (row: MirroredSqlRow): MirroredRow => ({
  sessionId: row.session_id,
  mirrorKey: row.mirror_key,
  jiraCommentId: row.jira_comment_id,
  lastEditedAt: row.last_edited_at,
  lastBodyHash: row.last_body_hash,
});

export const ACTIVE_STATES: ReadonlyArray<JiraAgentSessionState> = ["working", "awaiting-input"];

export interface AccountPatch {
  readonly displayName?: string;
  readonly botOnly?: boolean;
  readonly status?: JiraAgentAccountStatus;
  readonly webhookMode?: JiraAgentWebhookMode;
  readonly hookToken?: string | null;
  readonly webhookSecret?: string | null;
  readonly webhookId?: string | null;
  readonly webhookRegistered?: boolean;
  readonly lastPublicUrl?: string | null;
}

export class JiraAgentStore extends Context.Service<
  JiraAgentStore,
  {
    /**
     * Signals writes to config, accounts and routes. Coalesced: a subscriber that is busy sees
     * one signal for a burst of writes.
     */
    readonly subscribeChanges: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
    /** Signals session and outbox writes, coalesced the same way. */
    readonly subscribeSessionChanges: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
    /** For changes stored elsewhere, such as server settings and the public URL. */
    readonly notifyChanged: Effect.Effect<void>;
    readonly getConfig: (key: string) => Effect.Effect<string | null>;
    readonly setConfig: (key: string, value: string | null) => Effect.Effect<void>;
    /** The master switch. Off until set. */
    readonly isEnabled: Effect.Effect<boolean>;
    readonly setEnabled: (enabled: boolean) => Effect.Effect<void>;

    readonly listAccounts: Effect.Effect<ReadonlyArray<AgentAccountRow>>;
    readonly getAccount: (
      accountId: IssueTrackerAccountId | null,
    ) => Effect.Effect<AgentAccountRow | null>;
    /**
     * Inserts the account or refreshes its identity (name, Jira user, site, botOnly). Webhook,
     * status and poll fields of an existing account are kept.
     */
    readonly upsertAccount: (
      account: Pick<
        AgentAccountRow,
        | "accountId"
        | "displayName"
        | "jiraUserId"
        | "jiraUserName"
        | "jiraUserKey"
        | "site"
        | "siteUrl"
        | "botOnly"
        | "status"
      >,
      now: string,
    ) => Effect.Effect<void>;
    readonly patchAccount: (
      accountId: IssueTrackerAccountId | null,
      patch: AccountPatch,
      now: string,
    ) => Effect.Effect<void>;
    /** Records a webhook delivery's arrival, for the poll interval and the setup test. */
    readonly touchWebhookDelivery: (
      accountId: IssueTrackerAccountId | null,
      at: number,
    ) => Effect.Effect<void>;
    readonly setLastPolledAt: (
      accountId: IssueTrackerAccountId | null,
      at: number,
    ) => Effect.Effect<void>;
    /** Deletes the account with its routes, cursors and deliveries. Sessions stay as history. */
    readonly deleteAccount: (accountId: IssueTrackerAccountId | null) => Effect.Effect<void>;

    readonly listRoutes: (
      accountId?: IssueTrackerAccountId | null,
    ) => Effect.Effect<ReadonlyArray<JiraAgentProjectRoute>>;
    readonly getRoute: (
      accountId: IssueTrackerAccountId | null,
      projectKey: string,
    ) => Effect.Effect<JiraAgentProjectRoute | null>;
    /**
     * Inserts or replaces the route. Callers check `routeConflict` first; one project key per
     * site is routed by one account.
     */
    readonly upsertRoute: (route: JiraAgentProjectRoute) => Effect.Effect<void>;
    readonly deleteRoute: (
      accountId: IssueTrackerAccountId | null,
      projectKey: string,
    ) => Effect.Effect<void>;
    readonly deleteRoutes: (accountId: IssueTrackerAccountId | null) => Effect.Effect<void>;
    /**
     * The other account on the same site (host compared ignoring case) that already routes
     * `projectKey` (ignoring case), or null when the key is free for `accountId`.
     */
    readonly routeConflict: (input: {
      readonly accountId: IssueTrackerAccountId | null;
      readonly projectKey: string;
    }) => Effect.Effect<{ readonly accountId: IssueTrackerAccountId | null } | null>;

    readonly insertSession: (session: SessionRow) => Effect.Effect<boolean>;
    readonly getSession: (sessionId: string) => Effect.Effect<SessionRow | null>;
    readonly findByThread: (threadId: string) => Effect.Effect<SessionRow | null>;
    readonly findByRun: (runId: string) => Effect.Effect<SessionRow | null>;
    /** The newest session of the issue, finished or not; null when there never was one. */
    readonly latestForIssue: (
      accountId: IssueTrackerAccountId | null,
      issueKey: string,
    ) => Effect.Effect<SessionRow | null>;
    readonly listSessions: (input: {
      readonly activeOnly?: boolean;
      readonly accountId?: IssueTrackerAccountId | null;
      readonly limit?: number;
    }) => Effect.Effect<ReadonlyArray<SessionRow>>;
    /** Keys of issues with a working or awaiting-input session of the account. */
    readonly activeIssueKeys: (
      accountId: IssueTrackerAccountId | null,
    ) => Effect.Effect<ReadonlyArray<string>>;
    readonly hasActiveSessions: Effect.Effect<boolean>;
    readonly updateSession: (
      sessionId: string,
      patch: {
        readonly state?: JiraAgentSessionState;
        readonly kind?: "thread" | "pipeline";
        readonly threadId?: string | null;
        readonly pipelineRunId?: string | null;
        readonly startedBy?: JiraAgentStartedBy;
        readonly triggerPerson?: { readonly id: string; readonly name: string | null } | null;
        readonly pending?: ReadonlyArray<PendingQuestion>;
        readonly meta?: Readonly<Record<string, unknown>>;
        readonly lastActivityAt?: string;
      },
      now: string,
    ) => Effect.Effect<void>;

    readonly getCursor: (
      accountId: IssueTrackerAccountId | null,
      issueKey: string,
    ) => Effect.Effect<IssueCursor | null>;
    readonly saveCursor: (
      accountId: IssueTrackerAccountId | null,
      issueKey: string,
      cursor: IssueCursor,
    ) => Effect.Effect<void>;

    /** True when the key was new, so the caller enqueues the comment it stands for. */
    readonly markMirrored: (sessionId: string, key: string) => Effect.Effect<boolean>;
    readonly isMirrored: (sessionId: string, key: string) => Effect.Effect<boolean>;
    readonly getMirrored: (sessionId: string, key: string) => Effect.Effect<MirroredRow | null>;
    readonly listMirrored: (sessionId: string) => Effect.Effect<ReadonlyArray<MirroredRow>>;
    /** Notes an edit of a mirrored comment (when, and a hash of what it now says). */
    readonly recordMirrorEdit: (
      sessionId: string,
      key: string,
      edit: { readonly editedAt: number; readonly bodyHash: string },
    ) => Effect.Effect<void>;

    /**
     * Appends an outbox row. With `mirrorKey` the mirror cursor is written in the same
     * transaction; the call writes nothing and returns null when the key was already mirrored.
     * Also null when the session does not exist. Otherwise the new row's `seq`. An edit of an
     * already mirrored comment passes no `mirrorKey` and names the key in its payload.
     */
    readonly enqueue: (input: {
      readonly sessionId: string;
      readonly kind: string;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly mirrorKey?: string | undefined;
    }) => Effect.Effect<number | null>;
    readonly sessionsWithPending: Effect.Effect<ReadonlyArray<string>>;
    /** When the earliest queue head is due, in epoch ms; null when nothing is pending. */
    readonly nextOutboxAttemptAt: Effect.Effect<number | null>;
    readonly headOfOutbox: (sessionId: string) => Effect.Effect<OutboxRow | null>;
    /**
     * Marks the row sent. With a comment id, in the same transaction: stores the id in the own
     * comments index (never a trigger from now on) and, when the row carries a mirror key, in the
     * mirror row.
     */
    readonly markOutboxSent: (
      sessionId: string,
      seq: number,
      jiraCommentId: string | null,
    ) => Effect.Effect<void>;
    readonly rescheduleOutbox: (
      sessionId: string,
      seq: number,
      attempts: number,
      nextAttemptAt: number,
    ) => Effect.Effect<void>;
    readonly markOutboxFailed: (sessionId: string, seq: number) => Effect.Effect<void>;
    readonly pendingOutboxCount: (sessionId: string) => Effect.Effect<number>;
    /** Marks every pending row failed, e.g. when the session was deleted. */
    readonly dropOutbox: (sessionId: string) => Effect.Effect<void>;
    readonly hasPendingOutbox: Effect.Effect<boolean>;

    /** Which of `ids` are comments the agent posted (stored by id, never by author). */
    readonly ownCommentIds: (
      accountId: IssueTrackerAccountId | null,
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlySet<string>>;
    /** For a comment found by its marker after a lost answer; `markOutboxSent` does it otherwise. */
    readonly recordOwnComment: (input: {
      readonly accountId: IssueTrackerAccountId | null;
      readonly commentId: string;
      readonly sessionId: string;
    }) => Effect.Effect<void>;

    /** True when the delivery was new. Written before the webhook is acknowledged. */
    readonly insertDelivery: (input: {
      readonly deliveryId: string;
      readonly accountId: IssueTrackerAccountId | null;
      readonly issueKey: string;
      readonly receivedAt: number;
    }) => Effect.Effect<boolean>;
    readonly unprocessedDeliveries: (since: number) => Effect.Effect<ReadonlyArray<DeliveryRow>>;
    /** Marks the issue's deliveries received up to `upTo` as processed. */
    readonly markDeliveriesProcessed: (input: {
      readonly accountId: IssueTrackerAccountId | null;
      readonly issueKey: string;
      readonly upTo: number;
      readonly now: number;
    }) => Effect.Effect<void>;
    readonly pruneDeliveries: (before: number) => Effect.Effect<void>;
    /**
     * Deletes outbox rows finished before `outboxBefore`, and the mirror keys and own comment ids
     * of sessions that ended before `sessionsBefore`.
     */
    readonly pruneFinished: (input: {
      readonly outboxBefore: number;
      readonly sessionsBefore: string;
    }) => Effect.Effect<void>;
  }
>()("t3/jiraAgent/JiraAgentStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The store is the one place the fork's rows are touched; a failing database is a defect here.
  const run = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.orDie);
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const subscribeChanges = PubSub.subscribe(changes);
  const sessionChanges = yield* PubSub.sliding<void>(1);
  const notifySessionsChanged = PubSub.publish(sessionChanges, undefined).pipe(Effect.asVoid);
  const subscribeSessionChanges = PubSub.subscribe(sessionChanges);

  type Service = JiraAgentStore["Service"];

  const getConfig: Service["getConfig"] = Effect.fn("JiraAgentStore.getConfig")(function* (key) {
    const rows = yield* run(
      sql<{ readonly value: string }>`SELECT value FROM jira_agent_config WHERE key = ${key}`,
    );
    return rows[0]?.value ?? null;
  });
  const setConfig: Service["setConfig"] = Effect.fn("JiraAgentStore.setConfig")(
    function* (key, value) {
      yield* run(
        value === null
          ? sql`DELETE FROM jira_agent_config WHERE key = ${key}`
          : sql`INSERT INTO jira_agent_config (key, value) VALUES (${key}, ${value})
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      );
      yield* notifyChanged;
    },
  );
  const isEnabled = getConfig("enabled").pipe(Effect.map((value) => value === "true"));
  const setEnabled: Service["setEnabled"] = (enabled) => setConfig("enabled", String(enabled));

  const listAccounts = run(
    sql<AccountSqlRow>`SELECT * FROM jira_agent_accounts ORDER BY added_at, account_key`,
  ).pipe(Effect.map((rows) => rows.map(toAccount)));
  const getAccount: Service["getAccount"] = Effect.fn("JiraAgentStore.getAccount")(
    function* (accountId) {
      const rows = yield* run(
        sql<AccountSqlRow>`SELECT * FROM jira_agent_accounts WHERE account_key = ${accountKey(accountId)}`,
      );
      return rows[0] === undefined ? null : toAccount(rows[0]);
    },
  );
  const upsertAccount: Service["upsertAccount"] = Effect.fn("JiraAgentStore.upsertAccount")(
    function* (account, now) {
      yield* run(sql`
        INSERT INTO jira_agent_accounts (account_key, display_name, jira_user_id, jira_user_name,
          jira_user_key, site, site_url, bot_only, status, added_at, updated_at)
        VALUES (${accountKey(account.accountId)}, ${account.displayName}, ${account.jiraUserId},
          ${account.jiraUserName}, ${account.jiraUserKey}, ${account.site}, ${account.siteUrl},
          ${flag(account.botOnly)}, ${account.status}, ${now}, ${now})
        ON CONFLICT(account_key) DO UPDATE SET display_name = excluded.display_name,
          jira_user_id = excluded.jira_user_id, jira_user_name = excluded.jira_user_name,
          jira_user_key = excluded.jira_user_key,
          site = excluded.site, site_url = excluded.site_url, bot_only = excluded.bot_only,
          status = excluded.status, updated_at = excluded.updated_at
      `);
      yield* notifyChanged;
    },
  );
  const patchAccount: Service["patchAccount"] = Effect.fn("JiraAgentStore.patchAccount")(
    function* (accountId, patch, now) {
      // One statement that touches only the patched columns, so concurrent writers do not clobber.
      const has = (value: unknown) => (value === undefined ? 0 : 1);
      yield* run(sql`
        UPDATE jira_agent_accounts SET
          display_name = COALESCE(${patch.displayName ?? null}, display_name),
          bot_only = COALESCE(${patch.botOnly === undefined ? null : flag(patch.botOnly)}, bot_only),
          status = COALESCE(${patch.status ?? null}, status),
          webhook_mode = COALESCE(${patch.webhookMode ?? null}, webhook_mode),
          hook_token = CASE WHEN ${has(patch.hookToken)} = 1 THEN ${patch.hookToken ?? null} ELSE hook_token END,
          webhook_secret = CASE WHEN ${has(patch.webhookSecret)} = 1 THEN ${patch.webhookSecret ?? null} ELSE webhook_secret END,
          webhook_id = CASE WHEN ${has(patch.webhookId)} = 1 THEN ${patch.webhookId ?? null} ELSE webhook_id END,
          webhook_registered = COALESCE(${patch.webhookRegistered === undefined ? null : flag(patch.webhookRegistered)}, webhook_registered),
          last_public_url = CASE WHEN ${has(patch.lastPublicUrl)} = 1 THEN ${patch.lastPublicUrl ?? null} ELSE last_public_url END,
          updated_at = ${now}
        WHERE account_key = ${accountKey(accountId)}
      `);
      yield* notifyChanged;
    },
  );
  const touchWebhookDelivery: Service["touchWebhookDelivery"] = Effect.fn(
    "JiraAgentStore.touchWebhookDelivery",
  )(function* (accountId, at) {
    yield* run(
      sql`UPDATE jira_agent_accounts SET last_delivery_at = ${at}
        WHERE account_key = ${accountKey(accountId)}`,
    );
  });
  const setLastPolledAt: Service["setLastPolledAt"] = Effect.fn("JiraAgentStore.setLastPolledAt")(
    function* (accountId, at) {
      yield* run(
        sql`UPDATE jira_agent_accounts SET last_polled_at = ${at}
          WHERE account_key = ${accountKey(accountId)}`,
      );
    },
  );
  const deleteAccount: Service["deleteAccount"] = Effect.fn("JiraAgentStore.deleteAccount")(
    function* (accountId) {
      const key = accountKey(accountId);
      yield* run(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM jira_agent_routes WHERE account_key = ${key}`;
            yield* sql`DELETE FROM jira_agent_cursors WHERE account_key = ${key}`;
            yield* sql`DELETE FROM jira_agent_deliveries WHERE account_key = ${key}`;
            yield* sql`DELETE FROM jira_agent_accounts WHERE account_key = ${key}`;
          }),
        ),
      );
      yield* notifyChanged;
    },
  );

  const listRoutes: Service["listRoutes"] = Effect.fn("JiraAgentStore.listRoutes")(
    function* (accountId) {
      const rows = yield* run(
        accountId === undefined
          ? sql<RouteSqlRow>`SELECT * FROM jira_agent_routes ORDER BY account_key, project_key`
          : sql<RouteSqlRow>`SELECT * FROM jira_agent_routes WHERE account_key = ${accountKey(accountId)}
              ORDER BY project_key`,
      );
      return rows.map(toRoute);
    },
  );
  const getRoute: Service["getRoute"] = Effect.fn("JiraAgentStore.getRoute")(
    function* (accountId, projectKey) {
      const rows = yield* run(
        sql<RouteSqlRow>`SELECT * FROM jira_agent_routes
          WHERE account_key = ${accountKey(accountId)} AND project_key = ${projectKey}`,
      );
      return rows[0] === undefined ? null : toRoute(rows[0]);
    },
  );
  const upsertRoute: Service["upsertRoute"] = Effect.fn("JiraAgentStore.upsertRoute")(
    function* (route) {
      yield* run(sql`
        INSERT INTO jira_agent_routes (account_key, project_key, project_name, project_id,
          default_pipeline_id, runtime_mode, enabled, allowed_people_json)
        VALUES (${accountKey(route.accountId)}, ${route.projectKey}, ${route.projectName},
          ${route.projectId}, ${route.defaultPipelineId}, ${route.runtimeMode},
          ${flag(route.enabled)}, ${stringify(route.allowedPeople)})
        ON CONFLICT(account_key, project_key) DO UPDATE SET project_name = excluded.project_name,
          project_id = excluded.project_id, default_pipeline_id = excluded.default_pipeline_id,
          runtime_mode = excluded.runtime_mode, enabled = excluded.enabled,
          allowed_people_json = excluded.allowed_people_json
      `);
      yield* notifyChanged;
    },
  );
  const deleteRoute: Service["deleteRoute"] = Effect.fn("JiraAgentStore.deleteRoute")(
    function* (accountId, projectKey) {
      yield* run(
        sql`DELETE FROM jira_agent_routes
          WHERE account_key = ${accountKey(accountId)} AND project_key = ${projectKey}`,
      );
      yield* notifyChanged;
    },
  );
  const deleteRoutes: Service["deleteRoutes"] = Effect.fn("JiraAgentStore.deleteRoutes")(
    function* (accountId) {
      yield* run(sql`DELETE FROM jira_agent_routes WHERE account_key = ${accountKey(accountId)}`);
      yield* notifyChanged;
    },
  );
  const routeConflict: Service["routeConflict"] = Effect.fn("JiraAgentStore.routeConflict")(
    function* (input) {
      const own = accountKey(input.accountId);
      const rows = yield* run(sql<{ readonly account_key: string }>`
        SELECT r.account_key FROM jira_agent_routes r
        JOIN jira_agent_accounts other ON other.account_key = r.account_key
        JOIN jira_agent_accounts mine ON mine.account_key = ${own}
        WHERE r.account_key != ${own}
          AND LOWER(r.project_key) = LOWER(${input.projectKey})
          AND LOWER(other.site) = LOWER(mine.site)
        LIMIT 1
      `);
      return rows[0] === undefined ? null : { accountId: accountRef(rows[0].account_key) };
    },
  );

  const insertSession: Service["insertSession"] = Effect.fn("JiraAgentStore.insertSession")(
    function* (s) {
      const rows = yield* run(sql<{ readonly session_id: string }>`
        INSERT INTO jira_agent_sessions (session_id, account_key, issue_key, issue_id, project_key,
          kind, thread_id, pipeline_run_id, state, started_by, trigger_person_id,
          trigger_person_name, pending_json, meta_json, last_activity_at, created_at, updated_at)
        VALUES (${s.sessionId}, ${accountKey(s.accountId)}, ${s.issueKey}, ${s.issueId},
          ${s.projectKey}, ${s.kind}, ${s.threadId}, ${s.pipelineRunId}, ${s.state}, ${s.startedBy},
          ${s.triggerPersonId}, ${s.triggerPersonName},
          ${s.pending.length === 0 ? null : stringify(s.pending)},
          ${Object.keys(s.meta).length === 0 ? null : stringify(s.meta)},
          ${s.lastActivityAt}, ${s.createdAt}, ${s.updatedAt})
        ON CONFLICT(session_id) DO NOTHING
        RETURNING session_id
      `);
      if (rows.length > 0) yield* notifySessionsChanged;
      return rows.length > 0;
    },
  );
  const oneSession = (rows: ReadonlyArray<SessionSqlRow>) =>
    rows[0] === undefined ? null : toSession(rows[0]);
  const getSession: Service["getSession"] = Effect.fn("JiraAgentStore.getSession")(
    function* (sessionId) {
      return oneSession(
        yield* run(
          sql<SessionSqlRow>`SELECT * FROM jira_agent_sessions WHERE session_id = ${sessionId}`,
        ),
      );
    },
  );
  const findByThread: Service["findByThread"] = Effect.fn("JiraAgentStore.findByThread")(
    function* (threadId) {
      return oneSession(
        yield* run(
          sql<SessionSqlRow>`SELECT * FROM jira_agent_sessions WHERE thread_id = ${threadId}
            ORDER BY created_at DESC LIMIT 1`,
        ),
      );
    },
  );
  const findByRun: Service["findByRun"] = Effect.fn("JiraAgentStore.findByRun")(function* (runId) {
    return oneSession(
      yield* run(
        sql<SessionSqlRow>`SELECT * FROM jira_agent_sessions WHERE pipeline_run_id = ${runId}
            ORDER BY created_at DESC LIMIT 1`,
      ),
    );
  });
  const latestForIssue: Service["latestForIssue"] = Effect.fn("JiraAgentStore.latestForIssue")(
    function* (accountId, issueKey) {
      return oneSession(
        yield* run(
          sql<SessionSqlRow>`SELECT * FROM jira_agent_sessions
            WHERE account_key = ${accountKey(accountId)} AND issue_key = ${issueKey}
            ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        ),
      );
    },
  );
  const listSessions: Service["listSessions"] = Effect.fn("JiraAgentStore.listSessions")(
    function* (input) {
      const limit = input.limit ?? 200;
      const where = sql.and([
        ...(input.activeOnly === true ? [sql`state IN ('working', 'awaiting-input')`] : []),
        ...(input.accountId === undefined
          ? []
          : [sql`account_key = ${accountKey(input.accountId)}`]),
      ]);
      const rows = yield* run(sql<SessionSqlRow>`
        SELECT * FROM jira_agent_sessions WHERE ${where}
        ORDER BY updated_at DESC LIMIT ${limit}
      `);
      return rows.map(toSession);
    },
  );
  const activeIssueKeys: Service["activeIssueKeys"] = Effect.fn("JiraAgentStore.activeIssueKeys")(
    function* (accountId) {
      const rows = yield* run(sql<{ readonly issue_key: string }>`
        SELECT DISTINCT issue_key FROM jira_agent_sessions
        WHERE account_key = ${accountKey(accountId)} AND state IN ('working', 'awaiting-input')
        ORDER BY issue_key
      `);
      return rows.map((row) => row.issue_key);
    },
  );
  const hasActiveSessions = run(
    sql`SELECT 1 FROM jira_agent_sessions WHERE state IN ('working', 'awaiting-input') LIMIT 1`,
  ).pipe(Effect.map((rows) => rows.length > 0));
  const updateSession: Service["updateSession"] = Effect.fn("JiraAgentStore.updateSession")(
    function* (sessionId, patch, now) {
      // One statement that touches only the patched columns (see the Linear store for why).
      // `updated_at` and the change signal follow what clients see, not activity stamps.
      const visible =
        patch.state !== undefined ||
        patch.kind !== undefined ||
        patch.threadId !== undefined ||
        patch.pipelineRunId !== undefined;
      const has = (value: unknown) => (value === undefined ? 0 : 1);
      yield* run(sql`
        UPDATE jira_agent_sessions SET
          state = COALESCE(${patch.state ?? null}, state),
          kind = COALESCE(${patch.kind ?? null}, kind),
          started_by = COALESCE(${patch.startedBy ?? null}, started_by),
          thread_id = CASE WHEN ${has(patch.threadId)} = 1 THEN ${patch.threadId ?? null} ELSE thread_id END,
          pipeline_run_id = CASE WHEN ${has(patch.pipelineRunId)} = 1 THEN ${patch.pipelineRunId ?? null} ELSE pipeline_run_id END,
          trigger_person_id = CASE WHEN ${has(patch.triggerPerson)} = 1 THEN ${patch.triggerPerson?.id ?? null} ELSE trigger_person_id END,
          trigger_person_name = CASE WHEN ${has(patch.triggerPerson)} = 1 THEN ${patch.triggerPerson?.name ?? null} ELSE trigger_person_name END,
          pending_json = CASE WHEN ${has(patch.pending)} = 1
            THEN ${patch.pending === undefined || patch.pending.length === 0 ? null : stringify(patch.pending)}
            ELSE pending_json END,
          meta_json = COALESCE(${patch.meta === undefined ? null : stringify(patch.meta)}, meta_json),
          last_activity_at = COALESCE(${patch.lastActivityAt ?? null}, last_activity_at),
          updated_at = CASE WHEN ${flag(visible)} = 1 THEN ${now} ELSE updated_at END
        WHERE session_id = ${sessionId}
      `);
      if (visible) yield* notifySessionsChanged;
    },
  );

  const getCursor: Service["getCursor"] = Effect.fn("JiraAgentStore.getCursor")(
    function* (accountId, issueKey) {
      const rows = yield* run(sql<{
        readonly last_history_id: string | null;
        readonly last_comment_id: string | null;
        readonly last_comment_created: string | null;
        readonly seeded_at: number;
        readonly issue_updated: string | null;
      }>`SELECT last_history_id, last_comment_id, last_comment_created, seeded_at, issue_updated
        FROM jira_agent_cursors
        WHERE account_key = ${accountKey(accountId)} AND issue_key = ${issueKey}`);
      const row = rows[0];
      return row === undefined
        ? null
        : {
            lastHistoryId: row.last_history_id,
            lastCommentId: row.last_comment_id,
            lastCommentCreated: row.last_comment_created,
            seededAt: row.seeded_at,
            issueUpdated: row.issue_updated,
          };
    },
  );
  const saveCursor: Service["saveCursor"] = Effect.fn("JiraAgentStore.saveCursor")(
    function* (accountId, issueKey, cursor) {
      yield* run(sql`
        INSERT INTO jira_agent_cursors (account_key, issue_key, last_history_id, last_comment_id,
          last_comment_created, seeded_at, issue_updated)
        VALUES (${accountKey(accountId)}, ${issueKey}, ${cursor.lastHistoryId},
          ${cursor.lastCommentId}, ${cursor.lastCommentCreated}, ${cursor.seededAt},
          ${cursor.issueUpdated ?? null})
        ON CONFLICT(account_key, issue_key) DO UPDATE SET
          last_history_id = excluded.last_history_id, last_comment_id = excluded.last_comment_id,
          last_comment_created = excluded.last_comment_created,
          issue_updated = excluded.issue_updated
      `);
    },
  );

  const markMirrored: Service["markMirrored"] = Effect.fn("JiraAgentStore.markMirrored")(
    function* (sessionId, key) {
      const rows = yield* run(sql<{ readonly mirror_key: string }>`
        INSERT INTO jira_agent_mirrored (session_id, mirror_key) VALUES (${sessionId}, ${key})
        ON CONFLICT DO NOTHING RETURNING mirror_key
      `);
      return rows.length > 0;
    },
  );
  const getMirrored: Service["getMirrored"] = Effect.fn("JiraAgentStore.getMirrored")(
    function* (sessionId, key) {
      const rows = yield* run(
        sql<MirroredSqlRow>`SELECT * FROM jira_agent_mirrored
          WHERE session_id = ${sessionId} AND mirror_key = ${key}`,
      );
      return rows[0] === undefined ? null : toMirrored(rows[0]);
    },
  );
  const isMirrored: Service["isMirrored"] = (sessionId, key) =>
    getMirrored(sessionId, key).pipe(Effect.map((row) => row !== null));
  const listMirrored: Service["listMirrored"] = Effect.fn("JiraAgentStore.listMirrored")(
    function* (sessionId) {
      const rows = yield* run(
        sql<MirroredSqlRow>`SELECT * FROM jira_agent_mirrored WHERE session_id = ${sessionId}`,
      );
      return rows.map(toMirrored);
    },
  );
  const recordMirrorEdit: Service["recordMirrorEdit"] = Effect.fn(
    "JiraAgentStore.recordMirrorEdit",
  )(function* (sessionId, key, edit) {
    yield* run(
      sql`UPDATE jira_agent_mirrored SET last_edited_at = ${edit.editedAt},
        last_body_hash = ${edit.bodyHash}
        WHERE session_id = ${sessionId} AND mirror_key = ${key}`,
    );
  });

  const enqueue: Service["enqueue"] = Effect.fn("JiraAgentStore.enqueue")(function* (input) {
    const seq = yield* run(
      sql.withTransaction(
        Effect.gen(function* () {
          const exists = yield* sql`SELECT 1 FROM jira_agent_sessions
            WHERE session_id = ${input.sessionId}`;
          if (exists.length === 0) return null;
          if (input.mirrorKey !== undefined) {
            const fresh = yield* markMirrored(input.sessionId, input.mirrorKey);
            if (!fresh) return null;
          }
          const bumped = yield* sql<{ readonly outbox_seq: number }>`
            UPDATE jira_agent_sessions SET outbox_seq = outbox_seq + 1
            WHERE session_id = ${input.sessionId} RETURNING outbox_seq
          `;
          const next = bumped[0]?.outbox_seq ?? 1;
          yield* sql`
            INSERT INTO jira_agent_outbox (session_id, seq, kind, payload_json, marker_id,
              mirror_key, status)
            VALUES (${input.sessionId}, ${next}, ${input.kind}, ${stringify(input.payload)},
              ${NodeCrypto.randomUUID()}, ${input.mirrorKey ?? null}, 'pending')
          `;
          return next;
        }),
      ),
    );
    if (seq !== null) yield* notifySessionsChanged;
    return seq;
  });
  const sessionsWithPending = run(
    sql<{ readonly session_id: string }>`
      SELECT DISTINCT session_id FROM jira_agent_outbox WHERE status = 'pending'`,
  ).pipe(Effect.map((rows) => rows.map((row) => row.session_id)));
  // Only heads count: rows behind a head wait for it, whatever their own time says.
  const nextOutboxAttemptAt = run(
    sql<{ readonly at: number | null }>`
      SELECT MIN(head.next_attempt_at) AS at FROM jira_agent_outbox head
      WHERE head.status = 'pending' AND head.seq = (
        SELECT MIN(other.seq) FROM jira_agent_outbox other
        WHERE other.status = 'pending' AND other.session_id = head.session_id
      )`,
  ).pipe(Effect.map((rows) => rows[0]?.at ?? null));
  const hasPendingOutbox = run(
    sql`SELECT 1 FROM jira_agent_outbox WHERE status = 'pending' LIMIT 1`,
  ).pipe(Effect.map((rows) => rows.length > 0));
  const headOfOutbox: Service["headOfOutbox"] = Effect.fn("JiraAgentStore.headOfOutbox")(
    function* (sessionId) {
      const rows = yield* run(sql<OutboxSqlRow>`
        SELECT session_id, seq, kind, payload_json, marker_id, mirror_key, attempts, next_attempt_at
        FROM jira_agent_outbox
        WHERE session_id = ${sessionId} AND status = 'pending' ORDER BY seq LIMIT 1
      `);
      return rows[0] === undefined ? null : toOutbox(rows[0]);
    },
  );
  const markOutboxSent: Service["markOutboxSent"] = Effect.fn("JiraAgentStore.markOutboxSent")(
    function* (sessionId, seq, jiraCommentId) {
      const now = yield* Clock.currentTimeMillis;
      yield* run(
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly mirror_key: string | null }>`
              UPDATE jira_agent_outbox SET status = 'sent', jira_comment_id = ${jiraCommentId},
                next_attempt_at = ${now}
              WHERE session_id = ${sessionId} AND seq = ${seq} RETURNING mirror_key`;
            if (jiraCommentId === null) return;
            yield* sql`
              INSERT INTO jira_agent_own_comments (account_key, comment_id, session_id)
              SELECT account_key, ${jiraCommentId}, session_id FROM jira_agent_sessions
              WHERE session_id = ${sessionId}
              ON CONFLICT DO NOTHING`;
            const mirrorKey = rows[0]?.mirror_key;
            if (mirrorKey === null || mirrorKey === undefined) return;
            yield* sql`UPDATE jira_agent_mirrored SET jira_comment_id = ${jiraCommentId}
              WHERE session_id = ${sessionId} AND mirror_key = ${mirrorKey}
                AND jira_comment_id IS NULL`;
          }),
        ),
      );
    },
  );
  const rescheduleOutbox: Service["rescheduleOutbox"] = Effect.fn(
    "JiraAgentStore.rescheduleOutbox",
  )(function* (sessionId, seq, attempts, nextAttemptAt) {
    yield* run(
      sql`UPDATE jira_agent_outbox SET attempts = ${attempts}, next_attempt_at = ${nextAttemptAt}
        WHERE session_id = ${sessionId} AND seq = ${seq}`,
    );
  });
  const markOutboxFailed: Service["markOutboxFailed"] = Effect.fn(
    "JiraAgentStore.markOutboxFailed",
  )(function* (sessionId, seq) {
    const now = yield* Clock.currentTimeMillis;
    yield* run(
      sql`UPDATE jira_agent_outbox SET status = 'failed', next_attempt_at = ${now}
        WHERE session_id = ${sessionId} AND seq = ${seq}`,
    );
  });
  const pendingOutboxCount: Service["pendingOutboxCount"] = Effect.fn(
    "JiraAgentStore.pendingOutboxCount",
  )(function* (sessionId) {
    const rows = yield* run(
      sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM jira_agent_outbox
        WHERE session_id = ${sessionId} AND status = 'pending'`,
    );
    return rows[0]?.n ?? 0;
  });
  const dropOutbox: Service["dropOutbox"] = Effect.fn("JiraAgentStore.dropOutbox")(
    function* (sessionId) {
      const now = yield* Clock.currentTimeMillis;
      yield* run(
        sql`UPDATE jira_agent_outbox SET status = 'failed', next_attempt_at = ${now}
          WHERE session_id = ${sessionId} AND status = 'pending'`,
      );
    },
  );

  const ownCommentIds: Service["ownCommentIds"] = Effect.fn("JiraAgentStore.ownCommentIds")(
    function* (accountId, ids) {
      if (ids.length === 0) return new Set<string>();
      const rows = yield* run(sql<{ readonly comment_id: string }>`
        SELECT comment_id FROM jira_agent_own_comments
        WHERE account_key = ${accountKey(accountId)} AND ${sql.in("comment_id", ids)}
      `);
      return new Set(rows.map((row) => row.comment_id));
    },
  );
  const recordOwnComment: Service["recordOwnComment"] = Effect.fn(
    "JiraAgentStore.recordOwnComment",
  )(function* (input) {
    yield* run(
      sql`INSERT INTO jira_agent_own_comments (account_key, comment_id, session_id)
        VALUES (${accountKey(input.accountId)}, ${input.commentId}, ${input.sessionId})
        ON CONFLICT DO NOTHING`,
    );
  });

  const insertDelivery: Service["insertDelivery"] = Effect.fn("JiraAgentStore.insertDelivery")(
    function* (input) {
      const rows = yield* run(sql<{ readonly delivery_id: string }>`
        INSERT INTO jira_agent_deliveries (delivery_id, account_key, issue_key, received_at)
        VALUES (${input.deliveryId}, ${accountKey(input.accountId)}, ${input.issueKey},
          ${input.receivedAt})
        ON CONFLICT(delivery_id) DO NOTHING RETURNING delivery_id
      `);
      return rows.length > 0;
    },
  );
  const unprocessedDeliveries: Service["unprocessedDeliveries"] = Effect.fn(
    "JiraAgentStore.unprocessedDeliveries",
  )(function* (since) {
    const rows = yield* run(sql<{
      readonly delivery_id: string;
      readonly account_key: string;
      readonly issue_key: string;
      readonly received_at: number;
    }>`SELECT delivery_id, account_key, issue_key, received_at FROM jira_agent_deliveries
      WHERE processed_at IS NULL AND received_at >= ${since} ORDER BY received_at`);
    return rows.map((row) => ({
      deliveryId: row.delivery_id,
      accountId: accountRef(row.account_key),
      issueKey: row.issue_key,
      receivedAt: row.received_at,
    }));
  });
  const markDeliveriesProcessed: Service["markDeliveriesProcessed"] = Effect.fn(
    "JiraAgentStore.markDeliveriesProcessed",
  )(function* (input) {
    yield* run(
      sql`UPDATE jira_agent_deliveries SET processed_at = ${input.now}
        WHERE account_key = ${accountKey(input.accountId)} AND issue_key = ${input.issueKey}
          AND processed_at IS NULL AND received_at <= ${input.upTo}`,
    );
  });
  const pruneDeliveries: Service["pruneDeliveries"] = Effect.fn("JiraAgentStore.pruneDeliveries")(
    function* (before) {
      yield* run(sql`DELETE FROM jira_agent_deliveries WHERE received_at < ${before}`);
    },
  );
  const pruneFinished: Service["pruneFinished"] = Effect.fn("JiraAgentStore.pruneFinished")(
    function* (input) {
      yield* run(sql`DELETE FROM jira_agent_outbox
        WHERE status IN ('sent', 'failed') AND next_attempt_at < ${input.outboxBefore}`);
      yield* run(sql`DELETE FROM jira_agent_mirrored WHERE session_id IN (
        SELECT session_id FROM jira_agent_sessions
        WHERE state IN ('ended', 'done', 'stopped', 'error') AND updated_at < ${input.sessionsBefore}
      )`);
      yield* run(sql`DELETE FROM jira_agent_own_comments WHERE session_id IN (
        SELECT session_id FROM jira_agent_sessions
        WHERE state IN ('ended', 'done', 'stopped', 'error') AND updated_at < ${input.sessionsBefore}
      )`);
    },
  );

  return JiraAgentStore.of({
    subscribeChanges,
    subscribeSessionChanges,
    notifyChanged,
    getConfig,
    setConfig,
    isEnabled,
    setEnabled,
    listAccounts,
    getAccount,
    upsertAccount,
    patchAccount,
    touchWebhookDelivery,
    setLastPolledAt,
    deleteAccount,
    listRoutes,
    getRoute,
    upsertRoute,
    deleteRoute,
    deleteRoutes,
    routeConflict,
    insertSession,
    getSession,
    findByThread,
    findByRun,
    latestForIssue,
    listSessions,
    activeIssueKeys,
    hasActiveSessions,
    updateSession,
    getCursor,
    saveCursor,
    markMirrored,
    isMirrored,
    getMirrored,
    listMirrored,
    recordMirrorEdit,
    enqueue,
    sessionsWithPending,
    nextOutboxAttemptAt,
    headOfOutbox,
    markOutboxSent,
    rescheduleOutbox,
    markOutboxFailed,
    pendingOutboxCount,
    dropOutbox,
    hasPendingOutbox,
    ownCommentIds,
    recordOwnComment,
    insertDelivery,
    unprocessedDeliveries,
    markDeliveriesProcessed,
    pruneDeliveries,
    pruneFinished,
  });
});

export const layer = Layer.effect(JiraAgentStore, make);
