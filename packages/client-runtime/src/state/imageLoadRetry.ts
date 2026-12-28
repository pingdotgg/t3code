import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const FIRST_RETRY_DELAY_MS = 1_000;
const MAX_RETRIES = 3;

class ImageLoadError extends Schema.TaggedError<ImageLoadError>()("ImageLoadError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** How long to wait before loading an image again, or null once it has failed too often. */
export function imageLoadRetryDelayMs(failedLoads: number): number | null {
  return failedLoads > MAX_RETRIES ? null : FIRST_RETRY_DELAY_MS * 2 ** (failedLoads - 1);
}

/** Runs `load` until it resolves, on the schedule of {@link imageLoadRetryDelayMs}. */
export function retryImageLoad<A>(load: () => Promise<A>, signal?: AbortSignal): Promise<A> {
  return Effect.runPromise(
    Effect.tryPromise({
      try: load,
      catch: (cause) => new ImageLoadError({ message: String(cause), cause }),
    }).pipe(
      Effect.retry({ schedule: Schedule.exponential(FIRST_RETRY_DELAY_MS), times: MAX_RETRIES }),
    ),
    signal && { signal },
  );
}
