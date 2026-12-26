import { mSource, msg } from "gt-react";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SwarmTeam } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ForumEntry,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

export const FORUM_ROOM_PREFIX = "forum:room:";
export const FORUM_PEER_PREFIX = "forum:peer:";

export type ForumMessage = OrchestrationV2ConversationMessage & {
  readonly forum: ForumEntry;
};

export type ForumParticipantRole = "member" | "chair" | "evaluator";

export type ForumParticipantState =
  | "typing"
  | "starting"
  | "waiting"
  | "queued"
  | "evaluating"
  | "posted"
  | "failed"
  | "stopped"
  | "idle";

export interface ForumParticipant {
  readonly id: ThreadId;
  readonly role: ForumParticipantRole;
  readonly memberNumber: number | null;
  readonly roleLabel: string;
  readonly serverName: string;
  readonly target: ModelSelection | null;
  readonly isDecision: boolean;
  readonly accentIndex: number;
}

export interface ForumParticipantStatus {
  readonly participant: ForumParticipant;
  readonly state: ForumParticipantState;
  readonly postCount: number;
  readonly lastPostSeq: number | null;
  readonly startedAtMs: number | null;
  readonly hasOutput: boolean;
  readonly error: string | null;
}

export interface ForumReplyPreview {
  readonly sequence: number;
  readonly authorName: string;
  readonly accentIndex: number;
  readonly isHuman: boolean;
  readonly isDecision: boolean;
  readonly isTopic: boolean;
  readonly excerpt: string;
}

export interface ForumVerdictField {
  readonly label: string;
  readonly value: string;
}

export type ForumRoomPhase =
  | "loading"
  | "open"
  | "awaiting_review"
  | "approved"
  | "rejected"
  | "stopped";

export function resolveForumRoomPhase(messages: readonly ForumMessage[]): ForumRoomPhase {
  const marker = messages.findLast(
    (m) =>
      m.forum.kind === "verdict" ||
      m.forum.kind === "stop" ||
      m.forum.kind === "approve" ||
      m.forum.kind === "reject" ||
      m.forum.kind === "reopen",
  )?.forum.kind;
  if (marker === "verdict") return "awaiting_review";
  if (marker === "approve") return "approved";
  if (marker === "reject") return "rejected";
  if (marker === "stop") return "stopped";
  if (!messages.some((m) => m.forum.kind === "open")) return "loading";
  return "open";
}

export function resolveForumRoundMessages(
  messages: readonly ForumMessage[],
): readonly ForumMessage[] {
  const reopenIndex = messages.findLastIndex((m) => m.forum.kind === "reopen");
  return reopenIndex === -1 ? messages : messages.slice(reopenIndex + 1);
}

export interface ForumMessagePresentation {
  readonly senderName: string;
  readonly senderModel: ModelSelection | null;
  readonly senderRole: ForumParticipantRole | "human" | "system";
  readonly senderRoleLabel: string;
  readonly accentIndex: number;
  readonly isHuman: boolean;
  readonly isDecision: boolean;
  readonly isTopic: boolean;
  readonly isFailure: boolean;
  readonly isStop: boolean;
  readonly isLifecycleNotice: boolean;
  readonly isVerdict: boolean;
  readonly body: string;
  readonly replyPreview: ForumReplyPreview | null;
  readonly verdictFields: ReadonlyArray<ForumVerdictField>;
}

const VERDICT_LABELS = ["Decision", "Evidence", "Dissent", "Next action", "Reopen if"] as const;

export function isForumMessage(
  message: OrchestrationV2ConversationMessage,
): message is ForumMessage {
  return message.forum !== undefined;
}

export function isReplyableForumKind(kind: ForumEntry["kind"]): boolean {
  return kind === "finding" || kind === "challenge" || kind === "reply" || kind === "advice";
}

export function resolveForumRoomId(
  explicitRoomId: ThreadId | undefined,
  messages: readonly ForumMessage[],
): ThreadId | null {
  if (explicitRoomId && explicitRoomId.startsWith(FORUM_ROOM_PREFIX)) return explicitRoomId;
  const fromMessage = messages[0]?.threadId;
  if (fromMessage && fromMessage.startsWith(FORUM_ROOM_PREFIX)) return fromMessage;
  return explicitRoomId ?? fromMessage ?? null;
}

export function forumPeerPrefixForRoom(roomId: ThreadId): string | null {
  if (!roomId.startsWith(FORUM_ROOM_PREFIX)) return null;
  const hash = roomId.slice(FORUM_ROOM_PREFIX.length);
  return hash.length > 0 ? `${FORUM_PEER_PREFIX}${hash}:` : null;
}

/**
 * Mirrors ForumService.participants() so deterministic peer thread IDs match live shells 1:1.
 */
export function buildForumParticipants(
  roomId: ThreadId | null,
  roster: SwarmTeam | undefined,
): readonly ForumParticipant[] {
  const forumConfig = roster?.forum;
  if (!roster || !forumConfig) return [];
  const prefix = roomId ? forumPeerPrefixForRoom(roomId) : null;
  const hashPrefix = prefix ?? `${FORUM_PEER_PREFIX}unknown:`;
  const participants: ForumParticipant[] = [];

  for (const [index, helper] of roster.helpers.entries()) {
    if (!helper.target) continue;
    const roleLabel = helper.role.trim() || `Member ${index + 1}`;
    participants.push({
      id: `${hashPrefix}${participants.length}` as ThreadId,
      role: "member",
      memberNumber: index + 1,
      roleLabel,
      serverName: `Member ${index + 1} · ${helper.role}`,
      target: helper.target,
      isDecision: false,
      accentIndex: index % 8,
    });
  }

  participants.push({
    id: `${hashPrefix}${participants.length}` as ThreadId,
    role: "chair",
    memberNumber: null,
    roleLabel: mSource(msg({ context: "All Hands participant role" })`Chair`),
    serverName: "Chair",
    target: forumConfig.chair,
    isDecision: false,
    accentIndex: 2, // amber/gold accent for chair
  });

  if (forumConfig.evaluator === "decision") {
    participants.push({
      id: (roomId ?? `${hashPrefix}decision`) as ThreadId,
      role: "evaluator",
      memberNumber: null,
      roleLabel: mSource(msg({ context: "All Hands participant role" })`Evaluator`),
      serverName: "Gemini Decision 2",
      target: null,
      isDecision: true,
      accentIndex: 0, // sky/info accent for decision evaluator
    });
  } else {
    participants.push({
      id: `${hashPrefix}${participants.length}` as ThreadId,
      role: "evaluator",
      memberNumber: null,
      roleLabel: mSource(msg({ context: "All Hands participant role" })`Evaluator`),
      serverName: "Evaluator",
      target: forumConfig.evaluator,
      isDecision: false,
      accentIndex: 5, // cyan accent for custom evaluator
    });
  }

  return participants;
}

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "object" && "epochMilliseconds" in value) {
    const ms = (value as { epochMilliseconds?: unknown }).epochMilliseconds;
    return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function failureMentionsParticipant(message: ForumMessage, participant: ForumParticipant): boolean {
  if (message.forum.kind !== "failure") return false;
  if (message.forum.author === participant.id) return true;
  const text = message.text.trim();
  if (participant.isDecision) {
    return text.startsWith("Gemini Decision 2") || text.includes("gemini-decision");
  }
  return (
    text.startsWith(`${participant.serverName} ·`) ||
    text.startsWith(`${participant.serverName} `) ||
    text.includes(`Could not start ${participant.serverName}`) ||
    text.includes(`${participant.serverName} unavailable`)
  );
}

function isLiveShellState(
  state: ForumParticipantState,
): state is "typing" | "starting" | "waiting" | "queued" | "evaluating" {
  return (
    state === "typing" ||
    state === "starting" ||
    state === "waiting" ||
    state === "queued" ||
    state === "evaluating"
  );
}

export function isParticipantActivelyWorking(state: ForumParticipantState): boolean {
  return isLiveShellState(state) && state !== "queued";
}

export function resolveForumParticipantStatuses(
  participants: readonly ForumParticipant[],
  messages: readonly ForumMessage[],
  peerShells: readonly OrchestrationV2ThreadShell[] = [],
): readonly ForumParticipantStatus[] {
  const shellsById = new Map(peerShells.map((shell) => [shell.id, shell]));
  const phase = resolveForumRoomPhase(messages);
  const closed =
    phase === "awaiting_review" ||
    phase === "approved" ||
    phase === "rejected" ||
    phase === "stopped";
  const lastKind = phase === "stopped" ? "stop" : messages.at(-1)?.forum.kind;

  return participants.map((participant) => {
    const authoredPosts = messages.filter((message) => {
      if (
        message.forum.kind === "open" ||
        message.forum.kind === "failure" ||
        message.forum.kind === "stop" ||
        message.forum.kind === "approve" ||
        message.forum.kind === "reject" ||
        message.forum.kind === "reopen"
      ) {
        return false;
      }
      if (participant.isDecision) {
        // Human replies also use roomId as author; only evaluator advice clears a decision wake.
        return message.forum.kind === "advice" && message.forum.author === participant.id;
      }
      return message.forum.author === participant.id && message.createdBy !== "user";
    });
    const lastPost = authoredPosts.at(-1);
    const lastWake = messages.findLast((message) => message.forum.wakes?.includes(participant.id));
    const respondedAfterWake =
      lastWake !== undefined &&
      authoredPosts.some((message) => message.forum.sequence > lastWake.forum.sequence);
    const latestFailure = messages.findLast((message) =>
      failureMentionsParticipant(message, participant),
    );
    const failedAfterWake =
      lastWake !== undefined &&
      latestFailure !== undefined &&
      latestFailure.forum.sequence > lastWake.forum.sequence;

    const shell = participant.isDecision ? undefined : shellsById.get(participant.id);
    const liveStatus = shell?.activityRunStatus ?? shell?.status ?? null;
    const shellStartedAt = toEpochMs(shell?.activityRunStartedAt ?? shell?.latestRunStartedAt);
    const hasOutput = (shell?.itemCount ?? 0) > 0;

    if (participant.isDecision) {
      if (!closed && lastWake && !respondedAfterWake && !failedAfterWake) {
        return {
          participant,
          state: "evaluating",
          postCount: authoredPosts.length,
          lastPostSeq: lastPost?.forum.sequence ?? null,
          startedAtMs: toEpochMs(lastWake.createdAt),
          hasOutput: false,
          error: null,
        };
      }
      if (
        latestFailure &&
        (failedAfterWake || !lastPost || latestFailure.forum.sequence > lastPost.forum.sequence)
      ) {
        return {
          participant,
          state: "failed",
          postCount: authoredPosts.length,
          lastPostSeq: lastPost?.forum.sequence ?? null,
          startedAtMs: null,
          hasOutput: false,
          error: latestFailure.text.trim(),
        };
      }
      return {
        participant,
        state:
          authoredPosts.length > 0 ? "posted" : closed && lastKind === "stop" ? "stopped" : "idle",
        postCount: authoredPosts.length,
        lastPostSeq: lastPost?.forum.sequence ?? null,
        startedAtMs: null,
        hasOutput: authoredPosts.length > 0,
        error: null,
      };
    }

    if (!closed && shell) {
      if (liveStatus === "running") {
        return {
          participant,
          state: shell.blockedOnThreadWait ? "waiting" : "typing",
          postCount: authoredPosts.length,
          lastPostSeq: lastPost?.forum.sequence ?? null,
          startedAtMs: shellStartedAt,
          hasOutput,
          error: null,
        };
      }
      if (liveStatus === "waiting") {
        return {
          participant,
          state: "waiting",
          postCount: authoredPosts.length,
          lastPostSeq: lastPost?.forum.sequence ?? null,
          startedAtMs: shellStartedAt,
          hasOutput,
          error: null,
        };
      }
      if (liveStatus === "preparing" || liveStatus === "starting") {
        return {
          participant,
          state: "starting",
          postCount: authoredPosts.length,
          lastPostSeq: lastPost?.forum.sequence ?? null,
          startedAtMs: shellStartedAt,
          hasOutput,
          error: null,
        };
      }
      if (liveStatus === "queued") {
        return {
          participant,
          state: "queued",
          postCount: authoredPosts.length,
          lastPostSeq: lastPost?.forum.sequence ?? null,
          startedAtMs: toEpochMs(shell.latestRunRequestedAt) ?? shellStartedAt,
          hasOutput,
          error: null,
        };
      }
      if (liveStatus === "failed") {
        return {
          participant,
          state: "failed",
          postCount: authoredPosts.length,
          lastPostSeq: lastPost?.forum.sequence ?? null,
          startedAtMs: null,
          hasOutput,
          error: shell.lastError?.trim() || latestFailure?.text.trim() || null,
        };
      }
    }

    if (closed) {
      const state: ForumParticipantState =
        lastKind === "stop"
          ? authoredPosts.length > 0
            ? "posted"
            : "stopped"
          : authoredPosts.length > 0
            ? "posted"
            : latestFailure
              ? "failed"
              : "idle";
      return {
        participant,
        state,
        postCount: authoredPosts.length,
        lastPostSeq: lastPost?.forum.sequence ?? null,
        startedAtMs: null,
        hasOutput: authoredPosts.length > 0,
        error: state === "failed" ? (latestFailure?.text.trim() ?? null) : null,
      };
    }

    if (failedAfterWake && !respondedAfterWake) {
      return {
        participant,
        state: "failed",
        postCount: authoredPosts.length,
        lastPostSeq: lastPost?.forum.sequence ?? null,
        startedAtMs: null,
        hasOutput,
        error: latestFailure?.text.trim() ?? null,
      };
    }

    if (liveStatus === "interrupted" || liveStatus === "cancelled") {
      return {
        participant,
        state: "stopped",
        postCount: authoredPosts.length,
        lastPostSeq: lastPost?.forum.sequence ?? null,
        startedAtMs: null,
        hasOutput,
        error: null,
      };
    }

    if (lastWake && !respondedAfterWake) {
      return {
        participant,
        state: shell?.status === "completed" ? "failed" : "waiting",
        postCount: authoredPosts.length,
        lastPostSeq: lastPost?.forum.sequence ?? null,
        startedAtMs: shellStartedAt ?? toEpochMs(lastWake.createdAt),
        hasOutput,
        error: shell?.status === "completed" ? (latestFailure?.text.trim() ?? null) : null,
      };
    }

    if (authoredPosts.length > 0) {
      return {
        participant,
        state: "posted",
        postCount: authoredPosts.length,
        lastPostSeq: lastPost?.forum.sequence ?? null,
        startedAtMs: null,
        hasOutput: true,
        error: null,
      };
    }

    return {
      participant,
      state: "idle",
      postCount: 0,
      lastPostSeq: null,
      startedAtMs: null,
      hasOutput: false,
      error: null,
    };
  });
}

function stripForumEnvelope(message: ForumMessage): {
  readonly headerLine: string;
  readonly body: string;
} {
  const prefix = `#${message.forum.sequence} · `;
  if (!message.text.startsWith(prefix)) {
    return { headerLine: "", body: message.text.trim() };
  }
  const split = message.text.indexOf("\n\n");
  if (split === -1) {
    return { headerLine: message.text, body: "" };
  }
  return {
    headerLine: message.text.slice(prefix.length, split),
    body: message.text.slice(split + 2).trim(),
  };
}

function stripRedundantRoleEcho(body: string, participant: ForumParticipant | undefined): string {
  if (!participant || participant.role !== "member" || participant.memberNumber === null) {
    return body;
  }
  const lines = body.split("\n");
  const firstLine = lines[0]?.trim() ?? "";
  const exactEcho = `Member ${participant.memberNumber} · ${participant.roleLabel}`;
  if (firstLine === exactEcho || firstLine === participant.serverName) {
    return lines.slice(1).join("\n").trimStart();
  }
  return body;
}

function parseVerdictFields(body: string): ReadonlyArray<ForumVerdictField> {
  const sections = body.split(/\n\n+/);
  const fields: ForumVerdictField[] = [];
  for (const section of sections) {
    const label = VERDICT_LABELS.find((candidate) => section.startsWith(`${candidate}: `));
    if (label) {
      fields.push({ label, value: section.slice(label.length + 2).trim() });
    } else if (fields.length > 0) {
      const previous = fields[fields.length - 1]!;
      fields[fields.length - 1] = {
        ...previous,
        value: `${previous.value}\n\n${section.trim()}`,
      };
    }
  }
  return fields.length >= 2 ? fields : [];
}

function parseFallbackSenderName(headerLine: string, fallback: string): string {
  if (!headerLine) return fallback;
  const parts = headerLine.split(" · ").map((part) => part.trim());
  if (parts[0] === "You") return mSource(msg`You`);
  if (parts[0]?.startsWith("Member ") && parts[1]) return parts[1];
  return parts[0] || fallback;
}

function excerptOneLine(text: string, maxLength = 96): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

export function buildForumMessagePresentation(
  message: ForumMessage,
  messagesBySeq: ReadonlyMap<number, ForumMessage>,
  participantsById: ReadonlyMap<ThreadId, ForumParticipant>,
  roomId: ThreadId | null,
): ForumMessagePresentation {
  const { forum } = message;
  const { headerLine, body: rawBody } = stripForumEnvelope(message);
  const participant = participantsById.get(forum.author);
  const isHuman =
    message.createdBy === "user" &&
    forum.kind !== "open" &&
    (forum.author === roomId || headerLine.startsWith("You ·") || headerLine === "You");
  const isDecision =
    participant?.isDecision === true ||
    (!isHuman &&
      forum.kind === "advice" &&
      (forum.author === roomId || headerLine.startsWith("Gemini Decision 2")));
  const isTopic = forum.kind === "open";
  const isFailure = forum.kind === "failure";
  const isStop = forum.kind === "stop";
  const isLifecycleNotice =
    forum.kind === "approve" || forum.kind === "reject" || forum.kind === "reopen";
  const isVerdict = forum.kind === "verdict";

  const senderName = isHuman
    ? "You"
    : isTopic
      ? "Topic"
      : isFailure
        ? "Needs attention"
        : isStop || isLifecycleNotice
          ? "System"
          : isDecision
            ? "Gemini Decision 2"
            : participant
              ? participant.role === "member"
                ? participant.roleLabel
                : participant.roleLabel
              : parseFallbackSenderName(headerLine, "Participant");

  const senderRole: ForumMessagePresentation["senderRole"] = isHuman
    ? "human"
    : isTopic || isFailure || isStop || isLifecycleNotice
      ? "system"
      : isDecision
        ? "evaluator"
        : (participant?.role ?? "member");

  const body =
    isHuman || isTopic || isFailure || isStop || isLifecycleNotice
      ? rawBody
      : stripRedundantRoleEcho(rawBody, participant);

  let replyPreview: ForumReplyPreview | null = null;
  if (forum.replyTo !== undefined) {
    const target = messagesBySeq.get(forum.replyTo);
    if (target) {
      const targetParticipant = participantsById.get(target.forum.author);
      const targetEnvelope = stripForumEnvelope(target);
      const targetIsHuman =
        target.createdBy === "user" &&
        target.forum.kind !== "open" &&
        (target.forum.author === roomId || targetEnvelope.headerLine.startsWith("You ·"));
      const targetIsDecision =
        targetParticipant?.isDecision === true ||
        (!targetIsHuman &&
          target.forum.kind === "advice" &&
          (target.forum.author === roomId ||
            targetEnvelope.headerLine.startsWith("Gemini Decision 2")));
      const targetIsTopic = target.forum.kind === "open";
      const authorName = targetIsHuman
        ? "You"
        : targetIsTopic
          ? "Topic"
          : targetIsDecision
            ? "Gemini Decision 2"
            : targetParticipant
              ? targetParticipant.roleLabel
              : parseFallbackSenderName(targetEnvelope.headerLine, `#${target.forum.sequence}`);
      const targetBody = stripRedundantRoleEcho(targetEnvelope.body, targetParticipant);
      replyPreview = {
        sequence: target.forum.sequence,
        authorName,
        accentIndex: targetIsHuman
          ? -1
          : targetIsDecision
            ? 0
            : (targetParticipant?.accentIndex ?? 0),
        isHuman: targetIsHuman,
        isDecision: targetIsDecision,
        isTopic: targetIsTopic,
        excerpt: excerptOneLine(targetBody),
      };
    }
  }

  return {
    senderName,
    senderModel: participant?.target ?? null,
    senderRole,
    senderRoleLabel:
      participant?.roleLabel ??
      (isHuman
        ? mSource(msg`You`)
        : isDecision
          ? mSource(msg({ context: "All Hands participant role" })`Evaluator`)
          : ""),
    accentIndex: isHuman ? -1 : isDecision ? 0 : (participant?.accentIndex ?? 0),
    isHuman,
    isDecision,
    isTopic,
    isFailure,
    isStop,
    isLifecycleNotice,
    isVerdict,
    body,
    replyPreview,
    verdictFields: isVerdict ? parseVerdictFields(body) : [],
  };
}

export function formatElapsedCompact(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}
