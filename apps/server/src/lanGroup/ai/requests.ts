import {
  LanGroupError,
  LanGroupJobRequest,
  lanGroupJobId,
  type LanGroupActor,
  type LanGroupCommandResult,
  type LanGroupId,
  type LanGroupMemberId,
  type LanGroupMessage,
  type LanGroupTask,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type LanGroupJobRequestCommand, LanGroupJobRequests } from "../ports/LanGroupAi.ts";
import { LanGroupBoard } from "../ports/LanGroupBoard.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { ensureLanGroupAiSchema } from "./aiSchema.ts";

const RequestJson = Schema.fromJsonString(LanGroupJobRequest);
const readRequest = Schema.decodeEffect(RequestJson);
const writeRequest = Schema.encodeEffect(RequestJson);

/** Settled requests the snapshot still shows, newest first, besides every pending one. */
const SETTLED_SHOWN = 50;

const isLanGroupError = Schema.is(LanGroupError);
const unavailable = (cause: unknown) =>
  isLanGroupError(cause)
    ? cause
    : new LanGroupError({
        message: "The group's AI requests could not be read.",
        code: "unavailable",
      });

/** The AI a task is for, as a message author; null for a person's task. */
const aiActorOf = (task: LanGroupTask): LanGroupActor | null =>
  task.assignee.type === "member" ? null : task.assignee;

/**
 * What an AI at work waits on a person for, mirrored into the group, on the host: the machine
 * running the AI sends each request and how it was settled, the host keeps it with one chat card,
 * checks who may settle it and passes the answer to that machine only. A person's reply to a
 * task's progress card goes to the machine running its AI the same way.
 */
export const makeJobRequests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureLanGroupAiSchema.pipe(Effect.orDie);
  const bus = yield* LanGroupBus;
  const board = yield* LanGroupBoard;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  /** The member whose machine runs the task's AI: the owner's for the group AI. */
  const runnerOf = Effect.fn("LanGroupJobRequests.runnerOf")(function* (
    groupId: LanGroupId,
    task: LanGroupTask,
  ) {
    if (task.assignee.type === "member-ai") return task.assignee.memberId;
    if (task.assignee.type === "group-ai") return yield* bus.ownerMemberId(groupId);
    return null;
  });

  const nameOf = Effect.fn("LanGroupJobRequests.nameOf")(function* (
    groupId: LanGroupId,
    memberId: LanGroupMemberId,
  ) {
    const members = yield* bus.listMembers(groupId);
    return members.find((member) => member.id === memberId)?.name ?? null;
  });

  const getStored = (groupId: LanGroupId, jobId: string, requestId: string) =>
    sql<{ readonly request: string }>`
      SELECT request FROM lan_group_job_requests
      WHERE group_id = ${groupId} AND job_id = ${jobId} AND request_id = ${requestId}
    `.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined
          ? Effect.succeed(null)
          : readRequest(rows[0].request).pipe(Effect.orDie),
      ),
    );

  const upsert = Effect.fn("LanGroupJobRequests.upsert")(function* (
    groupId: LanGroupId,
    sent: LanGroupJobRequest,
  ) {
    const task = yield* board.getTask(groupId, sent.taskId);
    const ai = aiActorOf(task);
    if (ai === null || !sent.jobId.startsWith(`${task.id}#`)) {
      return yield* new LanGroupError({
        message: "That request is not about this task's AI job.",
        code: "invalid",
      });
    }
    const before = yield* getStored(groupId, sent.jobId, sent.requestId);
    const request: LanGroupJobRequest = { ...sent, createdAt: before?.createdAt ?? sent.createdAt };
    yield* sql`
      INSERT INTO lan_group_job_requests (group_id, job_id, request_id, request, status, updated_at)
      VALUES (${groupId}, ${request.jobId}, ${request.requestId},
        ${yield* writeRequest(request).pipe(Effect.orDie)}, ${request.status}, ${yield* now})
      ON CONFLICT (group_id, job_id, request_id) DO UPDATE SET
        request = excluded.request, status = excluded.status, updated_at = excluded.updated_at
    `;
    yield* bus.publish(groupId, { type: "job-request.upserted", request });
    // One card per request, posted while it waits; it shows the request as it changes.
    if (request.status === "pending") {
      const card = {
        type: "job-request",
        jobId: request.jobId,
        requestId: request.requestId,
      } as const;
      if ((yield* bus.findMessageByCard(groupId, card)) === null) {
        yield* bus.postMessage(groupId, { author: ai, text: "", card });
      }
    }
    return {} satisfies LanGroupCommandResult;
  });

  const answer = Effect.fn("LanGroupJobRequests.answer")(function* (
    caller: { readonly groupId: LanGroupId; readonly memberId: LanGroupMemberId },
    command: Extract<LanGroupJobRequestCommand, { readonly type: "job-request.answer" }>,
  ) {
    const { groupId, memberId } = caller;
    const request = yield* getStored(groupId, command.jobId, command.requestId);
    if (request === null) {
      return yield* new LanGroupError({
        message: "This request is no longer here.",
        code: "not-found",
      });
    }
    // Pending until the AI's machine says how the thread took the answer.
    if (request.status !== "pending") {
      return yield* new LanGroupError({
        message: "This request was already settled.",
        code: "conflict",
      });
    }
    if (!request.deciders.includes(memberId)) {
      return yield* new LanGroupError({
        message:
          "Only the AI's owner, or the person who asked for the task if allowed, can settle this.",
        code: "forbidden",
      });
    }
    if ((command.decision === "answer") !== (request.kind === "question")) {
      return yield* new LanGroupError({
        message:
          request.kind === "question"
            ? "This request needs answers."
            : "Approve or decline this request.",
        code: "invalid",
      });
    }
    const task = yield* board.getTask(groupId, request.taskId);
    const runner = yield* runnerOf(groupId, task);
    const name = yield* nameOf(groupId, memberId);
    if (runner === null || name === null) {
      return yield* new LanGroupError({
        message: "This request is no longer here.",
        code: "not-found",
      });
    }
    // Its machine takes its owner's answer only from them directly, never relayed by the host.
    if (memberId === runner) {
      return yield* new LanGroupError({
        message: "Settle your own AI's requests on your own computer.",
        code: "invalid",
      });
    }
    yield* bus.publish(
      groupId,
      {
        type: "job.answered",
        answer: {
          jobId: command.jobId,
          requestId: command.requestId,
          decision: command.decision,
          reason: command.decision === "decline" ? (command.reason ?? null) : null,
          answers: command.decision === "answer" ? command.answers : {},
          by: { memberId, name },
        },
      },
      { to: runner },
    );
    return {} satisfies LanGroupCommandResult;
  });

  const handleCommand = Effect.fn("LanGroupJobRequests.handleCommand")(function* (
    caller: { readonly groupId: LanGroupId; readonly memberId: LanGroupMemberId },
    command: LanGroupJobRequestCommand,
  ) {
    // The dispatcher let only the machine running the job's AI send an upsert.
    return command.type === "job-request.upsert"
      ? yield* upsert(caller.groupId, command.request)
      : yield* answer(caller, command);
  }, Effect.mapError(unavailable));

  const list = Effect.fn("LanGroupJobRequests.list")(function* (groupId: LanGroupId) {
    const pending = yield* sql<{ readonly request: string }>`
      SELECT request FROM lan_group_job_requests
      WHERE group_id = ${groupId} AND status = 'pending'
    `;
    const settled = yield* sql<{ readonly request: string }>`
      SELECT request FROM lan_group_job_requests
      WHERE group_id = ${groupId} AND status != 'pending'
      ORDER BY updated_at DESC LIMIT ${SETTLED_SHOWN}
    `;
    const requests = yield* Effect.forEach([...pending, ...settled], (row) =>
      readRequest(row.request).pipe(Effect.orDie),
    );
    return requests.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, Effect.mapError(unavailable));

  const onHumanMessage = Effect.fn("LanGroupJobRequests.onHumanMessage")(
    function* (groupId: LanGroupId, message: LanGroupMessage) {
      if (message.author.type !== "member" || message.replyTo === null) return;
      const replied = yield* bus.getMessage(groupId, message.replyTo);
      if (replied?.card?.type !== "task-progress") return;
      const task = yield* board.getTask(groupId, replied.card.taskId);
      const runner = yield* runnerOf(groupId, task);
      if (runner === null) return;
      // Only while this round's AI is at work: a reply to a card of finished, failed or waiting
      // work stays in the chat, and starting it again goes through retry and the AI's rules.
      const stage = task.progress?.round === task.round ? task.progress.stage : null;
      if (task.archivedAt != null || (stage !== "started" && stage !== "pr-opened")) return;
      const jobId = lanGroupJobId(task.id, task.round);
      const name = yield* nameOf(groupId, message.author.memberId);
      if (name === null) return;
      yield* bus.publish(
        groupId,
        {
          type: "job.message",
          message: {
            jobId,
            messageId: message.id,
            from: { memberId: message.author.memberId, name },
            text: message.text,
            attachments: message.attachments ?? [],
          },
        },
        { to: runner },
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("LAN group reply to a task not passed to its AI", { cause }),
    ),
  );

  return LanGroupJobRequests.of({ handleCommand, list, onHumanMessage });
});
