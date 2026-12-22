import {
  BOT_DEFAULT_MAX_AUTONOMOUS_RUNS_PER_HOUR,
  BOT_MAX_LIST_LIMIT,
  BotGlobalSettings,
  BotHandoff,
  BotInboxItem,
  BotManagedThreadLink,
  BotRecord,
  type BotHandoffId,
  type BotId,
  type BotInboxItemId,
  type BotInboxItemStatus,
  type BotSlug,
  type BotThreadKind,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

export class BotStoreError extends Schema.TaggedError<BotStoreError>()("BotStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Bot store operation "${this.operation}" failed.`;
  }
}

export interface BotScheduleLink {
  readonly scheduledTaskId: ScheduledTaskId;
  readonly botId: BotId;
  readonly playbookSlug: BotSlug | null;
  readonly updatedAt: string;
}

export interface BotLiveStatsRow {
  readonly pendingApprovalsCount: number;
  readonly pendingQuestionsCount: number;
  readonly unreadCount: number;
  readonly activeThreadsCount: number;
  readonly hasWorkingHandoff: boolean;
  readonly latestRunFailedPending: boolean;
}

const clampLimit = (limit: number | undefined, fallback = 100): number =>
  Math.min(Math.max(1, Math.trunc(limit ?? fallback)), BOT_MAX_LIST_LIMIT);

const decodeBotRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(BotRecord));
const encodeBotRecord = Schema.encodeEffect(Schema.fromJsonString(BotRecord));
const decodeBotInboxItem = Schema.decodeUnknownEffect(Schema.fromJsonString(BotInboxItem));
const encodeBotInboxItem = Schema.encodeEffect(Schema.fromJsonString(BotInboxItem));
const decodeBotHandoff = Schema.decodeUnknownEffect(Schema.fromJsonString(BotHandoff));
const encodeBotHandoff = Schema.encodeEffect(Schema.fromJsonString(BotHandoff));
const decodeBotSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(BotGlobalSettings));
const encodeBotSettings = Schema.encodeEffect(Schema.fromJsonString(BotGlobalSettings));

const DEFAULT_SETTINGS: BotGlobalSettings = {
  maxAutonomousRunsPerHour: BOT_DEFAULT_MAX_AUTONOMOUS_RUNS_PER_HOUR,
  silentNoUpdateEnabled: true,
};

const storeError = (operation: string) => (cause: unknown) =>
  new BotStoreError({ operation, cause });

export class BotStore extends Context.Service<
  BotStore,
  {
    readonly changes: Stream.Stream<void>;
    readonly notifyChanged: () => Effect.Effect<void>;

    readonly listBots: (options?: {
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<ReadonlyArray<BotRecord>, BotStoreError>;
    readonly getBot: (botId: BotId) => Effect.Effect<BotRecord | null, BotStoreError>;
    readonly getBotByHandle: (handle: string) => Effect.Effect<BotRecord | null, BotStoreError>;
    readonly upsertBot: (bot: BotRecord) => Effect.Effect<void, BotStoreError>;
    readonly deleteBot: (botId: BotId) => Effect.Effect<boolean, BotStoreError>;

    readonly linkThread: (link: BotManagedThreadLink) => Effect.Effect<void, BotStoreError>;
    readonly unlinkThread: (threadId: ThreadId) => Effect.Effect<void, BotStoreError>;
    readonly getThreadLink: (
      threadId: ThreadId,
    ) => Effect.Effect<BotManagedThreadLink | null, BotStoreError>;
    readonly listBotThreads: (
      botId: BotId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<BotManagedThreadLink>, BotStoreError>;

    readonly linkSchedule: (link: BotScheduleLink) => Effect.Effect<void, BotStoreError>;
    readonly getScheduleLink: (
      scheduledTaskId: ScheduledTaskId,
    ) => Effect.Effect<BotScheduleLink | null, BotStoreError>;
    readonly unlinkSchedule: (
      scheduledTaskId: ScheduledTaskId,
    ) => Effect.Effect<void, BotStoreError>;
    readonly listScheduleLinks: (
      botId?: BotId,
    ) => Effect.Effect<ReadonlyArray<BotScheduleLink>, BotStoreError>;
    readonly listBotLiveStats: () => Effect.Effect<
      ReadonlyMap<BotId, BotLiveStatsRow>,
      BotStoreError
    >;

    readonly upsertInboxItem: (item: BotInboxItem) => Effect.Effect<BotInboxItem, BotStoreError>;
    readonly getInboxItem: (
      itemId: BotInboxItemId,
    ) => Effect.Effect<BotInboxItem | null, BotStoreError>;
    readonly listInboxItems: (input: {
      readonly botId?: BotId | undefined;
      readonly status?: BotInboxItemStatus | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotInboxItem>, BotStoreError>;
    readonly listPendingUserQuestionInboxItems: (input?: {
      readonly afterCreatedAt?: string | null | undefined;
      readonly afterId?: BotInboxItemId | null | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotInboxItem>, BotStoreError>;
    readonly findInboxByRuntimeRequest: (input: {
      readonly botId: BotId;
      readonly threadId: ThreadId;
      readonly runtimeRequestId: string;
    }) => Effect.Effect<BotInboxItem | null, BotStoreError>;

    readonly upsertHandoff: (handoff: BotHandoff) => Effect.Effect<void, BotStoreError>;
    readonly updateHandoff: (handoff: BotHandoff) => Effect.Effect<void, BotStoreError>;
    readonly getHandoff: (
      handoffId: BotHandoffId,
    ) => Effect.Effect<BotHandoff | null, BotStoreError>;
    readonly listHandoffs: (input?: {
      readonly botId?: BotId | undefined;
      readonly activeOnly?: boolean | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotHandoff>, BotStoreError>;
    readonly listAllActiveHandoffs: () => Effect.Effect<ReadonlyArray<BotHandoff>, BotStoreError>;
    readonly findActiveHandoffByTargetThread: (
      targetThreadId: ThreadId,
    ) => Effect.Effect<BotHandoff | null, BotStoreError>;
    readonly countOpenHandoffsForRoot: (
      rootHandoffId: BotHandoffId,
    ) => Effect.Effect<number, BotStoreError>;

    readonly recordFactoryCreation: (input: {
      readonly botId: BotId;
      readonly threadId: ThreadId;
      readonly createdAt: string;
    }) => Effect.Effect<void, BotStoreError>;

    readonly findRouterCursor: (key: string) => Effect.Effect<number | null, BotStoreError>;
    readonly getRouterCursor: (key: string) => Effect.Effect<number, BotStoreError>;
    readonly setRouterCursor: (
      key: string,
      lastSequence: number,
    ) => Effect.Effect<void, BotStoreError>;
    readonly latestOrchestrationEventSequence: () => Effect.Effect<number, BotStoreError>;

    readonly getSettingJson: (key: string) => Effect.Effect<string | null, BotStoreError>;
    readonly setSettingJson: (key: string, valueJson: string) => Effect.Effect<void, BotStoreError>;
    readonly getGlobalSettings: () => Effect.Effect<BotGlobalSettings, BotStoreError>;
    readonly setGlobalSettings: (
      settings: BotGlobalSettings,
    ) => Effect.Effect<BotGlobalSettings, BotStoreError>;

    readonly recordAutonomousRun: (input: {
      readonly id: string;
      readonly botId: BotId;
      readonly source: "routine" | "handoff";
      readonly createdAt: string;
    }) => Effect.Effect<void, BotStoreError>;
    readonly countAutonomousRunsSince: (input: {
      readonly botId: BotId;
      readonly sinceIso: string;
    }) => Effect.Effect<number, BotStoreError>;
  }
>()("t3/bots/BotStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pubsub = yield* PubSub.sliding<void>(64);
  const MAX_THREAD_LINK_CACHE = 2_048;
  const threadLinkCache = new Map<ThreadId, BotManagedThreadLink | null>();

  const cacheThreadLink = (threadId: ThreadId, link: BotManagedThreadLink | null): void => {
    if (!threadLinkCache.has(threadId) && threadLinkCache.size >= MAX_THREAD_LINK_CACHE) {
      const oldest = threadLinkCache.keys().next().value;
      if (oldest !== undefined) threadLinkCache.delete(oldest);
    }
    threadLinkCache.set(threadId, link);
  };

  const notifyChanged = () => PubSub.publish(pubsub, undefined).pipe(Effect.asVoid);

  const listBots: BotStore["Service"]["listBots"] = Effect.fn("BotStore.listBots")(
    function* (options) {
      const includeArchived = options?.includeArchived === true;
      const rows = yield* (
        includeArchived
          ? sql<{ readonly payload_json: string }>`
            SELECT payload_json FROM bots ORDER BY updated_at DESC, id ASC
          `
          : sql<{ readonly payload_json: string }>`
            SELECT payload_json FROM bots WHERE archived_at IS NULL ORDER BY updated_at DESC, id ASC
          `
      ).pipe(Effect.mapError(storeError("listBots")));
      return yield* Effect.forEach(rows, (row) => decodeBotRecord(row.payload_json)).pipe(
        Effect.mapError(storeError("listBots.decode")),
      );
    },
  );

  const getBot: BotStore["Service"]["getBot"] = Effect.fn("BotStore.getBot")(function* (botId) {
    const rows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM bots WHERE id = ${botId}
    `.pipe(Effect.mapError(storeError("getBot")));
    const row = rows[0];
    if (row === undefined) return null;
    return yield* decodeBotRecord(row.payload_json).pipe(
      Effect.mapError(storeError("getBot.decode")),
    );
  });

  const getBotByHandle: BotStore["Service"]["getBotByHandle"] = Effect.fn(
    "BotStore.getBotByHandle",
  )(function* (handle) {
    const normalized = handle.trim().toLowerCase();
    const rows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM bots WHERE handle = ${normalized} AND archived_at IS NULL LIMIT 1
    `.pipe(Effect.mapError(storeError("getBotByHandle")));
    const row = rows[0];
    if (row === undefined) return null;
    return yield* decodeBotRecord(row.payload_json).pipe(
      Effect.mapError(storeError("getBotByHandle.decode")),
    );
  });

  const upsertBot: BotStore["Service"]["upsertBot"] = Effect.fn("BotStore.upsertBot")(
    function* (bot) {
      const payloadJson = yield* encodeBotRecord(bot).pipe(
        Effect.mapError(storeError("upsertBot.encode")),
      );
      yield* sql`
      INSERT INTO bots (id, handle, payload_json, archived_at, created_at, updated_at)
      VALUES (${bot.id}, ${bot.handle}, ${payloadJson}, ${bot.archivedAt}, ${bot.createdAt}, ${bot.updatedAt})
      ON CONFLICT(id) DO UPDATE SET
        handle = excluded.handle,
        payload_json = excluded.payload_json,
        archived_at = excluded.archived_at,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(storeError("upsertBot")));
      yield* notifyChanged();
    },
  );

  const deleteBot: BotStore["Service"]["deleteBot"] = Effect.fn("BotStore.deleteBot")(
    function* (botId) {
      const existing = yield* getBot(botId);
      if (existing === null) return false;
      yield* sql`DELETE FROM bots WHERE id = ${botId}`.pipe(
        Effect.mapError(storeError("deleteBot")),
      );
      threadLinkCache.clear();
      yield* notifyChanged();
      return true;
    },
  );

  const linkThread: BotStore["Service"]["linkThread"] = Effect.fn("BotStore.linkThread")(
    function* (link) {
      yield* sql`
        INSERT INTO bot_thread_links (thread_id, bot_id, kind, parent_thread_id, created_at)
        VALUES (${link.threadId}, ${link.botId}, ${link.kind}, ${link.parentThreadId}, ${link.createdAt})
        ON CONFLICT(thread_id) DO UPDATE SET
          bot_id = excluded.bot_id,
          kind = excluded.kind,
          parent_thread_id = excluded.parent_thread_id
      `.pipe(Effect.mapError(storeError("linkThread")));
      cacheThreadLink(link.threadId, link);
      yield* notifyChanged();
    },
  );

  const unlinkThread: BotStore["Service"]["unlinkThread"] = Effect.fn("BotStore.unlinkThread")(
    function* (threadId) {
      yield* sql`DELETE FROM bot_thread_links WHERE thread_id = ${threadId}`.pipe(
        Effect.mapError(storeError("unlinkThread")),
      );
      cacheThreadLink(threadId, null);
      yield* notifyChanged();
    },
  );

  const getThreadLink: BotStore["Service"]["getThreadLink"] = Effect.fn("BotStore.getThreadLink")(
    function* (threadId) {
      if (threadLinkCache.has(threadId)) {
        return threadLinkCache.get(threadId) ?? null;
      }
      const rows = yield* sql<{
        readonly thread_id: ThreadId;
        readonly bot_id: BotId;
        readonly kind: BotThreadKind;
        readonly parent_thread_id: ThreadId | null;
        readonly created_at: string;
      }>`
        SELECT thread_id, bot_id, kind, parent_thread_id, created_at
        FROM bot_thread_links
        WHERE thread_id = ${threadId}
      `.pipe(Effect.mapError(storeError("getThreadLink")));
      // A link or unlink that finished during this read is newer than what it read.
      if (threadLinkCache.has(threadId)) return threadLinkCache.get(threadId) ?? null;
      const row = rows[0];
      if (row === undefined) {
        cacheThreadLink(threadId, null);
        return null;
      }
      const link: BotManagedThreadLink = {
        threadId: row.thread_id,
        botId: row.bot_id,
        kind: row.kind,
        parentThreadId: row.parent_thread_id,
        createdAt: row.created_at,
      };
      cacheThreadLink(threadId, link);
      return link;
    },
  );

  const listBotThreads: BotStore["Service"]["listBotThreads"] = Effect.fn(
    "BotStore.listBotThreads",
  )(function* (botId, limit = 100) {
    const safeLimit = clampLimit(limit, 100);
    const rows = yield* sql<{
      readonly thread_id: ThreadId;
      readonly bot_id: BotId;
      readonly kind: BotThreadKind;
      readonly parent_thread_id: ThreadId | null;
      readonly created_at: string;
    }>`
      SELECT thread_id, bot_id, kind, parent_thread_id, created_at
      FROM bot_thread_links
      WHERE bot_id = ${botId}
      ORDER BY created_at DESC
      LIMIT ${safeLimit}
    `.pipe(Effect.mapError(storeError("listBotThreads")));
    return rows.map((row) => ({
      threadId: row.thread_id,
      botId: row.bot_id,
      kind: row.kind,
      parentThreadId: row.parent_thread_id,
      createdAt: row.created_at,
    }));
  });

  const linkSchedule: BotStore["Service"]["linkSchedule"] = Effect.fn("BotStore.linkSchedule")(
    function* (link) {
      yield* sql`
        INSERT INTO bot_schedule_links (scheduled_task_id, bot_id, playbook_slug, updated_at)
        VALUES (${link.scheduledTaskId}, ${link.botId}, ${link.playbookSlug}, ${link.updatedAt})
        ON CONFLICT(scheduled_task_id) DO UPDATE SET
          bot_id = excluded.bot_id,
          playbook_slug = excluded.playbook_slug,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(storeError("linkSchedule")));
      yield* notifyChanged();
    },
  );

  const getScheduleLink: BotStore["Service"]["getScheduleLink"] = Effect.fn(
    "BotStore.getScheduleLink",
  )(function* (scheduledTaskId) {
    const rows = yield* sql<{
      readonly scheduled_task_id: ScheduledTaskId;
      readonly bot_id: BotId;
      readonly playbook_slug: BotSlug | null;
      readonly updated_at: string;
    }>`
      SELECT scheduled_task_id, bot_id, playbook_slug, updated_at
      FROM bot_schedule_links
      WHERE scheduled_task_id = ${scheduledTaskId}
      LIMIT 1
    `.pipe(Effect.mapError(storeError("getScheduleLink")));
    const row = rows[0];
    if (row === undefined) return null;
    return {
      scheduledTaskId: row.scheduled_task_id,
      botId: row.bot_id,
      playbookSlug: row.playbook_slug,
      updatedAt: row.updated_at,
    };
  });

  const unlinkSchedule: BotStore["Service"]["unlinkSchedule"] = Effect.fn(
    "BotStore.unlinkSchedule",
  )(function* (scheduledTaskId) {
    yield* sql`DELETE FROM bot_schedule_links WHERE scheduled_task_id = ${scheduledTaskId}`.pipe(
      Effect.mapError(storeError("unlinkSchedule")),
    );
    yield* notifyChanged();
  });

  const listScheduleLinks: BotStore["Service"]["listScheduleLinks"] = Effect.fn(
    "BotStore.listScheduleLinks",
  )(function* (botId) {
    const rows = yield* (
      botId === undefined
        ? sql<{
            readonly scheduled_task_id: ScheduledTaskId;
            readonly bot_id: BotId;
            readonly playbook_slug: BotSlug | null;
            readonly updated_at: string;
          }>`SELECT scheduled_task_id, bot_id, playbook_slug, updated_at FROM bot_schedule_links`
        : sql<{
            readonly scheduled_task_id: ScheduledTaskId;
            readonly bot_id: BotId;
            readonly playbook_slug: BotSlug | null;
            readonly updated_at: string;
          }>`SELECT scheduled_task_id, bot_id, playbook_slug, updated_at FROM bot_schedule_links WHERE bot_id = ${botId}`
    ).pipe(Effect.mapError(storeError("listScheduleLinks")));
    return rows.map((row) => ({
      scheduledTaskId: row.scheduled_task_id,
      botId: row.bot_id,
      playbookSlug: row.playbook_slug,
      updatedAt: row.updated_at,
    }));
  });

  const listBotLiveStats: BotStore["Service"]["listBotLiveStats"] = Effect.fn(
    "BotStore.listBotLiveStats",
  )(function* () {
    const [inboxRows, latestRunRows, workingHandoffRows, threadRows] = yield* Effect.all([
      sql<{
        readonly bot_id: BotId;
        readonly pending_approvals: number | bigint;
        readonly pending_questions: number | bigint;
        readonly unread_count: number | bigint;
      }>`
        SELECT
          bot_id,
          SUM(CASE WHEN kind = 'permission_approval' THEN 1 ELSE 0 END) AS pending_approvals,
          SUM(CASE WHEN kind = 'user_question' THEN 1 ELSE 0 END) AS pending_questions,
          COUNT(*) AS unread_count
        FROM bot_inbox_items
        WHERE status = 'pending'
        GROUP BY bot_id
      `.pipe(Effect.mapError(storeError("listBotLiveStats.inbox"))),
      sql<{
        readonly bot_id: BotId;
        readonly kind: string;
        readonly status: string;
      }>`
        SELECT i.bot_id, i.kind, i.status
        FROM bot_inbox_items i
        WHERE i.id IN (
          SELECT (
            SELECT i2.id
            FROM bot_inbox_items i2
            WHERE i2.bot_id = b.id
              AND i2.kind IN ('run_completed', 'run_failed')
            ORDER BY i2.created_at DESC, i2.updated_at DESC
            LIMIT 1
          )
          FROM bots b
        )
      `.pipe(Effect.mapError(storeError("listBotLiveStats.latestRun"))),
      sql<{ readonly bot_id: BotId }>`
        SELECT DISTINCT to_bot_id AS bot_id
        FROM bot_handoffs
        WHERE status = 'working'
      `.pipe(Effect.mapError(storeError("listBotLiveStats.handoffs"))),
      sql<{
        readonly bot_id: BotId;
        readonly thread_count: number | bigint;
      }>`
        SELECT bot_id, COUNT(*) AS thread_count
        FROM bot_thread_links
        GROUP BY bot_id
      `.pipe(Effect.mapError(storeError("listBotLiveStats.threads"))),
    ]);

    const result = new Map<BotId, BotLiveStatsRow>();
    const ensure = (botId: BotId) => {
      let existing = result.get(botId);
      if (existing === undefined) {
        existing = {
          pendingApprovalsCount: 0,
          pendingQuestionsCount: 0,
          unreadCount: 0,
          activeThreadsCount: 0,
          hasWorkingHandoff: false,
          latestRunFailedPending: false,
        };
        result.set(botId, existing);
      }
      return existing;
    };

    for (const row of inboxRows) {
      const entry = ensure(row.bot_id);
      result.set(row.bot_id, {
        ...entry,
        pendingApprovalsCount: Number(row.pending_approvals ?? 0),
        pendingQuestionsCount: Number(row.pending_questions ?? 0),
        unreadCount: Number(row.unread_count ?? 0),
      });
    }
    for (const row of latestRunRows) {
      const entry = ensure(row.bot_id);
      result.set(row.bot_id, {
        ...entry,
        latestRunFailedPending: row.kind === "run_failed" && row.status === "pending",
      });
    }
    for (const row of workingHandoffRows) {
      const entry = ensure(row.bot_id);
      result.set(row.bot_id, {
        ...entry,
        hasWorkingHandoff: true,
      });
    }
    for (const row of threadRows) {
      const entry = ensure(row.bot_id);
      result.set(row.bot_id, {
        ...entry,
        activeThreadsCount: Number(row.thread_count ?? 0),
      });
    }
    return result;
  });

  const findInboxByRuntimeRequest: BotStore["Service"]["findInboxByRuntimeRequest"] = Effect.fn(
    "BotStore.findInboxByRuntimeRequest",
  )(function* (input) {
    const rows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM bot_inbox_items
      WHERE bot_id = ${input.botId}
        AND thread_id = ${input.threadId}
        AND runtime_request_id = ${input.runtimeRequestId}
      LIMIT 1
    `.pipe(Effect.mapError(storeError("findInboxByRuntimeRequest")));
    const row = rows[0];
    if (row === undefined) return null;
    return yield* decodeBotInboxItem(row.payload_json).pipe(
      Effect.mapError(storeError("findInboxByRuntimeRequest.decode")),
    );
  });

  const upsertInboxItem: BotStore["Service"]["upsertInboxItem"] = Effect.fn(
    "BotStore.upsertInboxItem",
  )(function* (item) {
    // Enforce idempotency on (bot_id, thread_id, runtime_request_id) before insert.
    let target = item;
    if (item.runtimeRequestId !== null) {
      const existing = yield* findInboxByRuntimeRequest({
        botId: item.botId,
        threadId: item.threadId,
        runtimeRequestId: item.runtimeRequestId,
      });
      if (existing !== null) {
        target = {
          ...item,
          id: existing.id,
          createdAt: existing.createdAt,
        };
      }
    }
    const payloadJson = yield* encodeBotInboxItem(target).pipe(
      Effect.mapError(storeError("upsertInboxItem.encode")),
    );
    yield* sql`
      INSERT INTO bot_inbox_items (
        id, bot_id, kind, status, thread_id, runtime_request_id, run_id,
        handoff_id, payload_json, created_at, updated_at, resolved_at
      )
      VALUES (
        ${target.id}, ${target.botId}, ${target.kind}, ${target.status},
        ${target.threadId}, ${target.runtimeRequestId}, ${target.runId},
        ${target.handoffId}, ${payloadJson}, ${target.createdAt},
        ${target.updatedAt}, ${target.resolvedAt}
      )
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at,
        resolved_at = excluded.resolved_at
    `.pipe(Effect.mapError(storeError("upsertInboxItem")));
    yield* notifyChanged();
    return target;
  });

  const getInboxItem: BotStore["Service"]["getInboxItem"] = Effect.fn("BotStore.getInboxItem")(
    function* (itemId) {
      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM bot_inbox_items WHERE id = ${itemId}
      `.pipe(Effect.mapError(storeError("getInboxItem")));
      const row = rows[0];
      if (row === undefined) return null;
      return yield* decodeBotInboxItem(row.payload_json).pipe(
        Effect.mapError(storeError("getInboxItem.decode")),
      );
    },
  );

  const listInboxItems: BotStore["Service"]["listInboxItems"] = Effect.fn(
    "BotStore.listInboxItems",
  )(function* (input) {
    const limit = clampLimit(input.limit, 100);
    const rows = yield* (
      input.botId !== undefined && input.status !== undefined
        ? sql<{ readonly payload_json: string }>`
            SELECT payload_json FROM bot_inbox_items
            WHERE bot_id = ${input.botId} AND status = ${input.status}
            ORDER BY created_at DESC LIMIT ${limit}
          `
        : input.botId !== undefined
          ? sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM bot_inbox_items
              WHERE bot_id = ${input.botId}
              ORDER BY created_at DESC LIMIT ${limit}
            `
          : input.status !== undefined
            ? sql<{ readonly payload_json: string }>`
                SELECT payload_json FROM bot_inbox_items
                WHERE status = ${input.status}
                ORDER BY created_at DESC LIMIT ${limit}
              `
            : sql<{ readonly payload_json: string }>`
                SELECT payload_json FROM bot_inbox_items
                ORDER BY created_at DESC LIMIT ${limit}
              `
    ).pipe(Effect.mapError(storeError("listInboxItems")));
    return yield* Effect.forEach(rows, (row) => decodeBotInboxItem(row.payload_json)).pipe(
      Effect.mapError(storeError("listInboxItems.decode")),
    );
  });

  const listPendingUserQuestionInboxItems: BotStore["Service"]["listPendingUserQuestionInboxItems"] =
    Effect.fn("BotStore.listPendingUserQuestionInboxItems")(function* (input) {
      const limit = clampLimit(input?.limit, 200);
      const afterCreatedAt = input?.afterCreatedAt ?? null;
      const afterId = input?.afterId ?? null;
      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM bot_inbox_items
        WHERE status = 'pending'
          AND kind = 'user_question'
          AND runtime_request_id IS NOT NULL
          AND (
            ${afterCreatedAt} IS NULL
            OR created_at > ${afterCreatedAt}
            OR (created_at = ${afterCreatedAt} AND id > ${afterId})
          )
        ORDER BY created_at ASC, id ASC
        LIMIT ${limit}
      `.pipe(Effect.mapError(storeError("listPendingUserQuestionInboxItems")));
      return yield* Effect.forEach(rows, (row) => decodeBotInboxItem(row.payload_json)).pipe(
        Effect.mapError(storeError("listPendingUserQuestionInboxItems.decode")),
      );
    });

  const upsertHandoff: BotStore["Service"]["upsertHandoff"] = Effect.fn("BotStore.upsertHandoff")(
    function* (handoff) {
      const payloadJson = yield* encodeBotHandoff(handoff).pipe(
        Effect.mapError(storeError("upsertHandoff.encode")),
      );
      yield* sql`
        INSERT INTO bot_handoffs (
          id, from_bot_id, to_bot_id, source_thread_id, target_thread_id,
          root_handoff_id, status, depth, payload_json, created_at, updated_at, completed_at
        )
        VALUES (
          ${handoff.id}, ${handoff.fromBotId}, ${handoff.toBotId}, ${handoff.sourceThreadId},
          ${handoff.targetThreadId}, ${handoff.rootHandoffId}, ${handoff.status}, ${handoff.depth},
          ${payloadJson}, ${handoff.createdAt}, ${handoff.updatedAt}, ${handoff.completedAt}
        )
        ON CONFLICT(id) DO UPDATE SET
          target_thread_id = excluded.target_thread_id,
          status = excluded.status,
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at,
          completed_at = excluded.completed_at
      `.pipe(Effect.mapError(storeError("upsertHandoff")));
      yield* notifyChanged();
    },
  );

  // Plain UPDATE avoids re-inserting (and failing FK checks) when a concurrent bot delete cascaded the row.
  const updateHandoff: BotStore["Service"]["updateHandoff"] = Effect.fn("BotStore.updateHandoff")(
    function* (handoff) {
      const payloadJson = yield* encodeBotHandoff(handoff).pipe(
        Effect.mapError(storeError("updateHandoff.encode")),
      );
      const updated = yield* sql<{ readonly id: string }>`
        UPDATE bot_handoffs
        SET target_thread_id = ${handoff.targetThreadId},
            status = ${handoff.status},
            payload_json = ${payloadJson},
            updated_at = ${handoff.updatedAt},
            completed_at = ${handoff.completedAt}
        WHERE id = ${handoff.id}
        RETURNING id
      `.pipe(Effect.mapError(storeError("updateHandoff")));
      if (updated.length > 0) {
        yield* notifyChanged();
      }
    },
  );

  const getHandoff: BotStore["Service"]["getHandoff"] = Effect.fn("BotStore.getHandoff")(
    function* (handoffId) {
      const rows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM bot_handoffs WHERE id = ${handoffId}
    `.pipe(Effect.mapError(storeError("getHandoff")));
      const row = rows[0];
      if (row === undefined) return null;
      return yield* decodeBotHandoff(row.payload_json).pipe(
        Effect.mapError(storeError("getHandoff.decode")),
      );
    },
  );

  const listHandoffs: BotStore["Service"]["listHandoffs"] = Effect.fn("BotStore.listHandoffs")(
    function* (input) {
      const limit = clampLimit(input?.limit, 100);
      const botId = input?.botId;
      const activeOnly = input?.activeOnly === true;
      const rows = yield* (
        botId !== undefined && activeOnly
          ? sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM bot_handoffs
              WHERE (from_bot_id = ${botId} OR to_bot_id = ${botId})
                AND status IN ('pending', 'working')
              ORDER BY created_at DESC LIMIT ${limit}
            `
          : botId !== undefined
            ? sql<{ readonly payload_json: string }>`
                SELECT payload_json FROM bot_handoffs
                WHERE from_bot_id = ${botId} OR to_bot_id = ${botId}
                ORDER BY created_at DESC LIMIT ${limit}
              `
            : activeOnly
              ? sql<{ readonly payload_json: string }>`
                  SELECT payload_json FROM bot_handoffs
                  WHERE status IN ('pending', 'working')
                  ORDER BY created_at DESC LIMIT ${limit}
                `
              : sql<{ readonly payload_json: string }>`
                  SELECT payload_json FROM bot_handoffs
                  ORDER BY created_at DESC LIMIT ${limit}
                `
      ).pipe(Effect.mapError(storeError("listHandoffs")));
      return yield* Effect.forEach(rows, (row) => decodeBotHandoff(row.payload_json)).pipe(
        Effect.mapError(storeError("listHandoffs.decode")),
      );
    },
  );

  const listAllActiveHandoffs: BotStore["Service"]["listAllActiveHandoffs"] = Effect.fn(
    "BotStore.listAllActiveHandoffs",
  )(function* () {
    const rows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM bot_handoffs
      WHERE status IN ('pending', 'working')
      ORDER BY created_at DESC
    `.pipe(Effect.mapError(storeError("listAllActiveHandoffs")));
    return yield* Effect.forEach(rows, (row) => decodeBotHandoff(row.payload_json)).pipe(
      Effect.mapError(storeError("listAllActiveHandoffs.decode")),
    );
  });

  const findActiveHandoffByTargetThread: BotStore["Service"]["findActiveHandoffByTargetThread"] =
    Effect.fn("BotStore.findActiveHandoffByTargetThread")(function* (targetThreadId) {
      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM bot_handoffs
        WHERE target_thread_id = ${targetThreadId}
          AND status IN ('pending', 'working')
        ORDER BY created_at DESC
        LIMIT 1
      `.pipe(Effect.mapError(storeError("findActiveHandoffByTargetThread")));
      const row = rows[0];
      if (row === undefined) return null;
      return yield* decodeBotHandoff(row.payload_json).pipe(
        Effect.mapError(storeError("findActiveHandoffByTargetThread.decode")),
      );
    });

  const countOpenHandoffsForRoot: BotStore["Service"]["countOpenHandoffsForRoot"] = Effect.fn(
    "BotStore.countOpenHandoffsForRoot",
  )(function* (rootHandoffId) {
    const rows = yield* sql<{ readonly count: number | bigint }>`
      SELECT COUNT(*) AS count FROM bot_handoffs
      WHERE (id = ${rootHandoffId} OR root_handoff_id = ${rootHandoffId})
        AND status IN ('pending', 'working')
    `.pipe(Effect.mapError(storeError("countOpenHandoffsForRoot")));
    return Number(rows[0]?.count ?? 0);
  });

  const recordFactoryCreation: BotStore["Service"]["recordFactoryCreation"] = Effect.fn(
    "BotStore.recordFactoryCreation",
  )(function* (input) {
    yield* sql`
      INSERT OR REPLACE INTO bot_factory_creations (bot_id, thread_id, created_at)
      VALUES (${input.botId}, ${input.threadId}, ${input.createdAt})
    `.pipe(Effect.mapError(storeError("recordFactoryCreation")));
  });

  const findRouterCursor: BotStore["Service"]["findRouterCursor"] = Effect.fn(
    "BotStore.findRouterCursor",
  )(function* (key) {
    const rows = yield* sql<{ readonly last_sequence: number }>`
      SELECT last_sequence FROM bot_router_cursor WHERE key = ${key}
    `.pipe(Effect.mapError(storeError("findRouterCursor")));
    return rows[0]?.last_sequence ?? null;
  });

  const getRouterCursor: BotStore["Service"]["getRouterCursor"] = Effect.fn(
    "BotStore.getRouterCursor",
  )(function* (key) {
    return (yield* findRouterCursor(key)) ?? 0;
  });

  const latestOrchestrationEventSequence: BotStore["Service"]["latestOrchestrationEventSequence"] =
    Effect.fn("BotStore.latestOrchestrationEventSequence")(function* () {
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_events'
      `.pipe(Effect.mapError(storeError("latestOrchestrationEventSequence.tables")));
      if (tables.length === 0) return 0;
      const rows = yield* sql<{ readonly sequence: number | null }>`
        SELECT MAX(sequence) AS sequence
        FROM orchestration_events
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      `.pipe(Effect.mapError(storeError("latestOrchestrationEventSequence")));
      return rows[0]?.sequence ?? 0;
    });

  const setRouterCursor: BotStore["Service"]["setRouterCursor"] = Effect.fn(
    "BotStore.setRouterCursor",
  )(function* (key, lastSequence) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO bot_router_cursor (key, last_sequence, updated_at)
      VALUES (${key}, ${lastSequence}, ${nowIso})
      ON CONFLICT(key) DO UPDATE SET
        last_sequence = MAX(bot_router_cursor.last_sequence, excluded.last_sequence),
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(storeError("setRouterCursor")));
  });

  const getSettingJson: BotStore["Service"]["getSettingJson"] = Effect.fn(
    "BotStore.getSettingJson",
  )(function* (key) {
    const rows = yield* sql<{ readonly value_json: string }>`
      SELECT value_json FROM bot_settings WHERE key = ${key}
    `.pipe(Effect.mapError(storeError("getSettingJson")));
    return rows[0]?.value_json ?? null;
  });

  const setSettingJson: BotStore["Service"]["setSettingJson"] = Effect.fn(
    "BotStore.setSettingJson",
  )(function* (key, valueJson) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO bot_settings (key, value_json, updated_at)
      VALUES (${key}, ${valueJson}, ${nowIso})
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(storeError("setSettingJson")));
    yield* notifyChanged();
  });

  const getGlobalSettings: BotStore["Service"]["getGlobalSettings"] = Effect.fn(
    "BotStore.getGlobalSettings",
  )(function* () {
    const raw = yield* getSettingJson("global");
    if (raw === null) return DEFAULT_SETTINGS;
    return yield* decodeBotSettings(raw).pipe(Effect.orElseSucceed(() => DEFAULT_SETTINGS));
  });

  const setGlobalSettings: BotStore["Service"]["setGlobalSettings"] = Effect.fn(
    "BotStore.setGlobalSettings",
  )(function* (settings) {
    const encoded = yield* encodeBotSettings(settings).pipe(
      Effect.mapError(storeError("setGlobalSettings.encode")),
    );
    yield* setSettingJson("global", encoded);
    return settings;
  });

  const recordAutonomousRun: BotStore["Service"]["recordAutonomousRun"] = Effect.fn(
    "BotStore.recordAutonomousRun",
  )(function* (input) {
    yield* sql`
      INSERT INTO bot_autonomous_runs (id, bot_id, source, created_at)
      VALUES (${input.id}, ${input.botId}, ${input.source}, ${input.createdAt})
    `.pipe(Effect.mapError(storeError("recordAutonomousRun")));
  });

  const countAutonomousRunsSince: BotStore["Service"]["countAutonomousRunsSince"] = Effect.fn(
    "BotStore.countAutonomousRunsSince",
  )(function* (input) {
    const rows = yield* sql<{ readonly count: number | bigint }>`
      SELECT COUNT(*) AS count FROM bot_autonomous_runs
      WHERE bot_id = ${input.botId} AND created_at >= ${input.sinceIso}
    `.pipe(Effect.mapError(storeError("countAutonomousRunsSince")));
    return Number(rows[0]?.count ?? 0);
  });

  return BotStore.of({
    changes: Stream.fromPubSub(pubsub),
    notifyChanged,
    listBots,
    getBot,
    getBotByHandle,
    upsertBot,
    deleteBot,
    linkThread,
    unlinkThread,
    getThreadLink,
    listBotThreads,
    linkSchedule,
    getScheduleLink,
    unlinkSchedule,
    listScheduleLinks,
    listBotLiveStats,
    upsertInboxItem,
    getInboxItem,
    listInboxItems,
    listPendingUserQuestionInboxItems,
    findInboxByRuntimeRequest,
    upsertHandoff,
    updateHandoff,
    getHandoff,
    listHandoffs,
    listAllActiveHandoffs,
    findActiveHandoffByTargetThread,
    countOpenHandoffsForRoot,
    recordFactoryCreation,
    findRouterCursor,
    getRouterCursor,
    setRouterCursor,
    latestOrchestrationEventSequence,
    getSettingJson,
    setSettingJson,
    getGlobalSettings,
    setGlobalSettings,
    recordAutonomousRun,
    countAutonomousRunsSince,
  });
});

export const layer = Layer.effect(BotStore, make);
