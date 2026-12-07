import {
  CommandId,
  LanGroupAutoAcceptEntry,
  LanGroupError,
  LanGroupId,
  LanGroupJob,
  LanGroupJobId,
  LanGroupJobRequest,
  LanGroupJobStage,
  LanGroupChecksState,
  LanGroupMemberId,
  LanGroupPersonalAiGroupSettings,
  MessageId,
  ModelSelection,
  ProjectId,
  RuntimeRequestId,
  ThreadFolderId,
  ThreadId,
  type LanGroupAiRequest,
  type LanGroupAiRequestStatus,
  type LanGroupAiStatus,
  type LanGroupEmptyResult,
  type LanGroupJobMessage,
  type LanGroupJobRequestAnswer,
  type LanGroupPersonalAiAnswerInput,
  type LanGroupPersonalAiDecideInput,
  type LanGroupPersonalAiSettings,
  type LanGroupPersonalAiState,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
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
import * as ThreadFolders from "../../threadFolders/ThreadFolderService.ts";
import type { LanGroupJobEvent } from "../ports/LanGroupAi.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { LanGroupUplink } from "../ports/LanGroupUplink.ts";
import { ensureLanGroupAiSchema } from "./aiSchema.ts";
import { LanGroupAiAttachments } from "./attachments.ts";
import { LanGroupAiBackground } from "./background.ts";
import {
  groupMessageText,
  isMirrorable,
  jobThreadId,
  namedFilesNote,
  providerAnswers,
  requestContent,
} from "./jobThreads.ts";
import {
  clip,
  jobPrompt,
  type JobProgressReport,
  jobRunOf,
  jobRunsOf,
  nextRoundPrompt,
  progressFromThread,
  reportOf,
  sameReport,
} from "./logic.ts";
import type { ChosenModel } from "./modelChoice.ts";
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

interface RequestRow {
  readonly job_id: string;
  readonly request_id: string;
  readonly group_id: string;
  readonly request: string;
  readonly status: string;
  readonly delivered: number;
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
const SelectionJson = Schema.fromJsonString(ModelSelection);
const readSelection = Schema.decodeOption(SelectionJson);
const writeSelection = Schema.encodeEffect(SelectionJson);
const GroupsJson = Schema.fromJsonString(Schema.Array(LanGroupPersonalAiGroupSettings));
const readGroups = Schema.decodeOption(GroupsJson);
const writeGroups = Schema.encodeEffect(GroupsJson);
const RequestJson = Schema.fromJsonString(LanGroupJobRequest);
const readRequest = Schema.decodeEffect(RequestJson);
const writeRequest = Schema.encodeEffect(RequestJson);
const decodeRequest = (row: RequestRow) => readRequest(row.request).pipe(Effect.orDie);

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
  modelSelection: null,
  groups: [],
};

/** The message that starts a job's round, launched or sent; its runs are the job's. */
const jobMessageId = (jobId: string) => MessageId.make(`message:lan-group-job:${jobId}`);

const statusOf = (stage: LanGroupJobStage): LanGroupAiRequestStatus =>
  stage === "awaiting-review" ? "awaiting-review" : stage === "failed" ? "failed" : "running";

const groupSettingsOf = (settings: LanGroupPersonalAiSettings, groupId: string) =>
  settings.groups?.find((entry) => entry.groupId === groupId) ?? null;

const SETTLED_BY_ANSWER = {
  approve: "approved",
  decline: "declined",
  answer: "answered",
} as const;

const isLanGroupError = Schema.is(LanGroupError);
const unavailable = (cause: unknown) =>
  isLanGroupError(cause)
    ? cause
    : new LanGroupError({ message: "Personal AI data could not be read.", code: "unavailable" });

/**
 * The machine running an AI (the host for the group AI, a member's machine for their own): takes
 * job offers, asks its person when the rules say so, starts or continues a thread, reports the
 * thread's progress to the group until the round is reviewed, and mirrors what the thread waits
 * on a person for into the group.
 */
export const makeExecutor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureLanGroupAiSchema.pipe(Effect.orDie);
  const bus = yield* LanGroupBus;
  const uplink = yield* LanGroupUplink;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const folders = yield* ThreadFolders.ThreadFolderService;
  const threadDefaults = yield* LanGroupAiThreadDefaults;
  const attachments = yield* LanGroupAiAttachments;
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
      readonly model_selection: string | null;
      readonly groups: string | null;
    }>`
      SELECT enabled, project_id, auto_accept_from, model_selection, groups
      FROM lan_group_ai_settings WHERE id = 1
    `;
    const row = rows[0];
    if (row === undefined) return DEFAULT_SETTINGS;
    return {
      enabled: row.enabled === 1,
      projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
      autoAcceptFrom: yield* readEntries(row.auto_accept_from).pipe(Effect.orDie),
      modelSelection:
        row.model_selection === null ? null : Option.getOrNull(readSelection(row.model_selection)),
      groups: row.groups === null ? [] : Option.getOrElse(readGroups(row.groups), () => []),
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

  /** The member whose AI it is: the group's owner for the group AI. */
  const aiOwner = (job: LanGroupJob) =>
    job.ai.type === "group-ai" ? bus.ownerMemberId(job.groupId) : Effect.succeed(job.ai.memberId);

  const projectFor = Effect.fn("LanGroupJobs.projectFor")(function* (job: LanGroupJob) {
    if (job.ai.type === "group-ai") return yield* bus.getGroupAiProjectId(job.groupId);
    const settings = yield* readSettings;
    return groupSettingsOf(settings, job.groupId)?.projectId ?? settings.projectId;
  });

  /**
   * The model someone chose for the job, most specific first: the assignee's pick for the task,
   * then (my AI) this group's setting and my default, or (the group AI) the owner's pick for it.
   * Null leaves it to the project's defaults.
   */
  const chosenModel = Effect.fn("LanGroupJobs.chosenModel")(function* (
    job: LanGroupJob,
  ): Effect.fn.Return<ChosenModel | null, LanGroupError> {
    if (job.aiModel != null) return { selection: job.aiModel, source: "task" };
    if (job.ai.type === "group-ai") {
      const selection = (yield* bus.getGroup(job.groupId)).groupAi.modelSelection ?? null;
      return selection === null ? null : { selection, source: "group-ai" };
    }
    const settings = yield* readSettings.pipe(Effect.mapError(unavailable));
    const inGroup = groupSettingsOf(settings, job.groupId)?.modelSelection ?? null;
    if (inGroup !== null) return { selection: inGroup, source: "group" };
    const personal = settings.modelSelection ?? null;
    return personal === null ? null : { selection: personal, source: "personal" };
  });

  /**
   * The member whose AI handed the job out, as the host says; null when a job from before it
   * said so is the group AI's in a group this machine only joined.
   */
  const dispatcherOwner = Effect.fn("LanGroupJobs.dispatcherOwner")(function* (job: LanGroupJob) {
    const dispatchedBy = job.origin?.dispatchedBy;
    if (dispatchedBy === undefined) return null;
    if (job.dispatcherOwnerId !== undefined) return job.dispatcherOwnerId;
    if (dispatchedBy.type === "member-ai") return dispatchedBy.memberId;
    return (yield* bus.isHosted(job.groupId)) ? yield* bus.ownerMemberId(job.groupId) : null;
  });

  /**
   * Whether the job starts without asking. A task another AI handed out starts on its own only
   * when that AI is the owner's own or its owner is trusted for this group; a task a person asked
   * for (a returned or retried round included) follows the group's direct commanders, or my list.
   */
  const startsWithoutAsking = Effect.fn("LanGroupJobs.startsWithoutAsking")(function* (
    job: LanGroupJob,
  ) {
    const requester = job.requestedBy.memberId;
    const handedOut = job.origin != null && (job.roundKind ?? "first") === "first";
    const trusts = (owner: LanGroupMemberId, trusted: ReadonlyArray<LanGroupMemberId>) =>
      dispatcherOwner(job).pipe(
        Effect.map((by) => by !== null && (by === owner || trusted.includes(by))),
      );
    if (job.ai.type === "group-ai") {
      const group = yield* bus.getGroup(job.groupId);
      if (handedOut) {
        return yield* trusts(group.ownerMemberId, group.groupAi.trustedDispatchers ?? []);
      }
      return (
        requester === group.ownerMemberId || group.groupAi.directCommanders.includes(requester)
      );
    }
    const settings = yield* readSettings;
    if (!settings.enabled) return false;
    if (handedOut) {
      return yield* trusts(
        job.ai.memberId,
        groupSettingsOf(settings, job.groupId)?.trustedDispatchers ?? [],
      );
    }
    return (
      requester === job.ai.memberId ||
      settings.autoAcceptFrom.some(
        (entry) => entry.groupId === job.groupId && entry.memberId === requester,
      )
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

  /** The live thread an earlier round of the task ran in, to continue there, and that round. */
  const earlierThread = Effect.fn("LanGroupJobs.earlierThread")(function* (job: LanGroupJob) {
    const rows = yield* sql<JobRow>`
      SELECT * FROM lan_group_ai_jobs
      WHERE group_id = ${job.groupId} AND task_id = ${job.taskId} AND round < ${job.round}
        AND thread_id IS NOT NULL
      ORDER BY round DESC LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined || row.thread_id === null) return null;
    const shell = yield* threads
      .getThreadShell(ThreadId.make(row.thread_id))
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return null;
    return { shell, job: yield* decodeJob(row) };
  });

  /** Files a job's new thread under a sidebar folder named after the group, made once. */
  const fileIntoGroupFolder = Effect.fn("LanGroupJobs.fileIntoGroupFolder")(function* (
    job: LanGroupJob,
    threadId: ThreadId,
  ) {
    const folderId = ThreadFolderId.make(`folder:lan-group:${job.groupId}`);
    const { folders: existing } = yield* folders.list();
    if (existing.some((folder) => folder.id === folderId)) {
      yield* folders.mutate({ type: "folder.move", threadIds: [threadId], folderId });
      return;
    }
    yield* folders.mutate(
      { type: "folder.create", folderId, name: clip(job.groupName, 80), threadIds: [threadId] },
      { inferRules: false },
    );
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
    const files = (threadId: ThreadId) =>
      attachments.forThread({
        groupId: job.groupId,
        jobId: job.id,
        threadId,
        attachments: job.attachments ?? [],
      });
    const started = yield* Effect.gen(function* () {
      const earlier = yield* earlierThread(job);
      // A thread of another project would work in the wrong code: the next round starts afresh.
      if (earlier !== null && earlier.shell.projectId === projectId) {
        const { shell } = earlier;
        const sent = yield* files(shell.id);
        yield* threads.sendToThread({
          projectId: shell.projectId,
          commandId,
          threadId: shell.id,
          messageId,
          text: `${nextRoundPrompt(job, earlier.job.task)}${namedFilesNote(sent.named)}`,
          attachments: sent.images,
          mode: "queue",
          createdBy: "system",
          creationSource: "server",
        });
        return { threadId: shell.id, launched: false };
      }
      const plan = yield* threadDefaults.forProject(
        projectId,
        job.baseBranch,
        yield* chosenModel(job),
      );
      const threadId = jobThreadId(job.id);
      const sent = yield* files(threadId);
      const launched = yield* launches.launch({
        commandId,
        threadId,
        projectId,
        title: job.task.title,
        ...plan,
        initialMessage: {
          messageId,
          text: `${jobPrompt(job)}${namedFilesNote(sent.named)}`,
          attachments: sent.images,
        },
        createdBy: "system",
        creationSource: "server",
      });
      return { threadId: launched.threadId, launched: true };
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
    const { threadId, launched } = started.success;
    yield* sql`
      UPDATE lan_group_ai_jobs
      SET status = 'running', thread_id = ${threadId}, updated_at = ${yield* now}
      WHERE job_id = ${job.id}
    `;
    watched.set(threadId, job.id);
    yield* changed;
    if (launched) {
      yield* background.run("folder", fileIntoGroupFolder(job, threadId));
    }
    yield* reconcile(job.id);
    yield* updatePresence(job.groupId);
  });

  /**
   * Tells the host this machine takes the job before any work starts; false when the host
   * withdrew it meanwhile (its task changed while this machine was away). A host out of reach
   * hears it later; the job goes ahead.
   */
  const confirmAccept = (job: LanGroupJob) =>
    uplink.send(job.groupId, { type: "job.decide", jobId: job.id, decision: "accept" }).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        error.code === "conflict"
          ? Effect.succeed(false)
          : Effect.logWarning("LAN group job acceptance not delivered", {
              jobId: job.id,
              cause: error,
            }).pipe(Effect.as(true)),
      ),
    );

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
          if (!(yield* confirmAccept(job))) {
            yield* withdrawNow(job.id);
            return;
          }
        }
        const current = yield* getRow(jobId);
        if (current !== null) yield* start(current, job);
      }),
    );

  // Requests: what a job's thread waits on a person for, mirrored into the group.

  const saveRequest = Effect.fn("LanGroupJobs.saveRequest")(function* (
    groupId: string,
    request: LanGroupJobRequest,
  ) {
    const encoded = yield* writeRequest(request).pipe(Effect.orDie);
    yield* sql`
      INSERT INTO lan_group_ai_job_requests (job_id, request_id, group_id, request, status, delivered)
      VALUES (${request.jobId}, ${request.requestId}, ${groupId}, ${encoded}, ${request.status}, 0)
      ON CONFLICT (job_id, request_id) DO UPDATE SET
        request = excluded.request, status = excluded.status, delivered = 0
    `;
  });

  const getRequest = (jobId: string, requestId: string) =>
    sql<RequestRow>`
      SELECT * FROM lan_group_ai_job_requests WHERE job_id = ${jobId} AND request_id = ${requestId}
    `.pipe(Effect.map((rows) => rows[0] ?? null));

  /** Sends the group every version of the job's requests it does not have yet. */
  const deliverRequests = Effect.fn("LanGroupJobs.deliverRequests")(function* (jobId: string) {
    const rows = yield* sql<RequestRow>`
      SELECT * FROM lan_group_ai_job_requests WHERE job_id = ${jobId} AND delivered = 0
    `;
    for (const row of rows) {
      const request = yield* decodeRequest(row);
      const sent = yield* uplink
        .send(LanGroupId.make(row.group_id), { type: "job-request.upsert", request })
        .pipe(Effect.result);
      if (sent._tag === "Failure") {
        yield* Effect.logWarning("LAN group job request not delivered", {
          jobId,
          requestId: row.request_id,
          cause: sent.failure,
        });
        return;
      }
      yield* sql`
        UPDATE lan_group_ai_job_requests SET delivered = 1
        WHERE job_id = ${row.job_id} AND request_id = ${row.request_id} AND request = ${row.request}
      `;
    }
  });

  /** Who may settle the job's requests: its AI's owner, and the requester if allowed here. */
  const decidersOf = Effect.fn("LanGroupJobs.decidersOf")(function* (job: LanGroupJob) {
    const owner = yield* aiOwner(job);
    const requesterMay =
      job.ai.type === "group-ai"
        ? ((yield* bus.getGroup(job.groupId)).groupAi.requesterMayApprove ?? true)
        : (groupSettingsOf(yield* readSettings, job.groupId)?.requesterMayApprove ?? true);
    const requester = job.requestedBy.memberId;
    return requesterMay && requester !== owner ? [owner, requester] : [owner];
  });

  /**
   * What the job's own runs wait on a person for in its thread. A request is the job's when the
   * thread item that raised it belongs to one of those runs: someone may ask the same thread
   * something else, and that stays theirs.
   */
  const jobRequestsOf = Effect.fn("LanGroupJobs.jobRequestsOf")(function* (
    threadId: ThreadId,
    jobId: string,
  ) {
    const { runtimeRequests, runs, turnItems } = yield* threads.getThreadRecords(threadId, [
      "runtimeRequests",
      "runs",
      "turnItems",
    ]);
    const ours = new Set<string>(jobRunsOf(runs, jobMessageId(jobId)).map((run) => run.id));
    const itemOf = (requestId: string) =>
      turnItems.findLast(
        (entry) =>
          (entry.type === "approval_request" || entry.type === "user_input_request") &&
          entry.requestId === requestId,
      );
    const pending = runtimeRequests.filter(
      (request) => isMirrorable(request) && ours.has(itemOf(request.id)?.runId ?? ""),
    );
    return { pending, itemOf };
  });

  /**
   * Mirrors the job thread's pending approvals and questions into the group, and closes the
   * mirrored ones the thread no longer waits on. Run under the lock.
   */
  const syncRequests = Effect.fn("LanGroupJobs.syncRequests")(function* (jobId: string) {
    const row = yield* getRow(jobId);
    if (row === null) return;
    const all = yield* sql<RequestRow>`
      SELECT * FROM lan_group_ai_job_requests WHERE job_id = ${jobId}
    `;
    const stored = all.filter((entry) => entry.status === "pending");
    const threadId =
      row.thread_id !== null && WATCHED.has(row.status) && watched.get(row.thread_id) === jobId
        ? ThreadId.make(row.thread_id)
        : null;
    if (threadId === null && stored.length === 0) return;
    const read =
      threadId === null
        ? Option.some({ pending: [], itemOf: () => undefined })
        : yield* jobRequestsOf(threadId, jobId).pipe(
            Effect.asSome,
            Effect.orElseSucceed(() => Option.none()),
          );
    // A thread that could not be read says nothing about what it still waits on.
    if (Option.isNone(read)) return;
    const { pending, itemOf } = read.value;
    const at = yield* now;
    // One settled from the group before is not new: the thread just has not caught up yet.
    const known = new Set(all.map((entry) => entry.request_id));
    const fresh = pending.filter((request) => !known.has(request.id));
    if (threadId !== null && fresh.length > 0) {
      const job = yield* decodeJob(row);
      const deciders = yield* decidersOf(job);
      for (const request of fresh) {
        const content = requestContent(request, itemOf(request.id));
        if (content === null) continue;
        yield* saveRequest(row.group_id, {
          jobId: LanGroupJobId.make(jobId),
          taskId: job.taskId,
          requestId: request.id,
          ...content,
          deciders,
          status: "pending",
          resolvedBy: null,
          reason: null,
          answers: {},
          createdAt: DateTime.formatIso(request.createdAt),
          updatedAt: at,
        });
      }
    }
    const stillPending = new Set<string>(pending.map((request) => request.id));
    const deciders = stored.length === 0 ? [] : yield* decidersOf(yield* decodeJob(row));
    for (const entry of stored) {
      const request = yield* decodeRequest(entry);
      if (!stillPending.has(entry.request_id)) {
        yield* saveRequest(entry.group_id, { ...request, status: "closed", updatedAt: at });
      } else if (request.deciders.join() !== deciders.join()) {
        // Who may settle it follows the settings as they are now, on the card too.
        yield* saveRequest(entry.group_id, { ...request, deciders, updatedAt: at });
      }
    }
    yield* deliverRequests(jobId);
  });

  /**
   * Someone settled one of the job's requests: answer it in the thread. `owner`: the AI's owner,
   * on this machine. `group`: relayed by the host, which this machine takes only from the task's
   * requester, and only while its settings let the requester settle requests. Null when done,
   * else why not.
   */
  const answerRequest = Effect.fn("LanGroupJobs.answerRequest")(function* (
    groupId: LanGroupId,
    answer: Omit<LanGroupJobRequestAnswer, "by">,
    by: LanGroupMemberId,
    via: "owner" | "group",
  ) {
    const stored = yield* getRequest(answer.jobId, answer.requestId);
    if (stored === null || stored.group_id !== groupId) {
      yield* Effect.logWarning("LAN group answer for a request this machine did not send", {
        jobId: answer.jobId,
        requestId: answer.requestId,
      });
      return "This request is no longer here.";
    }
    const request = yield* decodeRequest(stored);
    if (request.status !== "pending") {
      // Settled already; the group may have missed how, so it hears again.
      yield* sql`
        UPDATE lan_group_ai_job_requests SET delivered = 0
        WHERE job_id = ${stored.job_id} AND request_id = ${stored.request_id}
      `;
      yield* deliverRequests(stored.job_id);
      return "This request was already settled.";
    }
    const row = yield* getRow(answer.jobId);
    if (row === null || row.thread_id === null) return "This request is no longer here.";
    const job = yield* decodeJob(row);
    // Who may settle a request is this machine's rule, as its settings are now. The host cannot
    // speak for the AI's owner, who answers here; from the group, only the requester, and only
    // while the owner lets them.
    const owner = yield* aiOwner(job);
    const deciders = yield* decidersOf(job);
    const allowed =
      via === "owner"
        ? by === owner
        : by !== owner &&
          by === job.requestedBy.memberId &&
          deciders.includes(by) &&
          request.deciders.includes(by);
    if (!allowed || (answer.decision === "answer") !== (request.kind === "question")) {
      yield* Effect.logWarning("LAN group answer refused", {
        jobId: answer.jobId,
        requestId: answer.requestId,
        by,
        via,
      });
      yield* syncRequests(row.job_id);
      return "You cannot settle this request.";
    }
    const threadId = ThreadId.make(row.thread_id);
    // Checked again here: only a request the job's own runs still wait on takes the answer.
    const { pending, itemOf } = yield* jobRequestsOf(threadId, row.job_id);
    const runtime = pending.find((entry) => entry.id === answer.requestId);
    if (runtime === undefined) {
      yield* syncRequests(row.job_id);
      return "The AI no longer waits on this.";
    }
    const base = {
      type: "runtime-request.respond" as const,
      commandId: CommandId.make(`command:lan-group-request:${answer.jobId}:${answer.requestId}`),
      threadId,
      requestId: RuntimeRequestId.make(answer.requestId),
    };
    let command: OrchestrationV2ServerCommand;
    if (answer.decision === "approve") {
      // Only this one request: never "for the session" or "always", which would widen the rules.
      command = { ...base, decision: "accept" };
    } else if (answer.decision === "decline") {
      const feedback = answer.reason?.trim() ?? "";
      const takesFeedback =
        runtime.responseCapability.type === "live" &&
        runtime.responseCapability.supportsFeedback === true;
      command = {
        ...base,
        decision: "decline",
        ...(takesFeedback && feedback !== "" ? { feedback } : {}),
      };
    } else {
      const item = itemOf(answer.requestId);
      const answers =
        item?.type === "user_input_request" ? providerAnswers(item, answer.answers) : null;
      if (answers === null) {
        yield* Effect.logWarning("LAN group answer leaves a question open", {
          jobId: answer.jobId,
          requestId: answer.requestId,
        });
        return "Answer every question.";
      }
      command = { ...base, answers };
    }
    const dispatched = yield* threads.dispatch(command).pipe(Effect.result);
    if (dispatched._tag === "Failure") {
      yield* Effect.logWarning("LAN group answer not taken by the thread", {
        jobId: answer.jobId,
        requestId: answer.requestId,
        cause: dispatched.failure,
      });
      yield* syncRequests(row.job_id);
      return "The AI's thread did not take the answer. Try again.";
    }
    yield* saveRequest(stored.group_id, {
      ...request,
      status: SETTLED_BY_ANSWER[answer.decision],
      resolvedBy: by,
      reason: answer.decision === "decline" ? answer.reason : null,
      answers: answer.decision === "answer" ? answer.answers : {},
      updatedAt: yield* now,
    });
    yield* deliverRequests(stored.job_id);
    return null;
  });

  /** Someone replied to the task's progress card: the reply goes into the job's thread. */
  const forwardMessage = Effect.fn("LanGroupJobs.forwardMessage")(function* (
    groupId: LanGroupId,
    message: LanGroupJobMessage,
  ) {
    const row = yield* getRow(message.jobId);
    // Into a thread only while this job works in it; otherwise it would start the thread again.
    const shell =
      row === null ||
      row.thread_id === null ||
      row.group_id !== groupId ||
      row.status !== "running" ||
      watched.get(row.thread_id) !== row.job_id
        ? null
        : yield* threads
            .getThreadShell(ThreadId.make(row.thread_id))
            .pipe(Effect.orElseSucceed(() => null));
    if (row === null || shell === null || shell.deletedAt !== null) {
      yield* Effect.logInfo("LAN group message for a job without a thread here, ignored", {
        jobId: message.jobId,
        messageId: message.messageId,
      });
      return;
    }
    const sent = yield* attachments.forThread({
      groupId,
      jobId: row.job_id,
      threadId: shell.id,
      attachments: message.attachments,
    });
    const key = `${groupId}:${message.messageId}`;
    yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId: CommandId.make(`command:lan-group-message:${key}`),
      threadId: shell.id,
      messageId: MessageId.make(`message:lan-group-message:${key}`),
      text: groupMessageText(message, sent.named),
      attachments: sent.images,
      mode: "queue",
      createdBy: "system",
      creationSource: "server",
    });
  });

  /** The host took the job back: it stops here. Run under the lock. */
  const withdrawNow = Effect.fn("LanGroupJobs.withdraw")(function* (jobId: string) {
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
    yield* syncRequests(jobId);
    yield* updatePresence(row.group_id);
  });

  const withdraw = (jobId: LanGroupJobId) => lock.withPermit(withdrawNow(jobId));

  const receive = Effect.fn("LanGroupJobs.receive")(
    function* (groupId: LanGroupId, event: LanGroupJobEvent) {
      switch (event.type) {
        case "job.withdrawn":
          yield* withdraw(event.jobId);
          return;
        case "job.answered":
          yield* background.run(
            "answer",
            lock.withPermit(
              answerRequest(groupId, event.answer, event.answer.by.memberId, "group"),
            ),
          );
          return;
        case "job.message":
          yield* background.run("message", forwardMessage(groupId, event.message));
          return;
        case "job.offered":
          break;
      }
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
    // Every job still waiting for me or at work, so none loses its buttons or its thread's
    // panel; of the rest, the newest.
    const rows = yield* sql<JobRow>`
      SELECT * FROM lan_group_ai_jobs
      WHERE status IN ('pending', 'running', 'awaiting-review')
        OR job_id IN (
          SELECT job_id FROM lan_group_ai_jobs ORDER BY received_at DESC, round DESC
          LIMIT ${REQUESTS_SHOWN}
        )
      ORDER BY received_at DESC, round DESC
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
        return yield* decodeJob(row);
      }),
    );
    if (decided === null) return {} satisfies LanGroupEmptyResult;
    yield* changed;
    if (input.decision === "decline") {
      yield* background.run(
        "decide",
        uplink.send(decided.groupId, {
          type: "job.decide",
          jobId: input.jobId,
          decision: "decline",
        }),
      );
      yield* background.run("job", lock.withPermit(deliver(input.jobId)));
    } else {
      // The work starts once the host knows; a job it withdrew meanwhile stops here instead.
      yield* background.run(
        "job",
        confirmAccept(decided).pipe(
          Effect.flatMap((taken) =>
            taken ? advance(input.jobId) : lock.withPermit(withdrawNow(input.jobId)),
          ),
        ),
      );
    }
    return {} satisfies LanGroupEmptyResult;
  }, Effect.mapError(unavailable));

  const answer = Effect.fn("LanGroupPersonalAi.answer")(function* (
    input: LanGroupPersonalAiAnswerInput,
  ) {
    const problem = yield* lock.withPermit(
      Effect.gen(function* () {
        const row = yield* getRow(input.jobId);
        if (row === null) return "This request is no longer here.";
        const owner = yield* aiOwner(yield* decodeJob(row));
        return yield* answerRequest(LanGroupId.make(row.group_id), input, owner, "owner");
      }),
    );
    if (problem !== null) {
      return yield* new LanGroupError({ message: problem, code: "conflict" });
    }
    return {} satisfies LanGroupEmptyResult;
  }, Effect.mapError(unavailable));

  const update = Effect.fn("LanGroupPersonalAi.update")(function* (
    settings: LanGroupPersonalAiSettings,
  ) {
    const before = yield* readSettings;
    const modelSelection =
      settings.modelSelection == null
        ? null
        : yield* writeSelection(settings.modelSelection).pipe(Effect.orDie);
    const groups = yield* writeGroups(settings.groups ?? []).pipe(Effect.orDie);
    yield* sql`
        INSERT INTO lan_group_ai_settings
          (id, enabled, project_id, auto_accept_from, model_selection, groups)
        VALUES (1, ${settings.enabled ? 1 : 0}, ${settings.projectId},
          ${yield* writeEntries(settings.autoAcceptFrom).pipe(Effect.orDie)},
          ${modelSelection}, ${groups})
        ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled,
          project_id = excluded.project_id, auto_accept_from = excluded.auto_accept_from,
          model_selection = excluded.model_selection, groups = excluded.groups
      `;
    yield* changed;
    // A job waits for a project until one is set: my default, or the one for its group.
    const projects = (value: LanGroupPersonalAiSettings) =>
      JSON.stringify([
        value.projectId,
        (value.groups ?? []).map((entry) => [entry.groupId, entry.projectId]),
      ]);
    const newProject = projects(settings) !== projects(before);
    if (newProject || (settings.enabled && !before.enabled)) {
      yield* background.run("resume", resumeWaiting(null));
    }
    // Who may settle what my AI waits on may have changed: the group's cards follow at once.
    const asking = yield* sql<{ readonly job_id: string }>`
      SELECT DISTINCT job_id FROM lan_group_ai_job_requests WHERE status = 'pending'
    `;
    yield* background.run(
      "requests",
      Effect.forEach(asking, ({ job_id }) => lock.withPermit(syncRequests(job_id)), {
        discard: true,
      }),
    );
    if (settings.enabled !== before.enabled) {
      const groupRows = yield* sql<{ readonly group_id: string }>`
          SELECT DISTINCT group_id FROM lan_group_ai_jobs
        `;
      for (const { group_id } of groupRows) presence.delete(group_id);
      yield* background.run(
        "presence",
        lock.withPermit(
          Effect.forEach(groupRows, ({ group_id }) => updatePresence(group_id), {
            discard: true,
          }),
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

  const runningJob = Effect.fn("LanGroupJobThreads.runningJob")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<JobRow>`
      SELECT * FROM lan_group_ai_jobs WHERE thread_id = ${threadId} AND status = 'running'
      ORDER BY round DESC LIMIT 1
    `;
      const row = rows[0];
      if (row === undefined || watched.get(threadId) !== row.job_id) return null;
      return yield* decodeJob(row);
    },
    Effect.orElseSucceed(() => null),
  );

  // A thread event, or the catch-up below, re-reads the job's thread under the lock.
  const follow = (jobId: string) =>
    lock.withPermit(
      reconcile(jobId).pipe(
        Effect.andThen(syncRequests(jobId)),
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
      event.type === "run.updated" ||
      event.type === "runtime-request.updated";
    const jobId = followed ? watched.get(event.threadId) : undefined;
    return jobId === undefined ? Effect.void : background.run("progress", follow(jobId));
  };
  /** A job's thread is followed; a report or request the host has not got yet is sent again. */
  const settle = (row: JobRow) =>
    row.thread_id !== null && WATCHED.has(row.status)
      ? follow(row.job_id)
      : row.report_pending === 1
        ? lock.withPermit(deliver(row.job_id).pipe(Effect.ignore))
        : Effect.void;
  // While the host was out of reach: what the threads did meanwhile, and what it missed.
  const catchUp = Effect.gen(function* () {
    const rows = yield* sql<JobRow>`
      SELECT * FROM lan_group_ai_jobs WHERE report_pending = 1 OR status = 'running'
    `;
    yield* Effect.forEach(rows, settle, { discard: true });
    const undelivered = yield* sql<{ readonly job_id: string }>`
      SELECT DISTINCT job_id FROM lan_group_ai_job_requests WHERE delivered = 0
    `;
    yield* Effect.forEach(
      undelivered,
      ({ job_id }) => lock.withPermit(deliverRequests(job_id).pipe(Effect.ignore)),
      { discard: true },
    );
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
    runningJob,
    resumeWaiting: (groupId: LanGroupId) => resumeWaiting(groupId).pipe(Effect.ignoreCause),
    personalAi: { subscribe, update, decide, answer, offered },
  };
});
