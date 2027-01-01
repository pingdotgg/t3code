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

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Gives automatic updates and the store's own rollout a head start. */
const UPDATE_WAIT_MS = 12 * HOUR_MS;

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
    !(device.now - Date.parse(release.currentVersionReleaseDate) >= UPDATE_WAIT_MS)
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
  const now = Date.now();
  // Apple caches each lookup URL for a day, so the hour is part of it.
  const response = await fetch(
    `https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(device.bundleId)}&hour=${Math.floor(now / HOUR_MS)}`,
  );
  if (!response.ok) throw new Error(`App Store lookup failed with ${response.status}.`);
  return appStoreUpdate(await response.json(), { ...device, now });
}

/** Wraps `check` so launches and foregrounds can all call it; it runs once an hour, or after a failure. */
export function createHourlyCheck(check: () => Promise<void>): () => void {
  let checkedAt = Number.NEGATIVE_INFINITY;
  return () => {
    const now = Date.now();
    if (now - checkedAt < HOUR_MS) return;
    checkedAt = now;
    check().catch(() => {
      checkedAt = Number.NEGATIVE_INFINITY;
    });
  };
}

export const ReviewPromptHistory = Schema.Struct({
  startedAt: Schema.Number,
  /** Ids of finished runs read on this device, kept only until there are enough to ask. */
  finishedRunIds: Schema.Array(Schema.String),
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
    history.finishedRunIds.length >= REVIEW_AFTER_FINISHED_RUNS &&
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
  let endedWell = false;
  return {
    /** The thread on screen; called again as its latest run changes. */
    threadShown: (latestRun: { readonly runId: string; readonly status: string } | null): void => {
      endedWell = latestRun?.status === "completed";
      const saved = options.load();
      if (latestRun?.status !== "completed" || saved === undefined) return;
      const history = saved ?? { startedAt: Date.now(), finishedRunIds: [], askedAt: null };
      const { finishedRunIds } = history;
      if (
        finishedRunIds.length >= REVIEW_AFTER_FINISHED_RUNS ||
        finishedRunIds.includes(latestRun.runId)
      ) {
        return;
      }
      options.save({ ...history, finishedRunIds: [...finishedRunIds, latestRun.runId] });
    },
    /** Returns a cancel for when the list is covered again before the ask. */
    threadListShown: (): (() => void) | undefined => {
      const history = options.load();
      if (!endedWell || !history) return;
      endedWell = false;
      if (!isReviewDue(history, Date.now())) return;
      const timer = setTimeout(() => {
        options.save({ ...history, askedAt: Date.now() });
        options.requestReview().catch(() => undefined);
      }, REVIEW_DELAY_MS);
      return () => clearTimeout(timer);
    },
  };
}
