/** The Linear agent fork tables from `persistence/LinearAgentSchema.ts`. */
import type {
  LinearAgentInstall,
  LinearAgentProjectDefault,
  LinearAgentInstallStatus,
  LinearAgentSessionState,
  LinearAgentTeamRoute,
  LinearAgentTestProgress,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

export interface PendingElicitation {
  readonly kind: "approval" | "input" | "gate" | "escalation" | "project" | "pipeline" | "disabled";
  /** The J4 runtime request, for approvals and agent questions. */
  readonly requestId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly runId?: string | undefined;
  readonly stepIndex?: number | undefined;
  /** What each option does when picked; its `value` is what Linear sends back. */
  readonly options: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly questionId?: string | undefined;
  /** Candidate project ids, for a project choice. */
  readonly projectIds?: ReadonlyArray<string> | undefined;
  readonly pipelineIds?: ReadonlyArray<string> | undefined;
}

export interface SessionRow {
  readonly sessionId: string;
  readonly organizationId: string;
  readonly issueId: string;
  readonly issueIdentifier: string;
  readonly issueUrl: string;
  readonly teamId: string | null;
  readonly kind: "thread" | "pipeline";
  readonly threadId: string | null;
  readonly pipelineRunId: string | null;
  /** The linked environment the chat runs on, fixed at launch; null is this machine. */
  readonly environmentId: string | null;
  readonly state: LinearAgentSessionState;
  readonly origin: "mention" | "test" | "attached";
  readonly pending: ReadonlyArray<PendingElicitation>;
  readonly prUrls: ReadonlyArray<string>;
  readonly lastActivityAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type OutboxPayload =
  | {
      readonly kind: "activity";
      readonly content: Readonly<Record<string, unknown>>;
      readonly ephemeral?: boolean;
      readonly signal?: "select";
      readonly signalMetadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "plan";
      readonly plan: ReadonlyArray<{ readonly content: string; readonly status: string }>;
    }
  | {
      readonly kind: "externalUrls";
      readonly set?: ReadonlyArray<{ readonly label: string; readonly url: string }>;
      readonly added?: ReadonlyArray<{ readonly label: string; readonly url: string }>;
    };

export interface OutboxRow {
  readonly sessionId: string;
  readonly seq: number;
  readonly payload: OutboxPayload;
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

export const emptyTestProgress: LinearAgentTestProgress = {
  sessionId: null,
  webhookReceived: false,
  signatureOk: false,
  thoughtPosted: false,
  workLaunched: false,
  threadId: null,
  pipelineRunId: null,
  error: null,
};

export const stringify = (value: unknown): string => JSON.stringify(value);

export const parseJson = <A>(text: string | null, fallback: A): A => {
  if (text === null || text === "") return fallback;
  try {
    return JSON.parse(text) as A;
  } catch {
    return fallback;
  }
};

interface SessionSqlRow {
  readonly session_id: string;
  readonly organization_id: string;
  readonly issue_id: string;
  readonly issue_identifier: string;
  readonly issue_url: string;
  readonly team_id: string | null;
  readonly kind: string;
  readonly thread_id: string | null;
  readonly pipeline_run_id: string | null;
  readonly environment_id: string | null;
  readonly state: string;
  readonly origin: string;
  readonly pending_elicitation_json: string | null;
  readonly pr_urls_json: string;
  readonly last_activity_at: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const toSession = (row: SessionSqlRow): SessionRow => ({
  sessionId: row.session_id,
  organizationId: row.organization_id,
  issueId: row.issue_id,
  issueIdentifier: row.issue_identifier,
  issueUrl: row.issue_url,
  teamId: row.team_id,
  kind: row.kind === "pipeline" ? "pipeline" : "thread",
  threadId: row.thread_id,
  pipelineRunId: row.pipeline_run_id,
  environmentId: row.environment_id,
  state: row.state as LinearAgentSessionState,
  origin: row.origin === "test" ? "test" : row.origin === "attached" ? "attached" : "mention",
  pending: parseJson<ReadonlyArray<PendingElicitation>>(row.pending_elicitation_json, []),
  prUrls: parseJson<ReadonlyArray<string>>(row.pr_urls_json, []),
  lastActivityAt: row.last_activity_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

interface ProjectDefaultSqlRow {
  readonly organization_id: string;
  readonly linear_project_id: string;
  readonly linear_project_name: string;
  readonly default_pipeline_id: string;
}

const toProjectDefault = (row: ProjectDefaultSqlRow): LinearAgentProjectDefault =>
  ({
    organizationId: row.organization_id,
    linearProjectId: row.linear_project_id,
    linearProjectName: row.linear_project_name,
    defaultPipelineId: row.default_pipeline_id,
  }) as LinearAgentProjectDefault;

interface InstallSqlRow {
  readonly organization_id: string;
  readonly organization_name: string;
  readonly url_key: string | null;
  readonly app_user_id: string;
  readonly app_user_name: string;
  readonly scopes_json: string;
  readonly status: string;
  readonly installed_at: string;
  readonly updated_at: string;
}

const toInstall = (row: InstallSqlRow): LinearAgentInstall => ({
  organizationId: row.organization_id,
  organizationName: row.organization_name,
  urlKey: row.url_key,
  appUserId: row.app_user_id,
  appUserName: row.app_user_name,
  scopes: parseJson<ReadonlyArray<string>>(row.scopes_json, []),
  status: row.status as LinearAgentInstallStatus,
  installedAt: row.installed_at,
  updatedAt: row.updated_at,
});

interface RouteSqlRow {
  readonly organization_id: string;
  readonly team_id: string;
  readonly team_key: string;
  readonly team_name: string;
  readonly enabled: number;
  readonly project_id: string | null;
  readonly default_pipeline_id: string | null;
  readonly runtime_mode: string | null;
  readonly allowed_user_ids_json: string | null;
  readonly access_removed: number;
  readonly mirror_linked_threads: number;
}

const toRoute = (row: RouteSqlRow): LinearAgentTeamRoute =>
  ({
    organizationId: row.organization_id,
    teamId: row.team_id,
    teamKey: row.team_key,
    teamName: row.team_name,
    enabled: row.enabled === 1,
    projectId: row.project_id,
    defaultPipelineId: row.default_pipeline_id,
    runtimeMode: row.runtime_mode as RuntimeMode | null,
    allowedUserIds:
      row.allowed_user_ids_json === null
        ? null
        : parseJson<ReadonlyArray<string>>(row.allowed_user_ids_json, []),
    accessRemoved: row.access_removed === 1,
    mirrorLinkedThreads: row.mirror_linked_threads !== 0,
  }) as LinearAgentTeamRoute;

/** J4 is creating a session on `issueId` for `threadId`: its `created` webhook adopts the thread. */
export interface AttachIntent {
  readonly organizationId: string;
  readonly issueId: string;
  readonly issueIdentifier: string;
  readonly threadId: string;
  readonly linkedAt: string;
}

export class LinearAgentStore extends Context.Service<
  LinearAgentStore,
  {
    /**
     * Signals writes to config, installs and routes. Coalesced: a subscriber that is busy sees
     * one signal for a burst of writes.
     */
    readonly subscribeChanges: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
    /** Signals session writes clients see (new sessions, state, kind, work), coalesced the same way. */
    readonly subscribeSessionChanges: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
    /** For changes stored elsewhere, such as secrets and server settings. */
    readonly notifyChanged: Effect.Effect<void>;
    readonly getConfig: (key: string) => Effect.Effect<string | null>;
    readonly setConfig: (key: string, value: string | null) => Effect.Effect<void>;

    readonly listInstalls: Effect.Effect<ReadonlyArray<LinearAgentInstall>>;
    readonly getInstall: (organizationId: string) => Effect.Effect<LinearAgentInstall | null>;
    readonly upsertInstall: (install: LinearAgentInstall) => Effect.Effect<void>;
    readonly setInstallStatus: (
      organizationId: string,
      status: LinearAgentInstallStatus,
      now: string,
    ) => Effect.Effect<void>;
    readonly deleteInstall: (organizationId: string) => Effect.Effect<void>;

    readonly listRoutes: Effect.Effect<ReadonlyArray<LinearAgentTeamRoute>>;
    readonly getRoute: (
      organizationId: string,
      teamId: string,
    ) => Effect.Effect<LinearAgentTeamRoute | null>;
    readonly upsertRoute: (route: LinearAgentTeamRoute) => Effect.Effect<void>;
    readonly deleteRoutes: (organizationId: string) => Effect.Effect<void>;

    readonly listProjectDefaults: Effect.Effect<ReadonlyArray<LinearAgentProjectDefault>>;
    readonly getProjectDefault: (
      organizationId: string,
      linearProjectId: string,
    ) => Effect.Effect<LinearAgentProjectDefault | null>;
    readonly upsertProjectDefault: (value: LinearAgentProjectDefault) => Effect.Effect<void>;
    readonly deleteProjectDefault: (
      organizationId: string,
      linearProjectId: string,
    ) => Effect.Effect<void>;
    readonly deleteProjectDefaults: (organizationId: string) => Effect.Effect<void>;

    /** Replaces the issue's intent. */
    readonly putAttachIntent: (intent: AttachIntent, expiresAt: number) => Effect.Effect<void>;
    /** Single use: deleted as it is read. Null when there is none or it has expired. */
    readonly takeAttachIntent: (
      organizationId: string,
      issueId: string,
      now: number,
    ) => Effect.Effect<AttachIntent | null>;
    /** The link's session; null records that the automatic attach declined it. */
    readonly claimAttachedLink: (input: {
      readonly threadId: string;
      readonly issueIdentifier: string;
      readonly linkedAt: string;
      readonly sessionId: string | null;
    }) => Effect.Effect<void>;
    readonly isLinkAttached: (
      threadId: string,
      issueIdentifier: string,
      linkedAt: string,
    ) => Effect.Effect<boolean>;
    /** The thread's session on that issue, unless it has ended. */
    readonly findLiveByThreadIssue: (
      threadId: string,
      issueIdentifier: string,
    ) => Effect.Effect<SessionRow | null>;
    /**
     * The chat sessions here on the thread that have not ended: a new run reopens the finished
     * ones. A chat on another machine is not here, and never reopens.
     */
    readonly listChatSessions: (threadId: string) => Effect.Effect<ReadonlyArray<SessionRow>>;

    readonly insertSession: (session: SessionRow) => Effect.Effect<boolean>;
    /**
     * Active chat and pipeline sessions per environment id; this machine is the null key. The
     * session being placed is active already, so it is left out of its own count.
     */
    readonly activeSessionCounts: (
      exceptSessionId: string,
    ) => Effect.Effect<ReadonlyMap<string | null, number>>;
    readonly getSession: (sessionId: string) => Effect.Effect<SessionRow | null>;
    readonly findByThread: (threadId: string) => Effect.Effect<SessionRow | null>;
    readonly findByRun: (runId: string) => Effect.Effect<SessionRow | null>;
    readonly listSessions: (input: {
      readonly activeOnly?: boolean;
      readonly organizationId?: string;
      readonly limit?: number;
    }) => Effect.Effect<ReadonlyArray<SessionRow>>;
    readonly updateSession: (
      sessionId: string,
      patch: {
        readonly state?: LinearAgentSessionState;
        readonly threadId?: string | null;
        readonly pipelineRunId?: string | null;
        readonly environmentId?: string | null;
        readonly kind?: "thread" | "pipeline";
        readonly teamId?: string;
        readonly pending?: ReadonlyArray<PendingElicitation>;
        readonly prUrls?: ReadonlyArray<string>;
        readonly lastActivityAt?: string;
      },
      now: string,
    ) => Effect.Effect<void>;

    /** True when the key was new, so the caller emits the activity it stands for. */
    readonly markMirrored: (sessionId: string, key: string) => Effect.Effect<boolean>;
    readonly isMirrored: (sessionId: string, key: string) => Effect.Effect<boolean>;

    /**
     * Appends an outbox row. With `mirrorKey` it also records the cursor in the same transaction
     * and returns false, writing nothing, when the key was already mirrored.
     */
    readonly enqueue: (input: {
      readonly sessionId: string;
      readonly payload: OutboxPayload;
      readonly mirrorKey?: string | undefined;
    }) => Effect.Effect<boolean>;
    readonly sessionsWithPending: Effect.Effect<ReadonlyArray<string>>;
    /** When the earliest queue head is due, in epoch ms; null when nothing is pending. */
    readonly nextOutboxAttemptAt: Effect.Effect<number | null>;
    readonly headOfOutbox: (sessionId: string) => Effect.Effect<OutboxRow | null>;
    readonly markOutboxDone: (
      sessionId: string,
      seq: number,
      activityId: string | null,
    ) => Effect.Effect<void>;
    readonly rescheduleOutbox: (
      sessionId: string,
      seq: number,
      attempts: number,
      nextAttemptAt: number,
    ) => Effect.Effect<void>;
    readonly pendingOutboxCount: (sessionId: string) => Effect.Effect<number>;
    readonly dropOutbox: (sessionId: string) => Effect.Effect<void>;

    /** True when the delivery was new; the payload is kept until it has been processed. */
    readonly claimDelivery: (
      deliveryId: string,
      now: number,
      payloadJson: string,
    ) => Effect.Effect<boolean>;
    readonly markDeliveryProcessed: (deliveryId: string) => Effect.Effect<void>;
    readonly unprocessedDeliveries: (
      since: number,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly deliveryId: string; readonly payloadJson: string }>
    >;
    readonly pruneDeliveries: (before: number) => Effect.Effect<void>;
    /** Deletes outbox rows finished before `outboxBefore`, and mirror keys of sessions ended before `sessionsBefore`. */
    readonly pruneFinished: (input: {
      readonly outboxBefore: number;
      readonly sessionsBefore: string;
    }) => Effect.Effect<void>;

    readonly putOAuthState: (input: {
      readonly state: string;
      readonly verifier: string;
      readonly callback: string;
      readonly returnTo: string | null;
      readonly expiresAt: number;
    }) => Effect.Effect<void>;
    /** Single use: the row is deleted as it is read. Null when unknown or expired. */
    readonly consumeOAuthState: (
      state: string,
      now: number,
    ) => Effect.Effect<{
      readonly verifier: string;
      readonly callback: string;
      readonly returnTo: string | null;
    } | null>;

    /** Every mirror key of a session, to seed the mirror's memory in one query. */
    readonly listMirroredKeys: (sessionId: string) => Effect.Effect<ReadonlyArray<string>>;
    readonly hasDelivery: (deliveryId: string) => Effect.Effect<boolean>;
    /**
     * Claims a delivery and a marker for its body bytes in one transaction. False, writing
     * nothing, when either was seen before.
     */
    readonly claimDeliveryAndBody: (input: {
      readonly deliveryId: string;
      readonly bodyKey: string;
      readonly now: number;
      readonly payloadJson: string;
    }) => Effect.Effect<boolean>;
  }
>()("t3/linearAgent/LinearAgentStore") {}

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

  const getConfig: LinearAgentStore["Service"]["getConfig"] = Effect.fn(
    "LinearAgentStore.getConfig",
  )(function* (key) {
    const rows = yield* run(
      sql<{ readonly value: string }>`SELECT value FROM linear_agent_config WHERE key = ${key}`,
    );
    return rows[0]?.value ?? null;
  });
  const setConfig: LinearAgentStore["Service"]["setConfig"] = Effect.fn(
    "LinearAgentStore.setConfig",
  )(function* (key, value) {
    yield* run(
      value === null
        ? sql`DELETE FROM linear_agent_config WHERE key = ${key}`
        : sql`INSERT INTO linear_agent_config (key, value) VALUES (${key}, ${value})
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    yield* notifyChanged;
  });

  const listInstalls = run(
    sql<InstallSqlRow>`SELECT * FROM linear_agent_installs ORDER BY installed_at`,
  ).pipe(Effect.map((rows) => rows.map(toInstall)));
  const getInstall: LinearAgentStore["Service"]["getInstall"] = Effect.fn(
    "LinearAgentStore.getInstall",
  )(function* (organizationId) {
    const rows = yield* run(
      sql<InstallSqlRow>`SELECT * FROM linear_agent_installs WHERE organization_id = ${organizationId}`,
    );
    return rows[0] === undefined ? null : toInstall(rows[0]);
  });
  const upsertInstall: LinearAgentStore["Service"]["upsertInstall"] = Effect.fn(
    "LinearAgentStore.upsertInstall",
  )(function* (install) {
    yield* run(sql`
      INSERT INTO linear_agent_installs (organization_id, organization_name, url_key, app_user_id,
        app_user_name, scopes_json, status, installed_at, updated_at)
      VALUES (${install.organizationId}, ${install.organizationName}, ${install.urlKey},
        ${install.appUserId}, ${install.appUserName}, ${stringify(install.scopes)},
        ${install.status}, ${install.installedAt}, ${install.updatedAt})
      ON CONFLICT(organization_id) DO UPDATE SET organization_name = excluded.organization_name,
        url_key = excluded.url_key, app_user_id = excluded.app_user_id,
        app_user_name = excluded.app_user_name, scopes_json = excluded.scopes_json,
        status = excluded.status, updated_at = excluded.updated_at
    `);
    yield* notifyChanged;
  });
  const setInstallStatus: LinearAgentStore["Service"]["setInstallStatus"] = Effect.fn(
    "LinearAgentStore.setInstallStatus",
  )(function* (organizationId, status, now) {
    yield* run(
      sql`UPDATE linear_agent_installs SET status = ${status}, updated_at = ${now}
        WHERE organization_id = ${organizationId}`,
    );
    yield* notifyChanged;
  });
  const deleteInstall: LinearAgentStore["Service"]["deleteInstall"] = Effect.fn(
    "LinearAgentStore.deleteInstall",
  )(function* (organizationId) {
    yield* run(sql`DELETE FROM linear_agent_installs WHERE organization_id = ${organizationId}`);
    yield* notifyChanged;
  });

  const listRoutes = run(
    sql<RouteSqlRow>`SELECT * FROM linear_agent_team_routes ORDER BY organization_id, team_key`,
  ).pipe(Effect.map((rows) => rows.map(toRoute)));
  const getRoute: LinearAgentStore["Service"]["getRoute"] = Effect.fn("LinearAgentStore.getRoute")(
    function* (organizationId, teamId) {
      const rows = yield* run(
        sql<RouteSqlRow>`SELECT * FROM linear_agent_team_routes
        WHERE organization_id = ${organizationId} AND team_id = ${teamId}`,
      );
      return rows[0] === undefined ? null : toRoute(rows[0]);
    },
  );
  const upsertRoute: LinearAgentStore["Service"]["upsertRoute"] = Effect.fn(
    "LinearAgentStore.upsertRoute",
  )(function* (route) {
    yield* run(sql`
      INSERT INTO linear_agent_team_routes (organization_id, team_id, team_key, team_name, enabled,
        project_id, default_pipeline_id, runtime_mode, allowed_user_ids_json, access_removed,
        mirror_linked_threads)
      VALUES (${route.organizationId}, ${route.teamId}, ${route.teamKey}, ${route.teamName},
        ${route.enabled ? 1 : 0}, ${route.projectId}, ${route.defaultPipelineId},
        ${route.runtimeMode},
        ${route.allowedUserIds === null ? null : stringify(route.allowedUserIds)},
        ${route.accessRemoved ? 1 : 0}, ${route.mirrorLinkedThreads ? 1 : 0})
      ON CONFLICT(organization_id, team_id) DO UPDATE SET team_key = excluded.team_key,
        team_name = excluded.team_name, enabled = excluded.enabled,
        project_id = excluded.project_id, default_pipeline_id = excluded.default_pipeline_id,
        runtime_mode = excluded.runtime_mode,
        allowed_user_ids_json = excluded.allowed_user_ids_json,
        access_removed = excluded.access_removed,
        mirror_linked_threads = excluded.mirror_linked_threads
    `);
    yield* notifyChanged;
  });
  const deleteRoutes: LinearAgentStore["Service"]["deleteRoutes"] = Effect.fn(
    "LinearAgentStore.deleteRoutes",
  )(function* (organizationId) {
    yield* run(sql`DELETE FROM linear_agent_team_routes WHERE organization_id = ${organizationId}`);
    yield* notifyChanged;
  });

  const listProjectDefaults = run(
    sql<ProjectDefaultSqlRow>`SELECT * FROM linear_agent_project_defaults
      ORDER BY organization_id, linear_project_name`,
  ).pipe(Effect.map((rows) => rows.map(toProjectDefault)));
  const getProjectDefault: LinearAgentStore["Service"]["getProjectDefault"] = Effect.fn(
    "LinearAgentStore.getProjectDefault",
  )(function* (organizationId, linearProjectId) {
    const rows = yield* run(
      sql<ProjectDefaultSqlRow>`SELECT * FROM linear_agent_project_defaults
        WHERE organization_id = ${organizationId} AND linear_project_id = ${linearProjectId}`,
    );
    return rows[0] === undefined ? null : toProjectDefault(rows[0]);
  });
  const upsertProjectDefault: LinearAgentStore["Service"]["upsertProjectDefault"] = Effect.fn(
    "LinearAgentStore.upsertProjectDefault",
  )(function* (value) {
    yield* run(sql`
      INSERT INTO linear_agent_project_defaults (organization_id, linear_project_id,
        linear_project_name, default_pipeline_id)
      VALUES (${value.organizationId}, ${value.linearProjectId}, ${value.linearProjectName},
        ${value.defaultPipelineId})
      ON CONFLICT(organization_id, linear_project_id) DO UPDATE SET
        linear_project_name = excluded.linear_project_name,
        default_pipeline_id = excluded.default_pipeline_id
    `);
    yield* notifyChanged;
  });
  const deleteProjectDefault: LinearAgentStore["Service"]["deleteProjectDefault"] = Effect.fn(
    "LinearAgentStore.deleteProjectDefault",
  )(function* (organizationId, linearProjectId) {
    yield* run(
      sql`DELETE FROM linear_agent_project_defaults
        WHERE organization_id = ${organizationId} AND linear_project_id = ${linearProjectId}`,
    );
    yield* notifyChanged;
  });
  const deleteProjectDefaults: LinearAgentStore["Service"]["deleteProjectDefaults"] = Effect.fn(
    "LinearAgentStore.deleteProjectDefaults",
  )(function* (organizationId) {
    yield* run(
      sql`DELETE FROM linear_agent_project_defaults WHERE organization_id = ${organizationId}`,
    );
    yield* notifyChanged;
  });

  const putAttachIntent: LinearAgentStore["Service"]["putAttachIntent"] = Effect.fn(
    "LinearAgentStore.putAttachIntent",
  )(function* (intent, expiresAt) {
    yield* run(sql`
      INSERT INTO linear_agent_attach_intents (organization_id, issue_id, issue_identifier,
        thread_id, linked_at, expires_at)
      VALUES (${intent.organizationId}, ${intent.issueId}, ${intent.issueIdentifier},
        ${intent.threadId}, ${intent.linkedAt}, ${expiresAt})
      ON CONFLICT(organization_id, issue_id) DO UPDATE SET
        issue_identifier = excluded.issue_identifier, thread_id = excluded.thread_id,
        linked_at = excluded.linked_at, expires_at = excluded.expires_at
    `);
  });
  const takeAttachIntent: LinearAgentStore["Service"]["takeAttachIntent"] = Effect.fn(
    "LinearAgentStore.takeAttachIntent",
  )(function* (organizationId, issueId, now) {
    const rows = yield* run(sql<{
      readonly issue_identifier: string;
      readonly thread_id: string;
      readonly linked_at: string;
      readonly expires_at: number;
    }>`DELETE FROM linear_agent_attach_intents
      WHERE organization_id = ${organizationId} AND issue_id = ${issueId}
      RETURNING issue_identifier, thread_id, linked_at, expires_at`);
    const row = rows[0];
    if (row === undefined || row.expires_at < now) return null;
    return {
      organizationId,
      issueId,
      issueIdentifier: row.issue_identifier,
      threadId: row.thread_id,
      linkedAt: row.linked_at,
    };
  });
  const claimAttachedLink: LinearAgentStore["Service"]["claimAttachedLink"] = Effect.fn(
    "LinearAgentStore.claimAttachedLink",
  )(function* (input) {
    yield* run(sql`
      INSERT INTO linear_agent_attached_links (thread_id, issue_identifier, linked_at, session_id)
      VALUES (${input.threadId}, ${input.issueIdentifier}, ${input.linkedAt}, ${input.sessionId})
      ON CONFLICT DO UPDATE SET session_id = excluded.session_id
        WHERE excluded.session_id IS NOT NULL
    `);
  });
  const isLinkAttached: LinearAgentStore["Service"]["isLinkAttached"] = Effect.fn(
    "LinearAgentStore.isLinkAttached",
  )(function* (threadId, issueIdentifier, linkedAt) {
    const rows = yield* run(
      sql`SELECT 1 FROM linear_agent_attached_links WHERE thread_id = ${threadId}
        AND issue_identifier = ${issueIdentifier} AND linked_at = ${linkedAt}`,
    );
    return rows.length > 0;
  });
  const findLiveByThreadIssue: LinearAgentStore["Service"]["findLiveByThreadIssue"] = Effect.fn(
    "LinearAgentStore.findLiveByThreadIssue",
  )(function* (threadId, issueIdentifier) {
    const rows = yield* run(
      sql<SessionSqlRow>`SELECT * FROM linear_agent_sessions WHERE thread_id = ${threadId}
        AND issue_identifier = ${issueIdentifier} COLLATE NOCASE AND state != 'ended'
        ORDER BY created_at DESC LIMIT 1`,
    );
    return rows[0] === undefined ? null : toSession(rows[0]);
  });
  const listChatSessions: LinearAgentStore["Service"]["listChatSessions"] = Effect.fn(
    "LinearAgentStore.listChatSessions",
  )(function* (threadId) {
    const rows = yield* run(
      sql<SessionSqlRow>`SELECT * FROM linear_agent_sessions WHERE thread_id = ${threadId}
        AND kind = 'thread' AND state != 'ended' AND environment_id IS NULL`,
    );
    return rows.map(toSession);
  });

  const insertSession: LinearAgentStore["Service"]["insertSession"] = Effect.fn(
    "LinearAgentStore.insertSession",
  )(function* (s) {
    const rows = yield* run(sql<{ readonly session_id: string }>`
      INSERT INTO linear_agent_sessions (session_id, organization_id, issue_id, issue_identifier,
        issue_url, team_id, kind, thread_id, pipeline_run_id, environment_id, state, origin,
        pending_elicitation_json, pr_urls_json, last_activity_at, created_at, updated_at)
      VALUES (${s.sessionId}, ${s.organizationId}, ${s.issueId}, ${s.issueIdentifier}, ${s.issueUrl},
        ${s.teamId}, ${s.kind}, ${s.threadId}, ${s.pipelineRunId}, ${s.environmentId}, ${s.state}, ${s.origin},
        ${s.pending.length === 0 ? null : stringify(s.pending)},
        ${stringify(s.prUrls)}, ${s.lastActivityAt}, ${s.createdAt}, ${s.updatedAt})
      ON CONFLICT(session_id) DO NOTHING
      RETURNING session_id
    `);
    if (rows.length > 0) yield* notifySessionsChanged;
    return rows.length > 0;
  });
  const activeSessionCounts: LinearAgentStore["Service"]["activeSessionCounts"] = (
    exceptSessionId,
  ) =>
    run(
      sql<{ readonly environment_id: string | null; readonly count: number }>`
      SELECT environment_id, COUNT(*) AS count FROM linear_agent_sessions
      WHERE state IN ('working', 'awaiting-input') AND session_id != ${exceptSessionId}
      GROUP BY environment_id
    `,
    ).pipe(Effect.map((rows) => new Map(rows.map((row) => [row.environment_id, row.count]))));
  const getSession: LinearAgentStore["Service"]["getSession"] = Effect.fn(
    "LinearAgentStore.getSession",
  )(function* (sessionId) {
    const rows = yield* run(
      sql<SessionSqlRow>`SELECT * FROM linear_agent_sessions WHERE session_id = ${sessionId}`,
    );
    return rows[0] === undefined ? null : toSession(rows[0]);
  });
  const findByThread: LinearAgentStore["Service"]["findByThread"] = Effect.fn(
    "LinearAgentStore.findByThread",
  )(function* (threadId) {
    const rows = yield* run(
      sql<SessionSqlRow>`SELECT * FROM linear_agent_sessions WHERE thread_id = ${threadId}
        ORDER BY created_at DESC LIMIT 1`,
    );
    return rows[0] === undefined ? null : toSession(rows[0]);
  });
  const findByRun: LinearAgentStore["Service"]["findByRun"] = Effect.fn(
    "LinearAgentStore.findByRun",
  )(function* (runId) {
    const rows = yield* run(
      sql<SessionSqlRow>`SELECT * FROM linear_agent_sessions WHERE pipeline_run_id = ${runId}
        ORDER BY created_at DESC LIMIT 1`,
    );
    return rows[0] === undefined ? null : toSession(rows[0]);
  });
  const listSessions: LinearAgentStore["Service"]["listSessions"] = Effect.fn(
    "LinearAgentStore.listSessions",
  )(function* (input) {
    const limit = input.limit ?? 200;
    // Only the filters given, so SQLite can use the state and updated_at indexes.
    const where = sql.and([
      ...(input.activeOnly === true ? [sql`state IN ('working', 'awaiting-input')`] : []),
      ...(input.organizationId === undefined
        ? []
        : [sql`organization_id = ${input.organizationId}`]),
    ]);
    const rows = yield* run(sql<SessionSqlRow>`
      SELECT * FROM linear_agent_sessions WHERE ${where}
      ORDER BY updated_at DESC LIMIT ${limit}
    `);
    return rows.map(toSession);
  });
  const updateSession: LinearAgentStore["Service"]["updateSession"] = Effect.fn(
    "LinearAgentStore.updateSession",
  )(function* (sessionId, patch, now) {
    // One statement that touches only the patched columns: a read-then-write here let the outbox's
    // activity stamp overwrite a state set at the same moment. `updated_at` and the change signal
    // follow only what clients see, so an activity stamp neither reorders nor wakes them.
    const visible =
      patch.state !== undefined ||
      patch.kind !== undefined ||
      patch.threadId !== undefined ||
      patch.pipelineRunId !== undefined ||
      patch.environmentId !== undefined;
    yield* run(sql`
      UPDATE linear_agent_sessions SET
        state = COALESCE(${patch.state ?? null}, state),
        kind = COALESCE(${patch.kind ?? null}, kind),
        team_id = COALESCE(${patch.teamId ?? null}, team_id),
        thread_id = CASE WHEN ${patch.threadId === undefined ? 0 : 1} = 1
          THEN ${patch.threadId ?? null} ELSE thread_id END,
        pipeline_run_id = CASE WHEN ${patch.pipelineRunId === undefined ? 0 : 1} = 1
          THEN ${patch.pipelineRunId ?? null} ELSE pipeline_run_id END,
        environment_id = CASE WHEN ${patch.environmentId === undefined ? 0 : 1} = 1
          THEN ${patch.environmentId ?? null} ELSE environment_id END,
        pending_elicitation_json = CASE WHEN ${patch.pending === undefined ? 0 : 1} = 1
          THEN ${patch.pending === undefined || patch.pending.length === 0 ? null : stringify(patch.pending)}
          ELSE pending_elicitation_json END,
        pr_urls_json = COALESCE(${patch.prUrls === undefined ? null : stringify(patch.prUrls)}, pr_urls_json),
        last_activity_at = COALESCE(${patch.lastActivityAt ?? null}, last_activity_at),
        updated_at = CASE WHEN ${visible ? 1 : 0} = 1 THEN ${now} ELSE updated_at END
      WHERE session_id = ${sessionId}
    `);
    if (visible) yield* notifySessionsChanged;
  });

  const markMirrored: LinearAgentStore["Service"]["markMirrored"] = Effect.fn(
    "LinearAgentStore.markMirrored",
  )(function* (sessionId, key) {
    const rows = yield* run(sql<{ readonly mirror_key: string }>`
      INSERT INTO linear_agent_mirrored (session_id, mirror_key) VALUES (${sessionId}, ${key})
      ON CONFLICT DO NOTHING RETURNING mirror_key
    `);
    return rows.length > 0;
  });
  const isMirrored: LinearAgentStore["Service"]["isMirrored"] = Effect.fn(
    "LinearAgentStore.isMirrored",
  )(function* (sessionId, key) {
    const rows = yield* run(
      sql`SELECT 1 FROM linear_agent_mirrored WHERE session_id = ${sessionId} AND mirror_key = ${key}`,
    );
    return rows.length > 0;
  });

  const enqueue: LinearAgentStore["Service"]["enqueue"] = Effect.fn("LinearAgentStore.enqueue")(
    function* (input) {
      return yield* run(
        sql.withTransaction(
          Effect.gen(function* () {
            if (input.mirrorKey !== undefined) {
              const fresh = yield* markMirrored(input.sessionId, input.mirrorKey);
              if (!fresh) return false;
            }
            const ephemeral =
              input.payload.kind === "activity" && input.payload.ephemeral === true ? 1 : 0;
            // A newer ephemeral activity or plan replaces an unsent older one.
            if (ephemeral === 1) {
              yield* sql`DELETE FROM linear_agent_outbox WHERE session_id = ${input.sessionId}
                AND status = 'pending' AND attempts = 0 AND ephemeral = 1`;
            }
            if (input.payload.kind === "plan") {
              yield* sql`DELETE FROM linear_agent_outbox WHERE session_id = ${input.sessionId}
                AND status = 'pending' AND attempts = 0 AND payload_json LIKE '{"kind":"plan"%'`;
            }
            const bumped = yield* sql<{ readonly outbox_seq: number }>`
              UPDATE linear_agent_sessions SET outbox_seq = outbox_seq + 1
              WHERE session_id = ${input.sessionId} RETURNING outbox_seq
            `;
            const seq = bumped[0]?.outbox_seq;
            if (seq === undefined) return false;
            yield* sql`
              INSERT INTO linear_agent_outbox (session_id, seq, payload_json, ephemeral, status)
              VALUES (${input.sessionId}, ${seq}, ${stringify(input.payload)}, ${ephemeral}, 'pending')
            `;
            return true;
          }),
        ),
      );
    },
  );
  const sessionsWithPending = run(
    sql<{ readonly session_id: string }>`
      SELECT DISTINCT session_id FROM linear_agent_outbox WHERE status = 'pending'`,
  ).pipe(Effect.map((rows) => rows.map((row) => row.session_id)));
  // Only heads count: rows behind a head wait for it, whatever their own time says.
  const nextOutboxAttemptAt = run(
    sql<{ readonly at: number | null }>`
      SELECT MIN(head.next_attempt_at) AS at FROM linear_agent_outbox head
      WHERE head.status = 'pending' AND head.seq = (
        SELECT MIN(other.seq) FROM linear_agent_outbox other
        WHERE other.status = 'pending' AND other.session_id = head.session_id
      )`,
  ).pipe(Effect.map((rows) => rows[0]?.at ?? null));
  const headOfOutbox: LinearAgentStore["Service"]["headOfOutbox"] = Effect.fn(
    "LinearAgentStore.headOfOutbox",
  )(function* (sessionId) {
    const rows = yield* run(sql<{
      readonly seq: number;
      readonly payload_json: string;
      readonly attempts: number;
      readonly next_attempt_at: number;
    }>`
      SELECT seq, payload_json, attempts, next_attempt_at FROM linear_agent_outbox
      WHERE session_id = ${sessionId} AND status = 'pending' ORDER BY seq LIMIT 1
    `);
    const row = rows[0];
    if (row === undefined) return null;
    return {
      sessionId,
      seq: row.seq,
      payload: parseJson<OutboxPayload>(row.payload_json, { kind: "activity", content: {} }),
      attempts: row.attempts,
      nextAttemptAt: row.next_attempt_at,
    };
  });
  const markOutboxDone: LinearAgentStore["Service"]["markOutboxDone"] = Effect.fn(
    "LinearAgentStore.markOutboxDone",
  )(function* (sessionId, seq, activityId) {
    const now = yield* Clock.currentTimeMillis;
    yield* run(
      sql`UPDATE linear_agent_outbox SET status = 'done', activity_id = ${activityId},
        next_attempt_at = ${now} WHERE session_id = ${sessionId} AND seq = ${seq}`,
    );
  });
  const rescheduleOutbox: LinearAgentStore["Service"]["rescheduleOutbox"] = Effect.fn(
    "LinearAgentStore.rescheduleOutbox",
  )(function* (sessionId, seq, attempts, nextAttemptAt) {
    yield* run(
      sql`UPDATE linear_agent_outbox SET attempts = ${attempts}, next_attempt_at = ${nextAttemptAt}
        WHERE session_id = ${sessionId} AND seq = ${seq}`,
    );
  });
  const pendingOutboxCount: LinearAgentStore["Service"]["pendingOutboxCount"] = Effect.fn(
    "LinearAgentStore.pendingOutboxCount",
  )(function* (sessionId) {
    const rows = yield* run(
      sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM linear_agent_outbox
        WHERE session_id = ${sessionId} AND status = 'pending'`,
    );
    return rows[0]?.n ?? 0;
  });
  const dropOutbox: LinearAgentStore["Service"]["dropOutbox"] = Effect.fn(
    "LinearAgentStore.dropOutbox",
  )(function* (sessionId) {
    const now = yield* Clock.currentTimeMillis;
    yield* run(
      sql`UPDATE linear_agent_outbox SET status = 'dropped', next_attempt_at = ${now}
        WHERE session_id = ${sessionId} AND status = 'pending'`,
    );
  });

  const claimDelivery: LinearAgentStore["Service"]["claimDelivery"] = Effect.fn(
    "LinearAgentStore.claimDelivery",
  )(function* (deliveryId, now, payloadJson) {
    const rows = yield* run(sql<{ readonly delivery_id: string }>`
      INSERT INTO linear_agent_deliveries (delivery_id, received_at, payload_json, processed)
      VALUES (${deliveryId}, ${now}, ${payloadJson}, 0)
      ON CONFLICT(delivery_id) DO NOTHING RETURNING delivery_id
    `);
    return rows.length > 0;
  });
  const markDeliveryProcessed: LinearAgentStore["Service"]["markDeliveryProcessed"] = Effect.fn(
    "LinearAgentStore.markDeliveryProcessed",
  )(function* (deliveryId) {
    yield* run(
      sql`UPDATE linear_agent_deliveries SET processed = 1, payload_json = NULL WHERE delivery_id = ${deliveryId}`,
    );
  });
  const unprocessedDeliveries: LinearAgentStore["Service"]["unprocessedDeliveries"] = Effect.fn(
    "LinearAgentStore.unprocessedDeliveries",
  )(function* (since) {
    const rows = yield* run(sql<{
      readonly delivery_id: string;
      readonly payload_json: string;
    }>`SELECT delivery_id, payload_json FROM linear_agent_deliveries
      WHERE processed = 0 AND payload_json IS NOT NULL AND received_at >= ${since}
      ORDER BY received_at`);
    return rows.map((row) => ({ deliveryId: row.delivery_id, payloadJson: row.payload_json }));
  });
  const pruneDeliveries: LinearAgentStore["Service"]["pruneDeliveries"] = Effect.fn(
    "LinearAgentStore.pruneDeliveries",
  )(function* (before) {
    yield* run(sql`DELETE FROM linear_agent_deliveries WHERE received_at < ${before}`);
    yield* run(sql`DELETE FROM linear_agent_oauth_states WHERE expires_at < ${before}`);
  });
  const pruneFinished: LinearAgentStore["Service"]["pruneFinished"] = Effect.fn(
    "LinearAgentStore.pruneFinished",
  )(function* (input) {
    yield* run(sql`DELETE FROM linear_agent_outbox
      WHERE status IN ('done', 'dropped') AND next_attempt_at < ${input.outboxBefore}`);
    yield* run(sql`DELETE FROM linear_agent_mirrored WHERE session_id IN (
      SELECT session_id FROM linear_agent_sessions
      WHERE state IN ('ended', 'done', 'stopped', 'error') AND updated_at < ${input.sessionsBefore}
    )`);
  });

  const putOAuthState: LinearAgentStore["Service"]["putOAuthState"] = Effect.fn(
    "LinearAgentStore.putOAuthState",
  )(function* (input) {
    yield* run(sql`
      INSERT INTO linear_agent_oauth_states (state, verifier, callback, return_to, expires_at)
      VALUES (${input.state}, ${input.verifier}, ${input.callback}, ${input.returnTo}, ${input.expiresAt})
    `);
  });
  const consumeOAuthState: LinearAgentStore["Service"]["consumeOAuthState"] = Effect.fn(
    "LinearAgentStore.consumeOAuthState",
  )(function* (state, now) {
    const rows = yield* run(sql<{
      readonly verifier: string;
      readonly callback: string;
      readonly return_to: string | null;
      readonly expires_at: number;
    }>`DELETE FROM linear_agent_oauth_states WHERE state = ${state}
      RETURNING verifier, callback, return_to, expires_at`);
    const row = rows[0];
    if (row === undefined || row.expires_at < now) return null;
    return { verifier: row.verifier, callback: row.callback, returnTo: row.return_to };
  });

  const listMirroredKeys: LinearAgentStore["Service"]["listMirroredKeys"] = Effect.fn(
    "LinearAgentStore.listMirroredKeys",
  )(function* (sessionId) {
    const rows = yield* run(
      sql<{
        readonly mirror_key: string;
      }>`SELECT mirror_key FROM linear_agent_mirrored WHERE session_id = ${sessionId}`,
    );
    return rows.map((row) => row.mirror_key);
  });
  const hasDelivery: LinearAgentStore["Service"]["hasDelivery"] = Effect.fn(
    "LinearAgentStore.hasDelivery",
  )(function* (deliveryId) {
    const rows = yield* run(
      sql`SELECT 1 FROM linear_agent_deliveries WHERE delivery_id = ${deliveryId}`,
    );
    return rows.length > 0;
  });

  const claimDeliveryAndBody: LinearAgentStore["Service"]["claimDeliveryAndBody"] = Effect.fn(
    "LinearAgentStore.claimDeliveryAndBody",
  )(function* (input) {
    return yield* run(
      sql.withTransaction(
        Effect.gen(function* () {
          const seen = yield* sql`SELECT 1 FROM linear_agent_deliveries
            WHERE delivery_id IN (${input.deliveryId}, ${input.bodyKey})`;
          if (seen.length > 0) return false;
          yield* sql`INSERT INTO linear_agent_deliveries
            (delivery_id, received_at, payload_json, processed)
            VALUES (${input.bodyKey}, ${input.now}, NULL, 1)`;
          yield* sql`INSERT INTO linear_agent_deliveries
            (delivery_id, received_at, payload_json, processed)
            VALUES (${input.deliveryId}, ${input.now}, ${input.payloadJson}, 0)`;
          return true;
        }),
      ),
    );
  });

  return LinearAgentStore.of({
    subscribeChanges,
    subscribeSessionChanges,
    notifyChanged,
    getConfig,
    setConfig,
    listInstalls,
    getInstall,
    upsertInstall,
    setInstallStatus,
    deleteInstall,
    listRoutes,
    getRoute,
    upsertRoute,
    deleteRoutes,
    listProjectDefaults,
    getProjectDefault,
    upsertProjectDefault,
    deleteProjectDefault,
    deleteProjectDefaults,
    putAttachIntent,
    takeAttachIntent,
    claimAttachedLink,
    isLinkAttached,
    findLiveByThreadIssue,
    listChatSessions,
    insertSession,
    activeSessionCounts,
    getSession,
    findByThread,
    findByRun,
    listSessions,
    updateSession,
    markMirrored,
    isMirrored,
    enqueue,
    sessionsWithPending,
    nextOutboxAttemptAt,
    headOfOutbox,
    markOutboxDone,
    rescheduleOutbox,
    pendingOutboxCount,
    dropOutbox,
    claimDelivery,
    markDeliveryProcessed,
    unprocessedDeliveries,
    pruneDeliveries,
    pruneFinished,
    putOAuthState,
    consumeOAuthState,
    listMirroredKeys,
    hasDelivery,
    claimDeliveryAndBody,
  });
});

export const layer = Layer.effect(LinearAgentStore, make);
