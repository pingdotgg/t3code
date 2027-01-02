/**
 * What one launch must do. The runner writes it to the phone as `mobile-experiment/request.json`
 * before it starts the app. The native recorder picks the bundle from it, and JS reads the rest.
 */
export interface RecorderRequest {
  /** Names the folder the recording goes to. */
  readonly run: string;
  /** Which of the app's bundles to start: 0 for the first. */
  readonly bundle: number;
  /** Test code in the app reads this as `globalThis.__t3Experiment.variant`. */
  readonly variant: string;
  /** Machines that must be current before the recording ends. 0 waits for all of them. */
  readonly machines: number;
  /** The recording ends after this long, even when something is still missing. */
  readonly holdSeconds: number;
  /** Every saved token reads as expired. */
  readonly expire: boolean;
  /** Closes every socket when the app returns, as a phone does after a longer absence. */
  readonly dropOnReturn: boolean;
  /** The thread that must be current, by the first 8 characters of its id. */
  readonly thread: string | null;
  /** Removes every saved machine first. Only for the separate app, which has none of its user's. */
  readonly forget: boolean;
  /** Pairing links to add before the recording ends. */
  readonly pair: ReadonlyArray<string>;
}
