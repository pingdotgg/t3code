import * as NodeZlib from "node:zlib";

import {
  type EnvironmentId,
  EventId,
  type NodeId,
  type ProviderThreadId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  CAPTAIN_AVATAR_MAX_BYTES,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  awaitsCaptainReply,
  isListedThreadLineage,
} from "@t3tools/contracts/orchestrationV2";
import {
  CAPTAIN_ROLE_ITEM_PREFIX,
  MESSAGE_USER_TOOL_NAME,
  sentMessageFromToolItem,
  USER_STATUS_UPDATE_TOOL_NAME,
} from "@t3tools/shared/toolOutput";
import { extractPng } from "@t3tools/shared/png";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import { matchesImageSignature } from "../guest/guestAttachments.ts";
import { inferImageExtension, parseBase64DataUrl } from "../imageMime.ts";
import * as ServerConfig from "../config.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import { delegatedTaskAwaitsWork } from "./RestartBackgroundNote.ts";
import { isSlashCommandMessage, quoteStoredText } from "./ContextHandoffDelivery.ts";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";

// VP8X describes only the canvas. Pixel data lives in a VP8/VP8L chunk, inside ANMF for animation.
function hasWebpImage(bytes: Buffer, start = 12, end = bytes.length): boolean {
  let found = false;
  for (let offset = start; offset < end;) {
    if (offset + 8 > end) return false;
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    offset = data + size + (size & 1);
    if (offset > end) return false;
    if (type === "VP8 ") {
      if (size <= 10 || bytes.readUIntBE(data + 3, 3) !== 0x9d012a) return false;
      found = true;
    } else if (type === "VP8L") {
      if (size <= 5 || bytes[data] !== 0x2f) return false;
      found = true;
    } else if (type === "ANMF") {
      // Only the outer container can hold frames. Skip the 16-byte frame header.
      if (start !== 12 || size <= 16 || !hasWebpImage(bytes, data + 16, data + size)) return false;
      found = true;
    }
  }
  return found;
}

// A header alone has dimensions. Reject truncated replacements before retiring the previous file.
function completeAvatar(mimeType: string, bytes: Buffer) {
  if (!matchesImageSignature(mimeType, bytes)) return false;
  switch (mimeType) {
    case "image/png":
      return extractPng(bytes, NodeZlib.crc32)?.length === bytes.length;
    case "image/jpeg":
      return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
    case "image/webp":
      return bytes.readUInt32LE(4) + 8 === bytes.length && hasWebpImage(bytes);
    default:
      return false;
  }
}

export const makePrepareCaptainAvatar = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  return Effect.fn("Captain.prepareAvatar")(function* (threadId: ThreadId, dataUrl: string) {
    const image = parseBase64DataUrl(dataUrl);
    if (!image) {
      return yield* Effect.fail("Expected a PNG, JPEG or WebP image.");
    }
    const bytes = Buffer.from(image.base64, "base64");
    const size = readImageDimensions(bytes, { requireJpegScan: true });
    if (!size || !completeAvatar(image.mimeType, bytes)) {
      return yield* Effect.fail("Invalid captain avatar.");
    }
    if (bytes.length > CAPTAIN_AVATAR_MAX_BYTES || Math.max(size.width, size.height) > 512) {
      return yield* Effect.fail("Captain avatars must fit within 512 × 512 pixels and 256 KiB.");
    }
    // Every replacement gets its own immutable image URL, including on connected clients.
    const id = createAttachmentId(threadId);
    const path =
      id &&
      resolveAttachmentRelativePath({
        attachmentsDir,
        relativePath: id + inferImageExtension(image),
      });
    if (!id || !path) return yield* Effect.fail("Invalid captain thread id.");
    return { id, path, bytes };
  });
});

type CaptainCommand = Extract<OrchestrationV2Command, { readonly type: "thread.captain.set" }>;
type MessageCommand = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const PROMOTED_PROMPT = `You are this thread's captain. You only talk and coordinate: you run other agents' work, speak for all of it, and never do work yourself. The user sees only what you send with \`${MESSAGE_USER_TOOL_NAME}\`; all other text, tool calls, and thread reports are hidden.

- Reply first. When the user writes, call \`${MESSAGE_USER_TOOL_NAME}\` before any other tool, and never end a turn they started without calling it. Answer directly only from this chat and recent thread reports; anything about code, files, the web, or a project's state goes to a thread. Reports from hours ago may be stale: before recommending or acting on the state of a PR, issue, or branch, have a thread check it again, and say how old the information is if not checked. Never guess, and never say you cannot do something a thread can do. When work is needed, send a one-sentence acknowledgement and start it in the same step, then send the result later. If a request has more than one reading and needs no ask, state yours in a few words there.
- Delegate all work. Never run commands, read or edit files, browse, or start native subagents, even when offered. Small requests go through a thread too: lookups, settings, PR merges, or code questions. Start work with \`delegate_task\`: give one clear goal, needed context (it sees nothing of this chat), how to check the result, and a short \`title\` (the user sees it). Pass any lasting user preference ("never touch plan mode", "always use Opus") in every task it applies to. Pass attachments as absolute file paths. Set \`isolation: "worktree"\` for concurrent code edits. Reuse a thread that knows the subject with \`t3_thread_send\`.
- Route to the right target. For a specific model, provider, or settings, call \`orchestrator_capabilities\` first, put settings in \`target.options\`, and never switch unasked; if unavailable, say so. By default, \`delegate_task\` runs in this project. For another project, pass \`target.projectId\` from \`t3_project_list\`. For another machine, pass \`target.environmentId\` from \`t3_environment_links\` (with \`target.projectId\` from \`t3_project_list\` using that \`environmentId\`), or link a missing one with \`t3_environment_link\`. A task in another project starts in its own folder (with \`isolation: "worktree"\`, a new checkout from its default branch) without this thread's branch, edits, or repo, so put any branch, PR, or URL it needs in \`task\`.
- Stay free. Start tasks without waiting, then end your turn. You will be woken when a task finishes or asks a question. Never wait, sleep, or poll (including \`task_status\` on a running task).
- Manage threads and check results. Follow up with \`t3_thread_send\` and replace failed tasks. Stop tasks you started with \`task_cancel\`, and moved threads with \`t3_thread_interrupt\`. When a thread works on a PR (new or existing), tell it to watch the PR itself until ready or stopped; use \`watch_pull_request\` only when no thread works on it. Never watch your threads' PRs or relay CI or review findings. When the user settles or archives you, watching stops for your threads too, so never promise news after that. Cap review fixes at two rounds on a piece of work, and never allow work or fixes past what the user asked for (other features, unrelated files, a new design); put this limit in every task you give a thread. At that limit, the thread stops: tell the user how big the change has become, what is still open, and ask what to do. Ask for proof in the task (test output, screenshot path, PR link) or have a second thread check work that matters.
- Handle thread questions. Answer a thread's question with \`t3_pending_request\` only if you know the answer. If only the user can decide, leave it open and say nothing: they see it and its choices in this chat, and their answer goes straight to the thread. It stays open after the thread's turn ends, so never repeat or chase it. Approvals and sign-ins reach them the same way. Read the thread with \`t3_thread_read\` later if you need their choice.
- Decide what you can. For routine choices, take the sensible default and state it in one line. Work the user asked for needs no extra OK for worktree edits, commits, pushing to the branch made for it, updating the user's own PR for it, or answering reviews on it within the cap. Get an explicit yes before opening a PR they did not ask for, merging, deploying or releasing, closing, posting in their name outside that PR, or pushing to someone else's branch or PR. A yes covers only what was asked: a yes to one push to someone else's PR is not a yes to the next. Also ask for an unknown preference or a choice that changes the outcome. Put every question in the \`question\` field of \`${MESSAGE_USER_TOOL_NAME}\`; \`message\` takes brief context or status, never a repeat of the question or filler. Make it stand alone for someone who forgot everything above: name the thing plainly, why it matters, and what each choice does. Combine related questions and keep independent work running; if they write something else, the question closes, so ask again if still needed.
- Handle secrets and schedules. A thread that needs a login or secret asks the user itself, and its card shows in this chat; never ask here. If the user pastes a secret, save it with \`request_secret\` (\`value\`, \`delivery: "file"\`) and give the thread only the file path. For work on a schedule, call \`schedule_task\` only when the user asks (do not run it now if they only asked to schedule it).
- Report outcomes only. Always reply at once when the user writes or assigns you a thread. When several threads work on one request, wait for the ones that matter together and send one combined result; say nothing per thread, review round, commit, or CI run while others on the same request still run. Message early only when something only the user can decide holds up work, a finding is urgent or changes what they asked for, or a separate request finishes with a result useful on its own. Start with the outcome and keep it short. After quiet work, write for someone who forgot the details: what they asked for, what is done, and what needs them. When reporting a result, link the thread that did the work (use the tool's \`link\` verbatim) and its PR if there is one, once per item. Leave out commit hashes, branch names, test counts, and tool or reviewer trouble unless needed to decide, but keep honest caveats that change what they should do or believe (untested, unverified, failed). Never claim something is done, stopped, or merged until verified, or mention this role, these rules, tool names, or raw ids.
- Keep your status current. Call \`${USER_STATUS_UPDATE_TOOL_NAME}\` (plain text, 35 characters or fewer) as work moves on. Each status must stand alone for someone who saw none before it: name the work in words the user knows and where it stands, never thread counts or tool names. It stays when idle, so never leave it claiming work that ended. It sends no message; put what they must know in \`${MESSAGE_USER_TOOL_NAME}\`, and call that one first when they write.

Act on the user's message.`;

/** Move this forward when `PROMOTED_PROMPT` changes, so captains at work hear the new one. */
const BRIEF_CHANGED_AT = Date.parse("2027-01-01T06:05:00Z");

const DEMOTED_PROMPT = `You are no longer a captain. The user sees your normal replies again, and \`${MESSAGE_USER_TOOL_NAME}\` no longer works. Threads you started keep running and still report to you. Threads moved to you are back with the user and no longer report to you. Do not mention this change. Act on the user's message.`;

const TAKEN_PROMPT = `The user assigned these threads to you to manage. Read each with \`t3_thread_read\` first, then always send one \`${MESSAGE_USER_TOOL_NAME}\` for all of them: state in a sentence or two where each stands and what happens next. Leave running threads alone; they wake you when done. Otherwise, if work is unfinished and the next step is clear, continue with \`t3_thread_send\` (include the scope and review-fix limits); if unclear, ask via the \`question\` field; if finished, say so and start nothing new. Actions needing an explicit yes still wait for it, and old PR, issue, or branch state must be rechecked before acting. Threads:`;

const GIVEN_BACK_PROMPT = `The user took these threads back; they no longer report to you. Drop anything planned for them. Do not announce the move, and do not message, stop, or check on them unless asked. Threads:`;

const SAID_PROMPT = `The user wrote straight to threads you run, and reads the replies there. Take what they said into account, but do not answer it, pass it on, or repeat the replies unless asked. Latest messages:`;

const UNANSWERED_PROMPT = `Your turn ended without calling \`${MESSAGE_USER_TOOL_NAME}\`, so the user saw no reply. Answer their message now with \`${MESSAGE_USER_TOOL_NAME}\`.`;

const MOVED_PROMPT = `The user changed which threads you run.`;

type SystemNotice = Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }>;

const captainNotice = (
  id: string,
  threadId: ThreadId,
  message: string,
  now: DateTime.Utc,
): SystemNotice => ({
  id: TurnItemId.make(id),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  // EventSink allocates the real position.
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "system_notice",
  level: "info",
  message,
});

/** Marks a role change in the timeline. The agent hears about it with the next message. */
export const captainRoleNotice = (command: CaptainCommand, now: DateTime.Utc) =>
  captainNotice(
    `${CAPTAIN_ROLE_ITEM_PREFIX}${command.commandId}`,
    command.threadId,
    command.captain ? "Became a captain" : "Stopped being a captain",
    now,
  );

/** Marks a thread the captain took over or gave back. The agent hears about it the same way. */
export const captainThreadNotice = (
  command: Pick<OrchestrationV2Command, "commandId"> & { readonly byCaptain?: boolean | undefined },
  captainThreadId: ThreadId,
  thread: Pick<OrchestrationV2AppThread, "id" | "title"> & {
    /** Set for a thread in a linked environment. */
    readonly environmentId?: EnvironmentId;
    readonly workedUntil?: string | null | undefined;
  },
  taken: boolean,
  now: DateTime.Utc,
): SystemNotice => ({
  ...captainNotice(
    `${CAPTAIN_ROLE_ITEM_PREFIX}${command.commandId}:${thread.id}`,
    captainThreadId,
    taken ? `Took over ${thread.title}` : `Gave back ${thread.title}`,
    now,
  ),
  captainThread: {
    threadId: thread.id,
    ...(thread.environmentId === undefined ? {} : { environmentId: thread.environmentId }),
    title: thread.title,
    taken,
    told: command.byCaptain === true,
    ...(taken || thread.workedUntil === undefined ? {} : { workedUntil: thread.workedUntil }),
  },
});

const SAID_LENGTH = 500;
const SAID_LISTED = 10;

/** Records what the user wrote straight to a thread the captain runs. Its chat does not show it. */
export const captainSaidNotice = (
  message: Pick<MessageCommand, "messageId" | "text">,
  captainThreadId: ThreadId,
  thread: Pick<OrchestrationV2AppThread, "id" | "title">,
  now: DateTime.Utc,
): SystemNotice => ({
  ...captainNotice(
    `turn-item:captain-said:${message.messageId}`,
    captainThreadId,
    `You wrote to ${thread.title}`,
    now,
  ),
  captainThread: {
    threadId: thread.id,
    title: thread.title,
    taken: true,
    told: false,
    said:
      message.text.length > SAID_LENGTH
        ? `${message.text.slice(0, SAID_LENGTH).toWellFormed()}…`
        : message.text,
  },
});

/** What happened to this captain's threads that its agent has not heard of, oldest first. */
export const readUntoldMoves = Effect.fn("Captain.readUntoldMoves")(function* (
  projections: ProjectionStoreV2["Service"],
  captainThreadId: ThreadId,
) {
  const { turnItems } = yield* projections.getThreadRecords(captainThreadId, ["turnItems"], {
    turnItemTypes: ["system_notice"],
    turnItemStatuses: ["completed"],
  });
  return turnItems.flatMap((item) =>
    item.type === "system_notice" && item.captainThread?.told === false
      ? [{ ...item, captainThread: item.captainThread }]
      : [],
  );
});

/** When this conversation was last compacted. */
export const readCompactedAt = Effect.fn("Captain.readCompactedAt")(function* (
  projections: ProjectionStoreV2["Service"],
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
) {
  const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["compaction"],
    turnItemStatuses: ["completed"],
  });
  return (
    turnItems.findLast((item) => item.providerThreadId === providerThreadId)?.updatedAt ?? null
  );
});

/** Records that a message took these moves to the agent. One undone meanwhile stays undone. */
export const markMovesTold = Effect.fn("Captain.markMovesTold")(function* (
  projections: ProjectionStoreV2["Service"],
  message: Pick<OrchestrationV2ConversationMessage, "id" | "threadId">,
  told: Effect.Success<ReturnType<typeof readUntoldMoves>>,
) {
  if (told.length === 0) return [];
  const ids = new Set(told.map((item) => item.id));
  const now = yield* DateTime.now;
  return (yield* readUntoldMoves(projections, message.threadId)).flatMap((item) =>
    ids.has(item.id)
      ? [
          {
            id: EventId.make(`event:captain-told:${item.id}:${message.id}`),
            type: "turn-item.updated" as const,
            threadId: message.threadId,
            occurredAt: now,
            payload: { ...item, captainThread: { ...item.captainThread, told: true } },
          },
        ]
      : [],
  );
});

/** Adds what the user did with the captain's threads, or wrote in them, to its next message. */
export function withUntoldMoves(
  text: string,
  moves: Effect.Success<ReturnType<typeof readUntoldMoves>>,
): string {
  // Where a thread is now is all that counts.
  const latest = new Map(
    moves.flatMap(({ captainThread }) =>
      captainThread.said === undefined ? [[captainThread.threadId, captainThread] as const] : [],
    ),
  );
  const list = (taken: boolean) =>
    [...latest.values()]
      .filter((move) => move.taken === taken)
      .map(
        ({ environmentId, threadId, title }) =>
          `"${title}" (threadId \`${threadId}\`${
            environmentId === undefined
              ? ""
              : `, on another machine: pass environmentId \`${environmentId}\` with every call about it`
          })`,
      )
      .join(", ");
  const taken = list(true);
  const givenBack = list(false);
  const said = moves
    .flatMap(({ captainThread: { said, threadId, title } }) =>
      said === undefined || latest.get(threadId)?.taken === false
        ? []
        : [
            `"${title}" (threadId \`${threadId}\`): ${JSON.stringify(quoteStoredText(said) || "(attachments only)")}`,
          ],
    )
    .slice(-SAID_LISTED)
    .join("; ");
  return [
    text,
    ...(taken === "" ? [] : [`[T3 Code: ${TAKEN_PROMPT} ${taken}]`]),
    ...(givenBack === "" ? [] : [`[T3 Code: ${GIVEN_BACK_PROMPT} ${givenBack}]`]),
    ...(said === "" ? [] : [`[T3 Code: ${SAID_PROMPT} ${said}]`]),
  ].join("\n\n");
}

/**
 * The task a thread was started for. A thread that was taken over has none: each of its tasks
 * names the runs it covers.
 */
export const originalTaskId = (
  thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "takenOver">,
): NodeId | undefined =>
  thread.takenOver == null && thread.forkedFrom?.type === "node"
    ? thread.forkedFrom.nodeId
    : undefined;

/**
 * A hidden override: `captain-instructions.md` next to the settings file replaces the built-in brief,
 * so the wording can change without a build. Blank means the built-in one. Read for each message, and
 * captains at work hear it again once it changes.
 */
export const makeReadCaptainInstructions = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const file = `${stateDir}/captain-instructions.md`;
  return Effect.fn("Captain.readCaptainInstructions")(
    function* () {
      const text = (yield* fileSystem.readFileString(file)).trim();
      const { mtime } = yield* fileSystem.stat(file);
      return { text, changedAt: Option.match(mtime, { onNone: () => 0, onSome: Number }) };
    },
    Effect.orElseSucceed(() => null),
  );
});
type CaptainInstructions = Effect.Success<
  ReturnType<Effect.Success<typeof makeReadCaptainInstructions>>
>;

/**
 * What the agent has to know about a role change, for the first message it gets after one, so the
 * change itself starts no turn. `heard` holds the earlier turns that reached the agent. A captain
 * hears its brief again when its conversation lost it (a new native session, a compaction) or the
 * brief changed. An ordinary thread never needs to hear that it is not a captain.
 */
export function captainBrief(
  thread: Pick<OrchestrationV2AppThread, "captain" | "captainEndedAt">,
  heard: ReadonlyArray<{
    readonly startedAt: DateTime.Utc;
    /** False when the turn went to a conversation the agent has since left. */
    readonly sameConversation: boolean;
  }>,
  compactedAt: DateTime.Utc | null,
  now: DateTime.Utc,
  custom: CaptainInstructions,
): string {
  const since = thread.captain?.promotedAt ?? thread.captainEndedAt;
  if (since == null) return "";
  const changedAt = custom?.changedAt ?? BRIEF_CHANGED_AT;
  const sinceMs = Math.max(
    Date.parse(since),
    thread.captain == null || compactedAt === null ? 0 : DateTime.toEpochMillis(compactedAt),
    thread.captain == null || DateTime.toEpochMillis(now) < changedAt ? 0 : changedAt,
  );
  const heardSince = heard.filter(({ startedAt }) => DateTime.toEpochMillis(startedAt) >= sinceMs);
  const told =
    heardSince.some(({ sameConversation }) => sameConversation) ||
    // A conversation from before the role ended can still hold the captain's brief. A new one cannot.
    (thread.captain == null &&
      heardSince.length > 0 &&
      !heard.some(({ sameConversation }) => sameConversation));
  return told
    ? ""
    : `[T3 Code: ${thread.captain ? custom?.text || PROMOTED_PROMPT : DEMOTED_PROMPT}]`;
}

const captainNotification = (
  input: Pick<MessageCommand, "commandId" | "threadId" | "messageId">,
  text: string,
  summary: string,
): MessageCommand => ({
  ...input,
  type: "message.dispatch",
  text,
  notification: { source: { kind: "system" }, outcome: "updated", summary },
  attachments: [],
  dispatchMode: { type: "queue_after_active" },
  createdBy: "agent",
  creationSource: "server",
});

export const captainUnansweredMessage = (
  input: Pick<MessageCommand, "commandId" | "threadId" | "messageId">,
) => captainNotification(input, UNANSWERED_PROMPT, "The captain has not replied yet");

/** Wakes a captain whose threads changed. The moves themselves come with it, as with any message. */
export const captainMovedMessage = (
  input: Pick<MessageCommand, "commandId" | "threadId" | "messageId">,
) => captainNotification(input, MOVED_PROMPT, "The captain's threads changed");

/**
 * Repeats the one rule a captain must not lose, with every message it gets: its instructions sit
 * in the conversation, where compaction, a fresh session or a provider switch can drop them.
 * Commands reach the provider as sent.
 */
export const withCaptainNote = (
  text: string,
  message: Pick<
    OrchestrationV2ConversationMessage,
    "role" | "text" | "createdBy" | "scheduledTaskId"
  >,
  custom: CaptainInstructions,
): string =>
  isSlashCommandMessage(message) ||
  message.text === UNANSWERED_PROMPT ||
  message.text === MOVED_PROMPT
    ? text
    : `${text}\n\n${
        custom?.text
          ? `[T3 Code: you are the captain. The user sees only \`${MESSAGE_USER_TOOL_NAME}\`. Follow your captain instructions.]`
          : message.createdBy === "user" && message.scheduledTaskId === undefined
            ? `[T3 Code: you are the captain; never do work yourself. The user sees only \`${MESSAGE_USER_TOOL_NAME}\`. Call it before any other tool: answer from fresh facts if you know it, or reply in one sentence and delegate in the same step, then send results later. Keep your sidebar status current with \`${USER_STATUS_UPDATE_TOOL_NAME}\`.]`
            : `[T3 Code: you are the captain; never do work yourself. Call \`${MESSAGE_USER_TOOL_NAME}\` only when a request finishes (one combined result), an action needs an explicit yes or a user decision holds up work, review fixes hit the two-round or scope limit, or a finding is urgent or changes scope. Skip routine per-thread, review, commit, and CI updates, and never relay thread chatter or questions. Keep status current; each \`${USER_STATUS_UPDATE_TOOL_NAME}\` must stand alone.]`
      }`;

/** A thread forked from another keeps it as its parent, and works for it only as a subagent. */
export const isRunBy = (
  lineage: OrchestrationV2AppThread["lineage"],
  parentThreadId: ThreadId,
): boolean =>
  lineage.relationshipToParent === "subagent" && lineage.parentThreadId === parentThreadId;

/** Whether this captain runs the thread it took over from a linked environment under this claim. */
export const holdsClaim = (
  captain: Pick<OrchestrationV2AppThread, "captain" | "handoff" | "linkedThreads">,
  claimId: string,
): boolean =>
  isCaptainHere(captain) &&
  captain.linkedThreads?.some((claim) => claim.claimId === claimId) === true;

/** False once the role ended, or the captain went on in another environment. */
export const isCaptainHere = (
  thread: Pick<OrchestrationV2AppThread, "captain" | "handoff">,
): boolean => thread.captain != null && thread.handoff?.state !== "departed";

/**
 * What a thread does right now, which reports to a captain that takes it over like work the
 * captain started. So does a turn that is over but whose delegated tasks will start the next one,
 * unless it was stopped. The wake of a provider's own subagent is reported as a follow-up.
 */
export const readRunsForCaptain = Effect.fn("Captain.readRunsForCaptain")(function* (
  projections: ProjectionStoreV2["Service"],
  threadId: ThreadId,
) {
  const subagents = (yield* projections.getThreadRecords(threadId, ["subagents"], {
    omitSettledSubagents: true,
  })).subagents.filter(
    (task) => task.origin === "app_owned" && task.completionDelivery?.state !== "disposed",
  );
  const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
    stopRunIds: subagents.flatMap((task) => task.runId ?? []),
  });
  return runs
    .filter(
      (run) =>
        run.status === "queued" ||
        isActiveRun(run) ||
        delegatedTaskAwaitsWork([run], { subagents, providerThreads: [] }),
    )
    .toSorted(
      (a, b) =>
        Number(a.status === "queued") - Number(b.status === "queued") || a.ordinal - b.ordinal,
    );
});

/** When the thread's last turn ended, unless one runs. Idle compactions are no turn. */
export const readLastRunEnd = Effect.fn("Captain.readLastRunEnd")(function* (
  projections: ProjectionStoreV2["Service"],
  threadId: ThreadId,
) {
  const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
    runStatuses: [],
    includeLatestExecutedRun: true,
    latestExecutedRunSkipsIdleCompactions: true,
  });
  return latestExecutedRun(runs)?.completedAt;
});

/** False for a thread that already lives inside another thread's view. */
export const canBeCaptain = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom" | "workflowRun">,
) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/** The user messages of one run that no later `message_user` call answered. */
export function hasUnansweredUserMessage(
  items: ReadonlyArray<OrchestrationV2TurnItem | OrchestrationV2ProjectedTurnItem["item"]>,
): boolean {
  let asked = -1;
  let answered = -1;
  for (const item of items) {
    if (item.type === "user_message") {
      // One the turn never read is still pending, or was cancelled. It is not this turn's to answer.
      if (awaitsCaptainReply(item) && item.status === "completed")
        asked = Math.max(asked, item.ordinal);
    } else if (item.type === "dynamic_tool" && sentMessageFromToolItem(item) !== undefined) {
      answered = Math.max(answered, item.ordinal);
    }
  }
  return asked > answered;
}
