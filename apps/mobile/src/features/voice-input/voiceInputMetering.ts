import { advanceVoiceScope, INITIAL_VOICE_SCOPE_LEVEL } from "@t3tools/client-runtime/voice-input";

const SILENCE: readonly number[] = Array<number>(64).fill(0);

/** The scope and clock subscribe independently of the composer, even during silence. */
export class VoiceInputMeter {
  private seconds = 0;
  private readonly clockListeners = new Set<() => void>();
  readonly getSeconds = () => this.seconds;
  readonly subscribeClock = (listener: () => void) => {
    this.clockListeners.add(listener);
    return () => this.clockListeners.delete(listener);
  };

  private setSeconds(seconds: number) {
    if (seconds === this.seconds) return;
    this.seconds = seconds;
    for (const listener of this.clockListeners) listener();
  }

  private level = INITIAL_VOICE_SCOPE_LEVEL;
  private history = SILENCE;
  private readonly listeners = new Set<() => void>();

  readonly getSnapshot = () => this.history;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  reset() {
    this.setSeconds(0);
    this.level = INITIAL_VOICE_SCOPE_LEVEL;
    if (this.history !== SILENCE) this.publish(SILENCE);
  }

  sample(decibels: number | undefined, elapsedMs: number, durationMs: number) {
    this.setSeconds(Math.floor(durationMs / 1000));
    this.level = advanceVoiceScope(this.level, decibels, elapsedMs);
    const { energy } = this.level;
    if (this.history.every((value) => value === energy)) return;
    this.publish([...this.history.slice(1), energy]);
  }

  private publish(history: readonly number[]) {
    this.history = history;
    for (const listener of this.listeners) listener();
  }
}
