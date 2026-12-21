import type {
  VoiceRecordingDisposition,
  VoiceRecordingHandoff,
} from "@t3tools/client-runtime/voice-input";
import { voiceMessagePrefix } from "@t3tools/client-runtime/user-message";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { composeVoiceText, fillVoiceMarker, removeVoiceMarkers, voiceMarker } from "./voiceMarkers";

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
/** A host that shows no progress this long is busy or gone: another host takes the recording. */
const HOST_SILENT_MS = 45_000;
/** Cloud tries twice with 15 s plus a quarter of the audio each, then local; past that it hangs. */
const TRANSCRIBE_STUCK_BASE_MS = 90_000;
/**
 * With no other host to move to, a recording without a sign of life fails instead, so the user gets
 * Retry and To draft rather than a bar that never ends. Retry only looks again, so failing early
 * loses nothing: a slow transcription that finishes later is picked up then.
 */
const TRANSCRIBE_GIVE_UP_BASE_MS = 3 * 60_000;
const TRANSCRIBE_GIVE_UP_PER_AUDIO_SECOND_MS = 3_000;
const PROCESSING_GIVE_UP_MS = 10 * 60_000;
const ABANDONED_CLAIM_INTERVAL_MS = 10_000;

/** Starts the error of a recording whose words this phone could not queue for its chat. */
export const PHONE_SEND_FAILED = "This phone could not queue the words";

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
  /** Failed there, but another voice server may still do it (the cloud past its daily cap). */
  readonly elsewhere?: boolean;
};

export type VoiceOutboxPhase = "recording" | "uploading" | "processing" | "no-speech" | "failed";

/** How a recording ended, for problem analytics; never its words. */
export type VoiceOutcome =
  | {
      readonly kind: "done";
      readonly ms: number;
      readonly audioMs: number;
      readonly slow: boolean;
      readonly handedOver: boolean;
    }
  | { readonly kind: "no-speech"; readonly audioMs: number }
  | {
      readonly kind: "failed";
      readonly stage: "upload" | "processing" | "send";
      readonly reason: "stalled" | "unreachable" | "rejected" | "access_denied" | "error";
      readonly audioMs: number;
    };

/** Words later than this past the end of the recording, plus its own length, count as slow. */
const SLOW_BASE_MS = 20_000;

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
  /**
   * Earlier dictations of the same draft that go out in this one's message, before its words:
   * several dictations in a row are one thought. Their words gather in `earlierWords`.
   */
  readonly earlierIds?: ReadonlyArray<string>;
  readonly earlierWords?: Readonly<Record<string, string>>;
  /** Set on an earlier dictation: the recording whose message carries its words. */
  readonly joinedTo?: string;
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
  /** Set when `error` is the voice service's own report, in its English and its terms. */
  readonly errorFromService?: boolean;
  /** The words of a recording the service could not deliver, kept for the draft. */
  readonly transcript?: string;
  readonly createdAt: number;
  /** How long the recording ran, set once it stopped; missing in items of older apps. */
  readonly recordedMs?: number;
  /** When the current upload attempt began; items of older apps fall back to createdAt. */
  readonly uploadingSince?: number;
  /**
   * Environment whose voice service has this recording; missing in items of older apps, which
   * knew only one. The job lives there, so every later call for it goes there too.
   */
  readonly environmentId?: string;
  /**
   * Set once a busy host's recording moved to another one: the thread lives in this environment,
   * so the service at `environmentId` only transcribes and the phone sends the words.
   */
  readonly threadEnvironmentId?: string;
  /** Hosts that had this recording; each gets it once. */
  readonly triedEnvironmentIds?: ReadonlyArray<string>;
  /** Hosts that may still hold the job and must be told not to send it. */
  readonly abandonedEnvironmentIds?: ReadonlyArray<string>;
};

/** The service at `environmentId` would send into a thread that lives elsewhere. */
export const isRelayed = (item: VoiceOutboxItem) => item.threadEnvironmentId !== undefined;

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
  /** Keeps the service from sending the job; "too-late" once it sent or is sending it. */
  claim(id: string): Promise<"claimed" | "too-late" | "missing">;
};

export type VoiceOutboxDependencies = {
  readonly store: VoiceOutboxStore;
  /** The client of the voice service in that environment; null while it is not known. */
  readonly getClient: (environmentId: string | undefined) => VoiceServerClient | null;
  /** Asks that environment for a fresh voice URL; getClient then hands out the renewed client. */
  readonly renewAccess: (environmentId: string | undefined) => Promise<void>;
  /**
   * Puts a recording's words where its marker is in the draft, or after the draft when it has
   * none; empty words only take the marker out. Resolves once the text is durably in the draft.
   */
  readonly placeDraft: (ownerKey: string, id: string, text: string) => Promise<void>;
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
  /** Connected environments with a voice service, in order of preference. */
  readonly availableEnvironments: () => ReadonlyArray<string>;
  /** Queues the words of a relayed recording in its thread; the same id never sends twice. */
  readonly sendToThread: (message: {
    readonly id: string;
    readonly environmentId: string;
    readonly threadId: string;
    readonly text: string;
    readonly steers: boolean;
  }) => Promise<void>;
  readonly newId: () => string;
  readonly language: () => string;
  readonly speaker: () => string | undefined;
  readonly now: () => number;
  /** How long the app was in the background or closed since then; nobody waited meanwhile. */
  readonly awayMsSince?: (since: number) => number;
  readonly reportOutcome?: (outcome: VoiceOutcome) => void;
};

export type VoiceHandoffTarget = {
  readonly ownerKey: string;
  /** Whose voice service takes the recording. */
  readonly environmentId: string;
  /**
   * Where the thread lives when that is not `environmentId`: the service there (the cloud) only
   * transcribes, and the phone sends the words.
   */
  readonly threadEnvironmentId?: string;
  /** Null for a draft without a thread yet; such recordings can only return to the draft. */
  readonly threadId: string | null;
  /** The service only sends text, so attachments have to leave through the composer. */
  readonly sendsThroughDraft: () => boolean;
  readonly readDraftText: () => string;
  readonly clearDraftText: () => void;
  /** Puts the marker of a recording whose words go to the draft where they will land. */
  readonly placeMarker?: (marker: string) => void;
  /** Asked when a recording is sent, since the agent may have started or finished meanwhile. */
  readonly steersActiveTurn?: () => boolean;
};

const withTranscript = (prefixText: string, transcript: string) =>
  prefixText ? `${prefixText.trimEnd()}\n\n${transcript}` : transcript;

/** The words of a recording and of the earlier ones it carries, in the order they were spoken. */
const spokenParts = (item: VoiceOutboxItem, transcript: string) =>
  [
    ...(item.earlierIds ?? []).map((id) => [id, item.earlierWords?.[id] ?? ""] as const),
    [item.id, transcript] as const,
  ] as const;

/** A message's recording that has its words and waits for earlier ones it carries. */
export const waitsForEarlier = (item: VoiceOutboxItem) =>
  item.heldMessage !== undefined && item.transcript !== undefined && item.phase === "processing";

/** A dictation into a draft whose words are still on their way, and not yet part of a message. */
export const isPendingDraftItem = (item: VoiceOutboxItem, ownerKey: string) =>
  item.ownerKey === ownerKey &&
  item.mode === "draft" &&
  !item.heldMessage &&
  item.joinedTo === undefined &&
  isInFlight(item);

export const isInFlight = (item: VoiceOutboxItem) =>
  item.phase === "uploading" || item.phase === "processing";

/**
 * Anything but a recording still running, or words a reachable service is already sending: their
 * message is on the way, and its own retries end in a failure the phone handles.
 */
export const canDismissVoiceItem = (item: VoiceOutboxItem, progress: VoiceItemProgress | null) =>
  item.phase !== "recording" &&
  !(
    item.phase === "processing" &&
    item.remoteStatus === "sending" &&
    progress?.stage !== "unreachable"
  );

/** Earlier recordings a message carries that failed: it waits for the user to retry or drop them. */
export const failedEarlierOf = (
  item: VoiceOutboxItem,
  items: ReadonlyArray<VoiceOutboxItem>,
): ReadonlyArray<VoiceOutboxItem> =>
  items.filter((other) => other.joinedTo === item.id && other.phase === "failed");

/**
 * Sent, and nothing else can finish it: the audio is not on the server or the phone holds the
 * message. A message that only waits for the user to settle a failed earlier recording does not.
 */
export const needsPhone = (item: VoiceOutboxItem, items: ReadonlyArray<VoiceOutboxItem> = []) =>
  isInFlight(item) &&
  !(waitsForEarlier(item) && failedEarlierOf(item, items).length > 0) &&
  (item.heldMessage !== undefined ||
    (item.mode === "send" && (item.phase === "uploading" || isRelayed(item))));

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
  /** Per recording: what its host last reported, and since when; a change is a sign of life. */
  private readonly lastChange = new Map<string, { key: string; at: number }>();
  /** Recordings whose transcription failed once on their host and waits for its retry there. */
  private readonly transcriptionRetrying = new Set<string>();
  /** When the hosts a moved recording left were last told to drop it. */
  private readonly abandonedClaimedAt = new Map<string, number>();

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
        ...(target.threadEnvironmentId !== undefined &&
        target.threadEnvironmentId !== target.environmentId
          ? { threadEnvironmentId: target.threadEnvironmentId }
          : {}),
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
        // Earlier dictations still on their way go out in the same message, which the composer
        // sends: the service would send this recording alone.
        const joinsEarlier =
          disposition === "send" &&
          target.threadId !== null &&
          this.snapshot.some((item) => isPendingDraftItem(item, target.ownerKey));
        const mode =
          target.threadId === null || joinsEarlier || target.sendsThroughDraft()
            ? "draft"
            : disposition;
        // Markers of recordings that failed stay behind in the draft: the service sends plain text.
        const prefixText = mode === "send" ? removeVoiceMarkers(target.readDraftText()).trim() : "";
        void this.enqueue(async () => {
          const previewText = this.dependencies.live.getText();
          this.dependencies.live.stop();
          if (id === null) await begin(uri);
          const item = this.items.get(id!);
          if (!item) return;
          const submitDraft = disposition === "send" && mode === "draft" && !joinsEarlier;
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
          // Before the composer is asked to send: the message reads its words' place from the draft.
          else target.placeMarker?.(voiceMarker(id!, previewText));
          await this.deliver(delivered);
          if (submitDraft) this.dependencies.startThread(target.ownerKey, id!, previewText);
          if (joinsEarlier) this.dependencies.submitDraft(target.ownerKey);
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

  /** The recordings of this draft whose words are still on their way, oldest first. */
  pendingDraftItemIds(ownerKey: string): ReadonlyArray<string> {
    return this.snapshot
      .filter((item) => isPendingDraftItem(item, ownerKey))
      .map((item) => item.id);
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
    earlierIds: ReadonlyArray<string> = [],
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (!item || !isPendingDraftItem(item, item.ownerKey)) return false;
      const earlier = earlierIds.map((earlierId) => this.items.get(earlierId));
      // One whose words already reached the draft is missing from the message's text.
      if (earlier.some((other) => !other || !isPendingDraftItem(other, other.ownerKey))) {
        return false;
      }
      await this.holdWith(
        item,
        {
          ...item,
          ownerKey,
          heldMessage: held,
          submitDraft: false,
          prefixText,
          ...(earlierIds.length > 0 ? { earlierIds: [...earlierIds], earlierWords: {} } : {}),
        },
        enqueueMessage,
      );
      // The message holds the earlier ones through its recording, so these marks only move them
      // out of the composer; a crash before them leaves nothing to lose.
      for (const other of earlier) if (other) await this.persist({ ...other, joinedTo: id });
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
      // Asking the service again would fail the same way; the words are here, so they go from here.
      if (item?.phase === "failed" && this.canSendFromPhone(item)) {
        await this.sendFromPhone(item);
        return;
      }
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
      // A job given up as hung is not failed on the service, which refuses the retry: looking again is the retry.
      await this.dependencies
        .getClient(item.environmentId)
        ?.retry(id)
        .catch(() => {});
      this.lastChange.delete(id);
      // Asked again by the user, so every host gets another turn after this one.
      const { triedEnvironmentIds: _, ...again } = item;
      await this.persist({ ...again, phase: "processing", error: null });
      this.schedulePoll();
    });
  }

  /**
   * Every recording can be given up, whatever the service does with it (see canDismissVoiceItem):
   * the words heard so far go to the draft, the audio goes away. A discarded upload keeps only the
   * typed text, as its dialog says.
   */
  dismiss(id: string): Promise<void> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (!item || !canDismissVoiceItem(item, this.progress.get(id) ?? null)) return;
      const client = this.dependencies.getClient(item.environmentId);
      // A service that would send the words itself must not send them after they went to the draft.
      if (item.phase === "processing" && item.mode === "send" && !isRelayed(item) && client) {
        if ((await client.claim(id).catch(() => null)) === "too-late") return;
      }
      const heard =
        item.transcript?.trim() ||
        (item.phase === "uploading" ? "" : item.previewText?.trim()) ||
        "";
      const carrier = this.carrierOf(item);
      const held = item.heldMessage;
      if (carrier) {
        await this.joinCarrier(carrier, item, heard);
      } else if (held) {
        await this.settleHeldMessage(item, held);
        await this.releaseEarlier(item);
        // Earlier recordings that finished gave their words to this one; the others go back to
        // the draft, so their markers keep their words' place.
        const heardSoFar = spokenParts(item, heard).filter(
          ([partId]) => partId === item.id || item.earlierWords?.[partId] !== undefined,
        );
        const left = heardSoFar.reduce(
          (text, [partId, words]) => this.withOwnWords(text, partId, words.trim()),
          held.sendsAlone
            ? ""
            : removeVoiceMarkers(item.prefixText, new Set([item.id, ...(item.earlierIds ?? [])])),
        );
        if (left) await this.dependencies.placeDraft(held.draftKey, item.id, left);
      } else {
        await this.dependencies.placeDraft(
          item.ownerKey,
          item.id,
          heard ? withTranscript(item.prefixText, heard) : item.prefixText,
        );
      }
      await this.dependencies
        .getClient(item.environmentId)
        ?.acknowledge(id)
        .catch(() => {});
      await this.forget(id);
      if (carrier) await this.finishWhenComplete(carrier.id);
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
      for (const { id } of [...this.items.values()].filter(isInFlight)) {
        // Read again: an earlier recording finishing in this round stores its words on its carrier.
        const listed = this.items.get(id);
        if (!listed || !isInFlight(listed)) continue;
        // Its job is done; it only waits for the earlier recordings it carries. Looking again
        // costs nothing and finishes one whose last earlier recording landed before a crash.
        if (waitsForEarlier(listed)) {
          await this.finishWhenComplete(listed.id);
          continue;
        }
        const item = await this.settleAbandoned(listed);
        if (!item) continue;
        const client = this.dependencies.getClient(item.environmentId);
        if (!client) {
          this.setProgress(item.id, { stage: "unreachable" });
        } else {
          try {
            await this.pollItem(client, item);
            this.accessRenewals.delete(item.environmentId ?? "");
          } catch (error) {
            // Offline or a busy draft store: the next poll tries the same item again.
            if (isVoiceAccessDenied(error)) await this.accessDenied(item);
          }
        }
        const after = this.items.get(item.id);
        if (after && isInFlight(after)) await this.moveIfStuck(after, client);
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
      this.reportFailed(item, "access_denied");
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
    if (item.threadId === null || isRelayed(item)) return;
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
      if (job?.status === "queued" && (job.attempts ?? 0) > 0) {
        this.transcriptionRetrying.add(item.id);
      } else this.transcriptionRetrying.delete(item.id);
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
      !isRelayed(item) &&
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
    // The cloud past its cap, say: a host with its own whisper may still do it.
    if (job.status === "failed" && job.elsewhere === true && (await this.moveOn(item, client))) {
      return;
    }
    if (job.status === "failed") {
      const failed: VoiceOutboxItem = {
        ...item,
        phase: "failed",
        remoteStatus: job.status,
        error: job.lastError,
        errorFromService: true,
        ...(job.transcript ? { transcript: job.transcript } : {}),
        ...(job.speaker && !item.speaker ? { speaker: job.speaker } : {}),
      };
      // Words the service could not deliver are not lost to it: this phone sends them itself.
      if (this.canSendFromPhone(failed)) await this.sendFromPhone(failed);
      else {
        // The service has the job, so whatever this phone last saw, it failed in processing.
        this.reportFailed({ ...item, phase: "processing" }, "error");
        await this.persist(failed);
      }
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
    const carrier = this.carrierOf(item);
    if (carrier) {
      await this.joinCarrier(carrier, item, transcript);
      await client.acknowledge(item.id);
      await this.forget(item.id);
      await this.finishWhenComplete(carrier.id);
      return;
    }
    if (item.earlierIds !== undefined && item.heldMessage) {
      await this.persist({
        ...item,
        phase: "processing",
        transcript,
        remoteStatus: job.status,
        ...(job.speaker && !item.speaker ? { speaker: job.speaker } : {}),
      });
      await client.acknowledge(item.id);
      await this.finishWhenComplete(item.id);
      return;
    }
    const held = item.heldMessage;
    if (!transcript) {
      if (held?.sendsAlone) {
        await this.releaseHeldMessage(held, item, removeVoiceMarkers(item.prefixText).trim());
        await client.acknowledge(item.id);
        await this.forget(item.id);
        return;
      }
      // Typed text returns to the draft; a dictation's marker goes, nothing will fill it.
      if (!held) await this.dependencies.placeDraft(item.ownerKey, item.id, item.prefixText);
      this.report({ kind: "no-speech", audioMs: item.recordedMs ?? 0 });
      await this.persist({ ...item, prefixText: "", phase: "no-speech", remoteStatus: job.status });
      return;
    }
    if (held) {
      await this.releaseHeldMessage(
        held,
        item,
        composeVoiceText(item.prefixText, [[item.id, transcript]]),
        voiceMessagePrefix(item.speaker ?? job.speaker),
      );
    } else if (item.mode === "draft") {
      await this.dependencies.placeDraft(item.ownerKey, item.id, transcript);
    } else if (item.threadEnvironmentId !== undefined && item.threadId !== null) {
      await this.dependencies.sendToThread({
        id: item.id,
        environmentId: item.threadEnvironmentId,
        threadId: item.threadId,
        text: `${voiceMessagePrefix(item.speaker ?? job.speaker)}${withTranscript(item.prefixText, transcript)}`,
        steers: item.steers === true,
      });
    }
    await client.acknowledge(item.id);
    this.reportDone(item);
    await this.forget(item.id);
    if (item.submitDraft) this.dependencies.submitDraft(item.ownerKey);
  }

  /** The recording whose message carries this earlier one's words, while it waits for them. */
  private carrierOf(item: VoiceOutboxItem): VoiceOutboxItem | null {
    for (const other of this.items.values()) {
      if (other.heldMessage && other.earlierIds?.includes(item.id)) return other;
    }
    return null;
  }

  /** Stored with the carrier first, so a crash before the earlier one is forgotten loses nothing. */
  private async joinCarrier(
    carrier: VoiceOutboxItem,
    earlier: VoiceOutboxItem,
    words: string,
  ): Promise<void> {
    if (carrier.earlierWords?.[earlier.id] !== undefined) return;
    await this.persist({
      ...carrier,
      earlierWords: { ...carrier.earlierWords, [earlier.id]: words },
    });
  }

  /** Sends the message once its own words and those of every earlier recording are in. */
  private async finishWhenComplete(id: string): Promise<void> {
    const item = this.items.get(id);
    const held = item?.heldMessage;
    if (!item || !held || !waitsForEarlier(item)) return;
    const missing = (item.earlierIds ?? []).some(
      (earlierId) => item.earlierWords?.[earlierId] === undefined && this.items.has(earlierId),
    );
    if (missing) return;
    const parts = spokenParts(item, item.transcript ?? "");
    if (parts.some(([, words]) => words.trim())) {
      await this.releaseHeldMessage(
        held,
        item,
        composeVoiceText(item.prefixText, parts),
        voiceMessagePrefix(item.speaker),
      );
    } else if (held.sendsAlone) {
      await this.releaseHeldMessage(held, item, removeVoiceMarkers(item.prefixText).trim());
    } else {
      const { transcript: _, ...rest } = item;
      this.report({ kind: "no-speech", audioMs: item.recordedMs ?? 0 });
      await this.persist({ ...rest, prefixText: "", phase: "no-speech" });
      return;
    }
    this.reportDone(item);
    await this.forget(item.id);
  }

  /** A message given up without its words leaves its earlier recordings to the draft again. */
  private async releaseEarlier(item: VoiceOutboxItem): Promise<void> {
    for (const earlierId of item.earlierIds ?? []) {
      const earlier = this.items.get(earlierId);
      if (!earlier) continue;
      const { joinedTo: _, ...rest } = earlier;
      await this.persist(rest);
    }
  }

  /** Transcribed but not delivered, for a thread this phone can reach on its own. */
  private canSendFromPhone(item: VoiceOutboxItem): boolean {
    return (
      item.mode === "send" &&
      item.threadId !== null &&
      item.heldMessage === undefined &&
      Boolean(item.transcript?.trim()) &&
      (item.threadEnvironmentId ?? item.environmentId) !== undefined
    );
  }

  /**
   * Queues the words in the thread outbox under the recording's id, so a second try replaces the
   * queued copy. Only then does the service forget the job; until then the words stay here.
   */
  private async sendFromPhone(item: VoiceOutboxItem): Promise<void> {
    const transcript = item.transcript?.trim() ?? "";
    try {
      await this.dependencies.sendToThread({
        id: item.id,
        environmentId: (item.threadEnvironmentId ?? item.environmentId)!,
        threadId: item.threadId!,
        text: `${voiceMessagePrefix(item.speaker)}${withTranscript(item.prefixText, transcript)}`,
        steers: item.steers === true,
      });
    } catch (error) {
      this.report({
        kind: "failed",
        stage: "send",
        reason: "error",
        audioMs: item.recordedMs ?? 0,
      });
      await this.persist({
        ...item,
        phase: "failed",
        error: `${PHONE_SEND_FAILED}: ${error instanceof Error ? error.message : String(error)}`,
        errorFromService: false,
      });
      return;
    }
    await this.dependencies
      .getClient(item.environmentId)
      ?.acknowledge(item.id)
      .catch(() => {});
    this.reportDone(item);
    await this.forget(item.id);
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
    if (!released && !held.releasing) {
      await this.dependencies.placeDraft(held.draftKey, item.id, text);
    }
  }

  /** Typed text and attachments still go out; a message that would stay empty goes away. */
  private async settleHeldMessage(item: VoiceOutboxItem, held: VoiceHeldMessage): Promise<void> {
    if (held.sendsAlone) {
      await this.releaseHeldMessage(held, item, removeVoiceMarkers(item.prefixText).trim());
    } else await this.dependencies.heldMessages.remove(held);
  }

  /** The recording's words in place of its marker, or after the text. */
  private withOwnWords(text: string, id: string, words: string): string {
    const filled = fillVoiceMarker(text, id, words);
    if (filled) return filled.text.trim();
    return words ? withTranscript(text.trim(), words) : text.trim();
  }

  private async deliver(item: VoiceOutboxItem): Promise<void> {
    if (!(await this.dependencies.store.adoptAudio(item))) {
      this.reportFailed(item, "error");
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

  /**
   * A host that stops answering, stops taking the upload, or hangs in a transcription is busy
   * or gone, so the recording moves to the next connected host that has not had it. That host
   * only transcribes; the phone sends the words, since only a thread's own host can send into it.
   */
  private async moveIfStuck(
    item: VoiceOutboxItem,
    client: VoiceServerClient | null,
  ): Promise<void> {
    if (item.environmentId === undefined || !this.isStuck(item)) return;
    if (!(await this.moveOn(item, client))) await this.failIfHung(item);
  }

  /** False when every connected host had the recording already, so it stays where it is. */
  private async moveOn(item: VoiceOutboxItem, client: VoiceServerClient | null): Promise<boolean> {
    const from = item.environmentId;
    if (from === undefined) return false;
    const tried = new Set([...(item.triedEnvironmentIds ?? []), from]);
    const next = this.dependencies.availableEnvironments().find((id) => !tried.has(id));
    if (next === undefined) return false;
    // A host that answers is told first; one already sending keeps the recording.
    if (client && item.phase === "processing") {
      if ((await client.claim(item.id).catch(() => null)) === "too-late") return true;
    }
    const moved: VoiceOutboxItem = {
      ...item,
      environmentId: next,
      ...(item.threadId !== null && !isRelayed(item) ? { threadEnvironmentId: from } : {}),
      triedEnvironmentIds: [...tried],
      // A stalled upload may still land there, so the host is told until it confirms.
      abandonedEnvironmentIds: [...new Set([...(item.abandonedEnvironmentIds ?? []), from])],
      remoteStatus: null,
      queuePosition: null,
    };
    this.lastChange.delete(item.id);
    this.transcriptionRetrying.delete(item.id);
    this.setProgress(item.id, null);
    await this.persist(moved);
    // Rewrites the upload metadata: the new host must not send into a thread it does not have.
    await this.dependencies.store.adoptAudio(moved);
    await this.upload(moved);
    return true;
  }

  private isStuck(item: VoiceOutboxItem): boolean {
    const progress = this.progress.get(item.id) ?? null;
    if (item.remoteStatus === "sending" || progress?.stage === "delivery-retry") return false;
    if (this.transcriptionRetrying.has(item.id)) return true;
    const key = JSON.stringify([
      item.environmentId,
      item.phase,
      item.remoteStatus,
      item.queuePosition,
      progress?.stage ?? null,
      progress?.stage === "uploading" ? progress.fraction : null,
    ]);
    const now = this.dependencies.now();
    const last = this.lastChange.get(item.id);
    if (last?.key !== key) {
      this.lastChange.set(item.id, { key, at: now });
      return false;
    }
    const quiet = now - last.at;
    if (progress?.stage === "transcribing") {
      return quiet > TRANSCRIBE_STUCK_BASE_MS + progress.audioSeconds * 1_000;
    }
    if (item.phase === "processing" && progress?.stage !== "unreachable") {
      return quiet > TRANSCRIBE_STUCK_BASE_MS;
    }
    return quiet > HOST_SILENT_MS;
  }

  private async failIfHung(item: VoiceOutboxItem): Promise<void> {
    const last = this.lastChange.get(item.id);
    const progress = this.progress.get(item.id) ?? null;
    if (!last || item.phase !== "processing" || progress?.stage === "unreachable") return;
    const limit =
      progress?.stage === "transcribing"
        ? TRANSCRIBE_GIVE_UP_BASE_MS +
          progress.audioSeconds * TRANSCRIBE_GIVE_UP_PER_AUDIO_SECOND_MS
        : PROCESSING_GIVE_UP_MS;
    if (this.dependencies.now() - last.at <= limit) return;
    this.lastChange.delete(item.id);
    this.setProgress(item.id, null);
    this.reportFailed(item, "stalled");
    await this.persist({
      ...item,
      phase: "failed",
      error: m(msg("The transcription did not finish. Retry to check again.")),
      errorFromService: false,
    });
  }

  /**
   * Tells the hosts a recording left to keep it to themselves. One that sent it anyway already
   * delivered the message, so the moved copy goes away instead of sending it twice.
   */
  private async settleAbandoned(item: VoiceOutboxItem): Promise<VoiceOutboxItem | null> {
    const abandoned = item.abandonedEnvironmentIds ?? [];
    if (abandoned.length === 0) return item;
    const now = this.dependencies.now();
    if (now - (this.abandonedClaimedAt.get(item.id) ?? 0) < ABANDONED_CLAIM_INTERVAL_MS) {
      return item;
    }
    this.abandonedClaimedAt.set(item.id, now);
    const left: Array<string> = [];
    for (const environmentId of abandoned) {
      const client = this.dependencies.getClient(environmentId);
      const answer = client ? await client.claim(item.id).catch(() => null) : null;
      if (answer === "claimed") {
        await client?.acknowledge(item.id).catch(() => {});
        continue;
      }
      if (answer === "too-late") {
        await client?.acknowledge(item.id).catch(() => {});
        if (item.mode !== "send") continue;
        await this.dependencies
          .getClient(item.environmentId)
          ?.acknowledge(item.id)
          .catch(() => {});
        this.reportDone(item);
        await this.forget(item.id);
        return null;
      }
      left.push(environmentId);
    }
    if (left.length === abandoned.length) return item;
    const settled = { ...item, abandonedEnvironmentIds: left };
    await this.persist(settled);
    return settled;
  }

  /** Gives the user Retry and Dismiss instead of an upload that never ends; the audio stays. */
  private async failStalledUpload(item: VoiceOutboxItem): Promise<boolean> {
    const since = item.uploadingSince ?? item.createdAt;
    if (item.phase !== "uploading" || this.dependencies.now() - since < UPLOAD_STALL_MS) {
      return false;
    }
    this.reportFailed(item, "stalled");
    await this.persist({
      ...item,
      phase: "failed",
      error: m(msg("The voice service did not take the recording.")),
    });
    return true;
  }

  private async persist(next: VoiceOutboxItem): Promise<void> {
    const stopped =
      next.phase !== "recording" &&
      next.recordedMs === undefined &&
      this.items.get(next.id)?.phase === "recording";
    const item = stopped
      ? { ...next, recordedMs: Math.max(0, this.dependencies.now() - next.createdAt) }
      : next;
    await this.dependencies.store.save(item);
    this.items.set(item.id, item);
    this.publish();
  }

  private report(outcome: VoiceOutcome): void {
    try {
      this.dependencies.reportOutcome?.(outcome);
    } catch {}
  }

  private reportFailed(item: VoiceOutboxItem, reason: "stalled" | "access_denied" | "error"): void {
    const stage =
      item.phase === "uploading" || item.phase === "recording" ? "upload" : "processing";
    const audioMs =
      item.recordedMs ??
      (item.phase === "recording" ? Math.max(0, this.dependencies.now() - item.createdAt) : 0);
    this.report({ kind: "failed", stage, reason, audioMs });
  }

  /**
   * The words reached their place; `ms` counts from the end of the recording. Words picked up
   * once the app is back are not slow: only time in the foreground counts for `slow`.
   */
  private reportDone(item: VoiceOutboxItem): void {
    const audioMs = item.recordedMs ?? 0;
    const recordedAt = item.createdAt + audioMs;
    const ms = Math.max(0, this.dependencies.now() - recordedAt);
    const waitedMs = ms - (this.dependencies.awayMsSince?.(recordedAt) ?? 0);
    this.report({
      kind: "done",
      ms,
      audioMs,
      slow: waitedMs > SLOW_BASE_MS + audioMs,
      handedOver: isRelayed(item) || (item.triedEnvironmentIds?.length ?? 0) > 1,
    });
  }

  private async forget(id: string): Promise<void> {
    await this.dependencies.store.remove(id);
    this.items.delete(id);
    this.lastChange.delete(id);
    this.transcriptionRetrying.delete(id);
    this.abandonedClaimedAt.delete(id);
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
      items.some((item) => needsPhone(item, items))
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
