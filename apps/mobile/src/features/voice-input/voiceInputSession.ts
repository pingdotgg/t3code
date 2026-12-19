import type { EnvironmentId } from "@t3tools/contracts";
import {
  type prepareMobileSpeechCleanup,
  VoiceInputController,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceRecordingHandler,
  type VoiceInputPhase,
  type VoiceInputState,
  type VoiceTranscriptSegment,
} from "@t3tools/client-runtime/voice-input";

import type { DraftComposerImageAttachment } from "../../lib/composerImages";
import { VoiceInputMeter } from "./voiceInputMetering";
import { resolvePendingDictationSend } from "./voiceInputPresentation";

const VOICE_METERING_INTERVAL_MS = 80;
const NO_SPEECH_NOTE_MS = 2_500;
const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

type StagedMarkup = {
  readonly text: string;
  readonly attachment: DraftComposerImageAttachment;
  readonly discard: () => void;
};

export type VoiceTranscriptFinalizer = (input: {
  readonly transcript: string;
  readonly segments: ReadonlyArray<VoiceTranscriptSegment>;
  readonly durationMs: number;
  readonly signal: AbortSignal;
}) => Promise<string | StagedMarkup | null>;

export type VoiceInputTarget = {
  readonly environmentId?: EnvironmentId | undefined;
  readonly ownerKey: string;
  readonly label?: string;
  /** Brings the draft being dictated into back on screen. */
  readonly open?: () => void;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  /** Editable drafts can change text during dictation, but a reset still invalidates the recording. */
  readonly readResetGeneration?: (() => number) | undefined;
  readonly commitDraft: (
    ...args: [
      ...Parameters<VoiceInputControllerDependencies["commitDraft"]>,
      attachment?: DraftComposerImageAttachment,
    ]
  ) => void;
  readonly beginMarkup?: () => void;
  readonly recordingHandler?: VoiceRecordingHandler | null;
  readonly onSegments?: (segments: ReadonlyArray<VoiceTranscriptSegment>) => void;
  readonly finalizeTranscript?: VoiceTranscriptFinalizer;
  readonly hasMarkup?: () => boolean;
  readonly timeline?: {
    readonly maxDurationMs: number;
    readonly onSegments?: (segments: ReadonlyArray<VoiceTranscriptSegment>) => void;
  };
};

export type VoiceInputSnapshot = {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly captureConfirmed: boolean;
  readonly focusedOwners: ReadonlySet<string>;
  /** The owner waiting for a transcript or recording before sending. */
  readonly pendingSendOwnerKey: string | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly rawAudio: boolean;
};

export type VoiceRecordingSample = {
  readonly durationMillis: number;
  readonly metering: number | undefined;
};

export type VoiceInputSessionDependencies = Omit<
  VoiceInputControllerDependencies,
  | "readDraft"
  | "waitForDraft"
  | "commitDraft"
  | "onDraftCommitted"
  | "onStateChange"
  | "postProcess"
  | "getRecordingHandler"
  | "canStart"
> & {
  readonly prepareCleanup?: (
    environmentId?: EnvironmentId,
  ) => ReturnType<typeof prepareMobileSpeechCleanup>;
  readonly canStart: (rawAudio: boolean) => boolean;
  /** Reads the live recorder, or null when it is not capturing. */
  readonly sampleRecording: () => VoiceRecordingSample | null;
  readonly onCaptureConfirmed: () => void;
  /** Holds the screen awake while recording; returns the release. */
  readonly keepAwake: () => () => void;
};

export function createVoiceInputTarget(
  ownerKey: string,
  readText: () => string | null,
  commitDraft: VoiceInputTarget["commitDraft"],
  selection: VoiceDraftSnapshot["selection"] | (() => VoiceDraftSnapshot["selection"]),
): VoiceInputTarget {
  return {
    ownerKey,
    readDraft: () => {
      const text = readText();
      if (text === null) return null;
      return {
        ownerKey,
        text,
        selection: typeof selection === "function" ? selection() : selection,
      };
    },
    commitDraft,
  };
}

/**
 * The app's single voice input: it owns the controller, the recording-only
 * side effects (keep-awake, metering) and publishes what the UI renders.
 */
export class VoiceInputSession {
  readonly controller: VoiceInputController;
  private readonly dependencies: VoiceInputSessionDependencies;
  private target: VoiceInputTarget | null = null;
  private nextTranscriptId = 0;
  private transcript: {
    id: number;
    text: string;
    rebase: NonNullable<Parameters<VoiceInputTarget["commitDraft"]>[2]>;
  } | null = null;
  private startRevision: string | number | null = null;
  private pendingSend: {
    readonly ownerKey: string;
    readonly send: () => void;
    committed: boolean;
  } | null = null;
  private snapshot: VoiceInputSnapshot = {
    state: IDLE_STATE,
    ownerKey: null,
    label: null,
    captureConfirmed: false,
    focusedOwners: new Set(),
    pendingSendOwnerKey: null,
    draftHadText: false,
    rawAudio: false,
  };
  private readonly listeners = new Set<() => void>();
  readonly audioLevels = new VoiceInputMeter();
  private releaseKeepAwake: (() => void) | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private recordingLimit: ReturnType<typeof setTimeout> | undefined;
  private recordedMs = 0;

  constructor(dependencies: VoiceInputSessionDependencies) {
    this.dependencies = dependencies;
    let cleanup: ReturnType<typeof prepareMobileSpeechCleanup> | undefined;
    let segments: readonly VoiceTranscriptSegment[] = [];
    let staged: StagedMarkup | undefined;
    this.controller = new VoiceInputController({
      ...dependencies,
      canStart: () => dependencies.canStart(this.snapshot.rawAudio),
      getTranscriber: () => {
        const transcriber = dependencies.getTranscriber();
        const target = this.target;
        const onSegments = target?.timeline?.onSegments ?? target?.onSegments;
        const finalize = target?.finalizeTranscript;
        if (!transcriber) return null;
        cleanup = dependencies.prepareCleanup?.(target?.environmentId);
        segments = [];
        const style = cleanup?.style ?? "clean";
        return {
          prepare: async (options) => {
            const prepared = await transcriber.prepare({
              ...options,
              cleanupStyle: style,
              ...(onSegments || finalize
                ? {
                    onSegments: (captured) => {
                      if (options.signal.aborted) return;
                      segments = captured;
                      onSegments?.(captured);
                    },
                  }
                : {}),
            });
            if (!finalize) return prepared;
            // Silent recordings can still contain ink. All other errors remain transcription failures.
            const recoverSilence = (error: unknown) => {
              if (isNoSpeechTranscriptionError(error)) return "";
              throw error;
            };
            const { start, streaming } = prepared;
            return {
              get locale() {
                return prepared.locale;
              },
              ...(start ? { start: (uri, input) => start(uri, input).catch(recoverSilence) } : {}),
              ...(streaming
                ? {
                    streaming: { finish: (input) => streaming.finish(input).catch(recoverSilence) },
                  }
                : {}),
              transcribe: (uri, input) => prepared.transcribe(uri, input).catch(recoverSilence),
              finalize: async (transcript, signal) => {
                const result = await finalize({
                  transcript,
                  segments,
                  durationMs: Math.max(this.recordedMs, segments.at(-1)?.endMs ?? 0),
                  signal,
                });
                if (result === null || typeof result === "string") return result;
                if (signal.aborted) {
                  result.discard();
                  return null;
                }
                // The controller releases its signal after every exit, including stale drafts.
                staged = result;
                signal.addEventListener(
                  "abort",
                  () => {
                    if (staged === result) {
                      staged = undefined;
                      result.discard();
                    }
                  },
                  { once: true },
                );
                return result.text;
              },
            };
          },
        };
      },
      postProcess: (text, options) => {
        // The composer always collects timings, even when the speaker never drew a mark.
        const narration = this.target?.hasMarkup?.() === false ? [] : segments;
        const request = cleanup?.postProcess(text, options.signal, narration);
        if (!request) return null;
        return request.then((result) => {
          if (!options.signal.aborted && narration.length > 0) segments = result.segments;
          return result.text;
        });
      },
      getRecordingHandler: () => this.target?.recordingHandler ?? null,
      onStateChange: (state) => {
        if (state.phase === "idle" || state.phase === "error") {
          segments = [];
          cleanup = undefined;
        }
        this.handleStateChange(state);
      },
      waitForDraft: (signal) => this.target?.waitForDraft?.(signal),
      readDraft: () => {
        const draft = this.target?.readDraft() ?? null;
        const revision = this.target?.readResetGeneration?.() ?? draft?.text;
        return revision === this.startRevision ? draft : null;
      },
      commitDraft: (text, selection, rebase) => {
        if (staged) {
          this.target?.commitDraft(text, selection, rebase, staged.attachment);
          staged = undefined;
        } else {
          this.target?.commitDraft(text, selection, rebase);
        }
        // Native events can outlive the hook that started the recording, including after navigation.
        if (rebase && this.target?.readResetGeneration) {
          this.transcript = { id: ++this.nextTranscriptId, text, rebase };
        }
      },
      onDraftCommitted: () => {
        if (this.pendingSend?.ownerKey === this.ownerKey) this.pendingSend.committed = true;
      },
    });
  }

  dictationEditFor(ownerKey: string | null) {
    const current = () =>
      ownerKey !== null &&
      this.ownerKey === ownerKey &&
      this.target?.readResetGeneration?.() === this.startRevision
        ? this.transcript
        : null;
    return {
      idFor: (value: string) => {
        const pending = current();
        return pending?.text === value ? pending.id : undefined;
      },
      rebase: (event: {
        value: string;
        selection: VoiceDraftSnapshot["selection"];
        dictationId?: number;
      }) => {
        const pending = current();
        if (!pending || !ownerKey) return;
        if (
          event.dictationId === undefined ||
          event.dictationId === pending.id ||
          pending.text !== this.target?.readDraft()?.text
        ) {
          this.transcript = null;
          return;
        }
        const result = pending.rebase(
          { ownerKey, text: event.value, selection: event.selection },
          "text" in event ? "paste" : undefined,
        );
        if (result.kind !== "commit") return;
        pending.text = result.text;
        return { value: result.text, selection: result.selection };
      },
    };
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  get label(): string | null {
    return this.target?.label ?? null;
  }

  get elapsedMs(): number {
    return this.recordedMs;
  }

  openDraft(): void {
    this.target?.open?.();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSnapshot => this.snapshot;

  setOwnerFocused(ownerKey: string, focused: boolean): void {
    // A draft the user left never sends on its own; its transcript still lands in it.
    const dropsSend = !focused && this.pendingSend?.ownerKey === ownerKey;
    if (dropsSend) this.pendingSend = null;
    if (this.snapshot.focusedOwners.has(ownerKey) === focused && !dropsSend) return;
    const focusedOwners = new Set(this.snapshot.focusedOwners);
    if (focused) focusedOwners.add(ownerKey);
    else focusedOwners.delete(ownerKey);
    this.publish({
      ...this.snapshot,
      focusedOwners,
      pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
    });
  }

  cancel(ownerKey: string | null): void {
    if (ownerKey !== null && this.ownerKey === ownerKey) this.controller.cancel();
  }

  // The first visible note starts the deadline. Moving between the composer and pill
  // must not restart it or announce the same result twice.
  showSilenceNote(): boolean {
    const { state } = this.snapshot;
    if (state.errorCode !== "no-speech" || this.silenceTimer !== undefined) return false;
    this.silenceTimer = setTimeout(() => {
      if (this.snapshot.state === state) this.controller.cancel();
    }, NO_SPEECH_NOTE_MS);
    return true;
  }

  retry(): Promise<void> {
    // Raw audio needs the composer's current attachment limits. A walkthrough needs a fresh canvas.
    if (
      !this.target ||
      this.target.recordingHandler ||
      this.target.timeline ||
      this.snapshot.state.phase !== "error"
    )
      return Promise.resolve();
    return this.start(this.target);
  }

  /** Finish recording and send once the audio or transcript is in the owner's draft. */
  queueSend(ownerKey: string, send: () => void): boolean {
    const phase = this.controller.currentState.phase;
    if (
      this.ownerKey !== ownerKey ||
      this.target?.timeline ||
      this.pendingSend !== null ||
      (phase !== "recording" && phase !== "transcribing" && phase !== "post-processing")
    ) {
      return false;
    }
    this.pendingSend = { ownerKey, send, committed: false };
    this.publish({ ...this.snapshot, pendingSendOwnerKey: ownerKey });
    if (phase === "recording") void this.controller.stop();
    return true;
  }

  start(target: VoiceInputTarget): Promise<void> {
    const rawAudio = Boolean(target.recordingHandler);
    if (!this.dependencies.canStart(rawAudio)) return Promise.resolve();
    if (voiceInputBlocksSubmission(this.controller.currentState)) return Promise.resolve();
    this.pendingSend = null;
    this.transcript = null;
    this.target = target;
    target.beginMarkup?.();
    const draft = target.readDraft();
    this.startRevision = target.readResetGeneration?.() ?? draft?.text ?? null;
    this.publish({
      ...this.snapshot,
      rawAudio,
      draftHadText: (draft?.text.trim().length ?? 0) > 0,
    });
    return this.controller.start();
  }

  dispose(): void {
    clearTimeout(this.silenceTimer);
    this.pendingSend = null;
    this.controller.dispose();
    this.stopRecordingActivity();
    this.listeners.clear();
  }

  private handleStateChange(state: VoiceInputState): void {
    if (this.silenceTimer !== undefined && this.snapshot.state !== state) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = undefined;
    }
    const previousPhase = this.snapshot.state.phase;
    let captureConfirmed = this.snapshot.captureConfirmed;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") this.stopRecordingActivity();
      if (capturesAudio(state.phase)) {
        this.audioLevels.reset();
        this.recordedMs = 0;
        captureConfirmed = false;
      }
    }
    const pendingSend = this.pendingSend;
    const sendStep = pendingSend
      ? resolvePendingDictationSend({
          phase: state.phase,
          committed: pendingSend.committed,
          sameOwner: pendingSend.ownerKey === this.ownerKey,
        })
      : null;
    if (sendStep === "send" || sendStep === "clear") this.pendingSend = null;
    if (state.phase === "idle" && (this.target?.recordingHandler || this.target?.timeline))
      this.target = null;
    this.publish({
      ...this.snapshot,
      state,
      rawAudio: Boolean(this.target?.recordingHandler),
      ownerKey: this.ownerKey,
      label: this.label,
      captureConfirmed,
      pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
    });
    if (sendStep === "send") pendingSend?.send();
    if (
      state.phase === "recording" &&
      previousPhase !== "recording" &&
      this.controller.currentState === state
    ) {
      this.startRecordingActivity();
    }
  }

  private startRecordingActivity(): void {
    this.releaseKeepAwake = this.dependencies.keepAwake();
    if (this.target?.timeline) {
      this.recordingLimit = setTimeout(
        () => void this.controller.stop(),
        this.target.timeline.maxDurationMs,
      );
    }
    this.meteringInterval = setInterval(() => this.sampleRecording(), VOICE_METERING_INTERVAL_MS);
    this.sampleRecording(true);
  }

  private stopRecordingActivity(): void {
    clearTimeout(this.recordingLimit);
    this.recordingLimit = undefined;
    if (this.meteringInterval !== null) clearInterval(this.meteringInterval);
    this.meteringInterval = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
  }

  private sampleRecording(starting = false): void {
    if (this.controller.currentState.phase !== "recording") return;
    const sample = this.dependencies.sampleRecording();
    if (!sample || !Number.isFinite(sample.durationMillis)) {
      // Expo pauses on incoming calls without a finish event. Only the synchronous
      // first read can race the recorder starting.
      if (this.target?.timeline && !starting) void this.controller.interruptRecording();
      return;
    }

    this.recordedMs = Math.max(0, Math.floor(sample.durationMillis));
    this.audioLevels.sample(sample.metering, VOICE_METERING_INTERVAL_MS, this.recordedMs);
    if (!this.snapshot.captureConfirmed && sample.durationMillis > 0) {
      this.publish({ ...this.snapshot, captureConfirmed: true });
      this.dependencies.onCaptureConfirmed();
    }
  }

  private publish(snapshot: VoiceInputSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

function capturesAudio(phase: VoiceInputPhase): boolean {
  return phase === "preparing" || phase === "recording";
}

function isNoSpeechTranscriptionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === "no-speech") return true;
  if ("cause" in error && typeof error.cause === "object" && error.cause !== null) {
    return "code" in error.cause && error.cause.code === "no-speech";
  }
  return false;
}
