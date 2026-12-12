import {
  VoiceInputController,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";

import { m } from "../../i18n/messages";
import { normalizeVoiceInputDecibels, VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { resolvePendingDictationSend } from "./voiceInputPresentation";

const VOICE_METERING_INTERVAL_MS = 80;
const NO_SPEECH_NOTE_MS = 2_500;
const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);

type RecordingAction = Parameters<VoiceInputController["start"]>[0];

export type VoiceInputTarget = {
  readonly ownerKey: string;
  readonly label?: string;
  /** Brings the draft being dictated into back on screen. */
  readonly open?: () => void;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly commitDraft: VoiceInputControllerDependencies["commitDraft"];
};

export type VoiceInputSnapshot = {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly elapsedSeconds: number;
  readonly focusedOwners: ReadonlySet<string>;
  /** The owner whose send is waiting for this dictation's transcript. */
  readonly pendingSendOwnerKey: string | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly action: "record" | "transcribe" | undefined;
};

export type VoiceRecordingSample = {
  readonly durationMillis: number;
  readonly metering: number | undefined;
};

export type VoiceInputSessionDependencies = Omit<
  VoiceInputControllerDependencies,
  "readDraft" | "commitDraft" | "onStateChange"
> & {
  readonly canStart: () => boolean;
  /** Reads the live recorder, or null when it is not capturing. */
  readonly sampleRecording: () => VoiceRecordingSample | null;
  /** Levels change every metering tick, so they bypass React state. */
  readonly publishAudioLevels: (levels: ReadonlyArray<number>) => void;
  /** Holds the screen awake while recording; returns the release. */
  readonly keepAwake: () => () => void;
};

export function createVoiceInputTarget(
  ownerKey: string,
  readText: () => string | null,
  commitDraft: VoiceInputTarget["commitDraft"],
  selection: VoiceDraftSnapshot["selection"],
): VoiceInputTarget {
  return {
    ownerKey,
    readDraft: () => {
      const text = readText();
      return text === null ? null : { ownerKey, text, selection };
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
  private startText: string | null = null;
  private pendingSend: {
    readonly ownerKey: string;
    readonly send: () => void;
    committed: boolean;
  } | null = null;
  private snapshot: VoiceInputSnapshot = {
    state: IDLE_STATE,
    ownerKey: null,
    label: null,
    elapsedSeconds: 0,
    focusedOwners: new Set(),
    pendingSendOwnerKey: null,
    draftHadText: false,
    action: undefined,
  };
  private readonly listeners = new Set<() => void>();
  private audioLevels = SILENT_LEVELS;
  private releaseKeepAwake: (() => void) | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(dependencies: VoiceInputSessionDependencies) {
    this.dependencies = dependencies;
    this.controller = new VoiceInputController({
      resolve: m,
      ...dependencies,
      onStateChange: (state) => this.handleStateChange(state),
      // The target's selection is fixed at start, so a draft changed since refuses the transcript.
      readDraft: () => {
        const draft = this.target?.readDraft() ?? null;
        return draft?.text === this.startText ? draft : null;
      },
      commitDraft: (text, selection) => {
        this.target?.commitDraft(text, selection);
        if (this.pendingSend?.ownerKey === this.ownerKey) this.pendingSend.committed = true;
      },
    });
  }

  get isRecordingClip() {
    return this.snapshot.action === "record" && voiceInputBlocksSubmission(this.snapshot.state);
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  get label(): string | null {
    return this.target?.label ?? null;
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
    return this.target ? this.start(this.target) : Promise.resolve();
  }

  /** Finishes the owner's dictation and calls `send` once its transcript is in the draft. */
  queueSend(ownerKey: string, send: () => void): boolean {
    const phase = this.controller.currentState.phase;
    if (
      this.ownerKey !== ownerKey ||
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

  start(target: VoiceInputTarget, action?: RecordingAction): Promise<void> {
    if (action?.kind !== "record" && !this.dependencies.canStart()) return Promise.resolve();
    if (voiceInputBlocksSubmission(this.controller.currentState)) return Promise.resolve();
    this.pendingSend = null;
    this.target = target;
    this.startText = target.readDraft()?.text ?? null;
    this.publish({
      ...this.snapshot,
      action: action?.kind,
      draftHadText: (this.startText?.trim().length ?? 0) > 0,
    });
    if (action?.kind === "record") {
      return this.controller.start({
        kind: "record",
        save: async (uri, signal) => {
          const saved = await action.save(uri, signal);
          if (saved && !signal.aborted && this.pendingSend?.ownerKey === target.ownerKey)
            this.pendingSend.committed = true;
          return saved;
        },
      });
    }
    return this.controller.start(action);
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
    let elapsedSeconds = this.snapshot.elapsedSeconds;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") this.stopRecordingActivity();
      if (capturesAudio(state.phase)) {
        if (this.audioLevels.some((level) => level !== 0)) this.setAudioLevels(SILENT_LEVELS);
        elapsedSeconds = 0;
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
    this.publish({
      ...this.snapshot,
      state,
      action: state.phase === "idle" ? undefined : this.snapshot.action,
      ownerKey: this.ownerKey,
      label: this.label,
      elapsedSeconds,
      pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
    });
    if (sendStep === "send") pendingSend?.send();
    if (state.phase === "recording" && previousPhase !== "recording") {
      this.startRecordingActivity();
    }
  }

  private startRecordingActivity(): void {
    this.releaseKeepAwake = this.dependencies.keepAwake();
    this.sampleRecording();
    this.meteringInterval = setInterval(() => this.sampleRecording(), VOICE_METERING_INTERVAL_MS);
  }

  private stopRecordingActivity(): void {
    if (this.meteringInterval !== null) clearInterval(this.meteringInterval);
    this.meteringInterval = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
  }

  private sampleRecording(): void {
    if (this.controller.currentState.phase !== "recording") return;
    const sample = this.dependencies.sampleRecording();
    if (!sample) return;

    if (this.isRecordingClip && sample.durationMillis >= 5 * 60_000) {
      void this.controller.stop();
      return;
    }
    const level = normalizeVoiceInputDecibels(sample.metering);
    if (level !== 0 || this.audioLevels.some((sample) => sample !== 0)) {
      this.setAudioLevels([...this.audioLevels.slice(1), level]);
    }

    const elapsedSeconds = Math.max(0, Math.floor(sample.durationMillis / 1_000));
    if (elapsedSeconds !== this.snapshot.elapsedSeconds) {
      this.publish({ ...this.snapshot, elapsedSeconds });
    }
  }

  private setAudioLevels(levels: ReadonlyArray<number>): void {
    this.audioLevels = levels;
    this.dependencies.publishAudioLevels(levels);
  }

  private publish(snapshot: VoiceInputSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

function capturesAudio(phase: VoiceInputPhase): boolean {
  return phase === "preparing" || phase === "recording";
}
