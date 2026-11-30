import type {
  VoiceRecordingDisposition,
  VoiceRecordingHandoff,
} from "@t3tools/client-runtime/voice-input";
import { voiceMessagePrefix } from "@t3tools/client-runtime/user-message";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

export const VOICE_SERVER_RECORDING_LIMIT_SECONDS = 30 * 60;
const POLL_INTERVAL_MS = 1_000;
/** As long as the delivery service keeps the app alive; past it the app waits for its return. */
const BACKGROUND_POLL_LIMIT_MS = 30 * 60_000;
/** Long enough for a full upload of a long recording on a slow network. */
const UPLOAD_STALL_MS = 5 * 60_000;
const UPLOAD_ALIVE_REFRESH_MS = 30_000;
/** A refused voice URL is renewed after 2, 4, 8, 16, 32 s; past that its recordings fail. */
const ACCESS_RENEW_BASE_MS = 2_000;
const ACCESS_RENEW_ATTEMPTS = 5;

/** The T3 server refused the voice URL: it expired, or the session it was issued to is gone. */
export class VoiceAccessDeniedError extends Schema.TaggedError<VoiceAccessDeniedError>()(
  "VoiceAccessDeniedError",
  {},
) {
  override get message(): string {
    return "Voice server access denied: 401";
  }
}
const isVoiceAccessDenied = Schema.is(VoiceAccessDeniedError);

/** How far the service got; missing from services before progress reports. */
export type VoiceProgress =
  | { readonly stage: "uploading"; readonly fraction: number }
  | {
      readonly stage: "transcribing";
      /** An estimate from the engine's usual speed: transcription itself reports nothing. */
      readonly fraction: number;
      readonly remainingSeconds: number;
      readonly engine: "cloud" | "local" | null;
      readonly audioSeconds: number;
    };

/**
 * What a recording's status shows besides its phase; `unreachable` comes from this phone,
 * `delivery-retry` from a service whose chat would not take the message yet.
 */
export type VoiceItemProgress =
  | VoiceProgress
  | { readonly stage: "unreachable" }
  | { readonly stage: "delivery-retry"; readonly retryInSeconds: number };

/** A job the service is still receiving: the upload has not finished yet. */
export type VoiceUploadReport = {
  readonly status: "receiving";
  readonly progress: VoiceProgress;
};

export type VoiceJob = {
  readonly status: "queued" | "transcribing" | "sending" | "done" | "failed";
  readonly progress?: VoiceProgress;
  readonly transcript: string | null;
  readonly queuePosition: number | null;
  readonly lastError: string | null;
  /** Failed tries of the current step, and when the next one runs; missing from older services. */
  readonly attempts?: number;
  readonly retryInSeconds?: number | null;
  /** Who this phone belongs to; the service knows it from the token. */
  readonly speaker?: string | null;
  /** Missing from services older than the hand-over. */
  readonly mode?: "draft" | "send";
  readonly steer?: boolean;
};

export type VoiceOutboxPhase = "recording" | "uploading" | "processing" | "no-speech" | "failed";

/** A message waiting in the thread outbox for this transcript. */
export type VoiceHeldMessage = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly messageId: string;
  /** Where the text goes if the message is gone, say because the chat was deleted. */
  readonly draftKey: string;
  /** Typed text or attachments, which go out even if the recording yields no words. */
  readonly sendsAlone: boolean;
  /** Once set, a missing message most likely went out already. */
  readonly releasing?: boolean;
  /** Goes to the running agent the moment the words are in, instead of queueing behind it. */
  readonly steers?: boolean;
};

/** Where the service sends a recording it was handed. */
export type VoiceSendTarget = {
  readonly threadId: string;
  readonly prefixText: string;
  readonly steer: boolean;
};

export type VoiceOutboxItem = {
  readonly id: string;
  readonly ownerKey: string;
  readonly threadId: string | null;
  readonly mode: VoiceRecordingDisposition;
  /** Without a thread the service cannot send, so an open composer sends the finished draft. */
  readonly submitDraft: boolean;
  /** The service steers the running agent with it instead of queueing it. */
  readonly steers?: boolean;
  readonly heldMessage?: VoiceHeldMessage;
  readonly prefixText: string;
  /** The live words at the end of the recording, shown until the transcript replaces them. */
  readonly previewText?: string;
  readonly language: string;
  /** Who uses this phone, from its settings; the service falls back to the name it paired. */
  readonly speaker?: string;
  /** Failed because the voice URL kept being refused; Retry picks up where it stopped. */
  readonly accessLost?: boolean;
  /** Set until the audio has moved into outbox storage. */
  readonly sourceUri: string | null;
  readonly phase: VoiceOutboxPhase;
  readonly remoteStatus: VoiceJob["status"] | null;
  readonly queuePosition: number | null;
  readonly error: string | null;
  /** The words of a recording the service could not deliver, kept for the draft. */
  readonly transcript?: string;
  readonly createdAt: number;
  /** When the current upload attempt began; items of older apps fall back to createdAt. */
  readonly uploadingSince?: number;
  /**
   * Environment whose voice service has this recording; missing in items of older apps, which
   * knew only one. The job lives there, so every later call for it goes there too.
   */
  readonly environmentId?: string;
};

export type VoiceOutboxStore = {
  list(): Promise<ReadonlyArray<VoiceOutboxItem>>;
  save(item: VoiceOutboxItem): Promise<void>;
  remove(id: string): Promise<void>;
  /** Moves the recording out of the evictable cache; false when no audio exists. */
  adoptAudio(item: VoiceOutboxItem): Promise<boolean>;
};

export type VoiceServerClient = {
  /** Idempotent: an upload already scheduled for this id is left alone. */
  enqueueUpload(item: VoiceOutboxItem): void;
  /** Null until the server has the audio, or how much of it arrived while it is uploading. */
  fetchJob(id: string): Promise<VoiceJob | VoiceUploadReport | null>;
  acknowledge(id: string): Promise<void>;
  retry(id: string): Promise<void>;
  /** The service sends the job; "too-late" once it started sending, "missing" before the upload. */
  handOver(id: string, target: VoiceSendTarget): Promise<"handed" | "too-late" | "missing">;
};

export type VoiceOutboxDependencies = {
  readonly store: VoiceOutboxStore;
  /** The client of the voice service in that environment; null while it is not known. */
  readonly getClient: (environmentId: string | undefined) => VoiceServerClient | null;
  /** Asks that environment for a fresh voice URL; getClient then hands out the renewed client. */
  readonly renewAccess: (environmentId: string | undefined) => Promise<void>;
  /** Must resolve only once the text is durably part of the draft. */
  readonly appendDraft: (ownerKey: string, text: string) => Promise<void>;
  /** Without a composer listening the text simply stays in the draft. */
  readonly submitDraft: (ownerKey: string) => void;
  /** An open new-chat screen answers by moving to a thread, see holdThreadMessage. */
  readonly startThread: (ownerKey: string, id: string, previewText: string) => void;
  readonly heldMessages: {
    /** False when the message no longer exists. */
    release(held: VoiceHeldMessage, text: string): Promise<boolean>;
    remove(held: VoiceHeldMessage): Promise<void>;
    /** False when the message no longer exists. */
    setSteering(held: VoiceHeldMessage, steers: boolean): Promise<boolean>;
  };
  /** Shows the words while they are spoken; the recording never depends on it. */
  readonly live: {
    start(id: string, uri: string, language: string): void;
    stop(): void;
    getText(): string;
  };
  /** Starts the thread's agent session while the words are still being recorded and transcribed. */
  readonly warmThread?: (environmentId: string, threadId: string) => void;
  readonly newId: () => string;
  readonly language: () => string;
  readonly speaker: () => string | undefined;
  readonly now: () => number;
};

export type VoiceHandoffTarget = {
  readonly ownerKey: string;
  /** Whose voice service takes the recording. */
  readonly environmentId: string;
  /** Null for a draft without a thread yet; such recordings can only return to the draft. */
  readonly threadId: string | null;
  /** The service only sends text, so attachments have to leave through the composer. */
  readonly sendsThroughDraft: () => boolean;
  readonly readDraftText: () => string;
  readonly clearDraftText: () => void;
  /** Asked when a recording is sent, since the agent may have started or finished meanwhile. */
  readonly steersActiveTurn?: () => boolean;
};

const withTranscript = (prefixText: string, transcript: string) =>
  prefixText ? `${prefixText.trimEnd()}\n\n${transcript}` : transcript;

export const isInFlight = (item: VoiceOutboxItem) =>
  item.phase === "uploading" || item.phase === "processing";

/** Sent, and nothing else can finish it: the audio is not on the server or the phone holds the message. */
export const needsPhone = (item: VoiceOutboxItem) =>
  isInFlight(item) &&
  (item.heldMessage !== undefined || (item.mode === "send" && item.phase === "uploading"));

/**
 * Owns every recording from the first byte until its text has arrived. Items
 * are persisted before anything else happens to them, and an item leaves the
 * outbox only once its text is safe, so a killed app resumes where it stopped.
 */
export class VoiceOutbox {
  private readonly dependencies: VoiceOutboxDependencies;
  private readonly items = new Map<string, VoiceOutboxItem>();
  private readonly listeners = new Set<() => void>();
  private snapshot: ReadonlyArray<VoiceOutboxItem> = [];
  /** Changes every poll, so it stays in memory and never costs a disk write. */
  private readonly progress = new Map<string, VoiceItemProgress>();
  private readonly progressListeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private foreground = false;
  private backgroundedAt: number | null = null;
  /** Per environment: renewals since its URL last worked, and when the next one may run. */
  private readonly accessRenewals = new Map<
    string,
    { attempts: number; nextAt: number; running: boolean }
  >();

  constructor(dependencies: VoiceOutboxDependencies) {
    this.dependencies = dependencies;
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  readonly getSnapshot = () => this.snapshot;

  readonly subscribeProgress = (listener: () => void) => {
    this.progressListeners.add(listener);
    return () => void this.progressListeners.delete(listener);
  };

  readonly getProgress = (id: string): VoiceItemProgress | null => this.progress.get(id) ?? null;

  /** Recordings cut off by a crash are as valuable as finished ones: they become draft text. */
  recover(): Promise<void> {
    return this.enqueue(async () => {
      for (const item of await this.dependencies.store.list()) this.items.set(item.id, item);
      this.publish();
      for (const item of this.items.values()) {
        if (item.phase === "recording") await this.deliver({ ...item, mode: "draft" });
      }
      this.resumeUploads();
    });
  }

  /** Scheduled uploads survive on their own; this covers a client that appeared later. */
  resumeUploads(): void {
    for (const item of this.items.values()) {
      if (item.phase === "uploading")
        this.dependencies.getClient(item.environmentId)?.enqueueUpload(item);
    }
    this.schedulePoll();
  }

  setForeground(foreground: boolean): void {
    this.foreground = foreground;
    this.backgroundedAt = foreground ? null : this.dependencies.now();
    if (foreground) this.resumeUploads();
    else if (this.shouldPoll()) this.schedulePoll();
    else this.cancelPoll();
  }

  createHandoff(target: VoiceHandoffTarget): VoiceRecordingHandoff {
    let id: string | null = null;
    const begin = (uri: string) => {
      const itemId = this.dependencies.newId();
      id = itemId;
      const speaker = this.dependencies.speaker();
      return this.persist({
        id: itemId,
        ownerKey: target.ownerKey,
        threadId: target.threadId,
        mode: "draft",
        submitDraft: false,
        prefixText: "",
        language: this.dependencies.language(),
        ...(speaker ? { speaker } : {}),
        sourceUri: uri,
        phase: "recording",
        remoteStatus: null,
        queuePosition: null,
        error: null,
        createdAt: this.dependencies.now(),
        environmentId: target.environmentId,
      });
    };
    return {
      recordingLimitSeconds: VOICE_SERVER_RECORDING_LIMIT_SECONDS,
      recordingStarted: (uri) => {
        if (target.threadId !== null) {
          this.dependencies.warmThread?.(target.environmentId, target.threadId);
        }
        void this.enqueue(async () => {
          await begin(uri);
          this.dependencies.live.start(id!, uri, this.dependencies.language());
        });
      },
      recordingFinished: (uri, disposition) => {
        const mode = target.threadId === null || target.sendsThroughDraft() ? "draft" : disposition;
        const prefixText = mode === "send" ? target.readDraftText() : "";
        void this.enqueue(async () => {
          const previewText = this.dependencies.live.getText();
          this.dependencies.live.stop();
          if (id === null) await begin(uri);
          const item = this.items.get(id!);
          if (!item) return;
          const submitDraft = disposition === "send" && mode === "draft";
          const finished = {
            ...item,
            mode,
            submitDraft,
            prefixText,
            sourceUri: uri,
            ...(previewText ? { previewText } : {}),
          };
          const delivered: VoiceOutboxItem =
            mode === "send" && target.steersActiveTurn?.()
              ? { ...finished, steers: true }
              : finished;
          // The typed text may only leave the draft once it is stored with the recording.
          await this.persist(delivered);
          if (mode === "send") target.clearDraftText();
          await this.deliver(delivered);
          if (submitDraft) this.dependencies.startThread(target.ownerKey, id!, previewText);
        });
      },
      recordingDiscarded: () => {
        void this.enqueue(async () => {
          this.dependencies.live.stop();
          if (id !== null) await this.forget(id);
        });
      },
    };
  }

  /** A recording of this draft whose words are still on their way. */
  pendingDraftItemId(ownerKey: string): string | null {
    const pending = this.snapshot.filter(
      (item) =>
        item.ownerKey === ownerKey &&
        item.mode === "draft" &&
        !item.heldMessage &&
        isInFlight(item),
    );
    return pending.at(-1)?.id ?? null;
  }

  /**
   * Ties a recording to a message, so nobody has to wait for the transcript
   * and it cannot be left behind. The link is stored first: a crash in between leaves a
   * recording without a message, which ends up in the draft, never the reverse.
   */
  holdThreadMessage(
    id: string,
    held: VoiceHeldMessage,
    ownerKey: string,
    prefixText: string,
    enqueueMessage: () => Promise<void>,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (!item || item.mode !== "draft" || item.heldMessage || !isInFlight(item)) return false;
      await this.holdWith(
        item,
        { ...item, ownerKey, heldMessage: held, submitDraft: false, prefixText },
        enqueueMessage,
      );
      return true;
    });
  }

  /**
   * Hands a dictation still on its way to the service, which then sends it to the thread, so
   * the phone is done once the audio is uploaded. False when the transcript won the race.
   */
  sendThroughService(
    id: string,
    target: {
      readonly ownerKey: string;
      readonly threadId: string;
      readonly prefixText: string;
      readonly steers: boolean;
    },
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (!item || item.mode !== "draft" || item.heldMessage || !isInFlight(item)) return false;
      await this.retarget({ ...item, ...target, mode: "send", submitDraft: false });
      return true;
    });
  }

  setSteering(id: string, steers: boolean): Promise<void> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (!item || !isInFlight(item)) return;
      const held = item.heldMessage;
      if (held) {
        if (await this.dependencies.heldMessages.setSteering(held, steers)) {
          await this.persist({ ...item, heldMessage: { ...held, steers } });
        }
        return;
      }
      if (item.mode === "send") await this.retarget({ ...item, steers });
    });
  }

  /** A failed recording starts over; one whose delivery waits for its next try goes now. */
  retry(id: string): Promise<void> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (item?.phase === "processing" && item.remoteStatus === "sending") {
        await this.dependencies.getClient(item.environmentId)?.retry(id);
        this.setProgress(id, null);
        this.schedulePoll();
        return;
      }
      if (!item || item.phase !== "failed") return;
      if (item.accessLost) {
        this.accessRenewals.delete(item.environmentId ?? "");
        const { accessLost: _, ...rest } = item;
        if (rest.remoteStatus === null) {
          await this.upload(rest);
          return;
        }
        await this.persist({ ...rest, phase: "processing", error: null });
        this.schedulePoll();
        return;
      }
      if (item.sourceUri !== null) {
        await this.deliver(item);
        return;
      }
      if (item.remoteStatus === null) {
        await this.upload(item);
        return;
      }
      await this.dependencies.getClient(item.environmentId)?.retry(id);
      await this.persist({ ...item, phase: "processing", error: null });
      this.schedulePoll();
    });
  }

  /**
   * An upload can be given up too: the service may never take it, see failStalledUpload. So can a
   * recording whose service is out of reach: its live words go to the draft, to send from there.
   */
  dismiss(id: string): Promise<void> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (!item || item.phase === "recording") return;
      if (item.phase === "processing" && this.progress.get(id)?.stage !== "unreachable") return;
      const heard =
        item.transcript ?? (item.phase === "processing" ? item.previewText?.trim() : "");
      const words = heard ? withTranscript(item.prefixText, heard) : item.prefixText;
      if (item.heldMessage) await this.settleHeldMessage(item, item.heldMessage);
      else if (words) await this.dependencies.appendDraft(item.ownerKey, words);
      await this.dependencies
        .getClient(item.environmentId)
        ?.acknowledge(id)
        .catch(() => {});
      await this.forget(id);
    });
  }

  /**
   * Drops a recording in any phase but recording, words and audio included: its chat was deleted
   * before the service finished, so nothing of it is wanted anymore. The caller removes the held
   * message itself.
   */
  discard(id: string): Promise<void> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (!item || item.phase === "recording") return;
      await this.dependencies
        .getClient(item.environmentId)
        ?.acknowledge(id)
        .catch(() => {});
      await this.forget(id);
    });
  }

  poll(): Promise<void> {
    return this.enqueue(async () => {
      for (const item of [...this.items.values()].filter(isInFlight)) {
        const client = this.dependencies.getClient(item.environmentId);
        if (!client) {
          this.setProgress(item.id, { stage: "unreachable" });
          continue;
        }
        try {
          await this.pollItem(client, item);
          this.accessRenewals.delete(item.environmentId ?? "");
        } catch (error) {
          // Offline or a busy draft store: the next poll tries the same item again.
          if (isVoiceAccessDenied(error)) await this.accessDenied(item);
        }
      }
    });
  }

  /**
   * A voice URL ends after a day or with its session, so a refused one is renewed, with backoff.
   * Renewing runs beside the outbox queue: a server slow to answer must not hold up recordings.
   * Once renewals stop helping, the recording fails with its audio kept, so Retry can resume it.
   */
  private async accessDenied(item: VoiceOutboxItem): Promise<void> {
    const key = item.environmentId ?? "";
    const now = this.dependencies.now();
    const state = this.accessRenewals.get(key) ?? { attempts: 0, nextAt: 0, running: false };
    this.accessRenewals.set(key, state);
    if (state.running || now < state.nextAt) return;
    if (state.attempts >= ACCESS_RENEW_ATTEMPTS) {
      await this.persist({
        ...item,
        phase: "failed",
        accessLost: true,
        error: m(msg("The server no longer lets this phone reach its voice service.")),
      });
      this.setProgress(item.id, null);
      return;
    }
    state.attempts += 1;
    state.nextAt = now + ACCESS_RENEW_BASE_MS * 2 ** (state.attempts - 1);
    state.running = true;
    void this.dependencies
      .renewAccess(item.environmentId)
      .catch(() => {})
      .finally(() => {
        state.running = false;
      });
  }

  /** The link is stored before the message exists; a message that cannot be stored undoes it. */
  private async holdWith(
    item: VoiceOutboxItem,
    holding: VoiceOutboxItem,
    enqueueMessage: () => Promise<void>,
  ): Promise<VoiceOutboxItem> {
    await this.persist(holding);
    try {
      await enqueueMessage();
    } catch (error) {
      await this.persist(item);
      throw error;
    }
    return holding;
  }

  /**
   * Stored, then written into the upload metadata, then told to the service; whatever a crash
   * or a lost connection skips, the next poll sees the job differ and tells it again.
   */
  private async retarget(item: VoiceOutboxItem): Promise<void> {
    await this.persist(item);
    await this.dependencies.store.adoptAudio(item);
    const client = this.dependencies.getClient(item.environmentId);
    if (client && item.phase === "processing") await this.handOver(client, item).catch(() => {});
  }

  private async handOver(client: VoiceServerClient, item: VoiceOutboxItem): Promise<void> {
    if (item.threadId === null) return;
    const answer = await client.handOver(item.id, {
      threadId: item.threadId,
      prefixText: item.prefixText,
      steer: item.steers === true,
    });
    // Sending already started: the service's choice stands, so stop asking.
    if (answer === "too-late") await this.persist({ ...item, steers: !item.steers });
  }

  /** Apps before the hand-over held steering messages here; the service sends them now. */
  private async releaseLegacySteer(item: VoiceOutboxItem): Promise<VoiceOutboxItem> {
    const { heldMessage, ...rest } = item;
    if (!heldMessage || item.mode !== "send") return item;
    await this.dependencies.heldMessages.remove(heldMessage);
    const released = { ...rest, steers: heldMessage.steers === true };
    await this.persist(released);
    return released;
  }

  private async pollItem(client: VoiceServerClient, stored: VoiceOutboxItem): Promise<void> {
    const item = await this.releaseLegacySteer(stored);
    let job: VoiceJob | null;
    try {
      const answer = await client.fetchJob(item.id);
      this.setProgress(
        item.id,
        answer?.status === "sending" && (answer.attempts ?? 0) > 0
          ? { stage: "delivery-retry", retryInSeconds: answer.retryInSeconds ?? 0 }
          : (answer?.progress ?? null),
      );
      job = answer?.status === "receiving" ? null : answer;
    } catch (error) {
      // A host without the voice service answers with its web page, which never parses.
      if (await this.failStalledUpload(item)) return;
      this.setProgress(item.id, { stage: "unreachable" });
      throw error;
    }
    // Bytes arriving prove the upload alive, however long a slow network takes for it.
    if (!job && this.progress.get(item.id)?.stage === "uploading" && item.phase === "uploading") {
      const now = this.dependencies.now();
      if (now - (item.uploadingSince ?? item.createdAt) > UPLOAD_ALIVE_REFRESH_MS) {
        await this.persist({ ...item, uploadingSince: now });
      }
      return;
    }
    if (
      job?.mode !== undefined &&
      item.mode === "send" &&
      (job.mode !== "send" || job.steer !== (item.steers === true)) &&
      job.status !== "sending" &&
      !(job.status === "done" && job.mode === "send")
    ) {
      await this.handOver(client, item);
      return;
    }
    if (!job) {
      if (await this.failStalledUpload(item)) return;
      client.enqueueUpload(item);
      if (item.phase !== "uploading") {
        await this.persist({
          ...item,
          phase: "uploading",
          uploadingSince: this.dependencies.now(),
        });
      }
      return;
    }
    if (job.status === "failed") {
      await this.persist({
        ...item,
        phase: "failed",
        remoteStatus: job.status,
        error: job.lastError,
        ...(job.transcript ? { transcript: job.transcript } : {}),
      });
      return;
    }
    if (job.status !== "done") {
      if (
        item.phase === "processing" &&
        item.remoteStatus === job.status &&
        item.queuePosition === job.queuePosition
      ) {
        return;
      }
      await this.persist({
        ...item,
        phase: "processing",
        remoteStatus: job.status,
        queuePosition: job.queuePosition,
      });
      return;
    }

    const transcript = job.transcript?.trim() ?? "";
    const held = item.heldMessage;
    if (!transcript) {
      if (held?.sendsAlone) {
        await this.releaseHeldMessage(held, item, item.prefixText);
        await client.acknowledge(item.id);
        await this.forget(item.id);
        return;
      }
      if (item.prefixText && !held) {
        await this.dependencies.appendDraft(item.ownerKey, item.prefixText);
      }
      await this.persist({ ...item, prefixText: "", phase: "no-speech", remoteStatus: job.status });
      return;
    }
    if (held) {
      await this.releaseHeldMessage(
        held,
        item,
        withTranscript(item.prefixText, transcript),
        voiceMessagePrefix(item.speaker ?? job.speaker),
      );
    } else if (item.mode === "draft") {
      await this.dependencies.appendDraft(item.ownerKey, transcript);
    }
    await client.acknowledge(item.id);
    await this.forget(item.id);
    if (item.submitDraft) this.dependencies.submitDraft(item.ownerKey);
  }

  private async releaseHeldMessage(
    held: VoiceHeldMessage,
    item: VoiceOutboxItem,
    text: string,
    marker = "",
  ): Promise<void> {
    if (!held.releasing) {
      await this.persist({ ...item, heldMessage: { ...held, releasing: true } });
    }
    const released = await this.dependencies.heldMessages.release(held, `${marker}${text}`);
    if (!released && !held.releasing) await this.dependencies.appendDraft(held.draftKey, text);
  }

  /** Typed text and attachments still go out; a message that would stay empty goes away. */
  private async settleHeldMessage(item: VoiceOutboxItem, held: VoiceHeldMessage): Promise<void> {
    if (held.sendsAlone) await this.releaseHeldMessage(held, item, item.prefixText);
    else await this.dependencies.heldMessages.remove(held);
  }

  private async deliver(item: VoiceOutboxItem): Promise<void> {
    if (!(await this.dependencies.store.adoptAudio(item))) {
      await this.persist({
        ...item,
        phase: "failed",
        error: m(msg("The recording could not be saved.")),
      });
      return;
    }
    await this.upload({ ...item, sourceUri: null });
  }

  private async upload(item: VoiceOutboxItem): Promise<void> {
    const uploading: VoiceOutboxItem = {
      ...item,
      phase: "uploading",
      error: null,
      uploadingSince: this.dependencies.now(),
    };
    await this.persist(uploading);
    this.dependencies.getClient(uploading.environmentId)?.enqueueUpload(uploading);
    this.schedulePoll();
  }

  /** Gives the user Retry and Dismiss instead of an upload that never ends; the audio stays. */
  private async failStalledUpload(item: VoiceOutboxItem): Promise<boolean> {
    const since = item.uploadingSince ?? item.createdAt;
    if (item.phase !== "uploading" || this.dependencies.now() - since < UPLOAD_STALL_MS) {
      return false;
    }
    await this.persist({
      ...item,
      phase: "failed",
      error: m(msg("The voice service did not take the recording.")),
    });
    return true;
  }

  private async persist(item: VoiceOutboxItem): Promise<void> {
    await this.dependencies.store.save(item);
    this.items.set(item.id, item);
    this.publish();
  }

  private async forget(id: string): Promise<void> {
    await this.dependencies.store.remove(id);
    this.items.delete(id);
    this.setProgress(id, null);
    this.publish();
  }

  private setProgress(id: string, progress: VoiceItemProgress | null): void {
    const current = this.progress.get(id) ?? null;
    if (JSON.stringify(current) === JSON.stringify(progress)) return;
    if (progress) this.progress.set(id, progress);
    else this.progress.delete(id);
    for (const listener of this.progressListeners) listener();
  }

  private publish(): void {
    this.snapshot = [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const listener of this.listeners) listener();
  }

  private schedulePoll(): void {
    if (this.pollTimer !== null || !this.shouldPoll()) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.poll().finally(() => this.schedulePoll());
    }, POLL_INTERVAL_MS);
  }

  /** In the background only sent messages that still need this phone; a dictation waits for its return. */
  private shouldPoll(): boolean {
    const items = [...this.items.values()];
    if (this.foreground) return items.some(isInFlight);
    return (
      this.backgroundedAt !== null &&
      this.dependencies.now() - this.backgroundedAt < BACKGROUND_POLL_LIMIT_MS &&
      items.some(needsPhone)
    );
  }

  private cancelPoll(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /** One writer at a time: a poll must never race the recording it is about to read. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => {});
    return result;
  }
}
