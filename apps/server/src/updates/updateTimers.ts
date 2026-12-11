import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** Shrinks every automatic-update timer so the flow can be watched on a real machine. */
const AUTOMATIC_UPDATE_FAST_TIMERS_ENV = "T3CODE_AUTOMATIC_UPDATE_FAST_TIMERS";

const TIMERS = {
  /** How long every client and the desktop host must go untouched before an update. */
  idlePeriod: Duration.minutes(10),
  /**
   * An update waits for a scheduled run about to start. Slots that pass during the restart run
   * after boot, so this only needs to cover a run that is starting now.
   */
  scheduledRunLookahead: Duration.minutes(2),
  firstPassDelay: Duration.minutes(2),
  passInterval: Duration.minutes(1),
  releaseCheckInterval: Duration.hours(1),
  /** After this long waiting, only running turns, recordings, and fresh questions hold it back. */
  deferralDeadline: Duration.hours(72),
};
const FAST_TIMERS: typeof TIMERS = {
  idlePeriod: Duration.seconds(30),
  scheduledRunLookahead: Duration.minutes(1),
  firstPassDelay: Duration.seconds(10),
  passInterval: Duration.seconds(15),
  releaseCheckInterval: Duration.minutes(1),
  deferralDeadline: Duration.minutes(5),
};

export type AutomaticUpdateTimers = typeof TIMERS;

/** The one read of the fast-timers flag; a malformed value means the normal timers. */
export const automaticUpdateTimers = Config.Boolean(AUTOMATIC_UPDATE_FAST_TIMERS_ENV).pipe(
  Config.withDefault(false),
  Effect.orElseSucceed(() => false),
  Effect.map((fast) => (fast ? FAST_TIMERS : TIMERS)),
);
