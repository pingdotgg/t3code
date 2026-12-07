import {
  LAN_GROUP_TASK_CHANGE_PROPOSALS_MAX,
  LanGroupError,
  LanGroupMessageId,
  LanGroupTaskChangeId,
  LanGroupTaskChangeProposal,
  LanGroupTaskId,
  type LanGroupCommandResult,
  type LanGroupId,
  type LanGroupTaskChange,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type LanGroupTaskChangeCommand, LanGroupTaskChanges } from "../ports/LanGroupAi.ts";
import { LanGroupBoard, type LanGroupBoardCaller } from "../ports/LanGroupBoard.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { ensureLanGroupAiSchema } from "./aiSchema.ts";

const ProposalJson = Schema.fromJsonString(LanGroupTaskChangeProposal);
const readProposal = Schema.decodeEffect(ProposalJson);
const writeProposal = Schema.encodeEffect(ProposalJson);

/** Settled proposals the snapshot still shows, newest first, besides every pending one. */
const SETTLED_SHOWN = 50;

const isLanGroupError = Schema.is(LanGroupError);
const unavailable = (cause: unknown) =>
  isLanGroupError(cause)
    ? cause
    : new LanGroupError({
        message: "The group's task changes could not be read.",
        code: "unavailable",
      });
const refuse = (code: "conflict" | "invalid" | "forbidden" | "not-found", message: string) =>
  new LanGroupError({ message, code });

/** Why the board would not make a change: it becomes the proposal's stale reason. */
const RULE_CODES: ReadonlySet<string> = new Set(["conflict", "invalid", "forbidden", "not-found"]);

/** What the proposing AI is told in its thread once a person settled its proposal. */
function settledNote(proposal: LanGroupTaskChangeProposal): string {
  const title = `"${proposal.before.title}"`;
  const what =
    proposal.change.kind === "delete"
      ? `deleting the task ${title}`
      : `your change to the task ${title}`;
  switch (proposal.status) {
    case "approved":
      return proposal.change.kind === "delete"
        ? `Agreed to ${what}. It is off the group board.`
        : `Agreed to ${what}. The task now reads as you proposed.`;
    case "declined":
      return `Declined ${what}.${proposal.declineReason === null ? "" : ` Reason: ${proposal.declineReason}`}`;
    case "stale":
      return `Agreed to ${what}, but it could not be made: ${proposal.staleReason ?? ""}`;
    case "pending":
      return "";
  }
}

/**
 * Host: people change and delete tasks, and AIs at work propose changes that the task's
 * requester or the group owner agrees to. Every change is made through the offers, which check
 * the board's rules as that person and withdraw an offer the change replaces.
 */
export const makeTaskChanges = Effect.fn("LanGroupTaskChanges.make")(function* (offers: {
  readonly changeTask: (
    caller: LanGroupBoardCaller,
    taskId: LanGroupTaskId,
    change: LanGroupTaskChange,
  ) => Effect.Effect<unknown, LanGroupError>;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureLanGroupAiSchema.pipe(Effect.orDie);
  const bus = yield* LanGroupBus;
  const board = yield* LanGroupBoard;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const getStored = (groupId: LanGroupId, proposalId: string) =>
    sql<{ readonly proposal: string }>`
      SELECT proposal FROM lan_group_task_changes
      WHERE group_id = ${groupId} AND proposal_id = ${proposalId}
    `.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined
          ? Effect.succeed(null)
          : readProposal(rows[0].proposal).pipe(Effect.orDie),
      ),
    );

  const save = Effect.fn("LanGroupTaskChanges.save")(function* (
    groupId: LanGroupId,
    proposal: LanGroupTaskChangeProposal,
  ) {
    yield* sql`
      INSERT INTO lan_group_task_changes
        (group_id, proposal_id, job_id, proposal, status, updated_at)
      VALUES (${groupId}, ${proposal.id}, ${proposal.jobId},
        ${yield* writeProposal(proposal).pipe(Effect.orDie)}, ${proposal.status},
        ${proposal.updatedAt})
      ON CONFLICT (group_id, proposal_id) DO UPDATE SET
        proposal = excluded.proposal, status = excluded.status, updated_at = excluded.updated_at
    `;
    yield* bus.publish(groupId, { type: "task-change.upserted", proposal });
  });

  const propose = Effect.fn("LanGroupTaskChanges.propose")(function* (
    groupId: LanGroupId,
    command: Extract<LanGroupTaskChangeCommand, { readonly type: "task-change.propose" }>,
  ) {
    const id = LanGroupTaskChangeId.make(`${command.parentJobId}/${command.callId}`);
    if ((yield* getStored(groupId, id)) !== null) {
      return { proposalId: id } satisfies LanGroupCommandResult;
    }
    // The dispatcher checked the caller runs this job's AI; it must be running now, too.
    const hash = command.parentJobId.lastIndexOf("#");
    const parent = yield* board.getTask(
      groupId,
      LanGroupTaskId.make(command.parentJobId.slice(0, hash)),
    );
    const ai = parent.assignee;
    const stage = parent.progress?.round === parent.round ? parent.progress.stage : null;
    if (
      ai.type === "member" ||
      parent.archivedAt != null ||
      `${parent.round}` !== command.parentJobId.slice(hash + 1) ||
      (stage !== "started" && stage !== "pr-opened")
    ) {
      return yield* refuse(
        "conflict",
        "Only an AI's job that is running can propose task changes.",
      );
    }
    const filed = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM lan_group_task_changes
      WHERE group_id = ${groupId} AND job_id = ${command.parentJobId}
    `;
    if ((filed[0]?.count ?? 0) >= LAN_GROUP_TASK_CHANGE_PROPOSALS_MAX) {
      return yield* refuse(
        "conflict",
        `One job may propose at most ${LAN_GROUP_TASK_CHANGE_PROPOSALS_MAX} task changes, and this one already did.`,
      );
    }
    const task = yield* board.getTask(groupId, command.taskId);
    if (task.archivedAt != null) {
      return yield* refuse("conflict", "That task was taken off the board.");
    }
    if (task.column !== "todo") {
      return yield* refuse(
        "conflict",
        "That task has started or is done. Only a task that has not started, or whose AI failed, can change.",
      );
    }
    if (
      command.change.kind === "update" &&
      Object.values(command.change.fields).every((value) => value === undefined)
    ) {
      return yield* refuse("invalid", "Say what to change on the task.");
    }
    const owner = yield* bus.ownerMemberId(groupId);
    const at = yield* now;
    const proposal: LanGroupTaskChangeProposal = {
      id,
      jobId: command.parentJobId,
      proposedBy: ai,
      taskId: task.id,
      change: command.change,
      before: {
        title: task.title,
        details: task.details,
        acceptanceCriteria: task.acceptanceCriteria,
        assignee: task.assignee,
      },
      reason: command.reason,
      deciders: [...new Set([task.requestedBy, owner])],
      status: "pending",
      resolvedBy: null,
      declineReason: null,
      staleReason: null,
      createdAt: at,
      updatedAt: at,
    };
    yield* save(groupId, proposal);
    yield* bus.postMessage(groupId, {
      author: ai,
      text: "",
      card: { type: "task-change", proposalId: id },
    });
    return { proposalId: id } satisfies LanGroupCommandResult;
  });

  /**
   * What the fields a proposal touches say now, when someone changed them since it was made (a
   * deletion touches them all); null when they are as the proposal saw them.
   */
  const changedSince = Effect.fn("LanGroupTaskChanges.changedSince")(function* (
    groupId: LanGroupId,
    proposal: LanGroupTaskChangeProposal,
  ) {
    const task = yield* board.getTask(groupId, proposal.taskId);
    const keys = (["title", "details", "acceptanceCriteria", "assignee"] as const).filter(
      (key) => proposal.change.kind === "delete" || proposal.change.fields[key] !== undefined,
    );
    const moved = keys.filter(
      (key) => JSON.stringify(task[key]) !== JSON.stringify(proposal.before[key]),
    );
    if (moved.length === 0) return null;
    return moved.map((key) => `${key} ${JSON.stringify(task[key])}`).join(", ");
  });

  const answer = Effect.fn("LanGroupTaskChanges.answer")(function* (
    caller: LanGroupBoardCaller,
    command: Extract<LanGroupTaskChangeCommand, { readonly type: "task-change.answer" }>,
  ) {
    const { groupId, memberId } = caller;
    const proposal = yield* getStored(groupId, command.proposalId);
    if (proposal === null) {
      return yield* refuse("not-found", "This proposal is no longer here.");
    }
    if (proposal.status !== "pending") {
      return yield* refuse("conflict", "This proposal was already settled.");
    }
    if (!proposal.deciders.includes(memberId)) {
      return yield* refuse(
        "forbidden",
        "Only the person who asked for the task or the group owner can settle this.",
      );
    }
    const settledAt = { resolvedBy: memberId, updatedAt: yield* now };
    const moved = command.decision === "approve" ? yield* changedSince(groupId, proposal) : null;
    let settled: LanGroupTaskChangeProposal;
    if (command.decision === "decline") {
      const reason = command.reason?.trim() ?? "";
      settled = {
        ...proposal,
        ...settledAt,
        status: "declined",
        declineReason: reason === "" ? null : reason,
      };
    } else if (moved !== null) {
      // Someone changed what it touches meanwhile: agreeing to the card must not undo that.
      settled = {
        ...proposal,
        ...settledAt,
        status: "stale",
        staleReason: `The task was changed after the AI proposed this, so it was not made. It now reads: ${moved}.`,
      };
    } else {
      // Made as the person who agreed, by the rules as they are now.
      const made = yield* offers
        .changeTask(caller, proposal.taskId, proposal.change)
        .pipe(Effect.result);
      if (made._tag === "Failure" && !RULE_CODES.has(made.failure.code ?? "")) {
        return yield* made.failure;
      }
      settled =
        made._tag === "Failure"
          ? { ...proposal, ...settledAt, status: "stale", staleReason: made.failure.message }
          : { ...proposal, ...settledAt, status: "approved" };
    }
    yield* save(groupId, settled);
    const owner = yield* bus.ownerMemberId(groupId);
    const runner = proposal.proposedBy.type === "group-ai" ? owner : proposal.proposedBy.memberId;
    const name =
      (yield* bus.listMembers(groupId)).find((member) => member.id === memberId)?.name ??
      "A former member";
    yield* bus.publish(
      groupId,
      {
        type: "job.message",
        message: {
          jobId: proposal.jobId,
          messageId: LanGroupMessageId.make(`${proposal.id}/settled`),
          from: { memberId, name },
          text: settledNote(settled),
          attachments: [],
        },
      },
      { to: runner },
    );
    return {} satisfies LanGroupCommandResult;
  });

  const handleCommand = Effect.fn("LanGroupTaskChanges.handleCommand")(function* (
    caller: LanGroupBoardCaller,
    command: LanGroupTaskChangeCommand,
  ) {
    switch (command.type) {
      case "task.update": {
        const { type: _type, taskId, ...fields } = command;
        yield* offers.changeTask(caller, taskId, { kind: "update", fields });
        return {} satisfies LanGroupCommandResult;
      }
      case "task.delete":
        yield* offers.changeTask(caller, command.taskId, { kind: "delete" });
        return {} satisfies LanGroupCommandResult;
      case "task-change.propose":
        // The dispatcher let only the machine running the job's AI send it.
        return yield* propose(caller.groupId, command);
      case "task-change.answer":
        return yield* answer(caller, command);
    }
  }, Effect.mapError(unavailable));

  const list = Effect.fn("LanGroupTaskChanges.list")(function* (groupId: LanGroupId) {
    const pending = yield* sql<{ readonly proposal: string }>`
      SELECT proposal FROM lan_group_task_changes
      WHERE group_id = ${groupId} AND status = 'pending'
    `;
    const settled = yield* sql<{ readonly proposal: string }>`
      SELECT proposal FROM lan_group_task_changes
      WHERE group_id = ${groupId} AND status != 'pending'
      ORDER BY updated_at DESC LIMIT ${SETTLED_SHOWN}
    `;
    const proposals = yield* Effect.forEach([...pending, ...settled], (row) =>
      readProposal(row.proposal).pipe(Effect.orDie),
    );
    return proposals.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, Effect.mapError(unavailable));

  return LanGroupTaskChanges.of({ handleCommand, list });
});
