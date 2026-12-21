import type { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  isInFlight,
  needsPhone,
  PHONE_SEND_FAILED,
  waitsForEarlier,
  type VoiceItemProgress,
  type VoiceOutboxItem,
} from "./voiceOutbox";
import { composeVoiceText, hasVoiceMarker, voiceMarkersForDisplay } from "./voiceMarkers";

export const VOICE_MESSAGE_LABEL = "Voice message";

/** Sent by the user: from here on it belongs to the thread, not to the composer. */
export const isSentVoiceItem = (item: VoiceOutboxItem) =>
  item.phase !== "recording" && (item.mode === "send" || item.heldMessage !== undefined);

/** The live words always trail the recording, so the end must not read as if words got lost. */
export const voicePreviewText = (previewText: string | undefined) =>
  previewText ? `${previewText.trimEnd()} […]` : "";

/**
 * A recording sent from a new chat whose chat has not started yet. Until the chat holds it, the
 * new-chat screen stands in for it, so it must not look like an empty draft.
 */
export function newChatVoiceItem(
  items: ReadonlyArray<VoiceOutboxItem>,
  ownerKey: string | null,
): VoiceOutboxItem | null {
  if (ownerKey === null) return null;
  return (
    items.findLast(
      (item) =>
        item.ownerKey === ownerKey &&
        item.phase !== "recording" &&
        item.mode === "draft" &&
        item.submitDraft &&
        item.heldMessage === undefined,
    ) ?? null
  );
}

/** What a chat started from a recording shows until the transcript replaces it. */
export const voiceThreadStartOf = (item: Pick<VoiceOutboxItem, "id" | "previewText">) => ({
  id: item.id,
  placeholder: voicePreviewText(item.previewText) || VOICE_MESSAGE_LABEL,
});

/** A waiting voice message's text without the stand-in label; its bubble shows a waveform instead. */
export const withoutVoicePlaceholder = (text: string) =>
  text === VOICE_MESSAGE_LABEL
    ? ""
    : text.endsWith(`\n\n${VOICE_MESSAGE_LABEL}`)
      ? text.slice(0, -(VOICE_MESSAGE_LABEL.length + 2))
      : text;

export const voiceItemText = (item: VoiceOutboxItem) =>
  (hasVoiceMarker(item.prefixText, item.id)
    ? voiceMarkersForDisplay(item.prefixText)
    : [voiceMarkersForDisplay(item.prefixText), voicePreviewText(item.previewText)]
        .filter(Boolean)
        .join("\n\n")) || VOICE_MESSAGE_LABEL;

/** One state per label: transcribing already says the upload is done. A steering one adds that it sends itself. */
function voiceProgressLabel(item: VoiceOutboxItem, resolve: MessageResolver): string {
  const steers = voiceItemSteers(item);
  if (item.phase === "uploading") {
    return steers
      ? resolve(msg("Uploading, then sends"))
      : resolve(msg({ context: "voice message status" })`Uploading`);
  }
  // A message waiting for earlier recordings it carries waits for their transcription.
  if (item.remoteStatus === "transcribing" || waitsForEarlier(item)) {
    return steers
      ? resolve(msg("Transcribing, then sends"))
      : resolve(msg({ context: "voice message status" })`Transcribing`);
  }
  if (item.queuePosition) {
    const count = item.queuePosition;
    return steers ? resolve(msg`${{ count }} ahead, then sends`) : resolve(msg`${{ count }} ahead`);
  }
  return steers
    ? resolve(msg("Waiting to transcribe, then sends"))
    : resolve(msg("Waiting to transcribe"));
}

/**
 * What happened, in a sentence; the service reports in English and in its own terms, so the
 * raw error only shows in the details (voiceFailureDetail).
 */
function voiceFailureLabel(item: VoiceOutboxItem, resolve: MessageResolver): string {
  const error = item.error;
  if (error?.startsWith("Too quiet or noisy")) {
    return resolve(msg("Too quiet or noisy to understand. Retry to transcribe it anyway."));
  }
  if (error?.startsWith(PHONE_SEND_FAILED) || error?.startsWith("Could not deliver to the chat")) {
    return resolve(msg("Transcribed, but not delivered to the chat. Retry, or copy the words."));
  }
  if (error?.startsWith("every engine failed")) {
    return resolve(msg("Your computer could not transcribe it. The audio is kept, retry later."));
  }
  if (item.transcript) {
    return resolve(msg("Transcribed, but not delivered to the chat. Retry, or copy the words."));
  }
  // This phone's own reasons are written for people already.
  if (error && item.errorFromService !== true) return error;
  return resolve(msg("Your computer could not transcribe it. The audio is kept, retry later."));
}

/** The raw reason behind a failure for the details, when the label put it in other words. */
export function voiceFailureDetail(item: VoiceOutboxItem, label: string): string | null {
  if (item.phase !== "failed" || !item.error || item.error === label) return null;
  return item.error;
}

/** Everything said in the recording that this phone knows of, with the typed text before it. */
export function voiceItemWords(item: VoiceOutboxItem): string {
  const heard = item.transcript?.trim() || item.previewText?.trim() || "";
  return composeVoiceText(item.prefixText, [[item.id, heard]]);
}

export function voiceItemLabel(item: VoiceOutboxItem, resolve: MessageResolver = m): string {
  if (item.phase === "no-speech") return resolve(msg("No speech found in the recording"));
  if (item.phase === "failed") return voiceFailureLabel(item, resolve);
  if (item.remoteStatus === "sending") return resolve(msg("Sending message"));
  return voiceProgressLabel(item, resolve);
}

export type VoiceProgressDisplay = {
  /**
   * Where the one bar stands on the whole way, upload then transcription; null once the
   * recording settled. A step it cannot measure holds the bar where that step starts.
   */
  readonly fraction: number | null;
  /** "42%" of the step that runs, for screen readers and while nothing else is measured. */
  readonly percent: string | null;
  /** "8 s left" while the transcription estimate runs. */
  readonly remaining: string | null;
  /** Why nothing moves, said in place of the phase. */
  readonly notice: string | null;
};

const NO_PROGRESS: VoiceProgressDisplay = {
  fraction: null,
  percent: null,
  remaining: null,
  notice: null,
};

/** The upload's part of the bar; cloud uploads take a moment, transcription the rest. */
const UPLOAD_SHARE = 0.2;

/** Where the bar starts for a step before that step reports anything. */
function stepStart(item: VoiceOutboxItem): number {
  if (item.phase === "uploading") return 0;
  return item.remoteStatus === "sending" ? 1 : UPLOAD_SHARE;
}

/**
 * Each report fills the share of the bar that belongs to the step it measures: the upload's
 * bytes, or the transcription estimate. A report from another step (the poll lags a step behind)
 * leaves the bar at the start of the current one; the view never moves it backwards.
 */
export function voiceProgressDisplay(
  item: VoiceOutboxItem,
  progress: VoiceItemProgress | null,
  resolve: MessageResolver = m,
): VoiceProgressDisplay {
  if (!isInFlight(item)) return NO_PROGRESS;
  const held = { ...NO_PROGRESS, fraction: stepStart(item) };
  if (!progress) return held;
  // The recording is safe either way; this only says why nothing moves.
  if (progress.stage === "unreachable") {
    return { ...held, notice: resolve(msg("No connection, trying again")) };
  }
  if (progress.stage === "delivery-retry") {
    const seconds = progress.retryInSeconds;
    return {
      ...held,
      notice:
        seconds <= 0
          ? resolve(msg("Chat not reachable, trying again"))
          : seconds < 60
            ? resolve(msg`Chat not reachable, next try in ${{ seconds }} s`)
            : resolve(
                msg`Chat not reachable, next try in ${{ minutes: Math.ceil(seconds / 60) }} min`,
              ),
    };
  }
  const percent = resolve(msg`${{ percent: Math.floor(progress.fraction * 100) }}%`);
  if (progress.stage === "uploading") {
    return item.phase === "uploading"
      ? { ...held, fraction: UPLOAD_SHARE * progress.fraction, percent }
      : held;
  }
  if (item.phase !== "processing" || item.remoteStatus !== "transcribing") return held;
  const seconds = progress.remainingSeconds;
  const remaining =
    seconds <= 0
      ? null
      : seconds < 60
        ? resolve(msg`${{ seconds }} s left`)
        : resolve(msg`${{ minutes: Math.ceil(seconds / 60) }} min left`);
  return {
    ...held,
    fraction: UPLOAD_SHARE + (1 - UPLOAD_SHARE) * progress.fraction,
    percent,
    remaining,
  };
}

export type ThreadVoiceStatus = "uploading" | "transcribing" | "failed";

/** What a chat row shows for its sent recordings, before the agent has the message. */
export function threadVoiceStatus(
  items: ReadonlyArray<VoiceOutboxItem>,
  threadKey: string,
): ThreadVoiceStatus | null {
  const sent = items.filter((item) => item.ownerKey === threadKey && isSentVoiceItem(item));
  if (sent.some((item) => item.phase === "uploading")) return "uploading";
  if (sent.some(isInFlight)) return "transcribing";
  return sent.some((item) => item.phase === "failed") ? "failed" : null;
}

/** The notification that keeps the app alive while a sent recording still needs this phone. */
export function voiceDeliveryNotice(
  items: ReadonlyArray<VoiceOutboxItem>,
  resolve: MessageResolver = m,
): { readonly title: string; readonly text: string } | null {
  const pending = items.filter((item) => needsPhone(item, items));
  if (pending.length === 0) return null;
  return {
    title: resolve(
      msg`${plural({ count: pending.length }, { "=1": "Sending voice message", other: part`Sending ${{ count: pending.length }} voice messages` })}`,
    ),
    text: pending.some((item) => item.phase === "uploading")
      ? resolve(msg("Uploading the recording"))
      : resolve(msg("Transcribing, then this phone sends it")),
  };
}

export const voiceItemSteers = (item: VoiceOutboxItem) =>
  (item.heldMessage?.steers ?? item.steers) === true;

/** A steering message can always be taken back, even if the agent stopped accepting steers. */
export const canToggleVoiceSteering = (item: VoiceOutboxItem, agentAcceptsSteering: boolean) =>
  item.remoteStatus !== "sending" && (agentAcceptsSteering || voiceItemSteers(item));

/**
 * While the agent works, a recording that will queue behind it shows in the queue. One that steers
 * the agent stays in the chat as a pending message: it goes in as soon as its words are there.
 */
export function voiceQueueItems(
  items: ReadonlyArray<VoiceOutboxItem>,
  threadKey: string,
  agentBusy: boolean,
): ReadonlyArray<VoiceOutboxItem> {
  if (!agentBusy) return [];
  return items.filter(
    (item) =>
      item.ownerKey === threadKey &&
      isSentVoiceItem(item) &&
      isInFlight(item) &&
      !voiceItemSteers(item),
  );
}

/** The service delivers plain recordings itself, so they get a chat row without an outbox entry. */
export function withVoiceMessages(
  queuedMessages: ReadonlyArray<QueuedThreadMessage>,
  items: ReadonlyArray<VoiceOutboxItem>,
  thread: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly threadKey: string;
    readonly agentBusy: boolean;
  },
): ReadonlyArray<QueuedThreadMessage> {
  const inQueue = new Set(
    voiceQueueItems(items, thread.threadKey, thread.agentBusy).map((item) => item.id),
  );
  const rows = items
    .filter(
      (item) =>
        item.ownerKey === thread.threadKey &&
        isSentVoiceItem(item) &&
        item.heldMessage === undefined &&
        !inQueue.has(item.id),
    )
    .map((item): QueuedThreadMessage => ({
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      messageId: item.id as MessageId,
      commandId: item.id as CommandId,
      text: voiceItemText(item),
      attachments: [],
      awaitingVoiceId: item.id,
      createdAt: new Date(item.createdAt).toISOString(),
    }));
  const kept = queuedMessages.filter(
    (message) => message.awaitingVoiceId === undefined || !inQueue.has(message.awaitingVoiceId),
  );
  return rows.length === 0 && kept.length === queuedMessages.length
    ? queuedMessages
    : [...kept, ...rows];
}
