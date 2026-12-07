import {
  CommandId,
  LanGroupAutoAcceptEntry,
  LanGroupError,
  LanGroupId,
  LanGroupJob,
  LanGroupJobId,
  LanGroupJobStage,
  LanGroupChecksState,
  MessageId,
  ProjectId,
  ThreadId,
  type LanGroupAiRequest,
  type LanGroupAiRequestStatus,
  type LanGroupAiStatus,
  type LanGroupEmptyResult,
  type LanGroupPersonalAiDecideInput,
  type LanGroupPersonalAiSettings,
  type LanGroupPersonalAiState,
  type OrchestrationV2DomainEvent,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked, ServerActivation } from "../../serverActivation.ts";
import type { LanGroupJobEvent } from "../ports/LanGroupAi.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { LanGroupUplink } from "../ports/LanGroupUplink.ts";
import { ensureLanGroupAiSchema } from "./aiSchema.ts";
import { LanGroupAiBackground } from "./background.ts";
import {
  clip,
  jobPrompt,
  type JobProgressReport,
  jobRunOf,
  progressFromThread,
  reportOf,
  returnPrompt,
  sameReport,
} from "./logic.ts";
import { LanGroupAiThreadDefaults } from "./threadDefaults.ts";

interface JobRow {
  readonly job_id: string;
  readonly group_id: string;
  readonly task_id: string;
  readonly round: number;
  readonly job: string;
  readonly status: LanGroupAiRequestStatus;
  readonly rules_checked: number;
  /** auto: my rules took it. accept / decline: my own answer. */
  readonly decision: "auto" | "accept" | "decline" | null;
  readonly decided_at: string | null;
  readonly thread_id: string | null;
  readonly last_report: string | null;
  readonly report_seq: number;
  readonly report_pending: number;
  readonly received_at: string;
}

const StoredReport = Schema.Struct({
  stage: LanGroupJobStage,
  prUrl: Schema.NullOr(Schema.String),
  prTitle: Schema.NullOr(Schema.String),
  checks: LanGroupChecksState,
  branch: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
});
const StoredReportJson = Schema.fromJsonString(StoredReport);
const readReport = Schema.decodeOption(StoredReportJson);
const writeReport = Schema.encodeEffect(StoredReportJson);
const parseReport = (value: string | null): JobProgressReport | null =>
  value === null ? null : Option.getOrNull(readReport(value));
const JobJson = Schema.fromJsonString(LanGroupJob);
const writeJob = Schema.encodeEffect(JobJson);
const readJob = Schema.decodeEffect(JobJson);
const decodeJob = (row: JobRow) => readJob(row.job).pipe(Effect.orDie);
const EntriesJson = Schema.fromJsonString(Schema.Array(LanGroupAutoAcceptEntry));
const readEntries = Schema.decodeEffect(EntriesJson);
const writeEntries = Schema.encodeEffect(EntriesJson);

/** Threads of these jobs are watched; their reports follow the thread. */
const WATCHED: ReadonlySet<LanGroupAiRequestStatus> = new Set([
  "running",
  "awaiting-review",
  "failed",
]);
const REQUESTS_SHOWN = 100;
const CATCH_UP_EVERY = Duration.minutes(1);

const DEFAULT_SETTINGS: LanGroupPersonalAiSettings = {
  enabled: true,
  projectId: null,
  autoAcceptFrom: [],
};

/** The message that starts a job's round, launched or sent; its runs are the job's. */
const jobMessageId = (jobId: string) => MessageId.make(`message:lan-group-job:${jobId}`);

const statusOf = (stage: LanGroupJobStage): LanGroupAiRequestStatus =>
  stage === "awaiting-review" ? "awaiting-review" : stage === "failed" ? "failed" : "running";

const isLanGroupError = Schema.is(LanGroupError);
const unavailable = (cause: unknown) =>
  isLanGroupError(cause)
    ? cause
    : new LanGroupError({ message: "Personal AI data could not be read.", code: "unavailable" });

/**
 * The machine running an AI (the host for the group AI, a member's machine for their own): takes
 * job offers, asks its person when the rules say so, starts or continues a thread, and reports the
 * thread's progress to the group until the round is reviewed.
 */
export const makeExecutor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureLanGroupAiSchema.pipe(Effect.orDie);
  const bus = yield* LanGroupBus;
  const uplink = yield* LanGroupUplink;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadDefaults = yield* LanGroupAiThreadDefaults;
  const background = yield* LanGroupAiBackground;
  // One job step at a time on this machine: offers, decisions and thread events all meet here.
  const lock = yield* Semaphore.make(1);
  const version = yield* SubscriptionRef.make(0);
  // The newest job of each thread, for the thread's domain events.
  const watched = new Map<string, LanGroupJobId>();
  const presence = new Map<string, LanGroupAiStatus>();

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const changed = SubscriptionRef.update(version, (value) => value + 1);
  const getRow = (jobId: string) =>
    sql<JobRow>`SELECT * FROM lan_group_ai_jobs WHERE job_id = ${jobId}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
    );

  const readSettings = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly enabled: number;
      readonly project_id: string | null;
      readonly auto_accept_from: string;
    }>`SELECT enabled, project_id, auto_accept_from FROM lan_group_ai_settings WHERE id = 1`;
    const row = rows[0];
    if (row === undefined) return DEFAULT_SETTINGS;
    return {
      enabled: row.enabled === 1,
      projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
      autoAcceptFrom: yield* readEntries(row.auto_accept_from).pipe(Effect.orDie),
    } satisfies LanGroupPersonalAiSettings;
  });

  /**
   * Records the job's next report under a new sequence, before anything is sent, so one the host
   * did not get is sent again later with the same sequence and the host applies it only once.
   */
  const queueReport = Effect.fn("LanGroupJobs.queueReport")(function* (
    jobId: string,
    next: JobProgressReport,
  ) {
    const row = yield* getRow(jobId);
    if (row === null || sameReport(parseReport(row.last_report), next)) return;
    yield* sql`
      UPDATE lan_group_ai_jobs
      SET last_report = ${yield* writeReport(next).pipe(Effect.orDie)},
        report_seq = report_seq + 1, report_pending = 1, updated_at = ${yield* now}
      WHERE job_id = ${jobId}
    `;
  });

  const deliver = Effect.fn("LanGroupJobs.deliver")(function* (jobId: string) {
    const row = yield* getRow(jobId);
    const last = row === null ? null : parseReport(row.last_report);
    if (row === null || row.report_pending === 0 || last === null) return;
    const sent = yield* uplink
      .send(LanGroupId.make(row.group_id), {
        type: "job.report",
        report: { jobId: LanGroupJobId.make(row.job_id), ...last, seq: row.report_seq },
      })
      .pipe(Effect.result);
    if (sent._tag === "Failure") {
      yield* Effect.logWarning("LAN group job report not delivered", {
        jobId,
        cause: sent.failure,
      });
      return;
    }
    yield* sql`
      UPDATE lan_group_ai_jobs SET report_pending = 0
      WHERE job_id = ${jobId} AND report_seq = ${row.report_seq}
    `;
  });

  const report = (jobId: string, next: JobProgressReport) =>
    queueReport(jobId, next).pipe(Effect.andThen(deliver(jobId)));

  /** ai.presence for a group, when whether this machine works for it changed. */
  const updatePresence = Effect.fn("LanGroupJobs.updatePresence")(function* (groupId: string) {
    const rows = yield* sql<{ readonly working: number }>`
      SELECT COUNT(*) AS working FROM lan_group_ai_jobs
      WHERE group_id = ${groupId} AND status = 'running'
    `;
    const status: LanGroupAiStatus = (rows[0]?.working ?? 0) > 0 ? "working" : "idle";
    if (presence.get(groupId) === status) return;
    const group = LanGroupId.make(groupId);
    const offered = (yield* bus.isHosted(group)) || (yield* readSettings).enabled;
    yield* uplink.send(group, { type: "ai.presence", offered, status }).pipe(
      Effect.tap(() => Effect.sync(() => presence.set(groupId, status))),
      Effect.catch((cause) => Effect.logWarning("LAN group AI presence not sent", { cause })),
    );
  });

  const newestRunReply = Effect.fn("LanGroupJobs.newestRunReply")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [runId],
      messageRoles: ["assistant"],
    });
    return (
      messages
        .filter(
          (message) =>
            message.runId === runId && message.role === "assistant" && message.text.trim() !== "",
        )
        .toSorted(
          (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
        )[0]?.text ?? null
    );
  });

  /** Brings a started job's status and report in line with its thread. Run under the lock. */
  const reconcile = Effect.fn("LanGroupJobs.reconcile")(function* (jobId: string) {
    const row = yield* getRow(jobId);
    if (row === null || row.thread_id === null || !WATCHED.has(row.status)) return;
    // A returned task's thread reports for its newest round only.
    if (watched.get(row.thread_id) !== row.job_id) return;
    const threadId = ThreadId.make(row.thread_id);
    const shell = yield* threads.getThreadShell(threadId);
    let next: JobProgressReport;
    if (shell === null || shell.deletedAt !== null) {
      next = progressFromThread(
        { shell: null, run: null, reply: null },
        parseReport(row.last_report),
      );
    } else {
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
      const run = jobRunOf(runs, jobMessageId(row.job_id));
      const reply = run?.status === "completed" ? yield* newestRunReply(threadId, run.id) : null;
      next = progressFromThread({ shell, run, reply }, parseReport(row.last_report));
    }
    const status = statusOf(next.stage);
    if (status !== row.status) {
      yield* sql`
        UPDATE lan_group_ai_jobs SET status = ${status}, updated_at = ${yield* now}
        WHERE job_id = ${row.job_id}
      `;
      yield* changed;
    }
    yield* report(row.job_id, next);
    if (status !== row.status) yield* updatePresence(row.group_id);
  });

  const projectFor = Effect.fn("LanGroupJobs.projectFor")(function* (job: LanGroupJob) {
    return job.ai.type === "group-ai"
      ? yield* bus.getGroupAiProjectId(job.groupId)
      : (yield* readSettings).projectId;
  });

  /** Whether the job starts without asking: the group's direct commanders, or my own list. */
  const startsWithoutAsking = Effect.fn("LanGroupJobs.startsWithoutAsking")(function* (
    job: LanGroupJob,
  ) {
    const requester = job.requestedBy.memberId;
    if (job.ai.type === "group-ai") {
      const group = yield* bus.getGroup(job.groupId);
      return (
        requester === group.ownerMemberId || group.groupAi.directCommanders.includes(requester)
      );
    }
    const settings = yield* readSettings;
    return (
      settings.enabled &&
      (requester === job.ai.memberId ||
        settings.autoAcceptFrom.some(
          (entry) => entry.groupId === job.groupId && entry.memberId === requester,
        ))
    );
  });

  /**
   * Whether a job offered here is for an AI this machine runs: the group AI only on its host, and
   * on the host a member's AI only the owner's own. Who asked, and which member a joined group's
   * job is for, is the host's word: the member link is authenticated and no port says which member
   * this machine is in a group it joined.
   */
  const runsHere = Effect.fn("LanGroupJobs.runsHere")(function* (job: LanGroupJob) {
    const hosted = yield* bus.isHosted(job.groupId);
    if (job.ai.type === "group-ai") return hosted;
    return !hosted || job.ai.memberId === (yield* bus.ownerMemberId(job.groupId));
  });

  /** The live thread an earlier round of the task ran in, to continue there. */
  const earlierThread = Effect.fn("LanGroupJobs.earlierThread")(function* (job: LanGroupJob) {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM lan_group_ai_jobs
      WHERE group_id = ${job.groupId} AND task_id = ${job.taskId} AND round < ${job.round}
        AND thread_id IS NOT NULL
      ORDER BY round DESC LIMIT 1
    `;
    const threadId = rows[0]?.thread_id;
    if (threadId === undefined) return null;
    const shell = yield* threads
      .getThreadShell(ThreadId.make(threadId))
      .pipe(Effect.orElseSucceed(() => null));
    return shell !== null && shell.deletedAt === null && shell.archivedAt === null ? shell : null;
  });

  /** Starts the round: a new round of a task this machine worked on continues in its thread. */
  const start = Effect.fn("LanGroupJobs.start")(function* (row: JobRow, job: LanGroupJob) {
    // What let it start may have changed while it waited: my switch, or the rules that took it.
    if (job.ai.type === "member-ai" && !(yield* readSettings).enabled) {
      yield* report(job.id, reportOf("waiting-approval"));
      return;
    }
    if (row.decision === "auto" && !(yield* startsWithoutAsking(job))) {
      yield* sql`
        UPDATE lan_group_ai_jobs SET decision = NULL, decided_at = NULL, updated_at = ${yield* now}
        WHERE job_id = ${job.id}
      `;
      yield* changed;
      yield* report(job.id, reportOf("waiting-approval"));
      return;
    }
    const projectId = yield* projectFor(job);
    if (projectId === null) {
      yield* report(job.id, reportOf("waiting-approval"));
      return;
    }
    // Derived from the job, so a repeated offer or a restart replays the same launch or send.
    const commandId = CommandId.make(`command:lan-group-job:${job.id}`);
    const messageId = jobMessageId(job.id);
    const started = yield* Effect.gen(function* () {
      const earlier = yield* earlierThread(job);
      if (earlier !== null) {
        yield* threads.sendToThread({
          projectId: earlier.projectId,
          commandId,
          threadId: earlier.id,
          messageId,
          text: returnPrompt(job),
          attachments: [],
          mode: "queue",
          createdBy: "system",
          creationSource: "server",
        });
        return earlier.id;
      }
      const plan = yield* threadDefaults.forProject(projectId, job.baseBranch);
      const launched = yield* launches.launch({
        commandId,
        projectId,
        title: job.task.title,
        ...plan,
        initialMessage: { messageId, text: jobPrompt(job), attachments: [] },
        createdBy: "system",
        creationSource: "server",
      });
      return launched.threadId;
    }).pipe(Effect.result);
    if (started._tag === "Failure") {
      const cause = started.failure;
      yield* Effect.logWarning("LAN group job could not start", { jobId: job.id, cause });
      yield* sql`
        UPDATE lan_group_ai_jobs SET status = 'failed', updated_at = ${yield* now}
        WHERE job_id = ${job.id}
      `;
      yield* changed;
      const message = cause instanceof Error ? cause.message : String(cause);
      yield* report(job.id, { ...reportOf("failed"), summary: clip(message, 400) });
      return;
    }
    const threadId = started.success;
    yield* sql`
      UPDATE lan_group_ai_jobs
      SET status = 'running', thread_id = ${threadId}, updated_at = ${yield* now}
      WHERE job_id = ${job.id}
    `;
    watched.set(threadId, job.id);
    yield* changed;
    yield* reconcile(job.id);
    yield* updatePresence(job.groupId);
  });

  /** Moves a pending job on as far as it can go now. Idempotent. */
  const advance = (jobId: string) =>
    lock.withPermit(
      Effect.gen(function* () {
        const row = yield* getRow(jobId);
        if (row === null || row.status !== "pending") return;
        const job = yield* decodeJob(row);
        if (row.decision === null) {
          if (row.rules_checked === 1) return;
          const allowed = yield* startsWithoutAsking(job);
          const at = yield* now;
          yield* sql`
            UPDATE lan_group_ai_jobs
            SET rules_checked = 1, decision = ${allowed ? "auto" : null},
              decided_at = ${allowed ? at : null}, updated_at = ${at}
            WHERE job_id = ${jobId}
          `;
          yield* changed;
          if (!allowed) {
            yield* report(jobId, reportOf("waiting-approval"));
            return;
          }
          yield* background.run(
            "accept",
            uplink.send(job.groupId, { type: "job.decide", jobId: job.id, decision: "accept" }),
          );
        }
        const current = yield* getRow(jobId);
        if (current !== null) yield* start(current, job);
      }),
    );

  const withdraw = (jobId: LanGroupJobId) =>
    lock.withPermit(
      Effect.gen(function* () {
        const row = yield* getRow(jobId);
        if (row === null || (row.status !== "pending" && !WATCHED.has(row.status))) return;
        yield* sql`
          UPDATE lan_group_ai_jobs SET status = 'withdrawn', updated_at = ${yield* now}
          WHERE job_id = ${jobId}
        `;
        if (row.thread_id !== null && watched.get(row.thread_id) === jobId) {
          watched.delete(row.thread_id);
        }
        yield* changed;
        yield* updatePresence(row.group_id);
      }),
    );

  const receive = Effect.fn("LanGroupJobs.receive")(
    function* (groupId: LanGroupId, event: LanGroupJobEvent) {
      if (event.type === "job.withdrawn") {
        yield* withdraw(event.jobId);
        return;
      }
      // Answers to its requests and replies from the group reach the job's thread in a later step.
      if (event.type === "job.answered" || event.type === "job.message") return;
      const job = event.job;
      if (job.groupId !== groupId || !(yield* runsHere(job))) {
        yield* Effect.logWarning("LAN group job is not for an AI on this machine", {
          jobId: job.id,
        });
        return;
      }
      const at = yield* now;
      // Recorded before anything else happens, so the same offer again is a no-op.
      const inserted = yield* sql`
        INSERT INTO lan_group_ai_jobs
          (job_id, group_id, task_id, round, job, status, received_at, updated_at)
        VALUES (${job.id}, ${groupId}, ${job.taskId}, ${job.round},
          ${yield* writeJob(job).pipe(Effect.orDie)}, 'pending', ${at}, ${at})
        ON CONFLICT (job_id) DO NOTHING
        RETURNING job_id
      `;
      if (inserted.length === 0) return;
      yield* changed;
      yield* background.run("job", advance(job.id));
    },
    Effect.catchCause((cause) => Effect.logWarning("LAN group job not received", { cause })),
  );

  /** Accepted jobs that waited for a project or my switch: of one group, or every one. */
  const resumeWaiting = Effect.fn("LanGroupJobs.resumeWaiting")(function* (
    groupId: LanGroupId | null,
  ) {
    const rows = yield* sql<{ readonly job_id: string }>`
      SELECT job_id FROM lan_group_ai_jobs
      WHERE status = 'pending' AND decision IN ('auto', 'accept')
        AND (${groupId} IS NULL OR group_id = ${groupId})
    `;
    yield* Effect.forEach(rows, (row) => advance(row.job_id), { discard: true });
  });

  const readState = Effect.gen(function* () {
    const settings = yield* readSettings;
    const rows = yield* sql<JobRow>`
      SELECT * FROM lan_group_ai_jobs ORDER BY received_at DESC, round DESC
      LIMIT ${REQUESTS_SHOWN}
    `;
    const requests = yield* Effect.forEach(rows, (row) =>
      decodeJob(row).pipe(
        Effect.map((job): LanGroupAiRequest => ({
          job,
          status: row.status,
          threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
          decidedAt: row.decided_at,
        })),
      ),
    );
    // Members of joined groups are known from the requests they sent and from my own list.
    const known = new Map<string, LanGroupAutoAcceptEntry>();
    for (const entry of settings.autoAcceptFrom)
      known.set(`${entry.groupId}:${entry.memberId}`, entry);
    for (const { job } of requests) {
      if (job.ai.type !== "member-ai" || job.requestedBy.memberId === job.ai.memberId) continue;
      const key = `${job.groupId}:${job.requestedBy.memberId}`;
      if (known.has(key)) continue;
      known.set(key, {
        groupId: job.groupId,
        memberId: job.requestedBy.memberId,
        name: job.requestedBy.name,
        groupName: job.groupName,
      });
    }
    return {
      settings,
      requests,
      knownMembers: [...known.values()],
    } satisfies LanGroupPersonalAiState;
  });

  const decide = Effect.fn("LanGroupPersonalAi.decide")(function* (
    input: LanGroupPersonalAiDecideInput,
  ) {
    const decided = yield* lock.withPermit(
      Effect.gen(function* () {
        const row = yield* getRow(input.jobId);
        if (row === null) {
          return yield* new LanGroupError({
            message: "This request is no longer here.",
            code: "not-found",
          });
        }
        if (row.decision === input.decision) return null;
        if (row.status !== "pending" || row.decision !== null) {
          return yield* new LanGroupError({
            message: "This request was already answered.",
            code: "conflict",
          });
        }
        const at = yield* now;
        // My answer counts here first; the host hears it when it can.
        yield* sql`
          UPDATE lan_group_ai_jobs
          SET decision = ${input.decision}, decided_at = ${at}, updated_at = ${at},
            status = ${input.decision === "decline" ? "declined" : "pending"}
          WHERE job_id = ${row.job_id}
        `;
        if (input.decision === "decline") yield* queueReport(row.job_id, reportOf("declined"));
        return LanGroupId.make(row.group_id);
      }),
    );
    if (decided === null) return {} satisfies LanGroupEmptyResult;
    yield* changed;
    yield* background.run(
      "decide",
      uplink.send(decided, { type: "job.decide", jobId: input.jobId, decision: input.decision }),
    );
    yield* background.run(
      "job",
      input.decision === "decline" ? lock.withPermit(deliver(input.jobId)) : advance(input.jobId),
    );
    return {} satisfies LanGroupEmptyResult;
  }, Effect.mapError(unavailable));

  const update = Effect.fn("LanGroupPersonalAi.update")(function* (
    settings: LanGroupPersonalAiSettings,
  ) {
    const before = yield* readSettings;
    yield* sql`
        INSERT INTO lan_group_ai_settings (id, enabled, project_id, auto_accept_from)
        VALUES (1, ${settings.enabled ? 1 : 0}, ${settings.projectId},
          ${yield* writeEntries(settings.autoAcceptFrom).pipe(Effect.orDie)})
        ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled,
          project_id = excluded.project_id, auto_accept_from = excluded.auto_accept_from
      `;
    yield* changed;
    const newProject = settings.projectId !== null && settings.projectId !== before.projectId;
    if (newProject || (settings.enabled && !before.enabled)) {
      yield* background.run("resume", resumeWaiting(null));
    }
    if (settings.enabled !== before.enabled) {
      const groups = yield* sql<{ readonly group_id: string }>`
          SELECT DISTINCT group_id FROM lan_group_ai_jobs
        `;
      for (const { group_id } of groups) presence.delete(group_id);
      yield* background.run(
        "presence",
        lock.withPermit(
          Effect.forEach(groups, ({ group_id }) => updatePresence(group_id), { discard: true }),
        ),
      );
    }
    return yield* readState;
  }, Effect.mapError(unavailable));

  const subscribe = () =>
    SubscriptionRef.changes(version).pipe(
      Stream.mapEffect(() => readState),
      Stream.mapError(unavailable),
    );

  const offered = Effect.fn("LanGroupPersonalAi.offered")(function* () {
    return yield* readSettings.pipe(
      Effect.map((settings) => settings.enabled),
      Effect.orElseSucceed(() => false),
    );
  });

  // A thread event, or the catch-up below, re-reads the job's thread under the lock.
  const follow = (jobId: string) =>
    lock.withPermit(
      reconcile(jobId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("LAN group job progress not read", { jobId, cause }),
        ),
      ),
    );
  const onDomainEvent = (event: OrchestrationV2DomainEvent) => {
    const followed =
      event.type === "thread.pull-request-link-updated" ||
      event.type === "thread.pull-request-synced" ||
      event.type === "run.created" ||
      event.type === "run.updated";
    const jobId = followed ? watched.get(event.threadId) : undefined;
    return jobId === undefined ? Effect.void : background.run("progress", follow(jobId));
  };
  /** A job's thread is followed; a report the host has not got yet is sent again. */
  const settle = (row: JobRow) =>
    row.thread_id !== null && WATCHED.has(row.status)
      ? follow(row.job_id)
      : row.report_pending === 1
        ? lock.withPermit(deliver(row.job_id).pipe(Effect.ignore))
        : Effect.void;
  // While the host was out of reach: what the threads did meanwhile, and reports it missed.
  const catchUp = Effect.gen(function* () {
    const rows = yield* sql<JobRow>`
      SELECT * FROM lan_group_ai_jobs WHERE report_pending = 1 OR status = 'running'
    `;
    yield* Effect.forEach(rows, settle, { discard: true });
  });
  const resume = Effect.gen(function* () {
    const rows = yield* sql<JobRow>`SELECT * FROM lan_group_ai_jobs ORDER BY round`;
    for (const row of rows) {
      if (row.thread_id !== null && WATCHED.has(row.status)) {
        watched.set(row.thread_id, LanGroupJobId.make(row.job_id));
      }
    }
    for (const row of rows) {
      yield* background.run("resume", settle(row));
      if (row.status === "pending") yield* background.run("job", advance(row.job_id));
    }
  });

  // Resuming is one-off background work once the server is active; following never ends.
  const activation = yield* ServerActivation;
  yield* background.run("resume", (activation ?? Effect.void).pipe(Effect.andThen(resume)));
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, onDomainEvent).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("LAN group AI stopped following threads", { cause }),
      ),
    ),
  );
  yield* forkParked(
    Effect.sleep(CATCH_UP_EVERY).pipe(
      Effect.andThen(catchUp),
      Effect.catchCause((cause) => Effect.logWarning("LAN group catch-up failed", { cause })),
      Effect.forever,
    ),
  );

  return {
    receive,
    onDomainEvent,
    resumeWaiting: (groupId: LanGroupId) => resumeWaiting(groupId).pipe(Effect.ignoreCause),
    personalAi: { subscribe, update, decide, offered },
  };
});
