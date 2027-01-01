import type { GuestMessageId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import type {
  GuestMessageAttribution,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  GUEST_PENDING_ATTACHMENT_BYTES_LIMIT,
  GUEST_PENDING_MESSAGE_LIMIT,
  GUEST_RESOLVED_MESSAGE_LIMIT,
  type ThreadGuestMessage,
  type ThreadGuestShare,
  guestSharePermission,
  formatGuestAttributedMessage,
  isGuestShareExpired,
} from "@t3tools/contracts/guestShare";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

export type GuestShareCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.guest-share.open"
      | "thread.guest-share.redeem"
      | "thread.guest-share.close"
      | "thread.guest-message.submit"
      | "thread.guest-message.dismiss";
  }
>;

/** Failures a guest may be told about. Any other dispatch failure reaches them as "rejected". */
export const GUEST_FAILURE = {
  forbidden: "This guest link does not allow that action.",
  inactive: "This guest link is no longer active.",
  used: "This guest link was already used.",
  busy: "Wait for the owner to answer your earlier messages.",
  filesBusy: "Wait for the owner to answer your earlier messages before you attach more files.",
} as const;

export function verifyFullGuestShare(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly shareId: GuestShareId;
  readonly now: DateTime.Utc;
}): Result.Result<ThreadGuestShare & { readonly guestName: string }, string> {
  const { thread, shareId, now } = input;
  const share = thread.guestShare;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    !share ||
    share.id !== shareId ||
    share.guestName === null ||
    isGuestShareExpired(share, DateTime.toEpochMillis(now))
  ) {
    return Result.fail(GUEST_FAILURE.inactive);
  }
  if (guestSharePermission(share) !== "full") return Result.fail(GUEST_FAILURE.forbidden);
  return Result.succeed({ ...share, guestName: share.guestName });
}

export function fullGuestCommand(
  command: Extract<
    OrchestrationV2ServerCommand,
    { type: "thread.guest-share.act" | "thread.guest-message.send-direct" }
  >,
  guestName: string,
): OrchestrationV2Command {
  if (command.type === "thread.guest-message.send-direct") {
    const { guestMessageId, shareId, ...message } = command;
    return {
      ...message,
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      context: {
        version: 1,
        records: [],
        guest: { guestMessageId, name: guestName, text: message.text, shareId },
      },
    };
  }
  const { commandId, threadId, action } = command;
  const base = { commandId, threadId };
  switch (action.type) {
    case "approval.respond":
      return {
        ...base,
        type: "runtime-request.respond",
        requestId: action.requestId,
        decision: action.decision,
        feedback: action.feedback,
      };
    case "user_input.respond":
      return {
        ...base,
        type: "runtime-request.respond",
        requestId: action.requestId,
        answers: action.answers,
      };
    case "user_input.dismiss":
      return { ...base, type: "thread.user-input.dismiss", requestId: action.requestId };
    case "run.interrupt":
      return { ...base, type: action.type, runId: action.runId, holdQueue: action.holdQueue };
    case "queued_run.cancel":
      return { ...base, type: "queued-run.cancel", runId: action.runId };
    case "queued_run.steer":
      return {
        ...base,
        type: "queued-message.promote-to-steer",
        queuedRunId: action.queuedRunId,
        targetRunId: action.targetRunId,
      };
    case "queued_run.start":
      return { ...base, type: "queued-run.start", runId: action.runId };
    case "queued_run.edit":
      return { ...base, type: "queued-run.edit", runId: action.runId, text: action.text };
    case "queue.hold":
    case "queue.resume":
      return { ...base, type: action.type };
    case "thread.model_selection.set":
      return { ...base, type: "thread.model-selection.set", modelSelection: action.modelSelection };
    case "thread.runtime_mode.set":
      return { ...base, type: "thread.runtime-mode.set", runtimeMode: action.runtimeMode };
    case "thread.interaction_mode.set":
      return {
        ...base,
        type: "thread.interaction-mode.set",
        interactionMode: action.interactionMode,
      };
  }
}

const pendingAttachments = (share: ThreadGuestShare | null) =>
  share?.messages.flatMap((message) =>
    message.status === "pending" ? (message.attachments ?? []) : [],
  ) ?? [];

/**
 * Stored files a share change leaves behind: those of waiting messages that were dismissed or
 * dropped with the share. A sent message keeps its files, which its thread message now holds.
 */
export function releasedGuestAttachmentIds(
  before: ThreadGuestShare | null,
  after: ThreadGuestShare | null,
): ReadonlyArray<string> {
  const kept = new Set(
    after !== null && after.id === before?.id
      ? after.messages.flatMap((message) =>
          message.status === "dismissed"
            ? []
            : (message.attachments ?? []).map((attachment) => attachment.id),
        )
      : [],
  );
  return pendingAttachments(before)
    .map((attachment) => attachment.id)
    .filter((id) => !kept.has(id));
}

/** Keeps every pending message and only the newest resolved ones. */
function trimResolved(
  messages: ReadonlyArray<ThreadGuestMessage>,
  resolvedBudget = GUEST_RESOLVED_MESSAGE_LIMIT,
): Array<ThreadGuestMessage> {
  const kept: Array<ThreadGuestMessage> = [];
  for (const message of messages.toReversed()) {
    if (message.status !== "pending") {
      if (resolvedBudget === 0) continue;
      resolvedBudget -= 1;
    }
    kept.push(message);
  }
  return kept.toReversed();
}

const resolveMessage = (
  share: ThreadGuestShare,
  guestMessageId: GuestMessageId,
  status: "sent" | "dismissed",
): Result.Result<ThreadGuestShare, string> => {
  const message = share.messages.find((candidate) => candidate.id === guestMessageId);
  if (message === undefined || message.status !== "pending") {
    return Result.fail(`Guest message ${guestMessageId} is not pending.`);
  }
  // Make room while the request is still pending. Trimming after the decision can drop an
  // older request from its own update, which the milestone service reads as a closed link.
  const messages = trimResolved(share.messages, GUEST_RESOLVED_MESSAGE_LIMIT - 1);
  return Result.succeed({
    ...share,
    messages: messages.map((candidate) =>
      candidate.id === guestMessageId ? { ...candidate, status } : candidate,
    ),
  });
};

/**
 * Applies a guest share command to the thread. The orchestrator runs commands one at a time, so
 * checking state here is what makes a link redeem once and a message send once.
 */
export function decideGuestShareCommand(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly command: GuestShareCommand;
  readonly now: DateTime.Utc;
}): Result.Result<OrchestrationV2AppThread, string> {
  const { thread, command, now } = input;
  const share = thread.guestShare ?? null;
  const withShare = (guestShare: ThreadGuestShare | null) =>
    Result.succeed({ ...thread, guestShare, updatedAt: now });

  switch (command.type) {
    case "thread.guest-share.open": {
      if (thread.archivedAt !== null) return Result.fail("Archived threads cannot be shared.");
      if (share?.messages.some((message) => message.status === "pending")) {
        return Result.fail("Answer or dismiss waiting guest messages before replacing this link.");
      }
      return withShare({
        id: command.shareId,
        permission: command.permission ?? "approval",
        host: command.host,
        createdAt: DateTime.formatIso(now),
        expiresAt: command.expiresAt,
        guestName: null,
        messages: [],
      });
    }
    case "thread.guest-share.close":
      return share === null || (command.shareId !== undefined && command.shareId !== share.id)
        ? Result.succeed(thread)
        : withShare(null);
    case "thread.guest-share.redeem": {
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        share === null ||
        share.id !== command.shareId ||
        isGuestShareExpired(share, DateTime.toEpochMillis(now))
      ) {
        return Result.fail(GUEST_FAILURE.inactive);
      }
      if (share.guestName !== null) return Result.fail(GUEST_FAILURE.used);
      return withShare({ ...share, guestName: command.guestName });
    }
    case "thread.guest-message.submit": {
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        share === null ||
        share.id !== command.shareId ||
        guestSharePermission(share) === "view" ||
        share.guestName === null ||
        isGuestShareExpired(share, DateTime.toEpochMillis(now))
      ) {
        return Result.fail(GUEST_FAILURE.inactive);
      }
      if (guestSharePermission(share) === "full") return Result.fail(GUEST_FAILURE.forbidden);
      if (
        share.messages.filter((message) => message.status === "pending").length >=
        GUEST_PENDING_MESSAGE_LIMIT
      ) {
        return Result.fail(GUEST_FAILURE.busy);
      }
      const attachments = command.attachments ?? [];
      const pendingBytes = [...pendingAttachments(share), ...attachments].reduce(
        (total, attachment) => total + attachment.sizeBytes,
        0,
      );
      if (attachments.length > 0 && pendingBytes > GUEST_PENDING_ATTACHMENT_BYTES_LIMIT) {
        return Result.fail(GUEST_FAILURE.filesBusy);
      }
      const guestShare: ThreadGuestShare = {
        ...share,
        messages: trimResolved([
          ...share.messages,
          {
            id: command.guestMessageId,
            text: command.text,
            status: "pending",
            submittedAt: DateTime.formatIso(now),
            ...(attachments.length === 0 ? {} : { attachments }),
          },
        ]),
      };
      // A request needs the owner, so a settled thread comes back as a new message brings it.
      return thread.settledOverride === "settled"
        ? Result.succeed({
            ...thread,
            guestShare,
            settledOverride: null,
            settledAt: null,
            unsettledAt: now,
            updatedAt: now,
          })
        : withShare(guestShare);
    }
    case "thread.guest-message.dismiss": {
      if (share === null) return Result.fail("This thread has no guest link.");
      return Result.map(resolveMessage(share, command.guestMessageId, "dismissed"), (next) => ({
        ...thread,
        guestShare: next,
        updatedAt: now,
      }));
    }
  }
}

/**
 * Marks a guest message sent. `text` is what the agent receives: it names the guest so the agent
 * does not mistake it for the owner's words, and so a guest cannot start a slash command.
 * `guest` lets clients show the guest's own text with their name beside it.
 */
export function decideGuestMessageSend(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly guestMessageId: GuestMessageId;
  readonly now: DateTime.Utc;
}): Result.Result<
  {
    readonly thread: OrchestrationV2AppThread;
    readonly text: string;
    readonly guest: GuestMessageAttribution;
  },
  string
> {
  const share = input.thread.guestShare ?? null;
  if (share === null) return Result.fail("This thread has no guest link.");
  const message = share.messages.find((candidate) => candidate.id === input.guestMessageId);
  const name = share.guestName ?? "Guest";
  const guestText = message?.text ?? "";
  const permission = guestSharePermission(share);
  return Result.map(resolveMessage(share, input.guestMessageId, "sent"), (next) => ({
    thread: { ...input.thread, guestShare: next, updatedAt: input.now },
    text: formatGuestAttributedMessage(
      permission === "trusted" ? "trusted" : "approval",
      name,
      guestText,
    ),
    guest: { guestMessageId: input.guestMessageId, name, text: guestText, shareId: share.id },
  }));
}

/**
 * The owner cancelled a queued send, so the agent never got the message. It shows as dismissed,
 * which the guest can see, instead of sent with no reply ever coming. A share that changed since
 * the send is left alone.
 */
export function guestShareAfterCancelledSend(
  thread: OrchestrationV2AppThread,
  guest: Pick<GuestMessageAttribution, "guestMessageId" | "shareId">,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  const share = thread.guestShare ?? null;
  if (share === null || share.id !== guest.shareId) return thread;
  const message = share.messages.find((candidate) => candidate.id === guest.guestMessageId);
  if (message?.status !== "sent") return thread;
  return {
    ...thread,
    guestShare: {
      ...share,
      messages: share.messages.map((candidate) =>
        candidate.id === guest.guestMessageId ? { ...candidate, status: "dismissed" } : candidate,
      ),
    },
    updatedAt: now,
  };
}

/** Only the server may attribute a message to a guest. */
export function withoutGuestAttribution<
  C extends { readonly context?: OrchestrationMessageContext | undefined },
>(command: C): C {
  if (command.context?.guest === undefined) return command;
  const { guest: _guest, ...context } = command.context;
  return { ...command, context };
}
