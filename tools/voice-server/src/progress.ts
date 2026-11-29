import * as NodeFSP from "node:fs/promises";

import type { EngineName } from "./config.ts";

/** How far a recording got, for the phone's progress bar. */
export type PublicProgress =
  | { readonly stage: "uploading"; readonly fraction: number }
  | {
      readonly stage: "transcribing";
      readonly fraction: number;
      readonly remainingSeconds: number;
      readonly engine: EngineName | null;
      readonly audioSeconds: number;
    };

/** Milliseconds an engine needs: a fixed start plus a share per second of audio. */
type Speed = { readonly baseMillis: number; readonly millisPerSecond: number };

/** Measured on gerrit-pc (cloud) and pop-os (CPU); each host then learns its own. */
const DEFAULT_SPEEDS: Record<EngineName, Speed> = {
  cloud: { baseMillis: 2_000, millisPerSecond: 120 },
  local: { baseMillis: 1_500, millisPerSecond: 450 },
};
/** Decoding to WAV and the Silero gate, before any engine runs. */
const PREPARE_MILLIS = 600;
/** Short clips say little about the rate: their time is mostly the fixed start. */
const MIN_LEARN_SECONDS = 8;
const LEARN_WEIGHT = 0.3;
/** The estimate never claims to be done; only the finished job is. */
const MAX_FRACTION = 0.97;

/**
 * Upload bytes are counted; a transcription has no progress of its own (whisper-server and
 * Workers AI answer once), so its fraction is time spent over the time this engine usually takes.
 * Past the estimate it creeps on towards MAX_FRACTION instead of sticking at a number.
 */
export function estimatedFraction(elapsedMillis: number, expectedMillis: number): number {
  if (expectedMillis <= 0) return MAX_FRACTION;
  const ratio = Math.max(0, elapsedMillis) / expectedMillis;
  if (ratio <= 1) return 0.9 * ratio;
  return 0.9 + (MAX_FRACTION - 0.9) * (1 - Math.exp(-(ratio - 1)));
}

type Upload = { readonly received: number; readonly total: number };
type Transcription = {
  readonly audioSeconds: number;
  readonly startedAt: number;
  readonly expectedMillis: number;
  /** Fraction already shown when an engine handed over, so the bar never moves back. */
  readonly floor: number;
  readonly engine: EngineName | null;
};

export class ProgressTracker {
  private readonly uploads = new Map<string, Upload>();
  private readonly transcriptions = new Map<string, Transcription>();
  private readonly speeds: Record<EngineName, Speed>;
  private readonly file: string | null;
  private readonly now: () => number;

  constructor(options: { readonly file?: string; readonly now?: () => number } = {}) {
    this.file = options.file ?? null;
    this.now = options.now ?? Date.now;
    this.speeds = { ...DEFAULT_SPEEDS };
  }

  /** Learned speeds survive a restart; a missing or broken file keeps the defaults. */
  async load(): Promise<void> {
    if (!this.file) return;
    try {
      const stored = JSON.parse(await NodeFSP.readFile(this.file, "utf8")) as Partial<
        Record<EngineName, Partial<Speed>>
      >;
      for (const engine of Object.keys(DEFAULT_SPEEDS) as EngineName[]) {
        const millisPerSecond = stored[engine]?.millisPerSecond;
        if (typeof millisPerSecond === "number" && millisPerSecond > 0) {
          this.speeds[engine] = { ...DEFAULT_SPEEDS[engine], millisPerSecond };
        }
      }
    } catch {}
  }

  uploadProgress(id: string, received: number, total: number): void {
    this.uploads.set(id, { received, total });
  }

  uploadEnded(id: string): void {
    this.uploads.delete(id);
  }

  upload(id: string): PublicProgress | null {
    const upload = this.uploads.get(id);
    if (!upload || upload.total <= 0) return null;
    return { stage: "uploading", fraction: Math.min(1, upload.received / upload.total) };
  }

  transcriptionStarted(id: string, audioSeconds: number): void {
    this.transcriptions.set(id, {
      audioSeconds,
      startedAt: this.now(),
      expectedMillis: PREPARE_MILLIS + this.expectedMillis("cloud", audioSeconds),
      floor: 0,
      engine: null,
    });
  }

  audioMeasured(id: string, audioSeconds: number): void {
    const current = this.transcriptions.get(id);
    if (!current || current.engine !== null) return;
    this.transcriptions.set(id, {
      ...current,
      audioSeconds,
      expectedMillis: PREPARE_MILLIS + this.expectedMillis("cloud", audioSeconds),
    });
  }

  /** The next engine starts over from where the bar stands. */
  engineStarted(id: string, engine: EngineName): void {
    const current = this.transcriptions.get(id);
    if (!current) return;
    const floor = current.engine === null ? 0 : this.fractionOf(current);
    this.transcriptions.set(id, {
      ...current,
      engine,
      floor,
      startedAt: current.engine === null ? current.startedAt : this.now(),
      expectedMillis:
        (current.engine === null ? PREPARE_MILLIS : 0) +
        this.expectedMillis(engine, current.audioSeconds),
    });
  }

  transcriptionEnded(id: string): void {
    this.transcriptions.delete(id);
  }

  transcription(id: string): PublicProgress | null {
    const current = this.transcriptions.get(id);
    if (!current) return null;
    const elapsed = this.now() - current.startedAt;
    return {
      stage: "transcribing",
      fraction: this.fractionOf(current),
      remainingSeconds: Math.max(0, Math.ceil((current.expectedMillis - elapsed) / 1_000)),
      engine: current.engine,
      audioSeconds: Math.round(current.audioSeconds),
    };
  }

  /** Called with the engine's own time, not the decoding before it. */
  async learn(engine: EngineName, audioSeconds: number, millis: number): Promise<void> {
    if (audioSeconds < MIN_LEARN_SECONDS) return;
    const speed = this.speeds[engine];
    const measured = Math.max(10, (millis - speed.baseMillis) / audioSeconds);
    this.speeds[engine] = {
      ...speed,
      millisPerSecond: speed.millisPerSecond * (1 - LEARN_WEIGHT) + measured * LEARN_WEIGHT,
    };
    if (!this.file) return;
    const temporary = `${this.file}.tmp`;
    await NodeFSP.writeFile(temporary, JSON.stringify(this.speeds));
    await NodeFSP.rename(temporary, this.file);
  }

  private expectedMillis(engine: EngineName, audioSeconds: number): number {
    const speed = this.speeds[engine];
    return speed.baseMillis + speed.millisPerSecond * audioSeconds;
  }

  private fractionOf(current: Transcription): number {
    const own = estimatedFraction(this.now() - current.startedAt, current.expectedMillis);
    return current.floor + (1 - current.floor) * own;
  }
}
