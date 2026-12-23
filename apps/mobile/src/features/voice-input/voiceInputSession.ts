import {
  MOBILE_VOICE_INPUT_BEHAVIOR,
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
const RECORDER_STATUS_GRACE_SAMPLES = 8;
const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);

export type VoiceInputTarget = {
  readonly ownerKey: string;
  readonly label?: string;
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
};

export type VoiceRecordingSample = {
  readonly durationMillis: number;
  readonly metering: number | undefined;
};

export type VoiceInputSessionDependencies = Omit<
  VoiceInputControllerDependencies,
  "readDraft" | "commitDraft" | "onStateChange"
> & {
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
  };
  private readonly listeners = new Set<() => void>();
  private audioLevels = SILENT_LEVELS;
  private releaseKeepAwake: (() => void) | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;
  private missingSamples = 0;

  constructor(dependencies: VoiceInputSessionDependencies) {
    this.dependencies = dependencies;
    this.controller = new VoiceInputController({
      resolve: m,
      behavior: MOBILE_VOICE_INPUT_BEHAVIOR,
      ...dependencies,
      onStateChange: (state) => this.handleStateChange(state),
      readDraft: () => this.target?.readDraft() ?? null,
      commitDraft: (text, selection) => {
        this.target?.commitDraft(text, selection);
        if (this.pendingSend?.ownerKey === this.ownerKey) this.pendingSend.committed = true;
      },
    });
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  get label(): string | null {
    return this.target?.label ?? null;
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

  stop(ownerKey: string | null): Promise<void> {
    return ownerKey !== null && this.ownerKey === ownerKey
      ? this.controller.stop()
      : Promise.resolve();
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

  start(target: VoiceInputTarget): Promise<void> {
    if (voiceInputBlocksSubmission(this.controller.currentState)) return Promise.resolve();
    this.pendingSend = null;
    this.target = target;
    const startText = target.readDraft()?.text ?? null;
    this.publish({ ...this.snapshot, draftHadText: (startText?.trim().length ?? 0) > 0 });
    return this.controller.start();
  }

  dispose(): void {
    this.pendingSend = null;
    this.controller.dispose();
    this.stopRecordingActivity();
    this.listeners.clear();
  }

  private handleStateChange(state: VoiceInputState): void {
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
    this.missingSamples = 0;
    this.releaseKeepAwake = this.dependencies.keepAwake();
    this.meteringInterval = setInterval(() => this.sampleRecording(), VOICE_METERING_INTERVAL_MS);
    this.sampleRecording();
  }

  private stopRecordingActivity(): void {
    if (this.meteringInterval !== null) clearInterval(this.meteringInterval);
    this.meteringInterval = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
  }

  private sampleRecording(): void {
    if (this.controller.currentState.phase !== "recording") return;
    let sample: VoiceRecordingSample | null;
    try {
      sample = this.dependencies.sampleRecording();
    } catch {
      void this.controller.interruptRecording();
      return;
    }
    if (!sample) {
      if (++this.missingSamples >= RECORDER_STATUS_GRACE_SAMPLES) {
        void this.controller.interruptRecording();
      }
      return;
    }
    this.missingSamples = 0;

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
