// ponytail: a fixed window stands in for "shells loaded", which mobile has no signal for.
export const LAUNCH_WINDOW_MS = 8_000;

export interface LaunchBotMoment {
  readonly homeVisible: boolean;
  /** Home has been visible at some point since launch. */
  readonly homeShown: boolean;
  readonly threadOpen: boolean;
  readonly sinceLaunchMs: number;
}

/** fork: bots. What a cold start does with the Chief of staff thread at this moment. */
export function launchBotStep(moment: LaunchBotMoment): "wait" | "skip" | "open" {
  if (moment.threadOpen || moment.sinceLaunchMs > LAUNCH_WINDOW_MS) return "skip";
  if (moment.homeVisible) return "open";
  // A Home not shown yet keeps waiting; one the user has left stays closed.
  return moment.homeShown ? "skip" : "wait";
}
