import {
  LAN_GROUP_ATTACHMENT_MAX_BYTES,
  type LanGroupAssignee,
  type LanGroupCommand,
  type LanGroupCommandResult,
  type LanGroupCommandType,
  LanGroupError,
  type LanGroupId,
  type LanGroupJobId,
  type LanGroupMemberId,
  type LanGroupMention,
  type LanGroupSnapshot,
  LanGroupTaskId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import {
  LanGroupAiChat,
  LanGroupJobRequests,
  LanGroupJobs,
  LanGroupTaskChanges,
} from "../ports/LanGroupAi.ts";
import { LanGroupBoard } from "../ports/LanGroupBoard.ts";
import { safeFileName, storedMimeType } from "./attachmentFiles.ts";
import { LanGroupHostStore, type MemberState } from "./HostStore.ts";

const forbidden = (message: string) => new LanGroupError({ message, code: "forbidden" });
const invalid = (message: string) => new LanGroupError({ message, code: "invalid" });
const unauthorized = new LanGroupError({
  message: "This group does not know this member any more.",
  code: "unauthorized",
});

type Rule =
  | "any member"
  | "owner"
  | "owner, or the member itself"
  | "the task's person"
  | "the review's person"
  | "a desktop member, about its own AI"
  | "the machine running the job's AI"
  | "a desktop member, about its own task"
  | "a member for chat files; for screenshots a machine whose AI has work in progress";

/**
 * Who may send each command (design section 6). `member.remove` naming yourself is leaving the
 * group, which any member may do; the owner cannot leave the group it hosts.
 */
const PERMISSIONS: { readonly [Type in LanGroupCommandType]: Rule } = {
  "message.send": "any member",
  "read.mark": "any member",
  "draft.confirm": "owner",
  "draft.discard": "owner",
  "group.update": "owner",
  "invite.renew": "owner",
  "member.remove": "owner, or the member itself",
  "task.complete": "the task's person",
  "review.pass": "the review's person",
  "review.return": "the review's person",
  "ai.presence": "a desktop member, about its own AI",
  "job.decide": "the machine running the job's AI",
  "job.report": "the machine running the job's AI",
  "job-request.upsert": "the machine running the job's AI",
  "job.delegate": "the machine running the job's AI",
  "task-change.propose": "the machine running the job's AI",
  // The board and the request store check who may act on the task or request itself.
  "task.create": "any member",
  "task.assignToMyAi": "a desktop member, about its own task",
  "task.handToAi": "the task's person",
  "task.retry": "any member",
  "task.remove": "any member",
  "task.update": "any member",
  "task.delete": "any member",
  "task-change.answer": "any member",
  "job-request.answer": "any member",
  "attachment.upload":
    "a member for chat files; for screenshots a machine whose AI has work in progress",
};

// Commands whose writes are all this line's run in one transaction with their request id, so a
// retry after any failure finds either both or neither. Board and job commands run the other
// lines' own transactions and locks, which must not nest inside one of ours.
const OWN_WRITES: ReadonlySet<LanGroupCommandType> = new Set<LanGroupCommandType>([
  "message.send",
  "read.mark",
  "group.update",
  "invite.renew",
  "member.remove",
  "ai.presence",
  "attachment.upload",
]);

/** Groups whose command lock this fiber holds: a command leading to another never waits on itself. */
const HeldGroupLocks = Context.Reference<ReadonlySet<string>>(
  "t3/lanGroup/host/dispatch/HeldGroupLocks",
  { defaultValue: () => new Set() },
);

const mentionKey = (mention: LanGroupMention) =>
  mention.type === "group-ai" ? "group-ai" : `${mention.type}:${mention.memberId}`;

/** Whether the AI a task or job is for runs on the caller's machine (the host for the group AI). */
const runsAi = (caller: MemberState, assignee: LanGroupAssignee) =>
  assignee.type === "group-ai"
    ? caller.role === "owner"
    : assignee.type === "member-ai" && assignee.memberId === caller.memberId;

export interface LanGroupDispatcher {
  /** Runs one command as `caller`; a repeated request id answers with the first result. */
  readonly dispatch: (
    caller: MemberState,
    requestId: string,
    command: LanGroupCommand,
  ) => Effect.Effect<LanGroupCommandResult, LanGroupError>;
  readonly snapshot: (caller: MemberState) => Effect.Effect<LanGroupSnapshot, LanGroupError>;
}

/**
 * The host's command dispatch. Commands of a group run one at a time, member removal included,
 * and each checks its sender as the member is then. `inviteUrl` is the group port's current link
 * for a group, or null while the port is closed.
 */
export const makeDispatcher = Effect.fn("LanGroupHost.makeDispatcher")(function* (
  inviteUrl: (groupId: LanGroupId) => Effect.Effect<string | null, LanGroupError>,
) {
  const store = yield* LanGroupHostStore;
  const board = yield* LanGroupBoard;
  const jobs = yield* LanGroupJobs;
  const jobRequests = yield* LanGroupJobRequests;
  const taskChanges = yield* LanGroupTaskChanges;
  const aiChat = yield* LanGroupAiChat;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const locks = new Map<string, Semaphore.Semaphore>();

  const serialized = Effect.fn("LanGroupHost.serialized")(function* <A, E>(
    groupId: LanGroupId,
    effect: Effect.Effect<A, E>,
  ) {
    const held = yield* HeldGroupLocks;
    if (held.has(groupId)) return yield* effect;
    let lock = locks.get(groupId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(groupId, lock);
    }
    return yield* lock.withPermits(1)(
      effect.pipe(Effect.provideService(HeldGroupLocks, new Set([...held, groupId]))),
    );
  });

  const offerReady = (groupId: LanGroupId) =>
    jobs.offerReady(groupId).pipe(
      Effect.tapError((error) => Effect.logWarning("LAN group could not offer ready jobs", error)),
      Effect.ignore,
    );

  const requireOwner = Effect.fn("LanGroupHost.requireOwner")(function* (caller: MemberState) {
    if (caller.role !== "owner") return yield* forbidden("Only the group owner can do that.");
  });

  const requireAssignee = Effect.fn("LanGroupHost.requireAssignee")(function* (
    caller: MemberState,
    taskId: LanGroupTaskId,
    kind: "work" | "review",
  ) {
    const task = yield* board.getTask(caller.groupId, taskId);
    if (
      task.kind !== kind ||
      task.assignee.type !== "member" ||
      task.assignee.memberId !== caller.memberId
    ) {
      return yield* forbidden("Only the person this task is for can do that.");
    }
  });

  // A job id is `${taskId}#${round}`; the task says which AI, and so which machine, runs it.
  const requireAiRunner = Effect.fn("LanGroupHost.requireAiRunner")(function* (
    caller: MemberState,
    jobId: LanGroupJobId,
  ) {
    const hash = jobId.lastIndexOf("#");
    if (hash <= 0) return yield* invalid("That is not a job of this group.");
    const task = yield* board.getTask(caller.groupId, LanGroupTaskId.make(jobId.slice(0, hash)));
    if (!runsAi(caller, task.assignee)) {
      return yield* forbidden("Only the machine running this AI can answer for its job.");
    }
  });

  const requireWorkInProgress = Effect.fn("LanGroupHost.requireWorkInProgress")(function* (
    caller: MemberState,
  ) {
    const { tasks } = yield* board.snapshot(caller.groupId);
    if (!tasks.some((task) => task.column === "doing" && runsAi(caller, task.assignee))) {
      return yield* forbidden("Only a machine whose AI has work in progress can upload.");
    }
  });

  const authorize = Effect.fn("LanGroupHost.authorize")(function* (
    caller: MemberState,
    command: LanGroupCommand,
  ) {
    const rule = PERMISSIONS[command.type];
    switch (rule) {
      case "any member":
        return;
      case "owner":
        return yield* requireOwner(caller);
      case "owner, or the member itself":
        if (command.type === "member.remove" && command.memberId === caller.memberId) return;
        return yield* requireOwner(caller);
      case "the task's person":
      case "the review's person":
        if (
          command.type !== "task.complete" &&
          command.type !== "task.handToAi" &&
          command.type !== "review.pass" &&
          command.type !== "review.return"
        ) {
          return;
        }
        return yield* requireAssignee(
          caller,
          command.taskId,
          rule === "the task's person" ? "work" : "review",
        );
      case "a desktop member, about its own AI":
        if (caller.client !== "desktop") return yield* forbidden("A browser runs no AI.");
        return;
      case "the machine running the job's AI":
        switch (command.type) {
          case "job.decide":
            return yield* requireAiRunner(caller, command.jobId);
          case "job.report":
            return yield* requireAiRunner(caller, command.report.jobId);
          case "job-request.upsert":
            return yield* requireAiRunner(caller, command.request.jobId);
          case "job.delegate":
          case "task-change.propose":
            return yield* requireAiRunner(caller, command.parentJobId);
        }
        return;
      case "a desktop member, about its own task":
        if (caller.client !== "desktop") return yield* forbidden("A browser runs no AI.");
        if (command.type !== "task.assignToMyAi") return;
        return yield* requireAssignee(caller, command.taskId, "work");
      case "a member for chat files; for screenshots a machine whose AI has work in progress":
        if (command.type === "attachment.upload" && command.purpose === "message") return;
        return yield* requireWorkInProgress(caller);
    }
  });

  const requireMembers = Effect.fn("LanGroupHost.requireMembers")(function* (
    groupId: LanGroupId,
    memberIds: ReadonlyArray<LanGroupMemberId>,
  ) {
    const members = new Set((yield* store.bus.listMembers(groupId)).map((member) => member.id));
    if (memberIds.some((memberId) => !members.has(memberId))) {
      return yield* invalid("That names someone who is not in the group.");
    }
  });

  /** Runs an authorized command; `followUp` runs once its writes are committed. */
  const execute = Effect.fn("LanGroupHost.execute")(function* (
    caller: MemberState,
    command: LanGroupCommand,
  ): Effect.fn.Return<
    { readonly result: LanGroupCommandResult; readonly followUp?: Effect.Effect<void> },
    LanGroupError
  > {
    const { groupId, memberId } = caller;
    const isOwner = caller.role === "owner";
    switch (command.type) {
      case "message.send": {
        const mentions = [
          ...new Map(command.mentions.map((mention) => [mentionKey(mention), mention])).values(),
        ];
        yield* requireMembers(
          groupId,
          mentions.flatMap((mention) => (mention.type === "group-ai" ? [] : [mention.memberId])),
        );
        if (command.replyTo !== null && !(yield* store.messageExists(groupId, command.replyTo))) {
          return yield* invalid("The message this replies to is not in the group.");
        }
        const attachmentIds = command.attachmentIds ?? [];
        if (command.text === "" && attachmentIds.length === 0) {
          return yield* invalid("A message needs some text or a file.");
        }
        if (new Set(attachmentIds).size !== attachmentIds.length) {
          return yield* invalid("The same file is attached twice.");
        }
        // Checked and bound in this command's transaction, so a file goes out with one message.
        const attachments = yield* store.stagedAttachments(groupId, memberId, attachmentIds);
        const mentioned = new Set(mentions.map(mentionKey));
        const mentionSpans = (command.mentionSpans ?? []).filter(
          (span) =>
            span.start < span.end &&
            span.end <= command.text.length &&
            mentioned.has(mentionKey(span.mention)),
        );
        const message = yield* store.bus.postMessage(groupId, {
          author: { type: "member", memberId },
          text: command.text,
          mentions,
          replyTo: command.replyTo,
          attachments,
          mentionSpans,
        });
        yield* store.bindAttachments(groupId, message.id, attachmentIds);
        // Only people's messages reach the AI, so AI messages never wake an AI.
        return {
          result: { messageId: message.id },
          followUp: Effect.andThen(
            aiChat.onHumanMessage(groupId, message, command.workPlan),
            jobRequests.onHumanMessage(groupId, message),
          ),
        };
      }
      case "read.mark":
        yield* store.markRead(groupId, memberId, command.seq);
        return { result: {} };
      case "task.create": {
        const attachmentIds = command.attachmentIds ?? [];
        if (new Set(attachmentIds).size !== attachmentIds.length) {
          return yield* invalid("The same file is attached twice.");
        }
        // Like a message: only the caller's own files waiting to be sent, then bound to the task.
        yield* store.stagedAttachments(groupId, memberId, attachmentIds);
        const result = yield* board.handleCommand({ groupId, memberId, isOwner }, command);
        const taskId = result.taskIds?.[0];
        if (taskId !== undefined) yield* store.bindAttachments(groupId, taskId, attachmentIds);
        return { result };
      }
      case "draft.confirm":
      case "draft.discard":
      case "task.complete":
      case "review.pass":
      case "review.return":
      case "task.assignToMyAi":
      case "task.handToAi":
      case "task.retry":
      case "task.remove":
      case "job.delegate":
        return { result: yield* board.handleCommand({ groupId, memberId, isOwner }, command) };
      case "job-request.upsert":
      case "job-request.answer":
        return { result: yield* jobRequests.handleCommand({ groupId, memberId }, command) };
      case "task.update":
      case "task.delete":
      case "task-change.propose":
      case "task-change.answer":
        return {
          result: yield* taskChanges.handleCommand({ groupId, memberId, isOwner }, command),
        };
      case "group.update": {
        if (command.directCommanders !== undefined) {
          yield* requireMembers(groupId, command.directCommanders);
        }
        if (command.groupAiTrustedDispatchers !== undefined) {
          yield* requireMembers(groupId, command.groupAiTrustedDispatchers);
        }
        const projectId = command.groupAiProjectId;
        // Members see the project's name; its id stays on the host.
        const project =
          projectId === undefined || projectId === null
            ? Option.none()
            : yield* projects.get(projectId).pipe(
                Effect.mapError(
                  () =>
                    new LanGroupError({
                      message: "Could not read the project.",
                      code: "unavailable",
                    }),
                ),
              );
        if (projectId !== undefined && projectId !== null && Option.isNone(project)) {
          return yield* invalid("That project is not on this machine.");
        }
        yield* store.updateGroup(groupId, {
          ...(command.name === undefined ? {} : { name: command.name }),
          ...(projectId === undefined
            ? {}
            : {
                groupAiProject: {
                  id: projectId,
                  label: Option.isSome(project) ? project.value.title : null,
                },
              }),
          ...(command.directCommanders === undefined
            ? {}
            : { directCommanders: command.directCommanders }),
          groupAi: {
            ...(command.groupAiModel === undefined ? {} : { modelSelection: command.groupAiModel }),
            ...(command.groupAiTrustedDispatchers === undefined
              ? {}
              : { trustedDispatchers: command.groupAiTrustedDispatchers }),
            ...(command.groupAiRequesterMayApprove === undefined
              ? {}
              : { requesterMayApprove: command.groupAiRequesterMayApprove }),
          },
        });
        return { result: {} };
      }
      case "invite.renew": {
        yield* store.renewInvite(groupId);
        const url = yield* inviteUrl(groupId);
        return { result: url === null ? {} : { inviteUrl: url } };
      }
      case "member.remove": {
        if (command.memberId === memberId) {
          if (isOwner) return yield* invalid("The owner cannot leave a group it hosts.");
          yield* store.removeMember(groupId, memberId, "left");
          return { result: {} };
        }
        const target = yield* store.member(groupId, command.memberId);
        if (target === null || target.removed) return yield* invalid("No such member.");
        if (target.role === "owner") return yield* invalid("The owner cannot be removed.");
        yield* store.removeMember(groupId, command.memberId, "removed");
        return { result: {} };
      }
      case "ai.presence":
        yield* store.setAiPresence(groupId, memberId, command.offered, command.status);
        return { result: {} };
      case "job.decide":
      case "job.report":
        return { result: yield* jobs.handleCommand({ groupId, memberId }, command) };
      case "attachment.upload": {
        const data = Base64.decode(command.base64);
        if (Result.isFailure(data)) return yield* invalid("The attachment is not valid base64.");
        if (data.success.byteLength > LAN_GROUP_ATTACHMENT_MAX_BYTES) {
          return yield* invalid(
            `The file is larger than ${LAN_GROUP_ATTACHMENT_MAX_BYTES / (1024 * 1024)} MiB.`,
          );
        }
        // The type comes from the bytes, so a file named .png that is not one never shows inline.
        const attachmentId = yield* store.putAttachment(groupId, memberId, {
          name: safeFileName(command.name),
          mimeType: storedMimeType(command.mimeType, data.success),
          data: data.success,
          purpose: command.purpose ?? "screenshot",
        });
        return { result: { attachmentId } };
      }
    }
  });

  const dispatch = Effect.fn("LanGroupHost.dispatch")(function* (
    caller: MemberState,
    requestId: string,
    command: LanGroupCommand,
  ) {
    const { groupId, memberId } = caller;
    // Once it holds the lock a command runs to the end, so a dropped client leaves no half.
    const { result, followUp } = yield* serialized(
      groupId,
      Effect.uninterruptible(
        Effect.gen(function* () {
          // Removal takes the same lock, so this is the member as it is when the command runs.
          const current = yield* store.member(groupId, memberId);
          if (
            current === null ||
            current.removed ||
            current.credentialVersion !== caller.credentialVersion
          ) {
            return yield* unauthorized;
          }
          const saved = yield* store.findRequest(groupId, memberId, requestId);
          if (saved !== null) return { result: saved };
          yield* authorize(current, command);
          const run = execute(current, command).pipe(
            Effect.tap(({ result: done }) => store.saveRequest(groupId, memberId, requestId, done)),
          );
          return OWN_WRITES.has(command.type)
            ? yield* sql.withTransaction(run).pipe(
                Effect.catchTags({
                  SqlError: () =>
                    Effect.fail(
                      new LanGroupError({
                        message: "Could not save the command.",
                        code: "unavailable",
                      }),
                    ),
                }),
              )
            : yield* run;
        }),
      ),
    ).pipe(
      // After every command something may have become ready for an AI.
      Effect.ensuring(Effect.forkIn(offerReady(groupId), scope)),
    );
    // Outside the lock and any transaction, so what it starts can send commands of its own.
    if (followUp !== undefined) yield* Effect.forkIn(followUp, scope);
    return result;
  });

  const snapshot = Effect.fn("LanGroupHost.snapshot")(function* (caller: MemberState) {
    const view = yield* store.view(caller.groupId, caller.memberId);
    const { tasks, drafts } = yield* board.snapshot(caller.groupId);
    const jobRequestList = yield* jobRequests.list(caller.groupId);
    const taskChangeList = yield* taskChanges.list(caller.groupId);
    return {
      group: view.group,
      me: caller.memberId,
      members: view.members,
      messages: view.messages,
      tasks,
      drafts,
      jobRequests: jobRequestList,
      taskChanges: taskChangeList,
      lastSeq: view.lastSeq,
      readSeq: view.readSeq,
      inviteUrl: caller.role === "owner" ? yield* inviteUrl(caller.groupId) : null,
    } satisfies LanGroupSnapshot;
  });

  return { dispatch, snapshot } satisfies LanGroupDispatcher;
});
