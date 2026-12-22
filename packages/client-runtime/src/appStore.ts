/* oxlint-disable effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- plain callbacks both mobile clients run outside an Effect runtime */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// When the mobile clients ask for a rating, and when they offer a newer store release.

export type StorePlatform = "ios" | "android";

const APP_STORE_PAGE = "https://apps.apple.com/app/id6787819824";
const PLAY_STORE_PAGE = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";

export const storePageUrl = (platform: StorePlatform): string =>
  platform === "ios" ? APP_STORE_PAGE : PLAY_STORE_PAGE;

export const storeReviewUrl = (platform: StorePlatform): string =>
  platform === "ios"
    ? `${APP_STORE_PAGE}?action=write-review`
    : `${PLAY_STORE_PAGE}&showAllReviews=true`;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Automatic updates reach most devices in this time, so only the rest are asked. */
const UPDATE_WAIT_DAYS = 3;

const decodeLookup = Schema.decodeUnknownOption(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        version: Schema.String,
        currentVersionReleaseDate: Schema.String,
        minimumOsVersion: Schema.String,
      }),
    ),
  }),
);

/** Compares dotted versions by number; a missing part counts as zero. */
function isNewerVersion(version: string, than: string): boolean {
  const left = version.split(".").map(Number);
  const right = than.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** The App Store version worth offering from an iTunes lookup response, or null. */
export function appStoreUpdate(
  lookup: unknown,
  device: { readonly appVersion: string; readonly osVersion: string; readonly now: number },
): string | null {
  const release = Option.getOrNull(decodeLookup(lookup))?.results[0];
  if (
    release === undefined ||
    !isNewerVersion(release.version, device.appVersion) ||
    isNewerVersion(release.minimumOsVersion, device.osVersion) ||
    !(device.now - Date.parse(release.currentVersionReleaseDate) >= UPDATE_WAIT_DAYS * DAY_MS)
  ) {
    return null;
  }
  return release.version;
}

/**
 * Looks the running app up by its own bundle id, so development and preview builds, which have
 * no store listing, are never offered an update.
 */
export async function fetchAppStoreUpdate(device: {
  readonly bundleId: string;
  readonly appVersion: string;
  readonly osVersion: string;
}): Promise<string | null> {
  const response = await fetch(
    `https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(device.bundleId)}`,
  );
  if (!response.ok) throw new Error(`App Store lookup failed with ${response.status}.`);
  return appStoreUpdate(await response.json(), { ...device, now: Date.now() });
}

/** What Google Play knows: the newer build and how many days this device has known about it. */
export interface PlayStoreUpdate {
  readonly versionCode: number;
  readonly stalenessDays: number;
}

/** Play reports build numbers, not version names, so the result only identifies the release. */
export const playStoreUpdate = (update: PlayStoreUpdate | null | undefined): string | null =>
  update && update.stalenessDays >= UPDATE_WAIT_DAYS ? String(update.versionCode) : null;

/** Wraps `check` so launches and foregrounds can all call it; it runs once a day, or after a failure. */
export function createDailyCheck(check: () => Promise<void>): () => void {
  let checkedAt = Number.NEGATIVE_INFINITY;
  return () => {
    const now = Date.now();
    if (now - checkedAt < DAY_MS) return;
    checkedAt = now;
    check().catch(() => {
      checkedAt = Number.NEGATIVE_INFINITY;
    });
  };
}

export const ReviewPromptHistory = Schema.Struct({
  startedAt: Schema.Number,
  /** Finished runs read on this device. */
  finishedRuns: Schema.Number,
  /** Completion time of the newest counted run, so reopening a thread does not count it twice. */
  countedThrough: Schema.Number,
  askedAt: Schema.NullOr(Schema.Number),
});
export type ReviewPromptHistory = typeof ReviewPromptHistory.Type;

const REVIEW_AFTER_DAYS = 7;
const REVIEW_AFTER_FINISHED_RUNS = 10;
const REVIEW_AGAIN_AFTER_DAYS = 120;
/** Lets the list settle after the thread closes. */
const REVIEW_DELAY_MS = 1_000;

function isReviewDue(history: ReviewPromptHistory, now: number): boolean {
  return (
    history.finishedRuns >= REVIEW_AFTER_FINISHED_RUNS &&
    now - history.startedAt >= REVIEW_AFTER_DAYS * DAY_MS &&
    (history.askedAt === null || now - history.askedAt >= REVIEW_AGAIN_AFTER_DAYS * DAY_MS)
  );
}

/**
 * Asks for a rating when the user returns to the thread list from a run that finished well. The
 * stores decide whether their sheet appears and do not say, so an ask counts either way.
 */
export function createReviewPrompt(options: {
  /** Undefined until the device's preferences load; null before the first counted run. */
  readonly load: () => ReviewPromptHistory | null | undefined;
  readonly save: (history: ReviewPromptHistory) => void;
  readonly requestReview: () => Promise<void>;
}) {
  let readRunAt: number | null = null;
  return {
    /** The thread on screen, by when its latest run completed; null while it runs or if it failed. */
    threadShown: (
      latestRun: { readonly status: string; readonly completedAt: string | null } | null,
    ): void => {
      readRunAt =
        latestRun?.status === "completed" && latestRun.completedAt !== null
          ? Date.parse(latestRun.completedAt)
          : null;
    },
    /** Returns a cancel for when the list is covered again before the ask. */
    threadListShown: (): (() => void) | undefined => {
      const runAt = readRunAt;
      const saved = options.load();
      if (runAt === null || saved === undefined) return;
      readRunAt = null;
      const now = Date.now();
      const history = saved ?? {
        startedAt: now,
        finishedRuns: 0,
        countedThrough: 0,
        askedAt: null,
      };
      if (!(runAt > history.countedThrough)) return;
      const next = {
        ...history,
        finishedRuns: history.finishedRuns + 1,
        countedThrough: runAt,
      };
      options.save(next);
      if (!isReviewDue(next, now)) return;
      const timer = setTimeout(() => {
        options.save({ ...next, askedAt: Date.now() });
        options.requestReview().catch(() => undefined);
      }, REVIEW_DELAY_MS);
      return () => clearTimeout(timer);
    },
  };
}
