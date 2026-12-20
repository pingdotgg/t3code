import {
  botThreadId,
  CommandId,
  DEFAULT_MODEL,
  IsoDateTime,
  MessageId,
  ProviderInstanceId,
  ScheduledTaskId,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  type BotActiveRunNotice,
  type BotPendingRun,
  type BotScheduledTaskSyncEntry,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { digest, sensitive } from "./botDocuments.ts";

const LedgerEntry = Schema.Struct({
  desiredEnabled: Schema.Boolean,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});

const LedgerFile = Schema.Record(ScheduledTaskId, LedgerEntry);
export type BotScheduleLedger = Record<string, typeof LedgerEntry.Type>;

const decodeLedger = Schema.decodeUnknownEffect(Schema.fromJsonString(LedgerFile));
const encodeLedger = Schema.encodeEffect(Schema.fromJsonString(LedgerFile));

const loadScheduleLedger = Effect.fn("BotScheduledSync.loadLedger")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "bot-schedules-ledger.json");
  if (!(yield* fs.exists(filePath))) return {} as BotScheduleLedger;
  const raw = yield* fs.readFileString(filePath);
  return (yield* decodeLedger(raw).pipe(Effect.orElseSucceed(() => ({})))) as BotScheduleLedger;
});

const saveScheduleLedger = Effect.fn("BotScheduledSync.saveLedger")(function* (
  stateDir: string,
  ledger: BotScheduleLedger,
) {
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "bot-schedules-ledger.json");
  const contents = yield* encodeLedger(ledger as typeof LedgerFile.Type);
  yield* writeFileStringAtomically({ filePath, contents });
});

function toUpsertSchedule(schedule: ScheduledTask["schedule"]): ScheduledTaskUpsertSchedule | null {
  switch (schedule.type) {
    case "interval":
      return { type: "interval", everyMs: Math.max(schedule.everyMs, 60_000) };
    case "fixed_time":
      return schedule;
    case "once":
      return schedule;
    case "webhook":
      // Webhook URLs and tokens are bound to each host's tunnel endpoint.
      return null;
  }
}

export const exportBotScheduledTasks = Effect.fn("BotScheduledSync.export")(function* (input: {
  readonly id: EnvironmentId;
  readonly stateDir: string;
  readonly isPrimary: boolean;
  readonly preserveDesiredEnabled?: boolean;
}) {
  const scheduled = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  if (scheduled._tag === "None") return [] as BotScheduledTaskSyncEntry[];
  const threadId = botThreadId(input.id);
  const { tasks } = yield* scheduled.value.list();
  const botTasks = tasks.filter(
    (task) => task.threadId === threadId && task.schedule.type !== "webhook",
  );
  const ledger = { ...(yield* loadScheduleLedger(input.stateDir)) };
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const entries: BotScheduledTaskSyncEntry[] = [];
  const seenIds = new Set<string>();
  let ledgerChanged = false;

  for (const task of botTasks) {
    if (sensitive(task.prompt)) continue;
    seenIds.add(task.id);
    const existing = ledger[task.id];
    const desiredEnabled =
      input.isPrimary && !input.preserveDesiredEnabled
        ? task.enabled
        : (existing?.desiredEnabled ?? task.enabled);
    if (
      !existing ||
      existing.desiredEnabled !== desiredEnabled ||
      existing.deletedAt !== null ||
      existing.updatedAt !== task.updatedAt
    ) {
      ledger[task.id] = {
        desiredEnabled,
        updatedAt: task.updatedAt,
        deletedAt: null,
      };
      ledgerChanged = true;
    }
    entries.push({
      id: task.id,
      title: task.title,
      prompt: task.prompt,
      desiredEnabled,
      schedule: task.schedule,
      threadMode: scheduledTaskThreadMode(task),
      sendMode: scheduledTaskEffectiveSendMode(task),
      workspaceStrategy: task.workspaceStrategy,
      modelSelection: task.modelSelection,
      runtimeMode: task.runtimeMode,
      interactionMode: task.interactionMode,
      createdBy: task.createdBy,
      creationSource: task.creationSource,
      ...(task.gateScript === undefined ? {} : { gateScript: task.gateScript }),
      updatedAt: task.updatedAt,
      lastRunAt: task.lastRunAt,
      nextRunAt: task.nextRunAt,
      runCount: task.runCount,
      deletedAt: null,
    });
  }

  for (const [taskId, meta] of Object.entries(ledger)) {
    if (seenIds.has(taskId)) continue;
    const deletedAt = meta.deletedAt ?? (input.isPrimary ? nowIso : null);
    if (deletedAt === null) continue;
    if (meta.deletedAt === null) {
      ledger[taskId] = { ...meta, deletedAt, updatedAt: nowIso };
      ledgerChanged = true;
    }
    entries.push({
      id: ScheduledTaskId.make(taskId),
      title: "Deleted",
      prompt: "",
      desiredEnabled: false,
      schedule: { type: "interval", everyMs: 60_000 },
      threadMode: "continue",
      sendMode: "queue",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "server",
      updatedAt: ledger[taskId]!.updatedAt,
      lastRunAt: null,
      nextRunAt: null,
      runCount: 0,
      deletedAt,
    });
  }

  if (ledgerChanged) {
    yield* saveScheduleLedger(input.stateDir, ledger);
  }
  return entries;
});

function entryStamp(entry: BotScheduledTaskSyncEntry): number {
  const deletedMs = entry.deletedAt ? Date.parse(entry.deletedAt) : -1;
  const updatedMs = Date.parse(entry.updatedAt);
  return Math.max(
    Number.isFinite(deletedMs) ? deletedMs : -1,
    Number.isFinite(updatedMs) ? updatedMs : -1,
  );
}

export function reconcileBotScheduledTasks(
  local: ReadonlyArray<BotScheduledTaskSyncEntry>,
  remote: ReadonlyArray<BotScheduledTaskSyncEntry>,
  mode: "three-way" | "prefer-local" | "prefer-remote",
): {
  readonly pull: ReadonlyArray<BotScheduledTaskSyncEntry>;
  readonly push: ReadonlyArray<BotScheduledTaskSyncEntry>;
} {
  const localMap = new Map(local.map((entry) => [entry.id, entry]));
  const remoteMap = new Map(remote.map((entry) => [entry.id, entry]));
  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
  const pull: BotScheduledTaskSyncEntry[] = [];
  const push: BotScheduledTaskSyncEntry[] = [];

  for (const id of allIds) {
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    if (l && r && sameEntry(l, r)) continue;
    if (mode === "prefer-local") {
      if (l) push.push(l);
      else if (r && r.deletedAt === null) {
        push.push({ ...r, desiredEnabled: false, deletedAt: r.updatedAt });
      }
      continue;
    }
    if (mode === "prefer-remote") {
      if (r) pull.push(r);
      else if (l && l.deletedAt === null) {
        pull.push({ ...l, desiredEnabled: false, deletedAt: l.updatedAt });
      }
      continue;
    }
    if (l && !r) {
      push.push(l);
    } else if (!l && r) {
      pull.push(r);
    } else if (l && r) {
      if (entryStamp(r) >= entryStamp(l)) pull.push(r);
      else push.push(l);
    }
  }
  return { pull, push };
}

function sameEntry(a: BotScheduledTaskSyncEntry, b: BotScheduledTaskSyncEntry): boolean {
  return (
    a.deletedAt === b.deletedAt &&
    a.desiredEnabled === b.desiredEnabled &&
    a.title === b.title &&
    a.prompt === b.prompt &&
    a.threadMode === b.threadMode &&
    a.sendMode === b.sendMode &&
    a.runtimeMode === b.runtimeMode &&
    a.interactionMode === b.interactionMode &&
    a.gateScript === b.gateScript &&
    JSON.stringify(a.schedule) === JSON.stringify(b.schedule) &&
    JSON.stringify(a.modelSelection) === JSON.stringify(b.modelSelection) &&
    JSON.stringify(a.workspaceStrategy) === JSON.stringify(b.workspaceStrategy)
  );
}

export const applyBotScheduledTasks = Effect.fn("BotScheduledSync.apply")(function* (input: {
  readonly id: EnvironmentId;
  readonly stateDir: string;
  readonly entries: ReadonlyArray<BotScheduledTaskSyncEntry>;
  readonly activateEnabled: boolean;
  readonly ensureThread: Effect.Effect<void, Error>;
}) {
  if (input.entries.length === 0) return;
  const scheduled = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  const folders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  if (scheduled._tag === "None" || folders._tag === "None") return;

  const threadId = botThreadId(input.id);
  const { projectId } = yield* folders.value.ensureScratchProject;
  const ledger = { ...(yield* loadScheduleLedger(input.stateDir)) };
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  let ensuredThread = false;

  for (const entry of input.entries) {
    if (entry.deletedAt !== null) {
      ledger[entry.id] = {
        desiredEnabled: false,
        updatedAt: entry.updatedAt,
        deletedAt: entry.deletedAt,
      };
      yield* scheduled.value.delete({ id: entry.id }).pipe(Effect.ignore);
      continue;
    }
    if (sensitive(entry.prompt)) continue;
    const upsertSchedule = toUpsertSchedule(entry.schedule);
    if (upsertSchedule === null) continue;
    if (!ensuredThread) {
      yield* input.ensureThread;
      ensuredThread = true;
    }

    // A one-time schedule in the past cannot be saved as enabled; keep it disabled if already past.
    const isPastOnce =
      upsertSchedule.type === "once" &&
      (!Number.isFinite(Date.parse(upsertSchedule.runAt)) ||
        Date.parse(upsertSchedule.runAt) <= nowMs);
    const effectiveEnabled = input.activateEnabled && entry.desiredEnabled && !isPastOnce;

    yield* scheduled.value
      .upsert({
        id: entry.id,
        title: entry.title,
        prompt: entry.prompt,
        enabled: effectiveEnabled,
        schedule: upsertSchedule,
        projectId,
        threadId,
        threadMode: entry.threadMode,
        sendMode: entry.sendMode,
        workspaceStrategy: entry.workspaceStrategy,
        modelSelection: entry.modelSelection,
        runtimeMode: entry.runtimeMode,
        interactionMode: entry.interactionMode,
        createdBy: entry.createdBy,
        creationSource: entry.creationSource,
        ...(entry.gateScript === undefined ? {} : { gateScript: entry.gateScript }),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Bot sync could not mirror scheduled task", {
            taskId: entry.id,
            reason: error._tag,
          }),
        ),
      );
    ledger[entry.id] = {
      desiredEnabled: entry.desiredEnabled && !isPastOnce,
      updatedAt: entry.updatedAt,
      deletedAt: null,
    };
  }

  yield* saveScheduleLedger(input.stateDir, ledger);
});

/** Pauses every bot scheduled task on standby or fencing, and resumes desired tasks on promotion. */
export const setBotScheduledTasksPaused = Effect.fn("BotScheduledSync.setPaused")(
  function* (input: {
    readonly id: EnvironmentId;
    readonly stateDir: string;
    readonly paused: boolean;
  }) {
    const scheduled = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
    if (scheduled._tag === "None") return;
    const threadId = botThreadId(input.id);
    const { tasks } = yield* scheduled.value.list();
    const botTasks = tasks.filter(
      (task) => task.threadId === threadId && task.schedule.type !== "webhook",
    );
    const ledger = { ...(yield* loadScheduleLedger(input.stateDir)) };
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    let changed = false;

    for (const task of botTasks) {
      const existing = ledger[task.id];
      if (input.paused) {
        if (task.enabled) {
          ledger[task.id] = {
            desiredEnabled: true,
            updatedAt: task.updatedAt,
            deletedAt: null,
          };
          changed = true;
          yield* scheduled.value.setEnabled({ id: task.id, enabled: false }).pipe(Effect.ignore);
        } else if (!existing) {
          ledger[task.id] = {
            desiredEnabled: false,
            updatedAt: task.updatedAt,
            deletedAt: null,
          };
          changed = true;
        }
      } else {
        const wantEnabled = existing?.desiredEnabled ?? false;
        const isPastOnce =
          task.schedule.type === "once" && Date.parse(task.schedule.runAt) <= nowMs;
        if (wantEnabled && !task.enabled && !isPastOnce) {
          yield* scheduled.value.setEnabled({ id: task.id, enabled: true }).pipe(Effect.ignore);
        }
      }
    }

    if (changed) {
      yield* saveScheduleLedger(input.stateDir, ledger);
    }
  },
);

/** Counts non-webhook scheduled tasks currently bound to this machine's bot thread. */
export const countBotScheduledTasks = Effect.fn("BotScheduledSync.count")(function* (
  id: EnvironmentId,
) {
  const scheduled = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  if (scheduled._tag === "None") return 0;
  const threadId = botThreadId(id);
  const { tasks } = yield* scheduled.value
    .list()
    .pipe(
      Effect.orElseSucceed(() => ({ tasks: [] as ReadonlyArray<ScheduledTask>, timeZone: "UTC" })),
    );
  return tasks.filter((task) => task.threadId === threadId && task.schedule.type !== "webhook")
    .length;
});

/**
 * Re-queues unstarted pending runs mirrored from the failed primary onto the newly promoted bot
 * using deterministic command/message IDs so a run is never dropped or double-dispatched.
 */
export const dispatchFailoverPendingRuns = Effect.fn(
  "BotScheduledSync.dispatchFailoverPendingRuns",
)(function* (input: {
  readonly id: EnvironmentId;
  readonly pendingRuns: ReadonlyArray<BotPendingRun>;
  readonly alreadyDispatchedKeys: ReadonlySet<string>;
  readonly completedMessageTexts: ReadonlySet<string>;
  readonly ensureThread: Effect.Effect<void, Error>;
}) {
  const dispatched: string[] = [];
  if (input.pendingRuns.length === 0) return dispatched;
  const threads = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  const folders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  if (threads._tag === "None" || folders._tag === "None") return dispatched;

  const threadId = botThreadId(input.id);
  const { projectId } = yield* folders.value.ensureScratchProject;
  let ensured = false;

  for (const run of input.pendingRuns) {
    if (input.alreadyDispatchedKeys.has(run.key)) continue;
    if (sensitive(run.text) || input.completedMessageTexts.has(run.text)) {
      dispatched.push(run.key);
      continue;
    }
    if (!ensured) {
      yield* input.ensureThread;
      ensured = true;
    }
    const sent = yield* threads.value
      .sendToThread({
        projectId,
        commandId: CommandId.make(`bot-failover:queued:${run.key}`),
        threadId,
        messageId: MessageId.make(`bot-failover:msg:${run.key}`),
        ...(run.scheduledTaskId ? { scheduledTaskId: run.scheduledTaskId } : {}),
        text: run.text,
        attachments: [],
        modelSelection: run.modelSelection,
        mode: "queue",
        createdBy: run.createdBy,
        creationSource: run.creationSource,
      })
      .pipe(Effect.result);
    if (sent._tag === "Success") {
      dispatched.push(run.key);
    } else {
      yield* Effect.logWarning("Bot failover could not dispatch mirrored queued run", {
        runKey: run.key.slice(0, 12),
        reason: sent.failure._tag,
      });
    }
  }
  return dispatched;
});

function pendingRunKey(
  messageId: string,
  createdAt: string,
  text: string,
  scheduledTaskId: ScheduledTaskId | null,
): string {
  return digest(JSON.stringify(["queued-run", messageId, createdAt, text, scheduledTaskId]));
}

function activeRunKey(runId: string, startedAt: string, preview: string): string {
  return digest(JSON.stringify(["active-run", runId, startedAt, preview]));
}

/** Reads unstarted queued runs and any currently active turn notice on the local bot thread. */
export const readBotPendingRuns = Effect.fn("BotScheduledSync.readPendingRuns")(function* (
  id: EnvironmentId,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = botThreadId(id);
  const shell = yield* store.getThreadShell(threadId);
  if (!shell || shell.deletedAt !== null) {
    return {
      pendingRuns: [] as BotPendingRun[],
      activeRunNotice: null as BotActiveRunNotice | null,
    };
  }
  const { runs, messages, turnItems } = yield* store.getThreadRecords(
    threadId,
    ["runs", "messages", "turnItems"],
    { turnItemTypes: ["user_message"] },
  );
  const messageById = new Map(messages.map((message) => [message.id, message]));
  const scheduledTaskByMessageId = new Map<string, ScheduledTaskId>();
  for (const item of turnItems) {
    if (item.type === "user_message" && item.scheduledTaskId) {
      scheduledTaskByMessageId.set(item.messageId, item.scheduledTaskId);
    }
  }
  const pendingRuns: BotPendingRun[] = [];
  let activeRunNotice: BotActiveRunNotice | null = null;

  for (const run of runs) {
    const userMessage = messageById.get(run.userMessageId);
    if (!userMessage || !userMessage.text || sensitive(userMessage.text)) continue;

    if (run.status === "queued" && run.queueHeld !== true) {
      const createdAt = DateTime.formatIso(run.requestedAt);
      const scheduledTaskId = scheduledTaskByMessageId.get(run.userMessageId);
      pendingRuns.push({
        key: pendingRunKey(run.userMessageId, createdAt, userMessage.text, scheduledTaskId ?? null),
        messageId: run.userMessageId,
        text: userMessage.text,
        createdAt,
        ...(scheduledTaskId ? { scheduledTaskId } : {}),
        createdBy: userMessage.createdBy,
        creationSource: userMessage.creationSource,
        modelSelection: run.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
      });
    } else if (
      (run.status === "preparing" || run.status === "starting" || run.status === "running") &&
      run.id === shell.activeRunId
    ) {
      const startedAt = DateTime.formatIso(run.startedAt ?? run.requestedAt);
      const preview = userMessage.text.replace(/\s+/g, " ").trim().slice(0, 240);
      activeRunNotice = {
        key: activeRunKey(run.id, startedAt, preview),
        startedAt,
        text: preview,
      };
    }
  }

  return { pendingRuns, activeRunNotice };
});
